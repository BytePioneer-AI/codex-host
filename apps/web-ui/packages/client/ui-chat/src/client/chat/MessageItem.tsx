import {
  createContext,
  memo,
  useContext,
  useEffect,
  useMemo,
  useState,
  useSyncExternalStore,
} from "react";
import type { ReactNode } from "react";
import { PencilEdit01Icon } from "@hugeicons/core-free-icons";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import {
  responseAnnotationsOf,
  type ResponseAnnotation,
} from "@codexhost/shared-contracts/annotations";
import {
  formatBrowserAnnotationsPrompt,
  type BrowserElementAnnotation,
} from "@codexhost/shared-contracts/browser-annotation";
import { unresolvedDelegationLabels } from "@codexhost/shared-contracts/mentions";
import { ResponseAnnotationChip } from "@deepseek-ai/dsh-client-ui-primitives";
import type { ResponseAnnotationLabels } from "@deepseek-ai/dsh-client-ui-primitives";
import type {
  PendingSubmission,
  PendingSubmissionAttachment,
} from "@deepseek-ai/dsh-api-session-controller/client";
import type { MessageImageSource } from "@deepseek-ai/dsh-client-ui-conversation/client";
import {
  IconChevronDownOutlineRegular,
  IconChevronUpOutlineRegular,
  fileExtension,
  FileTypeIcon,
  JsonBlock,
  projectUserText,
  StateDot,
  TextShimmer,
  useMarkdownDelegate,
  useRowRunningFocus,
  UiIcon,
} from "@deepseek-ai/dsh-client-ui-primitives";
import type {
  SentMessageEditing,
  ChatLinks,
  ChatNodeOwnerProps,
  ChatNodeViewProps,
  ChatViewSlotProps,
} from "../contract/slots.ts";
import { annotationLabels } from "../markdown-labels.ts";
import type {
  ChatNodeStore,
  ModelRetryNode,
  TurnErrorNode,
  UserMessageNode,
} from "../contract/snapshot.ts";
import { BrowserHandbackNotice } from "./BrowserHandbackNotice.tsx";
import { GroupContextMessage } from "./GroupContextMessage.tsx";
import { ScheduledRunNotice } from "./ScheduledRunNotice.tsx";
import { UiCardReceiptNotice } from "./UiCardReceiptNotice.tsx";
import { ThreadWatchNotice } from "./ThreadWatchNotice.tsx";
import { CompactionItem } from "./CompactionItem.tsx";
import { ContextInjectionRow } from "./ContextInjectionRow.tsx";
import { MessageIconActions } from "./MessageIconActions.tsx";
import { clampMultiClickSelection } from "./response-selection.ts";
import { useTurnMessageTime } from "./turn-message-time.ts";
import { SentMessageEditor } from "./SentMessageEditor.tsx";
import { SentBrowserAnnotationChips } from "./SentBrowserAnnotationChips.tsx";
import { MessageRewindControl } from "./MessageRewindControl.tsx";
import { fileNativePath, sentFileOpenPath, sentFileSizeLabel } from "./sent-file-open.ts";
import { useUserBubbleCollapse } from "./use-user-bubble-collapse.ts";
import { resolveUserBubbleEnvelope, userBubbleText } from "./user-bubble-text.ts";
import css from "./MessageItem.module.css";

type UserImage = Extract<UserMessageNode["content"][number], { type: "image" }>;
type UserFile = Extract<UserMessageNode["content"][number], { type: "file" }>;

type PresentedAttachment = (
  | { readonly type: "image"; readonly image: MessageImageSource }
  | { readonly type: "file"; readonly file: UserFile["attachment"] }
) & { readonly upload?: PendingSubmissionAttachment["upload"] };

const UI_CARD_NODE_SOURCE_KIND = "codexhost-ui-card";
const EMPTY_RENDERED_UI_CARD_IDS: ReadonlySet<string> = new Set();

/** Card IDs currently rendered in the active chat transcript so duplicate 1:1 receipt bubbles stay hidden. */
export const RenderedUiCardIdsContext = createContext<ReadonlySet<string>>(
  EMPTY_RENDERED_UI_CARD_IDS,
);

