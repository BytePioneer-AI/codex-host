/** Member rows and the Threads they delegated, nested under one Group Chat row in Codex Desktop's native sidebar. */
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
import type { SessionStatusSnapshot } from "@deepseek-ai/dsh-client-ui-session/client";
import type { PropsLocale } from "@deepseek-ai/dsh-client-ui-slots";
import { StateDot, type StateDotState } from "@deepseek-ai/dsh-client-ui-primitives";
import type { GroupStore } from "../groups/store.ts";
import { deriveMemberRuntimeStatus } from "../groups/derive.ts";
import { MemberAvatar } from "../groups/GroupAvatarStack.tsx";
import { RoleHarnessIcon } from "../roles/RoleHarnessIcon.tsx";
import { type GroupsLocaleKey } from "../groups/locales.ts";
import {
  deriveRoomDelegatedThreads,
  type GroupDelegatedThreadItem,
  type GroupDelegatedThreadStatus,
} from "../groups/subsessions.ts";
import {
  buildDelegatedBranchTree,
  orderMemberDelegatedThreads,
  type DelegatedThreadBranch,
  type OrderedMemberDelegatedThreads,
  type SidebarGroupMember,
} from "./group-members.ts";
import css from "./DesktopSurfaces.module.css";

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

export const DesktopGroupMemberRows = memo(function DesktopGroupMemberRows({
  room,
  members,
  groupStore,
  sessionsList,
  sessionStatus,
  selectedThreadId,
  onCollapse,
  t,
}: {
  readonly room: GroupRoom;
  readonly members: readonly SidebarGroupMember[];
  readonly groupStore: Pick<GroupStore, "jumpToMemberThread">;
  readonly sessionsList: SnapshotSource<SessionListState>;
  readonly sessionStatus: SnapshotSource<SessionStatusSnapshot>;
  /** Active native Thread when it belongs to this group, else `null`. */
  readonly selectedThreadId: string | null;
  readonly onCollapse: () => void;
} & PropsLocale<"codexhostGroups">): ReactNode {
  const list = useSnapshot(sessionsList);
  const statuses = useSnapshot(sessionStatus);
  const [expandedHistory, setExpandedHistory] = useState<ReadonlySet<string>>(() => new Set());
  const delegatedByMember = useMemo(() => {
    const rawByMember = new Map<string, GroupDelegatedThreadItem[]>();
    for (const item of deriveRoomDelegatedThreads(room, list, statuses).items) {
      const items = rawByMember.get(item.memberId) ?? [];
      items.push(item);
      rawByMember.set(item.memberId, items);
    }
    const orderedByMember = new Map<string, OrderedMemberDelegatedThreads>();
    for (const [memberId, items] of rawByMember) {
      orderedByMember.set(memberId, orderMemberDelegatedThreads(items, list));
    }
    return orderedByMember;
  }, [room, list, statuses]);
  const collapseToGroup = (event: ReactKeyboardEvent<HTMLElement>): void => {
    event.preventDefault();
    event.stopPropagation();
    const group = event.currentTarget.closest("[data-group-members-of]")?.previousElementSibling;
    if (group instanceof HTMLElement) group.focus();
    onCollapse();
  };
  const openThread = (threadId: string): void => {
    groupStore.jumpToMemberThread(room.roomId, threadId);
  };
  const onActivate = (
    event: ReactKeyboardEvent<HTMLElement>,
    threadId: string,
    openable: boolean,
  ): void => {
    if (event.key === "ArrowLeft") {
      collapseToGroup(event);
      return;
    }
    if (event.key !== "Enter" && event.key !== " ") return;
    event.preventDefault();
    event.stopPropagation();
    if (openable) openThread(threadId);
  };
  // A remote room owns no local delegated Thread, so the rows below are always natively openable.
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
        tabIndex={0}
        aria-selected={selected}
        aria-label={item.title}
        title={t("row.delegatedTooltip", { title: item.title, name: item.displayName })}
        data-group-delegated-thread-id={item.threadId}
        data-thread-id={item.threadId}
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
    <div role="group" className={css.sidebarMembers} data-group-members-of={room.roomId}>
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
          delegatedByMember.get(member.memberId) ?? EMPTY_ORDERED_DELEGATED;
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
              tabIndex={openable ? 0 : -1}
              aria-selected={selected}
              aria-disabled={!openable}
              aria-label={member.displayName}
              title={
                openable
                  ? t("member.jumpTooltip", { name: member.displayName })
                  : t("member.openThreadRemoteUnsupported")
              }
              data-group-member-id={member.memberId}
              data-thread-id={member.threadId}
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
