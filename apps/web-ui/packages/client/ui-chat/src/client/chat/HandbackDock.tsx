import { useEffect, useState } from "react";
import {
  WEB_HANDOFF_STATE_PROJECTION,
  handoffReturnConfirmation,
  pendingHandoffReturnSeats,
} from "@codexhost/shared-contracts/constants";
import type {
  ThreadHandoffReturnPreviewResult,
  ThreadHandoffReturnResult,
  WebHandoffState,
} from "@codexhost/shared-contracts";
import type { PropsLocale, PropsRuntime } from "@deepseek-ai/dsh-client-ui-slots";
import {
  Button,
  Checkbox,
  Modal,
  StateDot,
  Switch,
  Toast,
} from "@deepseek-ai/dsh-client-ui-primitives";
import type { ChatHandback } from "../contract/slots.ts";
import { handbackErrorKey } from "./handback-error.ts";
import { formatHandoffEndpointLabel, HandoffSwapIcon } from "./handoff-utils.tsx";
import css from "./HandbackDock.module.css";
import modal from "./HandoffModal.module.css";
import divider from "./HandoffDivider.module.css";

declare module "@deepseek-ai/dsh-session-projection/types" {
  interface SessionProjectionMap {
    codexhostHandoffState: WebHandoffState | null;
  }
}

interface HandbackDockProps {
  handback: ChatHandback | undefined;
  openSession: (threadId: string) => void;
}

export function HandbackDock({
  sessionId,
  useProjection,
  handback,
  openSession,
  t,
}: PropsRuntime<"conversation.input.dock"> & PropsLocale<"chat"> & HandbackDockProps) {
  const head = useProjection(WEB_HANDOFF_STATE_PROJECTION)?.head;
  const [receipt, setReceipt] = useState<{ viewId: string; result: ThreadHandoffReturnResult }>();
  if (!handback || !sessionId || String(sessionId).startsWith("web-remote:")) return null;
  return (
    <>
      {head && (
        <HandbackBanner
          key={JSON.stringify([sessionId, head.threadId])}
          targetId={sessionId}
          head={head}
          handback={handback}
          openSession={openSession}
          onComplete={(result) => setReceipt({ viewId: sessionId, result })}
          t={t}
        />
      )}
      {receipt?.viewId === sessionId && (
        <HandbackReceipt result={receipt.result} onClose={() => setReceipt(undefined)} t={t} />
      )}
    </>
  );
}

function HandbackReceipt({
  result,
  onClose,
  t,
}: {
  result: ThreadHandoffReturnResult;
  onClose: () => void;
} & PropsLocale<"chat">) {
  const { reboundWatches, inFlightWatches, watchRebindFailures, groupRebindFailures } = result;
  const summary =
    reboundWatches || inFlightWatches || watchRebindFailures
      ? t("handback.watchResult", {
          moved: reboundWatches?.length ?? 0,
          inFlight: inFlightWatches?.length ?? 0,
          failed: watchRebindFailures?.length ?? 0,
        })
      : "";
  const groups = groupRebindFailures?.map(({ message }) => message) ?? [];
  if (!inFlightWatches?.length && !watchRebindFailures?.length) {
    const notice = [summary, ...groups].filter(Boolean).join("\n");
    return notice ? <Toast text={notice} onDone={onClose} /> : null;
  }
  const sections = [
    [
      t("handback.inFlight"),
      (inFlightWatches ?? []).map((watch) => [watch.threadId ?? watch.id, watch.reason]),
    ],
    [
      t("message.watch.failed"),
      (watchRebindFailures ?? []).map((watch) => [watch.threadId ?? watch.id, watch.message]),
    ],
    [t("handback.rebind"), groups.map((message) => [message])],
  ] as const;
  return (
    <Modal
      open
      title={t("handback.divider")}
      description={summary}
      className={css.dialog}
      closeLabel={t("close")}
      onClose={onClose}
    >
      <div className={css.outcomes}>
        {sections.map(
          ([title, items]) =>
            items.length > 0 && (
              <section key={title}>
                <strong>{title}</strong>
                <ul>
                  {items.map((fields, index) => (
                    <li key={index}>{fields.filter(Boolean).join(" · ")}</li>
                  ))}
                </ul>
              </section>
            ),
        )}
      </div>
    </Modal>
  );
}