function uiCardIdOfNode(node: ReturnType<ChatNodeStore["get"]>): string | undefined {
  if (node === undefined || node.visibility === "hidden") return undefined;
  if (node.kind === "ui-card") {
    const data = node.data as { readonly cardId?: unknown } | undefined;
    return typeof data?.cardId === "string" && data.cardId.length > 0 ? data.cardId : undefined;
  }
  if (node.kind === "user") {
    const data = node.data as {
      readonly source?: { readonly kind?: unknown; readonly cardId?: unknown };
    };
    if (
      data.source?.kind === UI_CARD_NODE_SOURCE_KIND &&
      typeof data.source.cardId === "string" &&
      data.source.cardId.length > 0
    ) {
      return data.source.cardId;
    }
  }
  return undefined;
}

/** Collect all UI Card IDs present in the currently loaded transcript window. */
export function collectRenderedUiCardIds(
  order: readonly string[],
  nodeStore: ChatNodeStore,
): ReadonlySet<string> {
  let ids: Set<string> | undefined;
  for (const key of order) {
    const cardId = uiCardIdOfNode(nodeStore.get(key));
    if (cardId !== undefined) {
      ids ??= new Set();
      ids.add(cardId);
    }
  }
  return ids ?? EMPTY_RENDERED_UI_CARD_IDS;
}

/** Whether a transcript node is a plain 1:1 UI Card receipt already represented by a rendered card. */
export function isSuppressedUiCardReceiptNode(
  node: ReturnType<ChatNodeStore["get"]>,
  renderedUiCardIds: ReadonlySet<string>,
): boolean {
  if (renderedUiCardIds.size === 0 || node === undefined) return false;
  if (node.kind !== "user" && node.kind !== "steering") return false;
  const data = node.data as {
    readonly content?: readonly unknown[];
    readonly responseAnnotations?: readonly unknown[];
  };
  if (!Array.isArray(data.content)) return false;
  if (Array.isArray(data.responseAnnotations) && data.responseAnnotations.length > 0) {
    return false;
  }
  const { rawTexts, attachments, rest } = contentParts(data.content);
  if (attachments.length > 0 || rest.length > 0) return false;
  const { uiCardReceipts, browserAnnotations } = resolveUserBubbleEnvelope(rawTexts);
  if (browserAnnotations.length > 0) return false;
  return (
    uiCardReceipts !== null &&
    uiCardReceipts.length > 0 &&
    uiCardReceipts.every((receipt) => renderedUiCardIds.has(receipt.cardId))
  );
}

function subscribeToNothing(): () => void {
  return () => undefined;
}

function SentFileCard({
  file,
  upload,
  onOpenFile,
  t,
}: {
  file: UserFile["attachment"];
  upload: PendingSubmissionAttachment["upload"];
  onOpenFile: ((path: string) => void) | undefined;
  t: ChatViewSlotProps["t"];
}) {
  const uploadState = useSyncExternalStore(upload?.subscribe ?? subscribeToNothing, () =>
    upload === undefined ? undefined : upload.getSnapshot(),
  );
  const path = sentFileOpenPath(file, uploadState);
  const meta = [fileExtension(file.name).toUpperCase().slice(0, 8), sentFileSizeLabel(file)]
    .filter(Boolean)
    .join(" ");
  const body = (
    <>
      <FileTypeIcon path={file.name} className={css.fileIcon} />
      <span className={css.fileContent}>
        <span className={css.fileName}>{file.name}</span>
        {meta !== "" && <span className={css.fileMeta}>{meta}</span>}
      </span>
    </>
  );
  const title = path ?? fileNativePath(file) ?? file.name;
  if (path === undefined || onOpenFile === undefined) {
    return (
      <span className={css.fileCard} title={title}>
        {body}
      </span>
    );
  }
  return (
    <button
      type="button"
      className={css.fileCard}
      title={title}
      aria-label={t("chat.openFile", { path: file.name })}
      onClick={() => onOpenFile(path)}
    >
      {body}
    </button>
  );
}

