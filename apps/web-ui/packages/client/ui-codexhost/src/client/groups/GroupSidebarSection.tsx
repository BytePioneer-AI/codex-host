/** Collapsible `Group Chats` (`群聊`) sidebar section between Pinned and Workspaces. */
import { useCallback, useSyncExternalStore, type ReactNode } from "react";
import clsx from "clsx";
import type { PropsLocale, PropsRuntime } from "@deepseek-ai/dsh-client-ui-slots";
import {
  IconChevronDownOutlineRegular,
  IconPlusOutlineRegular,
  IconRefreshOutlineRegular,
  Tooltip,
  usePhoneSidebar,
} from "@deepseek-ai/dsh-client-ui-primitives";
import { GroupSidebarRowView, type GroupSidebarRowFace } from "./GroupSidebarRow.tsx";
import css from "./GroupSidebar.module.css";

function EyeOffIcon(): ReactNode {
  return (
    <svg width={13} height={13} viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path
        d="M2.2 2.2L13.8 13.8M6.53 6.53a2.1 2.1 0 0 0 2.94 2.94M4.3 4.35C2.96 5.28 1.98 6.62 1.5 8c1.1 3.05 3.68 4.75 6.5 4.75 1.15 0 2.23-.28 3.2-.78M7.34 3.3c.22-.03.44-.05.66-.05 2.82 0 5.4 1.7 6.5 4.75-.38 1.05-1 2-1.82 2.75"
        stroke="currentColor"
        strokeWidth="1.35"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

export function GroupSidebarSection({
  expanded,
  onToggle,
  rowKey,
  roomIds,
  showHost = true,
  allowCreate = true,
  scopedRemoteHostIds,
  groupStore,
  sessionsList,
  sessionStatus,
  workspacesList,
  loadSessionSummary,
  startGroupConversation,
  groupPanelId,
  usePanelInfo,
  t,
}: PropsRuntime<"sidebar.workspaces.groups.section"> &
  GroupSidebarRowFace &
  PropsLocale<"codexhostGroups">): ReactNode {
  const phoneSidebar = usePhoneSidebar();
  const subscribeSidebarMeta = useCallback(
    (fn: () => void) => groupStore.sidebarMeta.subscribe(fn),
    [groupStore],
  );
  const getSidebarMeta = useCallback(() => groupStore.sidebarMeta.getSnapshot(), [groupStore]);
  const state = useSyncExternalStore(subscribeSidebarMeta, getSidebarMeta, getSidebarMeta);
  const activePanelId = usePanelInfo((info) => info.activePanelId);

  if (!state.showInSidebar) return null;

  const visibleRoomIdSet = roomIds === undefined ? null : new Set(roomIds);
  const visibleRooms =
    visibleRoomIdSet === null
      ? state.rooms
      : state.rooms.filter((room) => visibleRoomIdSet.has(room.roomId));

  const scopedFailedHostIds =
    scopedRemoteHostIds === undefined
      ? state.failedHostIds
      : state.failedHostIds.filter((hostId) => scopedRemoteHostIds.includes(hostId));
  const hasRemoteListFailure = state.listStatus !== "error" && scopedFailedHostIds.length > 0;
  const showHeadingRetry = state.listStatus === "error" || hasRemoteListFailure;

  const singleScopedRemoteHostId =
    !showHost && scopedRemoteHostIds?.length === 1 ? scopedRemoteHostIds[0] : undefined;

  const handleOpenCreate = (): void => {
    phoneSidebar?.close();
    groupStore.openCreateModal(
      singleScopedRemoteHostId !== undefined ? { hostId: singleScopedRemoteHostId } : undefined,
    );
  };

  const handleRetryList = (): void => {
    void groupStore.refreshRooms().catch(() => undefined);
  };

  return (
    <div
      role="group"
      aria-label={t("section.title")}
      className={css.section}
      data-sidebar-group-chats=""
    >
      <div
        role="treeitem"
        tabIndex={-1}
        data-row-key={rowKey}
        aria-label={t("section.title")}
        aria-expanded={expanded}
        className={css.heading}
        onClick={onToggle}
        onKeyDown={(event) => {
          if (event.target !== event.currentTarget) return;
          if (event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            onToggle();
          } else if (event.key === "ArrowLeft" && expanded) {
            event.preventDefault();
            onToggle();
          } else if (event.key === "ArrowRight" && !expanded) {
            event.preventDefault();
            onToggle();
          }
        }}
      >
        <span className={css.headingTitle}>{t("section.title")}</span>
        <IconChevronDownOutlineRegular
          size={12}
          className={clsx(css.chevron, !expanded && css.chevronCollapsed)}
        />
        <span className={css.headingActions}>
          {showHeadingRetry && (
            <Tooltip
              label={
                state.listStatus === "error" && state.listError !== null
                  ? t("list.failed", { message: state.listError })
                  : t("list.retry")
              }
              portal
            >
              <button
                type="button"
                className={css.headingRetryButton}
                data-group-retry-action=""
                aria-label={t("list.retry")}
                onClick={(event) => {
                  event.stopPropagation();
                  handleRetryList();
                }}
              >
                <IconRefreshOutlineRegular size={13} />
                {!expanded && <span>{t("retry")}</span>}
              </button>
            </Tooltip>
          )}
          <Tooltip label={t("section.hide")} portal>
            <button
              type="button"
              className={clsx(css.addButton, css.hideButton)}
              data-group-hide-action=""
              aria-label={t("section.hide")}
              onClick={(event) => {
                event.stopPropagation();
                groupStore.setShowInSidebar(false, { notify: true });
              }}
            >
              <EyeOffIcon />
            </button>
          </Tooltip>
          {allowCreate && (
            <Tooltip label={t("section.new")} portal>
              <button
                type="button"
                className={css.addButton}
                aria-label={t("section.new")}
                onClick={(event) => {
                  event.stopPropagation();
                  handleOpenCreate();
                }}
              >
                <IconPlusOutlineRegular size={14} />
              </button>
            </Tooltip>
          )}
        </span>
      </div>
      {expanded && (
        <div className={css.rows}>
          {state.listStatus === "loading" && visibleRooms.length === 0 && (
            <div className={css.loadingHint} role="status" data-group-loading="">
              {t("list.loading")}
            </div>
          )}
          {state.listStatus === "error" && (
            <button
              type="button"
              className={css.emptyAction}
              title={
                state.listError === null
                  ? undefined
                  : t("list.failed", { message: state.listError })
              }
              onClick={handleRetryList}
            >
              {t("list.retry")}
            </button>
          )}
          {hasRemoteListFailure && (
            <div className={css.remoteErrorBanner} role="status" data-group-remote-error="">
              <span className={css.remoteErrorText}>
                {visibleRooms.length > 0 ? t("list.remotePartialFailed") : t("list.remoteFailed")}
              </span>
              <button type="button" className={css.remoteErrorRetry} onClick={handleRetryList}>
                {t("retry")}
              </button>
            </div>
          )}
          {allowCreate &&
            visibleRooms.length === 0 &&
            state.listStatus === "ready" &&
            !hasRemoteListFailure && (
              <button type="button" className={css.emptyAction} onClick={handleOpenCreate}>
                <IconPlusOutlineRegular size={13} />
                <span>{t("section.createHint")}</span>
              </button>
            )}
          {visibleRooms.map((room) => (
            <GroupSidebarRowView
              key={room.roomId}
              room={room}
              rowKey={`group:${room.roomId}`}
              placement="section"
              showHost={showHost}
              selected={activePanelId === groupPanelId && state.activeRoomId === room.roomId}
              groupStore={groupStore}
              sessionsList={sessionsList}
              sessionStatus={sessionStatus}
              workspacesList={workspacesList}
              loadSessionSummary={loadSessionSummary}
              startGroupConversation={startGroupConversation}
              groupPanelId={groupPanelId}
              t={t}
            />
          ))}
        </div>
      )}
    </div>
  );
}