function HandbackBanner({
  head,
  targetId,
  handback,
  openSession,
  onComplete,
  t,
}: {
  head: NonNullable<WebHandoffState["head"]>;
  targetId: string;
  handback: ChatHandback;
  openSession: (threadId: string) => void;
  onComplete: (result: ThreadHandoffReturnResult) => void;
} & PropsLocale<"chat">) {
  const [open, setOpen] = useState(false);
  const [revision, setRevision] = useState(0);
  const [preview, setPreview] = useState<ThreadHandoffReturnPreviewResult>();
  const [error, setError] = useState<ReturnType<typeof handbackErrorKey>>();
  const [submitting, setSubmitting] = useState(false);
  const [rebind, setRebind] = useState(true);
  const [rebindWatches, setRebindWatches] = useState(true);
  const moveWatches = preview?.pendingRebindWatches ?? rebindWatches;
  const pendingSeats = preview && pendingHandoffReturnSeats(preview);

  useEffect(() => {
    if (!open) return;
    let current = true;
    setPreview(undefined);
    setError(undefined);
    void handback
      .preview({ sourceThreadId: head.threadId, targetThreadId: targetId, rebindWatches })
      .then(
        (result) => {
          if (current) setPreview(result);
        },
        (reason: unknown) => {
          if (current) setError(handbackErrorKey(reason));
        },
      );
    return () => {
      current = false;
    };
  }, [handback, head.threadId, open, rebindWatches, revision, targetId]);

  const confirm = async () => {
    if (!preview || submitting) return;
    setSubmitting(true);
    setError(undefined);
    try {
      const result = await handback.submit({
        sourceThreadId: head.threadId,
        targetThreadId: targetId,
        ...handoffReturnConfirmation(preview, rebind),
        rebindWatches: moveWatches,
      });
      setOpen(false);
      onComplete(result);
    } catch (reason) {
      setError(handbackErrorKey(reason));
      setPreview(undefined);
    } finally {
      setSubmitting(false);
    }
  };

  const label = t("handback.banner", {
    title: head.title,
    agent: formatHandoffEndpointLabel({
      harnessId: head.harnessId,
      harnessLabel: head.harnessLabel,
      model: head.model,
    }).title,
  });
  return (
    <>
      <div className={css.banner} data-handback-banner="">
        <HandoffSwapIcon className={css.icon} />
        <span className={css.label} title={label}>
          {label}
        </span>
        <div className={css.actions}>
          <Button size="sm" variant="ghost" onClick={() => openSession(head.threadId)}>
            {t("handback.open")}
          </Button>
          <Button
            size="sm"
            variant="outline"
            onClick={() => {
              setRebind(true);
              setRebindWatches(true);
              setOpen(true);
            }}
          >
            {t("handback.action")}
          </Button>
        </div>
      </div>
      <Modal
        open={open}
        title={t("handback.action")}
        description={t("handback.description", { title: head.title })}
        onClose={() => {
          if (!submitting) setOpen(false);
        }}
        closeLabel={t("close")}
        className={css.dialog}
        footer={
          <>
            <Button variant="outline" disabled={submitting} onClick={() => setOpen(false)}>
              {t("cancel")}
            </Button>
            <Button
              variant="primary"
              disabled={!preview || submitting}
              onClick={() => void confirm()}
            >
              {t(submitting ? "handback.submitting" : "handback.confirm")}
            </Button>
          </>
        }
      >
        <div className={modal.sections} data-handback-modal="">
          {error !== undefined ? (
            <div className={modal.errorBox} role="alert">
              <span className={modal.errorText}>{t(error)}</span>
              <Button className={css.retry} size="sm" onClick={() => setRevision((n) => n + 1)}>
                {t("retry")}
              </Button>
            </div>
          ) : preview === undefined ? (
            <div className={modal.status} role="status">
              <StateDot state="ongoing" />
              {t("handback.loading")}
            </div>
          ) : (
            <>
              <section className={modal.section} aria-label={t("handback.preview")}>
                <div className={css.previewHeader}>
                  <strong>{t("handback.preview")}</strong>
                  <span>
                    {t("handback.count", {
                      legs: preview.legCount,
                      turns: preview.handoffReturn.includedTurns,
                    })}
                    {preview.handoffReturn.omittedTurns > 0 &&
                      ` · ${t("handback.omitted", { count: preview.handoffReturn.omittedTurns })}`}
                  </span>
                </div>
                <div className={divider.preview} tabIndex={0}>
                  {preview.handoffReturn.preview}
                </div>
              </section>
              {(pendingSeats !== undefined || preview.canRebindGroupMembers) && (
                <div className={modal.groupRebindRow}>
                  <span className={modal.groupRebindTitle}>{t("handback.rebind")}</span>
                  <Switch
                    label={t("handback.rebind")}
                    checked={pendingSeats ?? rebind}
                    disabled={submitting || pendingSeats !== undefined}
                    onChange={setRebind}
                  />
                </div>
              )}
            </>
          )}
          <Checkbox
            label={t("handback.rebindWatches")}
            checked={moveWatches}
            disabled={submitting || preview?.pendingRebindWatches !== undefined}
            onChange={(checked) => {
              setPreview(undefined);
              setRebindWatches(checked);
            }}
          />
        </div>
      </Modal>
    </>
  );
}
