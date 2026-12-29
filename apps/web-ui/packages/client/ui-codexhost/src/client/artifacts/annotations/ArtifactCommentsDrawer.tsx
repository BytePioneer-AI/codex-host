/** Right-rail annotation drawer grouped into Draft / Sent / Resolved with inline edit, reply, resolve, and batch send. */
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import clsx from "clsx";
import {
  ArrowUp02Icon,
  CheckmarkCircle02Icon,
  Comment01Icon,
  Delete02Icon,
  Message01Icon,
  PencilEdit01Icon,
  SentIcon,
} from "@hugeicons/core-free-icons";
import type {
  ArtifactCommentAnchor,
  ArtifactCommentRecord,
} from "@codexhost/shared-contracts/artifacts";
import {
  IconCloseOutlineRegular,
  Skeleton,
  UiIcon,
  observeComposition,
} from "@deepseek-ai/dsh-client-ui-primitives";
import { formatArtifactRelativeTime } from "../artifact-format.ts";
import {
  artifactsStore,
  resolveAvailableAskTargets,
  resolveDefaultAskTarget,
  type ArtifactAskTarget,
} from "../artifacts-store.ts";
import type { ArtifactsTranslate } from "../locales.ts";
import { buildDocumentAnnotationIndexMap } from "../viewer/document-annotation-highlights.ts";
import { summarizeCommentAnchor } from "./artifact-comments-store.ts";
import css from "./ArtifactCommentsDrawer.module.css";

export interface ArtifactCommentsDrawerProps {
  readonly comments: readonly ArtifactCommentRecord[];
  readonly loading: boolean;
  readonly isDeleted: boolean;
  readonly selectedCommentId?: string | null | undefined;
  readonly surface: "rail" | "sheet";
  readonly originThreadId?: string | null | undefined;
  readonly projectPath?: string | null | undefined;
  readonly onSendDrafts?: ((target: ArtifactAskTarget) => Promise<void> | void) | undefined;
  readonly sendingDrafts?: boolean | undefined;
  readonly onSelectComment?: ((commentId: string) => void) | undefined;
  readonly onCreateGeneral: (anchor: ArtifactCommentAnchor, body: string) => Promise<void>;
  readonly onCreateAndSendGeneral?:
    | ((anchor: ArtifactCommentAnchor, body: string, target?: ArtifactAskTarget) => Promise<void>)
    | undefined;
  readonly onUpdateDraft: (commentId: string, body: string) => Promise<void>;
  readonly onDeleteDraft: (commentId: string) => Promise<void>;
  readonly onReply: (commentId: string, body: string) => Promise<void>;
  readonly onToggleResolve: (commentId: string, resolved: boolean) => Promise<void>;
  readonly onClose: () => void;
  readonly t: ArtifactsTranslate;
}

function targetLabelKey(
  target: ArtifactAskTarget,
): "viewer.askAgentTargetOrigin" | "viewer.askAgentTargetCurrent" | "viewer.askAgentTargetNew" {
  switch (target) {
    case "origin":
      return "viewer.askAgentTargetOrigin";
    case "current":
      return "viewer.askAgentTargetCurrent";
    case "new":
      return "viewer.askAgentTargetNew";
  }
}

