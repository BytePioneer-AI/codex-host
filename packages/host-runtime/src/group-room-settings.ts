import {
  GROUP_MEMORY_MAX_BYTES,
  type GroupMember,
  type GroupRoom,
  type GroupsUpdateParams,
} from "@codexhost/shared-contracts";

/** Apply optional room-level settings patches without growing `group-room-host.ts`. */
export function applyGroupRoomOptionalSettings(
  room: GroupRoom,
  patch: Pick<GroupsUpdateParams, "memoryMaxBytes" | "lightweightMode" | "pinned" | "relayPaused">,
): void {
  if (patch.memoryMaxBytes !== undefined) {
    if (patch.memoryMaxBytes === GROUP_MEMORY_MAX_BYTES) delete room.memoryMaxBytes;
    else room.memoryMaxBytes = patch.memoryMaxBytes;
  }
  if (
    patch.lightweightMode !== undefined &&
    patch.lightweightMode !== (room.lightweightMode === true)
  ) {
    if (patch.lightweightMode) room.lightweightMode = true;
    else delete room.lightweightMode;
    // Members learn about the changed delivery rule from the refreshed leader-mode block.
    if (room.leaderMemberId !== undefined) room.rosterVersion++;
  }
  if (patch.pinned !== undefined) room.pinned = patch.pinned;
  if (patch.relayPaused !== undefined) room.relayPaused = patch.relayPaused;
}

/** Initial optional room-level settings persisted on room creation. */
export function initialGroupRoomOptionalSettings(
  input: Pick<GroupsUpdateParams, "memoryMaxBytes" | "lightweightMode">,
): Partial<Pick<GroupRoom, "memoryMaxBytes" | "lightweightMode">> {
  return {
    ...(input.memoryMaxBytes !== undefined && input.memoryMaxBytes !== GROUP_MEMORY_MAX_BYTES
      ? { memoryMaxBytes: input.memoryMaxBytes }
      : {}),
    ...(input.lightweightMode === true ? { lightweightMode: true } : {}),
  };
}

/** Captured before delivery filters: a blocked or silenced target was still addressed. */
export function lightweightRecipientMemberIds(
  room: Pick<GroupRoom, "lightweightMode" | "leaderMemberId">,
  targets: readonly Pick<GroupMember, "memberId">[],
): string[] | undefined {
  return room.lightweightMode === true && room.leaderMemberId !== undefined
    ? targets.map((m) => m.memberId)
    : undefined;
}
