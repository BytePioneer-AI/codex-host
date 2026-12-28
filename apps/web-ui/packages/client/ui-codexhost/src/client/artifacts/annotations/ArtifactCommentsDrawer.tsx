/** Right-rail annotation drawer grouped into Draft / Sent / Resolved with inline edit, reply, and resolve. */
import { useState, type ReactNode } from "react";
import clsx from "clsx";
import {
  CheckmarkCircle02Icon,
  Comment01Icon,
  Delete02Icon,
  Message01Icon,
  PencilEdit01Icon,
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
import type { ArtifactsTranslate } from "../locales.ts";
import { summarizeCommentAnchor } from "./artifact-comments-store.ts";
import css from "./ArtifactCommentsDrawer.module.css";

export interface ArtifactCommentsDrawerProps {
  readonly comments: readonly ArtifactCommentRecord[];
  readonly loading: boolean;
  readonly isDeleted: boolean;
  readonly selectedCommentId?: string | null | undefined;
  readonly surface: "rail" | "sheet";
  readonly onCreateGeneral: (anchor: ArtifactCommentAnchor, body: string) => Promise<void>;
  readonly onUpdateDraft: (commentId: string, body: string) => Promise<void>;
  readonly onDeleteDraft: (commentId: string) => Promise<void>;
  readonly onReply: (commentId: string, body: string) => Promise<void>;
  readonly onToggleResolve: (commentId: string, resolved: boolean) => Promise<void>;
  readonly onClose: () => void;
  readonly t: ArtifactsTranslate;
}

export function ArtifactCommentsDrawer({
  comments,
  loading,
  isDeleted,
  selectedCommentId,
  surface,
  onCreateGeneral,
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

  const drafts = comments.filter((c) => c.status === "draft");
  const sent = comments.filter((c) => c.status === "sent");
  const resolved = comments.filter((c) => c.status === "resolved");

  const handleSubmitGeneral = async (): Promise<void> => {
    const trimmed = newBody.trim();
    if (trimmed.length === 0 || submittingNew) return;
    setSubmittingNew(true);
    try {
      await onCreateGeneral({ kind: "general" }, trimmed);
      setNewBody("");
    } finally {
      setSubmittingNew(false);
    }
  };

  const renderCard = (comment: ArtifactCommentRecord): ReactNode => {
    const anchorSummary = summarizeCommentAnchor(comment.anchor);
    const isEditing = editingId === comment.id;
    const isReplying = replyingId === comment.id;
    const isBusy = busyId === comment.id;

    return (
      <div
        key={comment.id}
        className={clsx(css.item, selectedCommentId === comment.id && css.itemSelected)}
        data-artifact-comment={comment.id}
        data-artifact-comment-status={comment.status}
      >
        <div className={css.itemMeta}>
          <span>
            {t("version.label", { version: comment.anchorVersion })} ·{" "}
            {formatArtifactRelativeTime(comment.createdAt, t)}
          </span>
          {comment.anchorStatus === "stale" && <Tag tone="warning">{t("annotations.stale")}</Tag>}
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
              <div key={reply.id} className={css.replyRow}>
                <span className={css.replyAuthor}>
                  {reply.authorKind === "agent" ? t("author.agent") : t("annotations.you")}
                </span>
                <span>{reply.body}</span>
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

      {!isDeleted && (
        <div className={css.composerFooter}>
          <textarea
            className={css.textarea}
            value={newBody}
            placeholder={t("annotations.generalPlaceholder")}
            disabled={submittingNew}
            onChange={(e) => setNewBody(e.currentTarget.value)}
            onKeyDown={(e) => {
              if (!e.nativeEvent.isComposing && e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
                e.preventDefault();
                void handleSubmitGeneral();
              }
            }}
          />
          <div className={css.composerRow}>
            <Button
              variant="tinted"
              size="sm"
              disabled={submittingNew || newBody.trim().length === 0}
              onClick={() => void handleSubmitGeneral()}
            >
              {t("annotations.addDraft")}
            </Button>
          </div>
        </div>
      )}
    </aside>
  );
}
