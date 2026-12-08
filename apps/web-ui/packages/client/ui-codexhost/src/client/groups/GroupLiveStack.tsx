/** Isolated live progress & streaming reply stack for active Group Chat members. */
import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type MutableRefObject,
  type ReactNode,
  type RefObject,
} from "react";
import clsx from "clsx";
import type { GroupMessage, GroupRoom } from "@codexhost/shared-contracts";
import type { TranslateNS } from "@deepseek-ai/dsh-client-ui-slots";
import {
  IconWarningOutlineRegular,
  type MarkdownLabels,
} from "@deepseek-ai/dsh-client-ui-primitives";
import { RoleHarnessIcon } from "../roles/RoleHarnessIcon.tsx";
import { computeWorkbenchLiveProjection } from "./delegation-state.ts";
import { MemberAvatar, resolveMemberAccent } from "./GroupAvatarStack.tsx";
import { RotatingPhrase } from "./GroupDelegationGroup.tsx";
import { AgentMessageMarkdown, type GroupLinkMenuState } from "./GroupMessageMarkdown.tsx";
import { formatLiveActivityPhrase, formatWorkDuration } from "./live-activity.ts";
import type {
  GroupLiveMemberEntry,
  GroupLiveObserver,
  GroupLiveSnapshot,
} from "./live-observer.ts";
import { filterGroupLiveEntries } from "./sender-filter.ts";
import css from "./GroupChatPage.module.css";

const EMPTY_LIVE_SNAPSHOT: GroupLiveSnapshot = { roomId: null, entries: [] };
const noopSubscribe = (): (() => void) => () => {};
const getEmptyLiveSnapshot = (): GroupLiveSnapshot => EMPTY_LIVE_SNAPSHOT;

export const LiveElapsed = memo(function LiveElapsed({
  startedAtMs,
  className,
}: {
  readonly startedAtMs: number;
  readonly className?: string | undefined;
}): ReactNode {
  const [nowMs, setNowMs] = useState(() => Date.now());
  useEffect(() => {
    setNowMs(Date.now());
    const timer = window.setInterval(() => {
      setNowMs(Date.now());
    }, 1_000);
    return () => window.clearInterval(timer);
  }, [startedAtMs]);
  return <span className={className}>{formatWorkDuration(Math.max(0, nowMs - startedAtMs))}</span>;
});

function StopSquareIcon({ size = 9 }: { readonly size?: number }): ReactNode {
  return (
    <svg width={size} height={size} viewBox="0 0 12 12" fill="none" aria-hidden="true">
      <rect x="2" y="2" width="8" height="8" rx="2" fill="currentColor" />
    </svg>
  );
}

export interface GroupLiveStackProps {
  readonly roomId: string;
  readonly room?: GroupRoom | undefined;
  readonly messages?: readonly GroupMessage[] | undefined;
  readonly focusedMemberId?: string | null | undefined;
  readonly collapseBackgroundWorkers?: boolean | undefined;
  readonly liveObserver?: GroupLiveObserver | undefined;
  readonly liveEntries?: readonly GroupLiveMemberEntry[] | undefined;
  readonly selectedSenderIds?: ReadonlySet<string> | undefined;
  readonly defaultCwd: string;
  readonly isRemoteRoom: boolean;
  readonly remoteFilePreview: boolean;
  readonly remoteProxySessionId: string | undefined;
  readonly canOpenFiles: boolean;
  readonly effectiveHideLocalFileActions: boolean;
  readonly harnessLabelOf: (harnessId: string) => string;
  readonly cwdOfThread?: ((threadId: string) => string | undefined) | undefined;
  readonly stoppingMemberIds?: ReadonlySet<string> | undefined;
  readonly onJumpThread: (threadId: string) => void;
  readonly onStopMember?: ((memberId: string, threadId: string) => void) | undefined;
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
  readonly scrollRef: RefObject<HTMLDivElement | null>;
  readonly stickToBottomRef: MutableRefObject<boolean>;
  readonly pendingLiveScrollRef?: MutableRefObject<boolean>;
  readonly onScrollToTail?: ((el: HTMLDivElement) => void) | undefined;
  readonly t: TranslateNS<"codexhostGroups">;
}