function AttachmentUploadProgress({
  upload,
  t,
}: {
  upload: NonNullable<PendingSubmissionAttachment["upload"]>;
  t: ChatViewSlotProps["t"];
}) {
  const state = useSyncExternalStore(upload.subscribe, upload.getSnapshot);
  if (state?.status !== "uploading") return null;
  return (
    <span className={css.fileMeta} role="status" data-upload-progress>
      {state.total === undefined || state.total === 0
        ? t("message.uploading")
        : t("message.uploadingPercent", {
            percent: Math.round(Math.min(1, (state.loaded ?? 0) / state.total) * 100),
          })}
    </span>
  );
}

function contentParts(content: readonly unknown[]): {
  rawTexts: string[];
  attachments: PresentedAttachment[];
  rest: unknown[];
} {
  const rawTexts: string[] = [];
  const attachments: PresentedAttachment[] = [];
  const rest: unknown[] = [];
  for (const block of content) {
    const b = block as { type?: string; text?: string; attachment?: unknown };
    if (b.type === "text" && typeof b.text === "string") rawTexts.push(b.text);
    else if (b.type === "image" && b.attachment !== undefined) {
      attachments.push({ type: "image", image: { attachment: (b as UserImage).attachment } });
    } else if (b.type === "file" && b.attachment !== undefined) {
      attachments.push({ type: "file", file: (b as UserFile).attachment });
    } else rest.push(block);
  }
  return { rawTexts, attachments, rest };
}

function retrySeconds(milliseconds: number): number {
  return Math.max(1, Math.ceil(milliseconds / 1_000));
}

interface RetryCountdown {
  deadline: number;
  seconds: number;
}

function failureMessage(message: string, code: unknown, t: ChatViewSlotProps["t"]): string {
  if (code === "ACCOUNT_SIGNED_OUT") return t("message.failure.accountSignedOut");
  if (code === "ACCOUNT_SIGN_IN_REQUIRED") return t("message.failure.accountSignInRequired");
  if (code === "QUOTA" || code === "ACCOUNT_QUOTA") return t("message.failure.quota");
  return code === "AUTH" ? t("message.failure.auth") : message;
}

function ModelRetryItem({
  node,
  active,
  t,
}: {
  node: ModelRetryNode;
  active: boolean;
  t: ChatViewSlotProps["t"];
}) {
  // Anchor the host-scheduled delay to this browser's first render of the
  // retry node. Host event time and Date.now() may belong to different clocks.
  const deadline = useMemo(() => Date.now() + node.delayMs, [node.delayMs, node.seq]);
  const scheduledSeconds = retrySeconds(node.delayMs);
  const maximum = node.mode === "normal" ? node.maxRetries : "∞";
  const [countdown, setCountdown] = useState<RetryCountdown>(() => ({
    deadline,
    seconds: retrySeconds(deadline - Date.now()),
  }));
  const remainingSeconds =
    countdown.deadline === deadline ? countdown.seconds : retrySeconds(deadline - Date.now());

  useEffect(() => {
    if (!active) return;
    const updateCountdown = (): number => {
      const next = retrySeconds(deadline - Date.now());
      setCountdown((current) =>
        current.deadline === deadline && current.seconds === next
          ? current
          : { deadline, seconds: next },
      );
      return next;
    };
    if (updateCountdown() === 1) return;
    const timer = window.setInterval(() => {
      if (updateCountdown() === 1) window.clearInterval(timer);
    }, 250);
    return () => {
      window.clearInterval(timer);
    };
  }, [active, deadline]);

  const label = active
    ? t("message.retry.active")
    : node.retryState === "cancelled"
      ? t("message.retry.cancelled")
      : node.retryState === "started"
        ? t("message.retry.started")
        : t("message.retry.scheduled");
  const seconds = active ? remainingSeconds : scheduledSeconds;

  const focus = useRowRunningFocus();
  const shimmer = active && (focus === null ? true : focus.shimmer);

  return (
    <details className={css.retryRow} data-active={active || undefined}>
      <summary className={css.retrySummary}>
        <span className={css.retryText} role="status">
          <TextShimmer active={shimmer}>
            {t("message.retry.status", { label, retry: node.retry, maximum, seconds })}
          </TextShimmer>
        </span>
      </summary>
      <div className={css.retryDetails}>
        <div>
          <span className={css.retryDetailLabel}>{t("message.retry.delay")}</span>
          {t("duration.milliseconds", { milliseconds: Math.round(node.delayMs) })}
        </div>
        <div>
          <span className={css.retryDetailLabel}>{t("message.retry.failure")}</span>
          {failureMessage(node.failure.message, node.failure.code, t)}
        </div>
      </div>
    </details>
  );
}

