import assert from "node:assert/strict";
import { it } from "node:test";
import {
  GROUPS_COMPACT_MEMBER_METHOD,
  GROUPS_GET_METHOD,
  GROUPS_INSPECT_USAGE_METHOD,
  type GroupMember,
  type GroupRoom,
} from "@codexhost/shared-contracts";
import { WebGroups, remoteGroupRoomId } from "../src/groups.ts";
import { remoteSessionId } from "../src/remote-sessions.ts";
import { EventHub, RpcError, RpcRegistry } from "../src/transport.ts";

const ROOM_ID = "11111111-1111-4111-8111-111111111111";
const LOCAL_MEMBER_ID = "22222222-2222-4222-8222-222222222221";
const REMOTE_MEMBER_ID = "22222222-2222-4222-8222-222222222222";
const TIMESTAMP = "2026-12-13T00:00:00.000Z";

function makeMember(overrides: Partial<GroupMember> = {}): GroupMember {
  return {
    memberId: LOCAL_MEMBER_ID,
    threadId: "thread-local-1",
    handle: "lead",
    displayName: "Lead",
    harnessId: "codex",
    status: "active",
    joinedAtSeq: 0,
    lastDeliveredSeq: 0,
    lastRosterVersion: 1,
    lastMemoryVersion: 0,
    createdAt: TIMESTAMP,
    ...overrides,
  };
}

function makeRoom(members: GroupMember[]): GroupRoom {
  return {
    roomId: ROOM_ID,
    title: "Test Group",
    defaultCwd: "/repo/test",
    unmentionedPolicy: "none",
    allowAgentMentions: true,
    maxAgentHops: 10,
    lastSeq: 2,
    rosterVersion: 1,
    memoryVersion: 0,
    humanEpoch: 1,
    relayPaused: false,
    pinned: false,
    createdAt: TIMESTAMP,
    updatedAt: TIMESTAMP,
    members,
  };
}

it("WebGroups projects mixed-host member threadIds and remote metadata on usage inspect and compact", async () => {
  const hostRequests: Array<{ method: string; params: Record<string, unknown> }> = [];
  const localHost = {
    async request(method: string, params: Record<string, unknown>) {
      hostRequests.push({ method, params });
      if (method === GROUPS_INSPECT_USAGE_METHOD) {
        return {
          roomId: ROOM_ID,
          members: [
            {
              memberId: LOCAL_MEMBER_ID,
              threadId: "thread-local-1",
              harnessId: "codex",
              usage: {
                contextUsedTokens: 80_000,
                contextWindowTokens: 200_000,
                totalCostUsd: 1.25,
              },
              compactSupported: true,
              running: false,
            },
            {
              memberId: REMOTE_MEMBER_ID,
              threadId: "thread-remote-1",
              hostId: "remote-peer:peer-b",
              harnessId: "claude-code",
              usage: {
                contextUsedTokens: 160_000,
                contextWindowTokens: 200_000,
                totalCostUsd: 2.5,
              },
              compactSupported: true,
              running: false,
            },
          ],
        };
      }
      if (method === GROUPS_COMPACT_MEMBER_METHOD) {
        return {
          roomId: ROOM_ID,
          memberId: REMOTE_MEMBER_ID,
          threadId: "thread-remote-1",
          hostId: "remote-peer:peer-b",
          accepted: true,
          turnId: "compact-1",
        };
      }
      throw new Error(`Unexpected method ${method}`);
    },
  };

  const rpc = new RpcRegistry();
  const events = new EventHub();
  const groups = new WebGroups(localHost, events, {
    peers: () => [],
    peer: () => undefined,
    memberHost: (hostId) => ({
      hostId: hostId as `remote-peer:${string}`,
      displayName: "Peer B",
      state: "connected",
      online: true,
    }),
  });
  groups.register(rpc);

  const inspectedRes = await rpc.dispatch(GROUPS_INSPECT_USAGE_METHOD, {
    args: { roomId: ROOM_ID },
  });
  assert.equal(inspectedRes.ok, true, inspectedRes.ok ? undefined : inspectedRes.error.message);
  const inspected = inspectedRes.value as {
    roomId: string;
    members: Array<{
      memberId: string;
      threadId: string;
      remote?: { displayName: string; online?: boolean };
    }>;
  };
  assert.equal(inspected.roomId, ROOM_ID);
  assert.equal(inspected.members[0]?.threadId, "thread-local-1");
  assert.equal(
    inspected.members[1]?.threadId,
    remoteSessionId("remote-peer:peer-b", "thread-remote-1"),
  );
  assert.equal(inspected.members[1]?.remote?.displayName, "Peer B");

  const compactedRes = await rpc.dispatch(GROUPS_COMPACT_MEMBER_METHOD, {
    args: { roomId: ROOM_ID, memberId: REMOTE_MEMBER_ID },
  });
  assert.equal(compactedRes.ok, true, compactedRes.ok ? undefined : compactedRes.error.message);
  const compacted = compactedRes.value as {
    roomId: string;
    threadId: string;
    accepted: boolean;
    turnId?: string;
  };
  assert.equal(compacted.roomId, ROOM_ID);
  assert.equal(compacted.threadId, remoteSessionId("remote-peer:peer-b", "thread-remote-1"));
  assert.equal(compacted.accepted, true);
  assert.equal(compacted.turnId, "compact-1");
  groups.close();
});

