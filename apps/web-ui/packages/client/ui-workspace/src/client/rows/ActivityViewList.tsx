/**
 * Sidebar Activity View list: renders pending, running, and unread sessions
 * (Session completions and Group Chat messages alike) with a compact header
 * bar for one-click "Mark all read".
 */
import clsx from "clsx";
import { ListFilter } from "lucide-react";
import { memo, useCallback, useEffect, useRef, useState, type ComponentProps, type ReactNode } from "react";
import type { PropsRenderSlots } from "@deepseek-ai/dsh-client-ui-slots";
import type { SessionListState } from "@deepseek-ai/dsh-api-session-controller/client";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import type {
  SessionOpenOptions,
  WorkspaceBrowserProps,
  SidebarGroupRoomItem,
} from "../contract/slots.ts";
import type { ActivityGroupEntry, ActivityViewProjection } from "../activity-view.ts";
import {
  activityNextRequestKindLocaleKey,
  selectOldestPendingUnderParent,
  shouldActivateNextRequest,
  type ActivityNextRequest,
} from "../activity-next-request.ts";
import type { SessionNode, SessionStatuses } from "../tree.ts";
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

/** Minimal descending filter icon aligned with sidebar toolbar glyphs. */
export function ActivityFilterIcon({
  size = 14,
  className,
}: {
  size?: number;
  className?: string;
}) {
  return <ListFilter size={size} strokeWidth={1.7} className={className} aria-hidden="true" />;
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
  /** Live session statuses (interaction keys / kinds) for Next request selection. */
  statuses: SessionStatuses;
  groupRooms: readonly SidebarGroupRoomItem[];
  sessions: SessionListState["byId"];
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

function nextRequestAria(
  candidate: ActivityNextRequest,
  parentTitle: string,
  t: WorkspaceBrowserProps["t"],
): string {
  const kind = t(`activityView.nextRequest.${activityNextRequestKindLocaleKey(candidate.kind)}`);
  if (candidate.hostDisplayName) {
    return t("activityView.nextRequest.ariaWithHost", {
      kind,
      owner: candidate.ownerLabel,
      host: candidate.hostDisplayName,
    });
  }
  if (candidate.parentId !== undefined && candidate.parentId !== candidate.sessionId) {
    return t("activityView.nextRequest.ariaWithParent", {
      kind,
      owner: candidate.ownerLabel,
      parent: parentTitle,
    });
  }
  return t("activityView.nextRequest.aria", { kind, owner: candidate.ownerLabel });
}

export function ActivityViewList({
  projection,
  groupRooms,
  sessions,
  statuses,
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
  const { rows, entries, unreadSessionIds, unreadCount, unreadRoomIds } = projection;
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

  const focusPending = useRef(false);
  const activityRoot = useRef<HTMLDivElement>(null);
  const returnFocus = () => {
    if (document.activeElement === document.body)
      activityRoot.current
        ?.querySelector<HTMLElement>("[role=region]")
        ?.focus({ preventScroll: true });
  };
  const [lastActivated, setLastActivated] = useState<
    | {
        readonly parentId: SessionId;
        readonly sessionId: SessionId;
        readonly interactionKey: string;
      }
    | undefined
  >(undefined);
  // Synchronous guard so held-Enter / rapid clicks cannot open twice before React state commits.
  const lastActivatedRef = useRef(lastActivated);
  lastActivatedRef.current = lastActivated;

  // Drop stale activation once the opened interaction is no longer pending under that parent.
  useEffect(() => {
    if (lastActivated === undefined) return;
    const parent = rows.find((row) => row.id === lastActivated.parentId);
    if (parent === undefined || currentId !== lastActivated.sessionId) {
      if (parent === undefined) returnFocus();
      setLastActivated(undefined);
      return;
    }
    const current = selectOldestPendingUnderParent(parent, statuses);
    if (current === undefined || shouldActivateNextRequest(lastActivated, parent.id, current)) {
      setLastActivated(undefined);
      returnFocus();
      return;
    }
    if (!focusPending.current) return;
    // Wait for the exact card, never focus its answer buttons or a replacement request.
    const focusCard = () => {
      const card = document.querySelector<HTMLElement>(
        '[data-pending-session="' +
          CSS.escape(current.sessionId) +
          '"][data-pending-key="' +
          CSS.escape(current.interactionKey) +
          '"]',
      );
      if (!card || card.getClientRects().length === 0) return false;
      focusPending.current = false;
      card.focus({ preventScroll: true });
      card.scrollIntoView({ block: "nearest" });
      return true;
    };
    if (focusCard()) return;
    const observer = new MutationObserver(() => {
      if (focusCard()) observer.disconnect();
    });
    observer.observe(document.body, { childList: true, subtree: true });
    const stop = () => {
      focusPending.current = false;
      observer.disconnect();
    };
    const timer = window.setTimeout(stop, 5000);
    document.addEventListener("pointerdown", stop, true);
    document.addEventListener("keydown", stop, true);
    return () => {
      window.clearTimeout(timer);
      observer.disconnect();
      document.removeEventListener("pointerdown", stop, true);
      document.removeEventListener("keydown", stop, true);
    };
  }, [lastActivated, rows, statuses, currentId]);

  const activateNextRequest = useCallback(
    (parent: SessionNode) => {
      const candidate = selectOldestPendingUnderParent(parent, statuses);
      if (!candidate || !shouldActivateNextRequest(lastActivatedRef.current, parent.id, candidate))
        return;
      const activated = {
        parentId: parent.id,
        sessionId: candidate.sessionId,
        interactionKey: candidate.interactionKey,
      };
      focusPending.current = true;
      lastActivatedRef.current = activated;
      setLastActivated(activated);
      onOpen(candidate.sessionId);
    },
    [onOpen, statuses],
  );

  return (
    <div ref={activityRoot} className={clsx(browserCss.treeBody, browserCss.wide)}>
      <div className={css.toolbar} role="region" tabIndex={-1} aria-label={t("activityView.label")}>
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
                {(node) => {
                  // Activity roots (and leaf parents without a tree) expose Next request;
                  // expanded descendants keep ordinary open behavior only.
                  const candidate =
                    node.tree?.parentId == null
                      ? selectOldestPendingUnderParent(node, statuses)
                      : undefined;
                  const parentTitle = node.title.trim().length > 0 ? node.title : node.id;
                  const room =
                    candidate &&
                    groupRooms.find(
                      (r) =>
                        r.members?.some((m) => m.threadId === candidate.sessionId) &&
                        !r.hiddenMemberThreadIds?.includes(candidate.sessionId),
                    );
                  const member = room?.members?.find((m) => m.threadId === candidate?.sessionId);
                  const nextRequest =
                    candidate === undefined
                      ? undefined
                      : {
                          kindLabel: t(
                            `activityView.nextRequest.${activityNextRequestKindLocaleKey(candidate.kind)}`,
                          ),
                          ariaLabel: [
                            nextRequestAria(candidate, parentTitle, t),
                            room?.title,
                            member?.displayName,
                            sessions[candidate.sessionId]?.projectionValues?.harnessIdentity?.name,
                            candidate.hostDisplayName ? undefined : t("activityView.nextRequest.local"),
                          ]
                            .filter(Boolean)
                            .join(" · "),
                          alreadyActivated: !shouldActivateNextRequest(
                            lastActivated,
                            node.id,
                            candidate,
                          ),
                          onActivate: () => {
                            activateNextRequest(node);
                          },
                        };
                  return (
                    <SessionNodeItem
                      key={node.id}
                      node={node}
                      showHost={!singleRemoteHostScoped}
                      currentId={currentId}
                      onOpen={onOpen}
                      onRenameRequest={onSessionRenameRequest}
                      nextRequestAction={nextRequest}
                      renderSlot={renderSlot}
                      t={t}
                    />
                  );
                }}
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
