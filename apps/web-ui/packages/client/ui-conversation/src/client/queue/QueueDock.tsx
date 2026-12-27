import type { Context } from "@deepseek-ai/cordis";
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import {
  splitAnnotatedMessage,
  type ResponseAnnotation,
} from "@codexhost/shared-contracts/annotations";
import {
  browserAnnotationLabel,
  splitBrowserAnnotationsPrompt,
  type BrowserElementAnnotation,
} from "@codexhost/shared-contracts/browser-annotation";
import {
  projectDelegationMentionParts,
  restoreDelegationMentionCarriersForEdit,
  unresolvedDelegationLabels,
  stripDelegationMentions,
} from "@codexhost/shared-contracts/mentions";
import type { PendingSubmissionAttachment } from "@deepseek-ai/dsh-api-session-controller/client";
import type { FileAttachmentRef, ImageAttachmentRef } from "@deepseek-ai/dsh-attachment";
import type { PropsLocale, PropsRuntime } from "@deepseek-ai/dsh-client-ui-slots";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import {
  FileTypeIcon,
  fileSizeText,
  IconEditOutlineRegular,
  IconQueueOutlineRegular,
  IconSendOutlineRegular,
  IconTrashOutlineRegular,
  projectUserText,
  Tooltip,
} from "@deepseek-ai/dsh-client-ui-primitives";
import type { InboxState } from "@deepseek-ai/dsh-agent/types";
import type { QueueAction } from "@deepseek-ai/dsh-api-session-controller/types";
import type { MessageId } from "@deepseek-ai/dsh-llm/brand";
import type { InputHub } from "../input/hub.ts";
import { NS } from "../locales.ts";
import type { ConversationController } from "../service.ts";
import {
  prefetchQueueImageBlobs,
  restoreQueuedMessageToComposer,
  type PrefetchedQueueImage,
} from "./edit-queue.ts";
import { SortableQueue, SortableQueueRow } from "./SortableQueue.tsx";
import css from "./QueueDock.module.css";

const EMPTY_QUEUE = [] as const;
const QUEUE_PREVIEW_CHARS = 200;
type QueueState = {
  readonly pausedReason?: "interrupted" | "outcome-unknown" | "failed" | null;
  readonly previewOnly?: boolean;
  readonly canReorder?: boolean;
  readonly stale?: boolean;
  readonly editable?: Readonly<Record<string, string>>;
};

declare module "@deepseek-ai/dsh-session-projection/types" {
  interface SessionProjectionMap {
    queueState: QueueState;
  }
}

function truncatePreview(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  const chars = Array.from(flat);
  if (chars.length <= QUEUE_PREVIEW_CHARS) return flat;
  const prefix = chars.slice(0, QUEUE_PREVIEW_CHARS).join("");
  // A partial carrier cannot render as a chip and would expose its internal URI.
  const start = prefix.lastIndexOf("[");
  if (start !== -1 && flat.startsWith("[@", start)) {
    const end = flat.indexOf(")", start);
    if (end >= prefix.length && stripDelegationMentions(flat.slice(start, end + 1)).mentions.length)
      return `${prefix.slice(0, start)}…`;
  }
  return `${prefix}…`;
}

interface QueueRowDisplay {
  readonly annotations: readonly ResponseAnnotation[];
  readonly browserAnnotations: readonly BrowserElementAnnotation[];
  readonly preview: string;
  readonly fallbackPreview: string;
  readonly annotationTooltip: string;
  readonly browserTooltip: string;
  readonly ambiguousDelegation: boolean;
  readonly labels: readonly string[];
}

function buildRowDisplay(
  annotations: readonly ResponseAnnotation[],
  browserAnnotations: readonly BrowserElementAnnotation[],
  rawPreview: string,
  ambiguousDelegation: boolean,
  labels: readonly string[],
): QueueRowDisplay {
  const preview = truncatePreview(rawPreview);
  const firstAnnotation = annotations[0];
  const firstBrowser = browserAnnotations[0];
  const fallbackPreview =
    preview !== ""
      ? ""
      : firstAnnotation !== undefined
        ? truncatePreview(firstAnnotation.annotation ?? firstAnnotation.text)
        : firstBrowser !== undefined
          ? truncatePreview(browserAnnotationLabel(firstBrowser))
          : "";
  const annotationTooltip = annotations
    .map(
      (entry, index) => `${String(index + 1)}. ${truncatePreview(entry.annotation ?? entry.text)}`,
    )
    .join("\n");
  const browserTooltip = browserAnnotations
    .map((entry, index) => `${String(index + 1)}. ${browserAnnotationLabel(entry)}`)
    .join("\n");
  return {
    annotations,
    browserAnnotations,
    preview,
    fallbackPreview,
    annotationTooltip,
    browserTooltip,
    ambiguousDelegation,
    labels,
  };
}