export function ArtifactCommentsDrawer({
  comments,
  loading,
  isDeleted,
  selectedCommentId,
  surface,
  originThreadId,
  onSendDrafts,
  sendingDrafts,
  onSelectComment,
  onCreateGeneral,
  onCreateAndSendGeneral,
  onUpdateDraft,
  onDeleteDraft,
  onReply,
  onToggleResolve,
  onClose,
  t,
}: ArtifactCommentsDrawerProps): ReactNode {
  const [newBody, setNewBody] = useState("");
  const [submittingNew, setSubmittingNew] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editDraft, setEditDraft] = useState("");
  const [replyingId, setReplyingId] = useState<string | null>(null);
  const [replyDraft, setReplyDraft] = useState("");
  const [busyId, setBusyId] = useState<string | null>(null);
  const [localSending, setLocalSending] = useState(false);
  const manualTargetRef = useRef(false);
  const mountedRef = useRef(true);
  const generalInputRef = useRef<HTMLTextAreaElement | null>(null);
  const compositionRef = useRef<ReturnType<typeof observeComposition> | null>(null);

  useSyncExternalStore(
    artifactsStore.subscribe,
    artifactsStore.getSnapshot,
    artifactsStore.getSnapshot,
  );

  const hasOriginThread = (originThreadId?.trim().length ?? 0) > 0;
  const hasCurrentThread = artifactsStore.hasCurrentThread();
  const inLibrary = artifactsStore.isLibraryActive();

  const availableTargets = useMemo(
    () => resolveAvailableAskTargets({ hasOriginThread, hasCurrentThread }),
    [hasOriginThread, hasCurrentThread],
  );
  const defaultTarget = resolveDefaultAskTarget({
    hasOriginThread,
    hasCurrentThread,
    inLibrary,
  });

  const [selectedTarget, setSelectedTarget] = useState<ArtifactAskTarget>(defaultTarget);
  const effectiveTarget = availableTargets.includes(selectedTarget)
    ? selectedTarget
    : defaultTarget;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (!manualTargetRef.current) {
      setSelectedTarget(defaultTarget);
    }
  }, [defaultTarget]);

  useEffect(() => {
    const textarea = generalInputRef.current;
    if (textarea === null) return;
    const guard = observeComposition(textarea.ownerDocument);
    compositionRef.current = guard;
    return () => {
      guard.dispose();
      if (compositionRef.current === guard) compositionRef.current = null;
    };
  }, [isDeleted]);

  const drafts = comments.filter((c) => c.status === "draft");
  const sent = comments.filter((c) => c.status === "sent");
  const resolved = comments.filter((c) => c.status === "resolved");
  const annotationIndexMap = useMemo(() => buildDocumentAnnotationIndexMap(comments), [comments]);

  const isSendingDrafts = sendingDrafts === true || localSending;
  const canCreateAndSend = onCreateAndSendGeneral !== undefined || onSendDrafts !== undefined;
  const canSubmitGeneral = !submittingNew && !isSendingDrafts && newBody.trim().length > 0;

  const handleSelectTarget = useCallback((target: ArtifactAskTarget) => {
    manualTargetRef.current = true;
    setSelectedTarget(target);
  }, []);

  const handleSendDrafts = useCallback(async () => {
    if (onSendDrafts === undefined || drafts.length === 0 || isSendingDrafts) return;
    setLocalSending(true);
    try {
      await onSendDrafts(effectiveTarget);
    } finally {
      if (mountedRef.current) setLocalSending(false);
    }
  }, [drafts.length, effectiveTarget, isSendingDrafts, onSendDrafts]);

  const handleSubmitGeneral = async (): Promise<void> => {
    const trimmed = newBody.trim();
    if (trimmed.length === 0 || submittingNew || isSendingDrafts) return;
    setSubmittingNew(true);
    try {
      await onCreateGeneral({ kind: "general" }, trimmed);
      if (mountedRef.current) setNewBody("");
    } finally {
      if (mountedRef.current) setSubmittingNew(false);
    }
  };

  const handleSubmitAndSendGeneral = async (): Promise<void> => {
    const trimmed = newBody.trim();
    if (trimmed.length === 0 || submittingNew || isSendingDrafts) return;
    setSubmittingNew(true);
    try {
      if (onCreateAndSendGeneral !== undefined) {
        await onCreateAndSendGeneral({ kind: "general" }, trimmed, effectiveTarget);
        if (mountedRef.current) setNewBody("");
      } else {
        await onCreateGeneral({ kind: "general" }, trimmed);
        if (mountedRef.current) setNewBody("");
        if (onSendDrafts !== undefined) {
          setLocalSending(true);
          try {
            await onSendDrafts(effectiveTarget);
          } finally {
            if (mountedRef.current) setLocalSending(false);
          }
        }
      }
    } finally {
      if (mountedRef.current) setSubmittingNew(false);
    }
  };

  const handleSaveEdit = (commentId: string): void => {
    const trimmed = editDraft.trim();
    if (trimmed.length === 0 || busyId === commentId) return;
    setBusyId(commentId);
    void onUpdateDraft(commentId, trimmed).finally(() => {
      if (mountedRef.current) {
        setBusyId(null);
        setEditingId(null);
      }
    });
  };

  const handleSubmitReply = (commentId: string): void => {
    const trimmed = replyDraft.trim();
    if (trimmed.length === 0 || busyId === commentId) return;
    setBusyId(commentId);
    void onReply(commentId, trimmed).finally(() => {
      if (mountedRef.current) {
        setBusyId(null);
        setReplyDraft("");
        setReplyingId(null);
      }
    });
  };

  const renderCard = (comment: ArtifactCommentRecord): ReactNode => {
    const anchorSummary = summarizeCommentAnchor(comment.anchor);
    const annotationIndex = annotationIndexMap.get(comment.id);
    const isEditing = editingId === comment.id;
    const isReplying = replyingId === comment.id;
    const isBusy = busyId === comment.id;
    const isSelected = selectedCommentId === comment.id;
    const canLocate = onSelectComment !== undefined && !isEditing && !isReplying;
    const resolveLabel =
      comment.status === "resolved" ? t("annotations.reopen") : t("annotations.resolve");

    return (
      <div
        key={comment.id}
        className={clsx(
          css.item,
          isSelected && css.itemSelected,
          comment.status === "resolved" && css.itemResolved,
          canLocate && css.itemInteractive,
        )}
        data-artifact-comment={comment.id}
        data-artifact-comment-status={comment.status}
        onClick={
          canLocate
            ? (event) => {
                const target = event.target as HTMLElement | null;
                if (target?.closest("button, textarea, input, a") !== null) return;
                onSelectComment(comment.id);
              }
            : undefined
        }
      >
        <div className={css.itemMeta}>
          <span className={css.itemMetaLead}>
            {annotationIndex !== undefined && (
              <span
                className={clsx(css.indexBadge, isSelected && css.indexBadgeSelected)}
                data-artifact-comment-index={annotationIndex}
              >
                {`#${annotationIndex}`}
              </span>
            )}
            <span className={css.metaStamp}>
              {t("version.label", { version: comment.anchorVersion })} ·{" "}
              {formatArtifactRelativeTime(comment.createdAt, t)}
            </span>
            {comment.status === "resolved" && (
              <span className={clsx(css.statusPill, css.statusPillResolved)}>
                {t("annotations.groupResolved")}
              </span>
            )}
            {comment.anchorStatus === "stale" && (
              <span className={clsx(css.statusPill, css.statusPillWarn)}>
                {t("annotations.stale")}
              </span>
            )}
          </span>

          {!isDeleted && !isEditing && (
            <div className={css.itemHeaderActions}>
              {comment.status === "draft" ? (
                <>
                  <button
                    type="button"
                    className={css.iconActionBtn}
                    disabled={isBusy}
                    aria-label={t("action.edit")}
                    title={t("action.edit")}
                    onClick={() => {
                      setEditingId(comment.id);
                      setEditDraft(comment.body);
                    }}
                  >
                    <UiIcon icon={PencilEdit01Icon} size={13} />
                  </button>
                  <button
                    type="button"
                    className={css.iconActionBtn}
                    disabled={isBusy}
                    aria-label={t("annotations.deleteDraft")}
                    title={t("annotations.deleteDraft")}
                    onClick={() => {
                      setBusyId(comment.id);
                      void onDeleteDraft(comment.id).finally(() => {
                        if (mountedRef.current) setBusyId(null);
                      });
                    }}
                  >
                    <UiIcon icon={Delete02Icon} size={13} />
                  </button>
                </>
              ) : (
                <>
                  <button
                    type="button"
                    className={css.iconActionBtn}
                    disabled={isBusy}
                    aria-label={t("annotations.reply")}
                    title={t("annotations.reply")}
                    onClick={() => {
                      setReplyingId(comment.id);
                      setReplyDraft("");
                    }}
                  >
                    <UiIcon icon={Message01Icon} size={13} />
                  </button>
                  <button
                    type="button"
                    className={clsx(
                      css.iconActionBtn,
                      comment.status === "resolved" && css.iconActionBtnActive,
                    )}
                    disabled={isBusy}
                    aria-label={resolveLabel}
                    title={resolveLabel}
                    onClick={() => {
                      setBusyId(comment.id);
                      void onToggleResolve(comment.id, comment.status !== "resolved").finally(
                        () => {
                          if (mountedRef.current) setBusyId(null);
                        },
                      );
                    }}
                  >
                    <UiIcon icon={CheckmarkCircle02Icon} size={13} />
                  </button>
                </>
              )}
            </div>
          )}
        </div>

        {anchorSummary.length > 0 && (
          <p className={css.anchorQuote} title={anchorSummary}>
            {anchorSummary}
          </p>
        )}

        {isEditing ? (
          <div className={css.inlineBox}>
            <textarea
              className={css.inlineTextarea}
              rows={2}
              value={editDraft}
              disabled={isBusy}
              onChange={(e) => setEditDraft(e.currentTarget.value)}
              onKeyDown={(e) => {
                if (e.key === "Escape") {
                  e.preventDefault();
                  setEditingId(null);
                } else if (
                  !compositionRef.current?.guards(e.nativeEvent) &&
                  !e.nativeEvent.isComposing &&
                  e.key === "Enter" &&
                  (e.metaKey || e.ctrlKey)
                ) {
                  e.preventDefault();
                  handleSaveEdit(comment.id);
                }
              }}
            />
            <div className={css.inlineBar}>
              <button
                type="button"
                className={css.ghostBtn}
                disabled={isBusy}
                onClick={() => setEditingId(null)}
              >
                {t("action.cancel")}
              </button>
              <button
                type="button"
                className={css.inkCompactBtn}
                disabled={isBusy || editDraft.trim().length === 0}
                onClick={() => handleSaveEdit(comment.id)}
              >
                {t("action.save")}
              </button>
            </div>
          </div>
        ) : (
          <p className={css.bodyText}>{comment.body}</p>
        )}

        {comment.replies.length > 0 && (
          <div className={css.replies}>
            {comment.replies.map((reply) => (
              <div
                key={reply.id}
                className={clsx(css.replyRow, reply.authorKind === "agent" && css.replyRowAgent)}
                data-artifact-reply-author={reply.authorKind}
              >
                <span className={css.replyAuthor}>
                  {reply.authorKind === "agent" ? t("author.agent") : t("annotations.you")}
                </span>
                <span className={css.replyBody}>{reply.body}</span>
              </div>
            ))}
          </div>
        )}

        {isReplying && (
          <div className={css.inlineBox}>
            <textarea
              className={css.inlineTextarea}
              rows={2}
              value={replyDraft}
              placeholder={t("annotations.replyPlaceholder")}
              disabled={isBusy}
              onChange={(e) => setReplyDraft(e.currentTarget.value)}
              onKeyDown={(e) => {
                if (e.key === "Escape") {
                  e.preventDefault();
                  setReplyingId(null);
                } else if (
                  !compositionRef.current?.guards(e.nativeEvent) &&
                  !e.nativeEvent.isComposing &&
                  e.key === "Enter" &&
                  (e.metaKey || e.ctrlKey)
                ) {
                  e.preventDefault();
                  handleSubmitReply(comment.id);
                }
              }}
            />
            <div className={css.inlineBar}>
              <button
                type="button"
                className={css.ghostBtn}
                disabled={isBusy}
                onClick={() => setReplyingId(null)}
              >
                {t("action.cancel")}
              </button>
              <button
                type="button"
                className={css.inkCompactBtn}
                disabled={isBusy || replyDraft.trim().length === 0}
                onClick={() => handleSubmitReply(comment.id)}
              >
                {t("annotations.reply")}
              </button>
            </div>
          </div>
        )}
      </div>
    );
  };

  const showSendBar = drafts.length > 0 && !isDeleted && onSendDrafts !== undefined;

  return (
    <aside
      className={clsx(css.drawer, surface === "sheet" && css.drawerSheet)}
      aria-label={t("annotations.title")}
      data-artifact-comments-drawer=""
    >
      {surface === "rail" && (
        <div className={css.header}>
          <div className={css.titleRow}>
            <h2 className={css.title}>{t("annotations.title")}</h2>
            {comments.length > 0 && <span className={css.count}>{comments.length}</span>}
          </div>
          <button
            type="button"
            className={css.closeBtn}
            aria-label={t("action.close")}
            title={t("action.close")}
            onClick={onClose}
          >
            <IconCloseOutlineRegular size={14} />
          </button>
        </div>
      )}

      <div className={css.scroll}>
        {loading && comments.length === 0 ? (
          <div className={css.skeletonWrap}>
            <Skeleton height={64} />
            <Skeleton height={52} />
          </div>
        ) : comments.length === 0 ? (
          <div className={css.emptyBox}>
            <span className={css.emptyIcon} aria-hidden="true">
              <UiIcon icon={Comment01Icon} size={18} />
            </span>
            <p className={css.empty}>{t("annotations.empty")}</p>
          </div>
        ) : (
          <>
            {drafts.length > 0 && (
              <section className={css.group}>
                <div className={css.groupHeading}>
                  <span>{t("annotations.groupDraft")}</span>
                  <span className={css.groupCount}>{drafts.length}</span>
                </div>
                <div className={css.groupList}>{drafts.map(renderCard)}</div>
              </section>
            )}
            {sent.length > 0 && (
              <section className={css.group}>
                <div className={css.groupHeading}>
                  <span>{t("annotations.groupSent")}</span>
                  <span className={css.groupCount}>{sent.length}</span>
                </div>
                <div className={css.groupList}>{sent.map(renderCard)}</div>
              </section>
            )}
            {resolved.length > 0 && (
              <section className={css.group}>
                <div className={css.groupHeading}>
                  <span>{t("annotations.groupResolved")}</span>
                  <span className={css.groupCount}>{resolved.length}</span>
                </div>
                <div className={css.groupList}>{resolved.map(renderCard)}</div>
              </section>
            )}
          </>
        )}
      </div>

      {showSendBar && (
        <div className={css.sendBar} data-artifact-comments-send-bar="">
          <div
            className={css.targetTrack}
            role="radiogroup"
            aria-label={t("annotations.sendTargetAria")}
            data-artifact-comments-send-targets=""
          >
            {availableTargets.map((target, index) => {
              const selected = effectiveTarget === target;
              return (
                <button
                  key={target}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  disabled={isSendingDrafts}
                  className={clsx(css.targetPill, selected && css.targetPillActive)}
                  data-artifact-comments-target={target}
                  onClick={() => handleSelectTarget(target)}
                  onKeyDown={(event) => {
                    if (event.key === "ArrowRight" || event.key === "ArrowDown") {
                      event.preventDefault();
                      const next = availableTargets[(index + 1) % availableTargets.length];
                      if (next !== undefined) handleSelectTarget(next);
                    } else if (event.key === "ArrowLeft" || event.key === "ArrowUp") {
                      event.preventDefault();
                      const prev =
                        availableTargets[
                          (index - 1 + availableTargets.length) % availableTargets.length
                        ];
                      if (prev !== undefined) handleSelectTarget(prev);
                    }
                  }}
                >
                  {t(targetLabelKey(target))}
                </button>
              );
            })}
          </div>
          <button
            type="button"
            className={css.sendDraftsBtn}
            disabled={isSendingDrafts}
            aria-busy={isSendingDrafts || undefined}
            data-artifact-comments-send-btn=""
            onClick={() => void handleSendDrafts()}
          >
            <UiIcon icon={SentIcon} size={12} />
            <span>{t("annotations.sendDrafts", { count: drafts.length })}</span>
          </button>
        </div>
      )}

      {!isDeleted && (
        <div className={css.composerFooter}>
          <div className={css.composerBox}>
            <textarea
              ref={generalInputRef}
              rows={2}
              className={css.composerTextarea}
              value={newBody}
              placeholder={t("annotations.generalPlaceholder")}
              disabled={submittingNew || isSendingDrafts}
              data-artifact-comments-general-input=""
              onChange={(e) => setNewBody(e.currentTarget.value)}
              onKeyDown={(e) => {
                if (
                  !compositionRef.current?.guards(e.nativeEvent) &&
                  !e.nativeEvent.isComposing &&
                  e.key === "Enter" &&
                  (e.metaKey || e.ctrlKey)
                ) {
                  e.preventDefault();
                  if (canCreateAndSend) {
                    void handleSubmitAndSendGeneral();
                  } else {
                    void handleSubmitGeneral();
                  }
                }
              }}
            />
            <div className={css.composerBar}>
              {canCreateAndSend ? (
                <>
                  <button
                    type="button"
                    className={css.saveDraftBtn}
                    disabled={!canSubmitGeneral}
                    data-artifact-comments-save-draft=""
                    onClick={() => void handleSubmitGeneral()}
                  >
                    {t("annotations.saveDraft")}
                  </button>
                  <button
                    type="button"
                    className={css.addAndSendBtn}
                    disabled={!canSubmitGeneral}
                    aria-label={t("annotations.addAndSend")}
                    title={t("annotations.addAndSend")}
                    data-artifact-comments-add-and-send=""
                    onClick={() => void handleSubmitAndSendGeneral()}
                  >
                    <UiIcon icon={ArrowUp02Icon} size={14} />
                  </button>
                </>
              ) : (
                <button
                  type="button"
                  className={clsx(css.inkCompactBtn, css.addDraftOnlyBtn)}
                  disabled={!canSubmitGeneral}
                  data-artifact-comments-save-draft=""
                  onClick={() => void handleSubmitGeneral()}
                >
                  {t("annotations.addDraft")}
                </button>
              )}
            </div>
          </div>
        </div>
      )}
    </aside>
  );
}
