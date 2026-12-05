/** Task detail summary modal and inline media lightbox for Group Chat shared task board. */
import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import clsx from "clsx";
import {
  GROUP_TASK_ARTIFACT_LABEL_MAX_LENGTH,
  GROUP_TASK_ARTIFACT_PATH_MAX_LENGTH,
  GROUP_TASK_DETAIL_MAX_LENGTH,
  GROUP_TASK_MAX_ARTIFACTS,
  GROUP_TASK_NOTE_MAX_LENGTH,
  GROUP_TASK_TITLE_MAX_LENGTH,
  type GroupMember,
  type GroupMessage,
  type GroupRoom,
  type GroupTask,
  type GroupTaskArtifact,
  type GroupTaskStatus,
} from "@codexhost/shared-contracts";
import type { TranslateNS } from "@deepseek-ai/dsh-client-ui-slots";
import {
  Button,
  FileTypeIcon,
  focusWithoutRing,
  IconCloseOutlineRegular,
  IconEditOutlineRegular,
  IconPaperclipOutlineRegular,
  IconPlayOutlineRegular,
  IconPlusOutlineRegular,
  IconRightUpOutlineMedium,
  IconTrashOutlineRegular,
  IconWarningOutlineRegular,
  Modal,
  Tooltip,
  useModalLayer,
  usePortalContainer,
  type MarkdownLabels,
  type MarkdownLinkMenuTarget,
} from "@deepseek-ai/dsh-client-ui-primitives";
import { SelectField } from "../SelectField.tsx";
import { formatGroupRelativeTime } from "./derive.ts";
import { MemberAvatar } from "./GroupAvatarStack.tsx";
import { AgentMessageMarkdown, type GroupOpenFileOptions } from "./GroupMessageMarkdown.tsx";
import { useImeGuard } from "./ime-guard.ts";
import { parseTaskArtifactInput, type TaskDisplayArtifact } from "./task-artifacts.ts";
import css from "./GroupChatPage.module.css";

export interface GroupPreviewMediaState {
  readonly kind: "video" | "audio";
  readonly url: string;
  readonly name: string;
  readonly path: string;
  readonly threadId?: string | undefined;
  readonly cwd?: string | undefined;
  readonly returnFocusTarget?: HTMLElement | null;
}

