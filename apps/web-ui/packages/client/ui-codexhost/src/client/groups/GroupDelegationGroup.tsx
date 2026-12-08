/** Collapsible background delegation summary & rotating live status ticker for Workbench mode. */
import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type ReactNode,
} from "react";
import clsx from "clsx";
import {
  stripGroupMentionLinks,
  type GroupMember,
  type GroupMessage,
  type GroupRoom,
} from "@codexhost/shared-contracts";
import type { TranslateNS } from "@deepseek-ai/dsh-client-ui-slots";
import { type MarkdownLabels } from "@deepseek-ai/dsh-client-ui-primitives";
import { deriveLiveDelegationAssignments } from "./delegation-state.ts";
import { MemberAvatar, resolveMemberAccent } from "./GroupAvatarStack.tsx";
import { AgentMessageMarkdown, type GroupLinkMenuState } from "./GroupMessageMarkdown.tsx";
import { groupAnswerKey } from "./response-annotations.tsx";
import { formatWorkDuration } from "./live-activity.ts";
import type {
  GroupLiveMemberEntry,
  GroupLiveObserver,
  GroupLiveSnapshot,
} from "./live-observer.ts";
import css from "./GroupChatPage.module.css";

const EMPTY_LIVE_SNAPSHOT: GroupLiveSnapshot = { roomId: null, entries: [] };
const noopSubscribe = (): (() => void) => () => {};
const getEmptyLiveSnapshot = (): GroupLiveSnapshot => EMPTY_LIVE_SNAPSHOT;

export type DelegationItemStatus = "completed" | "running" | "queued" | "blocked" | "pending";

export interface DelegationTaskEntry {
  readonly key: string;
  readonly dispatchId?: string | undefined;
  readonly targetMember?: GroupMember | undefined;
  readonly targetMemberId?: string | undefined;
  readonly targetName: string;
  readonly dispatchMsg?: GroupMessage | undefined;
  readonly reportMsg?: GroupMessage | undefined;
  readonly status: DelegationItemStatus;
  readonly durationMs?: number | undefined;
  readonly freshContext: boolean;
}

export type WorkbenchTimelineItem =
  | { readonly type: "message"; readonly message: GroupMessage }
  | {
      readonly type: "delegation";
      readonly key: string;
      readonly anchorSeq: number;
      readonly messages: readonly GroupMessage[];
    };

/**
 * Group contiguous internal workbench delegation messages (dispatch + background report)
 * into collapsible clusters while leaving public user/Lead messages untouched.
 */
export function buildWorkbenchTimelineItems(
  messages: readonly GroupMessage[],
  collapseInternal: boolean,
): readonly WorkbenchTimelineItem[] {
  if (!collapseInternal) {
    return messages.map((message) => ({ type: "message", message }));
  }
  const items: WorkbenchTimelineItem[] = [];
  let buffer: GroupMessage[] = [];
  const flush = (isTrailingCluster: boolean) => {
    if (buffer.length === 0) return;
    const first = buffer[0]!;
    const last = buffer[buffer.length - 1]!;
    // Non-trailing clusters are bounded by a following public message, so `last.messageId`
    // stays stable even when earlier contiguous internal history is prepended.
    items.push({
      type: "delegation",
      key: isTrailingCluster ? "delegation:trailing" : `delegation:end:${last.messageId}`,
      anchorSeq: first.seq,
      messages: buffer,
    });
    buffer = [];
  };
  for (const msg of messages) {
    if (msg.channel === "internal") {
      buffer.push(msg);
    } else {
      flush(false);
      items.push({ type: "message", message: msg });
    }
  }
  flush(true);
  return items;
}

function formatTotalDuration(entries: readonly DelegationTaskEntry[]): string | undefined {
  let total = 0;
  let hasAny = false;
  for (const entry of entries) {
    if (entry.durationMs !== undefined && entry.durationMs >= 0) {
      total += entry.durationMs;
      hasAny = true;
    }
  }
  if (!hasAny) return undefined;
  return formatWorkDuration(total);
}

