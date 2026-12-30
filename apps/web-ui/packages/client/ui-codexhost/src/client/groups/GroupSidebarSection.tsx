/** Collapsible `Group Chats` (`群聊`) sidebar section between Pinned and Workspaces. */
import { useCallback, useSyncExternalStore, type ReactNode } from "react";
import clsx from "clsx";
import type { PropsLocale, PropsRuntime } from "@deepseek-ai/dsh-client-ui-slots";
import { AddIcon, EyeOffIcon } from "@solar-icons/react/linear";
import {
  IconChevronDownOutlineRegular,
  Tooltip,
  usePhoneSidebar,
  UiIcon,
} from "@deepseek-ai/dsh-client-ui-primitives";
import type { SidebarGroupMemberExpand } from "@deepseek-ai/dsh-client-ui-workspace/client";
import { GroupSidebarRowView, type GroupSidebarRowFace } from "./GroupSidebarRow.tsx";
import css from "./GroupSidebar.module.css";

export function GroupSidebarSection({
  expanded,
  onToggle,
  rowKey,
  roomIds,
  renderGroupBranch,
  showHost = true,
  allowCreate = true,
  groupStore,
  sessionsList,
  sessionStatus,
  workspacesList,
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

  const handleOpenCreate = (): void => {
    phoneSidebar?.close();
    groupStore.openCreateModal();
  };

  return (
    <div
      role="group"
      aria-label={t("section.title")}
      className={css.section}
      data-sidebar-group-chats=""
      data-empty={visibleRooms.length === 0 || undefined}
    >
      <div
        role="treeitem"
        tabIndex={-1}
        data-row-key={rowKey}
        data-sidebar-group-chats=""
        data-sidebar-order-handle=""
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
              <UiIcon icon={EyeOffIcon} size={14} />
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
                <UiIcon icon={AddIcon} size={14} />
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
          {allowCreate && visibleRooms.length === 0 && state.listStatus === "ready" && (
            <button type="button" className={css.emptyAction} onClick={handleOpenCreate}>
              <UiIcon icon={AddIcon} size={13} />
              <span>{t("section.createHint")}</span>
            </button>
          )}
          {visibleRooms.map((room) => {
            const renderRow = (memberExpand?: SidebarGroupMemberExpand) => (
              <GroupSidebarRowView
                key={room.roomId}
                room={room}
                rowKey={`group:${room.roomId}`}
                placement="section"
                showHost={showHost}
                selected={activePanelId === groupPanelId && state.activeRoomId === room.roomId}
                memberExpand={memberExpand}
                groupStore={groupStore}
                sessionsList={sessionsList}
                sessionStatus={sessionStatus}
                workspacesList={workspacesList}
                groupPanelId={groupPanelId}
                t={t}
              />
            );
            return renderGroupBranch
              ? renderGroupBranch(room.roomId, (memberExpand) => renderRow(memberExpand))
              : renderRow();
          })}
        </div>
      )}
    </div>
  );
}