function queueDisplayOf(content: InboxState["next-turn"][number]["content"]): QueueRowDisplay {
  const annotations: ResponseAnnotation[] = [];
  const browserAnnotations: BrowserElementAnnotation[] = [];
  const texts: string[] = [];
  const parts: Array<string | number> = [];
  for (const block of content) {
    if (block.type === "image" || block.type === "file") continue;
    if (block.type === "text") {
      const browserSplit = splitBrowserAnnotationsPrompt(block.text);
      if (browserSplit) browserAnnotations.push(...browserSplit.annotations);
      const split = splitAnnotatedMessage(browserSplit ? browserSplit.text : block.text);
      annotations.push(...split.annotations);
      parts.push(texts.length);
      texts.push(split.body);
    } else {
      parts.push(`[${block.type}]`);
    }
  }
  // The Host appends one footer to the last text block. Keep non-text
  // placeholders in their original positions, outside footer matching.
  const { parts: restored, unresolvedDelegationLabels: unresolved } =
    projectDelegationMentionParts(texts);
  const preview = parts.map((part) => (typeof part === "number" ? restored[part] : part)).join(" ");
  const labels = unresolved ?? unresolvedDelegationLabels(content);
  const ambiguous =
    labels.length > 0 || restoreDelegationMentionCarriersForEdit(texts.join("\n\n")) === null;
  return buildRowDisplay(annotations, browserAnnotations, preview, ambiguous, labels);
}

function QueueRowPreview({ display, t }: { display: QueueRowDisplay; t: QueueDockProps["t"] }) {
  return (
    <>
      {display.annotations.length > 0 && (
        <span
          className={css.annotationBadge}
          data-queue-annotations={display.annotations.length}
          title={display.annotationTooltip}
        >
          {t("annotation.trayCount", { count: display.annotations.length })}
        </span>
      )}
      {display.browserAnnotations.length > 0 && (
        <span
          className={css.annotationBadge}
          data-queue-browser-annotations={display.browserAnnotations.length}
          title={display.browserTooltip}
        >
          {t("browserAnnotation.trayCount", { count: display.browserAnnotations.length })}
        </span>
      )}
      <span
        className={
          display.preview === "" && display.fallbackPreview !== ""
            ? `${css.preview} ${css.previewFallback}`
            : css.preview
        }
      >
        {display.preview === ""
          ? display.fallbackPreview
          : projectUserText(display.preview, [], [], "skill", undefined, false, display.labels)}
      </span>
    </>
  );
}

function textOf(content: InboxState["next-turn"][number]["content"]): string | null {
  if (!content.every((block) => block.type === "text")) return null;
  const parts = content.map((block) => block.text);
  // Legacy drafts cannot retain the separate native text blocks of a delegation.
  if (parts.length > 1) {
    const joined = parts.join("\n\n");
    if (restoreDelegationMentionCarriersForEdit(joined) !== joined) return null;
  }
  const text = parts.join("");
  const withoutBrowser = splitBrowserAnnotationsPrompt(text)?.text ?? text;
  // Legacy queues delete first and have no server-side editability check.
  return restoreDelegationMentionCarriersForEdit(splitAnnotatedMessage(withoutBrowser).body) ===
    null
    ? null
    : text;
}

export type QueueEditTarget =
  | {
      readonly kind: "structured";
      readonly revision: string;
      readonly images: readonly ImageAttachmentRef[];
      readonly rpcId?: string;
    }
  | { readonly kind: "legacyText"; readonly text: string; readonly rpcId?: string };

