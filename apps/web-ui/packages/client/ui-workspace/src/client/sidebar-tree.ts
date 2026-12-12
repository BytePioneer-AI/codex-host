import type { SessionListState } from "@deepseek-ai/dsh-api-session-controller/client";
import type {
  WorkspaceThreadSection,
  WorkspaceView,
} from "@deepseek-ai/dsh-api-workspace-controller/types";
import type { SidebarGroupRoomItem } from "./contract/slots.ts";
import { emptyMask, type SidebarItemsSnapshot, type StashEntry } from "./sidebar-items.ts";
import type { SessionGroupBy } from "./stores.ts";
import {
  pendingSidebarSessions,
  type SessionNode,
  type SessionPendingInteractionStatus,
  type SessionStatuses,
} from "./tree.ts";
import {
  computeWorkspaceParents,
  resolveWorkspaceSectionOwners,
} from "./rows/workspace-sections.ts";

interface SidebarLayout {
  groupBy: SessionGroupBy;
  rooms: readonly SidebarGroupRoomItem[];
  sections: readonly WorkspaceThreadSection[];
  projects: readonly WorkspaceView[];
  pinnedWorkspaceIds: readonly string[];
  forest: readonly SessionNode[];
}

/** Mark paths, not a second tree: native rows retain their own ordering, folds and menus. */
export function stashSidebarView(
  snapshot: SidebarItemsSnapshot,
  layout: SidebarLayout,
  mode: "default" | "show" | "only",
  hiddenArchivedThreads?: ReadonlySet<string>,
): SidebarItemsSnapshot {
  const { stash } = snapshot;
  if (mode === "default" || !stash) return snapshot;
  if (mode === "show") return { ...snapshot, hidden: stash.other };
  const { keys, other } = stash;
  const keep = emptyMask();
  const recent = new Set<string>(),
    rooms = new Set<string>();
  const { groupBy, projects, sections } = layout;
  if (keys.thread.size) {
    const stack: SessionNode[] = [];
    for (const root of layout.forest) {
      if (!keys.thread.has(root.id) && !root.tree?.descendantIds.some((id) => keys.thread.has(id)))
        continue;
      if (!root.pinned) recent.add(root.id);
      stack.push(root);
      while (stack.length) {
        const node = stack.pop()!;
        keep.thread.add(node.id);
        for (const child of node.tree?.children ?? []) {
          if (
            keys.thread.has(child.id) ||
            child.tree?.descendantIds.some((id) => keys.thread.has(id))
          )
            stack.push(child);
        }
      }
    }
  }
  for (const section of sections) {
    if (keys.section.has(section.id)) keep.section.add(section.id);
    for (const id of section.threadIds) if (recent.delete(id)) keep.section.add(section.id);
  }
  if (groupBy !== "flat" && (keys.project.size || recent.size)) {
    const pinned = new Set(layout.pinnedWorkspaceIds);
    const { nativeSectionOf } = resolveWorkspaceSectionOwners(sections, pinned);
    const parents = computeWorkspaceParents(
      projects,
      groupBy === "workspace-tree",
      nativeSectionOf,
      pinned,
    );
    for (const project of projects) {
      let include = keys.project.has(project.workspaceId);
      // Only direct membership can claim a root; a linked descendant cannot move its parent.
      if (recent.size) for (const id of project.sessionIds) if (recent.delete(id)) include = true;
      if (!include) continue;
      let id: string = project.workspaceId;
      while (true) {
        keep.project.add(id);
        const parent = parents.get(id);
        if (!parent) break;
        id = parent;
      }
      const owner = nativeSectionOf.get(id);
      if (owner && !pinned.has(id)) keep.section.add(owner);
    }
  }
  for (const room of layout.rooms) {
    if (keys.group.has(room.roomId)) keep.group.add(room.roomId);
    if (groupBy !== "flat" && recent.size && room.memberThreadIds?.some((id) => recent.has(id))) {
      keep.group.add(room.roomId);
      rooms.add(room.roomId);
    }
  }
  const hidden = emptyMask();
  const omit = (kind: keyof typeof hidden, id: string) => {
    if (!keep[kind].has(id) || other[kind].has(id)) hidden[kind].add(id);
  };
  // Native member pruning promotes children. Mask only the projected tree, not
  // removed parents whose branches still contain those children in the catalog.
  for (const root of layout.forest) {
    omit("thread", root.id);
    for (const id of root.tree?.descendantIds ?? []) omit("thread", id);
  }
  for (const id of other.thread) hidden.thread.add(id);
  for (const { workspaceId } of projects) omit("project", workspaceId);
  for (const { roomId } of layout.rooms) omit("group", roomId);
  for (const { id } of sections) omit("section", id);
  const unplaced: StashEntry[] = [];
  for (const entry of stash.entries.values()) {
    const { kind, id } = entry.item;
    if (
      !keep[kind].has(id) &&
      !other[kind].has(id) &&
      !(kind === "thread" && hiddenArchivedThreads?.has(id))
    )
      unplaced.push(entry);
  }
  return { ...snapshot, hidden, only: { recent, rooms, unplaced } };
}

/** Requests on a member also appear on its stashed containers, without restoring anything. */
export function pendingStashItems(
  keys: SidebarItemsSnapshot["hidden"],
  list: SessionListState,
  statuses: SessionStatuses,
  { projects, sections, rooms }: Pick<SidebarLayout, "projects" | "sections" | "rooms">,
) {
  if (!statuses.size) return;
  const pending = pendingSidebarSessions(list, statuses);
  if (!pending.size) return;
  const result = new Map<string, SessionPendingInteractionStatus>();
  const memberReason = (ids: readonly string[] | undefined, source = pending) => {
    for (const id of ids ?? []) {
      const reason = source.get(id);
      if (reason) return reason;
    }
  };
  for (const id of keys.thread) {
    const reason = pending.get(id);
    if (reason) result.set(`thread:${id}`, reason);
  }
  if (keys.group.size)
    for (const room of rooms) {
      if (!keys.group.has(room.roomId)) continue;
      const reason = memberReason(room.memberThreadIds);
      if (reason) result.set(`group:${room.roomId}`, reason);
    }
  if (keys.project.size || keys.section.size) {
    const byProject = new Map<string, SessionPendingInteractionStatus>();
    for (const { workspaceId: id, sessionIds } of projects) {
      if (!keys.section.size && !keys.project.has(id)) continue;
      const reason = memberReason(sessionIds);
      if (!reason) continue;
      if (keys.section.size) byProject.set(id, reason);
      if (keys.project.has(id)) result.set(`project:${id}`, reason);
    }
    for (const section of sections) {
      if (!keys.section.has(section.id)) continue;
      const reason =
        memberReason(section.threadIds) ?? memberReason(section.workspaceIds, byProject);
      if (reason) result.set(`section:${section.id}`, reason);
    }
  }
  return result.size ? result : undefined;
}
