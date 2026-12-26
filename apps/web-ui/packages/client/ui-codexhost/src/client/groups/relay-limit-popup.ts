/**
 * Pure state helpers and hook for the non-blocking compact relay-limit popup above the Group Chat composer.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { GroupMessage, GroupRoom } from "@codexhost/shared-contracts";
import {
  parseRelayLimitSystemNotice,
  type GroupRelayLimitNoticeInfo,
} from "./group-system-notice.ts";

export interface LatestRelayLimitNotice {
  readonly seq: number;
  readonly info: GroupRelayLimitNoticeInfo;
}

export interface ManualRelayLimitPopupState {
  readonly roomId: string;
  readonly seq: number | null;
  readonly info: GroupRelayLimitNoticeInfo | null;
}

export function relayLimitDismissKey(roomId: string, seq: number): string {
  return `${roomId}:${String(seq)}`;
}

export function findLatestRelayLimitNotice(
  messages: readonly Pick<
    GroupMessage,
    "seq" | "senderType" | "content" | "systemNotice" | "visibleToMemberIds"
  >[],
): LatestRelayLimitNotice | null {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i]!;
    if (
      msg.senderType === "user" &&
      (msg.visibleToMemberIds === undefined || msg.visibleToMemberIds.length === 0)
    ) {
      return null;
    }
    const info = parseRelayLimitSystemNotice(msg);
    if (info !== null) {
      return { seq: msg.seq, info };
    }
  }
  return null;
}

export function resolveActiveRelayLimitPopup(input: {
  readonly room: Pick<GroupRoom, "roomId" | "relayPaused"> | undefined;
  readonly latestNotice: LatestRelayLimitNotice | null;
  readonly dismissedKeys: ReadonlySet<string>;
  readonly manual: ManualRelayLimitPopupState | null;
}): {
  readonly open: boolean;
  readonly seq: number | null;
  readonly info: GroupRelayLimitNoticeInfo | null;
} {
  const { room, latestNotice, dismissedKeys, manual } = input;
  if (room === undefined) {
    return { open: false, seq: null, info: null };
  }
  if (manual !== null && manual.roomId === room.roomId) {
    return {
      open: true,
      seq: manual.seq ?? latestNotice?.seq ?? null,
      info: manual.info ?? latestNotice?.info ?? null,
    };
  }
  if (
    room.relayPaused === true &&
    latestNotice !== null &&
    !dismissedKeys.has(relayLimitDismissKey(room.roomId, latestNotice.seq))
  ) {
    return { open: true, seq: latestNotice.seq, info: latestNotice.info };
  }
  return { open: false, seq: null, info: null };
}

export interface GroupRelayLimitPopupController {
  readonly open: boolean;
  readonly notice: GroupRelayLimitNoticeInfo | null;
  readonly openForMessage: (msg: GroupMessage) => void;
  readonly dismiss: () => void;
  readonly dismissForRoom: (roomId: string) => void;
}

export function useGroupRelayLimitPopup(
  room: Pick<GroupRoom, "roomId" | "relayPaused"> | undefined,
  messages: readonly GroupMessage[],
): GroupRelayLimitPopupController {
  const [dismissedKeys, setDismissedKeys] = useState<ReadonlySet<string>>(() => new Set());
  const [manual, setManual] = useState<ManualRelayLimitPopupState | null>(null);

  const latestNotice = useMemo(() => findLatestRelayLimitNotice(messages), [messages]);
  const latestNoticeRef = useRef(latestNotice);
  latestNoticeRef.current = latestNotice;
  const roomIdRef = useRef(room?.roomId);
  roomIdRef.current = room?.roomId;
  const active = useMemo(
    () =>
      resolveActiveRelayLimitPopup({
        room,
        latestNotice,
        dismissedKeys,
        manual,
      }),
    [room, latestNotice, dismissedKeys, manual],
  );

  // Clear stale manual popup when switching away to another room.
  useEffect(() => {
    setManual((prev) => (prev !== null && prev.roomId !== room?.roomId ? null : prev));
  }, [room?.roomId]);

  const openForMessage = useCallback((msg: GroupMessage) => {
    const activeRoomId = roomIdRef.current;
    if (activeRoomId === undefined) return;
    const info = parseRelayLimitSystemNotice(msg);
    setManual({ roomId: activeRoomId, seq: msg.seq, info });
  }, []);

  const dismiss = useCallback(() => {
    setManual(null);
    const activeRoomId = roomIdRef.current;
    const latest = latestNoticeRef.current;
    if (activeRoomId === undefined || latest === null) return;
    const key = relayLimitDismissKey(activeRoomId, latest.seq);
    setDismissedKeys((prev) => {
      if (prev.has(key)) return prev;
      const next = new Set(prev);
      next.add(key);
      return next;
    });
  }, []);

  const dismissForRoom = useCallback((targetRoomId: string) => {
    setManual((prev) => (prev !== null && prev.roomId === targetRoomId ? null : prev));
    const latest = latestNoticeRef.current;
    if (roomIdRef.current === targetRoomId && latest !== null) {
      const key = relayLimitDismissKey(targetRoomId, latest.seq);
      setDismissedKeys((prev) => {
        if (prev.has(key)) return prev;
        const next = new Set(prev);
        next.add(key);
        return next;
      });
    }
  }, []);

  return useMemo(
    () => ({
      open: active.open,
      notice: active.info,
      openForMessage,
      dismiss,
      dismissForRoom,
    }),
    [active.info, active.open, dismiss, dismissForRoom, openForMessage],
  );
}
