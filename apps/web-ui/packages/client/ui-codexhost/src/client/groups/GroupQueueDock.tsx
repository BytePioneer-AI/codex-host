/**
 * Unified Group Chat queue dock positioned above the composer.
 * Displays both:
 * - State 2 (top): already-posted messages waiting for remaining busy members to become idle,
 *   dynamically shrinking as members drain, with per-member cancel chips and cancel-all action.
 * - State 1 (bottom): unsent all-busy messages held locally until any target is idle, with inline
 *   editing, drag/button reordering, retry on send failure, and removal.
 */
import {
  memo,
  useEffect,
  useMemo,
  useRef,
  useState,
  type DragEvent,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import clsx from "clsx";
import { splitAnnotatedMessage } from "@codexhost/shared-contracts/annotations";
import {
  splitGroupMentionSegments,
  stripGroupMentionLinks,
} from "@codexhost/shared-contracts/group-chat";
import type { GroupRoom, GroupSteerTarget } from "@codexhost/shared-contracts";
import type { SessionListState } from "@deepseek-ai/dsh-api-session-controller/client";
import type { WorkspaceSnapshot } from "@deepseek-ai/dsh-api-workspace-controller/client";
import type { SessionStatusSnapshot } from "@deepseek-ai/dsh-client-ui-session/client";
import type { TranslateNS } from "@deepseek-ai/dsh-client-ui-slots";
import {
  IconChevronDownOutlineRegular,
  IconChevronUpOutlineRegular,
  IconCloseOutlineRegular,
  IconEditOutlineRegular,
  IconQueueOutlineRegular,
  IconRefreshOutlineRegular,
  IconSendOutlineRegular,
  IconTrashOutlineRegular,
  IconWarningOutlineRegular,
  Tooltip,
} from "@deepseek-ai/dsh-client-ui-primitives";
import { MemberAvatar } from "./GroupAvatarStack.tsx";
import { isMemberHostOffline, type RemotePeerSummaryLike } from "./derive.ts";
import { useImeGuard } from "./ime-guard.ts";
import {
  buildEditedQueuedMessage,
  evaluateGroupMessageWaitState,
  type GroupPendingDeliveryItem,
  type GroupQueuedMessage,
  type GroupWaitingMember,
} from "./message-queue.ts";
import { isValidPrivateReplyTarget, type GroupReplyTargetResolution } from "./reply-target.ts";
import css from "./GroupQueueDock.module.css";

export type GroupQueueSteerSource = { itemId: string } | { triggerSeq: number };

export interface GroupQueueDockProps {
  readonly onSteer: (source: GroupQueueSteerSource, target: GroupSteerTarget) => Promise<void>;
  readonly room: GroupRoom;
  readonly pendingDeliveries: readonly GroupPendingDeliveryItem[];
  readonly items: readonly GroupQueuedMessage[];
  readonly dispatching: boolean;
  readonly paused?: boolean | undefined;
  readonly remotePeerOffline?: boolean | undefined;
  readonly workspacesSnapshot?: Pick<WorkspaceSnapshot, "items"> | undefined;
  readonly peersByHostId?: ReadonlyMap<string, RemotePeerSummaryLike> | undefined;
  readonly editingId: string | null;
  readonly cancellingMemberIds?: ReadonlySet<string> | undefined;
  readonly sessionList: SessionListState;
  readonly sessionStatuses: SessionStatusSnapshot;
  readonly recentlyAwakenedMemberIds?: ReadonlySet<string> | undefined;
  readonly onCancelPendingMember: (memberId: string) => void;
  readonly onCancelPendingMembers: (memberIds: readonly string[]) => void;
  readonly onResumeQueue?: (() => void) | undefined;
  readonly onStartEdit: (itemId: string) => void;
  readonly onCancelEdit: () => void;
  readonly onSaveEdit: (
    itemId: string,
    nextText: string,
    attachments: GroupQueuedMessage["attachments"],
  ) => void;
  readonly onRemove: (itemId: string) => void;
  readonly onMove: (itemId: string, direction: "up" | "down") => void;
  readonly onReorder: (orderedIds: readonly string[]) => void;
  readonly onRetry: (itemId: string) => void;
  readonly onJumpThread?: ((threadId: string) => void) | undefined;
  readonly t: TranslateNS<"codexhostGroups">;
}

export type QueuedItemBadgeTone =
  "error" | "waiting" | "paused" | "offline" | "queued-behind" | "ready";

export interface QueuedItemBadgeState {
  readonly tone: QueuedItemBadgeTone;
  readonly label: string;
}

export function resolveQueuedItemBadgeState(input: {
  readonly index: number;
  readonly hasError: boolean;
  readonly paused: boolean;
  readonly isEditing: boolean;
  readonly remotePeerOffline: boolean;
  readonly waitingMembers: readonly GroupWaitingMember[];
  readonly t: TranslateNS<"codexhostGroups">;
}): QueuedItemBadgeState {
  const { index, hasError, paused, isEditing, remotePeerOffline, waitingMembers, t } = input;
  if (hasError) {
    return { tone: "error", label: t("queue.statusFailed") };
  }
  if (waitingMembers.length > 0) {
    return { tone: "waiting", label: formatWaitingMembersSummary(waitingMembers, t) };
  }
  if (paused) {
    return { tone: "paused", label: t("queue.statusPaused") };
  }
  if (remotePeerOffline) {
    return { tone: "offline", label: t("queue.statusOffline") };
  }
  if (index > 0 || isEditing) {
    return { tone: "queued-behind", label: t("queue.waitingBehind") };
  }
  return { tone: "ready", label: t("queue.readyToSend") };
}

/** Validate inline edit content for a queued item, enforcing explicit active @mentions for private whispers. */
export function canSaveQueuedItemEdit(input: {
  readonly item: Pick<GroupQueuedMessage, "attachments" | "annotations" | "private">;
  readonly editText: string;
  readonly target: GroupReplyTargetResolution | null;
}): boolean {
  const hasContent =
    input.editText.trim().length > 0 ||
    input.item.attachments.length > 0 ||
    input.item.annotations.length > 0;
  if (!hasContent) return false;
  if (input.item.private === true) {
    return input.target !== null && isValidPrivateReplyTarget(input.target);
  }
  return true;
}

export function formatWaitingMembersSummary(
  waitingMembers: readonly GroupWaitingMember[],
  t: TranslateNS<"codexhostGroups">,
): string {
  if (waitingMembers.length === 0) return t("queue.readyToSend");
  if (waitingMembers.length === 1) {
    return t("queue.waitingOne", { name: waitingMembers[0]!.member.displayName });
  }
  if (waitingMembers.length === 2) {
    return t("queue.waitingTwo", {
      first: waitingMembers[0]!.member.displayName,
      second: waitingMembers[1]!.member.displayName,
    });
  }
  return t("queue.waitingMany", {
    first: waitingMembers[0]!.member.displayName,
    count: String(waitingMembers.length),
    others: String(waitingMembers.length - 1),
  });
}

function waitingReasonLabel(entry: GroupWaitingMember, t: TranslateNS<"codexhostGroups">): string {
  if (entry.reason === "needs-you") {
    return t(`needsYou.${entry.pendingKind ?? "approval"}`);
  }
  if (entry.reason === "pending") {
    return t("queue.reason.pending");
  }
  return t("member.status.running");
}

function renderMessagePreview(rawContent: string, fallbackText: string): ReactNode {
  const split = splitAnnotatedMessage(rawContent);
  const raw = (split.body || fallbackText).replace(/\s+/gu, " ").trim();
  if (!raw) return null;
  const segments = splitGroupMentionSegments(raw);
  return segments.map((segment, index) =>
    segment.kind === "mention" ? (
      <span key={index} className={css.previewMention}>
        @{segment.label}
      </span>
    ) : (
      <span key={index}>{segment.text}</span>
    ),
  );
}

function previewTitleText(rawContent: string, fallbackText: string): string {
  const split = splitAnnotatedMessage(rawContent);
  const raw = (split.body || fallbackText).replace(/\s+/gu, " ").trim();
  return stripGroupMentionLinks(raw);
}

function PrivateLockIcon({ size = 10 }: { readonly size?: number }): ReactNode {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <rect
        x="3.25"
        y="7.25"
        width="9.5"
        height="6.5"
        rx="1.75"
        stroke="currentColor"
        strokeWidth="1.5"
      />
      <path
        d="M5.5 7.25V5.25a2.5 2.5 0 0 1 5 0v2"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
      />
    </svg>
  );
}