/** Queue operations injected by the session-scoped registration. */
export interface QueueDockInjected {
  editQueue: (itemId: MessageId, target: QueueEditTarget) => Promise<void>;
  hasStructuredQueueEdit: () => boolean;
  updateQueue: (itemId: MessageId, action: QueueAction) => Promise<void>;
  reorderQueue?: (itemIds: readonly MessageId[]) => Promise<void>;
  notify: (level: "info" | "error", text: string) => void;
  /** Resolve one durable queued image into a session-scoped browser URL. */
  loadImage: (attachment: ImageAttachmentRef) => Promise<string>;
}

/**
 * Durable references carried by one queued row. Inbox projections are wire data
 * despite their typed face, so an image block without a reference is skipped
 * rather than trusted.
 * @param content - the row's wire content blocks.
 * @returns the row's durable image references in block order.
 */
function queueAttachments(
  content: InboxState["next-turn"][number]["content"],
): Array<
  | { readonly type: "image"; readonly attachment: ImageAttachmentRef }
  | { readonly type: "file"; readonly attachment: FileAttachmentRef }
> {
  const attachments: Array<
    | { readonly type: "image"; readonly attachment: ImageAttachmentRef }
    | { readonly type: "file"; readonly attachment: FileAttachmentRef }
  > = [];
  for (const block of content) {
    if (block.type === "image") {
      const { attachment } = block as { attachment?: ImageAttachmentRef };
      if (attachment !== undefined) attachments.push({ type: "image", attachment });
    }
    if (block.type === "file") {
      const { attachment } = block as { attachment?: FileAttachmentRef };
      if (attachment !== undefined) attachments.push({ type: "file", attachment });
    }
  }
  return attachments;
}

/** Compact file identity used beside queue thumbnails. */
function QueueFile({ attachment, label }: { attachment: FileAttachmentRef; label: string }) {
  return (
    <span className={css.file} aria-label={label} title={attachment.name}>
      <span className={css.fileIcon} aria-hidden>
        <FileTypeIcon path={attachment.name} size={16} />
      </span>
      <span className={css.fileName}>{attachment.name}</span>
      <span className={css.fileSize}>{fileSizeText(attachment.bytes)}</span>
    </span>
  );
}

/** One durable queued image as a fixed-size thumbnail; a load failure keeps the empty placeholder. */
function QueueThumb({
  attachment,
  loadImage,
  label,
}: {
  attachment: ImageAttachmentRef;
  loadImage: QueueDockInjected["loadImage"];
  label: string;
}) {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    loadImage(attachment).then(
      (resolved) => {
        if (alive) setUrl(resolved);
      },
      () => {
        /* placeholder retained; the durable transcript surfaces read errors */
      },
    );
    return () => {
      alive = false;
    };
  }, [attachment, loadImage]);
  return url === null ? (
    <span className={css.thumb} aria-hidden />
  ) : (
    <img className={css.thumb} src={url} alt={label} />
  );
}

function QueueUploadProgress({
  upload,
  t,
}: {
  upload: NonNullable<PendingSubmissionAttachment["upload"]>;
  t: QueueDockProps["t"];
}) {
  const state = useSyncExternalStore(upload.subscribe, upload.getSnapshot);
  if (state?.status !== "uploading") return null;
  return (
    <span className={css.status} role="status" data-upload-progress>
      {state.total === undefined || state.total === 0
        ? t("file.uploading")
        : t("file.uploadingPercent", {
            percent: Math.round(Math.min(1, (state.loaded ?? 0) / state.total) * 100),
          })}
    </span>
  );
}

/** Full props of a dock entry: InputZone owner share + session standard kit + global seat + the locale seat. */
export type QueueDockProps = PropsRuntime<"conversation.input.dock"> &
  QueueDockInjected &
  PropsLocale<"conversation">;

