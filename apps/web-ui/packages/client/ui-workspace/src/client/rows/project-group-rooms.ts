/**
 * Pure matching of Group Chat rooms into sidebar Project (Workspace) folders by normalized
 * host + `defaultCwd`, leaving projectless or unmatched rooms in the standalone Group Chats section.
 */
import { normalizeWorkspacePathKey } from "@deepseek-ai/dsh-util-workspace-path";
import type { WorkspaceId } from "@deepseek-ai/dsh-api-workspace-controller/client";
import type { SidebarGroupRoomItem } from "../contract/slots.ts";
import type { GroupNode } from "../tree.ts";
import { isRemoteFallbackWorkspace } from "./host-scope-filter.ts";

export interface PartitionedProjectGroupRooms {
  readonly byWorkspaceId: ReadonlyMap<WorkspaceId, readonly SidebarGroupRoomItem[]>;
  readonly unassigned: readonly SidebarGroupRoomItem[];
}

/**
 * Partition sidebar Group Chat rooms into those matching an existing Project (`hostId + cwd`)
 * and those that remain in the standalone Group Chats section.
 */
export function partitionProjectGroupRooms(
  groups: readonly GroupNode[],
  rooms: readonly SidebarGroupRoomItem[],
): PartitionedProjectGroupRooms {
  if (rooms.length === 0) {
    return { byWorkspaceId: new Map(), unassigned: [] };
  }
  const workspaceByKey = new Map<string, WorkspaceId>();
  for (const group of groups) {
    if (group.workspaceId === undefined || isRemoteFallbackWorkspace(group)) continue;
    const normalized = normalizeWorkspacePathKey(group.cwd);
    if (normalized === null) continue;
    const key = `${group.remote?.hostId ?? "local"}\0${normalized}`;
    if (!workspaceByKey.has(key)) {
      workspaceByKey.set(key, group.workspaceId);
    }
  }
  const byWorkspaceId = new Map<WorkspaceId, SidebarGroupRoomItem[]>();
  const unassigned: SidebarGroupRoomItem[] = [];
  for (const room of rooms) {
    const normalized = normalizeWorkspacePathKey(room.defaultCwd);
    const key = normalized === null ? null : `${room.remote?.hostId ?? "local"}\0${normalized}`;
    const workspaceId = key === null ? undefined : workspaceByKey.get(key);
    if (workspaceId !== undefined) {
      let bucket = byWorkspaceId.get(workspaceId);
      if (bucket === undefined) {
        bucket = [];
        byWorkspaceId.set(workspaceId, bucket);
      }
      bucket.push(room);
    } else {
      unassigned.push(room);
    }
  }
  return { byWorkspaceId, unassigned };
}