export const GroupQueueDock = memo(function GroupQueueDock({
  room,
  pendingDeliveries,
  items,
  dispatching,
  paused = false,
  remotePeerOffline = false,
  workspacesSnapshot,
  peersByHostId,
  editingId,
  cancellingMemberIds,
  sessionList,
  sessionStatuses,
  recentlyAwakenedMemberIds,
  onCancelPendingMember,
  onCancelPendingMembers,
  onResumeQueue,
  onStartEdit,
  onCancelEdit,
  onSaveEdit,
  onRemove,
  onMove,
  onReorder,
  onRetry,
  onSteer,
  onJumpThread,
  t,
}: GroupQueueDockProps): ReactNode {
  const [steering, setSteering] = useState(false);
  const [expandedIds, setExpandedIds] = useState<ReadonlySet<string>>(() => new Set());
  const [editText, setEditText] = useState("");
  const [editAttachments, setEditAttachments] = useState<GroupQueuedMessage["attachments"]>([]);
  const [draggingId, setDraggingId] = useState<string | null>(null);
  const [dragOverId, setDragOverId] = useState<string | null>(null);
  const editTextareaRef = useRef<HTMLTextAreaElement>(null);
  const imeGuard = useImeGuard(editingId);

  const editingItem = useMemo(
    () => (editingId === null ? null : (items.find((item) => item.id === editingId) ?? null)),
    [items, editingId],
  );

  useEffect(() => {
    if (editingItem === null) return;
    setEditText(editingItem.draft.text);
    setEditAttachments(editingItem.attachments);
    const frame = requestAnimationFrame(() => {
      const el = editTextareaRef.current;
      if (el) {
        el.focus();
        el.setSelectionRange(el.value.length, el.value.length);
      }
    });
    return () => cancelAnimationFrame(frame);
  }, [editingItem?.id]);

  useEffect(() => {
    setExpandedIds((prev) => {
      if (prev.size === 0) return prev;
      const validIds = new Set<string>([
        ...pendingDeliveries.map((entry) => entry.id),
        ...items.map((item) => item.id),
      ]);
      let changed = false;
      const next = new Set<string>();
      for (const id of prev) {
        if (validIds.has(id)) next.add(id);
        else changed = true;
      }
      return changed ? next : prev;
    });
  }, [pendingDeliveries, items]);

  const evaluations = useMemo(
    () =>
      new Map(
        items.map((item) => [
          item.id,
          evaluateGroupMessageWaitState({
            room,
            content: item.content,
            sessionList,
            sessionStatuses,
            recentlyAwakenedMemberIds,
          }),
        ]),
      ),
    [items, room, sessionList, sessionStatuses, recentlyAwakenedMemberIds],
  );

  const editPreviewWait = useMemo(() => {
    if (editingItem === null) return null;
    const rebuilt = buildEditedQueuedMessage(editingItem, editText, room.members);
    return evaluateGroupMessageWaitState({
      room,
      content: rebuilt.content,
      sessionList,
      sessionStatuses,
      recentlyAwakenedMemberIds,
    });
  }, [editingItem, editText, room, sessionList, sessionStatuses, recentlyAwakenedMemberIds]);

  const totalCount = pendingDeliveries.length + items.length;
  if (totalCount === 0) return null;

  const canReorder = items.length > 1 && !dispatching;

  const steerButton = (
    entry: GroupWaitingMember,
    source: GroupQueueSteerSource,
    privateMessage: boolean,
    variant: "row" | "chip" = "row",
  ) => {
    const { member } = entry;
    const target = room.steerTargets?.find((candidate) => candidate.memberId === member.memberId);
    if (!target || Boolean(target.private) !== privateMessage || entry.reason === "needs-you")
      return null;
    const label = t("queue.steerMember", { name: member.displayName });
    const isChip = variant === "chip";
    return (
      <Tooltip portal label={label} side="top" delayMs={300}>
        <button
          type="button"
          className={isChip ? css.waitDetailSteer : clsx(css.action, css.actionSteer)}
          aria-label={label}
          data-group-queue-steer={member.memberId}
          disabled={
            dispatching ||
            steering ||
            cancellingMemberIds?.has(member.memberId) ||
            remotePeerOffline ||
            isMemberHostOffline(member, room, workspacesSnapshot, peersByHostId)
          }
          onClick={() => {
            setSteering(true);
            void onSteer(source, {
              memberId: member.memberId,
              expectedTurnId: target.expectedTurnId,
            }).finally(() => setSteering(false));
          }}
        >
          <IconSendOutlineRegular size={isChip ? 12 : 14} />
        </button>
      </Tooltip>
    );
  };

  const toggleExpand = (rowId: string): void => {
    setExpandedIds((prev) => {
      const next = new Set(prev);
      if (next.has(rowId)) next.delete(rowId);
      else next.add(rowId);
      return next;
    });
  };

  const editPrivateTargetInvalid =
    editingItem?.private === true &&
    (editPreviewWait === null || !isValidPrivateReplyTarget(editPreviewWait.target));

  const handleSaveCurrentEdit = (): void => {
    if (editingItem === null) return;
    if (
      !canSaveQueuedItemEdit({
        item: { ...editingItem, attachments: editAttachments },
        editText,
        target: editPreviewWait?.target ?? null,
      })
    ) {
      return;
    }
    onSaveEdit(editingItem.id, editText, editAttachments);
  };

  const handleEditKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>): void => {
    if (imeGuard.isComposing(event)) return;
    if (event.key === "Escape") {
      event.preventDefault();
      onCancelEdit();
      return;
    }
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      handleSaveCurrentEdit();
    }
  };

  const handleDragStart = (event: DragEvent<HTMLLIElement>, itemId: string): void => {
    if (!canReorder) return;
    setDraggingId(itemId);
    event.dataTransfer.effectAllowed = "move";
    event.dataTransfer.setData("text/plain", itemId);
  };

  const handleDragOver = (event: DragEvent<HTMLLIElement>, itemId: string): void => {
    if (!canReorder || draggingId === null || draggingId === itemId) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "move";
    if (dragOverId !== itemId) setDragOverId(itemId);
  };

  const handleDrop = (event: DragEvent<HTMLLIElement>, targetId: string): void => {
    event.preventDefault();
    const sourceId = draggingId ?? event.dataTransfer.getData("text/plain");
    setDraggingId(null);
    setDragOverId(null);
    if (!sourceId || sourceId === targetId) return;
    const orderedIds = items.map((item) => item.id);
    const from = orderedIds.indexOf(sourceId);
    const to = orderedIds.indexOf(targetId);
    if (from < 0 || to < 0 || from === to) return;
    const next = [...orderedIds];
    const [moved] = next.splice(from, 1);
    next.splice(to, 0, moved!);
    onReorder(next);
  };

  const handleDragEnd = (): void => {
    setDraggingId(null);
    setDragOverId(null);
  };

  const showPausedBanner = paused && items.length > 0;
  const headerHintText = items.length > 0 ? t("queue.autoHintUnsent") : t("queue.autoHintPending");

  return (
    <div className={css.dock} data-group-queue-dock="">
      <div className={css.panel}>
        <div className={css.header}>
          <div className={css.headerLeft}>
            <span className={css.headerIcon} aria-hidden="true">
              <IconQueueOutlineRegular size={13} />
            </span>
            <span>{t("queue.title")}</span>
            <span className={css.headerCount} data-group-queue-count={String(totalCount)}>
              {totalCount}
            </span>
            {showPausedBanner && (
              <span className={css.pausedBadge} data-group-queue-paused="">
                {t("queue.statusPaused")}
              </span>
            )}
          </div>
          {showPausedBanner && onResumeQueue !== undefined ? (
            <button
              type="button"
              className={css.resumeBtn}
              data-group-queue-resume=""
              onClick={onResumeQueue}
            >
              {t("queue.resume")}
            </button>
          ) : (
            <span className={css.headerHint}>{headerHintText}</span>
          )}
        </div>

        <ul className={css.list} aria-label={t("queue.listAria", { count: String(totalCount) })}>
          {pendingDeliveries.map((delivery) => {
            const waitingMembers = delivery.waitingMembers;
            const isExpanded = expandedIds.has(delivery.id) && waitingMembers.length > 0;
            const hasNeedsYou = waitingMembers.some((entry) => entry.reason === "needs-you");
            const hasRunning = waitingMembers.some((entry) => entry.reason === "running");
            const waitSummary = formatWaitingMembersSummary(waitingMembers, t);
            const waitTooltip = waitingMembers
              .map((entry) => `@${entry.member.displayName} · ${waitingReasonLabel(entry, t)}`)
              .join("\n");
            const memberIds = waitingMembers.map((entry) => entry.member.memberId);
            const allCancelling =
              cancellingMemberIds !== undefined &&
              memberIds.length > 0 &&
              memberIds.every((id) => cancellingMemberIds.has(id));
            const msg = delivery.message;
            const splitMsg = msg !== null ? splitAnnotatedMessage(msg.content) : null;
            const annotationCount = splitMsg?.annotations.length ?? 0;
            const attachmentCount = msg?.attachments?.length ?? 0;
            const fallbackPreview =
              delivery.triggerSeq !== undefined
                ? t("queue.pendingFallbackSeq", { seq: String(delivery.triggerSeq) })
                : t("queue.pendingFallback");
            const previewTitle =
              msg !== null ? previewTitleText(msg.content, fallbackPreview) : fallbackPreview;

            return (
              <li
                key={delivery.id}
                className={clsx(css.row, css.rowPending)}
                data-group-queue-stage="pending"
                data-group-queue-pending-item={delivery.id}
              >
                <div className={css.rowMain}>
                  <span className={css.leadPending} aria-hidden="true">
                    <span
                      className={clsx(
                        css.pendingLeadDot,
                        hasNeedsYou && css.pendingLeadDotNeedsYou,
                      )}
                    />
                  </span>

                  <div className={css.contentWrap}>
                    <span className={css.sentTag} data-group-queue-sent-tag="">
                      {delivery.isRelay && msg?.senderName
                        ? t("queue.relayFrom", { name: msg.senderName })
                        : t("queue.sentBadge")}
                    </span>
                    {msg?.visibleToMemberIds !== undefined && msg.visibleToMemberIds.length > 0 && (
                      <span className={css.privateTag} data-group-queue-private="">
                        <PrivateLockIcon size={10} />
                        <span>{t("queue.privateBadge")}</span>
                      </span>
                    )}
                    {annotationCount > 0 && (
                      <span className={css.metaTag}>
                        {t("annotation.trayCount", { count: String(annotationCount) })}
                      </span>
                    )}
                    {attachmentCount > 0 && (
                      <span className={css.metaTag}>
                        {t("queue.attachmentsCount", { count: String(attachmentCount) })}
                      </span>
                    )}
                    {msg?.replyToSeq !== undefined && (
                      <span className={css.metaTag}>#{msg.replyToSeq}</span>
                    )}
                    <span className={css.preview} title={previewTitle}>
                      {msg !== null
                        ? renderMessagePreview(msg.content, fallbackPreview)
                        : fallbackPreview}
                    </span>
                  </div>

                  <div className={css.rowMeta}>
                    <Tooltip portal label={waitTooltip} side="top" delayMs={250}>
                      <button
                        type="button"
                        className={clsx(
                          css.waitBadge,
                          hasNeedsYou && css.waitBadgeNeedsYou,
                          isExpanded && css.waitBadgeExpanded,
                        )}
                        aria-expanded={isExpanded}
                        data-group-queue-wait-toggle={delivery.id}
                        onClick={() => toggleExpand(delivery.id)}
                      >
                        <span
                          className={clsx(
                            css.waitDot,
                            hasNeedsYou
                              ? css.waitDotNeedsYou
                              : hasRunning
                                ? css.waitDotRunning
                                : css.waitDotPending,
                          )}
                          aria-hidden="true"
                        />
                        <span className={css.waitBadgeText}>{waitSummary}</span>
                        {(waitingMembers.length > 1 || isExpanded) &&
                          (isExpanded ? (
                            <IconChevronUpOutlineRegular size={11} className={css.waitChevron} />
                          ) : (
                            <IconChevronDownOutlineRegular size={11} className={css.waitChevron} />
                          ))}
                      </button>
                    </Tooltip>

                    <div className={css.actions}>
                      {!isExpanded &&
                        waitingMembers.length === 1 &&
                        msg &&
                        steerButton(
                          waitingMembers[0]!,
                          { triggerSeq: msg.seq },
                          msg.visibleToMemberIds !== undefined,
                          "row",
                        )}
                      <Tooltip portal label={t("queue.cancelRemaining")} side="top" delayMs={350}>
                        <button
                          type="button"
                          className={clsx(css.action, css.actionDanger)}
                          aria-label={t("queue.cancelRemaining")}
                          disabled={allCancelling}
                          data-group-queue-pending-cancel-all={delivery.id}
                          onClick={() => onCancelPendingMembers(memberIds)}
                        >
                          <IconTrashOutlineRegular size={14} />
                        </button>
                      </Tooltip>
                    </div>
                  </div>
                </div>

                {isExpanded && (
                  <div className={css.waitDetails} data-group-queue-wait-details={delivery.id}>
                    {waitingMembers.map((entry) => {
                      const cancellingOne =
                        cancellingMemberIds?.has(entry.member.memberId) === true;
                      return (
                        <span
                          key={entry.member.memberId}
                          className={clsx(
                            css.waitDetailChip,
                            entry.reason === "needs-you" && css.waitDetailChipNeedsYou,
                          )}
                          data-group-queue-pending-chip={entry.member.memberId}
                        >
                          <MemberAvatar member={entry.member} size={14} />
                          <span className={css.waitDetailName}>@{entry.member.displayName}</span>
                          <span
                            className={clsx(
                              css.waitDetailStatus,
                              entry.reason === "needs-you" && css.waitDetailStatusNeedsYou,
                            )}
                          >
                            {waitingReasonLabel(entry, t)}
                          </span>
                          {entry.reason === "needs-you" && onJumpThread !== undefined && (
                            <button
                              type="button"
                              className={css.waitDetailJump}
                              onClick={() => onJumpThread(entry.member.threadId)}
                            >
                              {t("live.handle")}
                            </button>
                          )}
                          {msg &&
                            steerButton(
                              entry,
                              { triggerSeq: msg.seq },
                              msg.visibleToMemberIds !== undefined,
                              "chip",
                            )}
                          <Tooltip
                            portal
                            label={t("queue.cancelMember", { name: entry.member.displayName })}
                            side="top"
                            delayMs={300}
                          >
                            <button
                              type="button"
                              className={css.waitDetailCancel}
                              aria-label={t("queue.cancelMember", {
                                name: entry.member.displayName,
                              })}
                              disabled={cancellingOne}
                              data-group-queue-pending-cancel-member={entry.member.memberId}
                              onClick={() => onCancelPendingMember(entry.member.memberId)}
                            >
                              <IconCloseOutlineRegular size={10} />
                            </button>
                          </Tooltip>
                        </span>
                      );
                    })}
                  </div>
                )}
              </li>
            );
          })}

          {items.map((item, index) => {
            const evaluation = evaluations.get(item.id);
            const waitingMembers = evaluation?.waitingMembers ?? [];
            const isEditing = editingId === item.id;
            const isExpanded = expandedIds.has(item.id) && waitingMembers.length > 0;
            const hasNeedsYou = waitingMembers.some((entry) => entry.reason === "needs-you");
            const hasRunning = waitingMembers.some((entry) => entry.reason === "running");
            const hasError =
              item.error !== null && item.error !== undefined && item.error.length > 0;
            const itemTargetsOffline =
              remotePeerOffline ||
              (room.remote === undefined &&
                (evaluation?.target.members.length ?? 0) > 0 &&
                evaluation!.target.members.every((member) =>
                  isMemberHostOffline(member, room, workspacesSnapshot, peersByHostId),
                ));
            const badgeState = resolveQueuedItemBadgeState({
              index,
              hasError,
              paused,
              isEditing,
              remotePeerOffline: itemTargetsOffline,
              waitingMembers,
              t,
            });
            const waitTooltip =
              badgeState.tone === "error"
                ? (item.error ?? badgeState.label)
                : badgeState.tone === "waiting"
                  ? waitingMembers
                      .map(
                        (entry) => `@${entry.member.displayName} · ${waitingReasonLabel(entry, t)}`,
                      )
                      .join("\n")
                  : badgeState.label;
            const busyDisabled = dispatching || item.sending === true;
            const isDraggable = canReorder && !isEditing && !busyDisabled;
            const canSaveEdit = canSaveQueuedItemEdit({
              item: { ...item, attachments: editAttachments },
              editText,
              target: isEditing ? (editPreviewWait?.target ?? null) : null,
            });

            return (
              <li
                key={item.id}
                className={css.row}
                data-group-queue-stage="queued"
                data-group-queue-item={item.id}
                data-dragging={draggingId === item.id ? "true" : undefined}
                data-drag-over={dragOverId === item.id ? "true" : undefined}
                draggable={isDraggable}
                onDragStart={(e) => handleDragStart(e, item.id)}
                onDragOver={(e) => handleDragOver(e, item.id)}
                onDragLeave={() => {
                  if (dragOverId === item.id) setDragOverId(null);
                }}
                onDrop={(e) => handleDrop(e, item.id)}
                onDragEnd={handleDragEnd}
              >
                {isEditing ? (
                  <div className={css.editBox} data-group-queue-editor={item.id}>
                    {editAttachments.map(
                      (file) =>
                        file.uploadId && (
                          <div key={file.uploadId} className={css.editActions}>
                            <span className={css.preview} title={file.name}>
                              {file.name}
                            </span>
                            <button
                              type="button"
                              className={clsx(css.action, css.actionDanger)}
                              aria-label={t("composer.removeAttachment", { name: file.name })}
                              onClick={() =>
                                setEditAttachments((current) =>
                                  current.filter((entry) => entry.uploadId !== file.uploadId),
                                )
                              }
                            >
                              <IconTrashOutlineRegular size={14} />
                            </button>
                          </div>
                        ),
                    )}
                    <textarea
                      ref={editTextareaRef}
                      rows={2}
                      className={css.editTextarea}
                      value={editText}
                      aria-label={t("queue.editInputAria")}
                      onChange={(e) => setEditText(e.target.value)}
                      onCompositionStart={imeGuard.onCompositionStart}
                      onCompositionEnd={imeGuard.onCompositionEnd}
                      onBlur={imeGuard.onBlur}
                      onKeyDown={handleEditKeyDown}
                    />
                    <div className={css.editFooter}>
                      <span
                        className={clsx(css.editHint, editPrivateTargetInvalid && css.editHintWarn)}
                        role={editPrivateTargetInvalid ? "status" : undefined}
                        title={
                          editPrivateTargetInvalid
                            ? t("composer.privateRequiresMention")
                            : undefined
                        }
                      >
                        {editPrivateTargetInvalid
                          ? t("composer.privateRequiresMention")
                          : editPreviewWait !== null && editPreviewWait.shouldQueue
                            ? formatWaitingMembersSummary(editPreviewWait.waitingMembers, t)
                            : paused
                              ? t("queue.editPausedHint")
                              : t("queue.editReadyHint")}
                      </span>
                      <div className={css.editActions}>
                        <button type="button" className={css.editCancelBtn} onClick={onCancelEdit}>
                          {t("cancel")}
                        </button>
                        <button
                          type="button"
                          className={css.editSaveBtn}
                          disabled={!canSaveEdit}
                          data-group-queue-edit-save={item.id}
                          onClick={handleSaveCurrentEdit}
                        >
                          {t("save")}
                        </button>
                      </div>
                    </div>
                  </div>
                ) : (
                  <>
                    <div className={css.rowMain}>
                      <span
                        className={clsx(css.lead, isDraggable && css.leadDraggable)}
                        title={isDraggable ? t("queue.dragReorder") : undefined}
                        aria-hidden="true"
                      >
                        {isDraggable && <span className={css.grip} />}
                        <IconQueueOutlineRegular size={14} />
                      </span>

                      <div className={css.contentWrap}>
                        {item.private === true && (
                          <span className={css.privateTag} data-group-queue-private="">
                            <PrivateLockIcon size={10} />
                            <span>{t("queue.privateBadge")}</span>
                          </span>
                        )}
                        {item.annotations.length > 0 && (
                          <span className={css.metaTag}>
                            {t("annotation.trayCount", { count: String(item.annotations.length) })}
                          </span>
                        )}
                        {item.attachments.length > 0 && (
                          <span className={css.metaTag}>
                            {t("queue.attachmentsCount", {
                              count: String(item.attachments.length),
                            })}
                          </span>
                        )}
                        {item.replyToSeq !== undefined && (
                          <span className={css.metaTag}>#{item.replyToSeq}</span>
                        )}
                        <span className={css.preview} title={item.draft.text}>
                          {renderMessagePreview(item.bodyContent, item.draft.text)}
                        </span>
                      </div>

                      <div className={css.rowMeta}>
                        {item.sending ? (
                          <span className={css.statusText} role="status">
                            {t("composer.sending")}
                          </span>
                        ) : (
                          <Tooltip portal label={waitTooltip} side="top" delayMs={250}>
                            <button
                              type="button"
                              className={clsx(
                                css.waitBadge,
                                badgeState.tone === "error" && css.waitBadgeError,
                                badgeState.tone === "paused" && css.waitBadgePaused,
                                badgeState.tone === "waiting" &&
                                  hasNeedsYou &&
                                  css.waitBadgeNeedsYou,
                                isExpanded && css.waitBadgeExpanded,
                              )}
                              aria-expanded={waitingMembers.length > 0 ? isExpanded : undefined}
                              data-group-queue-wait-toggle={item.id}
                              data-group-queue-badge-tone={badgeState.tone}
                              onClick={() => {
                                if (waitingMembers.length > 0) toggleExpand(item.id);
                              }}
                            >
                              <span
                                className={clsx(
                                  css.waitDot,
                                  badgeState.tone === "error"
                                    ? css.waitDotError
                                    : badgeState.tone === "ready"
                                      ? css.waitDotReady
                                      : badgeState.tone === "paused"
                                        ? css.waitDotPaused
                                        : badgeState.tone === "waiting"
                                          ? hasNeedsYou
                                            ? css.waitDotNeedsYou
                                            : hasRunning
                                              ? css.waitDotRunning
                                              : css.waitDotPending
                                          : css.waitDotPending,
                                )}
                                aria-hidden="true"
                              />
                              <span className={css.waitBadgeText}>{badgeState.label}</span>
                              {badgeState.tone === "waiting" &&
                                (waitingMembers.length > 1 || isExpanded) &&
                                (isExpanded ? (
                                  <IconChevronUpOutlineRegular
                                    size={11}
                                    className={css.waitChevron}
                                  />
                                ) : (
                                  <IconChevronDownOutlineRegular
                                    size={11}
                                    className={css.waitChevron}
                                  />
                                ))}
                            </button>
                          </Tooltip>
                        )}

                        <div className={css.actions}>
                          {!isExpanded &&
                            waitingMembers.length === 1 &&
                            steerButton(
                              waitingMembers[0]!,
                              { itemId: item.id },
                              item.private === true,
                              "row",
                            )}
                          <Tooltip portal label={t("queue.edit")} side="top" delayMs={350}>
                            <button
                              type="button"
                              className={css.action}
                              aria-label={t("queue.edit")}
                              disabled={busyDisabled}
                              data-group-queue-edit={item.id}
                              onClick={() => onStartEdit(item.id)}
                            >
                              <IconEditOutlineRegular size={14} />
                            </button>
                          </Tooltip>

                          {items.length > 1 && (
                            <>
                              <Tooltip portal label={t("queue.moveUp")} side="top" delayMs={350}>
                                <button
                                  type="button"
                                  className={css.action}
                                  aria-label={t("queue.moveUp")}
                                  disabled={busyDisabled || index === 0}
                                  data-group-queue-move-up={item.id}
                                  onClick={() => onMove(item.id, "up")}
                                >
                                  <IconChevronUpOutlineRegular size={13} />
                                </button>
                              </Tooltip>
                              <Tooltip portal label={t("queue.moveDown")} side="top" delayMs={350}>
                                <button
                                  type="button"
                                  className={css.action}
                                  aria-label={t("queue.moveDown")}
                                  disabled={busyDisabled || index === items.length - 1}
                                  data-group-queue-move-down={item.id}
                                  onClick={() => onMove(item.id, "down")}
                                >
                                  <IconChevronDownOutlineRegular size={13} />
                                </button>
                              </Tooltip>
                            </>
                          )}

                          {hasError && (
                            <Tooltip
                              portal
                              label={t("queue.retryTooltip")}
                              side="top"
                              delayMs={350}
                            >
                              <button
                                type="button"
                                className={clsx(css.action, css.actionRetry)}
                                aria-label={t("queue.retry")}
                                disabled={busyDisabled}
                                data-group-queue-retry={item.id}
                                onClick={() => onRetry(item.id)}
                              >
                                <IconRefreshOutlineRegular size={14} />
                              </button>
                            </Tooltip>
                          )}

                          <Tooltip portal label={t("queue.remove")} side="top" delayMs={350}>
                            <button
                              type="button"
                              className={clsx(css.action, css.actionDanger)}
                              aria-label={t("queue.remove")}
                              disabled={busyDisabled}
                              data-group-queue-remove={item.id}
                              onClick={() => onRemove(item.id)}
                            >
                              <IconTrashOutlineRegular size={14} />
                            </button>
                          </Tooltip>
                        </div>
                      </div>
                    </div>

                    {isExpanded && (
                      <div className={css.waitDetails} data-group-queue-wait-details={item.id}>
                        {waitingMembers.map((entry) => (
                          <span
                            key={entry.member.memberId}
                            className={clsx(
                              css.waitDetailChip,
                              entry.reason === "needs-you" && css.waitDetailChipNeedsYou,
                            )}
                          >
                            <MemberAvatar member={entry.member} size={14} />
                            <span className={css.waitDetailName}>@{entry.member.displayName}</span>
                            <span
                              className={clsx(
                                css.waitDetailStatus,
                                entry.reason === "needs-you" && css.waitDetailStatusNeedsYou,
                              )}
                            >
                              {waitingReasonLabel(entry, t)}
                            </span>
                            {steerButton(entry, { itemId: item.id }, item.private === true, "chip")}
                            {entry.reason === "needs-you" && onJumpThread !== undefined && (
                              <button
                                type="button"
                                className={css.waitDetailJump}
                                onClick={() => onJumpThread(entry.member.threadId)}
                              >
                                {t("live.handle")}
                              </button>
                            )}
                          </span>
                        ))}
                      </div>
                    )}

                    {item.error !== null && item.error !== undefined && (
                      <div className={css.rowError} role="alert" data-group-queue-error={item.id}>
                        <IconWarningOutlineRegular size={12} />
                        <span>{item.error}</span>
                      </div>
                    )}
                  </>
                )}
              </li>
            );
          })}
        </ul>
      </div>
    </div>
  );
});
