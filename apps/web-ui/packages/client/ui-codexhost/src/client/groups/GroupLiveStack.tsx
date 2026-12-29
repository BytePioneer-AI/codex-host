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
  type ReactNode,
} from "react";
import clsx from "clsx";
import { PanelBottomCloseIcon, PanelBottomOpenIcon } from "@hugeicons/core-free-icons";
import { resolveRemotePeerColor } from "@codexhost/shared-contracts/remote-peers";
import type { GroupRoom } from "@codexhost/shared-contracts";
import type { WorkspaceSnapshot } from "@deepseek-ai/dsh-api-workspace-controller/client";
import type { TranslateNS } from "@deepseek-ai/dsh-client-ui-slots";
import {
  IconChevronDownOutlineRegular,
  IconChevronUpOutlineRegular,
  IconWarningOutlineRegular,
  Tooltip,
  UiIcon,
  type MarkdownLabels,
} from "@deepseek-ai/dsh-client-ui-primitives";
import { RoleHarnessIcon } from "../roles/RoleHarnessIcon.tsx";
import { resolveMemberHost, type RemotePeerSummaryLike } from "./derive.ts";
import { MemberAvatar, resolveMemberAccent } from "./GroupAvatarStack.tsx";
import {
  AgentMessageMarkdown,
  type GroupLinkMenuState,
  type GroupMarkdownImageLabels,
} from "./GroupMessageMarkdown.tsx";
import type { SessionCatalogLookup } from "../chat-links.ts";
import {
  formatLiveActivityPhrase,
  formatLiveProgressOffset,
  formatLiveProgressPreview,
  formatWorkDuration,
  isNoReplyMarker,
  shouldPromoteStreamingReply,
} from "./live-activity.ts";
import type {
  GroupLiveMemberEntry,
  GroupLiveObserver,
  GroupLiveSnapshot,
} from "./live-observer.ts";
import { filterGroupLiveEntries } from "./sender-filter.ts";
import type { MemberPreviewControl } from "./GroupMemberPreview.tsx";
import css from "./GroupChatPage.module.css";

const EMPTY_LIVE_SNAPSHOT: GroupLiveSnapshot = { roomId: null, entries: [] };
const noopSubscribe = (): (() => void) => () => {};
const getEmptyLiveSnapshot = (): GroupLiveSnapshot => EMPTY_LIVE_SNAPSHOT;

function StopSquareIcon({ size = 9 }: { readonly size?: number }): ReactNode {
  return (
    <svg width={size} height={size} viewBox="0 0 12 12" fill="none" aria-hidden="true">
      <rect x="2" y="2" width="8" height="8" rx="2" fill="currentColor" />
    </svg>
  );
}

export interface GroupLiveStackProps {
  readonly preview?: MemberPreviewControl | undefined;
  readonly roomId: string;
  readonly roomRemote?: GroupRoom["remote"] | undefined;
  readonly workspacesSnapshot?: Pick<WorkspaceSnapshot, "items"> | undefined;
  readonly peersByHostId?: ReadonlyMap<string, RemotePeerSummaryLike> | undefined;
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
  readonly onJumpThread: (threadId: string, fallbackThreadId?: string) => void;
  readonly sessionCatalog?: SessionCatalogLookup | undefined;
  readonly onStopMember?: ((memberId: string, threadId: string) => void) | undefined;
  readonly mdLabels: MarkdownLabels;
  readonly imageLabels: GroupMarkdownImageLabels;
  readonly onInsertAnnotatedImage?: ((file: File) => boolean | void) | undefined;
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
  readonly onTailGrowth: () => void;
  readonly t: TranslateNS<"codexhostGroups">;
}