/** Persistent, turn-positioned feedback for a terminal failure. */
function TurnErrorItem({ node, t }: { node: TurnErrorNode; t: ChatViewSlotProps["t"] }) {
  return (
    <div className={css.turnErrorRow} role="status">
      <StateDot state="error" className={css.turnErrorDot} />
      <div className={css.turnErrorCopy}>
        <span className={css.turnErrorTitle}>
          {node.code === "ACCOUNT_SIGNED_OUT"
            ? t("message.accountStopped")
            : t("message.turnError")}
        </span>
        <span className={css.turnErrorMessage}>{failureMessage(node.message, node.code, t)}</span>
      </div>
      {node.code !== undefined && <code className={css.turnErrorCode}>{node.code}</code>}
    </div>
  );
}

/** Persistent, turn-positioned notice for a turn ended at the output-token cap. */
function TurnMaxTokensItem({ t }: { t: ChatViewSlotProps["t"] }) {
  return (
    <div className={css.turnErrorRow} role="status">
      <StateDot state="warning" className={css.turnErrorDot} />
      <div className={css.turnErrorCopy}>
        <span className={css.maxTokensTitle}>{t("message.maxTokens")}</span>
        <span className={css.turnErrorMessage}>{t("message.maxTokens.hint")}</span>
      </div>
    </div>
  );
}

