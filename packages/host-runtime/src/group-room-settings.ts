import {
  GROUP_MEMORY_MAX_BYTES,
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
  if (patch.lightweightMode === true) room.lightweightMode = true;
  else if (patch.lightweightMode === false) delete room.lightweightMode;
  if (patch.pinned !== undefined) room.pinned = patch.pinned;
  if (patch.relayPaused !== undefined) room.relayPaused = patch.relayPaused;
}
