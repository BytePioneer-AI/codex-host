/** Right-hand collapsible shared Task Board for Multi-Harness Group Chat. */
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from "react";
import clsx from "clsx";
import {
  GROUP_BOARD_MAX_TASKS,
  GROUP_TASK_NOTE_MAX_LENGTH,
  GROUP_TASK_TITLE_MAX_LENGTH,
  type GroupMember,
  type GroupMessage,
  type GroupRoom,
  type GroupTask,
  type GroupTaskActorType,
  type GroupTaskStatus,
} from "@codexhost/shared-contracts";
import type { TranslateNS } from "@deepseek-ai/dsh-client-ui-slots";
import {
  Button,
  FileTypeIcon,
  IconCloseOutlineRegular,
  IconDeliverDocRegular,
  IconEditOutlineRegular,
  IconPlayOutlineRegular,
  IconPlusOutlineRegular,
  IconRefreshOutlineRegular,
  IconTrashOutlineRegular,
  IconWarningOutlineRegular,
  StateDot,
  Tooltip,
  useModalLayer,
  writeClipboard,
  type MarkdownLinkMenuTarget,
} from "@deepseek-ai/dsh-client-ui-primitives";
import { SelectField } from "../SelectField.tsx";
import { formatGroupRelativeTime, roomTimestampMs, visibleRoomMembers } from "./derive.ts";
import { MemberAvatar } from "./GroupAvatarStack.tsx";
import {
  GroupImageLightbox,
  GroupLinkMenu,
  type GroupPreviewImageState,
} from "./GroupLinkMenu.tsx";
import {
  fileNameOfPath,
  isInlinePreviewableImagePath,
  isSafeGroupFilePath,
  resolveGroupFileImageUrl,
  type GroupLinkMenuState,
  type GroupOpenFileHandler,
  type GroupOpenFileOptions,
} from "./GroupMessageMarkdown.tsx";
import {
  GroupTaskDetailModal,
  GroupTaskMediaLightbox,
  type GroupPreviewMediaState,
} from "./GroupTaskDetailModal.tsx";
import { useImeGuard } from "./ime-guard.ts";
import { groupMarkdownLabels } from "./locales.ts";
import { GroupFileOpenTimeoutError } from "./open-file.ts";
import type { GroupStore } from "./store.ts";
import {
  collectTaskDisplayArtifacts,
  inferClientTaskArtifactKind,
  resolveTaskEffectiveCwd,
  resolveTaskMediaStreamUrl,
  type TaskDisplayArtifact,
} from "./task-artifacts.ts";
import css from "./GroupChatPage.module.css";

export type TaskBoardFilter = "all" | "needs_human" | "active" | "todo" | "done";

export interface GroupTaskBoardSummary {
  readonly total: number;
  readonly open: number;
  readonly inProgress: number;
  readonly todo: number;
  readonly blocked: number;
  readonly done: number;
  readonly cancelled: number;
  readonly needsHuman: number;
}

const UNASSIGNED_VALUE = "__unassigned__";
const CARD_QUICK_ARTIFACT_LIMIT = 3;

const TASK_STATUS_VALUES: readonly GroupTaskStatus[] = [
  "todo",
  "in_progress",
  "blocked",
  "done",
  "cancelled",
];

function pointRect(x: number, y: number): DOMRect {
  return {
    x,
    y,
    top: y,
    bottom: y,
    left: x,
    right: x,
    width: 0,
    height: 0,
    toJSON: () => ({ x, y, top: y, bottom: y, left: x, right: x, width: 0, height: 0 }),
  } as DOMRect;
}

function statusPriority(task: GroupTask): number {
  if (task.status === "done") return 4;
  if (task.status === "cancelled") return 5;
  if (task.needsHuman) return 0;
  if (task.status === "blocked") return 1;
  if (task.status === "in_progress") return 2;
  return 3;
}

export function summarizeGroupTasks(tasks: readonly GroupTask[]): GroupTaskBoardSummary {
  let inProgress = 0;
  let todo = 0;
  let blocked = 0;
  let done = 0;
  let cancelled = 0;
  let needsHuman = 0;
  for (const task of tasks) {
    if (task.status === "in_progress") inProgress += 1;
    else if (task.status === "todo") todo += 1;
    else if (task.status === "blocked") blocked += 1;
    else if (task.status === "done") done += 1;
    else if (task.status === "cancelled") cancelled += 1;
    if (task.needsHuman && task.status !== "done" && task.status !== "cancelled") {
      needsHuman += 1;
    }
  }
  const open = inProgress + todo + blocked;
  return {
    total: tasks.length,
    open,
    inProgress,
    todo,
    blocked,
    done,
    cancelled,
    needsHuman,
  };
}

export function sortGroupTasks(tasks: readonly GroupTask[]): GroupTask[] {
  return [...tasks].sort((a, b) => {
    const prioDiff = statusPriority(a) - statusPriority(b);
    if (prioDiff !== 0) return prioDiff;
    const updatedDiff = roomTimestampMs(b.updatedAt) - roomTimestampMs(a.updatedAt);
    if (updatedDiff !== 0) return updatedDiff;
    return b.shortId - a.shortId;
  });
}

export function filterGroupTasks(
  tasks: readonly GroupTask[],
  filter: TaskBoardFilter,
): readonly GroupTask[] {
  if (filter === "all") return tasks;
  if (filter === "needs_human") {
    return tasks.filter(
      (task) => task.needsHuman && task.status !== "done" && task.status !== "cancelled",
    );
  }
  if (filter === "active") {
    return tasks.filter((task) => task.status === "in_progress" || task.status === "blocked");
  }
  if (filter === "todo") {
    return tasks.filter((task) => task.status === "todo");
  }
  return tasks.filter((task) => task.status === "done" || task.status === "cancelled");
}

function resolveActorLabel(
  actorType: GroupTaskActorType | undefined,
  actorMemberId: string | undefined,
  memberById: ReadonlyMap<string, GroupMember>,
  t: TranslateNS<"codexhostGroups">,
): string | null {
  if (actorType === undefined) return null;
  if (actorType === "user") return t("board.actorYou");
  if (actorMemberId !== undefined) {
    return memberById.get(actorMemberId)?.displayName ?? t("board.actorAgent");
  }
  return t("board.actorAgent");
}