/** Right-aligned bubble shared by user and steering rows. */
function UserStyleBubble({
  content,
  bubbleKey,
  renderMessageImages,
  actions,
  pending = false,
  echo = false,
  referenceLabels = [],
  skillNames = [],
  responseAnnotations = [],
  previewAttachments,
  references,
  links,
  sessionId,
  editor,
  onOpenFile,
  t,
}: {
  content: readonly unknown[];
  /** Stable node key for preserving manual expand/collapse across virtual row unmount. */
  bubbleKey?: string | undefined;
  /** Selected passages the message carried, shown above the bubble. */
  responseAnnotations?: readonly ResponseAnnotation[] | undefined;
  links?: ChatLinks | undefined;
  sessionId?: SessionId | undefined;
  editor?: ReactNode;
  renderMessageImages: ChatNodeOwnerProps["renderMessageImages"];
  /** Copy the displayed text; offer editing only for recoverable input. */
  actions?: (
    copyText: string,
    sourceText: string | null,
    browserAnnotations: readonly BrowserElementAnnotation[],
  ) => ReactNode;
  /** Whether this is the Host-authoritative pre-admission steering projection. */
  pending?: boolean;
  /** Whether this is a local submission echo (invisible marker; the echo renders exactly like its durable replacement). */
  echo?: boolean;
  /** Exact session mention labels associated by the adjacent recall node. */
  referenceLabels?: readonly string[];
  /** Skill names the step's `skill-invocation` injections loaded for this message. */
  skillNames?: readonly string[];
  /** Local submission-echo attachments replacing the content-derived attachment sequence. */
  previewAttachments?: readonly PresentedAttachment[];
  references?: Pick<ChatNodeOwnerProps, "openFile" | "openSkill">;
  /** Opens one sent file through the session's existing preview. */
  onOpenFile?: ((path: string) => void) | undefined;
  t: ChatViewSlotProps["t"];
}): ReactNode {
  const { rawTexts, attachments: contentAttachments, rest } = contentParts(content);
  const {
    text,
    browserAnnotations,
    notice,
    browserHandback,
    groupContext,
    scheduleDelivery,
    uiCardReceipts,
  } = resolveUserBubbleEnvelope(rawTexts);
  const renderedUiCardIds = useContext(RenderedUiCardIdsContext);
  const visibleUiCardReceipts = uiCardReceipts
    ? uiCardReceipts.filter((receipt) => !renderedUiCardIds.has(receipt.cardId))
    : null;
  const { resolveLink } = useMarkdownDelegate();
  const { copyText, editText = text, replies } = userBubbleText(text);
  const attachments = previewAttachments ?? contentAttachments;
  const compactImages = attachments.length > 1;
  const truncated = (total: number): string => t("json.truncated", { total });
  const showBubble = text !== "" || rest.length > 0;
  const isCenteredNotice = Boolean(notice || browserHandback);
  const canCollapse =
    !notice &&
    !browserHandback &&
    !groupContext &&
    !scheduleDelivery &&
    !uiCardReceipts &&
    !editor &&
    showBubble;
  const collapse = useUserBubbleCollapse(
    canCollapse,
    `${editText ?? text}\0${String(rest.length)}`,
    bubbleKey,
  );
  if (
    uiCardReceipts &&
    visibleUiCardReceipts !== null &&
    visibleUiCardReceipts.length === 0 &&
    !editor &&
    attachments.length === 0 &&
    rest.length === 0 &&
    responseAnnotations.length === 0 &&
    browserAnnotations.length === 0
  ) {
    return null;
  }
  return (
    <div
      className={isCenteredNotice ? css.noticeRow : css.userRow}
      data-pending-steering={pending || undefined}
      data-submission-echo={echo || undefined}
    >
      <div className={isCenteredNotice ? css.noticeStack : css.userStack}>
        {responseAnnotations.length > 0 && (
          <div className={css.annotationRow} data-message-annotations>
            {responseAnnotations.map((annotation, index) => (
              <ResponseAnnotationChip
                key={`${String(index)}:${annotation.text}`}
                index={index + 1}
                annotation={annotation}
                labels={annotationLabels(t)}
              />
            ))}
          </div>
        )}
        {browserAnnotations.length > 0 && (
          <SentBrowserAnnotationChips annotations={browserAnnotations} t={t} />
        )}
        {attachments.length > 0 && (
          <div className={css.attachmentRow} data-message-attachments>
            {attachments.map((attachment, index) => (
              <div className={css.pendingAttachment} key={index}>
                {attachment.type === "image" ? (
                  renderMessageImages({
                    images: [attachment.image],
                    align: "end",
                    compact: compactImages,
                  })
                ) : (
                  <SentFileCard
                    file={attachment.file}
                    upload={attachment.upload}
                    onOpenFile={onOpenFile}
                    t={t}
                  />
                )}
                {attachment.upload && <AttachmentUploadProgress upload={attachment.upload} t={t} />}
              </div>
            ))}
          </div>
        )}
        {editor ??
          (showBubble &&
            (notice ? (
              <div
                onClick={(event) => {
                  if (event.detail >= 2) clampMultiClickSelection(event.currentTarget);
                }}
              >
                <ThreadWatchNotice sections={notice} links={links} sessionId={sessionId} t={t} />
                {rest.map((block, i) => (
                  <JsonBlock
                    key={i}
                    label={t("message.extraBlock")}
                    payload={block}
                    truncatedLabel={truncated}
                  />
                ))}
              </div>
            ) : browserHandback ? (
              <div
                className={css.structuredEnvelope}
                onClick={(event) => {
                  if (event.detail >= 2) clampMultiClickSelection(event.currentTarget);
                }}
              >
                <BrowserHandbackNotice notice={browserHandback} t={t} />
                {rest.map((block, i) => (
                  <JsonBlock
                    key={i}
                    label={t("message.extraBlock")}
                    payload={block}
                    truncatedLabel={truncated}
                  />
                ))}
              </div>
            ) : groupContext ? (
              <div
                className={css.structuredEnvelope}
                onClick={(event) => {
                  if (event.detail >= 2) clampMultiClickSelection(event.currentTarget);
                }}
              >
                <GroupContextMessage context={groupContext} t={t} />
                {rest.map((block, i) => (
                  <JsonBlock
                    key={i}
                    label={t("message.extraBlock")}
                    payload={block}
                    truncatedLabel={truncated}
                  />
                ))}
              </div>
            ) : scheduleDelivery ? (
              <div
                className={css.structuredEnvelope}
                onClick={(event) => {
                  if (event.detail >= 2) clampMultiClickSelection(event.currentTarget);
                }}
              >
                <ScheduledRunNotice delivery={scheduleDelivery} t={t} />
                {rest.map((block, i) => (
                  <JsonBlock
                    key={i}
                    label={t("message.extraBlock")}
                    payload={block}
                    truncatedLabel={truncated}
                  />
                ))}
              </div>
            ) : uiCardReceipts ? (
              <div
                className={css.structuredEnvelope}
                onClick={(event) => {
                  if (event.detail >= 2) clampMultiClickSelection(event.currentTarget);
                }}
              >
                {(visibleUiCardReceipts ?? uiCardReceipts).map((receipt) => (
                  <UiCardReceiptNotice key={receipt.cardId} receipt={receipt} t={t} />
                ))}
                {rest.map((block, i) => (
                  <JsonBlock
                    key={i}
                    label={t("message.extraBlock")}
                    payload={block}
                    truncatedLabel={truncated}
                  />
                ))}
              </div>
            ) : (
              <div
                ref={collapse.bubbleRef}
                className={
                  collapse.collapsible ? `${css.bubble} ${css.bubbleCollapsible}` : css.bubble
                }
                data-user-bubble=""
                data-user-bubble-collapsed={collapse.collapsed || undefined}
              >
                <div
                  ref={collapse.contentRef}
                  className={
                    collapse.collapsed
                      ? `${css.bubbleContent} ${css.bubbleContentCollapsed}`
                      : css.bubbleContent
                  }
                  onClick={(event) => {
                    if (event.detail >= 2) clampMultiClickSelection(event.currentTarget);
                  }}
                >
                  {replies
                    ? replies.map(({ question, answer }, index) => (
                        <div className={css.questionReply} key={index}>
                          <div className={css.quotedQuestion}>{question}</div>
                          {answer}
                        </div>
                      ))
                    : projectUserText(
                        text,
                        referenceLabels,
                        skillNames,
                        "skill",
                        references,
                        true,
                        unresolvedDelegationLabels(content),
                        resolveLink ??
                          (sessionId !== undefined
                            ? links?.resolveForSession?.(sessionId)
                            : undefined) ??
                          links?.resolve,
                      )}
                  {rest.map((block, i) => (
                    <JsonBlock
                      key={i}
                      label={t("message.extraBlock")}
                      payload={block}
                      truncatedLabel={truncated}
                    />
                  ))}
                </div>
                {collapse.collapsible && (
                  <div
                    className={
                      collapse.expanded
                        ? `${css.bubbleToggleRow} ${css.bubbleToggleRowExpanded}`
                        : css.bubbleToggleRow
                    }
                    data-user-bubble-toggle-row
                  >
                    <button
                      type="button"
                      className={css.bubbleToggle}
                      aria-expanded={collapse.expanded}
                      data-user-bubble-toggle
                      onClick={collapse.toggle}
                    >
                      <span>{collapse.expanded ? t("message.collapse") : t("message.expand")}</span>
                      {collapse.expanded ? (
                        <IconChevronUpOutlineRegular className={css.bubbleToggleIcon} />
                      ) : (
                        <IconChevronDownOutlineRegular className={css.bubbleToggleIcon} />
                      )}
                    </button>
                  </div>
                )}
              </div>
            )))}
        {referenceLabels.length > 0 && (
          <div className={css.referenceSummary}>
            {t("message.referenceSummary", {
              labels: referenceLabels.join(t("message.referenceSeparator")),
            })}
          </div>
        )}
      </div>
      {!isCenteredNotice && actions?.(copyText, editText, browserAnnotations)}
    </div>
  );
}

