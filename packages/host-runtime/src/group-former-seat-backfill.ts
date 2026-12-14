import { MAX_FORMER_THREAD_IDS_PER_SEAT, type GroupRoom } from "@codexhost/shared-contracts";
import type { GroupRoomStore } from "./group-room-host.js";

export const FORMER_SEAT_HISTORY_VERSION = 1;

function needsBackfill(room: GroupRoom): boolean {
  return (room.formerSeatHistoryVersion ?? 0) < FORMER_SEAT_HISTORY_VERSION;
}

export async function backfillFormerSeatThreads(
  store: GroupRoomStore,
  lock: <T>(roomId: string, work: () => Promise<T>) => Promise<T>,
  signal: AbortSignal,
  changed: (roomId: string) => void,
  diagnose: (error: unknown) => void,
): Promise<void> {
  if (signal.aborted) return;
  for (const roomId of await store.listGroupRoomIds()) {
    if (signal.aborted) return;
    try {
      const snapshot = await store.getGroupRoom(roomId);
      if (!snapshot || !needsBackfill(snapshot)) continue;
      const snapshotHostBySeat = new Map(snapshot.members.map((m) => [m.memberId, m.hostId]));
      const candidates = await store.readFormerGroupSeatThreads(snapshot, signal);
      await lock(roomId, async () => {
        const room = await store.getGroupRoom(roomId);
        if (signal.aborted || !room || !needsBackfill(room)) return;
        let added = false;
        for (const member of room.members) {
          if (
            !snapshotHostBySeat.has(member.memberId) ||
            snapshotHostBySeat.get(member.memberId) !== member.hostId
          ) {
            continue;
          }
          const live = member.formerThreadIds ?? [];
          const available = MAX_FORMER_THREAD_IDS_PER_SEAT - live.length;
          if (available <= 0) continue;
          const older = candidates
            .get(member.memberId)
            ?.filter((id) => id !== member.threadId && !live.includes(id))
            .slice(-available);
          if (!older?.length) continue;
          member.formerThreadIds = [...older, ...live];
          added = true;
        }
        room.formerSeatHistoryVersion = FORMER_SEAT_HISTORY_VERSION;
        // A migration does not count as room activity or change any delivery cursor.
        await store.saveGroupRoom(room);
        if (added && !signal.aborted) changed(roomId);
      });
    } catch (error) {
      if (signal.aborted) return;
      diagnose(`Could not backfill former seats in group ${roomId}: ${String(error)}`);
    }
  }
}