/** Smooth vertical cross-fade rotating text strip for active background progress. */
export const RotatingPhrase = memo(function RotatingPhrase({
  phrases,
  intervalMs = 2_600,
  className,
}: {
  readonly phrases: readonly string[];
  readonly intervalMs?: number | undefined;
  readonly className?: string | undefined;
}): ReactNode {
  const signature = phrases.join("\0");
  const [index, setIndex] = useState(0);

  useEffect(() => {
    setIndex(0);
    if (phrases.length <= 1) return;
    const timer = window.setInterval(() => {
      setIndex((prev) => (prev + 1) % phrases.length);
    }, intervalMs);
    return () => window.clearInterval(timer);
  }, [signature, phrases.length, intervalMs]);

  const safeIndex = phrases.length === 0 ? 0 : index % phrases.length;
  const current = phrases[safeIndex] ?? "";
  return (
    <span className={clsx(css.rotatingPhraseSlot, className)}>
      <span key={`${safeIndex}:${current}`} className={css.rotatingPhraseText}>
        {current}
      </span>
    </span>
  );
});

function DelegationBranchIcon(): ReactNode {
  return (
    <svg width={13} height={13} viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <circle cx="4" cy="3.5" r="1.75" stroke="currentColor" strokeWidth="1.35" />
      <circle cx="12" cy="12.5" r="1.75" stroke="currentColor" strokeWidth="1.35" />
      <path
        d="M4 5.25v2.25a3 3 0 0 0 3 3h3.25M10.25 10.5L8.75 9m1.5 1.5l-1.5 1.5"
        stroke="currentColor"
        strokeWidth="1.35"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function ChevronIcon({ expanded }: { readonly expanded: boolean }): ReactNode {
  return (
    <svg
      width={12}
      height={12}
      viewBox="0 0 16 16"
      fill="none"
      aria-hidden="true"
      className={clsx(css.delegationChevron, expanded && css.delegationChevronOpen)}
    >
      <path
        d="M6 3.75L10.5 8 6 12.25"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

export interface GroupDelegationGroupProps {
  readonly room: GroupRoom;
  readonly anchorSeq: number;
  readonly isTrailing?: boolean | undefined;
  readonly expanded?: boolean | undefined;
  readonly onToggleExpanded?: (() => void) | undefined;
  readonly clusterMessages: readonly GroupMessage[];
  readonly allMessages: readonly GroupMessage[];
  readonly liveObserver?: GroupLiveObserver | undefined;
  readonly liveEntries?: readonly GroupLiveMemberEntry[] | undefined;
  readonly cwdOfThread?: ((threadId: string) => string | undefined) | undefined;
  readonly isRemoteRoom: boolean;
  readonly remoteFilePreview: boolean;
  readonly remoteProxySessionId: string | undefined;
  readonly canOpenFiles: boolean;
  readonly effectiveHideLocalFileActions: boolean;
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
  readonly onFocusMember?: ((memberId: string) => void) | undefined;
  readonly onJumpThread: (threadId: string) => void;
  readonly onOpenExternalLink: (href: string) => void;
  readonly onOpenFileLink: (
    path: string,
    options: {
      readonly line?: number | undefined;
      readonly external?: boolean | undefined;
      readonly threadId: string | undefined;
      readonly cwd: string | undefined;
    },
  ) => void;
  readonly onOpenContextMenu: (state: GroupLinkMenuState) => void;
  readonly t: TranslateNS<"codexhostGroups">;
}

export const GroupDelegationGroup = memo(function GroupDelegationGroup({
  room,
  anchorSeq,
  isTrailing = false,
  expanded: controlledExpanded,
  onToggleExpanded,
  clusterMessages,
  allMessages,
  liveObserver,
  liveEntries: fallbackLiveEntries,
  cwdOfThread,
  isRemoteRoom,
  remoteFilePreview,
  remoteProxySessionId,
  canOpenFiles,
  effectiveHideLocalFileActions,
  mdLabels,
  imageLabels,
  expandCodeLabel,
  collapseCodeLabel,
  onFocusMember,
  onJumpThread,
  onOpenExternalLink,
  onOpenFileLink,
  onOpenContextMenu,
  t,
}: GroupDelegationGroupProps): ReactNode {
  const [uncontrolledExpanded, setUncontrolledExpanded] = useState(false);
  const expanded = controlledExpanded ?? uncontrolledExpanded;
  const toggleExpanded = useCallback(() => {
    if (onToggleExpanded) onToggleExpanded();
    else setUncontrolledExpanded((prev) => !prev);
  }, [onToggleExpanded]);

  // Only subscribe to liveObserver when this cluster still has an unfinished dispatch,
  // keeping settled historical delegation bars completely free of live re-renders.
  const hasUnfinishedDispatch = useMemo(() => {
    const reportedIds = new Set<string>();
    for (const msg of allMessages) {
      if (msg.channel === "internal" && msg.kind === "report" && msg.dispatchId) {
        reportedIds.add(msg.dispatchId);
      }
    }
    return clusterMessages.some(
      (msg) =>
        msg.channel === "internal" &&
        msg.kind === "dispatch" &&
        (!msg.dispatchId || !reportedIds.has(msg.dispatchId)),
    );
  }, [allMessages, clusterMessages]);

  const subscribeLive = useCallback(
    (fn: () => void) =>
      hasUnfinishedDispatch && liveObserver ? liveObserver.subscribe(fn) : noopSubscribe(),
    [hasUnfinishedDispatch, liveObserver],
  );
  const getLiveSnapshot = useCallback(
    () =>
      hasUnfinishedDispatch && liveObserver ? liveObserver.getSnapshot() : getEmptyLiveSnapshot(),
    [hasUnfinishedDispatch, liveObserver],
  );
  const observedLive = useSyncExternalStore(subscribeLive, getLiveSnapshot, getLiveSnapshot);
  const liveEntries =
    hasUnfinishedDispatch && liveObserver !== undefined
      ? observedLive.roomId === room.roomId
        ? observedLive.entries
        : []
      : fallbackLiveEntries;

  const memberById = useMemo(
    () => new Map(room.members.map((member) => [member.memberId, member])),
    [room.members],
  );
  const leaderMember = room.leaderMemberId ? memberById.get(room.leaderMemberId) : undefined;
  const leadName = leaderMember?.displayName ?? t("workbench.delegationReportFallbackLead");

  const entries = useMemo<readonly DelegationTaskEntry[]>(() => {
    const dispatchById = new Map<string, GroupMessage>();
    const reportById = new Map<string, GroupMessage>();
    for (const msg of allMessages) {
      if (msg.channel !== "internal" || !msg.dispatchId) continue;
      if (msg.kind === "dispatch") dispatchById.set(msg.dispatchId, msg);
      else if (msg.kind === "report") reportById.set(msg.dispatchId, msg);
    }

    const liveByMemberId = new Map<string, GroupLiveMemberEntry>();
    const liveMemberIds = new Set<string>();
    for (const entry of liveEntries ?? []) {
      liveByMemberId.set(entry.member.memberId, entry);
      liveMemberIds.add(entry.member.memberId);
    }

    const liveAssignments = deriveLiveDelegationAssignments(room, allMessages, liveMemberIds);

    const clusterDispatchIds = new Set<string>();
    for (const msg of clusterMessages) {
      if (msg.channel === "internal" && msg.kind === "dispatch" && msg.dispatchId) {
        clusterDispatchIds.add(msg.dispatchId);
      }
    }

    const seenDispatchIds = new Set<string>();
    const out: DelegationTaskEntry[] = [];

    for (const msg of clusterMessages) {
      const dispatchId = msg.dispatchId;
      // When a dispatch and its later report are separated into distinct clusters by an
      // intervening public message, own the dispatchId strictly in the cluster that carries
      // the dispatch message (preserving report-only cards when the dispatch is not loaded).
      if (
        msg.kind === "report" &&
        dispatchId !== undefined &&
        dispatchById.has(dispatchId) &&
        !clusterDispatchIds.has(dispatchId)
      ) {
        continue;
      }
      if (dispatchId) {
        if (seenDispatchIds.has(dispatchId)) continue;
        seenDispatchIds.add(dispatchId);
      }
      const dispatchMsg =
        msg.kind === "dispatch" ? msg : dispatchId ? dispatchById.get(dispatchId) : undefined;
      const reportMsg =
        msg.kind === "report" ? msg : dispatchId ? reportById.get(dispatchId) : undefined;

      const targetMemberId =
        dispatchMsg?.targetMemberIds?.[0] ??
        dispatchMsg?.mentionedMemberIds[0] ??
        reportMsg?.senderMemberId;
      const targetMember = targetMemberId ? memberById.get(targetMemberId) : undefined;
      const targetName =
        targetMember?.displayName ??
        reportMsg?.senderName ??
        reportMsg?.senderHandle ??
        targetMemberId ??
        "Member";

      let status: DelegationItemStatus;
      if (reportMsg !== undefined) {
        status = "completed";
      } else {
        const live = targetMemberId ? liveByMemberId.get(targetMemberId) : undefined;
        const activeRunningId = targetMemberId
          ? liveAssignments.runningDispatchIdByMember.get(targetMemberId)
          : undefined;
        const queuedIds = targetMemberId
          ? liveAssignments.queuedDispatchIdsByMember.get(targetMemberId)
          : undefined;
        const isRunningDispatch =
          live !== undefined &&
          activeRunningId !== undefined &&
          dispatchId !== undefined &&
          activeRunningId === dispatchId;
        const isQueuedDispatch =
          live !== undefined && dispatchId !== undefined && queuedIds?.has(dispatchId) === true;
        if (isRunningDispatch && live.activity.phase === "needs-you") {
          status = "blocked";
        } else if (isRunningDispatch) {
          status = "running";
        } else if (isQueuedDispatch) {
          status = "queued";
        } else {
          status = "pending";
        }
      }

      out.push({
        key: dispatchId ?? msg.messageId,
        dispatchId,
        targetMember,
        targetMemberId,
        targetName,
        dispatchMsg,
        reportMsg,
        status,
        durationMs: reportMsg?.durationMs,
        freshContext: dispatchMsg?.freshContext === true,
      });
    }
    return out;
  }, [allMessages, clusterMessages, liveEntries, memberById, room]);

  const runningEntries = entries.filter((e) => e.status === "running");
  const queuedEntries = entries.filter((e) => e.status === "queued");
  const blockedEntries = entries.filter((e) => e.status === "blocked");
  const isActive = runningEntries.length > 0 || queuedEntries.length > 0;
  const hasBlocked = blockedEntries.length > 0;

  const uniqueNames = useMemo(() => {
    const seen = new Set<string>();
    const names: string[] = [];
    for (const entry of entries) {
      if (seen.has(entry.targetName)) continue;
      seen.add(entry.targetName);
      names.push(entry.targetName);
    }
    return names;
  }, [entries]);

  const rotatingPhrases = useMemo<readonly string[]>(() => {
    if (!isActive) return [];
    const list: string[] = [];
    if (runningEntries.length === 1) {
      const name = runningEntries[0]!.targetName;
      list.push(t("workbench.liveAssignedWorking", { name }));
      list.push(t("workbench.liveWaitingReport", { name, lead: leadName }));
    } else if (runningEntries.length > 1) {
      const names = runningEntries.map((e) => e.targetName).join("、");
      list.push(t("workbench.liveParallelWorking", { names }));
      list.push(t("workbench.liveWillReportToLead", { lead: leadName }));
    }
    if (queuedEntries.length > 0) {
      list.push(t("workbench.liveQueueActive", { count: String(queuedEntries.length) }));
    }
    return list;
  }, [isActive, leadName, queuedEntries.length, runningEntries, t]);

  const staticSummary = useMemo(() => {
    if (entries.length === 1) {
      return t("workbench.delegationSingle", { name: uniqueNames[0] ?? "Member" });
    }
    const previewNames =
      uniqueNames.length <= 2 ? uniqueNames.join("、") : `${uniqueNames.slice(0, 2).join("、")}…`;
    return t("workbench.delegationMulti", {
      names: previewNames,
      count: String(entries.length),
    });
  }, [entries.length, t, uniqueNames]);

  const totalDuration = useMemo(() => formatTotalDuration(entries), [entries]);

  if (entries.length === 0) return null;
  // While the trailing delegation batch has no completed reports yet and is actively shown
  // by GroupLiveStack's WorkbenchLiveTicker directly below, suppress the duplicate pending bar.
  const hasAnyCompleted = entries.some((entry) => entry.status === "completed");
  if (isTrailing && !hasAnyCompleted && isActive && !hasBlocked) {
    return null;
  }

  return (
    <div
      className={clsx(
        css.delegationGroup,
        isActive && css.delegationGroupActive,
        hasBlocked && css.delegationGroupBlocked,
      )}
      data-group-msg-seq={anchorSeq}
      data-workbench-delegation-group=""
      data-delegation-count={String(entries.length)}
    >
      <button
        type="button"
        className={css.delegationTrigger}
        aria-expanded={expanded}
        data-workbench-delegation-toggle=""
        onClick={toggleExpanded}
      >
        <span className={css.delegationIconWrap} aria-hidden="true">
          {hasBlocked ? (
            <span className={clsx(css.statusDot, css.statusNeedsYou)} />
          ) : isActive ? (
            <span className={clsx(css.statusDot, css.statusRunning)} />
          ) : (
            <DelegationBranchIcon />
          )}
        </span>
        <span className={css.delegationSummaryText}>
          {isActive && rotatingPhrases.length > 0 ? (
            <RotatingPhrase phrases={rotatingPhrases} />
          ) : (
            <span>{staticSummary}</span>
          )}
        </span>
        {totalDuration !== undefined && (
          <span className={css.delegationMetaPill}>{totalDuration}</span>
        )}
        {queuedEntries.length > 0 && (
          <span className={clsx(css.delegationMetaPill, css.delegationMetaQueued)}>
            {t("workbench.delegationStatusQueued")} {queuedEntries.length}
          </span>
        )}
        <ChevronIcon expanded={expanded} />
      </button>

      {expanded && (
        <div className={css.delegationBody} data-workbench-delegation-body="">
          {entries.map((entry) => {
            const accent = entry.targetMember ? resolveMemberAccent(entry.targetMember) : undefined;
            const threadId = entry.reportMsg?.senderThreadId ?? entry.targetMember?.threadId;
            const cwd = (threadId ? cwdOfThread?.(threadId) : undefined) ?? room.defaultCwd;
            const statusLabel =
              entry.status === "completed"
                ? t("workbench.delegationStatusDone")
                : entry.status === "running"
                  ? t("workbench.delegationStatusRunning")
                  : entry.status === "queued"
                    ? t("workbench.delegationStatusQueued")
                    : entry.status === "blocked"
                      ? t("workbench.delegationStatusBlocked")
                      : t("workbench.delegationStatusEnded");

            return (
              <div
                key={entry.key}
                className={css.delegationItem}
                style={
                  accent ? ({ ["--member-accent" as string]: accent } as CSSProperties) : undefined
                }
                data-workbench-delegation-item={entry.dispatchId ?? entry.key}
              >
                <div className={css.delegationItemHead}>
                  <div className={css.delegationItemIdentity}>
                    {entry.targetMember && <MemberAvatar member={entry.targetMember} size={18} />}
                    <span className={css.delegationItemName}>{entry.targetName}</span>
                    {entry.dispatchId && (
                      <span className={css.delegationIdBadge}>{entry.dispatchId}</span>
                    )}
                    <span
                      className={clsx(
                        css.delegationStatusPill,
                        entry.status === "running" && css.delegationStatusRunning,
                        entry.status === "queued" && css.delegationStatusQueued,
                        entry.status === "blocked" && css.delegationStatusBlocked,
                        entry.status === "completed" && css.delegationStatusDone,
                      )}
                    >
                      {statusLabel}
                      {entry.durationMs !== undefined
                        ? ` · ${formatWorkDuration(entry.durationMs)}`
                        : ""}
                    </span>
                    {entry.freshContext && (
                      <span className={css.freshContextBadge}>
                        {t("workbench.freshContextBadge")}
                      </span>
                    )}
                  </div>
                  {onFocusMember &&
                  entry.targetMember &&
                  entry.targetMember.status !== "removed" ? (
                    <button
                      type="button"
                      className={css.delegationJumpBtn}
                      data-workbench-enter-member-chat={entry.targetMember.memberId}
                      onClick={() => onFocusMember(entry.targetMember!.memberId)}
                    >
                      {t("workbench.enterMemberChat")} →
                    </button>
                  ) : (
                    threadId && (
                      <button
                        type="button"
                        className={css.delegationJumpBtn}
                        onClick={() => onJumpThread(threadId)}
                      >
                        {t("workbench.seatOpenThread")} ↗
                      </button>
                    )
                  )}
                </div>

                {entry.dispatchMsg && (
                  <div
                    className={css.delegationSection}
                    data-group-internal-msg-seq={entry.dispatchMsg.seq}
                  >
                    <span className={css.delegationSectionLabel}>
                      {t("workbench.delegationTaskLabel")}
                    </span>
                    <div className={css.delegationTaskText}>
                      {stripGroupMentionLinks(entry.dispatchMsg.content)}
                    </div>
                  </div>
                )}

                {entry.reportMsg ? (
                  <div className={css.delegationSection}>
                    <span className={css.delegationSectionLabel}>
                      {t("workbench.delegationReportLabel", { lead: leadName })}
                    </span>
                    <div
                      className={css.delegationReportBody}
                      data-group-internal-msg-seq={entry.reportMsg.seq}
                      data-selection-answer={groupAnswerKey(entry.reportMsg.seq)}
                      data-selection-from={entry.targetName}
                      data-selection-seq={String(entry.reportMsg.seq)}
                    >
                      <AgentMessageMarkdown
                        content={entry.reportMsg.content}
                        defaultCwd={room.defaultCwd}
                        isRemoteRoom={isRemoteRoom}
                        remoteFilePreview={remoteFilePreview}
                        remoteProxySessionId={remoteProxySessionId}
                        threadId={threadId}
                        cwd={cwd}
                        canOpenFiles={canOpenFiles}
                        hideLocalFileActions={effectiveHideLocalFileActions}
                        mdLabels={mdLabels}
                        imageLabels={imageLabels}
                        expandCodeLabel={expandCodeLabel}
                        collapseCodeLabel={collapseCodeLabel}
                        onOpenExternalLink={onOpenExternalLink}
                        onOpenFileLink={onOpenFileLink}
                        onOpenContextMenu={onOpenContextMenu}
                      />
                    </div>
                  </div>
                ) : (
                  <div className={css.delegationPendingNote}>
                    {entry.status === "running"
                      ? t("workbench.delegationWaitingReply")
                      : entry.status === "queued"
                        ? t("workbench.delegationQueuedHint")
                        : entry.status === "blocked"
                          ? t("workbench.delegationBlockedHint")
                          : t("workbench.delegationEndedNoReport")}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
});