/**
 * Render one Host-authoritative pending steering item with the same visual
 * language as its eventual durable transcript node.
 * @param props - Pending message content and conversation translator.
 * @returns the pending steering bubble.
 */
export function PendingSteeringBubble({
  content,
  renderMessageImages,
  onOpenFile,
  t,
}: {
  content: readonly unknown[];
  renderMessageImages: ChatNodeOwnerProps["renderMessageImages"];
  onOpenFile?: ((path: string) => void) | undefined;
  t: ChatViewSlotProps["t"];
}): ReactNode {
  const responseAnnotations = useMemo(() => {
    const out: ResponseAnnotation[] = [];
    for (const block of content) {
      const b = block as { type?: string; text?: string };
      if (b.type === "text" && typeof b.text === "string") {
        out.push(...responseAnnotationsOf(b.text));
      }
    }
    return out;
  }, [content]);
  return (
    <UserStyleBubble
      content={content}
      responseAnnotations={responseAnnotations}
      renderMessageImages={renderMessageImages}
      onOpenFile={onOpenFile}
      pending
      t={t}
      actions={(text) => (
        <MessageIconActions text={text} clock="start" className={css.actions} t={t} />
      )}
    />
  );
}

/**
 * Render one local transcript or steering submission echo with the same
 * visual language and surface marker as the Host occurrence that replaces
 * it: draft text plus object-URL previews, visible from the submit click
 * until the durable `user/message` or steering occurrence renders.
 * @param props - the session snapshot's pending submission and render seats.
 * @returns the echoed user bubble.
 */
