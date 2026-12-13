import { describe, expect, it } from "vitest";
import type { GroupMemberConfigSnapshot, GroupRoom } from "@codexhost/shared-contracts";
import type { SessionId } from "@deepseek-ai/dsh-api-session-controller/client";
import type {
  WorkspaceId,
  WorkspaceSnapshot,
} from "@deepseek-ai/dsh-api-workspace-controller/client";
import { groupsApi } from "../src/client/groups/api.ts";
import { isRemoteGroupPeerOffline, remoteSessionHostIdOf } from "../src/client/groups/derive.ts";
import { createRoomMemberConfigCache } from "../src/client/groups/member-config-cache.ts";

function makeRemoteSessionId(hostId: string, threadId: string): SessionId {
  const bytes = new TextEncoder().encode(JSON.stringify([hostId, threadId]));
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  const b64url = btoa(binary).replace(/\+/gu, "-").replace(/\//gu, "_").replace(/=+$/u, "");
  return `web-remote:${b64url}` as SessionId;
}

const REMOTE_HOST_ID = "remote-peer:dev-box";
const REMOTE_ROOM_ID = "remote:cmVtb3RlLXBlZXI6ZGV2LWJveCxyb29tLTE";

function makeRemoteRoom(overrides: Partial<GroupRoom> = {}): GroupRoom {
  return {
    roomId: REMOTE_ROOM_ID,
    title: "Remote Design Room",
    defaultCwd: "/remote/app",
    unmentionedPolicy: "none",
    allowAgentMentions: true,
    maxAgentHops: 10,
    rosterVersion: 1,
    humanEpoch: 0,
    relayPaused: false,
    pinned: false,
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:05:00.000Z",
    lastSeq: 1,
    memoryVersion: 0,
    members: [
      {
        memberId: "11111111-1111-4111-8111-111111111111",
        threadId: makeRemoteSessionId(REMOTE_HOST_ID, "existing-in-room"),
        handle: "alice",
        displayName: "Alice",
        harnessId: "codex",
        status: "active",
        joinedAtSeq: 0,
        lastDeliveredSeq: 1,
        lastRosterVersion: 1,
        lastMemoryVersion: 0,
        createdAt: "2026-12-01T00:00:00.000Z",
      },
    ],
    remote: {
      hostId: REMOTE_HOST_ID,
      displayName: "Dev Box",
      state: "connected",
    },
    ...overrides,
  };
}

describe("remote group chat add-member flow", () => {
  it("derives remote peer offline state and decodes remote session host IDs", () => {
    const onlineRoom = makeRemoteRoom();
    const offlineRoom = makeRemoteRoom({
      remote: { hostId: REMOTE_HOST_ID, displayName: "Dev Box", state: "offline" },
    });
    const connectedWs: WorkspaceSnapshot = {
      items: [
        {
          workspaceId: "remote-workspace:dev" as WorkspaceId,
          title: "App",
          path: "/remote/app",
          sessionIds: [],
          createdAt: "",
          updatedAt: "",
          remote: { hostId: REMOTE_HOST_ID, displayName: "Dev Box", state: "connected" },
        },
      ],
      archivedSessionIds: [],
      pinnedSessionIds: [],
      pinnedWorkspaceIds: [],
      sections: [],
      collapsedWorkspaceIds: [],
    };
    const disconnectedWs: WorkspaceSnapshot = {
      ...connectedWs,
      items: [
        {
          ...connectedWs.items[0]!,
          remote: { hostId: REMOTE_HOST_ID, displayName: "Dev Box", state: "disconnected" },
        },
      ],
    };

    expect(isRemoteGroupPeerOffline(onlineRoom, connectedWs)).toBe(false);
    expect(isRemoteGroupPeerOffline(offlineRoom, connectedWs)).toBe(true);
    expect(isRemoteGroupPeerOffline(onlineRoom, disconnectedWs)).toBe(true);

    const encoded = makeRemoteSessionId(REMOTE_HOST_ID, "thread-42");
    expect(remoteSessionHostIdOf(encoded)).toBe(REMOTE_HOST_ID);
    expect(remoteSessionHostIdOf("web-remote:draft-123")).toBeUndefined();
    expect(remoteSessionHostIdOf("local-thread-1")).toBeUndefined();
  });

  it("invalidates stale in-flight member-config-cache reads so newly added members appear immediately", async () => {
    let resolveFirst!: (val: { members: readonly GroupMemberConfigSnapshot[] }) => void;
    let calls = 0;
    const cache = createRoomMemberConfigCache(async () => {
      calls += 1;
      if (calls === 1) {
        return await new Promise((resolve) => {
          resolveFirst = resolve;
        });
      }
      return {
        members: [
          {
            memberId: "m-1",
            threadId: makeRemoteSessionId(REMOTE_HOST_ID, "t-1"),
            harnessId: "codex",
          },
          {
            memberId: "m-2",
            threadId: makeRemoteSessionId(REMOTE_HOST_ID, "t-2"),
            harnessId: "claude-code",
          },
        ],
      };
    });

    const firstInspect = cache.inspect(REMOTE_ROOM_ID);
    cache.invalidate(REMOTE_ROOM_ID);
    const secondInspect = cache.inspect(REMOTE_ROOM_ID);
    await secondInspect;

    // Resolve stale first inspect AFTER invalidation + fresh inspect: must not clobber m-2.
    resolveFirst({
      members: [
        {
          memberId: "m-1",
          threadId: makeRemoteSessionId(REMOTE_HOST_ID, "t-1"),
          harnessId: "codex",
        },
      ],
    });
    await firstInspect;

    const snap = cache.getSnapshot(REMOTE_ROOM_ID);
    expect(snap.status).toBe("ready");
    expect(Object.keys(snap.snapshots).sort()).toEqual(["m-1", "m-2"]);
    expect(groupsApi.loadModelCatalog).toBeTypeOf("function");
  });
});
