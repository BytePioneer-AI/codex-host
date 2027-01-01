import { afterEach, describe, expect, it, vi } from "vitest";
import type { GroupRoom } from "@codexhost/shared-contracts";
import type { SessionListState } from "@deepseek-ai/dsh-api-session-controller/client";
import type { SessionStatusSnapshot } from "@deepseek-ai/dsh-client-ui-session/client";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import { createSnapshotStore } from "@deepseek-ai/dsh-client-store";
import {
  failedNotificationTracker,
  groupNotificationPreference,
  refreshGroupNotificationPreference,
  resetGroupNotificationPreferenceForTest,
  setGroupMemberNotificationsMuted,
  shouldMuteShellGroupMemberNotification,
  watchFailedNotifications,
} from "../src/client/group-notification-preference.ts";
import { isGroupMemberSession } from "../src/client/groups/delegated-unread.ts";
import { isRoomRunning } from "../src/client/groups/notification-rooms.ts";
import { groupThreadTarget } from "../src/client/groups/subsessions.ts";

const mockCallCodexHostPreference = vi.fn();

vi.mock("../src/client/preferences-api.ts", () => ({
  callCodexHostPreference: (...args: unknown[]) => mockCallCodexHostPreference(...args),
}));

afterEach(() => {
  mockCallCodexHostPreference.mockReset();
  resetGroupNotificationPreferenceForTest();
});

describe("groupNotificationPreference race protection (#3441)", () => {
  it("ignores a stale in-flight refresh response after setGroupMemberNotificationsMuted saves a newer value", async () => {
    const staleGet = Promise.withResolvers<{ muteGroupMemberNotifications: boolean }>();
    mockCallCodexHostPreference.mockImplementation((kind: string) => {
      if (kind === "get") return staleGet.promise;
      return Promise.resolve({ ok: true });
    });

    const pendingRefresh = refreshGroupNotificationPreference();
    await setGroupMemberNotificationsMuted(true);
    expect(groupNotificationPreference.getSnapshot()).toEqual({
      muted: true,
      available: true,
    });

    // Stale GET resolving with old `false` must NOT overwrite the newly saved `true`.
    staleGet.resolve({ muteGroupMemberNotifications: false });
    await pendingRefresh;
    expect(groupNotificationPreference.getSnapshot()).toEqual({
      muted: true,
      available: true,
    });
  });

  it("tracks and clears unseen failed session and room notifications", () => {
    failedNotificationTracker.markSession("sess-1");
    failedNotificationTracker.markRoom("room-1");
    expect(failedNotificationTracker.hasSession("sess-1")).toBe(true);
    expect(failedNotificationTracker.hasRoom("room-1")).toBe(true);

    failedNotificationTracker.clearSessions(["sess-1"]);
    failedNotificationTracker.clearRooms(["room-1"]);
    expect(failedNotificationTracker.hasSession("sess-1")).toBe(false);
    expect(failedNotificationTracker.hasRoom("room-1")).toBe(false);
  });
});