it("WebGroups falls back cleanly for legacy remote Peers without group usage/compact RPCs", async () => {
  const peerRoom = makeRoom([
    makeMember({ memberId: LOCAL_MEMBER_ID, threadId: "t-codex", harnessId: "codex" }),
    makeMember({
      memberId: REMOTE_MEMBER_ID,
      threadId: "t-claude",
      handle: "claude",
      displayName: "Claude",
      harnessId: "claude-code",
    }),
  ]);
  const executed: Array<{ threadId: string; commandId: string }> = [];
  const peerHost = {
    async request(method: string, params: Record<string, unknown>) {
      if (method === GROUPS_INSPECT_USAGE_METHOD || method === GROUPS_COMPACT_MEMBER_METHOD) {
        throw new RpcError("rpc/method-not-found", "Unknown group room method");
      }
      if (method === GROUPS_GET_METHOD) {
        return { room: peerRoom, messages: [], hasMore: false };
      }
      if (method === "codexhost/thread/usage/inspect") {
        if (params.threadId === "t-codex") {
          return {
            threadId: "t-codex",
            usage: { contextUsedTokens: 100_000, contextWindowTokens: 200_000, totalCostUsd: 0.75 },
          };
        }
        return {
          threadId: "t-claude",
          usage: { contextUsedTokens: 180_000, contextWindowTokens: 200_000, totalCostUsd: 3.1 },
        };
      }
      if (method === "codexhost/thread/commands/inspect") {
        return {
          commands: [
            {
              id: "claude.compact",
              invocation: "/compact",
              label: "Compact",
              argumentMode: "text",
            },
          ],
        };
      }
      if (method === "codexhost/thread/command/execute") {
        executed.push({
          threadId: String(params.threadId),
          commandId: String(params.commandId),
        });
        return { accepted: true, turnId: "turn-legacy-compact" };
      }
      throw new Error(`Unexpected peer method ${method}`);
    },
  };

  const peer = {
    hostId: "remote-peer:legacy",
    displayName: "Legacy Peer",
    state: "connected",
    online: true,
    host: peerHost,
  };
  const rpc = new RpcRegistry();
  const events = new EventHub();
  const groups = new WebGroups(
    {
      async request() {
        throw new Error("should not call local host");
      },
    },
    events,
    {
      peers: () => [peer],
      peer: (id) => (id === peer.hostId ? peer : undefined),
    },
  );
  groups.register(rpc);

  const projectedRoomId = remoteGroupRoomId(peer.hostId, ROOM_ID);
  const inspectedRes = await rpc.dispatch(GROUPS_INSPECT_USAGE_METHOD, {
    args: { roomId: projectedRoomId },
  });
  assert.equal(inspectedRes.ok, true, inspectedRes.ok ? undefined : inspectedRes.error.message);
  const inspected = inspectedRes.value as {
    roomId: string;
    members: Array<{
      memberId: string;
      threadId: string;
      compactSupported?: boolean;
      usage: { totalCostUsd?: number } | null;
    }>;
  };

  assert.equal(inspected.roomId, projectedRoomId);
  assert.equal(inspected.members.length, 2);
  assert.equal(inspected.members[0]?.threadId, remoteSessionId(peer.hostId, "t-codex"));
  assert.equal(inspected.members[0]?.compactSupported, true);
  assert.equal(inspected.members[0]?.usage?.totalCostUsd, 0.75);
  assert.equal(inspected.members[1]?.threadId, remoteSessionId(peer.hostId, "t-claude"));
  assert.equal(inspected.members[1]?.compactSupported, true);
  assert.equal(inspected.members[1]?.usage?.totalCostUsd, 3.1);

  const compactedRes = await rpc.dispatch(GROUPS_COMPACT_MEMBER_METHOD, {
    args: { roomId: projectedRoomId, memberId: REMOTE_MEMBER_ID },
  });
  assert.equal(compactedRes.ok, true, compactedRes.ok ? undefined : compactedRes.error.message);
  const compacted = compactedRes.value as {
    roomId: string;
    threadId: string;
    accepted: boolean;
    turnId?: string;
  };

  assert.equal(compacted.roomId, projectedRoomId);
  assert.equal(compacted.threadId, remoteSessionId(peer.hostId, "t-claude"));
  assert.equal(compacted.accepted, true);
  assert.equal(compacted.turnId, "turn-legacy-compact");
  assert.deepEqual(executed, [{ threadId: "t-claude", commandId: "claude.compact" }]);
  groups.close();
});