function summarizeDetailSnippet(detail: string): string {
  const firstLine =
    detail
      .split(/\r?\n/u)
      .map((line) => line.replace(/^[#>*\-\s`]+/u, "").trim())
      .find((line) => line.length > 0) ?? detail.trim();
  return firstLine.length > 90 ? `${firstLine.slice(0, 90)}…` : firstLine;
}

function QuickArtifactChip({
  item,
  onClick,
  onContextMenu,
}: {
  readonly item: TaskDisplayArtifact;
  readonly onClick: (event: ReactMouseEvent<HTMLButtonElement>) => void;
  readonly onContextMenu: (event: ReactMouseEvent<HTMLButtonElement>) => void;
}): ReactNode {
  const [thumbFailed, setThumbFailed] = useState(false);

  useEffect(() => {
    setThumbFailed(false);
  }, [item.imageUrl]);

  return (
    <button
      type="button"
      className={css.taskArtifactChip}
      data-task-artifact-chip={item.kind}
      title={`${item.label}\n${item.path}`}
      onClick={onClick}
      onContextMenu={onContextMenu}
    >
      {item.kind === "image" && item.imageUrl && !thumbFailed ? (
        <img
          src={item.imageUrl}
          alt=""
          className={css.taskArtifactChipThumb}
          loading="lazy"
          onError={() => setThumbFailed(true)}
        />
      ) : item.kind === "video" || item.kind === "audio" ? (
        <span className={css.taskArtifactChipMediaIcon}>
          <IconPlayOutlineRegular size={10} />
        </span>
      ) : (
        <FileTypeIcon path={item.path} size={13} />
      )}
      <span className={css.taskArtifactChipLabel}>{item.label}</span>
    </button>
  );
}

export interface GroupTaskBoardProps {
  readonly room: GroupRoom;
  readonly tasks: readonly GroupTask[];
  readonly messages?: readonly GroupMessage[] | undefined;
  readonly loading: boolean;
  readonly error: string | null;
  readonly groupStore: GroupStore;
  readonly cwdOfThread?: ((threadId: string) => string | undefined) | undefined;
  readonly onOpenFile?: GroupOpenFileHandler | undefined;
  readonly hideLocalFileActions?: boolean | undefined;
  readonly isOverlay?: boolean | undefined;
  readonly onClose: () => void;
  readonly onFollowUpTask?: ((task: GroupTask, assignee: GroupMember) => void) | undefined;
  readonly t: TranslateNS<"codexhostGroups">;
}

export function GroupTaskBoard({
  room,
  tasks,
  messages = [],
  loading,
  error,
  groupStore,
  cwdOfThread,
  onOpenFile,
  hideLocalFileActions = false,
  isOverlay = false,
  onClose,
  onFollowUpTask,
  t,
}: GroupTaskBoardProps): ReactNode {
  const drawerRef = useRef<HTMLElement | null>(null);
  const createDraftRevRef = useRef(0);
  const titleEditSessionRef = useRef(0);
  const noteEditSessionRef = useRef(0);
  const [filter, setFilter] = useState<TaskBoardFilter>("all");
  const [newTitle, setNewTitle] = useState("");
  const [newAssigneeId, setNewAssigneeId] = useState<string>(UNASSIGNED_VALUE);
  const [newNeedsHuman, setNewNeedsHuman] = useState(false);
  const [newNote, setNewNote] = useState("");
  const [newExpanded, setNewExpanded] = useState(false);
  const [creating, setCreating] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [busyTaskIds, setBusyTaskIds] = useState<ReadonlySet<string>>(() => new Set());
  const [editingNoteTaskId, setEditingNoteTaskId] = useState<string | null>(null);
  const [noteDraft, setNoteDraft] = useState("");
  const [editingTitleTaskId, setEditingTitleTaskId] = useState<string | null>(null);
  const [titleDraft, setTitleDraft] = useState("");
  const [detailTaskId, setDetailTaskId] = useState<string | null>(null);
  const [previewImage, setPreviewImage] = useState<GroupPreviewImageState | null>(null);
  const [previewMedia, setPreviewMedia] = useState<GroupPreviewMediaState | null>(null);
  const [linkMenu, setLinkMenu] = useState<
    (GroupLinkMenuState & { readonly unresolvedOrigin?: boolean | undefined }) | null
  >(null);
  const ime = useImeGuard(room.roomId);

  useModalLayer(drawerRef, isOverlay, onClose);

  useEffect(() => {
    createDraftRevRef.current += 1;
    titleEditSessionRef.current += 1;
    noteEditSessionRef.current += 1;
    setFilter("all");
    setNewTitle("");
    setNewAssigneeId(UNASSIGNED_VALUE);
    setNewNeedsHuman(false);
    setNewNote("");
    setNewExpanded(false);
    setActionError(null);
    setEditingNoteTaskId(null);
    setEditingTitleTaskId(null);
    setDetailTaskId(null);
    setPreviewImage(null);
    setPreviewMedia(null);
    setLinkMenu(null);
  }, [room.roomId]);

  const members = useMemo(() => visibleRoomMembers(room), [room]);
  const memberById = useMemo(
    () => new Map(room.members.map((member) => [member.memberId, member])),
    [room.members],
  );
  const messageBySeq = useMemo(
    () => new Map(messages.map((message) => [message.seq, message])),
    [messages],
  );
  const summary = useMemo(() => summarizeGroupTasks(tasks), [tasks]);
  const sortedTasks = useMemo(() => sortGroupTasks(tasks), [tasks]);
  const visibleTasks = useMemo(() => filterGroupTasks(sortedTasks, filter), [sortedTasks, filter]);
  const atLimit = tasks.length >= GROUP_BOARD_MAX_TASKS;
  const now = Date.now();
  const baseUri = typeof document === "undefined" ? undefined : document.baseURI;

  const isRemoteRoom = room.remote !== undefined;
  const canOpenFiles = !isRemoteRoom || room.remote?.filePreview === true;
  const effectiveHideLocalFileActions = hideLocalFileActions || isRemoteRoom;
  const defaultMemberThreadId = useMemo(
    () => room.members.find((m) => m.status !== "removed")?.threadId ?? room.members[0]?.threadId,
    [room.members],
  );
  const remoteProxySessionId = isRemoteRoom ? defaultMemberThreadId : undefined;

  const mdLabels = useMemo(() => groupMarkdownLabels(t), [t]);
  const imageLabels = useMemo(
    () => ({
      open: t("markdown.image.open"),
      loading: t("markdown.image.loading"),
      failed: t("markdown.image.failed"),
      dialog: t("markdown.image.dialog"),
      close: t("markdown.image.close"),
    }),
    [t],
  );
  const expandCodeLabel = useCallback(
    (count: number) => t("markdown.codeBlock.expand", { count }),
    [t],
  );
  const collapseCodeLabel = t("markdown.codeBlock.collapse");

  const showToast = useCallback(
    (text: string) => {
      groupStore.showNotice(text);
    },
    [groupStore],
  );

  const openExternalLink = useCallback((href: string) => {
    window.open(href, "_blank", "noopener,noreferrer");
  }, []);

  const copyText = useCallback(
    (value: string, successText?: string) => {
      void writeClipboard(value).then((copied) => {
        if (!copied) {
          showToast(t("markdown.linkMenu.copyFailed"));
        } else if (successText) {
          showToast(successText);
        }
      });
    },
    [showToast, t],
  );

  const reportOpenFileFailure = useCallback(
    (err: unknown) => {
      if (err instanceof GroupFileOpenTimeoutError) {
        showToast(t("markdown.fileOpen.sidebarTimeout"));
        return;
      }
      const message = err instanceof Error && err.message ? err.message : String(err);
      showToast(t("markdown.fileOpen.failed", { message }));
    },
    [showToast, t],
  );

  const invokeOpenFile = useCallback(
    (path: string, options?: GroupOpenFileOptions) => {
      if (!isSafeGroupFilePath(path)) {
        showToast(t("markdown.fileOpen.invalidPath"));
        return;
      }
      if (!canOpenFiles || onOpenFile === undefined) {
        copyText(path, t("markdown.fileOpen.copiedFallback"));
        return;
      }
      const effectiveThreadId = options?.threadId ?? defaultMemberThreadId;
      const effectiveCwd = resolveTaskEffectiveCwd(
        room,
        options?.cwd ?? (effectiveThreadId ? cwdOfThread?.(effectiveThreadId) : undefined),
      );
      void Promise.resolve(
        onOpenFile(path, {
          ...options,
          ...(effectiveThreadId !== undefined ? { threadId: effectiveThreadId } : {}),
          ...(effectiveCwd !== undefined ? { cwd: effectiveCwd } : {}),
        }),
      ).catch(reportOpenFileFailure);
    },
    [
      canOpenFiles,
      copyText,
      cwdOfThread,
      defaultMemberThreadId,
      onOpenFile,
      reportOpenFileFailure,
      room,
      showToast,
      t,
    ],
  );

  const resolveTaskContext = useCallback(
    (
      task: GroupTask,
    ): { readonly threadId: string | undefined; readonly cwd: string | undefined } => {
      const assignee =
        task.assigneeMemberId !== undefined ? memberById.get(task.assigneeMemberId) : undefined;
      const sourceMsg =
        task.sourceMessageSeq !== undefined ? messageBySeq.get(task.sourceMessageSeq) : undefined;
      const threadId = assignee?.threadId ?? sourceMsg?.senderThreadId ?? defaultMemberThreadId;
      const cwd = resolveTaskEffectiveCwd(room, threadId ? cwdOfThread?.(threadId) : undefined);
      return { threadId, cwd };
    },
    [cwdOfThread, defaultMemberThreadId, memberById, messageBySeq, room],
  );

  const openTaskArtifact = useCallback(
    (task: GroupTask, item: TaskDisplayArtifact, triggerEl: HTMLElement | null) => {
      const ctx = resolveTaskContext(task);
      const artifactThreadId = item.threadId ?? ctx.threadId;
      const artifactCwd = item.unresolvedRelativeOrigin ? undefined : (item.cwd ?? ctx.cwd);
      if (item.kind === "image" && item.imageUrl) {
        setPreviewImage({
          url: item.imageUrl,
          name: item.label,
          returnFocusTarget: triggerEl,
        });
        return;
      }
      if ((item.kind === "video" || item.kind === "audio") && item.mediaUrl) {
        setPreviewMedia({
          kind: item.kind,
          url: item.mediaUrl,
          name: item.label,
          path: item.path,
          threadId: artifactThreadId,
          cwd: artifactCwd,
          returnFocusTarget: triggerEl,
        });
        return;
      }
      if (item.unresolvedRelativeOrigin) {
        copyText(item.path, t("markdown.fileOpen.copiedFallback"));
        return;
      }
      invokeOpenFile(item.path, { threadId: artifactThreadId, cwd: artifactCwd });
    },
    [copyText, invokeOpenFile, resolveTaskContext, t],
  );

  const openArtifactContextMenu = useCallback(
    (task: GroupTask, item: TaskDisplayArtifact, event: ReactMouseEvent<HTMLElement>) => {
      event.preventDefault();
      event.stopPropagation();
      const ctx = resolveTaskContext(task);
      const artifactThreadId = item.threadId ?? ctx.threadId;
      const artifactCwd = item.unresolvedRelativeOrigin ? undefined : (item.cwd ?? ctx.cwd);
      setLinkMenu({
        target: {
          kind: "file",
          href: item.path,
          path: item.path,
          trigger: event.currentTarget,
          position: pointRect(event.clientX, event.clientY),
        },
        threadId: artifactThreadId,
        cwd: artifactCwd,
        ...(item.unresolvedRelativeOrigin ? { unresolvedOrigin: true } : {}),
      });
    },
    [resolveTaskContext],
  );

  const openDetailMarkdownFileLink = useCallback(
    (path: string, options: GroupOpenFileOptions & { readonly trigger?: HTMLElement | null }) => {
      if (!isSafeGroupFilePath(path)) {
        showToast(t("markdown.fileOpen.invalidPath"));
        return;
      }
      const effectiveThreadId = options.threadId ?? defaultMemberThreadId;
      const effectiveCwd = resolveTaskEffectiveCwd(
        room,
        options.cwd ?? (effectiveThreadId ? cwdOfThread?.(effectiveThreadId) : undefined),
      );
      if (isInlinePreviewableImagePath(path)) {
        const previewUrl = resolveGroupFileImageUrl({
          baseUri,
          room,
          senderThreadId: effectiveThreadId,
          remoteProxySessionId,
          cwd: effectiveCwd,
          rawPath: path,
        });
        if (previewUrl) {
          setPreviewImage({
            url: previewUrl,
            name: fileNameOfPath(path),
            returnFocusTarget: options.trigger ?? null,
          });
          return;
        }
      }
      const kind = inferClientTaskArtifactKind(path);
      if (kind === "video" || kind === "audio") {
        const mediaUrl = resolveTaskMediaStreamUrl({
          baseUri,
          room,
          threadId: effectiveThreadId,
          cwd: effectiveCwd,
          rawPath: path,
        });
        if (mediaUrl) {
          setPreviewMedia({
            kind,
            url: mediaUrl,
            name: fileNameOfPath(path),
            path,
            threadId: effectiveThreadId,
            cwd: effectiveCwd,
            returnFocusTarget: options.trigger ?? null,
          });
          return;
        }
      }
      invokeOpenFile(path, {
        line: options.line,
        external: options.external,
        reveal: options.reveal,
        threadId: effectiveThreadId,
        cwd: effectiveCwd,
      });
    },
    [
      baseUri,
      cwdOfThread,
      defaultMemberThreadId,
      invokeOpenFile,
      remoteProxySessionId,
      room,
      showToast,
      t,
    ],
  );

  const openMarkdownContextMenu = useCallback(
    (target: MarkdownLinkMenuTarget, threadId: string | undefined, cwd: string | undefined) => {
      setLinkMenu({ target, threadId, cwd });
    },
    [],
  );

  const statusOptions = useMemo(
    () =>
      TASK_STATUS_VALUES.map((value) => ({
        value,
        label: t(`board.status.${value}`),
      })),
    [t],
  );

  const assigneeOptions = useMemo(
    () => [
      { value: UNASSIGNED_VALUE, label: t("board.unassigned") },
      ...members.map((member) => ({
        value: member.memberId,
        label: member.displayName,
      })),
    ],
    [members, t],
  );

  const withTaskBusy = async (taskId: string, fn: () => Promise<void>): Promise<string | null> => {
    setBusyTaskIds((prev) => new Set(prev).add(taskId));
    setActionError(null);
    try {
      await fn();
      return null;
    } catch (err: unknown) {
      const formatted = t("board.actionFailed", {
        message: err instanceof Error ? err.message : String(err),
      });
      setActionError(formatted);
      return formatted;
    } finally {
      setBusyTaskIds((prev) => {
        if (!prev.has(taskId)) return prev;
        const next = new Set(prev);
        next.delete(taskId);
        return next;
      });
    }
  };

  const handleCreate = async (): Promise<void> => {
    const trimmed = newTitle.trim();
    if (!trimmed || creating || atLimit) return;
    const draftRev = createDraftRevRef.current;
    setCreating(true);
    setActionError(null);
    try {
      const trimmedNote = newNote.trim();
      await groupStore.createTask({
        roomId: room.roomId,
        title: trimmed.slice(0, GROUP_TASK_TITLE_MAX_LENGTH),
        ...(newAssigneeId !== UNASSIGNED_VALUE ? { assigneeMemberId: newAssigneeId } : {}),
        ...(newNeedsHuman ? { needsHuman: true } : {}),
        ...(trimmedNote.length > 0
          ? { progressNote: trimmedNote.slice(0, GROUP_TASK_NOTE_MAX_LENGTH) }
          : {}),
      });
      if (createDraftRevRef.current === draftRev) {
        setNewTitle("");
        setNewNote("");
        setNewNeedsHuman(false);
        setNewAssigneeId(UNASSIGNED_VALUE);
        setNewExpanded(false);
      }
    } catch (err: unknown) {
      setActionError(
        t("board.actionFailed", {
          message: err instanceof Error ? err.message : String(err),
        }),
      );
    } finally {
      setCreating(false);
    }
  };

  const handleSaveNote = async (task: GroupTask, clear = false): Promise<void> => {
    if (busyTaskIds.has(task.taskId)) return;
    const sessionId = noteEditSessionRef.current;
    const nextNote = clear ? null : noteDraft.trim() || null;
    const err = await withTaskBusy(task.taskId, async () => {
      await groupStore.updateTask({
        roomId: room.roomId,
        taskId: task.taskId,
        progressNote: nextNote,
      });
    });
    if (err === null && noteEditSessionRef.current === sessionId) {
      setEditingNoteTaskId(null);
      setNoteDraft("");
    }
  };

  const handleSaveTitle = async (task: GroupTask): Promise<void> => {
    if (busyTaskIds.has(task.taskId)) return;
    const sessionId = titleEditSessionRef.current;
    const trimmed = titleDraft.trim();
    if (!trimmed || trimmed === task.title) {
      if (titleEditSessionRef.current === sessionId) {
        setEditingTitleTaskId(null);
      }
      return;
    }
    const err = await withTaskBusy(task.taskId, async () => {
      await groupStore.updateTask({
        roomId: room.roomId,
        taskId: task.taskId,
        title: trimmed.slice(0, GROUP_TASK_TITLE_MAX_LENGTH),
      });
    });
    if (err === null && titleEditSessionRef.current === sessionId) {
      setEditingTitleTaskId(null);
    }
  };

  const detailTask = useMemo(
    () =>
      detailTaskId !== null ? (tasks.find((item) => item.taskId === detailTaskId) ?? null) : null,
    [detailTaskId, tasks],
  );

  useEffect(() => {
    if (detailTaskId !== null && detailTask === null) {
      setDetailTaskId(null);
    }
  }, [detailTask, detailTaskId]);

  const detailContext = useMemo(() => {
    if (detailTask === null) return null;
    const assignee =
      detailTask.assigneeMemberId !== undefined
        ? memberById.get(detailTask.assigneeMemberId)
        : undefined;
    const assignerLabel = resolveActorLabel(
      detailTask.assignedByType,
      detailTask.assignedByMemberId,
      memberById,
      t,
    );
    const creatorLabel = resolveActorLabel(
      detailTask.createdByType,
      detailTask.createdByMemberId,
      memberById,
      t,
    );
    const sourceMessage =
      detailTask.sourceMessageSeq !== undefined
        ? messageBySeq.get(detailTask.sourceMessageSeq)
        : undefined;
    const ctx = resolveTaskContext(detailTask);
    const displayArtifacts = collectTaskDisplayArtifacts({
      task: detailTask,
      sourceMessage,
      room,
      baseUri,
      threadId: ctx.threadId,
      remoteProxySessionId,
      cwd: ctx.cwd,
      memberById,
      cwdOfThread,
    });
    const assigneeInMembers =
      detailTask.assigneeMemberId !== undefined &&
      members.some((m) => m.memberId === detailTask.assigneeMemberId);
    const modalAssigneeOptions =
      detailTask.assigneeMemberId !== undefined && assignee !== undefined && !assigneeInMembers
        ? [...assigneeOptions, { value: assignee.memberId, label: assignee.displayName }]
        : assigneeOptions;
    const effectiveAssigneeValue =
      detailTask.assigneeMemberId !== undefined && assignee !== undefined
        ? detailTask.assigneeMemberId
        : UNASSIGNED_VALUE;
    return {
      assignee,
      assignerLabel,
      creatorLabel,
      sourceMessage,
      displayArtifacts,
      modalAssigneeOptions,
      effectiveAssigneeValue,
      threadId: ctx.threadId,
      cwd: ctx.cwd,
    };
  }, [
    assigneeOptions,
    baseUri,
    cwdOfThread,
    detailTask,
    memberById,
    members,
    messageBySeq,
    remoteProxySessionId,
    resolveTaskContext,
    room,
    t,
  ]);

  return (
    <aside
      ref={drawerRef}
      className={css.taskBoardDrawer}
      role={isOverlay ? "dialog" : undefined}
      aria-modal={isOverlay ? true : undefined}
      tabIndex={isOverlay ? -1 : undefined}
      aria-label={t("board.title")}
      data-group-task-board={room.roomId}
    >
      <div className={css.taskBoardHeader}>
        <div className={css.taskBoardHeaderMain}>
          <div className={css.taskBoardTitleRow}>
            <h2 className={css.taskBoardTitle}>{t("board.title")}</h2>
            {summary.needsHuman > 0 && (
              <span className={css.taskBoardNeedsHumanPill}>
                {t("board.summaryNeedsHuman", { count: String(summary.needsHuman) })}
              </span>
            )}
          </div>
          <div className={css.taskBoardSummary}>
            {t("board.summary", {
              inProgress: String(summary.inProgress + summary.blocked),
              todo: String(summary.todo),
              done: String(summary.done),
            })}
          </div>
        </div>
        <div className={css.taskBoardHeaderActions}>
          <Tooltip label={t("board.refresh")} side="bottom">
            <button
              type="button"
              className={css.taskBoardIconBtn}
              aria-label={t("board.refresh")}
              disabled={loading}
              onClick={() => void groupStore.loadTasks(room.roomId).catch(() => undefined)}
            >
              <IconRefreshOutlineRegular size={13} />
            </button>
          </Tooltip>
          <Tooltip label={t("board.close")} side="bottom">
            <button
              type="button"
              className={css.taskBoardIconBtn}
              aria-label={t("board.close")}
              onClick={onClose}
            >
              <IconCloseOutlineRegular size={13} />
            </button>
          </Tooltip>
        </div>
      </div>

      {/* Filter tabs */}
      <div className={css.taskBoardFilters} role="tablist" aria-label={t("board.title")}>
        {(
          [
            { id: "all", count: summary.total },
            { id: "needs_human", count: summary.needsHuman },
            { id: "active", count: summary.inProgress + summary.blocked },
            { id: "todo", count: summary.todo },
            { id: "done", count: summary.done + summary.cancelled },
          ] as const
        ).map((tab) => {
          const labelKey =
            tab.id === "needs_human"
              ? "board.filter.needsHuman"
              : tab.id === "active"
                ? "board.filter.active"
                : tab.id === "todo"
                  ? "board.filter.todo"
                  : tab.id === "done"
                    ? "board.filter.done"
                    : "board.filter.all";
          const active = filter === tab.id;
          return (
            <button
              key={tab.id}
              type="button"
              role="tab"
              aria-selected={active}
              className={clsx(
                css.taskBoardFilterBtn,
                active && css.taskBoardFilterBtnActive,
                tab.id === "needs_human" && tab.count > 0 && css.taskBoardFilterNeedsHuman,
              )}
              onClick={() => setFilter(tab.id)}
            >
              <span>{t(labelKey)}</span>
              {tab.count > 0 && <span className={css.taskBoardFilterCount}>{tab.count}</span>}
            </button>
          );
        })}
      </div>

      {/* Quick create form */}
      <div className={css.taskBoardComposer}>
        <div className={css.taskBoardNewRow}>
          <input
            type="text"
            className={css.taskBoardNewInput}
            placeholder={t("board.newPlaceholder")}
            aria-label={t("board.newPlaceholder")}
            maxLength={GROUP_TASK_TITLE_MAX_LENGTH}
            value={newTitle}
            disabled={atLimit}
            readOnly={creating}
            onFocus={() => setNewExpanded(true)}
            onChange={(e) => {
              if (creating) return;
              createDraftRevRef.current += 1;
              setNewTitle(e.target.value);
            }}
            onCompositionStart={ime.onCompositionStart}
            onCompositionEnd={ime.onCompositionEnd}
            onBlur={ime.onBlur}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !ime.isComposing(e)) {
                e.preventDefault();
                void handleCreate();
              }
            }}
          />
          <button
            type="button"
            className={css.taskBoardAddBtn}
            disabled={creating || atLimit || newTitle.trim().length === 0}
            onClick={() => void handleCreate()}
          >
            <IconPlusOutlineRegular size={12} />
            <span>{creating ? t("board.newAdding") : t("board.newAdd")}</span>
          </button>
        </div>

        {newExpanded && (
          <div className={css.taskBoardNewExtras}>
            <div className={css.taskBoardNewExtrasRow}>
              <div className={css.taskBoardNewAssignee}>
                <SelectField<string>
                  size="sm"
                  portal
                  disabled={creating || atLimit}
                  ariaLabel={t("board.newAssignee")}
                  value={newAssigneeId}
                  options={assigneeOptions}
                  onChange={(value) => {
                    if (creating) return;
                    createDraftRevRef.current += 1;
                    setNewAssigneeId(value);
                  }}
                />
              </div>
              <label className={css.taskBoardCheckboxLabel}>
                <input
                  type="checkbox"
                  disabled={creating || atLimit}
                  checked={newNeedsHuman}
                  onChange={(e) => {
                    if (creating) return;
                    createDraftRevRef.current += 1;
                    setNewNeedsHuman(e.target.checked);
                  }}
                />
                <span>{t("board.newNeedsHuman")}</span>
              </label>
            </div>
            <input
              type="text"
              className={css.taskBoardNoteInput}
              placeholder={t("board.newNotePlaceholder")}
              maxLength={GROUP_TASK_NOTE_MAX_LENGTH}
              value={newNote}
              disabled={atLimit}
              readOnly={creating}
              onChange={(e) => {
                if (creating) return;
                createDraftRevRef.current += 1;
                setNewNote(e.target.value);
              }}
              onCompositionStart={ime.onCompositionStart}
              onCompositionEnd={ime.onCompositionEnd}
              onBlur={ime.onBlur}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !ime.isComposing(e)) {
                  e.preventDefault();
                  void handleCreate();
                }
              }}
            />
          </div>
        )}
        {atLimit && (
          <div className={css.taskBoardHintError} role="alert">
            {t("board.limitReached", { max: String(GROUP_BOARD_MAX_TASKS) })}
          </div>
        )}
      </div>

      {error !== null && tasks.length > 0 && (
        <div className={css.taskBoardErrorBanner} role="alert" data-task-board-refresh-error="">
          <IconWarningOutlineRegular size={13} style={{ flex: "none" }} />
          <span className={css.taskBoardErrorBannerText}>
            {t("board.loadFailed", { message: error })}
          </span>
          <Button
            variant="outline"
            size="sm"
            disabled={loading}
            onClick={() => void groupStore.loadTasks(room.roomId).catch(() => undefined)}
          >
            {t("retry")}
          </Button>
        </div>
      )}

      {actionError !== null && (
        <div className={css.taskBoardErrorBanner} role="alert">
          <IconWarningOutlineRegular size={13} style={{ flex: "none" }} />
          <span className={css.taskBoardErrorBannerText}>{actionError}</span>
        </div>
      )}

      {/* Task list */}
      <div className={css.taskBoardList}>
        {error !== null && tasks.length === 0 ? (
          <div className={css.taskBoardState} role="alert">
            <IconWarningOutlineRegular size={16} />
            <span>{t("board.loadFailed", { message: error })}</span>
            <Button
              variant="outline"
              size="sm"
              onClick={() => void groupStore.loadTasks(room.roomId).catch(() => undefined)}
            >
              {t("retry")}
            </Button>
          </div>
        ) : loading && tasks.length === 0 ? (
          <div className={css.taskBoardState}>
            <StateDot state="ongoing" />
            <span>{t("board.loading")}</span>
          </div>
        ) : visibleTasks.length === 0 ? (
          <div className={css.taskBoardEmpty}>
            {tasks.length === 0 ? (
              <>
                <div className={css.taskBoardEmptyTitle}>{t("board.emptyTitle")}</div>
                <div className={css.taskBoardEmptyBody}>{t("board.emptyBody")}</div>
              </>
            ) : (
              <div className={css.taskBoardEmptyBody}>{t("board.emptyFilter")}</div>
            )}
          </div>
        ) : (
          visibleTasks.map((task) => {
            const busy = busyTaskIds.has(task.taskId);
            const assignee =
              task.assigneeMemberId !== undefined
                ? memberById.get(task.assigneeMemberId)
                : undefined;
            const assignerLabel = resolveActorLabel(
              task.assignedByType,
              task.assignedByMemberId,
              memberById,
              t,
            );
            const creatorLabel = resolveActorLabel(
              task.createdByType,
              task.createdByMemberId,
              memberById,
              t,
            );
            const isTerminal = task.status === "done" || task.status === "cancelled";
            const isEditingNote = editingNoteTaskId === task.taskId;
            const isEditingTitle = editingTitleTaskId === task.taskId;
            const assigneeValue =
              task.assigneeMemberId !== undefined &&
              members.some((m) => m.memberId === task.assigneeMemberId)
                ? task.assigneeMemberId
                : UNASSIGNED_VALUE;
            const cardAssigneeOptions =
              task.assigneeMemberId !== undefined &&
              assignee !== undefined &&
              assigneeValue === UNASSIGNED_VALUE
                ? [...assigneeOptions, { value: assignee.memberId, label: assignee.displayName }]
                : assigneeOptions;
            const effectiveAssigneeValue =
              task.assigneeMemberId !== undefined && assignee !== undefined
                ? task.assigneeMemberId
                : UNASSIGNED_VALUE;
            const sourceMessage =
              task.sourceMessageSeq !== undefined
                ? messageBySeq.get(task.sourceMessageSeq)
                : undefined;
            const taskCtx = resolveTaskContext(task);
            const displayArtifacts = collectTaskDisplayArtifacts({
              task,
              sourceMessage,
              room,
              baseUri,
              threadId: taskCtx.threadId,
              remoteProxySessionId,
              cwd: taskCtx.cwd,
              memberById,
              cwdOfThread,
            });
            const quickArtifacts = displayArtifacts.slice(0, CARD_QUICK_ARTIFACT_LIMIT);
            const extraArtifactCount = Math.max(
              0,
              displayArtifacts.length - CARD_QUICK_ARTIFACT_LIMIT,
            );

            return (
              <article
                key={task.taskId}
                className={clsx(
                  css.taskCard,
                  task.needsHuman && !isTerminal && css.taskCardNeedsHuman,
                  task.status === "blocked" && css.taskCardBlocked,
                  isTerminal && css.taskCardTerminal,
                )}
                data-task-id={task.taskId}
                data-task-status={task.status}
              >
                <div className={css.taskCardTop}>
                  <button
                    type="button"
                    className={css.taskShortIdBtn}
                    title={t("board.openDetail")}
                    onClick={() => setDetailTaskId(task.taskId)}
                  >
                    #{task.shortId}
                  </button>
                  <div className={css.taskStatusSelectWrap} data-task-status={task.status}>
                    <SelectField<GroupTaskStatus>
                      size="sm"
                      portal
                      disabled={busy}
                      ariaLabel={t(`board.status.${task.status}`)}
                      value={task.status}
                      options={statusOptions}
                      onChange={(nextStatus) => {
                        if (nextStatus === task.status) return;
                        void withTaskBusy(task.taskId, async () => {
                          await groupStore.updateTask({
                            roomId: room.roomId,
                            taskId: task.taskId,
                            status: nextStatus,
                          });
                        });
                      }}
                    />
                  </div>
                  {!isTerminal && (
                    <Tooltip
                      label={t(task.needsHuman ? "board.clearNeedsHuman" : "board.markNeedsHuman")}
                      side="top"
                    >
                      <button
                        type="button"
                        className={clsx(
                          css.taskNeedsHumanBtn,
                          task.needsHuman && css.taskNeedsHumanBtnActive,
                        )}
                        aria-pressed={task.needsHuman}
                        disabled={busy}
                        onClick={() => {
                          void withTaskBusy(task.taskId, async () => {
                            await groupStore.updateTask({
                              roomId: room.roomId,
                              taskId: task.taskId,
                              needsHuman: !task.needsHuman,
                            });
                          });
                        }}
                      >
                        <IconWarningOutlineRegular size={11} />
                        <span>{t("board.needsHumanBadge")}</span>
                      </button>
                    </Tooltip>
                  )}
                  <div className={css.taskCardTopSpacer} />
                  <Tooltip label={t("board.openDetail")} side="top">
                    <button
                      type="button"
                      className={css.taskCardIconBtn}
                      aria-label={t("board.openDetail")}
                      onClick={() => setDetailTaskId(task.taskId)}
                    >
                      <IconDeliverDocRegular size={12} />
                    </button>
                  </Tooltip>
                  <Tooltip label={t("board.titleEdit")} side="top">
                    <button
                      type="button"
                      className={css.taskCardIconBtn}
                      aria-label={t("board.titleEdit")}
                      disabled={busy}
                      onClick={() => {
                        titleEditSessionRef.current += 1;
                        setEditingTitleTaskId(task.taskId);
                        setTitleDraft(task.title);
                      }}
                    >
                      <IconEditOutlineRegular size={12} />
                    </button>
                  </Tooltip>
                  <Tooltip label={t("board.delete")} side="top">
                    <button
                      type="button"
                      className={clsx(css.taskCardIconBtn, css.taskCardDeleteBtn)}
                      aria-label={t("board.delete")}
                      disabled={busy}
                      onClick={() => {
                        void withTaskBusy(task.taskId, async () => {
                          await groupStore.deleteTask({
                            roomId: room.roomId,
                            taskId: task.taskId,
                          });
                        });
                      }}
                    >
                      <IconTrashOutlineRegular size={12} />
                    </button>
                  </Tooltip>
                </div>

                {/* Clickable Title -> Detail Summary Modal */}
                {isEditingTitle ? (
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
                        titleEditSessionRef.current += 1;
                        setTitleDraft(e.target.value);
                      }}
                      onCompositionStart={ime.onCompositionStart}
                      onCompositionEnd={ime.onCompositionEnd}
                      onBlur={ime.onBlur}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" && !ime.isComposing(e)) {
                          e.preventDefault();
                          void handleSaveTitle(task);
                        } else if (e.key === "Escape") {
                          e.preventDefault();
                          e.stopPropagation();
                          titleEditSessionRef.current += 1;
                          setEditingTitleTaskId(null);
                        }
                      }}
                    />
                    <Button
                      variant="outline"
                      size="sm"
                      disabled={busy || titleDraft.trim().length === 0}
                      onClick={() => void handleSaveTitle(task)}
                    >
                      {t("save")}
                    </Button>
                  </div>
                ) : (
                  <button
                    type="button"
                    className={clsx(css.taskTitleBtn, isTerminal && css.taskTitleDone)}
                    title={t("board.openDetail")}
                    data-task-open-detail={task.taskId}
                    onClick={() => setDetailTaskId(task.taskId)}
                  >
                    {task.title}
                  </button>
                )}

                {/* Ownership & Delegation lineage */}
                <div className={css.taskOwnershipRow}>
                  <div className={css.taskAssigneeControl}>
                    {assignee !== undefined && <MemberAvatar member={assignee} size={16} />}
                    <SelectField<string>
                      size="sm"
                      portal
                      disabled={busy}
                      ariaLabel={t("board.newAssignee")}
                      value={effectiveAssigneeValue}
                      options={cardAssigneeOptions}
                      onChange={(nextValue) => {
                        const nextAssigneeId = nextValue === UNASSIGNED_VALUE ? null : nextValue;
                        if (nextAssigneeId === (task.assigneeMemberId ?? null)) return;
                        void withTaskBusy(task.taskId, async () => {
                          await groupStore.updateTask({
                            roomId: room.roomId,
                            taskId: task.taskId,
                            assigneeMemberId: nextAssigneeId,
                          });
                        });
                      }}
                    />
                  </div>
                  {assignee !== undefined && assignerLabel !== null ? (
                    <span
                      className={css.taskLineageBadge}
                      title={t("board.handoff", {
                        assigner: assignerLabel,
                        assignee: assignee.displayName,
                      })}
                    >
                      {t("board.assignedBy", { assigner: assignerLabel })}
                    </span>
                  ) : creatorLabel !== null ? (
                    <span className={css.taskLineageBadge}>
                      {t("board.createdBy", { creator: creatorLabel })}
                    </span>
                  ) : null}
                </div>

                {/* Progress note */}
                {isEditingNote ? (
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
                        noteEditSessionRef.current += 1;
                        setNoteDraft(e.target.value);
                      }}
                      onCompositionStart={ime.onCompositionStart}
                      onCompositionEnd={ime.onCompositionEnd}
                      onBlur={ime.onBlur}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" && (e.metaKey || e.ctrlKey) && !ime.isComposing(e)) {
                          e.preventDefault();
                          void handleSaveNote(task, false);
                        } else if (e.key === "Escape") {
                          e.preventDefault();
                          e.stopPropagation();
                          noteEditSessionRef.current += 1;
                          setEditingNoteTaskId(null);
                        }
                      }}
                    />
                    <div className={css.taskNoteEditorActions}>
                      {task.progressNote !== undefined && (
                        <button
                          type="button"
                          className={css.taskLinkBtn}
                          disabled={busy}
                          onClick={() => void handleSaveNote(task, true)}
                        >
                          {t("board.noteClear")}
                        </button>
                      )}
                      <div className={css.taskCardTopSpacer} />
                      <button
                        type="button"
                        className={css.taskLinkBtn}
                        onClick={() => {
                          noteEditSessionRef.current += 1;
                          setEditingNoteTaskId(null);
                        }}
                      >
                        {t("cancel")}
                      </button>
                      <Button
                        variant="outline"
                        size="sm"
                        disabled={busy}
                        onClick={() => void handleSaveNote(task, false)}
                      >
                        {t("board.noteSave")}
                      </Button>
                    </div>
                  </div>
                ) : task.progressNote !== undefined ? (
                  <button
                    type="button"
                    className={css.taskNoteBox}
                    title={t("board.noteEdit")}
                    onClick={() => {
                      noteEditSessionRef.current += 1;
                      setEditingNoteTaskId(task.taskId);
                      setNoteDraft(task.progressNote ?? "");
                    }}
                  >
                    {task.progressNote}
                  </button>
                ) : (
                  <button
                    type="button"
                    className={css.taskAddNoteBtn}
                    onClick={() => {
                      noteEditSessionRef.current += 1;
                      setEditingNoteTaskId(task.taskId);
                      setNoteDraft("");
                    }}
                  >
                    + {t("board.noteEdit")}
                  </button>
                )}

                {/* Compact detail summary snippet */}
                {task.detail !== undefined && task.detail.trim().length > 0 && (
                  <button
                    type="button"
                    className={css.taskDetailHintRow}
                    title={t("board.openDetail")}
                    onClick={() => setDetailTaskId(task.taskId)}
                  >
                    <IconDeliverDocRegular size={11} />
                    <span className={css.taskDetailHintText}>
                      {summarizeDetailSnippet(task.detail)}
                    </span>
                  </button>
                )}

                {/* Quick-open artifact chips (images, videos, audio, files) */}
                {quickArtifacts.length > 0 && (
                  <div className={css.taskArtifactChips} data-task-artifacts={task.taskId}>
                    {quickArtifacts.map((item) => (
                      <QuickArtifactChip
                        key={item.id}
                        item={item}
                        onClick={(event) => openTaskArtifact(task, item, event.currentTarget)}
                        onContextMenu={(event) => openArtifactContextMenu(task, item, event)}
                      />
                    ))}
                    {extraArtifactCount > 0 && (
                      <button
                        type="button"
                        className={css.taskArtifactMoreBtn}
                        onClick={() => setDetailTaskId(task.taskId)}
                      >
                        {t("board.moreArtifacts", { count: String(extraArtifactCount) })}
                      </button>
                    )}
                  </div>
                )}

                {/* Meta & Quick Follow-up */}
                <div className={css.taskCardFooter}>
                  <div className={css.taskMeta}>
                    {task.sourceMessageSeq !== undefined && (
                      <span>{t("board.sourceSeq", { seq: String(task.sourceMessageSeq) })}</span>
                    )}
                    <span>
                      {task.completedAt !== undefined && task.status === "done"
                        ? t("board.completedAt", {
                            time: formatGroupRelativeTime(task.completedAt, now, t),
                          })
                        : t("board.updatedAt", {
                            time: formatGroupRelativeTime(task.updatedAt, now, t),
                          })}
                    </span>
                  </div>
                  {!isTerminal &&
                    assignee !== undefined &&
                    assignee.status === "active" &&
                    onFollowUpTask !== undefined && (
                      <Tooltip
                        label={t("board.pingAssigneeTooltip", { name: assignee.displayName })}
                        side="top"
                      >
                        <button
                          type="button"
                          className={css.taskPingBtn}
                          onClick={() => onFollowUpTask(task, assignee)}
                        >
                          {t("board.pingAssignee")}
                        </button>
                      </Tooltip>
                    )}
                </div>
              </article>
            );
          })
        )}
      </div>

      {/* Task Detail Summary Modal */}
      {detailTask !== null && detailContext !== null && (
        <GroupTaskDetailModal
          task={detailTask}
          room={room}
          assignee={detailContext.assignee}
          assignerLabel={detailContext.assignerLabel}
          creatorLabel={detailContext.creatorLabel}
          sourceMessage={detailContext.sourceMessage}
          displayArtifacts={detailContext.displayArtifacts}
          statusOptions={statusOptions}
          assigneeOptions={detailContext.modalAssigneeOptions}
          unassignedValue={UNASSIGNED_VALUE}
          effectiveAssigneeValue={detailContext.effectiveAssigneeValue}
          busy={busyTaskIds.has(detailTask.taskId)}
          canOpenFiles={canOpenFiles}
          hideLocalFileActions={effectiveHideLocalFileActions}
          threadId={detailContext.threadId}
          remoteProxySessionId={remoteProxySessionId}
          cwd={detailContext.cwd}
          mdLabels={mdLabels}
          imageLabels={imageLabels}
          expandCodeLabel={expandCodeLabel}
          collapseCodeLabel={collapseCodeLabel}
          onClose={() => setDetailTaskId(null)}
          onUpdateTask={(patch) => {
            const targetTaskId = detailTask.taskId;
            return withTaskBusy(targetTaskId, async () => {
              await groupStore.updateTask({
                roomId: room.roomId,
                taskId: targetTaskId,
                ...patch,
              });
            });
          }}
          onDeleteTask={async () => {
            const targetTaskId = detailTask.taskId;
            const err = await withTaskBusy(targetTaskId, async () => {
              await groupStore.deleteTask({
                roomId: room.roomId,
                taskId: targetTaskId,
              });
            });
            if (err === null) {
              setDetailTaskId((current) => (current === targetTaskId ? null : current));
            }
            return err;
          }}
          onFollowUpTask={onFollowUpTask}
          onOpenArtifact={(item, triggerEl) => openTaskArtifact(detailTask, item, triggerEl)}
          onArtifactContextMenu={(item, event) => openArtifactContextMenu(detailTask, item, event)}
          onOpenExternalLink={openExternalLink}
          onOpenFileLink={openDetailMarkdownFileLink}
          onOpenMarkdownContextMenu={openMarkdownContextMenu}
          t={t}
        />
      )}

      {/* Full-screen image lightbox */}
      <GroupImageLightbox
        image={previewImage}
        closeLabel={t("markdown.image.close")}
        onClose={() => setPreviewImage(null)}
      />

      {/* Inline video / audio lightbox */}
      <GroupTaskMediaLightbox
        media={previewMedia}
        allowExternalOpen={
          !effectiveHideLocalFileActions && canOpenFiles && onOpenFile !== undefined
        }
        onOpenExternal={(media) => {
          invokeOpenFile(media.path, {
            external: true,
            threadId: media.threadId,
            cwd: media.cwd,
          });
        }}
        onCopyPath={(filePath) => copyText(filePath, t("markdown.linkMenu.copied"))}
        onClose={() => setPreviewMedia(null)}
        t={t}
      />

      {/* File/link context menu */}
      <GroupLinkMenu
        linkMenu={linkMenu}
        room={room}
        remoteProxySessionId={remoteProxySessionId}
        canOpenFiles={canOpenFiles}
        hideLocalFileActions={effectiveHideLocalFileActions}
        blockFileResolution={linkMenu?.unresolvedOrigin === true}
        onOpenFile={onOpenFile}
        onClose={() => setLinkMenu(null)}
        onPreviewImage={setPreviewImage}
        onOpenFileBypassLightbox={invokeOpenFile}
        onOpenExternalLink={openExternalLink}
        onCopyText={copyText}
        t={t}
      />
    </aside>
  );
}