export function PendingSubmissionBubble({
  submission,
  renderMessageImages,
  onOpenFile,
  t,
}: {
  submission: PendingSubmission;
  renderMessageImages: ChatNodeOwnerProps["renderMessageImages"];
  onOpenFile?: ((path: string) => void) | undefined;
  t: ChatViewSlotProps["t"];
}): ReactNode {
  const content = useMemo(
    () => (submission.text === "" ? [] : [{ type: "text", text: submission.text }]),
    [submission.text],
  );
  const responseAnnotations = useMemo(
    () => responseAnnotationsOf(submission.text),
    [submission.text],
  );
  const previewAttachments = useMemo<readonly PresentedAttachment[]>(
    () =>
      submission.attachments.map((attachment) => ({
        upload: attachment.upload,
        ...(attachment.type === "image"
          ? {
              type: "image" as const,
              image: {
                preview: {
                  url: attachment.value.previewUrl,
                  ...(attachment.value.name === undefined ? {} : { name: attachment.value.name }),
                  ...(attachment.value.width === undefined
                    ? {}
                    : { width: attachment.value.width }),
                  ...(attachment.value.height === undefined
                    ? {}
                    : { height: attachment.value.height }),
                },
              },
            }
          : { type: "file" as const, file: attachment.value }),
      })),
    [submission.attachments],
  );
  return (
    <UserStyleBubble
      content={content}
      responseAnnotations={responseAnnotations}
      previewAttachments={previewAttachments}
      renderMessageImages={renderMessageImages}
      onOpenFile={onOpenFile}
      pending={submission.placement === "steering"}
      echo
      t={t}
      actions={(text) => (
        <MessageIconActions
          text={text}
          time={submission.time}
          clock="start"
          className={css.actions}
          t={t}
        />
      )}
    />
  );
}

