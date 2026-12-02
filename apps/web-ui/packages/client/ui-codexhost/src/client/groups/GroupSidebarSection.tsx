/** Collapsible `Group Chats` (`群聊`) sidebar section between Pinned and Workspaces. */
import { useSyncExternalStore, type ReactNode } from "react";
import clsx from "clsx";
import type { PropsLocale, PropsRuntime } from "@deepseek-ai/dsh-client-ui-slots";
import {
  IconChevronDownOutlineRegular,
  IconPlusOutlineRegular,
  Tooltip,
  usePhoneSidebar,
} from "@deepseek-ai/dsh-client-ui-primitives";
import { GroupSidebarRowView, type GroupSidebarRowFace } from "./GroupSidebarRow.tsx";
import css from "./GroupSidebar.module.css";

export function GroupSidebarSection({
  expanded,
  onToggle,
  rowKey,
  groupStore,
  sessionsList,
  sessionStatus,
  groupPanelId,
  usePanelInfo,
  t,
}: PropsRuntime<"sidebar.workspaces.groups.section"> &
  GroupSidebarRowFace &
  PropsLocale<"codexhostGroups">): ReactNode {
  const phoneSidebar = usePhoneSidebar();
  const state = useSyncExternalStore(
    (fn) => groupStore.store.subscribe(fn),
    () => groupStore.store.getSnapshot(),
  );
  const activePanelId = usePanelInfo((info) => info.activePanelId);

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
        {state.rooms.length > 0 && <span className={css.headingCount}>{state.rooms.length}</span>}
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
      </div>
      {expanded && (
        <div className={css.rows}>
          {state.rooms.length === 0 ? (
            <button type="button" className={css.emptyAction} onClick={handleOpenCreate}>
              <IconPlusOutlineRegular size={13} />
              <span>{t("section.createHint")}</span>
            </button>
          ) : (
            state.rooms.map((room) => (
              <GroupSidebarRowView
                key={room.roomId}
                room={room}
                rowKey={`group:${room.roomId}`}
                placement="section"
                selected={activePanelId === groupPanelId && state.activeRoomId === room.roomId}
                groupStore={groupStore}
                sessionsList={sessionsList}
                sessionStatus={sessionStatus}
                groupPanelId={groupPanelId}
                t={t}
              />
            ))
          )}
        </div>
      )}
    </div>
  );
}
