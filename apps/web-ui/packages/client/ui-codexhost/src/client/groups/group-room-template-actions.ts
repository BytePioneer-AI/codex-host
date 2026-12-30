/** Shared async entry points that copy a room into the create modal or open the save-as-template modal. */
import { canCopyGroupConfiguration } from "./derive.ts";
import {
  templateMemberConfigFromSnapshots,
  type TemplateMemberConfigMap,
} from "./group-templates.ts";
import { getRoomMemberConfigCache } from "./member-config-cache.ts";
import type { GroupStore } from "./store.ts";

let roomActionSeq = 0;

/** Invalidate in-flight room template actions whenever any modal is opened manually. */
export function bumpGroupRoomActionSeq(): void {
  roomActionSeq += 1;
}

export interface RoomTemplateActionResult {
  readonly opened: boolean;
  readonly memoryFailed: boolean;
  readonly configFailed: boolean;
}

async function readRoomMemory(
  store: GroupStore,
  roomId: string,
): Promise<{ readonly content: string; readonly failed: boolean }> {
  try {
    const result = await store.readMemory(roomId);
    return { content: result.content, failed: false };
  } catch {
    return { content: "", failed: true };
  }
}

async function readRoomMemberConfig(
  store: GroupStore,
  roomId: string,
): Promise<{ readonly config?: TemplateMemberConfigMap; readonly failed: boolean }> {
  try {
    const snapshot = await getRoomMemberConfigCache(store).inspect(roomId);
    if (snapshot.status !== "ready") {
      return { failed: true };
    }
    const hasMemberError = Object.values(snapshot.snapshots).some(
      (member) => typeof member.error === "string" && member.error.trim().length > 0,
    );
    return {
      config: templateMemberConfigFromSnapshots(snapshot.snapshots),
      failed: hasMemberError,
    };
  } catch {
    return { failed: true };
  }
}

/** Copy the room's configuration (with live model/thinking config and shared memory) into the create modal. */
export async function openCreateModalFromRoom(
  store: GroupStore,
  roomId: string,
): Promise<RoomTemplateActionResult> {
  const findRoom = () => store.store.getSnapshot().rooms.find((room) => room.roomId === roomId);
  const room = findRoom();
  if (!room || !canCopyGroupConfiguration(room)) {
    return { opened: false, memoryFailed: false, configFailed: false };
  }
  const seq = ++roomActionSeq;
  const [memory, config] = await Promise.all([
    readRoomMemory(store, roomId),
    readRoomMemberConfig(store, roomId),
  ]);
  if (roomActionSeq !== seq) {
    return { opened: false, memoryFailed: memory.failed, configFailed: config.failed };
  }
  const current = findRoom();
  if (!current || !canCopyGroupConfiguration(current)) {
    return { opened: false, memoryFailed: memory.failed, configFailed: config.failed };
  }
  store.openCreateModal(current, { initialMemory: memory.content, memberConfig: config.config });
  return { opened: true, memoryFailed: memory.failed, configFailed: config.failed };
}

/** Open the save-as-template modal after loading the room's current shared memory and member config. */
export async function openTemplateSaveFromRoom(
  store: GroupStore,
  roomId: string,
): Promise<RoomTemplateActionResult> {
  const findRoom = () => store.store.getSnapshot().rooms.find((room) => room.roomId === roomId);
  const room = findRoom();
  if (!room || !canCopyGroupConfiguration(room)) {
    return { opened: false, memoryFailed: false, configFailed: false };
  }
  const seq = ++roomActionSeq;
  const [memory, config] = await Promise.all([
    readRoomMemory(store, roomId),
    readRoomMemberConfig(store, roomId),
  ]);
  if (roomActionSeq !== seq) {
    return { opened: false, memoryFailed: memory.failed, configFailed: config.failed };
  }
  const current = findRoom();
  if (!current || !canCopyGroupConfiguration(current)) {
    return { opened: false, memoryFailed: memory.failed, configFailed: config.failed };
  }
  store.openTemplateSaveModal(roomId, memory.content, {
    memberConfig: config.config,
    configFailed: config.failed,
  });
  return { opened: true, memoryFailed: memory.failed, configFailed: config.failed };
}
