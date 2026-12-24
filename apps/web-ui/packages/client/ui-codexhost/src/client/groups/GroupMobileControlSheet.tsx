/**
 * Plan B mobile thumb-reachable Group Control Bottom Sheet.
 * Consolidates group avatar switching, usage & compaction details, 2x2 workspace/memory/
 * subsessions/queue tiles, member management, group settings, and relay pause switch.
 */
import { memo, useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import clsx from "clsx";
import { splitAnnotatedMessage } from "@codexhost/shared-contracts/annotations";
import { stripGroupMentionLinks } from "@codexhost/shared-contracts/group-chat";
import {
  ChevronLeft,
  ChevronRight,
  Folder,
  GitBranch,
  ListTodo,
  Pause,
  RefreshCw,
  Settings,
  Trash2,
  UserPlus,
  X,
} from "lucide-react";
import type { GroupMember, GroupMemberUsageSnapshot, GroupRoom } from "@codexhost/shared-contracts";
import type { WorkspaceSnapshot } from "@deepseek-ai/dsh-api-workspace-controller/client";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import type { TranslateNS } from "@deepseek-ai/dsh-client-ui-slots";
import { BottomSheet, IconSparkleRegular, Switch } from "@deepseek-ai/dsh-client-ui-primitives";
import {
  canConfigureGroupRoomAvatar,
  formatGroupRelativeTimeMs,
  resolveMemberHost,
  type GroupDelegatedThreadStatus,
  type GroupRoomDelegatedThreadsSummary,
  type RemotePeerSummaryLike,
} from "./derive.ts";
import { GroupAvatarPickerContent } from "./GroupAvatarPopover.tsx";
import { GroupAvatarStack, MemberAvatar } from "./GroupAvatarStack.tsx";
import { GroupSettingsContent } from "./GroupSettingsPopover.tsx";
import { selectVisibleSubsessions } from "./GroupSubsessionsMenu.tsx";
import { CompactContextIcon } from "./GroupUsagePopover.tsx";
import type { GroupPendingDeliveryItem, GroupQueuedMessage } from "./message-queue.ts";
import type { GroupStore } from "./store.ts";
import {
  formatGroupCredits,
  formatGroupPercent,
  formatGroupTokens,
  formatGroupUsd,
  GROUP_CONTEXT_WARN_PERCENT,
  resolveContextTone,
  resolveMemberContextPercent,
  type GroupUsageSummary,
} from "./usage-summary.ts";
import { SubsessionIdentityIcon } from "../summary-island/SubsessionIdentityIcon.tsx";
import css from "./GroupMobileControlSheet.module.css";

function formatPendingDeliveryPreview(entry: GroupPendingDeliveryItem): string {
  const rawContent = entry.message?.content;
  if (!rawContent) return "";
  const split = splitAnnotatedMessage(rawContent);
  const body = split.body.replace(/\s+/gu, " ").trim();
  return stripGroupMentionLinks(body);
}

export type GroupMobileSheetView =
  "home" | "usage" | "subsessions" | "queue" | "settings" | "avatar";

export interface GroupMobileControlSheetProps {
  readonly open: boolean;
  readonly initialView?: GroupMobileSheetView | undefined;
  readonly onClose: () => void;
  readonly room: GroupRoom;
  readonly members: readonly GroupMember[];
  readonly workspaceName: string;
  readonly groupStore: GroupStore;
  readonly delegatedThreads: GroupRoomDelegatedThreadsSummary;
  readonly usageSummary: GroupUsageSummary;
  readonly usageSnapshotsByMemberId: ReadonlyMap<string, GroupMemberUsageSnapshot>;
  readonly usageLoading: boolean;
  readonly usageError: string | null;
  readonly compactingMemberIds: ReadonlySet<string>;
  readonly memberCompactErrors: ReadonlyMap<string, string>;
  readonly runningMemberIds: ReadonlySet<string>;
  readonly workspacesSnapshot?: Pick<WorkspaceSnapshot, "items"> | undefined;
  readonly peersByHostId?: ReadonlyMap<string, RemotePeerSummaryLike> | undefined;
  readonly harnessLabelOf: (harnessId: string) => string;
  readonly onRefreshUsage: () => void;
  readonly onCompactMember: (member: GroupMember) => void;
  readonly onJumpMemberThread: (member: GroupMember) => void;
  readonly onOpenSubsession: (threadId: SessionId) => void;
  readonly canOpenWorkspaceSidebar: boolean;
  readonly workspaceSidebarExpanded: boolean;
  readonly onOpenWorkspaceFiles?: (() => void) | undefined;
  readonly onToggleWorkspaceSidebar?: (() => void) | undefined;
  readonly sharedMemorySupported: boolean;
  readonly sharedMemoryActive: boolean;
  readonly onOpenSharedMemory?: (() => void) | undefined;
  readonly showSummaryIslandToggle: boolean;
  readonly onToggleSummaryIsland?: (() => void) | undefined;
  readonly pendingDeliveries: readonly GroupPendingDeliveryItem[];
  readonly queueItems: readonly GroupQueuedMessage[];
  readonly queuePaused: boolean;
  readonly onResumeQueue?: (() => void) | undefined;
  readonly onRemoveQueueItem?: ((itemId: string) => void) | undefined;
  readonly onCancelPendingMember?: ((memberId: string) => void) | undefined;
  readonly effectiveLeaderMemberId?: string | undefined;
  readonly leaderModeSupported: boolean;
  readonly leaderError: string | null;
  readonly onSelectLeader: (nextLeaderId: string | null) => void;
  readonly addMemberDisabled: boolean;
  readonly addMemberDisabledReason?: string | undefined;
  readonly onOpenAddMember: () => void;
  readonly onRequestDeleteRoom: () => void;
  readonly onNotify: (message: string) => void;
  readonly t: TranslateNS<"codexhostGroups">;
}

function subsessionStatusClass(status: GroupDelegatedThreadStatus): string {
  switch (status) {
    case "needsYou":
      return css.statusNeedsYou;
    case "running":
      return css.statusRunning;
    case "failed":
      return css.statusFailed;
    case "completed":
      return css.statusCompleted;
  }
}

export const GroupMobileControlSheet = memo(function GroupMobileControlSheet({
  open,
  initialView = "home",
  onClose,
  room,
  members,
  workspaceName,
  groupStore,
  delegatedThreads,
  usageSummary,
  usageSnapshotsByMemberId,
  usageLoading,
  usageError,
  compactingMemberIds,
  memberCompactErrors,
  runningMemberIds,
  workspacesSnapshot,
  peersByHostId,
  harnessLabelOf,
  onRefreshUsage,
  onCompactMember,
  onJumpMemberThread,
  onOpenSubsession,
  canOpenWorkspaceSidebar,
  workspaceSidebarExpanded,
  onOpenWorkspaceFiles,
  onToggleWorkspaceSidebar,
  sharedMemorySupported,
  sharedMemoryActive,
  onOpenSharedMemory,
  showSummaryIslandToggle,
  onToggleSummaryIsland,
  pendingDeliveries,
  queueItems,
  queuePaused,
  onResumeQueue,
  onRemoveQueueItem,
  onCancelPendingMember,
  effectiveLeaderMemberId,
  leaderModeSupported,
  leaderError,
  onSelectLeader,
  addMemberDisabled,
  addMemberDisabledReason,
  onOpenAddMember,
  onRequestDeleteRoom,
  onNotify,
  t,
}: GroupMobileControlSheetProps): ReactNode {
  const [view, setView] = useState<GroupMobileSheetView>(initialView);
  const [showAllSubsessions, setShowAllSubsessions] = useState(false);
  const settingsFlushRef = useRef<(() => void) | null>(null);

  const handleCloseSheet = useCallback((): void => {
    settingsFlushRef.current?.();
    onClose();
  }, [onClose]);

  const handleBackToHome = useCallback((): void => {
    settingsFlushRef.current?.();
    setView("home");
  }, []);

  useEffect(() => {
    if (open) {
      setView(initialView);
      setShowAllSubsessions(false);
    }
  }, [open, initialView, room.roomId]);

  const queueCount = pendingDeliveries.length + queueItems.length;
  const canOpenQueueOverview = showSummaryIslandToggle && onToggleSummaryIsland !== undefined;
  const queueTileInteractive = queueCount > 0 || canOpenQueueOverview;
  const memberCountLabel =
    members.length === 1
      ? t("mobileHeader.memberCountOne")
      : t("mobileHeader.memberCount", { count: String(members.length) });
  const roomMetaText = workspaceName ? `${workspaceName} · ${memberCountLabel}` : memberCountLabel;

  const costText =
    usageSummary.totalCostUsd !== undefined
      ? formatGroupUsd(usageSummary.totalCostUsd, usageSummary.isCostLowerBound)
      : usageSummary.totalCredits !== undefined
        ? `${formatGroupCredits(usageSummary.totalCredits)} ${t("usage.creditsUnit")}`
        : undefined;
  const maxContextPct = usageSummary.maxContextPercent;
  const maxContextText =
    maxContextPct !== undefined ? formatGroupPercent(maxContextPct) : undefined;
  const maxContextTone = usageSummary.maxContextTone;
  const meterPercent = maxContextPct !== undefined ? Math.round(maxContextPct) : 0;

  const subviewTitle =
    view === "usage"
      ? t("usage.popoverTitle")
      : view === "subsessions"
        ? t("subsessions.title")
        : view === "queue"
          ? t("queue.title")
          : view === "settings"
            ? t("settings.title")
            : view === "avatar"
              ? t("settings.avatar")
              : t("mobileSheet.title");

  const subviewHeader =
    view !== "home" ? (
      <div className={css.subviewHeader} data-group-mobile-sheet-subview={view}>
        <button
          type="button"
          className={css.backBtn}
          data-group-mobile-sheet-back=""
          onClick={handleBackToHome}
        >
          <ChevronLeft size={16} strokeWidth={1.7} aria-hidden="true" />
          <span>{t("mobileSheet.back")}</span>
        </button>
        <h2 className={css.subviewTitle}>{subviewTitle}</h2>
        <div className={css.subviewTrailing}>
          {view === "usage" && (
            <button
              type="button"
              className={css.iconActionBtn}
              aria-label={t("usage.refresh")}
              disabled={usageLoading}
              onClick={onRefreshUsage}
            >
              <RefreshCw
                size={15}
                strokeWidth={1.7}
                className={clsx(usageLoading && css.spin)}
                aria-hidden="true"
              />
            </button>
          )}
        </div>
      </div>
    ) : undefined;

  const renderHomeView = (): ReactNode => {
    const subsessionsBadge =
      delegatedThreads.needsYouCount > 0 ? (
        <span className={clsx(css.tilePill, css.tilePillWarn)}>
          {t("subsessions.badgeNeedsYou", { count: String(delegatedThreads.needsYouCount) })}
        </span>
      ) : delegatedThreads.runningCount > 0 ? (
        <span className={clsx(css.tilePill, css.tilePillAccent)}>
          {t("subsessions.badgeRunning", { count: String(delegatedThreads.runningCount) })}
        </span>
      ) : delegatedThreads.totalCount > 0 ? (
        <span className={css.tilePill}>{delegatedThreads.totalCount}</span>
      ) : null;

    return (
      <div className={css.sheetContent} data-group-mobile-sheet-home="">
        {/* 1. Group Identity Row */}
        <div className={css.identityRow}>
          <div className={css.identityLeft}>
            <GroupAvatarStack
              members={members}
              avatar={room.avatar}
              hostId={room.remote?.hostId}
              size="md"
            />
            <div className={css.identityText}>
              <h2 className={css.roomTitle} title={room.title}>
                {room.title}
              </h2>
              <span className={css.roomMeta}>{roomMetaText}</span>
            </div>
          </div>
          {canConfigureGroupRoomAvatar(room) && (
            <button
              type="button"
              className={css.avatarPillBtn}
              data-group-mobile-sheet-avatar-btn=""
              onClick={() => setView("avatar")}
            >
              {t("mobileSheet.changeAvatar")}
            </button>
          )}
        </div>

        {/* 2. Usage & Context Telemetry Card */}
        <div className={css.telemetryCard} data-group-mobile-sheet-telemetry="">
          <div className={css.telemetryTop}>
            <div className={css.telemetryValues}>
              {costText !== undefined ? (
                <>
                  <span className={css.telemetryPrimary}>{costText}</span>
                  <span
                    className={clsx(
                      css.telemetrySub,
                      maxContextTone === "warn" && css.telemetrySubWarn,
                      maxContextTone === "critical" && css.telemetrySubCritical,
                    )}
                  >
                    {maxContextText !== undefined
                      ? `${t("mobileSheet.telemetryCost")} · ${t("mobileSheet.telemetryMaxContext", { percent: maxContextText })}`
                      : t("mobileSheet.telemetryCost")}
                  </span>
                </>
              ) : maxContextText !== undefined ? (
                <>
                  <span className={css.telemetryPrimary}>{maxContextText}</span>
                  <span
                    className={clsx(
                      css.telemetrySub,
                      maxContextTone === "warn" && css.telemetrySubWarn,
                      maxContextTone === "critical" && css.telemetrySubCritical,
                    )}
                  >
                    {t("usage.maxContextLabel")}
                  </span>
                </>
              ) : (
                <span className={css.telemetrySub}>{t("mobileSheet.telemetryNoData")}</span>
              )}
            </div>
            <button
              type="button"
              className={css.telemetryActionBtn}
              data-group-mobile-sheet-usage-btn=""
              onClick={() => {
                onRefreshUsage();
                setView("usage");
              }}
            >
              {t("mobileSheet.telemetryDetails")}
            </button>
          </div>
          <div className={css.meterTrack} aria-hidden="true">
            <div
              className={clsx(
                css.meterFill,
                maxContextTone === "warn" && css.meterFillWarn,
                maxContextTone === "critical" && css.meterFillCritical,
              )}
              style={{ width: `${meterPercent}%` }}
            />
          </div>
        </div>

        {/* 3. 2x2 Thumb Tool Grid */}
        <div className={css.tileGrid} data-group-mobile-sheet-grid="">
          {canOpenWorkspaceSidebar && (
            <button
              type="button"
              className={clsx(css.tile, workspaceSidebarExpanded && css.tileActive)}
              data-group-mobile-sheet-tile="workspace"
              onClick={() => {
                onClose();
                (onOpenWorkspaceFiles ?? onToggleWorkspaceSidebar)?.();
              }}
            >
              <div className={css.tileTop}>
                <Folder size={16} strokeWidth={1.7} aria-hidden="true" />
                <span className={css.tileMetaRight} title={room.defaultCwd}>
                  {workspaceName}
                </span>
              </div>
              <span className={css.tileTitle}>{t("mobileSheet.tile.workspace")}</span>
              <span className={css.tileDesc}>{t("mobileSheet.tile.workspaceMeta")}</span>
            </button>
          )}

          {sharedMemorySupported && onOpenSharedMemory !== undefined && (
            <button
              type="button"
              className={clsx(css.tile, sharedMemoryActive && css.tileActive)}
              data-group-mobile-sheet-tile="memory"
              onClick={() => {
                onClose();
                onOpenSharedMemory();
              }}
            >
              <div className={css.tileTop}>
                <IconSparkleRegular size={16} />
                {room.memoryVersion > 0 && (
                  <span className={css.tilePill}>v{room.memoryVersion}</span>
                )}
              </div>
              <span className={css.tileTitle}>{t("mobileSheet.tile.memory")}</span>
              <span className={css.tileDesc}>{t("mobileSheet.tile.memoryMeta")}</span>
            </button>
          )}

          <button
            type="button"
            className={css.tile}
            disabled={delegatedThreads.totalCount === 0}
            data-group-mobile-sheet-tile="subsessions"
            onClick={() => setView("subsessions")}
          >
            <div className={css.tileTop}>
              <GitBranch size={16} strokeWidth={1.7} aria-hidden="true" />
              {subsessionsBadge}
            </div>
            <span className={css.tileTitle}>{t("mobileSheet.tile.subsessions")}</span>
            <span className={css.tileDesc}>
              {delegatedThreads.totalCount > 0
                ? t("mobileSheet.tile.subsessionsCount", {
                    count: String(delegatedThreads.totalCount),
                  })
                : t("mobileSheet.tile.subsessionsEmpty")}
            </span>
          </button>

          <button
            type="button"
            className={css.tile}
            disabled={!queueTileInteractive}
            data-group-mobile-sheet-tile="queue"
            onClick={() => {
              if (queueCount > 0) {
                setView("queue");
              } else if (canOpenQueueOverview) {
                onClose();
                onToggleSummaryIsland?.();
              }
            }}
          >
            <div className={css.tileTop}>
              <ListTodo size={16} strokeWidth={1.7} aria-hidden="true" />
              {queueCount > 0 && (
                <span className={clsx(css.tilePill, css.tilePillAccent)}>{queueCount}</span>
              )}
            </div>
            <span className={css.tileTitle}>{t("mobileSheet.tile.queue")}</span>
            <span className={css.tileDesc}>
              {queueCount > 0
                ? t("mobileSheet.tile.queueMeta")
                : canOpenQueueOverview
                  ? t("mobileSheet.tile.queueOverviewMeta")
                  : t("mobileSheet.tile.queueEmptyMeta")}
            </span>
          </button>
        </div>

        {/* 4. Bottom Quick Actions List */}
        <div className={css.actionList} data-group-mobile-sheet-actions="">
          <button
            type="button"
            className={css.listRowBtn}
            disabled={addMemberDisabled}
            title={addMemberDisabledReason}
            data-group-mobile-sheet-action="add-member"
            onClick={() => {
              onClose();
              onOpenAddMember();
            }}
          >
            <span className={css.listRowLeft}>
              <UserPlus
                size={16}
                strokeWidth={1.7}
                className={css.listRowIcon}
                aria-hidden="true"
              />
              <span className={css.listRowCopy}>
                <span className={css.listRowTitle}>{t("mobileSheet.action.addMembers")}</span>
                {addMemberDisabled && addMemberDisabledReason && (
                  <span className={css.listRowSub}>{addMemberDisabledReason}</span>
                )}
              </span>
            </span>
            <ChevronRight
              size={15}
              strokeWidth={1.7}
              className={css.listRowChevron}
              aria-hidden="true"
            />
          </button>

          <button
            type="button"
            className={css.listRowBtn}
            data-group-mobile-sheet-action="settings"
            onClick={() => setView("settings")}
          >
            <span className={css.listRowLeft}>
              <Settings
                size={16}
                strokeWidth={1.7}
                className={css.listRowIcon}
                aria-hidden="true"
              />
              <span className={css.listRowTitle}>{t("mobileSheet.action.settings")}</span>
            </span>
            <ChevronRight
              size={15}
              strokeWidth={1.7}
              className={css.listRowChevron}
              aria-hidden="true"
            />
          </button>

          <div className={css.listRow} data-group-mobile-sheet-action="pause-relay">
            <span className={css.listRowLeft}>
              <Pause size={16} strokeWidth={1.7} className={css.listRowIcon} aria-hidden="true" />
              <span className={css.listRowTitle}>{t("mobileSheet.action.pauseRelay")}</span>
            </span>
            <Switch
              checked={room.relayPaused}
              label={t("mobileSheet.action.pauseRelay")}
              onChange={(next) => {
                void groupStore
                  .updateRoom({ roomId: room.roomId, relayPaused: next })
                  .catch((err: unknown) => {
                    const msg = err instanceof Error ? err.message : String(err);
                    onNotify(msg);
                  });
              }}
            />
          </div>
        </div>
      </div>
    );
  };

  const renderUsageSubview = (): ReactNode => (
    <div className={css.subviewBody} data-group-mobile-sheet-usage="">
      <div className={css.usageSummaryRow}>
        <div className={css.usageSummaryCol}>
          <span className={css.usageSummaryLabel}>{t("usage.totalCostLabel")}</span>
          <span className={css.usageSummaryVal}>{costText ?? "—"}</span>
        </div>
        {maxContextText !== undefined && (
          <div className={clsx(css.usageSummaryCol, css.usageSummaryRight)}>
            <span className={css.usageSummaryLabel}>{t("usage.maxContextLabel")}</span>
            <span
              className={clsx(
                css.usageSummaryVal,
                maxContextTone === "warn" && css.telemetrySubWarn,
                maxContextTone === "critical" && css.telemetrySubCritical,
              )}
            >
              {maxContextText}
            </span>
          </div>
        )}
      </div>

      {usageError !== null && (
        <div className={css.errorBanner} role="alert">
          {usageError}
        </div>
      )}

      {members.length === 0 ? (
        <div className={css.emptyState}>{t("usage.empty")}</div>
      ) : (
        <div className={css.usageMemberList}>
          {members.map((member) => {
            const snapshot = usageSnapshotsByMemberId.get(member.memberId);
            const usage = snapshot?.usage ?? null;
            const contextPct = resolveMemberContextPercent(usage);
            const contextTone = resolveContextTone(contextPct);
            const memberHost = resolveMemberHost(member, room, workspacesSnapshot, peersByHostId);
            const memberOffline = memberHost.isRemote && !memberHost.online;
            const memberBusy = runningMemberIds.has(member.memberId) || snapshot?.running === true;
            const compacting = compactingMemberIds.has(member.memberId);
            const unsupported = snapshot?.compactSupported === false;
            const compactDisabled = compacting || memberBusy || memberOffline || unsupported;

            const memberCostText =
              usage?.totalCostUsd !== undefined
                ? formatGroupUsd(usage.totalCostUsd, Boolean(usage.unpricedModels?.length))
                : usage?.totalCredits !== undefined
                  ? `${formatGroupCredits(usage.totalCredits)} ${t("usage.creditsUnit")}`
                  : "—";

            const tokensText =
              usage?.contextUsedTokens !== undefined && usage?.contextWindowTokens !== undefined
                ? `${formatGroupTokens(usage.contextUsedTokens)} / ${formatGroupTokens(usage.contextWindowTokens)}`
                : contextPct !== undefined
                  ? ""
                  : t("usage.contextUnavailable");

            const rowError = memberCompactErrors.get(member.memberId) ?? snapshot?.error;

            return (
              <div
                key={member.memberId}
                className={css.usageMemberCard}
                data-group-mobile-usage-member={member.memberId}
              >
                <div className={css.usageMemberTop}>
                  <button
                    type="button"
                    className={css.memberJumpBtn}
                    onClick={() => {
                      onClose();
                      onJumpMemberThread(member);
                    }}
                  >
                    <MemberAvatar member={member} size={20} />
                    <span className={css.memberName}>{member.displayName}</span>
                    <span className={css.memberHarness}>{harnessLabelOf(member.harnessId)}</span>
                  </button>
                  <span className={css.memberCost}>{memberCostText}</span>
                </div>

                <div className={css.usageMemberBottom}>
                  <div className={css.contextBlock}>
                    <div className={css.contextMeta}>
                      <span
                        className={clsx(
                          css.contextPct,
                          contextTone === "warn" && css.telemetrySubWarn,
                          contextTone === "critical" && css.telemetrySubCritical,
                        )}
                      >
                        {contextPct !== undefined ? formatGroupPercent(contextPct) : "—"}
                      </span>
                      {tokensText && <span className={css.contextTokens}>{tokensText}</span>}
                    </div>
                    <div className={css.meterTrack} aria-hidden="true">
                      <div
                        className={clsx(
                          css.meterFill,
                          contextTone === "warn" && css.meterFillWarn,
                          contextTone === "critical" && css.meterFillCritical,
                        )}
                        style={{
                          width: `${contextPct !== undefined ? Math.round(contextPct) : 0}%`,
                        }}
                      />
                    </div>
                  </div>
                  <button
                    type="button"
                    className={clsx(
                      css.compactBtn,
                      contextPct !== undefined &&
                        contextPct >= GROUP_CONTEXT_WARN_PERCENT &&
                        css.compactBtnRecommend,
                    )}
                    disabled={compactDisabled}
                    data-group-mobile-usage-compact={member.memberId}
                    onClick={() => onCompactMember(member)}
                  >
                    <CompactContextIcon size={12} />
                    <span>{compacting ? t("usage.compacting") : t("usage.compactAction")}</span>
                  </button>
                </div>

                {rowError !== undefined && (
                  <div className={css.errorBanner} role="alert">
                    {rowError}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );

  const renderSubsessionsSubview = (): ReactNode => {
    const visibleItems = selectVisibleSubsessions(delegatedThreads.items, showAllSubsessions);
    const hasHiddenHistory =
      !showAllSubsessions && visibleItems.length < delegatedThreads.items.length;
    const now = Date.now();
    return (
      <div className={css.subviewBody} data-group-mobile-sheet-subsessions="">
        {visibleItems.length === 0 ? (
          <div className={css.emptyState}>{t("mobileSheet.tile.subsessionsEmpty")}</div>
        ) : (
          <div className={css.subsessionList}>
            {visibleItems.map((item) => {
              const statusText = t(`subsessions.status.${item.status}`);
              const delegatedByLabel = t("subsessions.delegatedBy", { name: item.displayName });
              return (
                <button
                  key={item.threadId}
                  type="button"
                  className={css.subsessionRow}
                  data-group-mobile-subsession-item={item.threadId}
                  onClick={() => {
                    onClose();
                    onOpenSubsession(item.threadId);
                  }}
                >
                  <SubsessionIdentityIcon
                    threadId={item.threadId}
                    identity={{
                      delegated: true,
                      harnessId: item.threadHarnessId,
                      harnessName: item.threadHarnessName,
                      roleSnapshot: item.threadRoleSnapshot,
                      draftRoleSlug: item.threadDraftRoleSlug,
                      hostId: item.hostId,
                      hostOnline: item.hostOnline,
                    }}
                    roleSize={22}
                    harnessSize={14}
                    singleHarnessSize={18}
                    fallback={<MemberAvatar member={item.member} size={22} />}
                  />
                  <span className={css.subsessionBody}>
                    <span className={css.subsessionTitle}>{item.title}</span>
                    <span className={css.subsessionMeta}>
                      <span>{delegatedByLabel}</span>
                      <span aria-hidden="true">·</span>
                      <span>{formatGroupRelativeTimeMs(item.updatedAt, now, t)}</span>
                    </span>
                  </span>
                  <span className={clsx(css.subsessionStatus, subsessionStatusClass(item.status))}>
                    <span className={css.statusDot} aria-hidden="true" />
                    <span>{statusText}</span>
                  </span>
                </button>
              );
            })}
          </div>
        )}
        {hasHiddenHistory && (
          <button
            type="button"
            className={css.secondaryLinkBtn}
            onClick={() => setShowAllSubsessions(true)}
          >
            {t("subsessions.showAll", { count: String(delegatedThreads.totalCount) })}
          </button>
        )}
      </div>
    );
  };

  const renderQueueSubview = (): ReactNode => (
    <div className={css.subviewBody} data-group-mobile-sheet-queue="">
      {queuePaused && (
        <div className={css.queueBanner}>
          <span>{t("mobileSheet.queue.pausedBanner")}</span>
          {onResumeQueue !== undefined && (
            <button type="button" className={css.queueActionBtn} onClick={onResumeQueue}>
              {t("queue.resume")}
            </button>
          )}
        </div>
      )}

      {queueCount === 0 ? (
        <div className={css.emptyState}>{t("mobileSheet.queue.empty")}</div>
      ) : (
        <>
          {pendingDeliveries.map((entry) => {
            const previewText = formatPendingDeliveryPreview(entry);
            return (
              <div key={entry.id} className={css.queueCard}>
                <div className={css.queuePreview}>
                  {previewText ||
                    (entry.triggerSeq !== undefined
                      ? t("queue.pendingFallbackSeq", { seq: String(entry.triggerSeq) })
                      : t("queue.pendingFallback"))}
                </div>
                {entry.waitingMembers.length > 0 && (
                  <div className={css.queueChips}>
                    {entry.waitingMembers.map((waiting) => (
                      <span key={waiting.member.memberId} className={css.queueChip}>
                        <MemberAvatar member={waiting.member} size={14} />
                        <span>@{waiting.member.displayName}</span>
                        {onCancelPendingMember !== undefined && (
                          <button
                            type="button"
                            className={css.queueDangerIconBtn}
                            aria-label={t("queue.cancelMember", {
                              name: waiting.member.displayName,
                            })}
                            onClick={() => onCancelPendingMember(waiting.member.memberId)}
                          >
                            <X size={12} strokeWidth={1.7} aria-hidden="true" />
                          </button>
                        )}
                      </span>
                    ))}
                  </div>
                )}
              </div>
            );
          })}

          {queueItems.map((item) => (
            <div key={item.id} className={css.queueCard}>
              <div className={css.queueCardTop}>
                <span className={css.queuePreview}>{item.draft.text || item.content}</span>
                {onRemoveQueueItem !== undefined && (
                  <button
                    type="button"
                    className={css.queueDangerIconBtn}
                    aria-label={t("queue.remove")}
                    disabled={item.sending === true}
                    onClick={() => onRemoveQueueItem(item.id)}
                  >
                    <Trash2 size={14} strokeWidth={1.7} aria-hidden="true" />
                  </button>
                )}
              </div>
              {item.error && (
                <div className={css.errorBanner} role="alert">
                  {item.error}
                </div>
              )}
            </div>
          ))}
        </>
      )}

      {canOpenQueueOverview && (
        <button
          type="button"
          className={css.secondaryLinkBtn}
          onClick={() => {
            onClose();
            onToggleSummaryIsland?.();
          }}
        >
          {t("mobileSheet.queue.openOverview")}
        </button>
      )}
    </div>
  );

  return (
    <BottomSheet
      open={open}
      onClose={handleCloseSheet}
      title={subviewTitle}
      header={subviewHeader}
      dataSheet="group-mobile-controls"
    >
      {view === "home" && renderHomeView()}
      {view === "usage" && renderUsageSubview()}
      {view === "subsessions" && renderSubsessionsSubview()}
      {view === "queue" && renderQueueSubview()}
      {view === "settings" && (
        <div className={css.subviewBody} data-group-mobile-sheet-settings="">
          <GroupSettingsContent
            open={open && view === "settings"}
            embedded
            flushRef={settingsFlushRef}
            room={room}
            members={members}
            effectiveLeaderMemberId={effectiveLeaderMemberId}
            leaderModeSupported={leaderModeSupported}
            leaderError={leaderError}
            onSelectLeader={onSelectLeader}
            groupStore={groupStore}
            addMemberDisabled={addMemberDisabled}
            addMemberDisabledReason={addMemberDisabledReason}
            onOpenAddMember={() => {
              handleCloseSheet();
              onOpenAddMember();
            }}
            onRequestDeleteRoom={() => {
              handleCloseSheet();
              onRequestDeleteRoom();
            }}
            onNotify={onNotify}
            onClose={handleCloseSheet}
            t={t}
          />
        </div>
      )}
      {view === "avatar" && (
        <div className={css.subviewBody} data-group-mobile-sheet-avatar="">
          <GroupAvatarPickerContent
            room={room}
            members={members}
            groupStore={groupStore}
            onNotify={onNotify}
            t={t}
          />
        </div>
      )}
    </BottomSheet>
  );
});