export const GroupLiveStack = memo(function GroupLiveStack({
  preview,
  roomId,
  roomRemote,
  workspacesSnapshot,
  peersByHostId,
  liveObserver,
  liveEntries: fallbackEntries,
  selectedSenderIds,
  defaultCwd,
  isRemoteRoom,
  remoteFilePreview,
  remoteProxySessionId,
  effectiveHideLocalFileActions,
  harnessLabelOf,
  cwdOfThread,
  stoppingMemberIds,
  onJumpThread,
  sessionCatalog,
  onStopMember,
  mdLabels,
  imageLabels,
  onInsertAnnotatedImage,
  expandCodeLabel,
  collapseCodeLabel,
  onOpenExternalLink,
  onOpenFileLink,
  onOpenContextMenu,
  onTailGrowth,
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
  const liveEntries = useMemo(
    () =>
      selectedSenderIds === undefined || selectedSenderIds.size === 0
        ? rawLiveEntries
        : filterGroupLiveEntries(rawLiveEntries, selectedSenderIds),
    [rawLiveEntries, selectedSenderIds],
  );

  const [nowMs, setNowMs] = useState(() => Date.now());
  const [expandedByMemberId, setExpandedByMemberId] = useState<ReadonlyMap<string, number>>(
    () => new Map(),
  );
  const liveStackRef = useRef<HTMLDivElement>(null);
  const hasLiveEntries = liveEntries.length > 0;

  useEffect(() => {
    setExpandedByMemberId((prev) => (prev.size === 0 ? prev : new Map()));
  }, [roomId]);

  useEffect(() => {
    setExpandedByMemberId((prev) => {
      if (prev.size === 0) return prev;
      let changed = false;
      const next = new Map<string, number>();
      for (const entry of liveEntries) {
        const storedStartedAt = prev.get(entry.member.memberId);
        if (storedStartedAt === undefined) continue;
        const hasArchived = (entry.activity.progressUpdates?.length ?? 0) > 0;
        const streamingText =
          entry.activity.phase === "streaming" &&
          entry.activity.streamingText &&
          !isNoReplyMarker(entry.activity.streamingText)
            ? entry.activity.streamingText
            : undefined;
        const hasLiveText =
          streamingText !== undefined && formatLiveProgressPreview(streamingText).length > 0;
        const isPromotedStreaming =
          streamingText !== undefined && shouldPromoteStreamingReply(streamingText);
        const hasToggleableProgress = isPromotedStreaming
          ? hasArchived
          : hasArchived || hasLiveText;
        if (
          !entry.inGracePeriod &&
          entry.activity.phase !== "needs-you" &&
          storedStartedAt === entry.activity.startedAtMs &&
          hasToggleableProgress
        ) {
          next.set(entry.member.memberId, storedStartedAt);
        } else {
          changed = true;
        }
      }
      if (!changed && next.size === prev.size) return prev;
      return next;
    });
  }, [liveEntries]);

  const toggleMemberProgress = useCallback((memberId: string, startedAtMs: number) => {
    setExpandedByMemberId((prev) => {
      const next = new Map(prev);
      if (next.get(memberId) === startedAtMs) {
        next.delete(memberId);
      } else {
        next.set(memberId, startedAtMs);
      }
      return next;
    });
  }, []);

  useEffect(() => {
    if (!hasLiveEntries) return;
    setNowMs(Date.now());
    const timer = window.setInterval(() => {
      setNowMs(Date.now());
    }, 1_000);
    return () => window.clearInterval(timer);
  }, [hasLiveEntries]);

  const liveTailSignature = liveEntries
    .map((entry) => {
      const updates = entry.activity.progressUpdates;
      const lastUpdateLen =
        updates && updates.length > 0 ? updates[updates.length - 1]!.text.length : 0;
      const expanded =
        expandedByMemberId.get(entry.member.memberId) === entry.activity.startedAtMs ? "1" : "0";
      const promoted =
        !entry.inGracePeriod &&
        entry.activity.phase === "streaming" &&
        Boolean(entry.activity.streamingText) &&
        shouldPromoteStreamingReply(entry.activity.streamingText ?? "")
          ? "1"
          : "0";
      return `${entry.member.memberId}:${entry.activity.phase}:${entry.inGracePeriod ? "1" : "0"}:${promoted}:${String(entry.activity.streamingText?.length ?? 0)}:${String(updates?.length ?? 0)}:${String(lastUpdateLen)}:${expanded}`;
    })
    .join("|");

  // Delegate live tail-follow reconciliation to the timeline's single scroll owner.
  useLayoutEffect(() => {
    if (liveEntries.length === 0) return;
    onTailGrowth();
  }, [liveEntries.length, liveTailSignature, onTailGrowth]);

  // Keep tail-following readers pinned when settled live content grows asynchronously
  // (e.g. Mermaid SVG rendering or workspace images loading during grace).
  useEffect(() => {
    if (!hasLiveEntries || typeof ResizeObserver === "undefined") return;
    const node = liveStackRef.current;
    if (!node) return;
    const observer = new ResizeObserver(() => {
      onTailGrowth();
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, [hasLiveEntries, onTailGrowth]);

  if (liveEntries.length === 0) return null;

  return (
    <div ref={liveStackRef} className={css.liveStack} data-group-live-stack="">
      {liveEntries.map(({ member, activity, inGracePeriod }) => {
        const accent = resolveMemberAccent(member);
        const memberHost = resolveMemberHost(
          member,
          roomRemote !== undefined ? { remote: roomRemote } : undefined,
          workspacesSnapshot,
          peersByHostId,
        );
        const showMemberHostPill =
          !isRemoteRoom && memberHost.isRemote && memberHost.hostId !== undefined;
        const memberIsRemote = isRemoteRoom || memberHost.isRemote;
        const memberFilePreview = isRemoteRoom
          ? remoteFilePreview
          : memberHost.filePreview === true;
        const memberCanOpenFiles = !memberIsRemote || memberFilePreview;
        const memberHideLocalActions = effectiveHideLocalFileActions || memberIsRemote;
        const elapsed = formatWorkDuration(Math.max(0, nowMs - activity.startedAtMs));
        const canStop = !inGracePeriod && onStopMember !== undefined;
        const isStopping = stoppingMemberIds?.has(member.memberId) === true;
        const expanded = preview?.memberId === member.memberId;
        const previewLabel = expanded
          ? t("member.previewCollapse")
          : t("member.previewTitle", { name: member.displayName });
        const previewIcon = expanded ? PanelBottomCloseIcon : PanelBottomOpenIcon;
        const previewButton =
          preview && (expanded || !memberIsRemote || memberHost.online) ? (
            <Tooltip portal label={previewLabel}>
              <button
                type="button"
                className={css.livePreviewBtn}
                aria-expanded={expanded}
                aria-controls={expanded ? preview.panelId : undefined}
                aria-label={previewLabel}
                onClick={() => preview.toggle(member)}
              >
                <UiIcon icon={previewIcon} size={15} />
              </button>
            </Tooltip>
          ) : null;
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

        const rawStreamingText =
          activity.phase === "streaming" &&
          activity.streamingText &&
          !isNoReplyMarker(activity.streamingText)
            ? activity.streamingText
            : undefined;
        const archivedUpdates = activity.progressUpdates ?? [];
        const progressPanelId = `group-live-progress-${member.memberId}`;
        const memberCwd = cwdOfThread?.(member.threadId) ?? member.cwd ?? defaultCwd;
        const memberProxySessionId = memberIsRemote ? member.threadId : remoteProxySessionId;

        const renderProgressToggle = (count: number, expanded: boolean): ReactNode => (
          <button
            type="button"
            className={clsx(css.liveProgressToggleBtn, expanded && css.liveProgressToggleBtnActive)}
            aria-expanded={expanded}
            aria-controls={progressPanelId}
            aria-label={
              expanded
                ? t("live.progressCollapseAria", { name: member.displayName })
                : t("live.progressExpandAria", {
                    name: member.displayName,
                    count: String(count),
                  })
            }
            data-group-live-progress-toggle={member.memberId}
            onClick={() => toggleMemberProgress(member.memberId, activity.startedAtMs)}
          >
            <span className={css.liveProgressToggleText}>
              {expanded
                ? t("live.progressCollapse")
                : count === 1
                  ? t("live.progressCountOne")
                  : t("live.progressCount", { count: String(count) })}
            </span>
            {expanded ? (
              <IconChevronUpOutlineRegular size={11} className={css.liveProgressChevron} />
            ) : (
              <IconChevronDownOutlineRegular size={11} className={css.liveProgressChevron} />
            )}
          </button>
        );

        const renderArchivedProgressItems = (): ReactNode =>
          archivedUpdates.map((update, idx) => {
            const offsetLabel =
              formatLiveProgressOffset(update.timestampMs, activity.startedAtMs) ??
              `#${String(idx + 1)}`;
            return (
              <div key={update.id} className={css.liveProgressItem}>
                <span className={css.liveProgressTime}>{offsetLabel}</span>
                <div className={css.liveProgressBody}>
                  <AgentMessageMarkdown
                    content={update.text}
                    streaming={false}
                    roomId={roomId}
                    defaultCwd={defaultCwd}
                    isRemoteRoom={memberIsRemote}
                    remoteFilePreview={memberFilePreview}
                    remoteProxySessionId={memberProxySessionId}
                    threadId={member.threadId}
                    cwd={memberCwd}
                    canOpenFiles={memberCanOpenFiles}
                    hideLocalFileActions={memberHideLocalActions}
                    mdLabels={mdLabels}
                    imageLabels={imageLabels}
                    onInsertAnnotatedImage={onInsertAnnotatedImage}
                    expandCodeLabel={expandCodeLabel}
                    collapseCodeLabel={collapseCodeLabel}
                    onOpenExternalLink={onOpenExternalLink}
                    onOpenFileLink={onOpenFileLink}
                    onOpenContextMenu={onOpenContextMenu}
                    onJumpThread={onJumpThread}
                    sessionCatalog={sessionCatalog}
                  />
                </div>
              </div>
            );
          });

        if (
          rawStreamingText !== undefined &&
          (inGracePeriod || shouldPromoteStreamingReply(rawStreamingText))
        ) {
          const hasArchivedInStreaming = !inGracePeriod && archivedUpdates.length > 0;
          const isStreamingProgressExpanded =
            hasArchivedInStreaming &&
            expandedByMemberId.get(member.memberId) === activity.startedAtMs;

          return (
            <article
              key={member.memberId}
              className={clsx(css.agentRow, css.streamingRow)}
              style={{ ["--member-accent" as string]: accent } as CSSProperties}
              data-group-live-member={member.memberId}
              data-group-live-phase="streaming"
              data-group-live-expanded={isStreamingProgressExpanded ? "true" : undefined}
            >
              <div className={css.agentAvatarCol}>
                <MemberAvatar member={member} size={28} />
              </div>
              <div className={css.agentCard}>
                <div className={css.streamingHeader}>
                  <div className={css.streamingHeaderLeft}>
                    <span className={css.agentName}>{member.displayName}</span>
                    <span className={css.agentHarnessBadge}>
                      <RoleHarnessIcon
                        harnessId={member.harnessId}
                        hostId={memberHost.hostId}
                        size={11}
                      />
                      <span>{harnessLabelOf(member.harnessId)}</span>
                    </span>
                    {showMemberHostPill && memberHost.hostId !== undefined && (
                      <span
                        className={clsx(
                          css.remoteHostPill,
                          css.memberHostTag,
                          !memberHost.online && css.remoteHostPillOffline,
                        )}
                        data-color={resolveRemotePeerColor(memberHost.hostId, memberHost.color)}
                        title={memberHost.displayName}
                      >
                        <span className={css.remoteHostPillDot} aria-hidden="true" />
                        <span className={css.remoteHostPillName}>{memberHost.displayName}</span>
                      </span>
                    )}
                    <span className={css.streamingStatus}>
                      <span className={clsx(css.statusDot, css.statusRunning)} aria-hidden="true" />
                      <span>{t("live.replying")}</span>
                      <span aria-hidden="true">·</span>
                      <span className={css.liveElapsed}>{elapsed}</span>
                    </span>
                  </div>
                  <div className={css.liveActions}>
                    {hasArchivedInStreaming &&
                      renderProgressToggle(archivedUpdates.length, isStreamingProgressExpanded)}
                    {previewButton}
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
                {hasArchivedInStreaming && isStreamingProgressExpanded && (
                  <div
                    id={progressPanelId}
                    className={clsx(css.liveProgressTimeline, css.streamingProgressTimeline)}
                    data-group-live-progress-list={member.memberId}
                  >
                    {renderArchivedProgressItems()}
                  </div>
                )}
                <div className={clsx(css.agentBody, css.streamingBody)}>
                  <AgentMessageMarkdown
                    content={rawStreamingText}
                    streaming={!inGracePeriod}
                    roomId={roomId}
                    defaultCwd={defaultCwd}
                    isRemoteRoom={memberIsRemote}
                    remoteFilePreview={memberFilePreview}
                    remoteProxySessionId={memberProxySessionId}
                    threadId={member.threadId}
                    cwd={memberCwd}
                    canOpenFiles={memberCanOpenFiles}
                    hideLocalFileActions={memberHideLocalActions}
                    mdLabels={mdLabels}
                    imageLabels={imageLabels}
                    onInsertAnnotatedImage={onInsertAnnotatedImage}
                    expandCodeLabel={expandCodeLabel}
                    collapseCodeLabel={collapseCodeLabel}
                    onOpenExternalLink={onOpenExternalLink}
                    onOpenFileLink={onOpenFileLink}
                    onOpenContextMenu={onOpenContextMenu}
                    onJumpThread={onJumpThread}
                    sessionCatalog={sessionCatalog}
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
                {showMemberHostPill && memberHost.hostId !== undefined && (
                  <span
                    className={clsx(
                      css.remoteHostPill,
                      css.memberHostTag,
                      !memberHost.online && css.remoteHostPillOffline,
                    )}
                    data-color={resolveRemotePeerColor(memberHost.hostId, memberHost.color)}
                    title={memberHost.displayName}
                  >
                    <span className={css.remoteHostPillDot} aria-hidden="true" />
                    <span className={css.remoteHostPillName}>{memberHost.displayName}</span>
                  </span>
                )}
                <span className={css.liveSep} aria-hidden="true">
                  ·
                </span>
                <span className={clsx(css.livePhrase, css.livePhraseNeedsYou)} title={phrase}>
                  {phrase}
                </span>
              </div>
              <div className={css.liveActions}>
                {previewButton}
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

        const liveStreamingPreview =
          rawStreamingText !== undefined ? formatLiveProgressPreview(rawStreamingText) : "";
        const hasLiveStreamingUpdate =
          rawStreamingText !== undefined && liveStreamingPreview.length > 0;
        const totalProgressCount = archivedUpdates.length + (hasLiveStreamingUpdate ? 1 : 0);
        const lastArchivedUpdate =
          archivedUpdates.length > 0 ? archivedUpdates[archivedUpdates.length - 1] : undefined;
        const previewText = hasLiveStreamingUpdate
          ? liveStreamingPreview
          : lastArchivedUpdate !== undefined
            ? formatLiveProgressPreview(lastArchivedUpdate.text)
            : "";
        const hasProgress = totalProgressCount > 0 && previewText.length > 0;
        const isExpanded =
          hasProgress && expandedByMemberId.get(member.memberId) === activity.startedAtMs;

        return (
          <div
            key={member.memberId}
            className={clsx(css.liveRow, css.liveProgressCard)}
            role="status"
            style={{ ["--member-accent" as string]: accent } as CSSProperties}
            data-group-live-member={member.memberId}
            data-group-live-phase={activity.phase}
            data-group-live-expanded={isExpanded ? "true" : undefined}
          >
            <div className={css.liveCardHeader}>
              <div className={css.liveRowMain}>
                <MemberAvatar member={member} size={20} />
                <span className={css.liveMemberName}>{member.displayName}</span>
                {showMemberHostPill && memberHost.hostId !== undefined && (
                  <span
                    className={clsx(
                      css.remoteHostPill,
                      css.memberHostTag,
                      !memberHost.online && css.remoteHostPillOffline,
                    )}
                    data-color={resolveRemotePeerColor(memberHost.hostId, memberHost.color)}
                    title={memberHost.displayName}
                  >
                    <span className={css.remoteHostPillDot} aria-hidden="true" />
                    <span className={css.remoteHostPillName}>{memberHost.displayName}</span>
                  </span>
                )}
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
                <span className={css.liveElapsed}>{elapsed}</span>
              </div>
              <div className={css.liveActions}>
                {hasProgress && renderProgressToggle(totalProgressCount, isExpanded)}
                {previewButton}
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

            {hasProgress && !isExpanded && (
              <button
                type="button"
                className={css.liveProgressPreview}
                aria-expanded={false}
                aria-controls={progressPanelId}
                aria-label={t("live.progressExpandAria", {
                  name: member.displayName,
                  count: String(totalProgressCount),
                })}
                data-group-live-progress-preview={member.memberId}
                onClick={() => toggleMemberProgress(member.memberId, activity.startedAtMs)}
              >
                <span className={css.liveProgressPreviewText}>
                  {previewText}
                  {hasLiveStreamingUpdate && (
                    <span className={css.liveInlineCursor} aria-hidden="true" />
                  )}
                </span>
              </button>
            )}

            {hasProgress && isExpanded && (
              <div
                id={progressPanelId}
                className={css.liveProgressTimeline}
                data-group-live-progress-list={member.memberId}
              >
                {renderArchivedProgressItems()}
                {hasLiveStreamingUpdate && rawStreamingText !== undefined && (
                  <div className={css.liveProgressItem}>
                    <span className={clsx(css.liveProgressTime, css.liveProgressTimeLive)}>
                      {formatLiveProgressOffset(nowMs, activity.startedAtMs) ?? "+0s"}
                    </span>
                    <div className={css.liveProgressBody}>
                      <AgentMessageMarkdown
                        content={rawStreamingText}
                        streaming={true}
                        roomId={roomId}
                        defaultCwd={defaultCwd}
                        isRemoteRoom={memberIsRemote}
                        remoteFilePreview={memberFilePreview}
                        remoteProxySessionId={memberProxySessionId}
                        threadId={member.threadId}
                        cwd={memberCwd}
                        canOpenFiles={memberCanOpenFiles}
                        hideLocalFileActions={memberHideLocalActions}
                        mdLabels={mdLabels}
                        imageLabels={imageLabels}
                        onInsertAnnotatedImage={onInsertAnnotatedImage}
                        expandCodeLabel={expandCodeLabel}
                        collapseCodeLabel={collapseCodeLabel}
                        onOpenExternalLink={onOpenExternalLink}
                        onOpenFileLink={onOpenFileLink}
                        onOpenContextMenu={onOpenContextMenu}
                        onJumpThread={onJumpThread}
                        sessionCatalog={sessionCatalog}
                      />
                      <span className={css.streamingCursor} aria-hidden="true" />
                    </div>
                  </div>
                )}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
});
