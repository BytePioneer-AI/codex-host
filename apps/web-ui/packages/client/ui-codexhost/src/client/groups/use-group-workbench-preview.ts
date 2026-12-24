import { useCallback, useEffect, useId, useMemo, useState, useSyncExternalStore } from "react";
import type {
  GroupMember,
  GroupRoom,
  ThreadRoleSnapshot,
  WatchSetProgress,
} from "@codexhost/shared-contracts";
import { isEligibleWatchSetThread, type WatchSetsStore } from "../watch-sets/watch-sets-store.ts";
import { foldingLeaderId } from "./collaboration-folds.ts";
import { isDelegationActiveState, type GroupDelegationCardItem } from "./group-delegation-cards.ts";
import type { MemberPreviewControl } from "./GroupMemberPreview.tsx";
import type { GroupDelegatedThreadItem } from "./subsessions.ts";

export interface GroupPreviewTarget {
  readonly kind: "member" | "delegated";
  readonly key: string;
  readonly threadId: string;
  readonly hostId?: string | undefined;
  readonly displayName: string;
  readonly member?: GroupMember | undefined;
  readonly roleSnapshot?: ThreadRoleSnapshot | GroupMember["roleSnapshot"] | undefined;
  readonly harnessId?: string | undefined;
}

const EMPTY_WATCH_SETS: readonly WatchSetProgress[] = [];
const noopSubscribe = (): (() => void) => () => {};
const LIVE_TICK_INTERVAL_MS = 1_000;

interface StoredPreviewState {
  readonly roomId: string;
  readonly kind: "member" | "delegated";
  readonly memberId?: string | undefined;
  readonly threadId: string;
  readonly hostId?: string | undefined;
  readonly title?: string | undefined;
  readonly harnessId?: string | undefined;
  readonly roleSnapshot?: ThreadRoleSnapshot | GroupMember["roleSnapshot"] | undefined;
}

