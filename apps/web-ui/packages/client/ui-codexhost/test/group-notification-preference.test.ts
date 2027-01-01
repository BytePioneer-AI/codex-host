import { afterEach, describe, expect, it, vi } from "vitest";
import type { GroupRoom } from "@codexhost/shared-contracts";
import type { SessionListState } from "@deepseek-ai/dsh-api-session-controller/client";
import type { SessionStatusSnapshot } from "@deepseek-ai/dsh-client-ui-session/client";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import {
  failedNotificationTracker,
  groupNotificationPreference,
  refreshGroupNotificationPreference,
  resetGroupNotificationPreferenceForTest,
  setGroupMemberNotificationsMuted,
} from "../src/client/group-notification-preference.ts";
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
