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
  Button,
  IconCloseOutlineRegular,
  Skeleton,
  Tag,
  UiIcon,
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

  const drafts = comments.filter((c) => c.status === "draft");
  const sent = comments.filter((c) => c.status === "sent");
  const resolved = comments.filter((c) => c.status === "resolved");
  const annotationIndexMap = useMemo(() => buildDocumentAnnotationIndexMap(comments), [comments]);

  const isSendingDrafts = sendingDrafts === true || localSending;
  const canCreateAndSend = onCreateAndSendGeneral !== undefined || onSendDrafts !== undefined;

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

  const renderCard = (comment: ArtifactCommentRecord): ReactNode => {
    const anchorSummary = summarizeCommentAnchor(comment.anchor);
    const annotationIndex = annotationIndexMap.get(comment.id);
    const isEditing = editingId === comment.id;
    const isReplying = replyingId === comment.id;
    const isBusy = busyId === comment.id;
    const isSelected = selectedCommentId === comment.id;
    const canLocate = onSelectComment !== undefined && !isEditing && !isReplying;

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
            <span>
              {t("version.label", { version: comment.anchorVersion })} ·{" "}
              {formatArtifactRelativeTime(comment.createdAt, t)}
            </span>
          </span>
          <span className={css.itemMetaBadges}>
            {comment.status === "resolved" && (
              <Tag tone="success">{t("annotations.groupResolved")}</Tag>
            )}
            {comment.anchorStatus === "stale" && <Tag tone="warning">{t("annotations.stale")}</Tag>}
          </span>
        </div>

        {anchorSummary.length > 0 && (
          <p className={css.anchorQuote} title={anchorSummary}>
            {anchorSummary}
          </p>
        )}

        {isEditing ? (
          <div className={css.inlineForm}>
            <textarea
              className={css.textarea}
              value={editDraft}
              disabled={isBusy}
              onChange={(e) => setEditDraft(e.currentTarget.value)}
            />
            <div className={css.composerRow}>
              <Button variant="ghost" size="sm" onClick={() => setEditingId(null)}>
                {t("action.cancel")}
              </Button>
              <Button
                variant="primary"
                size="sm"
                disabled={isBusy || editDraft.trim().length === 0}
                onClick={() => {
                  setBusyId(comment.id);
                  void onUpdateDraft(comment.id, editDraft.trim()).finally(() => {
                    setBusyId(null);
                    setEditingId(null);
                  });
                }}
              >
                {t("action.save")}
              </Button>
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
          <div className={css.inlineForm}>
            <textarea
              className={css.textarea}
              value={replyDraft}
              placeholder={t("annotations.replyPlaceholder")}
              disabled={isBusy}
              onChange={(e) => setReplyDraft(e.currentTarget.value)}
            />
            <div className={css.composerRow}>
              <Button variant="ghost" size="sm" onClick={() => setReplyingId(null)}>
                {t("action.cancel")}
              </Button>
              <Button
                variant="primary"
                size="sm"
                disabled={isBusy || replyDraft.trim().length === 0}
                onClick={() => {
                  setBusyId(comment.id);
                  void onReply(comment.id, replyDraft.trim()).finally(() => {
                    setBusyId(null);
                    setReplyDraft("");
                    setReplyingId(null);
                  });
                }}
              >
                {t("annotations.reply")}
              </Button>
            </div>
          </div>
        )}

        {!isDeleted && !isEditing && (
          <div className={css.itemActions}>
            {comment.status === "draft" ? (
              <>
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={isBusy}
                  icon={<UiIcon icon={PencilEdit01Icon} size={13} />}
                  onClick={() => {
                    setEditingId(comment.id);
                    setEditDraft(comment.body);
                  }}
                >
                  {t("action.edit")}
                </Button>
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={isBusy}
                  icon={<UiIcon icon={Delete02Icon} size={13} />}
                  onClick={() => {
                    setBusyId(comment.id);
                    void onDeleteDraft(comment.id).finally(() => setBusyId(null));
                  }}
                >
                  {t("annotations.deleteDraft")}
                </Button>
              </>
            ) : (
              <>
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={isBusy}
                  icon={<UiIcon icon={Message01Icon} size={13} />}
                  onClick={() => {
                    setReplyingId(comment.id);
                    setReplyDraft("");
                  }}
                >
                  {t("annotations.reply")}
                </Button>
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={isBusy}
                  icon={<UiIcon icon={CheckmarkCircle02Icon} size={13} />}
                  onClick={() => {
                    setBusyId(comment.id);
                    void onToggleResolve(comment.id, comment.status !== "resolved").finally(() =>
                      setBusyId(null),
                    );
                  }}
                >
                  {comment.status === "resolved"
                    ? t("annotations.reopen")
                    : t("annotations.resolve")}
                </Button>
              </>
            )}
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
          <Button
            variant="ghost"
            size="sm"
            className={css.closeBtn}
            aria-label={t("action.close")}
            icon={<IconCloseOutlineRegular size={14} />}
            onClick={onClose}
          />
        </div>
      )}

      <div className={css.scroll}>
        {loading && comments.length === 0 ? (
          <Skeleton height={84} />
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
                  <span>{drafts.length}</span>
                </div>
                {drafts.map(renderCard)}
              </section>
            )}
            {sent.length > 0 && (
              <section className={css.group}>
                <div className={css.groupHeading}>
                  <span>{t("annotations.groupSent")}</span>
                  <span>{sent.length}</span>
                </div>
                {sent.map(renderCard)}
              </section>
            )}
            {resolved.length > 0 && (
              <section className={css.group}>
                <div className={css.groupHeading}>
                  <span>{t("annotations.groupResolved")}</span>
                  <span>{resolved.length}</span>
                </div>
                {resolved.map(renderCard)}
              </section>
            )}
          </>
        )}
      </div>

      {showSendBar && (
        <div className={css.sendBar} data-artifact-comments-send-bar="">
          <div
            className={css.targetRow}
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
          <Button
            variant="primary"
            size="sm"
            className={css.sendDraftsBtn}
            disabled={isSendingDrafts}
            aria-busy={isSendingDrafts || undefined}
            data-artifact-comments-send-btn=""
            icon={<UiIcon icon={SentIcon} size={13} />}
            onClick={() => void handleSendDrafts()}
          >
            {t("annotations.sendDrafts", { count: drafts.length })}
          </Button>
        </div>
      )}

      {!isDeleted && (
        <div className={css.composerFooter}>
          <textarea
            className={css.textarea}
            value={newBody}
            placeholder={t("annotations.generalPlaceholder")}
            disabled={submittingNew || isSendingDrafts}
            data-artifact-comments-general-input=""
            onChange={(e) => setNewBody(e.currentTarget.value)}
            onKeyDown={(e) => {
              if (!e.nativeEvent.isComposing && e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
                e.preventDefault();
                if (canCreateAndSend) {
                  void handleSubmitAndSendGeneral();
                } else {
                  void handleSubmitGeneral();
                }
              }
            }}
          />
          <div className={css.composerRow}>
            {canCreateAndSend ? (
              <>
                <Button
                  variant="outline"
                  size="sm"
                  disabled={submittingNew || isSendingDrafts || newBody.trim().length === 0}
                  data-artifact-comments-save-draft=""
                  onClick={() => void handleSubmitGeneral()}
                >
                  {t("annotations.saveDraft")}
                </Button>
                <Button
                  variant="primary"
                  size="sm"
                  disabled={submittingNew || isSendingDrafts || newBody.trim().length === 0}
                  data-artifact-comments-add-and-send=""
                  icon={<UiIcon icon={SentIcon} size={13} />}
                  onClick={() => void handleSubmitAndSendGeneral()}
                >
                  {t("annotations.addAndSend")}
                </Button>
              </>
            ) : (
              <Button
                variant="tinted"
                size="sm"
                disabled={submittingNew || isSendingDrafts || newBody.trim().length === 0}
                data-artifact-comments-save-draft=""
                onClick={() => void handleSubmitGeneral()}
              >
                {t("annotations.addDraft")}
              </Button>
            )}
          </div>
        </div>
      )}
    </aside>
  );
}
