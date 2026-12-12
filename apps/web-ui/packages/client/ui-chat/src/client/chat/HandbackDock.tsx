import { useEffect, useState } from "react";
import { WEB_HANDOFF_STATE_PROJECTION } from "@codexhost/shared-contracts/constants";
import type {
  ThreadHandoffReturnPreviewResult,
  WebHandoffState,
} from "@codexhost/shared-contracts";
import type { PropsLocale, PropsRuntime } from "@deepseek-ai/dsh-client-ui-slots";
import { Button, Checkbox, Modal, StateDot, Switch } from "@deepseek-ai/dsh-client-ui-primitives";
import type { ChatHandback } from "../contract/slots.ts";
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
  if (!head || !handback || !sessionId || String(sessionId).startsWith("web-remote:")) return null;
  return (
    <HandbackBanner
      key={JSON.stringify([sessionId, head.threadId])}
      targetId={sessionId}
      head={head}
      handback={handback}
      openSession={openSession}
      t={t}
    />
  );
}

function HandbackBanner({
  head,
  targetId,
  handback,
  openSession,
  t,
}: {
  head: NonNullable<WebHandoffState["head"]>;
  targetId: string;
  handback: ChatHandback;
  openSession: (threadId: string) => void;
} & PropsLocale<"chat">) {
  const [open, setOpen] = useState(false);
  const [revision, setRevision] = useState(0);
  const [preview, setPreview] = useState<ThreadHandoffReturnPreviewResult>();
  const [error, setError] = useState<string>();
  const [submitting, setSubmitting] = useState(false);
  const [rebind, setRebind] = useState(true);
  const [rebindWatches, setRebindWatches] = useState(true);
  const moveWatches = preview?.pendingRebindWatches ?? rebindWatches;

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
          if (current) setError(reason instanceof Error ? reason.message : String(reason));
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
      await handback.submit({
        sourceThreadId: head.threadId,
        targetThreadId: targetId,
        ...(preview.lastTurnId ? { lastTurnId: preview.lastTurnId } : {}),
        rebindGroupMembers: preview.canRebindGroupMembers && rebind,
        rebindWatches: moveWatches,
      });
      setOpen(false);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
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
              <span className={modal.errorText}>{error}</span>
              <Button size="sm" onClick={() => setRevision((n) => n + 1)}>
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
              {preview.canRebindGroupMembers && (
                <div className={modal.groupRebindRow}>
                  <span className={modal.groupRebindTitle}>{t("handback.rebind")}</span>
                  <Switch
                    label={t("handback.rebind")}
                    checked={rebind}
                    disabled={submitting}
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
