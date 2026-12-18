/**
 * Sidebar Activity View list: renders pending, running, and unread sessions
 * (Session completions and Group Chat messages alike) with a compact header
 * bar for one-click "Mark all read".
 */
import clsx from "clsx";
import { memo, useCallback, type ComponentProps, type ReactNode } from "react";
import type { PropsRenderSlots } from "@deepseek-ai/dsh-client-ui-slots";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import type { SessionOpenOptions, WorkspaceBrowserProps } from "../contract/slots.ts";
import type { ActivityGroupEntry, ActivityViewProjection } from "../activity-view.ts";
import type { SessionNode } from "../tree.ts";
import { AnimatedRows } from "./AnimatedRows.tsx";
import { SessionNodeItem } from "./Rows.tsx";
import { GroupThreadTreeBranch, ThreadTreeRows } from "./ThreadTreeControls.tsx";
import { useThreadTreeView } from "./ThreadTreeView.tsx";
import browserCss from "./WorkspaceBrowser.module.css";
import css from "./ActivityViewList.module.css";

const useNoMovingSectionSessions: WorkspaceBrowserProps["useMovingSectionSessions"] = (selector) =>
  selector(EMPTY_MOVING_SECTION_SESSIONS);
const EMPTY_MOVING_SECTION_SESSIONS: ReadonlySet<SessionId> = new Set();

const ActivityGroupMemberRow = memo(function ActivityGroupMemberRow({
  roomId,
  rowKeyPrefix,
  node,
  currentId,
  showHost,
  onOpenMemberThread,
  onSessionRenameRequest,
  renderSlot,
  useMovingSectionSessions,
  t,
}: {
  roomId: string;
  rowKeyPrefix: string;
  node: SessionNode;
  currentId: SessionId | undefined;
  showHost: boolean;
  onOpenMemberThread: ActivityViewListProps["onOpenMemberThread"];
  onSessionRenameRequest: ActivityViewListProps["onSessionRenameRequest"];
  renderSlot: ActivityViewListProps["renderSlot"];
  useMovingSectionSessions: NonNullable<ActivityViewListProps["useMovingSectionSessions"]>;
  t: ActivityViewListProps["t"];
}) {
  const handleOpen = useCallback(
    (id: SessionId, options?: SessionOpenOptions) => {
      onOpenMemberThread(roomId, id, options);
    },
    [onOpenMemberThread, roomId],
  );
  return (
    <SessionNodeItem
      rowKey={`${rowKeyPrefix}:${node.id}`}
      showHost={showHost}
      hideTitlePrefix
      node={node}
      currentId={currentId}
      onOpen={handleOpen}
      onRenameRequest={onSessionRenameRequest}
      renderSlot={renderSlot}
      useMovingSectionSessions={useMovingSectionSessions}
      t={t}
    />
  );
});

/** Minimal 3-bar descending filter icon aligned with 16x16 regular sidebar glyphs. */
export function ActivityFilterIcon({
  size = 16,
  className,
}: {
  size?: number;
  className?: string;
}) {
  return (
    <svg
      width={size}
      height={size}
      className={className}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.2}
      strokeLinecap="round"
      aria-hidden="true"
    >
      <path d="M2.5 4.5h11" />
      <path d="M4.5 8h7" />
      <path d="M6.5 11.5h3" />
    </svg>
  );
}

export interface ActivityViewListProps
  extends
    PropsRenderSlots<
      | "sidebar.workspaces.session.menu.item"
      | "sidebar.workspaces.session.row.action"
      | "sidebar.workspaces.groups.row"
      | "sidebar.session.row.identity"
      | "sidebar.session.row.titlePrefix"
      | "sidebar.session.row.leading"
      | "sidebar.session.row.hover"
    >,
    Pick<ComponentProps<typeof AnimatedRows>, "scrollRef" | "onScroll"> {
  projection: ActivityViewProjection;
  currentId: SessionId | undefined;
  ready: boolean;
  animationResetKey: string;
  singleRemoteHostScoped?: boolean;
  onOpen: (id: SessionNode["id"], options?: SessionOpenOptions) => void;
  onOpenMemberThread: (roomId: string, threadId: SessionId, options?: SessionOpenOptions) => void;
  onSessionRenameRequest: (id: SessionNode["id"], currentTitle: string) => void;
  onMarkAllRead: (sessionIds: readonly SessionId[]) => void;
  /** Advance the Group Chat read cursor of rooms whose own messages are unread. */
  onMarkGroupRoomsRead?: ((roomIds: readonly string[]) => void) | undefined;
  sectionExpansion?: Readonly<Record<string, boolean>> | undefined;
  onToggleGroup: (groupKey: string, expanded: boolean) => void;
  useMovingSectionSessions?: WorkspaceBrowserProps["useMovingSectionSessions"];
  onExit: () => void;
  t: WorkspaceBrowserProps["t"];
}