export function GroupTaskMediaLightbox({
  media,
  allowExternalOpen,
  onOpenExternal,
  onCopyPath,
  onClose,
  t,
}: {
  readonly media: GroupPreviewMediaState | null;
  readonly allowExternalOpen: boolean;
  readonly onOpenExternal?: ((media: GroupPreviewMediaState) => void) | undefined;
  readonly onCopyPath: (path: string) => void;
  readonly onClose: () => void;
  readonly t: TranslateNS<"codexhostGroups">;
}): ReactNode {
  const portalContainer = usePortalContainer();
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const mediaElRef = useRef<HTMLMediaElement | null>(null);
  const returnFocusTargetRef = useRef<HTMLElement | null>(null);
  returnFocusTargetRef.current = media?.returnFocusTarget ?? null;
  const open = media !== null;
  const [loadFailed, setLoadFailed] = useState(false);

  useEffect(() => {
    setLoadFailed(false);
    const el = mediaElRef.current;
    return () => {
      if (el) {
        try {
          el.pause();
          el.removeAttribute("src");
          el.load();
        } catch {
          /* ignore media element cleanup errors in non-browser test environments */
        }
      }
    };
  }, [media?.url]);

  useModalLayer(dialogRef, open, onClose);

  useLayoutEffect(() => {
    if (!open) return;
    const explicitTarget = returnFocusTargetRef.current;
    const dialogElement = dialogRef.current;
    return () => {
      if (
        !(explicitTarget instanceof HTMLElement) ||
        !explicitTarget.isConnected ||
        explicitTarget.matches(":disabled")
      ) {
        return;
      }
      const doc = explicitTarget.ownerDocument;
      const active = doc.activeElement;
      if (
        active === null ||
        active === doc.body ||
        active === doc.documentElement ||
        (dialogElement !== null && dialogElement.contains(active))
      ) {
        focusWithoutRing(explicitTarget);
      }
    };
  }, [open]);

  if (media === null || typeof document === "undefined") return null;

  return createPortal(
    <div
      ref={dialogRef}
      className={css.mediaLightbox}
      role="dialog"
      aria-modal="true"
      aria-label={media.name}
      data-task-media-lightbox={media.kind}
      tabIndex={-1}
      onClick={onClose}
    >
      <div className={css.mediaLightboxPanel} onClick={(event) => event.stopPropagation()}>
        <div className={css.mediaLightboxHeader}>
          <div className={css.mediaLightboxTitleWrap}>
            <div className={css.mediaLightboxTitle}>{media.name}</div>
            <div className={css.mediaLightboxPath} title={media.path}>
              {media.path}
            </div>
          </div>
          <div className={css.mediaLightboxActions}>
            <Button variant="outline" size="sm" onClick={() => onCopyPath(media.path)}>
              {t("markdown.linkMenu.copyPath")}
            </Button>
            {allowExternalOpen && onOpenExternal !== undefined && (
              <Button
                variant="outline"
                size="sm"
                icon={<IconRightUpOutlineMedium size={12} />}
                onClick={() => onOpenExternal(media)}
              >
                {t("markdown.linkMenu.openFile")}
              </Button>
            )}
            <button
              type="button"
              className={css.taskBoardIconBtn}
              aria-label={t("close")}
              data-modal-autofocus=""
              onClick={onClose}
            >
              <IconCloseOutlineRegular size={15} />
            </button>
          </div>
        </div>
        <div className={css.mediaLightboxBody}>
          {loadFailed ? (
            <div className={css.mediaLightboxError} role="alert">
              <IconWarningOutlineRegular size={18} />
              <span>{t("board.detail.mediaLoadFailed")}</span>
              {allowExternalOpen && onOpenExternal !== undefined && (
                <Button variant="outline" size="sm" onClick={() => onOpenExternal(media)}>
                  {t("markdown.linkMenu.openFile")}
                </Button>
              )}
            </div>
          ) : media.kind === "video" ? (
            <video
              key={media.url}
              ref={(node) => {
                mediaElRef.current = node;
              }}
              className={css.mediaLightboxVideo}
              controls
              playsInline
              preload="metadata"
              src={media.url}
              onError={() => setLoadFailed(true)}
            />
          ) : (
            <audio
              key={media.url}
              ref={(node) => {
                mediaElRef.current = node;
              }}
              className={css.mediaLightboxAudio}
              controls
              preload="metadata"
              src={media.url}
              onError={() => setLoadFailed(true)}
            />
          )}
        </div>
      </div>
    </div>,
    portalContainer,
  );
}

function ArtifactThumbnail({ item }: { readonly item: TaskDisplayArtifact }): ReactNode {
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    setFailed(false);
  }, [item.imageUrl]);

  if (item.kind === "image" && item.imageUrl && !failed) {
    return (
      <div className={css.taskDetailArtifactThumb}>
        <img
          src={item.imageUrl}
          alt={item.label}
          className={css.taskDetailArtifactImg}
          loading="lazy"
          onError={() => setFailed(true)}
        />
      </div>
    );
  }
  if (item.kind === "video" || item.kind === "audio") {
    return (
      <div className={clsx(css.taskDetailArtifactThumb, css.taskDetailArtifactMediaThumb)}>
        <span className={css.taskDetailArtifactPlayBadge}>
          <IconPlayOutlineRegular size={16} />
        </span>
      </div>
    );
  }
  return (
    <div className={clsx(css.taskDetailArtifactThumb, css.taskDetailArtifactFileThumb)}>
      <FileTypeIcon path={item.path} size={20} />
    </div>
  );
}