/** User and admitted-steering keyed Chat renderer. */
export const UserMessageNodeView = memo(function UserMessageNodeView({
  node,
  renderMessageImages,
  openFile,
  openSkill,
  messageEditing,
  messageRewind,
  useProjection,
  links,
  sessionId,
  t,
}: ChatNodeViewProps<"user" | "steering"> & {
  links?: ChatLinks | undefined;
  sessionId?: SessionId | undefined;
}) {
  const data = node.data;
  const turn =
    node.location.kind === "turn" || node.location.kind === "step"
      ? node.location.turn.turn
      : undefined;
  const time = useTurnMessageTime(useProjection, turn, "start");
  return (
    <UserStyleBubble
      content={data.content}
      bubbleKey={node.key}
      editor={
        messageEditing?.draft?.seq === data.seq ? (
          <SentMessageEditor editing={messageEditing} t={t} />
        ) : undefined
      }
      references={{ openFile, openSkill }}
      links={links}
      sessionId={sessionId}
      onOpenFile={openFile}
      renderMessageImages={renderMessageImages}
      responseAnnotations={data.responseAnnotations}
      {...(data.referenceLabels === undefined ? {} : { referenceLabels: data.referenceLabels })}
      {...(data.skillNames === undefined ? {} : { skillNames: data.skillNames })}
      t={t}
      actions={(text, sourceText, browserAnnotations) => (
        <MessageIconActions
          extraActions={
            node.kind === "user" ? (
              <>
                {messageRewind?.targets.has(data.seq) && (
                  <MessageRewindControl
                    seq={data.seq}
                    fallbackText={
                      browserAnnotations.length > 0
                        ? formatBrowserAnnotationsPrompt(sourceText ?? text, browserAnnotations)
                        : (sourceText ?? text)
                    }
                    rewind={messageRewind}
                    t={t}
                  />
                )}
                {sourceText !== null &&
                  messageEditing?.targetSeq === data.seq &&
                  !messageEditing.draft && (
                    <button
                      type="button"
                      className={css.editAction}
                      aria-label={t("message.edit")}
                      title={t("message.edit")}
                      onClick={() =>
                        messageEditing.begin(
                          data.seq,
                          sourceText,
                          data.content,
                          data.responseAnnotations,
                          browserAnnotations,
                        )
                      }
                    >
                      <UiIcon icon={PencilEdit01Icon} />
                    </button>
                  )}
              </>
            ) : null
          }
          text={text}
          time={node.kind === "user" ? time : undefined}
          clock="start"
          className={css.actions}
          t={t}
        />
      )}
    />
  );
});

/** Retain the edited message's attachment presentation if Host removed its transcript node. */
export function SentMessageRecovery({
  editing,
  renderMessageImages,
  onOpenFile,
  t,
}: {
  editing: SentMessageEditing;
  renderMessageImages: ChatNodeOwnerProps["renderMessageImages"];
  onOpenFile?: ((path: string) => void) | undefined;
  t: ChatViewSlotProps["t"];
}) {
  return (
    <UserStyleBubble
      content={editing.draft?.content ?? []}
      responseAnnotations={editing.draft?.responseAnnotations}
      renderMessageImages={renderMessageImages}
      onOpenFile={onOpenFile}
      editor={<SentMessageEditor editing={editing} t={t} />}
      t={t}
    />
  );
}

/** Injected-context keyed Chat renderer. */
export const ContextMessageNodeView = memo(function ContextMessageNodeView({
  node,
  t,
}: ChatNodeViewProps<"context">) {
  const data = node.data;
  return (
    <ContextInjectionRow
      content={data.content}
      source={data.source}
      producer={data.producer}
      form={data.form}
      t={t}
    />
  );
});

/** Automatic compaction keyed Chat renderer. */
export const CompactionNodeView = memo(function CompactionNodeView({
  node,
  t,
}: ChatNodeViewProps<"compaction">) {
  return <CompactionItem node={node.data} t={t} />;
});

/** Correlated retry-chain keyed Chat renderer. */
export const RetryNodeView = memo(function RetryNodeView({
  node,
  t,
}: ChatNodeViewProps<"model-retry">) {
  const data = node.data;
  return (
    <ModelRetryItem node={data.current} active={data.current.retryState === "scheduled"} t={t} />
  );
});

/** Terminal turn-error keyed Chat renderer. */
export const TurnErrorNodeView = memo(function TurnErrorNodeView({
  node,
  t,
}: ChatNodeViewProps<"turn-error">) {
  return <TurnErrorItem node={node.data} t={t} />;
});

/** Max-tokens turn-end notice keyed Chat renderer. */
export const TurnMaxTokensNodeView = memo(function TurnMaxTokensNodeView({
  t,
}: ChatNodeViewProps<"turn-max-tokens">) {
  return <TurnMaxTokensItem t={t} />;
});

/** Explicit unknown-surface keyed Chat renderer. */
export const UnknownNodeView = memo(function UnknownNodeView({
  node,
  t,
}: ChatNodeViewProps<"unknown">) {
  const data = node.data;
  return (
    <div className={css.contextRow}>
      <JsonBlock
        label={t("message.unknownSurface", { type: data.type })}
        payload={data.data}
        truncatedLabel={(total) => t("json.truncated", { total })}
      />
    </div>
  );
});