export const GroupLiveStack = memo(function GroupLiveStack({
  roomId,
  room,
  messages,
  focusedMemberId = null,
  collapseBackgroundWorkers = false,
  liveObserver,
  liveEntries: fallbackEntries,
  selectedSenderIds,
  defaultCwd,
  isRemoteRoom,
  remoteFilePreview,
  remoteProxySessionId,
  canOpenFiles,
  effectiveHideLocalFileActions,
  harnessLabelOf,
  cwdOfThread,
  stoppingMemberIds,
  onJumpThread,
  onStopMember,
  mdLabels,
  imageLabels,
  expandCodeLabel,
  collapseCodeLabel,
  onOpenExternalLink,
  onOpenFileLink,
  onOpenContextMenu,
  scrollRef,
  stickToBottomRef,
  pendingLiveScrollRef,
  onScrollToTail,
  t,
}: GroupLiveStackProps): ReactNode {
  const subscribe = useCallback(
    (fn: () => void) => (liveObserver ? liveObserver.subscribe(fn) : noopSubscribe()),
    [liveObserver],
  );
  const getSnapshot = useCallback(
    () => (liveObserver ? liveObserver.getSnapshot() : getEmptyLiveSnapshot()),
    [liveObserver],
  );
  const observedSnapshot = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  const rawLiveEntries =
    liveObserver !== undefined
      ? observedSnapshot.roomId === roomId
        ? observedSnapshot.entries
        : []
      : (fallbackEntries ?? []);
  const liveEntries = useMemo(() => {
    const senderFiltered =
      selectedSenderIds === undefined || selectedSenderIds.size === 0
        ? rawLiveEntries
        : filterGroupLiveEntries(rawLiveEntries, selectedSenderIds);
    return focusedMemberId != null
      ? senderFiltered.filter((entry) => entry.member.memberId === focusedMemberId)
      : senderFiltered;
  }, [focusedMemberId, rawLiveEntries, selectedSenderIds]);

  const liveStackRef = useRef<HTMLDivElement>(null);
  const [tickerExpanded, setTickerExpanded] = useState(false);

  const leaderMemberId = room?.leaderMemberId;
  const leaderMember = leaderMemberId
    ? room?.members.find((m) => m.memberId === leaderMemberId)
    : undefined;
  const leadName = leaderMember?.displayName ?? t("workbench.delegationReportFallbackLead");

  const {
    backgroundWorkerEntries,
    foregroundEntries,
    hiddenLeadWaitingEntry,
    queuedTasks,
    recentlyReportedNames,
    showWorkbenchTicker,
  } = useMemo(
    () => computeWorkbenchLiveProjection(room, messages, liveEntries, collapseBackgroundWorkers),
    [collapseBackgroundWorkers, liveEntries, messages, room],
  );

  const tickerPhrases = useMemo<readonly string[]>(() => {
    if (!showWorkbenchTicker) return [];
    const phrases: string[] = [];
    if (backgroundWorkerEntries.length === 1) {
      const worker = backgroundWorkerEntries[0]!;
      const name = worker.member.displayName;
      phrases.push(t("workbench.liveAssignedWorking", { name }));
      const rawPhrase = formatLiveActivityPhrase(worker.activity, t);
      if (rawPhrase) {
        phrases.push(t("workbench.liveMemberActivity", { name, phrase: rawPhrase }));
      }
      phrases.push(t("workbench.liveWaitingReport", { name, lead: leadName }));
    } else if (backgroundWorkerEntries.length > 1) {
      const names = backgroundWorkerEntries.map((e) => e.member.displayName).join("、");
      phrases.push(t("workbench.liveParallelWorking", { names }));
      phrases.push(t("workbench.liveWillReportToLead", { lead: leadName }));
    } else if (hiddenLeadWaitingEntry !== undefined && recentlyReportedNames.length > 0) {
      phrases.push(
        t("workbench.liveLeadSynthesizing", {
          names: recentlyReportedNames.join("、"),
          lead: leadName,
        }),
      );
      const leadPhrase = formatLiveActivityPhrase(hiddenLeadWaitingEntry.activity, t);
      if (leadPhrase) {
        phrases.push(t("workbench.liveMemberActivity", { name: leadName, phrase: leadPhrase }));
      }
    }
    if (queuedTasks.length > 0) {
      phrases.push(
        t("workbench.liveQueueActive", {
          count: String(queuedTasks.length),
        }),
      );
    }
    return phrases;
  }, [
    backgroundWorkerEntries,
    hiddenLeadWaitingEntry,
    leadName,
    queuedTasks.length,
    recentlyReportedNames,
    showWorkbenchTicker,
    t,
  ]);

  const tickerStartedAtMs = useMemo(() => {
    let earliest = Number.POSITIVE_INFINITY;
    for (const entry of backgroundWorkerEntries) {
      if (entry.activity.startedAtMs < earliest) earliest = entry.activity.startedAtMs;
    }
    if (hiddenLeadWaitingEntry && hiddenLeadWaitingEntry.activity.startedAtMs < earliest) {
      earliest = hiddenLeadWaitingEntry.activity.startedAtMs;
    }
    return Number.isFinite(earliest) ? earliest : Date.now();
  }, [backgroundWorkerEntries, hiddenLeadWaitingEntry]);

  const hasLiveEntries = liveEntries.length > 0 || showWorkbenchTicker;

  const liveTailSignature = liveEntries
    .map(
      (entry) =>
        `${entry.member.memberId}:${entry.activity.phase}:${entry.inGracePeriod ? "1" : "0"}:${String(entry.activity.streamingText?.length ?? 0)}`,
    )
    .join("|");

  // Follow live progress rows and streaming text only while the reader is already at the tail.
  // On initial mount, a child layout effect can run before the ancestor scroll container ref
  // attaches; flag `pendingLiveScrollRef` so GroupTimeline completes the scroll in the same layout pass.
  useLayoutEffect(() => {
    if (liveEntries.length === 0 || !stickToBottomRef.current) return;
    const el = scrollRef.current;
    if (!el) {
      if (pendingLiveScrollRef !== undefined) pendingLiveScrollRef.current = true;
      return;
    }
    if (pendingLiveScrollRef !== undefined) pendingLiveScrollRef.current = false;
    if (onScrollToTail) {
      onScrollToTail(el);
    } else {
      el.scrollTop = el.scrollHeight;
    }
  }, [
    liveEntries.length,
    liveTailSignature,
    onScrollToTail,
    scrollRef,
    stickToBottomRef,
    pendingLiveScrollRef,
  ]);

  // Keep tail-following readers pinned when settled live content grows asynchronously
  // (e.g. Mermaid SVG rendering or workspace images loading during grace).
  useEffect(() => {
    if (!hasLiveEntries || typeof ResizeObserver === "undefined") return;
    const node = liveStackRef.current;
    if (!node) return;
    const observer = new ResizeObserver(() => {
      if (!stickToBottomRef.current) return;
      const el = scrollRef.current;
      if (!el) return;
      if (el.scrollHeight - el.scrollTop - el.clientHeight > 1) {
        if (onScrollToTail) {
          onScrollToTail(el);
        } else {
          el.scrollTop = el.scrollHeight;
        }
      }
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, [hasLiveEntries, onScrollToTail, scrollRef, stickToBottomRef]);

  if (!hasLiveEntries) return null;

  return (
    <div ref={liveStackRef} className={css.liveStack} data-group-live-stack="">
      {showWorkbenchTicker && (
        <div className={css.workbenchLiveTicker} role="status" data-workbench-live-ticker="">
          <div className={css.workbenchLiveTickerHead}>
            <button
              type="button"
              className={css.workbenchLiveTickerBtn}
              aria-expanded={tickerExpanded}
              onClick={() => setTickerExpanded((prev) => !prev)}
            >
              <span className={clsx(css.statusDot, css.statusRunning)} aria-hidden="true" />
              <RotatingPhrase phrases={tickerPhrases} className={css.workbenchLiveTickerPhrase} />
              <span className={css.liveSep} aria-hidden="true">
                ·
              </span>
              <LiveElapsed startedAtMs={tickerStartedAtMs} className={css.liveElapsed} />
              {queuedTasks.length > 0 && (
                <span className={clsx(css.delegationMetaPill, css.delegationMetaQueued)}>
                  {t("workbench.delegationStatusQueued")} {queuedTasks.length}
                </span>
              )}
              <span className={css.workbenchLiveTickerToggle}>
                {t("workbench.liveDetailsToggle")}
              </span>
            </button>
          </div>
          {tickerExpanded && (
            <div className={css.workbenchLiveTickerBody}>
              {backgroundWorkerEntries.map(({ member, activity, inGracePeriod }) => {
                const phrase = formatLiveActivityPhrase(activity, t);
                const isStopping = stoppingMemberIds?.has(member.memberId) === true;
                return (
                  <div key={member.memberId} className={css.workbenchLiveWorkerRow}>
                    <div className={css.workbenchLiveWorkerInfo}>
                      <MemberAvatar member={member} size={18} />
                      <span className={css.workbenchLiveWorkerName}>{member.displayName}</span>
                      <span className={clsx(css.delegationStatusPill, css.delegationStatusRunning)}>
                        {t("workbench.delegationStatusRunning")}
                      </span>
                      <span className={css.workbenchLiveWorkerPhrase} title={phrase}>
                        {phrase}
                      </span>
                    </div>
                    <div className={css.liveActions}>
                      {!inGracePeriod && onStopMember !== undefined && (
                        <button
                          type="button"
                          className={css.liveStopBtn}
                          disabled={isStopping}
                          onClick={() => onStopMember(member.memberId, member.threadId)}
                        >
                          <StopSquareIcon size={9} />
                          <span>{isStopping ? t("live.stopping") : t("live.stop")}</span>
                        </button>
                      )}
                      <button
                        type="button"
                        className={css.liveJumpBtn}
                        onClick={() => onJumpThread(member.threadId)}
                      >
                        {t("live.view")}
                      </button>
                    </div>
                  </div>
                );
              })}
              {queuedTasks.map((queued) => (
                <div key={queued.dispatchId} className={css.workbenchLiveWorkerRow}>
                  <div className={css.workbenchLiveWorkerInfo}>
                    {queued.member && <MemberAvatar member={queued.member} size={18} />}
                    <span className={css.workbenchLiveWorkerName}>{queued.name}</span>
                    <span className={css.delegationIdBadge}>{queued.dispatchId}</span>
                    <span className={clsx(css.delegationStatusPill, css.delegationStatusQueued)}>
                      {t("workbench.delegationStatusQueued")}
                    </span>
                    {queued.taskSummary && (
                      <span className={css.workbenchLiveWorkerPhrase} title={queued.taskSummary}>
                        {queued.taskSummary}
                      </span>
                    )}
                  </div>
                </div>
              ))}
              {hiddenLeadWaitingEntry !== undefined && (
                <div className={css.workbenchLiveWorkerRow}>
                  <div className={css.workbenchLiveWorkerInfo}>
                    <MemberAvatar member={hiddenLeadWaitingEntry.member} size={18} />
                    <span className={css.workbenchLiveWorkerName}>
                      {hiddenLeadWaitingEntry.member.displayName}
                    </span>
                    <span className={css.leaderBadge}>{t("member.leaderBadge")}</span>
                    <span className={css.workbenchLiveWorkerPhrase}>
                      {formatLiveActivityPhrase(hiddenLeadWaitingEntry.activity, t)}
                    </span>
                  </div>
                  <div className={css.liveActions}>
                    <button
                      type="button"
                      className={css.liveJumpBtn}
                      onClick={() => onJumpThread(hiddenLeadWaitingEntry.member.threadId)}
                    >
                      {t("live.view")}
                    </button>
                  </div>
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {foregroundEntries.map(({ member, activity, inGracePeriod }) => {
        const accent = resolveMemberAccent(member);
        const canStop = !inGracePeriod && onStopMember !== undefined;
        const isStopping = stoppingMemberIds?.has(member.memberId) === true;
        const renderStopButton = (): ReactNode =>
          canStop ? (
            <button
              type="button"
              className={css.liveStopBtn}
              disabled={isStopping}
              aria-label={t("live.stopMember", { name: member.displayName })}
              data-group-live-stop={member.memberId}
              onClick={() => onStopMember(member.memberId, member.threadId)}
            >
              <StopSquareIcon size={9} />
              <span>{isStopping ? t("live.stopping") : t("live.stop")}</span>
            </button>
          ) : null;

        if (activity.phase === "streaming" && activity.streamingText) {
          return (
            <article
              key={member.memberId}
              className={clsx(css.agentRow, css.streamingRow)}
              style={{ ["--member-accent" as string]: accent } as CSSProperties}
              data-group-live-member={member.memberId}
              data-group-live-phase="streaming"
            >
              <div className={css.agentAvatarCol}>
                <MemberAvatar member={member} size={28} />
              </div>
              <div className={css.agentCard}>
                <div className={css.streamingHeader}>
                  <div className={css.streamingHeaderLeft}>
                    <span className={css.agentName}>{member.displayName}</span>
                    <span className={css.agentHarnessBadge}>
                      <RoleHarnessIcon harnessId={member.harnessId} size={11} />
                      <span>{harnessLabelOf(member.harnessId)}</span>
                    </span>
                    <span className={css.streamingStatus}>
                      <span className={clsx(css.statusDot, css.statusRunning)} aria-hidden="true" />
                      <span>{t("live.replying")}</span>
                      <span aria-hidden="true">·</span>
                      <LiveElapsed startedAtMs={activity.startedAtMs} className={css.liveElapsed} />
                    </span>
                  </div>
                  <div className={css.liveActions}>
                    {renderStopButton()}
                    <button
                      type="button"
                      className={css.liveJumpBtn}
                      onClick={() => onJumpThread(member.threadId)}
                    >
                      {t("live.view")}
                    </button>
                  </div>
                </div>
                <div className={clsx(css.agentBody, css.streamingBody)}>
                  <AgentMessageMarkdown
                    content={activity.streamingText}
                    streaming={!inGracePeriod}
                    defaultCwd={defaultCwd}
                    isRemoteRoom={isRemoteRoom}
                    remoteFilePreview={remoteFilePreview}
                    remoteProxySessionId={remoteProxySessionId}
                    threadId={member.threadId}
                    cwd={cwdOfThread?.(member.threadId) ?? defaultCwd}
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
                  <span className={css.streamingCursor} aria-hidden="true" />
                </div>
              </div>
            </article>
          );
        }

        const phrase = formatLiveActivityPhrase(activity, t);
        if (activity.phase === "needs-you") {
          return (
            <div
              key={member.memberId}
              className={clsx(css.liveRow, css.liveRowNeedsYou)}
              role="status"
              data-group-live-member={member.memberId}
              data-group-live-phase="needs-you"
            >
              <div className={css.liveRowMain}>
                <IconWarningOutlineRegular size={14} className={css.liveNeedsYouIcon} />
                <MemberAvatar member={member} size={20} />
                <span className={css.liveMemberName}>{member.displayName}</span>
                <span className={css.liveSep} aria-hidden="true">
                  ·
                </span>
                <span className={clsx(css.livePhrase, css.livePhraseNeedsYou)} title={phrase}>
                  {phrase}
                </span>
              </div>
              <div className={css.liveActions}>
                {renderStopButton()}
                <button
                  type="button"
                  className={clsx(css.liveJumpBtn, css.liveJumpBtnNeedsYou)}
                  onClick={() => onJumpThread(member.threadId)}
                >
                  {t("live.handle")}
                </button>
              </div>
            </div>
          );
        }

        return (
          <div
            key={member.memberId}
            className={css.liveRow}
            role="status"
            style={{ ["--member-accent" as string]: accent } as CSSProperties}
            data-group-live-member={member.memberId}
            data-group-live-phase={activity.phase}
          >
            <div className={css.liveRowMain}>
              <MemberAvatar member={member} size={20} />
              <span className={css.liveMemberName}>{member.displayName}</span>
              <span className={css.liveSep} aria-hidden="true">
                ·
              </span>
              <span className={clsx(css.statusDot, css.statusRunning)} aria-hidden="true" />
              <span className={css.livePhrase} title={phrase}>
                {phrase}
              </span>
              <span className={css.liveSep} aria-hidden="true">
                ·
              </span>
              <LiveElapsed startedAtMs={activity.startedAtMs} className={css.liveElapsed} />
            </div>
            <div className={css.liveActions}>
              {renderStopButton()}
              <button
                type="button"
                className={css.liveJumpBtn}
                onClick={() => onJumpThread(member.threadId)}
              >
                {t("live.view")}
              </button>
            </div>
          </div>
        );
      })}
    </div>
  );
});