export interface GroupTaskDetailModalProps {
  readonly task: GroupTask | null;
  readonly room: GroupRoom;
  readonly assignee: GroupMember | undefined;
  readonly assignerLabel: string | null;
  readonly creatorLabel: string | null;
  readonly sourceMessage: GroupMessage | undefined;
  readonly displayArtifacts: readonly TaskDisplayArtifact[];
  readonly statusOptions: readonly { readonly value: GroupTaskStatus; readonly label: string }[];
  readonly assigneeOptions: readonly { readonly value: string; readonly label: string }[];
  readonly unassignedValue: string;
  readonly effectiveAssigneeValue: string;
  readonly busy: boolean;
  readonly canOpenFiles: boolean;
  readonly hideLocalFileActions: boolean;
  readonly threadId: string | undefined;
  readonly remoteProxySessionId: string | undefined;
  readonly cwd: string | undefined;
  readonly mdLabels: MarkdownLabels;
  readonly imageLabels: {
    readonly open: string;
    readonly loading: string;
    readonly failed: string;
    readonly dialog: string;
    readonly close: string;
  };
  readonly expandCodeLabel: (count: number) => string;
  readonly collapseCodeLabel: string;
  readonly onClose: () => void;
  readonly onUpdateTask: (patch: {
    readonly title?: string;
    readonly status?: GroupTaskStatus;
    readonly assigneeMemberId?: string | null;
    readonly needsHuman?: boolean;
    readonly progressNote?: string | null;
    readonly detail?: string | null;
    readonly artifacts?: readonly GroupTaskArtifact[] | null;
    readonly addArtifacts?: readonly GroupTaskArtifact[];
    readonly removeArtifactPaths?: readonly string[];
  }) => Promise<string | null>;
  readonly onDeleteTask: () => Promise<string | null>;
  readonly onFollowUpTask?: ((task: GroupTask, assignee: GroupMember) => void) | undefined;
  readonly onOpenArtifact: (artifact: TaskDisplayArtifact, triggerEl: HTMLElement | null) => void;
  readonly onArtifactContextMenu: (
    artifact: TaskDisplayArtifact,
    event: ReactMouseEvent<HTMLElement>,
  ) => void;
  readonly onOpenExternalLink: (href: string) => void;
  readonly onOpenFileLink: (
    path: string,
    options: GroupOpenFileOptions & { readonly trigger?: HTMLElement | null },
  ) => void;
  readonly onOpenMarkdownContextMenu: (
    target: MarkdownLinkMenuTarget,
    threadId: string | undefined,
    cwd: string | undefined,
  ) => void;
  readonly t: TranslateNS<"codexhostGroups">;
}