/** Pending submissions stay separate from the owner's sortable queue until admission. */
export function QueueDock({
  useSession,
  useProjection,
  updateQueue,
  reorderQueue,
  editQueue,
  hasStructuredQueueEdit,
  notify,
  loadImage,
  t,
}: QueueDockProps) {
  const inbox = useProjection("inbox") as unknown as InboxState | undefined;
  const queueState = useProjection("queueState") as unknown as QueueState | undefined;
  const compacting = useProjection("compacting") === true;
  const pendingSubmissions = useSession((s) => s.pendingSubmissions);
  const rows = inbox?.["next-turn"] ?? EMPTY_QUEUE;
  const queue = useMemo(() => {
    const inChat = new Set(
      pendingSubmissions
        .filter((item) => item.placement === "transcript")
        .map((item) => item.requestId),
    );
    return inChat.size === 0
      ? rows
      : rows.filter(
          ({ source }) =>
            source.kind !== "user" || !("rpcId" in source) || !inChat.has(source.rpcId),
        );
  }, [rows, pendingSubmissions]);
  const pendingQueue = useMemo(() => {
    const admitted = new Set(
      queue.flatMap(({ source }) =>
        source.kind === "user" && "rpcId" in source ? [source.rpcId] : [],
      ),
    );
    return pendingSubmissions.filter(
      (submission) => submission.placement === "queued" && !admitted.has(submission.requestId),
    );
  }, [pendingSubmissions, queue]);
  const rowCount = queue.length + pendingQueue.length;
  const running = useSession((s) => s.running);
  const canMutateQueue = useSession(
    (s) => s.subagent === null || s.subagent.address.mode === "continuable",
  );
  const queueMutable = canMutateQueue && queueState?.stale !== true;
  const previewOnly = queueState?.previewOnly === true;
  const canReorder =
    queueMutable &&
    queueState?.canReorder === true &&
    reorderQueue !== undefined &&
    queue.length > 1 &&
    queue.length === rows.length &&
    pendingQueue.length === 0;
  const ids = useMemo(() => (canReorder ? queue.map((item) => item.id) : []), [canReorder, queue]);
  const actionPending = useRef(false);
  const [busy, setBusy] = useState<MessageId | null>(null);
  const pausedReason = queueState?.pausedReason ?? null;
  const pausedLabel =
    pausedReason === "interrupted"
      ? t("queue.paused.interrupted")
      : pausedReason === "outcome-unknown"
        ? t("queue.paused.unknown")
        : pausedReason === "failed"
          ? t("queue.paused.failed")
          : null;

  if (rowCount === 0) return null;

  const applyAction = async (
    itemId: MessageId,
    action: QueueAction | (() => Promise<void>),
    failure: string,
  ): Promise<boolean> => {
    if (actionPending.current) return false;
    actionPending.current = true;
    setBusy(itemId);
    try {
      if (typeof action === "function") await action();
      else await updateQueue(itemId, action);
      return true;
    } catch {
      notify("error", previewOnly ? t("queue.remoteActionFailed") : failure);
      return false;
    } finally {
      actionPending.current = false;
      setBusy((current) => (current === itemId ? null : current));
    }
  };

  const list = (
    <ul className={css.list} aria-label={t("queue.count", { n: rowCount })}>
      {queue.map((row, index) => {
        const attachments = queueAttachments(row.content);
        const display = queueDisplayOf(row.content);
        const rpcId =
          row.source.kind === "user" && "rpcId" in row.source ? row.source.rpcId : undefined;
        const structuredMode = queueState?.editable !== undefined;
        const editTarget: QueueEditTarget | null = structuredMode
          ? (() => {
              const revision = queueState.editable?.[row.id];
              if (revision === undefined || !hasStructuredQueueEdit()) return null;
              const images = attachments.flatMap((item) =>
                item.type === "image" ? [item.attachment] : [],
              );
              return {
                kind: "structured",
                revision,
                images,
                ...(rpcId === undefined ? {} : { rpcId }),
              };
            })()
          : (() => {
              const text = textOf(row.content);
              return text === null
                ? null
                : {
                    kind: "legacyText",
                    text,
                    ...(rpcId === undefined ? {} : { rpcId }),
                  };
            })();
        const canEdit = editTarget !== null && !display.ambiguousDelegation;
        const content = (
          <>
            {attachments.length > 0 && (
              <span className={css.attachments}>
                {attachments.map((item, index) =>
                  item.type === "image" ? (
                    <QueueThumb
                      key={`${item.attachment.attachmentId}:${index}`}
                      attachment={item.attachment}
                      loadImage={loadImage}
                      label={t("queue.image")}
                    />
                  ) : (
                    <QueueFile
                      key={`${item.attachment.attachmentId}:${item.attachment.name}:${index}`}
                      attachment={item.attachment}
                      label={t("queue.file", { name: item.attachment.name })}
                    />
                  ),
                )}
              </span>
            )}
            <QueueRowPreview display={display} t={t} />
            {queueMutable && (
              <div className={css.actions}>
                {!previewOnly && (
                  <Tooltip
                    portal
                    label={canEdit ? t("queue.edit") : t("queue.edit.unsupported")}
                    side="bottom"
                    delayMs={500}
                  >
                    <span className={css.actionWrap}>
                      <button
                        type="button"
                        className={css.action}
                        aria-label={t("queue.edit")}
                        disabled={busy !== null || !canEdit}
                        onClick={() => {
                          if (canEdit)
                            void applyAction(
                              row.id,
                              () => editQueue(row.id, editTarget),
                              t("queue.editFailed"),
                            );
                        }}
                      >
                        <IconEditOutlineRegular size={14} />
                      </button>
                    </span>
                  </Tooltip>
                )}
                <Tooltip portal label={t("queue.remove")} side="bottom" delayMs={500}>
                  <button
                    type="button"
                    className={css.action}
                    aria-label={t("queue.remove")}
                    disabled={busy !== null}
                    onClick={() => {
                      void applyAction(row.id, { kind: "remove" }, t("queue.removeFailed"));
                    }}
                  >
                    <IconTrashOutlineRegular size={14} />
                  </button>
                </Tooltip>
                {(!previewOnly || !running) && !(running && compacting) && (
                  <Tooltip
                    portal
                    label={t(running ? "queue.steer" : "queue.resume")}
                    side="bottom"
                    delayMs={500}
                  >
                    <button
                      type="button"
                      className={css.action}
                      aria-label={t(running ? "queue.steer" : "queue.resume")}
                      disabled={busy !== null}
                      onClick={() => {
                        void applyAction(
                          row.id,
                          { kind: "steer" },
                          t(running ? "queue.steerFailed" : "queue.resumeFailed"),
                        );
                      }}
                    >
                      <IconSendOutlineRegular />
                    </button>
                  </Tooltip>
                )}
              </div>
            )}
          </>
        );
        return canReorder ? (
          <SortableQueueRow
            key={row.id}
            id={row.id}
            disabled={busy !== null}
            label={t("queue.reorder", { position: index + 1 })}
          >
            {content}
          </SortableQueueRow>
        ) : (
          <li key={row.id} className={css.row}>
            <span className={css.lead} aria-hidden>
              <IconQueueOutlineRegular />
            </span>
            {content}
          </li>
        );
      })}
      {pendingQueue.map((submission) => {
        const display = queueDisplayOf([{ type: "text", text: submission.text }]);
        return (
          <li
            key={submission.requestId}
            className={`${css.row} ${css.pendingRow}`}
            data-submission-echo=""
          >
            <span className={css.lead} aria-hidden>
              <IconQueueOutlineRegular />
            </span>
            {submission.attachments.length > 0 && (
              <span className={css.attachments}>
                {submission.attachments.map((attachment, index) => (
                  <span key={index} className={css.pendingAttachment}>
                    {attachment.type === "image" ? (
                      <img
                        className={css.thumb}
                        src={attachment.value.previewUrl}
                        alt={t("queue.image")}
                      />
                    ) : (
                      <QueueFile
                        attachment={attachment.value}
                        label={t("queue.file", { name: attachment.value.name })}
                      />
                    )}
                    {attachment.upload && <QueueUploadProgress upload={attachment.upload} t={t} />}
                  </span>
                ))}
              </span>
            )}
            <QueueRowPreview display={display} t={t} />
            <span className={css.status} role="status">
              {t("queue.sending")}
            </span>
            {queueMutable && !previewOnly && (
              <div className={css.actions}>
                <button
                  type="button"
                  className={css.action}
                  aria-label={t("queue.edit")}
                  title={t("queue.sending")}
                  disabled
                >
                  <IconEditOutlineRegular size={14} />
                </button>
                <button
                  type="button"
                  className={css.action}
                  aria-label={t("queue.remove")}
                  title={t("queue.sending")}
                  disabled
                >
                  <IconTrashOutlineRegular size={14} />
                </button>
                <button
                  type="button"
                  className={css.action}
                  aria-label={t("queue.steer")}
                  title={t("queue.sending")}
                  disabled
                >
                  <IconSendOutlineRegular />
                </button>
              </div>
            )}
          </li>
        );
      })}
    </ul>
  );
  return (
    <div className={css.dock} data-queue-dock="">
      <div className={css.panel}>
        {queueState?.stale && (
          <div className={css.paused} role="status">
            {t("queue.remoteStale")}
          </div>
        )}
        {pausedLabel !== null && (
          <div className={css.paused} role="status">
            {pausedLabel}
          </div>
        )}
        {canReorder && reorderQueue ? (
          <SortableQueue
            ids={ids}
            t={t}
            onMove={(itemId, order) => {
              void applyAction(itemId, () => reorderQueue(order), t("queue.reorderFailed"));
            }}
          >
            {list}
          </SortableQueue>
        ) : (
          list
        )}
      </div>
    </div>
  );
}

