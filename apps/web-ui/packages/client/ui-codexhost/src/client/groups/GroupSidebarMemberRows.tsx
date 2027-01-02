/** Member rows and the Threads they delegated, nested under one Group Chat row in the sidebar. */
import {
  Fragment,
  memo,
  useCallback,
  useMemo,
  useState,
  useSyncExternalStore,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from "react";
import clsx from "clsx";
import type { GroupRoom } from "@codexhost/shared-contracts";
import type { SessionListState } from "@deepseek-ai/dsh-api-session-controller/client";
import type { WorkspaceSnapshot } from "@deepseek-ai/dsh-api-workspace-controller/client";
import type { SessionStatusSnapshot } from "@deepseek-ai/dsh-client-ui-session/client";
import type { PropsLocale } from "@deepseek-ai/dsh-client-ui-slots";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import {
  usePhoneSidebar,
  StateDot,
  type StateDotState,
} from "@deepseek-ai/dsh-client-ui-primitives";
import type { GroupStore } from "./store.ts";
import { deriveMemberRuntimeStatus, resolveMemberHost } from "./derive.ts";
import { MemberAvatar } from "./GroupAvatarStack.tsx";
import { RoleHarnessIcon } from "../roles/RoleHarnessIcon.tsx";
import { type GroupsLocaleKey } from "./locales.ts";
import {
  deriveRoomDelegatedThreads,
  type GroupDelegatedThreadItem,
  type GroupDelegatedThreadStatus,
} from "./subsessions.ts";
import {
  buildDelegatedBranchTree,
  orderMemberDelegatedThreads,
  type DelegatedThreadBranch,
  type OrderedMemberDelegatedThreads,
  type SidebarGroupMember,
} from "./group-members.ts";
import css from "./GroupSidebarMemberRows.module.css";

type SnapshotSource<T> = {
  subscribe(fn: () => void): () => void;
  getSnapshot(): T;
};

/** Subscribes a component to a `subscribe` / `getSnapshot` source such as a Desktop store. */
export function useSnapshot<T>(source: SnapshotSource<T>): T {
  const subscribe = useCallback((fn: () => void) => source.subscribe(fn), [source]);
  const getSnapshot = useCallback(() => source.getSnapshot(), [source]);
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

/** Inactive delegated Threads listed under a member before the rest fold into a toggle. */
const DELEGATED_HISTORY_LIMIT = 5;
const EMPTY_ORDERED_DELEGATED: OrderedMemberDelegatedThreads = { items: [], activeCount: 0 };

const DELEGATED_STATUS_LABEL_KEY: Record<
  Exclude<GroupDelegatedThreadStatus, "completed">,
  GroupsLocaleKey
> = {
  needsYou: "subsessions.status.needsYou",
  running: "subsessions.status.running",
  failed: "subsessions.status.failed",
};

const EMPTY_ARCHIVED_WORKSPACES: SnapshotSource<Pick<WorkspaceSnapshot, "archivedSessionIds">> = {
  subscribe: () => () => {},
  getSnapshot: () => ({ archivedSessionIds: [] as readonly SessionId[] }),
};

export const GroupSidebarMemberRows = memo(function GroupSidebarMemberRows({
  room,
  members,
  groupStore,
  sessionsList,
  sessionStatus,
  workspacesList,
  selectedThreadId,
  rowKey,
  onCollapse,
  t,
}: {
  readonly room: GroupRoom;
  readonly members: readonly SidebarGroupMember[];
  readonly groupStore: Pick<GroupStore, "jumpToMemberThread">;
  readonly sessionsList: SnapshotSource<SessionListState>;
  readonly sessionStatus: SnapshotSource<SessionStatusSnapshot>;
  readonly workspacesList?:
    SnapshotSource<Pick<WorkspaceSnapshot, "archivedSessionIds">> | undefined;
  /** Web supplies a placement-specific key for the sidebar's roving tab stop. */
  readonly rowKey?: string;
  readonly selectedThreadId: string | null;
  readonly onCollapse: () => void;
} & PropsLocale<"codexhostGroups">): ReactNode {
  const phoneSidebar = usePhoneSidebar();
  const list = useSnapshot(sessionsList);
  const statuses = useSnapshot(sessionStatus);
  const workspaces = useSnapshot(workspacesList ?? EMPTY_ARCHIVED_WORKSPACES);
  const [expandedHistory, setExpandedHistory] = useState<ReadonlySet<string>>(() => new Set());
  const delegatedByMember = useMemo(() => {
    const rawByMember = new Map<string, GroupDelegatedThreadItem[]>();
    for (const item of deriveRoomDelegatedThreads(
      room,
      list,
      statuses,
      workspaces.archivedSessionIds,
    ).items) {
      const items = rawByMember.get(item.memberId) ?? [];
      items.push(item);
      rawByMember.set(item.memberId, items);
    }
    const orderedByMember = new Map<string, OrderedMemberDelegatedThreads>();
    for (const [memberId, items] of rawByMember) {
      orderedByMember.set(memberId, orderMemberDelegatedThreads(items, list));
    }
    return orderedByMember;
  }, [room, list, statuses, workspaces.archivedSessionIds]);
  const collapseToGroup = (event: ReactKeyboardEvent<HTMLElement>): void => {
    event.preventDefault();
    event.stopPropagation();
    const group = event.currentTarget.closest("[data-group-members-of]")?.previousElementSibling;
    if (group instanceof HTMLElement) group.focus();
    onCollapse();
  };
  const openThread = (threadId: string): void => {
    const open = (): void => groupStore.jumpToMemberThread(room.roomId, threadId);
    if (phoneSidebar === null) open();
    else phoneSidebar.closeThen(open);
  };
  const onActivate = (
    event: ReactKeyboardEvent<HTMLElement>,
    threadId: string,
    openable: boolean,
  ): void => {
    if (
      event.nativeEvent.isComposing ||
      event.altKey ||
      event.ctrlKey ||
      event.metaKey ||
      event.shiftKey
    )
      return;
    if (event.key === "ArrowLeft") {
      collapseToGroup(event);
      return;
    }
    if (event.key !== "Enter" && event.key !== " ") return;
    event.preventDefault();
    event.stopPropagation();
    if (openable) openThread(threadId);
  };
  const delegatedRow = (item: GroupDelegatedThreadItem, level: number): ReactNode => {
    const selected = selectedThreadId === item.threadId;
    const statusLabel =
      item.status === "completed" ? null : t(DELEGATED_STATUS_LABEL_KEY[item.status]);
    const state: StateDotState =
      item.status === "needsYou" ? "warning" : item.status === "running" ? "ongoing" : "error";
    return (
      <div
        key={`delegated:${item.threadId}`}
        role="treeitem"
        tabIndex={rowKey ? -1 : 0}
        data-row-key={rowKey && `${rowKey}:delegated:${item.threadId}`}
        aria-selected={selected}
        aria-label={item.title}
        title={t("row.delegatedTooltip", { title: item.title, name: item.displayName })}
        data-group-delegated-thread-id={item.threadId}
        data-thread-id={rowKey ? undefined : item.threadId}
        data-depth={level > 1 ? 2 : 1}
        className={clsx(css.sidebarDelegatedRow, selected && css.selected)}
        onClick={() => openThread(item.threadId)}
        onKeyDown={(event) => onActivate(event, item.threadId, true)}
      >
        <RoleHarnessIcon
          harnessId={item.harnessId ?? item.member.harnessId}
          {...(room.remote !== undefined ? { hostId: room.remote.hostId } : {})}
        />
        <span className={css.sidebarDelegatedTitle}>{item.title}</span>
        {statusLabel !== null && (
          <span
            className={css.sidebarMemberStatus}
            data-group-status={state}
            title={statusLabel}
            aria-label={statusLabel}
          >
            <StateDot state={state} size={state === "ongoing" ? 16 : undefined} />
          </span>
        )}
      </div>
    );
  };
  // Two guide levels fit the narrow sidebar; deeper Threads share the second level.
  const MAX_DELEGATED_GUIDE_DEPTH = 2;
  const branchesAtLevel = (
    branches: readonly DelegatedThreadBranch[],
    level: number,
  ): readonly DelegatedThreadBranch[] => {
    if (level < MAX_DELEGATED_GUIDE_DEPTH) return branches;
    const flattened: DelegatedThreadBranch[] = [];
    const appendShallow = (branch: DelegatedThreadBranch): void => {
      flattened.push({ item: branch.item, children: [] });
      for (const child of branch.children) appendShallow(child);
    };
    for (const branch of branches) appendShallow(branch);
    return flattened;
  };
  const delegatedChildren = (
    branches: readonly DelegatedThreadBranch[],
    level: number,
  ): ReactNode => (
    <div className={css.sidebarDelegatedChildren} data-delegated-guide={level > 1 ? "nested" : ""}>
      {branchesAtLevel(branches, level).map((branch) => (
        <div key={`branch:${branch.item.threadId}`} className={css.sidebarDelegatedBranch}>
          {delegatedRow(branch.item, level)}
          {level < MAX_DELEGATED_GUIDE_DEPTH &&
            branch.children.length > 0 &&
            delegatedChildren(branch.children, level + 1)}
        </div>
      ))}
    </div>
  );
  return (
    <div
      role="group"
      className={clsx(css.sidebarMembers, rowKey && css.webMembers)}
      data-group-members-of={room.roomId}
    >
      {members.map(({ member, openable }) => {
        const runtime = deriveMemberRuntimeStatus(member, list, statuses);
        const selected = openable && selectedThreadId === member.threadId;
        const status: { state: StateDotState; label: string } | null =
          runtime.status === "needs-you"
            ? { state: "warning", label: t("member.status.needs-you") }
            : runtime.status === "running"
              ? { state: "ongoing", label: t("member.status.running") }
              : null;
        // Active subtrees stay above the fold; parents always precede nested descendants.
        const { items: delegated, activeCount } =
          (openable ? delegatedByMember.get(member.memberId) : undefined) ??
          EMPTY_ORDERED_DELEGATED;
        const showAllHistory =
          expandedHistory.has(member.memberId) ||
          delegated
            .slice(activeCount + DELEGATED_HISTORY_LIMIT)
            .some((item) => item.threadId === selectedThreadId);
        const visible = showAllHistory
          ? delegated
          : delegated.slice(0, activeCount + DELEGATED_HISTORY_LIMIT);
        const hiddenCount = delegated.length - visible.length;
        return (
          <Fragment key={member.memberId}>
            <div
              role="treeitem"
              tabIndex={openable && !rowKey ? 0 : -1}
              data-row-key={rowKey && openable ? `${rowKey}:member:${member.memberId}` : undefined}
              aria-selected={selected}
              aria-disabled={!openable}
              aria-label={member.displayName}
              title={
                openable
                  ? t("member.jumpTooltip", { name: member.displayName })
                  : t("member.openThreadRemoteUnsupported")
              }
              data-group-member-id={member.memberId}
              data-thread-id={rowKey ? undefined : member.threadId}
              className={clsx(css.sidebarMemberRow, selected && css.selected)}
              onClick={() => {
                if (openable) openThread(member.threadId);
              }}
              onKeyDown={(event) => onActivate(event, member.threadId, openable)}
            >
              <span className={css.sidebarMemberAvatar}>
                <MemberAvatar member={member} size={16} />
              </span>
              <span className={css.sidebarMemberName}>{member.displayName}</span>
              {rowKey && !openable && (
                <span className={css.sidebarMemberMuted}>
                  {t(resolveMemberHost(member, room).online ? "row.remote" : "queue.statusOffline")}
                </span>
              )}
              {runtime.status === "muted" && (
                <span className={css.sidebarMemberMuted}>{t("member.status.muted")}</span>
              )}
              {status !== null && (
                <span
                  className={css.sidebarMemberStatus}
                  data-group-status={status.state}
                  title={status.label}
                  aria-label={status.label}
                >
                  <StateDot
                    state={status.state}
                    size={status.state === "ongoing" ? 16 : undefined}
                  />
                </span>
              )}
            </div>
            {visible.length > 0 && delegatedChildren(buildDelegatedBranchTree(visible, list), 1)}
            {hiddenCount > 0 && (
              <button
                type="button"
                className={css.sidebarDelegatedToggle}
                tabIndex={rowKey ? -1 : 0}
                data-row-key={rowKey && `${rowKey}:more:${member.memberId}`}
                onClick={() => setExpandedHistory((prev) => new Set(prev).add(member.memberId))}
                onKeyDown={(event) => {
                  if (event.key === "ArrowLeft") collapseToGroup(event);
                }}
              >
                {t("row.moreDelegated", { count: hiddenCount })}
              </button>
            )}
          </Fragment>
        );
      })}
    </div>
  );
});