export function GroupTaskDetailModal({
  task,
  room,
  assignee,
  assignerLabel,
  creatorLabel,
  sourceMessage,
  displayArtifacts,
  statusOptions,
  assigneeOptions,
  unassignedValue,
  effectiveAssigneeValue,
  busy,
  canOpenFiles,
  hideLocalFileActions,
  threadId,
  remoteProxySessionId,
  cwd,
  mdLabels,
  imageLabels,
  expandCodeLabel,
  collapseCodeLabel,
  onClose,
  onUpdateTask,
  onDeleteTask,
  onFollowUpTask,
  onOpenArtifact,
  onArtifactContextMenu,
  onOpenExternalLink,
  onOpenFileLink,
  onOpenMarkdownContextMenu,
  t,
}: GroupTaskDetailModalProps): ReactNode {
  const contextSessionRef = useRef(0);
  const titleDraftRevRef = useRef(0);
  const noteDraftRevRef = useRef(0);
  const detailDraftRevRef = useRef(0);
  const artifactDraftRevRef = useRef(0);
  const [editingTitle, setEditingTitle] = useState(false);
  const [titleDraft, setTitleDraft] = useState("");
  const [editingNote, setEditingNote] = useState(false);
  const [noteDraft, setNoteDraft] = useState("");
  const [editingDetail, setEditingDetail] = useState(false);
  const [detailDraft, setDetailDraft] = useState("");
  const [addingArtifact, setAddingArtifact] = useState(false);
  const [artifactPathDraft, setArtifactPathDraft] = useState("");
  const [artifactLabelDraft, setArtifactLabelDraft] = useState("");
  const [artifactFormError, setArtifactFormError] = useState<string | null>(null);
  const [modalError, setModalError] = useState<string | null>(null);

  const taskId = task?.taskId ?? "";
  const ime = useImeGuard(`task-detail:${room.roomId}:${taskId}`);

  useEffect(() => {
    contextSessionRef.current += 1;
    titleDraftRevRef.current += 1;
    noteDraftRevRef.current += 1;
    detailDraftRevRef.current += 1;
    artifactDraftRevRef.current += 1;
    setEditingTitle(false);
    setEditingNote(false);
    setEditingDetail(false);
    setAddingArtifact(false);
    setArtifactPathDraft("");
    setArtifactLabelDraft("");
    setArtifactFormError(null);
    setModalError(null);
    setTitleDraft(task?.title ?? "");
    setNoteDraft(task?.progressNote ?? "");
    setDetailDraft(task?.detail ?? "");
  }, [taskId, room.roomId]);

  useEffect(() => {
    if (!editingTitle) setTitleDraft(task?.title ?? "");
  }, [editingTitle, task?.title]);

  useEffect(() => {
    if (!editingNote) setNoteDraft(task?.progressNote ?? "");
  }, [editingNote, task?.progressNote]);

  useEffect(() => {
    if (!editingDetail) setDetailDraft(task?.detail ?? "");
  }, [editingDetail, task?.detail]);

  const now = Date.now();
  const taskArtifactCount = task?.artifacts?.length ?? 0;
  const atArtifactLimit = taskArtifactCount >= GROUP_TASK_MAX_ARTIFACTS;
  const detailOverLimit = detailDraft.length > GROUP_TASK_DETAIL_MAX_LENGTH;
  const isTerminal = task?.status === "done" || task?.status === "cancelled";

  const sourcePreviewText = useMemo(() => {
    const content = sourceMessage?.content?.trim();
    if (!content) return "";
    return content.length > 320 ? `${content.slice(0, 320)}…` : content;
  }, [sourceMessage?.content]);

  if (task === null) return null;

  const runTaskUpdate = async (
    patch: Parameters<GroupTaskDetailModalProps["onUpdateTask"]>[0],
  ): Promise<boolean> => {
    const contextSession = contextSessionRef.current;
    setModalError(null);
    const err = await onUpdateTask(patch);
    if (err !== null) {
      if (contextSessionRef.current === contextSession) {
        setModalError(err);
      }
      return false;
    }
    return true;
  };

  const handleSaveTitle = async (): Promise<void> => {
    if (busy) return;
    const rev = titleDraftRevRef.current;
    const trimmed = titleDraft.trim();
    if (!trimmed || trimmed === task.title) {
      if (titleDraftRevRef.current === rev) setEditingTitle(false);
      return;
    }
    const ok = await runTaskUpdate({ title: trimmed.slice(0, GROUP_TASK_TITLE_MAX_LENGTH) });
    if (ok && titleDraftRevRef.current === rev) setEditingTitle(false);
  };

  const handleSaveNote = async (clear = false): Promise<void> => {
    if (busy) return;
    const rev = noteDraftRevRef.current;
    const nextNote = clear ? null : noteDraft.trim() || null;
    const ok = await runTaskUpdate({ progressNote: nextNote });
    if (ok && noteDraftRevRef.current === rev) setEditingNote(false);
  };

  const handleSaveDetail = async (clear = false): Promise<void> => {
    if (busy) return;
    if (!clear && detailOverLimit) return;
    const rev = detailDraftRevRef.current;
    const nextDetail = clear ? null : detailDraft.trim() || null;
    const ok = await runTaskUpdate({ detail: nextDetail });
    if (ok && detailDraftRevRef.current === rev) setEditingDetail(false);
  };

  const handleAddArtifact = async (): Promise<void> => {
    if (busy || atArtifactLimit) return;
    const rev = artifactDraftRevRef.current;
    const parsed = parseTaskArtifactInput(artifactPathDraft, artifactLabelDraft);
    if (!parsed) {
      setArtifactFormError(t("board.detail.artifactInvalidPath"));
      return;
    }
    const existing = task.artifacts ?? [];
    if (existing.some((item) => item.path === parsed.path)) {
      setArtifactFormError(t("board.detail.artifactDuplicate"));
      return;
    }
    setArtifactFormError(null);
    const ok = await runTaskUpdate({ addArtifacts: [parsed] });
    if (ok && artifactDraftRevRef.current === rev) {
      setArtifactPathDraft("");
      setArtifactLabelDraft("");
      setAddingArtifact(false);
    }
  };

  const handleRemoveArtifact = async (artifactPath: string): Promise<void> => {
    if (busy) return;
    await runTaskUpdate({ removeArtifactPaths: [artifactPath] });
  };

  const handleDelete = async (): Promise<void> => {
    if (busy) return;
    setModalError(null);
    const err = await onDeleteTask();
    if (err !== null) setModalError(err);
  };

  return (
    <Modal
      open={true}
      onClose={onClose}
      title={t("board.detail.modalTitle", { id: String(task.shortId) })}
      closeLabel={t("close")}
      className={css.taskDetailModal}
      footer={
        <div className={css.taskDetailFooter}>
          <div className={css.taskDetailFooterMeta}>
            <span>
              {task.completedAt !== undefined && task.status === "done"
                ? t("board.completedAt", {
                    time: formatGroupRelativeTime(task.completedAt, now, t),
                  })
                : t("board.updatedAt", {
                    time: formatGroupRelativeTime(task.updatedAt, now, t),
                  })}
            </span>
            {task.sourceMessageSeq !== undefined && (
              <span>{t("board.sourceSeq", { seq: String(task.sourceMessageSeq) })}</span>
            )}
          </div>
          <div className={css.taskDetailFooterActions}>
            <Button
              variant="outline"
              size="sm"
              className={css.dangerTextBtn}
              icon={<IconTrashOutlineRegular size={12} />}
              disabled={busy}
              onClick={() => void handleDelete()}
            >
              {t("board.delete")}
            </Button>
            <Button variant="outline" size="sm" onClick={onClose}>
              {t("close")}
            </Button>
          </div>
        </div>
      }
    >
      <div className={css.taskDetailBody} data-task-detail-modal={task.taskId}>
        {modalError !== null && (
          <div className={css.taskBoardHintError} role="alert" data-task-detail-error="">
            <IconWarningOutlineRegular size={13} style={{ flex: "none" }} />
            <span className={css.taskBoardErrorBannerText}>{modalError}</span>
          </div>
        )}
        {/* Title & Status / Assignee Controls */}
        <div className={css.taskDetailHeadSection}>
          {editingTitle ? (
            <div className={css.taskInlineEditRow}>
              <input
                type="text"
                className={css.taskInlineInput}
                value={titleDraft}
                maxLength={GROUP_TASK_TITLE_MAX_LENGTH}
                readOnly={busy}
                autoFocus
                onChange={(e) => {
                  if (busy) return;
                  titleDraftRevRef.current += 1;
                  setTitleDraft(e.target.value);
                }}
                onCompositionStart={ime.onCompositionStart}
                onCompositionEnd={ime.onCompositionEnd}
                onBlur={ime.onBlur}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !ime.isComposing(e)) {
                    e.preventDefault();
                    void handleSaveTitle();
                  } else if (e.key === "Escape") {
                    e.preventDefault();
                    e.stopPropagation();
                    titleDraftRevRef.current += 1;
                    setEditingTitle(false);
                  }
                }}
              />
              <Button
                variant="outline"
                size="sm"
                disabled={busy || titleDraft.trim().length === 0}
                onClick={() => void handleSaveTitle()}
              >
                {t("save")}
              </Button>
            </div>
          ) : (
            <div className={css.taskDetailTitleRow}>
              <h3 className={clsx(css.taskDetailTitle, isTerminal && css.taskTitleDone)}>
                {task.title}
              </h3>
              <Tooltip label={t("board.titleEdit")} side="top">
                <button
                  type="button"
                  className={css.taskCardIconBtn}
                  aria-label={t("board.titleEdit")}
                  disabled={busy}
                  onClick={() => {
                    titleDraftRevRef.current += 1;
                    setTitleDraft(task.title);
                    setEditingTitle(true);
                  }}
                >
                  <IconEditOutlineRegular size={13} />
                </button>
              </Tooltip>
            </div>
          )}

          <div className={css.taskDetailControlsRow}>
            <div className={css.taskStatusSelectWrap} data-task-status={task.status}>
              <SelectField<GroupTaskStatus>
                size="sm"
                portal
                disabled={busy}
                ariaLabel={t(`board.status.${task.status}`)}
                value={task.status}
                options={statusOptions}
                onChange={(nextStatus) => {
                  if (busy || nextStatus === task.status) return;
                  void runTaskUpdate({ status: nextStatus });
                }}
              />
            </div>

            <div className={css.taskAssigneeControl}>
              {assignee !== undefined && <MemberAvatar member={assignee} size={16} />}
              <SelectField<string>
                size="sm"
                portal
                disabled={busy}
                ariaLabel={t("board.newAssignee")}
                value={effectiveAssigneeValue}
                options={assigneeOptions}
                onChange={(nextValue) => {
                  if (busy) return;
                  const nextAssigneeId = nextValue === unassignedValue ? null : nextValue;
                  if (nextAssigneeId === (task.assigneeMemberId ?? null)) return;
                  void runTaskUpdate({ assigneeMemberId: nextAssigneeId });
                }}
              />
            </div>

            {!isTerminal && (
              <button
                type="button"
                className={clsx(
                  css.taskNeedsHumanBtn,
                  task.needsHuman && css.taskNeedsHumanBtnActive,
                )}
                aria-pressed={task.needsHuman}
                disabled={busy}
                onClick={() => {
                  if (busy) return;
                  void runTaskUpdate({ needsHuman: !task.needsHuman });
                }}
              >
                <IconWarningOutlineRegular size={11} />
                <span>{t("board.needsHumanBadge")}</span>
              </button>
            )}

            {!isTerminal &&
              assignee !== undefined &&
              assignee.status === "active" &&
              onFollowUpTask !== undefined && (
                <button
                  type="button"
                  className={css.taskPingBtn}
                  onClick={() => {
                    onFollowUpTask(task, assignee);
                    onClose();
                  }}
                >
                  {t("board.pingAssignee")}
                </button>
              )}
          </div>

          {(assignerLabel !== null || creatorLabel !== null) && (
            <div className={css.taskDetailLineageRow}>
              {assignee !== undefined && assignerLabel !== null ? (
                <span>
                  {t("board.handoff", {
                    assigner: assignerLabel,
                    assignee: assignee.displayName,
                  })}
                </span>
              ) : null}
              {creatorLabel !== null && (
                <span>{t("board.createdBy", { creator: creatorLabel })}</span>
              )}
            </div>
          )}
        </div>

        {/* Progress note */}
        <section className={css.taskDetailSection}>
          <div className={css.taskDetailSectionHead}>
            <span className={css.taskDetailSectionTitle}>{t("board.detail.progressTitle")}</span>
            {!editingNote && (
              <button
                type="button"
                className={css.taskLinkBtn}
                disabled={busy}
                onClick={() => {
                  noteDraftRevRef.current += 1;
                  setNoteDraft(task.progressNote ?? "");
                  setEditingNote(true);
                }}
              >
                {t("board.noteEdit")}
              </button>
            )}
          </div>
          {editingNote ? (
            <div className={css.taskNoteEditor}>
              <textarea
                className={css.taskNoteTextarea}
                rows={2}
                maxLength={GROUP_TASK_NOTE_MAX_LENGTH}
                placeholder={t("board.notePlaceholder")}
                value={noteDraft}
                readOnly={busy}
                autoFocus
                onChange={(e) => {
                  if (busy) return;
                  noteDraftRevRef.current += 1;
                  setNoteDraft(e.target.value);
                }}
                onCompositionStart={ime.onCompositionStart}
                onCompositionEnd={ime.onCompositionEnd}
                onBlur={ime.onBlur}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && (e.metaKey || e.ctrlKey) && !ime.isComposing(e)) {
                    e.preventDefault();
                    void handleSaveNote(false);
                  } else if (e.key === "Escape") {
                    e.preventDefault();
                    e.stopPropagation();
                    noteDraftRevRef.current += 1;
                    setEditingNote(false);
                  }
                }}
              />
              <div className={css.taskNoteEditorActions}>
                {task.progressNote !== undefined && (
                  <button
                    type="button"
                    className={css.taskLinkBtn}
                    disabled={busy}
                    onClick={() => void handleSaveNote(true)}
                  >
                    {t("board.noteClear")}
                  </button>
                )}
                <div className={css.taskCardTopSpacer} />
                <button
                  type="button"
                  className={css.taskLinkBtn}
                  onClick={() => {
                    noteDraftRevRef.current += 1;
                    setEditingNote(false);
                  }}
                >
                  {t("cancel")}
                </button>
                <Button
                  variant="outline"
                  size="sm"
                  disabled={busy}
                  onClick={() => void handleSaveNote(false)}
                >
                  {t("board.noteSave")}
                </Button>
              </div>
            </div>
          ) : task.progressNote ? (
            <div className={css.taskDetailProgressBox}>{task.progressNote}</div>
          ) : (
            <button
              type="button"
              className={css.taskDetailEmptyPrompt}
              disabled={busy}
              onClick={() => {
                noteDraftRevRef.current += 1;
                setNoteDraft("");
                setEditingNote(true);
              }}
            >
              + {t("board.notePlaceholder")}
            </button>
          )}
        </section>

        {/* Markdown Detail Summary */}
        <section className={css.taskDetailSection}>
          <div className={css.taskDetailSectionHead}>
            <span className={css.taskDetailSectionTitle}>{t("board.detail.summaryTitle")}</span>
            {!editingDetail && (
              <button
                type="button"
                className={css.taskLinkBtn}
                disabled={busy}
                onClick={() => {
                  detailDraftRevRef.current += 1;
                  setDetailDraft(task.detail ?? "");
                  setEditingDetail(true);
                }}
              >
                {task.detail ? t("board.detail.editSummary") : t("board.detail.addSummary")}
              </button>
            )}
          </div>
          {editingDetail ? (
            <div className={css.taskNoteEditor}>
              <textarea
                className={css.taskDetailTextarea}
                rows={7}
                placeholder={t("board.detail.summaryPlaceholder")}
                aria-label={t("board.detail.summaryTitle")}
                value={detailDraft}
                readOnly={busy}
                autoFocus
                onChange={(e) => {
                  if (busy) return;
                  detailDraftRevRef.current += 1;
                  setDetailDraft(e.target.value);
                }}
                onCompositionStart={ime.onCompositionStart}
                onCompositionEnd={ime.onCompositionEnd}
                onBlur={ime.onBlur}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && (e.metaKey || e.ctrlKey) && !ime.isComposing(e)) {
                    e.preventDefault();
                    void handleSaveDetail(false);
                  } else if (e.key === "Escape") {
                    e.preventDefault();
                    e.stopPropagation();
                    detailDraftRevRef.current += 1;
                    setEditingDetail(false);
                  }
                }}
              />
              <div className={css.taskNoteEditorActions}>
                <span
                  className={clsx(
                    css.taskDetailCharCount,
                    detailOverLimit && css.taskDetailCharCountOver,
                  )}
                >
                  {detailDraft.length} / {GROUP_TASK_DETAIL_MAX_LENGTH}
                </span>
                {task.detail !== undefined && (
                  <button
                    type="button"
                    className={css.taskLinkBtn}
                    disabled={busy}
                    onClick={() => void handleSaveDetail(true)}
                  >
                    {t("board.noteClear")}
                  </button>
                )}
                <div className={css.taskCardTopSpacer} />
                <button
                  type="button"
                  className={css.taskLinkBtn}
                  onClick={() => {
                    detailDraftRevRef.current += 1;
                    setEditingDetail(false);
                  }}
                >
                  {t("cancel")}
                </button>
                <Button
                  variant="primary"
                  size="sm"
                  disabled={busy || detailOverLimit}
                  onClick={() => void handleSaveDetail(false)}
                >
                  {t("save")}
                </Button>
              </div>
            </div>
          ) : task.detail ? (
            <div className={css.taskDetailMarkdownBox} data-task-detail-markdown="true">
              <AgentMessageMarkdown
                content={task.detail}
                room={room}
                remoteProxySessionId={remoteProxySessionId}
                threadId={threadId}
                cwd={cwd}
                canOpenFiles={canOpenFiles}
                hideLocalFileActions={hideLocalFileActions}
                mdLabels={mdLabels}
                imageLabels={imageLabels}
                expandCodeLabel={expandCodeLabel}
                collapseCodeLabel={collapseCodeLabel}
                onOpenExternalLink={onOpenExternalLink}
                onOpenFileLink={onOpenFileLink}
                onOpenContextMenu={onOpenMarkdownContextMenu}
              />
            </div>
          ) : (
            <button
              type="button"
              className={css.taskDetailEmptyPrompt}
              disabled={busy}
              onClick={() => {
                detailDraftRevRef.current += 1;
                setDetailDraft("");
                setEditingDetail(true);
              }}
            >
              + {t("board.detail.summaryEmpty")}
            </button>
          )}
        </section>

        {/* Attached Artifacts (Images, Videos, Audio, Files) */}
        <section className={css.taskDetailSection}>
          <div className={css.taskDetailSectionHead}>
            <span className={css.taskDetailSectionTitle}>
              <IconPaperclipOutlineRegular size={12} />
              <span>{t("board.detail.artifactsTitle")}</span>
              {displayArtifacts.length > 0 && (
                <span className={css.taskDetailCountBadge}>{displayArtifacts.length}</span>
              )}
            </span>
            {!addingArtifact && !atArtifactLimit && (
              <button
                type="button"
                className={css.taskLinkBtn}
                disabled={busy}
                onClick={() => {
                  artifactDraftRevRef.current += 1;
                  setArtifactFormError(null);
                  setAddingArtifact(true);
                }}
              >
                <IconPlusOutlineRegular size={11} />
                <span>{t("board.detail.addArtifact")}</span>
              </button>
            )}
          </div>

          {addingArtifact && (
            <div className={css.taskDetailArtifactForm}>
              <input
                type="text"
                className={css.taskInlineInput}
                placeholder={t("board.detail.artifactPathPlaceholder")}
                aria-label={t("board.detail.artifactPathPlaceholder")}
                maxLength={GROUP_TASK_ARTIFACT_PATH_MAX_LENGTH}
                value={artifactPathDraft}
                readOnly={busy}
                autoFocus
                onChange={(e) => {
                  if (busy) return;
                  artifactDraftRevRef.current += 1;
                  setArtifactPathDraft(e.target.value);
                  setArtifactFormError(null);
                }}
                onCompositionStart={ime.onCompositionStart}
                onCompositionEnd={ime.onCompositionEnd}
                onBlur={ime.onBlur}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !ime.isComposing(e)) {
                    e.preventDefault();
                    void handleAddArtifact();
                  } else if (e.key === "Escape") {
                    e.preventDefault();
                    e.stopPropagation();
                    artifactDraftRevRef.current += 1;
                    setAddingArtifact(false);
                  }
                }}
              />
              <div className={css.taskDetailArtifactFormRow}>
                <input
                  type="text"
                  className={css.taskInlineInput}
                  placeholder={t("board.detail.artifactLabelPlaceholder")}
                  aria-label={t("board.detail.artifactLabelPlaceholder")}
                  maxLength={GROUP_TASK_ARTIFACT_LABEL_MAX_LENGTH}
                  value={artifactLabelDraft}
                  readOnly={busy}
                  onChange={(e) => {
                    if (busy) return;
                    artifactDraftRevRef.current += 1;
                    setArtifactLabelDraft(e.target.value);
                  }}
                  onCompositionStart={ime.onCompositionStart}
                  onCompositionEnd={ime.onCompositionEnd}
                  onBlur={ime.onBlur}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && !ime.isComposing(e)) {
                      e.preventDefault();
                      void handleAddArtifact();
                    } else if (e.key === "Escape") {
                      e.preventDefault();
                      e.stopPropagation();
                      artifactDraftRevRef.current += 1;
                      setAddingArtifact(false);
                    }
                  }}
                />
                <button
                  type="button"
                  className={css.taskLinkBtn}
                  onClick={() => {
                    artifactDraftRevRef.current += 1;
                    setAddingArtifact(false);
                  }}
                >
                  {t("cancel")}
                </button>
                <Button
                  variant="outline"
                  size="sm"
                  disabled={busy || artifactPathDraft.trim().length === 0}
                  onClick={() => void handleAddArtifact()}
                >
                  {t("board.newAdd")}
                </Button>
              </div>
              {artifactFormError !== null && (
                <div className={css.taskBoardHintError} role="alert">
                  {artifactFormError}
                </div>
              )}
            </div>
          )}

          {displayArtifacts.length > 0 ? (
            <div className={css.taskDetailArtifactGrid} data-task-detail-artifacts="true">
              {displayArtifacts.map((item) => {
                const kindLabel = t(`board.artifactKind.${item.kind}`);
                return (
                  <div
                    key={item.id}
                    className={css.taskDetailArtifactCard}
                    data-artifact-kind={item.kind}
                  >
                    <button
                      type="button"
                      className={css.taskDetailArtifactMain}
                      title={`${item.label}\n${item.path}`}
                      onClick={(event) => onOpenArtifact(item, event.currentTarget)}
                      onContextMenu={(event) => onArtifactContextMenu(item, event)}
                    >
                      <ArtifactThumbnail item={item} />
                      <div className={css.taskDetailArtifactMeta}>
                        <div className={css.taskDetailArtifactName}>{item.label}</div>
                        <div className={css.taskDetailArtifactSub}>
                          <span className={css.taskDetailArtifactKind}>{kindLabel}</span>
                          {item.source === "message" && item.sourceMessageSeq !== undefined && (
                            <span>
                              {t("board.sourceSeq", { seq: String(item.sourceMessageSeq) })}
                            </span>
                          )}
                        </div>
                        <div className={css.taskDetailArtifactPath}>{item.path}</div>
                      </div>
                    </button>
                    {item.removable && (
                      <Tooltip label={t("board.detail.removeArtifact")} side="top">
                        <button
                          type="button"
                          className={css.taskDetailArtifactRemoveBtn}
                          aria-label={t("board.detail.removeArtifact")}
                          disabled={busy}
                          onClick={() => void handleRemoveArtifact(item.path)}
                        >
                          <IconCloseOutlineRegular size={11} />
                        </button>
                      </Tooltip>
                    )}
                  </div>
                );
              })}
            </div>
          ) : (
            <div className={css.taskDetailArtifactsEmpty}>{t("board.detail.artifactsEmpty")}</div>
          )}
        </section>

        {/* Source message context excerpt */}
        {sourceMessage !== undefined && sourcePreviewText.length > 0 && (
          <section className={css.taskDetailSection}>
            <div className={css.taskDetailSectionHead}>
              <span className={css.taskDetailSectionTitle}>
                {t("board.detail.sourceMessageTitle", { seq: String(sourceMessage.seq) })}
              </span>
              <span className={css.taskDetailSourceSender}>
                {sourceMessage.senderName ?? sourceMessage.senderHandle ?? t("board.actorYou")}
              </span>
            </div>
            <div className={css.taskDetailSourceExcerpt}>{sourcePreviewText}</div>
          </section>
        )}
      </div>
    </Modal>
  );
}