function encodeRemoteSessionId(hostId: string, threadId: string): string {
  const bytes = new TextEncoder().encode(JSON.stringify([hostId, threadId]));
  const base64 = btoa(String.fromCharCode(...bytes))
    .replace(/\+/gu, "-")
    .replace(/\//gu, "_")
    .replace(/=+$/u, "");
  return `web-remote:${base64}`;
}

describe("isRoomRunning remote scoped member resolution (#3441)", () => {
  it("resolves cross-host member scoped thread IDs through groupThreadTarget", () => {
    const ownerHost = "remote-peer:owner-host";
    const peerHost = "remote-peer:worker-host";
    const rawScopedThreadId = encodeRemoteSessionId(ownerHost, `${peerHost}\0thread-worker`);
    const room = {
      roomId: encodeRemoteSessionId(ownerHost, "room-1"),
      title: "Cross-Host Room",
      updatedAt: "2027-01-01T00:00:00.000Z",
      remote: {
        hostId: ownerHost,
        displayName: "Owner",
        state: "connected",
        memberHostIds: {
          [peerHost]: peerHost,
        },
      },
      members: [
        {
          memberId: "m-1",
          handle: "worker",
          displayName: "Worker",
          threadId: rawScopedThreadId,
          status: "active",
        },
      ],
    } as unknown as GroupRoom;

    const resolved = groupThreadTarget(room, rawScopedThreadId);
    expect(resolved).toBeDefined();
    expect(resolved).not.toBe(rawScopedThreadId);

    const statuses: SessionStatusSnapshot = new Map([
      [
        resolved as SessionId,
        { running: true, pendingInteraction: undefined, completionUnread: false },
      ],
    ]);
    const emptyList = { byId: {} } as unknown as SessionListState;
    expect(isRoomRunning(room, emptyList, statuses)).toBe(true);

    const idleStatuses: SessionStatusSnapshot = new Map([
      [
        resolved as SessionId,
        { running: false, pendingInteraction: undefined, completionUnread: false },
      ],
    ]);
    expect(isRoomRunning(room, emptyList, idleStatuses)).toBe(false);
  });
});

describe("failed notification retry clearing & idle remote leader banner parity (#3441)", () => {
  it("clears failedNotificationTracker immediately when a background failed member retries without being opened", () => {
    const notifListeners = new Set<
      (msg: { kind: string; roomId?: string; sessionId?: string }) => void
    >();
    const sessionStatus = createSnapshotStore<
      ReadonlyMap<string, { readonly running: boolean | undefined }>
    >(new Map([["member-bg", { running: false }]]));
    const sessionsList = createSnapshotStore<{
      readonly byId: Readonly<
        Record<string, { readonly running?: boolean; readonly retainedBy: { mainView?: number } }>
      >;
    }>({
      byId: { "member-bg": { running: false, retainedBy: {} } },
    });
    const workspacesList = createSnapshotStore<{ readonly archivedSessionIds: readonly string[] }>({
      archivedSessionIds: [],
    });
    const rooms = createSnapshotStore<
      readonly { readonly roomId: string; readonly unread: boolean }[]
    >([]);

    const stop = watchFailedNotifications({
      onNotification: (listener) => {
        notifListeners.add(listener);
        return () => notifListeners.delete(listener);
      },
      uiSession: {
        sessionStatus,
        onCompletionsRead: () => () => {},
        onMainSessionVisible: () => () => {},
      },
      sessionsList,
      workspacesList,
      rooms,
      isViewingRoom: () => false,
      isMainViewCovered: () => false,
    });
    try {
      for (const listener of notifListeners) {
        listener({ kind: "error", sessionId: "member-bg" });
      }
      expect(failedNotificationTracker.hasSession("member-bg")).toBe(true);

      // Direct background retry transitions running false -> true: stale error state must clear!
      sessionStatus.set(new Map([["member-bg", { running: true }]]));
      expect(failedNotificationTracker.hasSession("member-bg")).toBe(false);
    } finally {
      stop();
    }
  });

  it("allows an idle remote leader completion banner in a local mixed room while muting active rooms and non-leaders", async () => {
    mockCallCodexHostPreference.mockResolvedValue({ ok: true });
    await setGroupMemberNotificationsMuted(true);
    const remoteLeaderId = encodeRemoteSessionId("remote-peer:p1", "thread-leader") as SessionId;
    const remoteWorkerId = encodeRemoteSessionId("remote-peer:p1", "thread-worker") as SessionId;
    const localWorkerId = "thread-local" as SessionId;
    const idleRoom = {
      roomId: "room-local-mixed",
      title: "Mixed Team",
      leaderMemberId: "m-leader",
      pendingWakes: [],
      steerTargets: [],
      members: [
        {
          memberId: "m-leader",
          hostId: "remote-peer:p1",
          threadId: remoteLeaderId,
          status: "active",
        },
        {
          memberId: "m-worker",
          hostId: "remote-peer:p1",
          threadId: remoteWorkerId,
          status: "active",
        },
        {
          memberId: "m-local",
          threadId: localWorkerId,
          status: "active",
        },
      ],
    } as unknown as GroupRoom;
    const list = { byId: {} } as unknown as SessionListState;
    const check = (id: string, allowIdle?: boolean) =>
      isGroupMemberSession(id as SessionId, [idleRoom], list, allowIdle);

    // Idle remote leader banner passes through (matching server group-sidebar-visibility).
    expect(
      shouldMuteShellGroupMemberNotification({ kind: "turn", sessionId: remoteLeaderId }, check),
    ).toBe(false);
    // Remote non-leader and local member banners remain muted.
    expect(
      shouldMuteShellGroupMemberNotification({ kind: "turn", sessionId: remoteWorkerId }, check),
    ).toBe(true);
    expect(
      shouldMuteShellGroupMemberNotification({ kind: "turn", sessionId: localWorkerId }, check),
    ).toBe(true);
    // Badge mode (allowIdle=false) still treats remote leader as a group member to avoid duplicate room+session badges.
    expect(isGroupMemberSession(remoteLeaderId, [idleRoom], list, false)).toBe(true);

    // While the room is active (pending wakes remain), remote leader banner is muted too.
    const activeRoom = {
      ...idleRoom,
      pendingWakes: [{ memberId: "m-worker" }],
    } as unknown as GroupRoom;
    expect(
      shouldMuteShellGroupMemberNotification({ kind: "turn", sessionId: remoteLeaderId }, (id, a) =>
        isGroupMemberSession(id as SessionId, [activeRoom], list, a),
      ),
    ).toBe(true);
  });
});