export function useGroupWorkbenchPreview({
  activeRoomId,
  room,
  isPanelActive,
  sessionsAvailable,
  watchSetsStore,
  delegatedItems,
}: {
  readonly activeRoomId: string | null;
  readonly room: GroupRoom | undefined;
  readonly isPanelActive: boolean;
  readonly sessionsAvailable: boolean;
  readonly watchSetsStore?: WatchSetsStore | undefined;
  readonly delegatedItems?: readonly GroupDelegatedThreadItem[] | undefined;
}): {
  readonly previewId: string;
  readonly previewTarget: GroupPreviewTarget | undefined;
  readonly previewControl: MemberPreviewControl | undefined;
  readonly previewDelegatedItem: ((item: GroupDelegationCardItem) => void) | undefined;
  readonly collapsePreview: () => void;
  readonly leaderWatchSets: readonly WatchSetProgress[];
  readonly delegationNowMs: number;
} {
  const previewId = useId();
  const [preview, setPreview] = useState<StoredPreviewState | null>(null);

  const previewTarget = useMemo<GroupPreviewTarget | undefined>(() => {
    if (!isPanelActive || !preview || preview.roomId !== activeRoomId) return undefined;
    if (preview.kind === "member") {
      const member = room?.members.find(
        (m) =>
          m.status !== "removed" &&
          m.memberId === preview.memberId &&
          m.threadId === preview.threadId,
      );
      if (!member) return undefined;
      return {
        kind: "member",
        key: `${preview.roomId}:member:${member.memberId}:${member.threadId}`,
        threadId: member.threadId,
        displayName: member.displayName,
        member,
      };
    }
    return {
      kind: "delegated",
      key: `${preview.roomId}:delegated:${preview.threadId}`,
      threadId: preview.threadId,
      ...(preview.hostId !== undefined ? { hostId: preview.hostId } : {}),
      displayName: preview.title ?? preview.threadId,
      ...(preview.harnessId !== undefined ? { harnessId: preview.harnessId } : {}),
      ...(preview.roleSnapshot !== undefined ? { roleSnapshot: preview.roleSnapshot } : {}),
    };
  }, [isPanelActive, preview, activeRoomId, room]);

  // A reset or handoff must never put the previous member's history under a new binding.
  useEffect(() => {
    if (preview && !previewTarget) setPreview(null);
  }, [preview, previewTarget]);

  const collapsePreview = useCallback(() => setPreview(null), []);

  const toggleMemberPreview = useCallback(
    (member: GroupMember) => {
      if (!activeRoomId) return;
      setPreview((prev) =>
        prev?.roomId === activeRoomId &&
        prev.kind === "member" &&
        prev.memberId === member.memberId &&
        prev.threadId === member.threadId
          ? null
          : {
              roomId: activeRoomId,
              kind: "member",
              memberId: member.memberId,
              threadId: member.threadId,
            },
      );
    },
    [activeRoomId],
  );

  const toggleDelegatedPreview = useCallback(
    (item: GroupDelegationCardItem) => {
      if (!activeRoomId) return;
      setPreview((prev) =>
        prev?.roomId === activeRoomId &&
        prev.kind === "delegated" &&
        prev.threadId === item.threadId
          ? null
          : {
              roomId: activeRoomId,
              kind: "delegated",
              threadId: item.threadId,
              hostId: item.hostId,
              title: item.title,
              harnessId: item.harnessId,
              roleSnapshot: item.roleSnapshot,
            },
      );
    },
    [activeRoomId],
  );

  const previewControl = useMemo<MemberPreviewControl | undefined>(
    () =>
      sessionsAvailable
        ? {
            panelId: previewId,
            memberId: previewTarget?.kind === "member" ? previewTarget.member?.memberId : undefined,
            threadId: previewTarget?.threadId,
            toggle: toggleMemberPreview,
            toggleDelegated: toggleDelegatedPreview,
          }
        : undefined,
    [sessionsAvailable, previewId, previewTarget, toggleMemberPreview, toggleDelegatedPreview],
  );

  // Subscribe to Host WatchSets for the local room leader when lightweight mode is enabled.
  const leaderThreadId = useMemo(() => {
    if (!room || room.remote !== undefined) return undefined;
    const leaderId = foldingLeaderId(room);
    if (leaderId === undefined) return undefined;
    const leader = room.members.find((m) => m.memberId === leaderId && m.status !== "removed");
    if (!leader || !isEligibleWatchSetThread(leader.threadId)) return undefined;
    return leader.threadId;
  }, [room]);

  useEffect(() => {
    if (!isPanelActive || !watchSetsStore || !leaderThreadId) return;
    watchSetsStore.ensureLoaded(leaderThreadId);
  }, [isPanelActive, watchSetsStore, leaderThreadId]);

  const subscribeWatchSets = useCallback(
    (listener: () => void) =>
      watchSetsStore && leaderThreadId
        ? watchSetsStore.subscribe(leaderThreadId, listener)
        : noopSubscribe(),
    [watchSetsStore, leaderThreadId],
  );
  const getWatchSetsSnapshot = useCallback(
    () =>
      watchSetsStore && leaderThreadId
        ? watchSetsStore.getSnapshot(leaderThreadId).watchSets
        : EMPTY_WATCH_SETS,
    [watchSetsStore, leaderThreadId],
  );
  const leaderWatchSets = useSyncExternalStore(
    subscribeWatchSets,
    getWatchSetsSnapshot,
    getWatchSetsSnapshot,
  );

  const leaderMemberId = useMemo(() => (room ? foldingLeaderId(room) : undefined), [room]);
  const hasRunningDelegation = useMemo(() => {
    const hasRunningWatchSet = leaderWatchSets.some(
      (ws) =>
        ws.deliveryState === "watching" ||
        ws.members.some((member) => isDelegationActiveState(member.state)),
    );
    if (hasRunningWatchSet) return true;
    if (leaderMemberId === undefined || delegatedItems === undefined) return false;
    return delegatedItems.some(
      (item) => item.memberId === leaderMemberId && item.depth === 1 && item.status === "running",
    );
  }, [leaderWatchSets, leaderMemberId, delegatedItems]);
  const [delegationNowMs, setDelegationNowMs] = useState(() => Date.now());
  useEffect(() => {
    if (!isPanelActive || !hasRunningDelegation) return;
    setDelegationNowMs(Date.now());
    const timer = window.setInterval(() => setDelegationNowMs(Date.now()), LIVE_TICK_INTERVAL_MS);
    return () => window.clearInterval(timer);
  }, [isPanelActive, hasRunningDelegation]);

  return {
    previewId,
    previewTarget,
    previewControl,
    previewDelegatedItem: sessionsAvailable ? toggleDelegatedPreview : undefined,
    collapsePreview,
    leaderWatchSets,
    delegationNowMs,
  };
}