/** Registers queue actions backed by the session-scoped conversation service. */
export const queueDockEntry = {
  name: "conversation-queue-dock",
  inject: ["slots", "conversation", "sessions", "uiConversation"],
  apply(ctx: Context, inputHub: InputHub): void {
    ctx.slots.inject("conversation.input.dock", () =>
      ctx.slots.register(
        {
          name: "conversation.input.dock",
          id: "queue",
          order: 20,
          locale: NS,
          inject: (sessionId: SessionId): QueueDockInjected => {
            const actx = ctx.sessions.scope(sessionId);
            if (actx === undefined)
              throw new Error(`queue dock: session "${sessionId}" resolved no scope`);
            const conversation = actx.get("conversation");
            if (conversation === undefined)
              throw new Error("queue dock: conversation service unavailable");
            const loadImage = (attachment: ImageAttachmentRef) =>
              ctx.uiConversation.imageUrl(sessionId, attachment);
            const reorder = ctx.get("queueMessageEditing")?.reorder;
            return {
              updateQueue: (itemId, action) => conversation.updateQueue(itemId, action),
              ...(reorder && {
                reorderQueue: (ids: readonly MessageId[]) => reorder(sessionId, ids),
              }),
              hasStructuredQueueEdit: () => {
                const controller = ctx.get("conversation") as ConversationController | undefined;
                return (
                  ctx.get("queueMessageEditing") !== undefined &&
                  typeof controller?.restoreStagedDrafts === "function"
                );
              },
              editQueue: async (itemId, target) => {
                // Keep the originating session binding and shell alive across navigation and the delete RPC.
                const reference = ctx.sessions.retain(sessionId, {
                  source: "controllerOperation",
                });
                try {
                  const shell = inputHub.shell(sessionId);
                  if (target.kind === "legacyText") {
                    await conversation.updateQueue(itemId, { kind: "remove" });
                    await restoreQueuedMessageToComposer({
                      sessionId,
                      shell,
                      message: { text: target.text, attachments: [] },
                      imageBlobs: new Map(),
                      ...(target.rpcId === undefined ? {} : { rpcId: target.rpcId }),
                    });
                    return;
                  }
                  const editor = ctx.get("queueMessageEditing");
                  const controller = ctx.get("conversation") as ConversationController | undefined;
                  if (editor === undefined || typeof controller?.restoreStagedDrafts !== "function")
                    throw new Error("queue dock: structured queue editing unavailable");
                  const imageBlobs =
                    target.images.length > 0
                      ? await prefetchQueueImageBlobs(target.images, (attachment) =>
                          ctx.uiConversation.originalImageUrl(sessionId, attachment),
                        )
                      : new Map<string, PrefetchedQueueImage>();
                  if (shell.isDisposed)
                    throw new Error("queue dock: session composer closed before editing");
                  const message = await editor.takeForEdit(sessionId, itemId, target.revision);
                  await restoreQueuedMessageToComposer({
                    sessionId,
                    shell,
                    conversation: controller,
                    message,
                    imageBlobs,
                    ...(target.rpcId === undefined ? {} : { rpcId: target.rpcId }),
                  });
                } finally {
                  reference.release();
                }
              },
              notify: (level, text) => {
                if (ctx.sessions.scope(sessionId) === actx)
                  conversation.input.for(actx).notify(level, text);
              },
              loadImage,
            };
          },
        },
        QueueDock,
      ),
    );
  },
};