export function ActivityViewList({
  projection,
  currentId,
  ready,
  animationResetKey,
  scrollRef,
  onScroll,
  singleRemoteHostScoped = false,
  onOpen,
  onOpenMemberThread,
  onSessionRenameRequest,
  onMarkAllRead,
  onMarkGroupRoomsRead,
  sectionExpansion,
  onToggleGroup,
  useMovingSectionSessions = useNoMovingSectionSessions,
  onExit,
  renderSlot,
  t,
}: ActivityViewListProps) {
  const threadView = useThreadTreeView();
  const { entries, unreadSessionIds, unreadCount, unreadRoomIds } = projection;
  const totalUnread = unreadCount + unreadRoomIds.length;
  const groupKeyOf = (roomId: string): string => `activity-group:${roomId}`;
  const isGroupExpanded = (groupKey: string): boolean => sectionExpansion?.[groupKey] === true;
  const renderGroupEntry = (entry: ActivityGroupEntry): ReactNode => {
    const groupKey = groupKeyOf(entry.room.roomId);
    const memberNodes = entry.memberNodes;
    const expandedGroup = memberNodes.length > 0 && isGroupExpanded(groupKey);
    return (
      <GroupThreadTreeBranch
        key={groupKey}
        groupKey={groupKey}
        memberNodes={memberNodes}
        expanded={expandedGroup}
        rowKeyOf={(id) => `${groupKey}:${id}`}
        header={renderSlot("sidebar.workspaces.groups.row", {
          roomId: entry.room.roomId,
          rowKey: groupKey,
          placement: "recent",
          showHost: !singleRemoteHostScoped,
          memberExpand: {
            expanded: expandedGroup,
            hasMembers: memberNodes.length > 0,
            roving: true,
            onToggle: () => onToggleGroup(groupKey, !expandedGroup),
          },
        })}
        renderMemberRow={(node) => (
          <ActivityGroupMemberRow
            key={node.id}
            roomId={entry.room.roomId}
            rowKeyPrefix={groupKey}
            node={node}
            currentId={currentId}
            showHost={!singleRemoteHostScoped}
            onOpenMemberThread={onOpenMemberThread}
            onSessionRenameRequest={onSessionRenameRequest}
            renderSlot={renderSlot}
            useMovingSectionSessions={useMovingSectionSessions}
            t={t}
          />
        )}
      />
    );
  };
  const rowKeys =
    entries.length === 0
      ? ["empty:activity"]
      : entries.flatMap((entry) => {
          if (entry.kind === "session") return threadView.rowKeys([entry.node]);
          const groupKey = groupKeyOf(entry.room.roomId);
          if (!isGroupExpanded(groupKey) || entry.memberNodes.length === 0) {
            return [groupKey];
          }
          return [groupKey, ...threadView.rowKeys(entry.memberNodes, (id) => `${groupKey}:${id}`)];
        });

  return (
    <div className={clsx(browserCss.treeBody, browserCss.wide)}>
      <div className={css.toolbar} role="region" aria-label={t("activityView.label")}>
        <div className={css.titleGroup}>
          <span className={css.title}>{t("activityView.label")}</span>
          {totalUnread > 0 && (
            <span className={css.unreadMeta}>
              {t(
                totalUnread === 1
                  ? "activityView.unreadCount.one"
                  : "activityView.unreadCount.other",
                { n: totalUnread },
              )}
            </span>
          )}
        </div>
        <button
          type="button"
          className={css.markAllReadButton}
          disabled={totalUnread === 0}
          onClick={() => {
            if (unreadSessionIds.length > 0) onMarkAllRead(unreadSessionIds);
            if (unreadRoomIds.length > 0) onMarkGroupRoomsRead?.(unreadRoomIds);
          }}
        >
          {t("activityView.markAllRead")}
        </button>
      </div>
      <AnimatedRows
        className={clsx(browserCss.list, browserCss.flatList)}
        label={t("activityView.label")}
        rowKeys={rowKeys}
        ready={ready}
        resetKey={animationResetKey}
        scrollRef={scrollRef}
        onScroll={onScroll}
      >
        {entries.length === 0 ? (
          <div className={css.emptyState} data-row-key="empty:activity">
            <ActivityFilterIcon size={22} className={css.emptyIcon} />
            <div className={css.emptyTitle}>{t("activityView.empty")}</div>
            <button type="button" className={css.backButton} onClick={onExit}>
              {t("activityView.backToAll")}
            </button>
          </div>
        ) : (
          entries.map((entry) =>
            entry.kind === "session" ? (
              <ThreadTreeRows key={`session:${entry.node.id}`} roots={[entry.node]}>
                {(node) => (
                  <SessionNodeItem
                    key={node.id}
                    node={node}
                    showHost={!singleRemoteHostScoped}
                    currentId={currentId}
                    onOpen={onOpen}
                    onRenameRequest={onSessionRenameRequest}
                    renderSlot={renderSlot}
                    t={t}
                  />
                )}
              </ThreadTreeRows>
            ) : (
              renderGroupEntry(entry)
            ),
          )
        )}
      </AnimatedRows>
      <span className={browserCss.fade} />
    </div>
  );
}
