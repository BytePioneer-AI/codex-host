import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { it } from "node:test";
import type { HostClientUpdate } from "@codexhost/desktop-control";
import {
  GROUPS_ADD_MEMBER_METHOD,
  GROUPS_CANCEL_WAKE_METHOD,
  GROUPS_CHANGED_EVENT,
  GROUPS_CREATE_METHOD,
  GROUPS_DELETE_METHOD,
  GROUPS_GET_METHOD,
  GROUPS_INSPECT_CWD_METHOD,
  GROUPS_INSPECT_MEMBER_CONFIG_METHOD,
  GROUPS_LIST_INTERACTIONS_METHOD,
  GROUPS_LIST_METHOD,
  GROUPS_POST_MESSAGE_METHOD,
  GROUPS_READ_MEMORY_METHOD,
  GROUPS_READ_MESSAGES_METHOD,
  GROUPS_REBIND_MEMBER_METHOD,
  GROUPS_REMOVE_MEMBER_METHOD,
  GROUPS_RESET_MEMBER_METHOD,
  GROUPS_RESET_MEMBERS_METHOD,
  GROUPS_RESPOND_INTERACTION_METHOD,
  GROUPS_STOP_METHOD,
  GROUPS_UPDATE_MEMBER_CONFIG_METHOD,
  GROUPS_UPDATE_MEMBER_METHOD,
  GROUPS_UPDATE_MEMORY_METHOD,
  GROUPS_UPDATE_METHOD,
  GROUP_MEMORY_HARD_MAX_BYTES,
  GROUP_MEMORY_MIN_BYTES,
  type GroupMember,
  type GroupMessage,
  type GroupRoom,
} from "@codexhost/shared-contracts";
import { DesktopChHostClient } from "../src/ch-host-client.ts";
import { ChInteractions } from "../src/ch-interactions.ts";
import { REMOTE_GROUPS_LIST_TIMEOUT_MS, WebGroups, remoteGroupRoomId } from "../src/groups.ts";
import { PeerChHostClient } from "../src/peer-ch-host-client.ts";
import { PeerHostClient } from "../src/peer-host-client.ts";
import { remoteSessionId } from "../src/remote-sessions.ts";
import { EventHub, RpcError, RpcRegistry, type StreamSink } from "../src/transport.ts";
import { FakeChHost, startFakeChDebugger } from "./support/ch-host.ts";

const ROOM_ID = "11111111-1111-4111-8111-111111111111";
const MEMBER_ID = "22222222-2222-4222-8222-222222222222";
const EPOCH = "44444444-4444-4444-8444-444444444444";
const TIMESTAMP = "2026-12-02T00:00:00.000Z";

const LEGACY_MEMBER: GroupMember = {
  memberId: MEMBER_ID,
  threadId: "thread-1",
  handle: "reviewer",
  displayName: "Reviewer",
  note: "Reviews diffs",
  roleSlug: "reviewer",
  harnessId: "fake",
  status: "active",
  joinedAtSeq: 0,
  lastDeliveredSeq: 0,
  lastRosterVersion: 1,
  lastMemoryVersion: 0,
  createdAt: TIMESTAMP,
};
const MEMBER: GroupMember = { ...LEGACY_MEMBER, formerThreadIds: [] };

const ROOM: GroupRoom = {
  roomId: ROOM_ID,
  title: "Architecture Room",
  defaultCwd: "/tmp/project",
  unmentionedPolicy: "none",
  allowAgentMentions: true,
  maxAgentHops: 5,
  lastSeq: 1,
  lastSpeakerMemberId: MEMBER_ID,
  rosterVersion: 1,
  memoryVersion: 0,
  humanEpoch: 1,
  relayPaused: false,
  pinned: false,
  createdAt: TIMESTAMP,
  updatedAt: TIMESTAMP,
  members: [MEMBER],
};

const MESSAGE: GroupMessage = {
  roomId: ROOM_ID,
  seq: 1,
  messageId: "msg-1",
  senderType: "user",
  content: "@reviewer please inspect",
  mentionedMemberIds: [MEMBER_ID],
  hopCount: 0,
  createdAt: TIMESTAMP,
};

const ALL_GROUP_METHODS = [
  GROUPS_LIST_METHOD,
  GROUPS_GET_METHOD,
  GROUPS_CREATE_METHOD,
  GROUPS_UPDATE_METHOD,
  GROUPS_STOP_METHOD,
  GROUPS_CANCEL_WAKE_METHOD,
  GROUPS_DELETE_METHOD,
  GROUPS_ADD_MEMBER_METHOD,
  GROUPS_UPDATE_MEMBER_METHOD,
  GROUPS_REMOVE_MEMBER_METHOD,
  GROUPS_REBIND_MEMBER_METHOD,
  GROUPS_RESET_MEMBER_METHOD,
  GROUPS_RESET_MEMBERS_METHOD,
  GROUPS_POST_MESSAGE_METHOD,
  GROUPS_READ_MESSAGES_METHOD,
  GROUPS_READ_MEMORY_METHOD,
  GROUPS_UPDATE_MEMORY_METHOD,
  GROUPS_INSPECT_CWD_METHOD,
] as const;
const RESET_ENTRY = { memberId: MEMBER_ID, displayName: "Reviewer" };
const BUSY_REASON = "Cannot reset this group member while a Turn is still running.";

it("proxies all Group Chat RPCs, validates schemas, and emits change events on writes", async () => {
  const forwarded: Array<{ method: string; params: Record<string, unknown> }> = [];
  const emitted: Array<{ event: string; args: unknown[] }> = [];
  const responses: Record<string, unknown> = {
    [GROUPS_LIST_METHOD]: { rooms: [ROOM] },
    [GROUPS_GET_METHOD]: { room: ROOM, messages: [MESSAGE], hasMore: false },
    [GROUPS_CREATE_METHOD]: { room: ROOM },
    [GROUPS_UPDATE_METHOD]: {
      room: {
        ...ROOM,
        title: "Updated Room",
        pinned: true,
        maxAgentHops: 20,
        relayHopLimit: 0,
        memoryMaxBytes: 16_384,
      },
    },
    [GROUPS_STOP_METHOD]: {
      room: { ...ROOM, relayPaused: true },
      clearedPendingMemberIds: [MEMBER_ID],
    },
    [GROUPS_CANCEL_WAKE_METHOD]: {
      room: ROOM,
      clearedPendingMemberIds: [MEMBER_ID],
    },
    [GROUPS_DELETE_METHOD]: { deleted: true },
    [GROUPS_ADD_MEMBER_METHOD]: { room: ROOM, member: MEMBER },
    [GROUPS_UPDATE_MEMBER_METHOD]: { room: ROOM, member: { ...MEMBER, status: "muted" } },
    [GROUPS_REMOVE_MEMBER_METHOD]: { room: ROOM },
    [GROUPS_REBIND_MEMBER_METHOD]: {
      room: { ...ROOM, members: [{ ...MEMBER, threadId: "thread-2" }] },
      member: { ...MEMBER, threadId: "thread-2" },
      previousThreadId: "thread-1",
      awakened: false,
    },
    [GROUPS_RESET_MEMBER_METHOD]: {
      room: { ...ROOM, members: [{ ...MEMBER, threadId: "thread-2" }] },
      member: { ...MEMBER, threadId: "thread-2", showInSidebar: false },
      previousThreadId: "thread-1",
    },
    [GROUPS_RESET_MEMBERS_METHOD]: {
      room: { ...ROOM, members: [{ ...MEMBER, threadId: "thread-2" }] },
      reset: [RESET_ENTRY],
      skipped: [{ ...RESET_ENTRY, reason: BUSY_REASON }],
      failed: [{ ...RESET_ENTRY, message: "Session file is corrupted" }],
    },
    [GROUPS_POST_MESSAGE_METHOD]: {
      room: ROOM,
      message: MESSAGE,
      awakenedMemberIds: [MEMBER_ID],
    },
    [GROUPS_READ_MESSAGES_METHOD]: { roomId: ROOM_ID, messages: [MESSAGE], totalSeq: 1 },
    [GROUPS_READ_MEMORY_METHOD]: {
      roomId: ROOM_ID,
      memoryVersion: 1,
      content: "# Decisions\nKeep contracts strict.",
      updatedAt: TIMESTAMP,
    },
    [GROUPS_UPDATE_MEMORY_METHOD]: {
      room: { ...ROOM, memoryVersion: 2 },
      memoryVersion: 2,
      content: "# Decisions\nUpdated.",
      updatedAt: TIMESTAMP,
    },
    [GROUPS_INSPECT_CWD_METHOD]: {
      isGitRepo: true,
      hasCommits: false,
      hasHeadCommit: false,
      autoInitGitSupported: true,
    },
  };
  const rpc = new RpcRegistry();
  const groups = new WebGroups(
    {
      request: async <T>(method: string, params: Record<string, unknown>) => {
        forwarded.push({ method, params });
        if (method === GROUPS_LIST_METHOD && params.includeThreads) {
          throw new RpcError("host/rejected", "Invalid Group Room request", { hostCode: -32602 });
        }
        return responses[method] as T;
      },
    },
    { emit: (event: string, ...args: unknown[]) => void emitted.push({ event, args }) },
  );
  groups.register(rpc);

  const cases: Array<{ method: string; args: Record<string, unknown>; writes: boolean }> = [
    { method: GROUPS_LIST_METHOD, args: {}, writes: false },
    { method: GROUPS_GET_METHOD, args: { roomId: ROOM_ID, limit: 20 }, writes: false },
    {
      method: GROUPS_CREATE_METHOD,
      args: {
        title: "Architecture Room",
        defaultCwd: "/tmp/project",
        members: [
          { kind: "role", roleSlug: "reviewer" },
          { kind: "harness", harnessId: "fake", handle: "coder" },
          { kind: "existing", threadId: "thread-2", includeRecentHistory: false },
        ],
      },
      writes: true,
    },
    {
      method: GROUPS_UPDATE_METHOD,
      args: {
        roomId: ROOM_ID,
        title: "Updated Room",
        pinned: true,
        relayPaused: false,
        maxAgentHops: 0,
        memoryMaxBytes: 16_384,
      },
      writes: true,
    },
    { method: GROUPS_STOP_METHOD, args: { roomId: ROOM_ID }, writes: true },
    {
      method: GROUPS_CANCEL_WAKE_METHOD,
      args: { roomId: ROOM_ID, memberIds: [MEMBER_ID] },
      writes: true,
    },
    { method: GROUPS_DELETE_METHOD, args: { roomId: ROOM_ID }, writes: true },
    {
      method: GROUPS_ADD_MEMBER_METHOD,
      args: { roomId: ROOM_ID, member: { kind: "harness", harnessId: "fake" } },
      writes: true,
    },
    {
      method: GROUPS_UPDATE_MEMBER_METHOD,
      args: { roomId: ROOM_ID, memberId: MEMBER_ID, status: "muted" },
      writes: true,
    },
    {
      method: GROUPS_REMOVE_MEMBER_METHOD,
      args: { roomId: ROOM_ID, memberId: MEMBER_ID },
      writes: true,
    },
    {
      method: GROUPS_REBIND_MEMBER_METHOD,
      args: { roomId: ROOM_ID, memberId: MEMBER_ID, threadId: "thread-2" },
      writes: true,
    },
    {
      method: GROUPS_RESET_MEMBER_METHOD,
      args: { roomId: ROOM_ID, memberId: MEMBER_ID },
      writes: true,
    },
    { method: GROUPS_RESET_MEMBERS_METHOD, args: { roomId: ROOM_ID }, writes: true },
    {
      method: GROUPS_POST_MESSAGE_METHOD,
      args: { roomId: ROOM_ID, content: "@reviewer please inspect", targetMemberIds: [MEMBER_ID] },
      writes: true,
    },
    {
      method: GROUPS_READ_MESSAGES_METHOD,
      args: { roomId: ROOM_ID, fromSeq: 1, limit: 50 },
      writes: false,
    },
    {
      method: GROUPS_READ_MEMORY_METHOD,
      args: { roomId: ROOM_ID },
      writes: false,
    },
    {
      method: GROUPS_UPDATE_MEMORY_METHOD,
      args: { roomId: ROOM_ID, content: "# Decisions\nUpdated.", expectedVersion: 1 },
      writes: true,
    },
    {
      method: GROUPS_INSPECT_CWD_METHOD,
      args: { cwd: "/tmp/project", roomId: ROOM_ID },
      writes: false,
    },
  ];

  let expectedEmits = 0;
  for (const entry of cases) {
    const result = await rpc.dispatch(entry.method, { args: entry.args });
    assert.ok(result.ok, result.ok ? undefined : `${entry.method}: ${result.error.message}`);
    assert.deepEqual(result.value, responses[entry.method]);
    if (entry.writes) {
      expectedEmits++;
      assert.deepEqual(emitted.at(-1), {
        event: GROUPS_CHANGED_EVENT,
        args: [{ roomId: ROOM_ID }],
      });
    }
    assert.equal(emitted.length, expectedEmits);
  }

  assert.deepEqual(
    forwarded.map(({ method }) => method),
    ALL_GROUP_METHODS,
  );
  assert.equal(forwarded.length, ALL_GROUP_METHODS.length);

  // Strict older Hosts reject the opt-in field but still serve ordinary memberships.
  const legacy = await rpc.dispatch(GROUPS_LIST_METHOD, { args: { includeThreads: true } });
  assert.ok(legacy.ok);
  assert.deepEqual(legacy.value, { rooms: [ROOM] });
});

it("rejects invalid Group Chat RPC params with groups/invalid before calling Host", async () => {
  const forwarded: Array<{ method: string; params: Record<string, unknown> }> = [];
  const emitted: string[] = [];
  const rpc = new RpcRegistry();
  new WebGroups(
    {
      request: async <T>(method: string, params: Record<string, unknown>) => {
        forwarded.push({ method, params });
        return {} as T;
      },
    },
    { emit: (event: string) => void emitted.push(event) },
  ).register(rpc);

  const invalidCases: Array<{ method: string; args: Record<string, unknown> }> = [
    { method: GROUPS_LIST_METHOD, args: { extra: true } },
    { method: GROUPS_GET_METHOD, args: { roomId: "not-a-uuid" } },
    { method: GROUPS_CREATE_METHOD, args: { defaultCwd: "   ", members: [] } },
    { method: GROUPS_UPDATE_METHOD, args: { roomId: ROOM_ID, maxAgentHops: 201 } },
    { method: GROUPS_STOP_METHOD, args: { roomId: "not-a-uuid" } },
    { method: GROUPS_CANCEL_WAKE_METHOD, args: { roomId: "not-a-uuid" } },
    {
      method: GROUPS_UPDATE_METHOD,
      args: { roomId: ROOM_ID, memoryMaxBytes: GROUP_MEMORY_MIN_BYTES - 1 },
    },
    {
      method: GROUPS_UPDATE_METHOD,
      args: { roomId: ROOM_ID, memoryMaxBytes: GROUP_MEMORY_HARD_MAX_BYTES + 1 },
    },
    { method: GROUPS_DELETE_METHOD, args: {} },
    {
      method: GROUPS_ADD_MEMBER_METHOD,
      args: {
        roomId: ROOM_ID,
        member: { kind: "harness", harnessId: "fake", handle: "Bad Handle" },
      },
    },
    {
      method: GROUPS_UPDATE_MEMBER_METHOD,
      args: { roomId: ROOM_ID, memberId: MEMBER_ID, status: "unknown" },
    },
    { method: GROUPS_REMOVE_MEMBER_METHOD, args: { roomId: ROOM_ID, memberId: "bad-id" } },
    {
      method: GROUPS_REBIND_MEMBER_METHOD,
      args: { roomId: ROOM_ID, memberId: MEMBER_ID, threadId: "   " },
    },
    // Session reset takes exactly the member identity; handle-only targets are CLI-only.
    { method: GROUPS_RESET_MEMBER_METHOD, args: { roomId: ROOM_ID } },
    {
      method: GROUPS_RESET_MEMBER_METHOD,
      args: { roomId: ROOM_ID, memberId: MEMBER_ID, memberHandle: "reviewer" },
    },
    { method: GROUPS_RESET_MEMBERS_METHOD, args: { roomId: "not-a-uuid" } },
    { method: GROUPS_POST_MESSAGE_METHOD, args: { roomId: ROOM_ID, content: "   " } },
    { method: GROUPS_READ_MESSAGES_METHOD, args: { roomId: ROOM_ID, limit: 0 } },
    { method: GROUPS_READ_MEMORY_METHOD, args: { roomId: "bad-room" } },
    {
      method: GROUPS_UPDATE_MEMORY_METHOD,
      args: { roomId: ROOM_ID, content: "x".repeat(GROUP_MEMORY_HARD_MAX_BYTES + 1) },
    },
    { method: GROUPS_INSPECT_CWD_METHOD, args: { cwd: "   " } },
  ];

  for (const entry of invalidCases) {
    const result = await rpc.dispatch(entry.method, { args: entry.args });
    assert.equal(result.ok, false, `expected ${entry.method} to fail`);
    if (!result.ok) {
      assert.equal(result.error.code, "groups/invalid");
      assert.equal(result.error.message, "Invalid Group Chat request.");
    }
  }
  assert.equal(forwarded.length, 0);
  assert.equal(emitted.length, 0);
});

it("fails when Host returns a malformed Group Chat result and does not emit a change event", async () => {
  const emitted: string[] = [];
  const rpc = new RpcRegistry();
  new WebGroups(
    {
      request: async <T>() => ({ room: { invalid: true } }) as T,
    },
    { emit: (event: string) => void emitted.push(event) },
  ).register(rpc);

  const result = await rpc.dispatch(GROUPS_CREATE_METHOD, {
    args: { defaultCwd: "/tmp/project", members: [] },
  });
  assert.equal(result.ok, false);
  assert.equal(emitted.length, 0);
});

it("bridges Host groups-changed and hello realtime events to EventHub and unsubscribes on close", () => {
  const events = new EventHub("/tmp/home");
  const pushed: unknown[] = [];
  const sink: StreamSink = {
    id: "events-1",
    closed: false,
    push(value) {
      pushed.push(value);
    },
    end() {},
    fail() {},
    onClose() {},
  };
  events.handler({}, sink);
  pushed.length = 0;

  let listener: ((event: HostClientUpdate) => void) | undefined;
  let unsubscribed = false;
  const groups = new WebGroups(
    {
      request: async () => {
        throw new Error("unexpected request");
      },
      realtime: {
        subscribe(fn) {
          listener = fn;
          return () => {
            unsubscribed = true;
          };
        },
      },
    },
    events,
  );

  assert.ok(listener);
  listener({
    type: "groups-changed",
    cursor: { epoch: EPOCH, sequence: 1 },
    roomId: ROOM_ID,
  });
  listener({
    type: "groups-changed",
    cursor: { epoch: EPOCH, sequence: 2 },
  });
  listener({
    type: "hello",
    version: 1,
    cursor: { epoch: EPOCH, sequence: 3 },
    reset: false,
  });
  listener({
    type: "projects-changed",
    cursor: { epoch: EPOCH, sequence: 4 },
  });
  listener({ type: "connection", online: true });

  assert.deepEqual(pushed, [
    { type: "emit", event: GROUPS_CHANGED_EVENT, args: [{ roomId: ROOM_ID }] },
    { type: "emit", event: GROUPS_CHANGED_EVENT, args: [] },
    { type: "emit", event: GROUPS_CHANGED_EVENT, args: [] },
  ]);

  groups.close();
  assert.equal(unsubscribed, true);
  listener({
    type: "groups-changed",
    cursor: { epoch: EPOCH, sequence: 5 },
    roomId: ROOM_ID,
  });
  assert.equal(pushed.length, 3);
});

for (const refresh of ["newer list", "newer room", "groups-changed", "hello"] as const) {
  it(`does not restore stale group visibility after ${refresh}`, async (t) => {
    const release = Promise.withResolvers<void>();
    let listener: ((event: HostClientUpdate) => void) | undefined;
    let current = ROOM;
    const groups = new WebGroups(
      {
        request: async <T>(method: string) => {
          if (method === GROUPS_GET_METHOD) {
            return { room: current, messages: [], hasMore: false } as T;
          }
          const room = current;
          if (room === ROOM) await release.promise;
          return { rooms: [room] } as T;
        },
        realtime: {
          subscribe(fn) {
            listener = fn;
            return () => {
              listener = undefined;
            };
          },
        },
      },
      new EventHub("/tmp/home"),
    );
    t.after(() => groups.close());
    const rpc = new RpcRegistry();
    groups.register(rpc);
    const pending =
      refresh === "hello"
        ? groups.ensureSidebarVisibility()
        : rpc.dispatch(GROUPS_LIST_METHOD, { args: { includeThreads: true } });
    current = { ...ROOM, members: [{ ...MEMBER, showInSidebar: false }] };
    const cursor = { epoch: EPOCH, sequence: 2 };
    assert.ok(listener);
    if (refresh === "newer list") {
      assert.ok((await rpc.dispatch(GROUPS_LIST_METHOD, {})).ok);
    } else if (refresh === "newer room") {
      assert.ok((await rpc.dispatch(GROUPS_GET_METHOD, { args: { roomId: ROOM_ID } })).ok);
    } else if (refresh === "hello") {
      listener({ type: "hello", version: 1, cursor, reset: false });
    } else {
      listener({ type: "groups-changed", cursor, roomId: ROOM_ID });
    }
    release.resolve();
    const result = await pending;
    if ("hiddenIds" in result) assert.ok(result.hiddenIds.has(MEMBER.threadId));
    else assert.ok(result.ok);
    assert.ok((await groups.ensureSidebarVisibility()).hiddenIds.has(MEMBER.threadId));
  });
}

for (const change of ["hidden", "deleted"] as const) {
  it(`keeps other rooms from a slow list after a GET reports a ${change} room`, async (t) => {
    const memberB = { ...MEMBER, threadId: "thread-2" };
    const roomB = {
      ...ROOM,
      roomId: "33333333-3333-4333-8333-333333333333",
      members: [memberB],
    };
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const groups = new WebGroups(
      {
        request: async <T>(method: string, params: Record<string, unknown>) => {
          if (method === GROUPS_GET_METHOD) {
            const room =
              change === "deleted"
                ? null
                : { ...ROOM, members: [{ ...MEMBER, showInSidebar: false }] };
            return { room, messages: [], hasMore: false } as T;
          }
          if (!params.includeThreads) return { rooms: [ROOM, roomB] } as T;
          started.resolve();
          await release.promise;
          return {
            rooms: [ROOM, { ...roomB, members: [{ ...memberB, showInSidebar: false }] }],
          } as T;
        },
      },
      new EventHub("/tmp/home"),
    );
    t.after(() => groups.close());
    const rpc = new RpcRegistry();
    groups.register(rpc);
    const initial = await groups.ensureSidebarVisibility();
    assert.deepEqual(initial.visibleIds, new Set([MEMBER.threadId, memberB.threadId]));

    const pending = rpc.dispatch(GROUPS_LIST_METHOD, { args: { includeThreads: true } });
    await started.promise;
    assert.ok((await rpc.dispatch(GROUPS_GET_METHOD, { args: { roomId: ROOM_ID } })).ok);
    release.resolve();
    assert.ok((await pending).ok);
    assert.deepEqual(await groups.ensureSidebarVisibility(), {
      hiddenIds: new Set(
        change === "deleted" ? [memberB.threadId] : [MEMBER.threadId, memberB.threadId],
      ),
      visibleIds: new Set(),
      mutedMemberIds: new Set(
        change === "deleted" ? [memberB.threadId] : [MEMBER.threadId, memberB.threadId],
      ),
    });

    assert.ok((await rpc.dispatch(GROUPS_LIST_METHOD, {})).ok);
    assert.deepEqual(groups.sidebarVisibility(), initial);
  });
}

for (const key of ["code", "jsonRpcCode"]) {
  it(`retries a legacy Desktop groups/list rejection reported via ${key}`, async (t) => {
    const host = new FakeChHost();
    let code = -32602;
    host.request = async <T>(method: string, params: Record<string, unknown>): Promise<T> => {
      host.requests.push({ method, params });
      if (params.includeThreads) throw Object.assign(new Error("Rejected"), { [key]: code });
      return { rooms: [ROOM] } as T;
    };
    const server = await startFakeChDebugger(host, { rpc: true });
    const client = new DesktopChHostClient(server.endpoint);
    const groups = new WebGroups(client, new EventHub("/tmp/home"));
    t.after(async () => {
      groups.close();
      client.close();
      await server.close();
    });
    const rpc = new RpcRegistry();
    groups.register(rpc);
    const list = () => rpc.dispatch(GROUPS_LIST_METHOD, { args: { includeThreads: true } });
    const result = await list();
    assert.ok(result.ok);
    assert.deepEqual(result.value, { rooms: [ROOM] });
    assert.deepEqual(
      host.requests.map(({ method, params }) => [method, Object.entries(params)]),
      [
        [GROUPS_LIST_METHOD, [["includeThreads", true]]],
        [GROUPS_LIST_METHOD, []],
      ],
    );

    code = -32000;
    assert.equal((await list()).ok, false);
    assert.equal(host.requests.length, 3);
  });
}

it("allows all 10 Group Chat RPC methods through DesktopChHostClient allowlist", async (t) => {
  const host = new FakeChHost();
  const baseRequest = host.request.bind(host);
  const groupSet = new Set<string>(ALL_GROUP_METHODS);
  host.request = async <T>(method: string, params: Record<string, unknown>): Promise<T> => {
    if (groupSet.has(method)) {
      host.requests.push({ method, params });
      return { ok: true } as T;
    }
    return baseRequest<T>(method, params);
  };
  const debuggerServer = await startFakeChDebugger(host);
  const client = new DesktopChHostClient(debuggerServer.endpoint);
  t.after(async () => {
    client.close();
    await debuggerServer.close();
  });

  for (const method of ALL_GROUP_METHODS) {
    const reply = await client.request<{ ok: boolean }>(method, { roomId: ROOM_ID });
    assert.deepEqual(reply, { ok: true });
  }
  assert.deepEqual(
    host.requests.map(({ method }) => method),
    ALL_GROUP_METHODS,
  );
});

it("aggregates online remote peer group rooms, routes remote RPCs, and projects IDs/events", async () => {
  const REMOTE_HOST_ID = "remote-peer:peer-home";
  const REMOTE_ROOM_ID = "33333333-3333-4333-8333-333333333333";
  const REMOTE_THREAD_ID = "remote-thread-1";
  const PROJECTED_ROOM_ID = remoteGroupRoomId(REMOTE_HOST_ID, REMOTE_ROOM_ID);
  const PROJECTED_THREAD_ID = remoteSessionId(REMOTE_HOST_ID, REMOTE_THREAD_ID);
  const formerThreadIds = ["shared-old", "remote-old"];

  const localThreads = {
    "shared-old": { harnessId: "pi", title: "Local draft", archived: true, status: "idle" },
  };
  const localRoom: GroupRoom = {
    ...ROOM,
    members: [{ ...MEMBER, formerThreadIds: ["shared-old", "local-old"] }],
  };
  const remoteRoom: GroupRoom = {
    ...ROOM,
    roomId: REMOTE_ROOM_ID,
    title: "Home Remote Group",
    updatedAt: "2026-12-03T00:00:00.000Z",
    members: [{ ...MEMBER, threadId: REMOTE_THREAD_ID, formerThreadIds, showInSidebar: false }],
  };
  const remoteMessage: GroupMessage = {
    ...MESSAGE,
    roomId: REMOTE_ROOM_ID,
    senderType: "agent",
    senderMemberId: MEMBER_ID,
    senderThreadId: REMOTE_THREAD_ID,
  };

  const localCalls: string[] = [];
  const remoteCalls: Array<{ method: string; params: Record<string, unknown> }> = [];
  const emitted: Array<{ event: string; args: unknown[] }> = [];
  let peerOnline = true;
  let remoteListener: ((event: { hostId: string; roomId?: string }) => void) | undefined;

  const peer = {
    hostId: REMOTE_HOST_ID,
    displayName: "home",
    state: "connected",
    color: "blue",
    get online() {
      return peerOnline;
    },
    filePreview: true,
    memberSidebarVisibility: true,
    sharedMemory: true,
    sharedMemoryMaxBytes: true,
    host: {
      request: async <T>(method: string, params: Record<string, unknown>) => {
        remoteCalls.push({ method, params });
        if (method === GROUPS_LIST_METHOD) {
          return {
            rooms: [remoteRoom],
            threads: { "shared-old": { ...localThreads["shared-old"], title: "Remote draft" } },
          } as T;
        }
        if (method === GROUPS_GET_METHOD) {
          return { room: remoteRoom, messages: [remoteMessage], hasMore: false } as T;
        }
        if (method === GROUPS_UPDATE_METHOD) {
          return {
            room: {
              ...remoteRoom,
              ...(typeof params.memoryMaxBytes === "number"
                ? { memoryMaxBytes: params.memoryMaxBytes }
                : {}),
            },
          } as T;
        }
        if (method === GROUPS_UPDATE_MEMBER_METHOD) {
          const updatedMember: GroupMember = {
            ...MEMBER,
            threadId: REMOTE_THREAD_ID,
            showInSidebar: Boolean(params.showInSidebar),
          };
          return {
            room: { ...remoteRoom, members: [updatedMember] },
            member: updatedMember,
          } as T;
        }
        if (method === GROUPS_POST_MESSAGE_METHOD) {
          return {
            room: remoteRoom,
            message: remoteMessage,
            awakenedMemberIds: [MEMBER_ID],
          } as T;
        }
        if (method === GROUPS_READ_MEMORY_METHOD) {
          return {
            roomId: REMOTE_ROOM_ID,
            memoryVersion: 1,
            content: "remote shared notes",
            updatedAt: TIMESTAMP,
          } as T;
        }
        if (method === GROUPS_UPDATE_MEMORY_METHOD) {
          return {
            room: { ...remoteRoom, memoryVersion: 2 },
            memoryVersion: 2,
            content: "updated remote notes",
            updatedAt: TIMESTAMP,
          } as T;
        }
        if (method === GROUPS_DELETE_METHOD) return { deleted: true } as T;
        throw new Error(`unexpected remote method ${method}`);
      },
    },
  };

  const failingPeer = {
    hostId: "remote-peer:peer-legacy",
    displayName: "legacy",
    state: "connected",
    online: true,
    host: {
      request: async () => {
        throw new Error("method unavailable");
      },
    },
  };

  const rpc = new RpcRegistry();
  const groups = new WebGroups(
    {
      request: async <T>(method: string, params: Record<string, unknown>) => {
        localCalls.push(method);
        if (method === GROUPS_LIST_METHOD) {
          return {
            rooms: [localRoom],
            ...(params.includeThreads ? { threads: localThreads } : {}),
          } as T;
        }
        throw new Error(`unexpected local method ${method}`);
      },
    },
    { emit: (event: string, ...args: unknown[]) => void emitted.push({ event, args }) },
    {
      peers: () => [peer, failingPeer],
      peer: (hostId) => (hostId === REMOTE_HOST_ID ? peer : undefined),
      subscribe: (listener) => {
        remoteListener = listener;
        return () => {
          remoteListener = undefined;
        };
      },
    },
  );
  groups.register(rpc);

  const listResult = await rpc.dispatch(GROUPS_LIST_METHOD, { args: { includeThreads: true } });
  assert.ok(listResult.ok);
  const listValue = listResult.value as {
    rooms: GroupRoom[];
    failedHostIds?: string[];
    threads?: typeof localThreads;
  };
  assert.deepEqual(listValue.threads, localThreads);
  const listed = listValue.rooms;
  assert.deepEqual(listValue.failedHostIds, ["remote-peer:peer-legacy"]);
  assert.equal(listed.length, 2);
  assert.equal(listed[0]?.roomId, PROJECTED_ROOM_ID);
  assert.equal(listed[0]?.members[0]?.threadId, PROJECTED_THREAD_ID);
  assert.deepEqual(
    listed[0]?.members[0]?.formerThreadIds,
    formerThreadIds.map((id) => remoteSessionId(REMOTE_HOST_ID, id)),
  );
  assert.deepEqual(groups.sidebarVisibility(), {
    hiddenIds: new Set([PROJECTED_THREAD_ID]),
    visibleIds: new Set([MEMBER.threadId]),
    mutedMemberIds: new Set([PROJECTED_THREAD_ID, MEMBER.threadId]),
  });
  assert.deepEqual(listed[0]?.remote, {
    hostId: REMOTE_HOST_ID,
    displayName: "home",
    state: "connected",
    color: "blue",
    filePreview: true,
    memberSidebarVisibility: true,
    sharedMemory: true,
    sharedMemoryMaxBytes: true,
  });
  assert.equal(listed[1]?.roomId, ROOM_ID);
  assert.equal(listed[1]?.remote, undefined);
  assert.deepEqual(listed[1]?.members[0]?.formerThreadIds, ["shared-old", "local-old"]);
  assert.deepEqual(localCalls, [GROUPS_LIST_METHOD]);
  assert.deepEqual(remoteCalls, [{ method: GROUPS_LIST_METHOD, params: {} }]);

  const updateMemoryMaxResult = await rpc.dispatch(GROUPS_UPDATE_METHOD, {
    args: { roomId: PROJECTED_ROOM_ID, memoryMaxBytes: 16_384 },
  });
  assert.ok(updateMemoryMaxResult.ok);
  assert.equal((updateMemoryMaxResult.value as { room: GroupRoom }).room.memoryMaxBytes, 16_384);
  assert.deepEqual(remoteCalls.at(-1), {
    method: GROUPS_UPDATE_METHOD,
    params: { roomId: REMOTE_ROOM_ID, memoryMaxBytes: 16_384 },
  });

  const getResult = await rpc.dispatch(GROUPS_GET_METHOD, {
    args: { roomId: PROJECTED_ROOM_ID, limit: 20 },
  });
  assert.ok(getResult.ok);
  assert.equal((getResult.value as { room: GroupRoom }).room.roomId, PROJECTED_ROOM_ID);
  assert.equal(
    (getResult.value as { messages: GroupMessage[] }).messages[0]?.senderThreadId,
    PROJECTED_THREAD_ID,
  );
  assert.deepEqual(remoteCalls.at(-1), {
    method: GROUPS_GET_METHOD,
    params: { roomId: REMOTE_ROOM_ID, limit: 20 },
  });

  const updateMemberResult = await rpc.dispatch(GROUPS_UPDATE_MEMBER_METHOD, {
    args: { roomId: PROJECTED_ROOM_ID, memberId: MEMBER_ID, showInSidebar: true },
  });
  assert.ok(updateMemberResult.ok);
  assert.deepEqual(remoteCalls.at(-1), {
    method: GROUPS_UPDATE_MEMBER_METHOD,
    params: { roomId: REMOTE_ROOM_ID, memberId: MEMBER_ID, showInSidebar: true },
  });
  assert.equal((updateMemberResult.value as { member: GroupMember }).member.showInSidebar, true);
  assert.equal(
    (updateMemberResult.value as { room: GroupRoom }).room.members[0]?.showInSidebar,
    true,
  );
  assert.deepEqual(groups.sidebarVisibility(), {
    hiddenIds: new Set(),
    visibleIds: new Set([MEMBER.threadId, PROJECTED_THREAD_ID]),
    mutedMemberIds: new Set([MEMBER.threadId, PROJECTED_THREAD_ID]),
  });

  // Verify remoteRoomsCache also captured showInSidebar: true so a subsequent timeout fallback does not revert it.
  let failRemoteListOnce = true;
  const origRemoteRequest = peer.host.request;
  peer.host.request = async <T>(method: string, params: Record<string, unknown>) => {
    if (method === GROUPS_LIST_METHOD && failRemoteListOnce) {
      failRemoteListOnce = false;
      throw new RpcError("remote/timeout", "Remote peer groups list timed out.");
    }
    return origRemoteRequest<T>(method, params);
  };
  const fallbackListResult = await rpc.dispatch(GROUPS_LIST_METHOD, { args: {} });
  peer.host.request = origRemoteRequest;
  assert.ok(fallbackListResult.ok);
  const fallbackRemoteRoom = (
    fallbackListResult.value as { rooms: GroupRoom[]; failedHostIds?: string[] }
  ).rooms.find((room) => room.roomId === PROJECTED_ROOM_ID);
  assert.equal(fallbackRemoteRoom?.members[0]?.showInSidebar, true);

  const postResult = await rpc.dispatch(GROUPS_POST_MESSAGE_METHOD, {
    args: { roomId: PROJECTED_ROOM_ID, content: "hello remote" },
  });
  assert.ok(postResult.ok);
  assert.deepEqual(emitted.at(-1), {
    event: GROUPS_CHANGED_EVENT,
    args: [{ roomId: PROJECTED_ROOM_ID }],
  });

  const remoteMemRead = await rpc.dispatch(GROUPS_READ_MEMORY_METHOD, {
    args: { roomId: PROJECTED_ROOM_ID },
  });
  assert.ok(remoteMemRead.ok);
  assert.deepEqual(remoteMemRead.value, {
    roomId: PROJECTED_ROOM_ID,
    memoryVersion: 1,
    content: "remote shared notes",
    updatedAt: TIMESTAMP,
  });
  assert.deepEqual(remoteCalls.at(-1), {
    method: GROUPS_READ_MEMORY_METHOD,
    params: { roomId: REMOTE_ROOM_ID },
  });

  const remoteMemUpdate = await rpc.dispatch(GROUPS_UPDATE_MEMORY_METHOD, {
    args: { roomId: PROJECTED_ROOM_ID, content: "updated remote notes", expectedVersion: 1 },
  });
  assert.ok(remoteMemUpdate.ok);
  assert.equal((remoteMemUpdate.value as { room: GroupRoom }).room.roomId, PROJECTED_ROOM_ID);
  assert.deepEqual(emitted.at(-1), {
    event: GROUPS_CHANGED_EVENT,
    args: [{ roomId: PROJECTED_ROOM_ID }],
  });

  remoteListener?.({ hostId: REMOTE_HOST_ID, roomId: REMOTE_ROOM_ID });
  assert.deepEqual(emitted.at(-1), {
    event: GROUPS_CHANGED_EVENT,
    args: [{ roomId: PROJECTED_ROOM_ID }],
  });

  peerOnline = false;
  const offlineResult = await rpc.dispatch(GROUPS_DELETE_METHOD, {
    args: { roomId: PROJECTED_ROOM_ID },
  });
  assert.equal(offlineResult.ok, false);
  if (!offlineResult.ok) {
    assert.equal(offlineResult.error.code, "remote/offline");
  }

  groups.close();
});

it("keeps pinned default member rooms compatible with v0.34.0 remote listing and surfaces update failures", async () => {
  const REMOTE_HOST_ID = "remote-peer:peer-pinned";
  const REMOTE_ROOM_ID = "55555555-5555-4555-8555-555555555555";
  const PROJECTED_ROOM_ID = remoteGroupRoomId(REMOTE_HOST_ID, REMOTE_ROOM_ID);
  const pinnedRemoteRoom: GroupRoom = {
    ...ROOM,
    members: [LEGACY_MEMBER],
    roomId: REMOTE_ROOM_ID,
    unmentionedPolicy: "none",
    unmentionedMemberId: MEMBER_ID,
  };
  const emitted: Array<{ event: string; args: unknown[] }> = [];
  let rejectUpdates = false;
  const peer = {
    hostId: REMOTE_HOST_ID,
    displayName: "pinned-peer",
    state: "connected",
    online: true,
    host: {
      request: async <T>(method: string) => {
        if (method === GROUPS_LIST_METHOD) return { rooms: [pinnedRemoteRoom] } as T;
        if (method === GROUPS_UPDATE_METHOD) {
          if (rejectUpdates) throw new Error("Invalid Group Room request");
          return { room: pinnedRemoteRoom } as T;
        }
        throw new Error(`unexpected remote method ${method}`);
      },
    },
  };
  const rpc = new RpcRegistry();
  const groups = new WebGroups(
    { request: async <T>() => ({ rooms: [] }) as T },
    { emit: (event: string, ...args: unknown[]) => void emitted.push({ event, args }) },
    {
      peers: () => [peer],
      peer: (hostId) => (hostId === REMOTE_HOST_ID ? peer : undefined),
    },
  );
  groups.register(rpc);

  const listResult = await rpc.dispatch(GROUPS_LIST_METHOD, { args: {} });
  assert.ok(listResult.ok);
  assert.equal(Object.hasOwn(listResult.value as object, "failedHostIds"), false);
  const [listedRoom] = (listResult.value as { rooms: GroupRoom[] }).rooms;
  assert.equal(listedRoom?.unmentionedPolicy, "none");
  assert.equal(listedRoom?.unmentionedMemberId, MEMBER_ID);
  assert.deepEqual(listedRoom?.members[0]?.formerThreadIds, []);

  rejectUpdates = true;
  const failedUpdate = await rpc.dispatch(GROUPS_UPDATE_METHOD, {
    args: { roomId: PROJECTED_ROOM_ID, unmentionedPolicy: "none", unmentionedMemberId: MEMBER_ID },
  });
  assert.equal(failedUpdate.ok, false);
  assert.equal(emitted.length, 0);

  groups.close();
});

it("blocks showInSidebar updates to legacy v0.34.0 remote peers without capability while allowing other member edits", async () => {
  const REMOTE_HOST_ID = "remote-peer:peer-v34";
  const REMOTE_ROOM_ID = "55555555-5555-4555-8555-555555555555";
  const REMOTE_THREAD_ID = "66666666-6666-4666-8666-666666666666";
  const PROJECTED_ROOM_ID = remoteGroupRoomId(REMOTE_HOST_ID, REMOTE_ROOM_ID);

  const remoteRoom: GroupRoom = {
    ...ROOM,
    roomId: REMOTE_ROOM_ID,
    members: [{ ...MEMBER, threadId: REMOTE_THREAD_ID }],
  };
  const remoteCalls: Array<{ method: string; params: Record<string, unknown> }> = [];
  const legacyPeer = {
    hostId: REMOTE_HOST_ID,
    displayName: "legacy-v34",
    state: "connected",
    online: true,
    host: {
      request: async <T>(method: string, params: Record<string, unknown>) => {
        remoteCalls.push({ method, params });
        if (method === GROUPS_LIST_METHOD) return { rooms: [remoteRoom] } as T;
        if (method === GROUPS_UPDATE_MEMBER_METHOD) {
          assert.equal(
            Object.hasOwn(params, "showInSidebar"),
            false,
            "legacy v0.34.0 peer must never receive showInSidebar",
          );
          const updatedMember: GroupMember = {
            ...MEMBER,
            threadId: REMOTE_THREAD_ID,
            displayName: String(params.displayName ?? MEMBER.displayName),
          };
          return {
            room: { ...remoteRoom, members: [updatedMember] },
            member: updatedMember,
          } as T;
        }
        throw new Error(`unexpected remote method ${method}`);
      },
    },
  };

  const rpc = new RpcRegistry();
  const groups = new WebGroups(
    {
      request: async <T>(method: string) => {
        if (method === GROUPS_LIST_METHOD) return { rooms: [] } as T;
        throw new Error(`unexpected local method ${method}`);
      },
    },
    { emit: () => {} },
    {
      peers: () => [legacyPeer],
      peer: (hostId) => (hostId === REMOTE_HOST_ID ? legacyPeer : undefined),
    },
  );
  groups.register(rpc);

  const listResult = await rpc.dispatch(GROUPS_LIST_METHOD, { args: {} });
  assert.ok(listResult.ok);
  const listed = (listResult.value as { rooms: GroupRoom[] }).rooms;
  assert.equal(listed[0]?.remote?.memberSidebarVisibility, undefined);
  assert.equal(listed[0]?.remote?.sharedMemory, undefined);
  assert.equal(listed[0]?.remote?.sharedMemoryMaxBytes, undefined);

  const blockedMemoryRead = await rpc.dispatch(GROUPS_READ_MEMORY_METHOD, {
    args: { roomId: PROJECTED_ROOM_ID },
  });
  assert.equal(blockedMemoryRead.ok, false);
  if (!blockedMemoryRead.ok) {
    assert.equal(blockedMemoryRead.error.code, "groups/unsupported");
  }
  const blockedMemoryUpdate = await rpc.dispatch(GROUPS_UPDATE_MEMORY_METHOD, {
    args: { roomId: PROJECTED_ROOM_ID, content: "legacy peer" },
  });
  assert.equal(blockedMemoryUpdate.ok, false);
  if (!blockedMemoryUpdate.ok) {
    assert.equal(blockedMemoryUpdate.error.code, "groups/unsupported");
  }
  assert.equal(
    remoteCalls.some(
      (call) =>
        call.method === GROUPS_READ_MEMORY_METHOD || call.method === GROUPS_UPDATE_MEMORY_METHOD,
    ),
    false,
  );

  const blocked = await rpc.dispatch(GROUPS_UPDATE_MEMBER_METHOD, {
    args: { roomId: PROJECTED_ROOM_ID, memberId: MEMBER_ID, showInSidebar: false },
  });
  assert.equal(blocked.ok, false);
  if (!blocked.ok) {
    assert.equal(blocked.error.code, "groups/unsupported");
  }
  assert.equal(
    remoteCalls.some((call) => call.method === GROUPS_UPDATE_MEMBER_METHOD),
    false,
  );

  const renameAllowed = await rpc.dispatch(GROUPS_UPDATE_MEMBER_METHOD, {
    args: { roomId: PROJECTED_ROOM_ID, memberId: MEMBER_ID, displayName: "Renamed" },
  });
  assert.ok(renameAllowed.ok);
  assert.deepEqual(remoteCalls.at(-1), {
    method: GROUPS_UPDATE_MEMBER_METHOD,
    params: { roomId: REMOTE_ROOM_ID, memberId: MEMBER_ID, displayName: "Renamed" },
  });
  assert.equal((renameAllowed.value as { member: GroupMember }).member.displayName, "Renamed");

  groups.close();
});

it("handles legacy remote peer strictObject rejection for replyWake: false and omits replyWake: true", async () => {
  const REMOTE_HOST_ID = "remote-peer:peer-v50";
  const REMOTE_ROOM_ID = "55555555-5555-4555-8555-555555555555";
  const REMOTE_THREAD_ID = "66666666-6666-4666-8666-666666666666";
  const PROJECTED_ROOM_ID = remoteGroupRoomId(REMOTE_HOST_ID, REMOTE_ROOM_ID);

  const remoteRoom: GroupRoom = {
    ...ROOM,
    roomId: REMOTE_ROOM_ID,
    members: [{ ...MEMBER, threadId: REMOTE_THREAD_ID }],
  };
  const remoteCalls: Array<{ method: string; params: Record<string, unknown> }> = [];
  const legacyPeer = {
    hostId: REMOTE_HOST_ID,
    displayName: "legacy-v50",
    state: "connected",
    online: true,
    host: {
      request: async <T>(method: string, params: Record<string, unknown>) => {
        remoteCalls.push({ method, params });
        if (method === GROUPS_POST_MESSAGE_METHOD) {
          if (Object.hasOwn(params, "replyWake")) {
            throw new RpcError(
              "host/rejected",
              'Invalid Group Room request: Unrecognized key: "replyWake"',
              { hostCode: -32602 },
            );
          }
          return {
            room: remoteRoom,
            message: {
              ...MESSAGE,
              roomId: REMOTE_ROOM_ID,
              seq: 2,
              messageId: "msg-2",
              content: String(params.content ?? ""),
              mentionedMemberIds: [],
              replyToSeq: typeof params.replyToSeq === "number" ? params.replyToSeq : undefined,
            },
            awakenedMemberIds: [],
          } as T;
        }
        throw new Error(`unexpected remote method ${method}`);
      },
    },
  };

  const rpc = new RpcRegistry();
  const groups = new WebGroups(
    {
      request: async <T>() => {
        throw new Error("unexpected local call");
      },
    },
    { emit: () => {} },
    {
      peers: () => [legacyPeer],
      peer: (hostId) => (hostId === REMOTE_HOST_ID ? legacyPeer : undefined),
    },
  );
  groups.register(rpc);

  const rejectedFalse = await rpc.dispatch(GROUPS_POST_MESSAGE_METHOD, {
    args: {
      roomId: PROJECTED_ROOM_ID,
      content: "quote only",
      replyToSeq: 1,
      replyWake: false,
    },
  });
  assert.equal(rejectedFalse.ok, false);
  if (!rejectedFalse.ok) {
    assert.equal(rejectedFalse.error.code, "groups/unsupported");
    assert.match(rejectedFalse.error.message, /legacy-v50.*replyWake/iu);
  }

  const allowedTrue = await rpc.dispatch(GROUPS_POST_MESSAGE_METHOD, {
    args: {
      roomId: PROJECTED_ROOM_ID,
      content: "wake normally",
      replyToSeq: 1,
      replyWake: true,
    },
  });
  assert.ok(allowedTrue.ok);
  assert.equal(Object.hasOwn(remoteCalls.at(-1)?.params ?? {}, "replyWake"), false);

  groups.close();
});

it("blocks memoryMaxBytes updates to v0.35.0/v0.35.1 remote peers advertising sharedMemory without groupSharedMemoryMaxBytes", async () => {
  const REMOTE_HOST_ID = "remote-peer:peer-v35";
  const REMOTE_ROOM_ID = "77777777-7777-4777-8777-777777777777";
  const REMOTE_THREAD_ID = "88888888-8888-4888-8888-888888888888";
  const PROJECTED_ROOM_ID = remoteGroupRoomId(REMOTE_HOST_ID, REMOTE_ROOM_ID);

  const remoteRoom: GroupRoom = {
    ...ROOM,
    roomId: REMOTE_ROOM_ID,
    members: [{ ...MEMBER, threadId: REMOTE_THREAD_ID }],
  };
  const remoteCalls: Array<{ method: string; params: Record<string, unknown> }> = [];
  const v35Peer = {
    hostId: REMOTE_HOST_ID,
    displayName: "peer-v35",
    state: "connected",
    online: true,
    sharedMemory: true,
    host: {
      request: async <T>(method: string, params: Record<string, unknown>) => {
        remoteCalls.push({ method, params });
        if (method === GROUPS_LIST_METHOD) return { rooms: [remoteRoom] } as T;
        if (method === GROUPS_UPDATE_METHOD) {
          assert.equal(
            Object.hasOwn(params, "memoryMaxBytes"),
            false,
            "v0.35.x peer strict schema must never receive memoryMaxBytes",
          );
          return {
            room: {
              ...remoteRoom,
              ...(typeof params.title === "string" ? { title: params.title } : {}),
            },
          } as T;
        }
        throw new Error(`unexpected remote method ${method}`);
      },
    },
  };

  const rpc = new RpcRegistry();
  const groups = new WebGroups(
    {
      request: async <T>(method: string) => {
        if (method === GROUPS_LIST_METHOD) return { rooms: [] } as T;
        throw new Error(`unexpected local method ${method}`);
      },
    },
    { emit: () => {} },
    {
      peers: () => [v35Peer],
      peer: (hostId) => (hostId === REMOTE_HOST_ID ? v35Peer : undefined),
    },
  );
  groups.register(rpc);

  const listResult = await rpc.dispatch(GROUPS_LIST_METHOD, { args: {} });
  assert.ok(listResult.ok);
  const listed = (listResult.value as { rooms: GroupRoom[] }).rooms;
  assert.equal(listed[0]?.remote?.sharedMemory, true);
  assert.equal(listed[0]?.remote?.sharedMemoryMaxBytes, undefined);

  const blocked = await rpc.dispatch(GROUPS_UPDATE_METHOD, {
    args: { roomId: PROJECTED_ROOM_ID, memoryMaxBytes: 16_384 },
  });
  assert.equal(blocked.ok, false);
  if (!blocked.ok) {
    assert.equal(blocked.error.code, "groups/unsupported");
  }
  assert.equal(
    remoteCalls.some((call) => call.method === GROUPS_UPDATE_METHOD),
    false,
  );

  const titleAllowed = await rpc.dispatch(GROUPS_UPDATE_METHOD, {
    args: { roomId: PROJECTED_ROOM_ID, title: "Renamed on v0.35" },
  });
  assert.ok(titleAllowed.ok);
  assert.deepEqual(remoteCalls.at(-1), {
    method: GROUPS_UPDATE_METHOD,
    params: { roomId: REMOTE_ROOM_ID, title: "Renamed on v0.35" },
  });
  assert.equal((titleAllowed.value as { room: GroupRoom }).room.title, "Renamed on v0.35");

  groups.close();
});

it("blocks avatar updates to remote peers without groupRoomAvatar capability and forwards them when supported", async () => {
  const LEGACY_HOST_ID = "remote-peer:peer-no-avatar";
  const MODERN_HOST_ID = "remote-peer:peer-with-avatar";
  const REMOTE_ROOM_ID = "77777777-7777-4777-8777-777777777777";
  const LEGACY_PROJECTED_ROOM_ID = remoteGroupRoomId(LEGACY_HOST_ID, REMOTE_ROOM_ID);
  const MODERN_PROJECTED_ROOM_ID = remoteGroupRoomId(MODERN_HOST_ID, REMOTE_ROOM_ID);

  const remoteRoom: GroupRoom = { ...ROOM, roomId: REMOTE_ROOM_ID };
  const legacyCalls: Array<{ method: string; params: Record<string, unknown> }> = [];
  const modernCalls: Array<{ method: string; params: Record<string, unknown> }> = [];

  const legacyPeer = {
    hostId: LEGACY_HOST_ID,
    displayName: "legacy-peer",
    state: "connected",
    online: true,
    host: {
      request: async <T>(method: string, params: Record<string, unknown>) => {
        legacyCalls.push({ method, params });
        if (method === GROUPS_LIST_METHOD) return { rooms: [remoteRoom] } as T;
        throw new Error(`unexpected legacy remote method ${method}`);
      },
    },
  };
  const modernPeer = {
    hostId: MODERN_HOST_ID,
    displayName: "modern-peer",
    state: "connected",
    online: true,
    roomAvatar: true,
    host: {
      request: async <T>(method: string, params: Record<string, unknown>) => {
        modernCalls.push({ method, params });
        if (method === GROUPS_LIST_METHOD) return { rooms: [remoteRoom] } as T;
        if (method === GROUPS_UPDATE_METHOD) {
          return {
            room: {
              ...remoteRoom,
              ...(params.avatar === null
                ? {}
                : params.avatar !== undefined
                  ? { avatar: params.avatar }
                  : {}),
            },
          } as T;
        }
        throw new Error(`unexpected modern remote method ${method}`);
      },
    },
  };

  const rpc = new RpcRegistry();
  const groups = new WebGroups(
    {
      request: async <T>(method: string) => {
        if (method === GROUPS_LIST_METHOD) return { rooms: [] } as T;
        throw new Error(`unexpected local method ${method}`);
      },
    },
    { emit: () => {} },
    {
      peers: () => [legacyPeer, modernPeer],
      peer: (hostId) =>
        hostId === LEGACY_HOST_ID ? legacyPeer : hostId === MODERN_HOST_ID ? modernPeer : undefined,
    },
  );
  groups.register(rpc);

  const listResult = await rpc.dispatch(GROUPS_LIST_METHOD, { args: {} });
  assert.ok(listResult.ok);
  const listed = (listResult.value as { rooms: GroupRoom[] }).rooms;
  const legacyRoom = listed.find((r) => r.remote?.hostId === LEGACY_HOST_ID);
  const modernRoom = listed.find((r) => r.remote?.hostId === MODERN_HOST_ID);
  assert.equal(legacyRoom?.remote?.roomAvatar, undefined);
  assert.equal(modernRoom?.remote?.roomAvatar, true);

  const blocked = await rpc.dispatch(GROUPS_UPDATE_METHOD, {
    args: { roomId: LEGACY_PROJECTED_ROOM_ID, avatar: "builtin:otter-core-dev" },
  });
  assert.equal(blocked.ok, false);
  if (!blocked.ok) {
    assert.equal(blocked.error.code, "groups/unsupported");
  }
  assert.equal(
    legacyCalls.some((call) => call.method === GROUPS_UPDATE_METHOD),
    false,
  );

  const allowed = await rpc.dispatch(GROUPS_UPDATE_METHOD, {
    args: { roomId: MODERN_PROJECTED_ROOM_ID, avatar: "builtin:studio-core-dev" },
  });
  assert.ok(allowed.ok);
  assert.deepEqual(modernCalls.at(-1), {
    method: GROUPS_UPDATE_METHOD,
    params: { roomId: REMOTE_ROOM_ID, avatar: "builtin:studio-core-dev" },
  });
  assert.equal((allowed.value as { room: GroupRoom }).room.avatar, "builtin:studio-core-dev");

  const customBlocked = await rpc.dispatch(GROUPS_UPDATE_METHOD, {
    args: { roomId: MODERN_PROJECTED_ROOM_ID, avatar: "custom:local-upload.webp" },
  });
  assert.equal(customBlocked.ok, false);
  if (!customBlocked.ok) {
    assert.equal(customBlocked.error.code, "groups/unsupported");
  }

  groups.close();
});

it("times out a hanging remote peer within the server list budget and returns healthy rooms with failedHostIds", async (t) => {
  assert.ok(
    REMOTE_GROUPS_LIST_TIMEOUT_MS < 15_000,
    "server remote list timeout must stay well below the browser 15s timeout",
  );

  const HANGING_HOST_ID = "remote-peer:peer-hanging";
  const HEALTHY_HOST_ID = "remote-peer:peer-healthy";
  const REMOTE_ROOM_ID = "77777777-7777-4777-8777-777777777777";
  const PROJECTED_HEALTHY_ROOM_ID = remoteGroupRoomId(HEALTHY_HOST_ID, REMOTE_ROOM_ID);
  const healthyRemoteRoom: GroupRoom = {
    ...ROOM,
    roomId: REMOTE_ROOM_ID,
    title: "Healthy Remote Group",
    updatedAt: "2026-12-03T00:00:00.000Z",
  };

  // Real hanging HTTP peer to verify timeoutMs flows through PeerChHostClient -> peerFetch abort.
  const token = "hanging-peer-secret";
  const epoch = randomUUID();
  let hangingRpcRequests = 0;
  let hangingRpcAborted = false;
  const hangingServer = createServer((req, res) => {
    if (req.headers.authorization !== `Bearer ${token}`) {
      res.writeHead(401).end();
      return;
    }
    const url = new URL(req.url ?? "/", "http://localhost");
    if (url.pathname === "/api/peer/v1/manifest") {
      res.setHeader("content-type", "application/json");
      res.end(
        JSON.stringify({
          version: "1.0.0",
          platform: "darwin",
          hostname: "hanging-peer",
          epoch,
          projects: [],
        }),
      );
      return;
    }
    if (url.pathname === "/api/ch/v1/rpc") {
      hangingRpcRequests += 1;
      req.on("close", () => {
        if (!res.writableEnded) hangingRpcAborted = true;
      });
      // Intentionally never respond to simulate a half-open Tailscale peer.
      return;
    }
    res.writeHead(404).end();
  });
  hangingServer.listen(0, "127.0.0.1");
  await once(hangingServer, "listening");
  const origin = `http://127.0.0.1:${(hangingServer.address() as { port: number }).port}`;

  const peerClient = new PeerHostClient(
    {
      peerId: "peer-hanging",
      name: "Hanging Peer",
      origin,
      token,
      enabled: true,
      createdAt: "now",
      updatedAt: "now",
    },
    () => {},
    { allowLoopback: true },
  );
  const peerHost = new PeerChHostClient(peerClient.chTransport());
  t.after(() => {
    peerHost.close();
    peerClient.close();
    hangingServer.closeAllConnections();
    hangingServer.close();
  });
  await peerClient.probe();

  let observedTimeoutMs: number | undefined;
  const healthyPeer = {
    hostId: HEALTHY_HOST_ID,
    displayName: "healthy",
    state: "connected",
    online: true,
    host: {
      request: async <T>(method: string, _params: Record<string, unknown>, timeoutMs?: number) => {
        observedTimeoutMs = timeoutMs;
        if (method === GROUPS_LIST_METHOD) return { rooms: [healthyRemoteRoom] } as T;
        throw new Error(`unexpected remote method ${method}`);
      },
    },
  };
  const hangingPeer = {
    hostId: HANGING_HOST_ID,
    displayName: "hanging",
    state: "connected",
    online: true,
    host: peerHost,
  };

  const budgetMs = 80;
  const rpc = new RpcRegistry();
  const groups = new WebGroups(
    {
      request: async <T>(method: string) => {
        if (method === GROUPS_LIST_METHOD) return { rooms: [ROOM] } as T;
        throw new Error(`unexpected local method ${method}`);
      },
    },
    { emit: () => {} },
    {
      peers: () => [hangingPeer, healthyPeer],
      peer: (hostId) =>
        hostId === HANGING_HOST_ID
          ? hangingPeer
          : hostId === HEALTHY_HOST_ID
            ? healthyPeer
            : undefined,
    },
    { remoteListTimeoutMs: budgetMs },
  );
  groups.register(rpc);

  const startedAt = Date.now();
  const listResult = await rpc.dispatch(GROUPS_LIST_METHOD, { args: {} });
  const elapsedMs = Date.now() - startedAt;

  assert.ok(listResult.ok);
  assert.ok(
    elapsedMs < 2_000,
    `expected hanging remote peer to fail fast within server budget, took ${String(elapsedMs)}ms`,
  );
  assert.equal(observedTimeoutMs, budgetMs);
  assert.equal(hangingRpcRequests, 1);

  const value = listResult.value as { rooms: GroupRoom[]; failedHostIds?: string[] };
  assert.deepEqual(value.failedHostIds, [HANGING_HOST_ID]);
  assert.deepEqual(
    value.rooms.map((room) => room.roomId),
    [PROJECTED_HEALTHY_ROOM_ID, ROOM_ID],
  );

  // Give the server socket a brief tick to observe client abort cleanup.
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(hangingRpcAborted, true);

  groups.close();
});

it("retains cached remote rooms across transient failures, clears on offline/delete, and ignores unsupported legacy peers", async () => {
  const FLAKY_HOST_ID = "remote-peer:peer-flaky";
  const LEGACY_HOST_ID = "remote-peer:peer-no-groups";
  const REMOTE_ROOM_A = "77777777-7777-4777-8777-777777777771";
  const REMOTE_ROOM_B = "77777777-7777-4777-8777-777777777772";
  const PROJECTED_A = remoteGroupRoomId(FLAKY_HOST_ID, REMOTE_ROOM_A);
  const PROJECTED_B = remoteGroupRoomId(FLAKY_HOST_ID, REMOTE_ROOM_B);

  let flakyOnline = true;
  let flakyShouldFail = false;
  let remoteRooms: GroupRoom[] = [
    { ...ROOM, roomId: REMOTE_ROOM_A, title: "Remote A" },
    { ...ROOM, roomId: REMOTE_ROOM_B, title: "Remote B" },
  ];

  const flakyPeer = {
    hostId: FLAKY_HOST_ID,
    displayName: "flaky",
    state: "connected",
    get online() {
      return flakyOnline;
    },
    host: {
      request: async <T>(method: string, params: Record<string, unknown>) => {
        if (method === GROUPS_LIST_METHOD) {
          if (flakyShouldFail) throw new RpcError("remote/timeout", "timed out");
          return { rooms: remoteRooms } as T;
        }
        if (method === GROUPS_DELETE_METHOD) {
          remoteRooms = remoteRooms.filter((r) => r.roomId !== params.roomId);
          return { deleted: true } as T;
        }
        throw new Error(`unexpected method ${method}`);
      },
    },
  };

  const legacyPeer = {
    hostId: LEGACY_HOST_ID,
    displayName: "legacy",
    state: "connected",
    online: true,
    host: {
      request: async () => {
        throw new RpcError("remote/request-failed", "Method not found", { hostCode: -32601 });
      },
    },
  };

  const rpc = new RpcRegistry();
  const groups = new WebGroups(
    {
      request: async <T>(method: string) => {
        if (method === GROUPS_LIST_METHOD) return { rooms: [ROOM] } as T;
        throw new Error(`unexpected local method ${method}`);
      },
    },
    { emit: () => undefined },
    {
      peers: () => [flakyPeer, legacyPeer],
      peer: (hostId) => (hostId === FLAKY_HOST_ID ? flakyPeer : undefined),
    },
  );
  groups.register(rpc);

  // 1. Initial list populates cache; legacy peer returning -32601 is silently skipped.
  const first = await rpc.dispatch(GROUPS_LIST_METHOD, { args: {} });
  assert.ok(first.ok);
  const firstVal = first.value as { rooms: GroupRoom[]; failedHostIds?: string[] };
  assert.equal(firstVal.failedHostIds, undefined);
  assert.deepEqual(
    firstVal.rooms.map((r) => r.roomId).sort(),
    [PROJECTED_A, PROJECTED_B, ROOM_ID].sort(),
  );

  // 2. Transient timeout keeps previously cached rooms while still reporting failedHostIds for background retry.
  flakyShouldFail = true;
  const flaky = await rpc.dispatch(GROUPS_LIST_METHOD, { args: {} });
  assert.ok(flaky.ok);
  const flakyVal = flaky.value as { rooms: GroupRoom[]; failedHostIds?: string[] };
  assert.deepEqual(flakyVal.failedHostIds, [FLAKY_HOST_ID]);
  assert.deepEqual(
    flakyVal.rooms.map((r) => r.roomId).sort(),
    [PROJECTED_A, PROJECTED_B, ROOM_ID].sort(),
  );

  // 3. Deleting a remote room evicts it from cache even if the next list times out.
  const del = await rpc.dispatch(GROUPS_DELETE_METHOD, { args: { roomId: PROJECTED_B } });
  assert.ok(del.ok);
  const afterDel = await rpc.dispatch(GROUPS_LIST_METHOD, { args: {} });
  assert.ok(afterDel.ok);
  const afterDelVal = afterDel.value as { rooms: GroupRoom[]; failedHostIds?: string[] };
  assert.deepEqual(afterDelVal.failedHostIds, [FLAKY_HOST_ID]);
  assert.deepEqual(afterDelVal.rooms.map((r) => r.roomId).sort(), [PROJECTED_A, ROOM_ID].sort());

  // 4. Going offline drops cached rooms cleanly.
  flakyOnline = false;
  const offline = await rpc.dispatch(GROUPS_LIST_METHOD, { args: {} });
  assert.ok(offline.ok);
  const offlineVal = offline.value as { rooms: GroupRoom[]; failedHostIds?: string[] };
  assert.equal(offlineVal.failedHostIds, undefined);
  assert.deepEqual(
    offlineVal.rooms.map((r) => r.roomId),
    [ROOM_ID],
  );

  groups.close();
});

it("falls back to pausing relays when a legacy remote peer does not implement codexhost/groups/stop", async () => {
  const HOST_ID = "peer-legacy-stop";
  const REMOTE_ROOM_ID = "99999999-9999-4999-8999-999999999999";
  const PROJECTED_ID = remoteGroupRoomId(HOST_ID, REMOTE_ROOM_ID);
  const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  const emitted: Array<{ event: string; args: unknown[] }> = [];

  const legacyPeer = {
    hostId: HOST_ID,
    displayName: "legacy",
    state: "connected",
    online: true,
    host: {
      request: async <T>(method: string, params: Record<string, unknown>) => {
        calls.push({ method, params });
        if (method === GROUPS_STOP_METHOD) {
          throw Object.assign(new Error("Unknown Group Room method"), { code: -32601 });
        }
        if (method === GROUPS_UPDATE_METHOD) {
          return { room: { ...ROOM, roomId: REMOTE_ROOM_ID, relayPaused: true } } as T;
        }
        throw new Error(`unexpected method ${method}`);
      },
    },
  };

  const rpc = new RpcRegistry();
  const groups = new WebGroups(
    {
      request: async () => {
        throw new Error("unexpected local call");
      },
    },
    { emit: (event: string, ...args: unknown[]) => void emitted.push({ event, args }) },
    {
      peers: () => [legacyPeer],
      peer: (hostId) => (hostId === HOST_ID ? legacyPeer : undefined),
    },
  );
  groups.register(rpc);

  const res = await rpc.dispatch(GROUPS_STOP_METHOD, { args: { roomId: PROJECTED_ID } });
  assert.equal(res.ok, true, res.ok ? undefined : res.error.message);
  if (res.ok) {
    assert.deepEqual(res.value, {
      room: {
        ...ROOM,
        roomId: PROJECTED_ID,
        relayPaused: true,
        members: [{ ...MEMBER, threadId: remoteSessionId(HOST_ID, MEMBER.threadId) }],
        remote: { hostId: HOST_ID, displayName: "legacy", state: "connected" },
      },
      clearedPendingMemberIds: [],
    });
  }
  assert.deepEqual(calls, [
    { method: GROUPS_STOP_METHOD, params: { roomId: REMOTE_ROOM_ID } },
    { method: GROUPS_UPDATE_METHOD, params: { roomId: REMOTE_ROOM_ID, relayPaused: true } },
  ]);
  assert.deepEqual(emitted, [{ event: GROUPS_CHANGED_EVENT, args: [{ roomId: PROJECTED_ID }] }]);
  groups.close();
});

it("falls back on remote/request-failed gateway/not-found and hostCode -32601 stop errors, but propagates real failures", async () => {
  const HOST_ID = "peer-v35-stop";
  const REMOTE_ROOM_ID = "99999999-9999-4999-8999-999999999998";
  const PROJECTED_ID = remoteGroupRoomId(HOST_ID, REMOTE_ROOM_ID);

  const unsupportedErrors: unknown[] = [
    new RpcError("remote/request-failed", "codexhost: no handler for codexhost/groups/stop", {
      code: "gateway/not-found",
    }),
    new RpcError("remote/request-failed", "Unknown remote RPC", { hostCode: -32601 }),
    new RpcError("host/method-unavailable", "Host does not support stop"),
  ];

  for (const stopError of unsupportedErrors) {
    const calls: string[] = [];
    const peer = {
      hostId: HOST_ID,
      displayName: "v35",
      state: "connected",
      online: true,
      host: {
        request: async <T>(method: string) => {
          calls.push(method);
          if (method === GROUPS_STOP_METHOD) throw stopError;
          if (method === GROUPS_UPDATE_METHOD) {
            return { room: { ...ROOM, roomId: REMOTE_ROOM_ID, relayPaused: true } } as T;
          }
          throw new Error(`unexpected method ${method}`);
        },
      },
    };
    const rpc = new RpcRegistry();
    const groups = new WebGroups(
      {
        request: async () => {
          throw new Error("unexpected local call");
        },
      },
      { emit: () => {} },
      { peers: () => [peer], peer: (id) => (id === HOST_ID ? peer : undefined) },
    );
    groups.register(rpc);
    const res = await rpc.dispatch(GROUPS_STOP_METHOD, { args: { roomId: PROJECTED_ID } });
    assert.equal(res.ok, true, res.ok ? undefined : res.error.message);
    assert.deepEqual(calls, [GROUPS_STOP_METHOD, GROUPS_UPDATE_METHOD]);
    groups.close();
  }

  // Real operational failures must never silently downgrade into groups/update.
  const failingCalls: string[] = [];
  const failingPeer = {
    hostId: HOST_ID,
    displayName: "failing",
    state: "connected",
    online: true,
    host: {
      request: async () => {
        failingCalls.push("called");
        throw new RpcError("remote/timeout", "Remote stop timed out.");
      },
    },
  };
  const failingRpc = new RpcRegistry();
  const failingGroups = new WebGroups(
    {
      request: async () => {
        throw new Error("unexpected local call");
      },
    },
    { emit: () => {} },
    { peers: () => [failingPeer], peer: (id) => (id === HOST_ID ? failingPeer : undefined) },
  );
  failingGroups.register(failingRpc);
  const failed = await failingRpc.dispatch(GROUPS_STOP_METHOD, { args: { roomId: PROJECTED_ID } });
  assert.equal(failed.ok, false);
  if (!failed.ok) assert.equal(failed.error.code, "remote/timeout");
  assert.equal(failingCalls.length, 1);
  failingGroups.close();
});

it("blocks leader and lightweight mode updates to legacy remote peers and forwards them when supported", async () => {
  const LEGACY_HOST_ID = "peer-legacy-leader";
  const MODERN_HOST_ID = "peer-modern-leader";
  const REMOTE_ROOM_ID = "88888888-8888-4888-8888-888888888888";
  const legacyForwarded: Array<{ method: string; params: Record<string, unknown> }> = [];
  const modernForwarded: Array<{ method: string; params: Record<string, unknown> }> = [];

  const legacyPeer = {
    hostId: LEGACY_HOST_ID,
    displayName: "legacy",
    state: "connected",
    online: true,
    host: {
      request: async <T>(method: string, params: Record<string, unknown>) => {
        legacyForwarded.push({ method, params });
        return { room: { ...ROOM, roomId: REMOTE_ROOM_ID } } as T;
      },
    },
  };
  const modernPeer = {
    hostId: MODERN_HOST_ID,
    displayName: "modern",
    state: "connected",
    online: true,
    leaderMode: true,
    lightweightMode: true,
    host: {
      request: async <T>(method: string, params: Record<string, unknown>) => {
        modernForwarded.push({ method, params });
        return {
          room: { ...ROOM, roomId: REMOTE_ROOM_ID, leaderMemberId: MEMBER_ID },
        } as T;
      },
    },
  };

  const rpc = new RpcRegistry();
  const groups = new WebGroups(
    {
      request: async () => {
        throw new Error("unexpected local call");
      },
    },
    { emit: () => {} },
    {
      peers: () => [legacyPeer, modernPeer],
      peer: (hostId) =>
        hostId === LEGACY_HOST_ID ? legacyPeer : hostId === MODERN_HOST_ID ? modernPeer : undefined,
    },
  );
  groups.register(rpc);

  const blocked = await rpc.dispatch(GROUPS_UPDATE_METHOD, {
    args: {
      roomId: remoteGroupRoomId(LEGACY_HOST_ID, REMOTE_ROOM_ID),
      leaderMemberId: MEMBER_ID,
    },
  });
  assert.equal(blocked.ok, false);
  if (!blocked.ok) {
    assert.equal(blocked.error.code, "groups/unsupported");
  }
  assert.equal(legacyForwarded.length, 0);

  const allowed = await rpc.dispatch(GROUPS_UPDATE_METHOD, {
    args: {
      roomId: remoteGroupRoomId(MODERN_HOST_ID, REMOTE_ROOM_ID),
      leaderMemberId: MEMBER_ID,
    },
  });
  assert.equal(allowed.ok, true, allowed.ok ? undefined : allowed.error.message);
  if (allowed.ok) {
    const { room } = allowed.value as { room: GroupRoom };
    assert.equal(room.leaderMemberId, MEMBER_ID);
    assert.equal(room.remote?.leaderMode, true);
    assert.equal(room.remote?.lightweightMode, true);
  }
  assert.equal(modernForwarded.length, 1);

  const lightweight = (hostId: string) =>
    rpc.dispatch(GROUPS_UPDATE_METHOD, {
      args: { roomId: remoteGroupRoomId(hostId, REMOTE_ROOM_ID), lightweightMode: true },
    });
  const blockedLightweight = await lightweight(LEGACY_HOST_ID);
  assert.equal(blockedLightweight.ok, false);
  if (!blockedLightweight.ok) assert.equal(blockedLightweight.error.code, "groups/unsupported");
  assert.equal(legacyForwarded.length, 0);
  assert.equal((await lightweight(MODERN_HOST_ID)).ok, true);
  assert.equal(modernForwarded[1]?.params.lightweightMode, true);
  groups.close();
});

it("deduplicates write-RPC groups-changed emission when host realtime already pushed for the same room", async () => {
  const emitted: Array<{ event: string; args: unknown[] }> = [];
  let realtimeListener: ((event: HostClientUpdate) => void) | undefined;
  let emitRealtimeDuringRequest = true;

  const rpc = new RpcRegistry();
  const groups = new WebGroups(
    {
      request: async <T>(method: string) => {
        if (method === GROUPS_POST_MESSAGE_METHOD) {
          if (emitRealtimeDuringRequest) {
            realtimeListener?.({
              type: "groups-changed",
              cursor: { epoch: EPOCH, sequence: 10 },
              roomId: ROOM_ID,
            });
          }
          return { room: ROOM, message: MESSAGE, awakenedMemberIds: [MEMBER_ID] } as T;
        }
        throw new Error(`unexpected method ${method}`);
      },
      realtime: {
        subscribe(fn) {
          realtimeListener = fn;
          return () => {
            realtimeListener = undefined;
          };
        },
      },
    },
    { emit: (event: string, ...args: unknown[]) => void emitted.push({ event, args }) },
  );
  groups.register(rpc);

  const first = await rpc.dispatch(GROUPS_POST_MESSAGE_METHOD, {
    args: { roomId: ROOM_ID, content: "@reviewer hi", targetMemberIds: [MEMBER_ID] },
  });
  assert.equal(first.ok, true);
  assert.equal(emitted.length, 1);
  assert.deepEqual(emitted[0], { event: GROUPS_CHANGED_EVENT, args: [{ roomId: ROOM_ID }] });

  // When host realtime did not emit during the write RPC, WebGroups still emits once as fallback.
  emitRealtimeDuringRequest = false;
  const second = await rpc.dispatch(GROUPS_POST_MESSAGE_METHOD, {
    args: { roomId: ROOM_ID, content: "@reviewer hi again", targetMemberIds: [MEMBER_ID] },
  });
  assert.equal(second.ok, true);
  assert.equal(emitted.length, 2);

  groups.close();
});

it("forwards member config inspect & update to remote peers with projected thread IDs and falls back on legacy hosts", async () => {
  const HOST_ID = "peer-member-cfg";
  const REMOTE_ROOM_ID = "99999999-9999-4999-8999-999999999991";
  const PROJECTED_ROOM_ID = remoteGroupRoomId(HOST_ID, REMOTE_ROOM_ID);
  const calls: Array<{ method: string; params: Record<string, unknown> }> = [];

  const modernPeer = {
    hostId: HOST_ID,
    displayName: "modern",
    state: "connected",
    online: true,
    host: {
      request: async <T>(method: string, params: Record<string, unknown>) => {
        calls.push({ method, params });
        if (method === GROUPS_INSPECT_MEMBER_CONFIG_METHOD) {
          return {
            roomId: REMOTE_ROOM_ID,
            members: [
              {
                memberId: MEMBER_ID,
                threadId: "thread-1",
                harnessId: "claude-code",
                effectiveModel: { id: "claude-sonnet-4-5" },
                effectivePermissionModeId: "default",
                capabilities: {
                  selectModel: true,
                  selectThinkingOption: true,
                  selectPermissionMode: true,
                  permissionModeScope: "live",
                },
              },
            ],
          } as T;
        }
        if (method === GROUPS_UPDATE_MEMBER_CONFIG_METHOD) {
          return {
            roomId: REMOTE_ROOM_ID,
            memberId: MEMBER_ID,
            threadId: "thread-1",
            configuration: {
              effectiveModel: { id: "claude-opus-4-6" },
              effectivePermissionModeId: "acceptEdits",
            },
          } as T;
        }
        throw new Error(`unexpected method ${method}`);
      },
    },
  };

  const rpc = new RpcRegistry();
  const groups = new WebGroups(
    {
      request: async () => {
        throw new Error("unexpected local call");
      },
    },
    { emit: () => undefined },
    {
      peers: () => [modernPeer],
      peer: (hostId) => (hostId === HOST_ID ? modernPeer : undefined),
    },
  );
  groups.register(rpc);

  const inspected = await rpc.dispatch(GROUPS_INSPECT_MEMBER_CONFIG_METHOD, {
    args: { roomId: PROJECTED_ROOM_ID },
  });
  assert.equal(inspected.ok, true, inspected.ok ? undefined : inspected.error.message);
  if (inspected.ok) {
    assert.deepEqual(inspected.value, {
      roomId: PROJECTED_ROOM_ID,
      members: [
        {
          memberId: MEMBER_ID,
          threadId: remoteSessionId(HOST_ID, "thread-1"),
          harnessId: "claude-code",
          effectiveModel: { id: "claude-sonnet-4-5" },
          effectivePermissionModeId: "default",
          capabilities: {
            selectModel: true,
            selectThinkingOption: true,
            selectPermissionMode: true,
            permissionModeScope: "live",
          },
        },
      ],
    });
  }

  const updated = await rpc.dispatch(GROUPS_UPDATE_MEMBER_CONFIG_METHOD, {
    args: {
      roomId: PROJECTED_ROOM_ID,
      memberId: MEMBER_ID,
      model: { id: "claude-opus-4-6" },
      permissionModeId: "acceptEdits",
    },
  });
  assert.equal(updated.ok, true, updated.ok ? undefined : updated.error.message);
  if (updated.ok) {
    assert.deepEqual(updated.value, {
      roomId: PROJECTED_ROOM_ID,
      memberId: MEMBER_ID,
      threadId: remoteSessionId(HOST_ID, "thread-1"),
      configuration: {
        effectiveModel: { id: "claude-opus-4-6" },
        effectivePermissionModeId: "acceptEdits",
      },
    });
  }
  groups.close();

  // Legacy local host fallback when codexhost/groups/member/config/* is unavailable (-32601).
  const legacyCalls: string[] = [];
  const legacyRpc = new RpcRegistry();
  const legacyGroups = new WebGroups(
    {
      request: async <T>(method: string, params: Record<string, unknown>) => {
        legacyCalls.push(method);
        if (
          method === GROUPS_INSPECT_MEMBER_CONFIG_METHOD ||
          method === GROUPS_UPDATE_MEMBER_CONFIG_METHOD
        ) {
          throw Object.assign(new Error("Unknown Group Room method"), { code: -32601 });
        }
        if (method === GROUPS_GET_METHOD) {
          return { room: ROOM, messages: [], hasMore: false } as T;
        }
        if (method === "codexhost/thread/inspect") {
          return {
            owner: "external",
            harnessId: "claude-code",
            transportModelId: "claude-code",
            effectiveModel: { id: "claude-sonnet-4-5" },
            effectivePermissionModeId: "default",
            locked: true,
          } as T;
        }
        if (method === "codexhost/harness/inspect") {
          return {
            status: "ready",
            catalog: {
              models: [{ ref: { id: "claude-sonnet-4-5" }, label: "Claude Sonnet 4.5" }],
              defaultModel: { id: "claude-sonnet-4-5" },
              thinkingOptions: [],
            },
            permissionModes: {
              modes: [
                { id: "default", label: "Default" },
                { id: "acceptEdits", label: "Accept edits" },
              ],
              defaultModeId: "default",
            },
            capabilities: {
              configuration: {
                selectModel: true,
                selectThinkingOption: false,
                selectPermissionMode: true,
                permissionModeScope: "live",
              },
              history: { fork: false, forkAcrossCwd: false, rollbackLastTurn: false },
            },
          } as T;
        }
        if (method === "codexhost/thread/permission-mode/select") {
          return { effectivePermissionModeId: params.permissionModeId } as T;
        }
        throw new Error(`unexpected legacy method ${method}`);
      },
    },
    { emit: () => undefined },
  );
  legacyGroups.register(legacyRpc);

  const legacyInspect = await legacyRpc.dispatch(GROUPS_INSPECT_MEMBER_CONFIG_METHOD, {
    args: { roomId: ROOM_ID },
  });
  assert.equal(legacyInspect.ok, true, legacyInspect.ok ? undefined : legacyInspect.error.message);

  const legacyUpdate = await legacyRpc.dispatch(GROUPS_UPDATE_MEMBER_CONFIG_METHOD, {
    args: { roomId: ROOM_ID, memberId: MEMBER_ID, permissionModeId: "acceptEdits" },
  });
  assert.equal(legacyUpdate.ok, true, legacyUpdate.ok ? undefined : legacyUpdate.error.message);
  if (legacyUpdate.ok) {
    assert.deepEqual(legacyUpdate.value, {
      roomId: ROOM_ID,
      memberId: MEMBER_ID,
      threadId: "thread-1",
      configuration: { effectivePermissionModeId: "acceptEdits" },
    });
  }
  assert.ok(legacyCalls.includes("codexhost/thread/inspect"));
  assert.ok(legacyCalls.includes("codexhost/harness/inspect"));
  assert.ok(legacyCalls.includes("codexhost/thread/permission-mode/select"));
  legacyGroups.close();
});

it("forwards remote groups/member/add for new harness, role, and unwrapped existing peer threads, rejecting cross-peer and offline targets", async () => {
  const HOST_ID = "remote-peer:peer-add";
  const OTHER_HOST_ID = "remote-peer:peer-other";
  const REMOTE_ROOM_ID = "99999999-9999-4999-8999-999999999995";
  const PROJECTED_ROOM_ID = remoteGroupRoomId(HOST_ID, REMOTE_ROOM_ID);
  const NEW_MEMBER_ID = "33333333-3333-4333-8333-333333333333";
  const forwarded: Array<{ method: string; params: Record<string, unknown> }> = [];
  const emitted: Array<{ event: string; args: unknown[] }> = [];
  let peerOnline = true;

  const peer = {
    hostId: HOST_ID,
    displayName: "Remote Dev",
    state: "connected",
    get online() {
      return peerOnline;
    },
    host: {
      request: async <T>(method: string, params: Record<string, unknown>) => {
        forwarded.push({ method, params });
        assert.equal(method, GROUPS_ADD_MEMBER_METHOD);
        assert.equal(params.roomId, REMOTE_ROOM_ID);
        const input = params.member as {
          kind: string;
          threadId?: string;
          harnessId?: string;
          roleSlug?: string;
        };
        const nativeThreadId =
          input.kind === "existing" ? (input.threadId ?? "native-existing") : "native-new-thread";
        const added: GroupMember = {
          ...MEMBER,
          memberId: NEW_MEMBER_ID,
          threadId: nativeThreadId,
          handle: "added-member",
          displayName: "Added Member",
          harnessId: input.kind === "harness" && input.harnessId ? input.harnessId : "claude-code",
          ...(input.kind === "role" && input.roleSlug ? { roleSlug: input.roleSlug } : {}),
        };
        return {
          room: {
            ...ROOM,
            roomId: REMOTE_ROOM_ID,
            members: [MEMBER, added],
          },
          member: added,
        } as T;
      },
    },
  };

  const rpc = new RpcRegistry();
  const groups = new WebGroups(
    {
      request: async () => {
        throw new Error("unexpected local call");
      },
    },
    { emit: (event: string, ...args: unknown[]) => void emitted.push({ event, args }) },
    {
      peers: () => [peer],
      peer: (hostId) => (hostId === HOST_ID ? peer : undefined),
    },
  );
  groups.register(rpc);

  // 1. Harness member with model, thinking, permissionMode, and worktree
  const harnessAdd = await rpc.dispatch(GROUPS_ADD_MEMBER_METHOD, {
    args: {
      roomId: PROJECTED_ROOM_ID,
      member: {
        kind: "harness",
        harnessId: "claude-code",
        displayName: "Remote Claude",
        model: "claude-opus-4-6",
        thinkingOptionId: "high",
        permissionModeId: "acceptEdits",
        worktree: true,
      },
    },
  });
  assert.equal(harnessAdd.ok, true, harnessAdd.ok ? undefined : harnessAdd.error.message);
  if (harnessAdd.ok) {
    const val = harnessAdd.value as { room: GroupRoom; member: GroupMember };
    assert.equal(val.room.roomId, PROJECTED_ROOM_ID);
    assert.equal(val.member.threadId, remoteSessionId(HOST_ID, "native-new-thread"));
  }
  assert.deepEqual(forwarded[0]?.params.member, {
    kind: "harness",
    harnessId: "claude-code",
    displayName: "Remote Claude",
    model: "claude-opus-4-6",
    thinkingOptionId: "high",
    permissionModeId: "acceptEdits",
    worktree: true,
  });

  // 2. Role member by roleSlug
  const roleAdd = await rpc.dispatch(GROUPS_ADD_MEMBER_METHOD, {
    args: {
      roomId: PROJECTED_ROOM_ID,
      member: {
        kind: "role",
        roleSlug: "remote-reviewer",
        displayName: "Remote Reviewer",
        permissionModeId: "default",
      },
    },
  });
  assert.equal(roleAdd.ok, true, roleAdd.ok ? undefined : roleAdd.error.message);
  assert.deepEqual(forwarded[1]?.params.member, {
    kind: "role",
    roleSlug: "remote-reviewer",
    displayName: "Remote Reviewer",
    permissionModeId: "default",
  });

  // 3. Existing remote thread on the SAME peer unwraps web-remote: prefix before forwarding
  const existingAdd = await rpc.dispatch(GROUPS_ADD_MEMBER_METHOD, {
    args: {
      roomId: PROJECTED_ROOM_ID,
      member: {
        kind: "existing",
        threadId: remoteSessionId(HOST_ID, "native-thread-99"),
        displayName: "Existing Thread",
      },
    },
  });
  assert.equal(existingAdd.ok, true, existingAdd.ok ? undefined : existingAdd.error.message);
  assert.deepEqual(forwarded[2]?.params.member, {
    kind: "existing",
    threadId: "native-thread-99",
    displayName: "Existing Thread",
    includeRecentHistory: true,
  });
  if (existingAdd.ok) {
    const val = existingAdd.value as { member: GroupMember };
    assert.equal(val.member.threadId, remoteSessionId(HOST_ID, "native-thread-99"));
  }
  assert.equal(emitted.length, 3);
  assert.deepEqual(emitted[2], {
    event: GROUPS_CHANGED_EVENT,
    args: [{ roomId: PROJECTED_ROOM_ID }],
  });

  // 4. Existing thread from a DIFFERENT peer is rejected before calling peer
  const crossPeer = await rpc.dispatch(GROUPS_ADD_MEMBER_METHOD, {
    args: {
      roomId: PROJECTED_ROOM_ID,
      member: {
        kind: "existing",
        threadId: remoteSessionId(OTHER_HOST_ID, "native-thread-99"),
      },
    },
  });
  assert.equal(crossPeer.ok, false);
  if (!crossPeer.ok) assert.equal(crossPeer.error.code, "groups/invalid");
  assert.equal(forwarded.length, 3);

  // 5. Offline peer rejects with remote/offline
  peerOnline = false;
  const offlineRes = await rpc.dispatch(GROUPS_ADD_MEMBER_METHOD, {
    args: {
      roomId: PROJECTED_ROOM_ID,
      member: { kind: "harness", harnessId: "claude-code" },
    },
  });
  assert.equal(offlineRes.ok, false);
  if (!offlineRes.ok) assert.equal(offlineRes.error.code, "remote/offline");
  assert.equal(forwarded.length, 3);
  groups.close();
});

for (const legacy of [false, true]) {
  it(
    "applies explicit Group Thinking after the Model switch (old Host " + legacy + ")",
    async () => {
      let switched = false;
      let attempted = false;
      const rpc = new RpcRegistry();
      const groups = new WebGroups(
        {
          request: async <T>(method: string, params: Record<string, unknown>): Promise<T> => {
            if (method === GROUPS_UPDATE_MEMBER_CONFIG_METHOD)
              throw Object.assign(new Error("Unknown Group Room method"), { code: -32601 });
            if (method === GROUPS_GET_METHOD)
              return { room: ROOM, messages: [], hasMore: false } as T;
            if (method === "codexhost/harness/selection/normalize") {
              attempted = true;
              if (legacy) throw Object.assign(new Error("Method not found"), { code: -32601 });
              return { model: params.model, thinkingOptionId: switched ? "high" : "old-high" } as T;
            }
            if (method === "codexhost/thread/inspect")
              return {
                owner: "external",
                harnessId: "fake",
                transportModelId: "fake",
                effectiveModel: { id: "first" },
                history: { fork: false, forkAcrossCwd: false, rollbackLastTurn: false },
                locked: true,
              } as T;
            if (method === "codexhost/thread/model/select") {
              switched = true;
              return {
                effectiveModel: params.model,
                availableThinkingOptions: [{ id: "high", label: "High" }],
              } as T;
            }
            if (method === "codexhost/thread/thinking/select")
              return { effectiveThinkingOptionId: params.thinkingOptionId } as T;
            throw new Error(method);
          },
        },
        { emit: () => undefined },
      );
      groups.register(rpc);
      try {
        const result = await rpc.dispatch(GROUPS_UPDATE_MEMBER_CONFIG_METHOD, {
          args: {
            roomId: ROOM_ID,
            memberId: MEMBER_ID,
            model: { id: "second" },
            thinkingOptionId: legacy ? "high" : "old-high",
          },
        });
        assert.ok(result.ok);
        assert.ok(attempted);
        assert.equal(
          (result.value as { configuration: { effectiveThinkingOptionId: string } }).configuration
            .effectiveThinkingOptionId,
          "high",
        );
      } finally {
        groups.close();
      }
    },
  );
}

it("legacy groups/member/config/update surfaces unsupported explicit Thinking after a switch", async () => {
  const calls: string[] = [];
  const rpc = new RpcRegistry();
  const groups = new WebGroups(
    {
      request: async <T>(method: string, params: Record<string, unknown>): Promise<T> => {
        calls.push(method);
        if (method === GROUPS_UPDATE_MEMBER_CONFIG_METHOD) {
          throw Object.assign(new Error("Unknown Group Room method"), { code: -32601 });
        }
        if (method === GROUPS_GET_METHOD) {
          return { room: ROOM, messages: [], hasMore: false } as T;
        }
        if (method === "codexhost/thread/inspect") {
          return {
            owner: "external",
            harnessId: "antigravity",
            transportModelId: "antigravity",
            effectiveModel: { id: "gemini-2.5-pro" },
            history: { fork: false, forkAcrossCwd: false, rollbackLastTurn: false },
            locked: true,
          } as T;
        }
        if (method === "codexhost/thread/model/select") {
          return {
            effectiveModel: params.model,
            availableThinkingOptions: [],
          } as T;
        }
        if (method === "codexhost/thread/thinking/select") throw new Error("Unsupported Thinking");
        throw new Error(`unexpected method ${method}`);
      },
    },
    { emit: () => undefined },
  );
  groups.register(rpc);
  const res = await rpc.dispatch(GROUPS_UPDATE_MEMBER_CONFIG_METHOD, {
    args: {
      roomId: ROOM_ID,
      memberId: MEMBER_ID,
      model: { id: "orchestrator-neon" },
      thinkingOptionId: "high",
    },
  });
  assert.equal(res.ok, false);
  assert.ok(calls.includes("codexhost/thread/thinking/select"));
  if (!res.ok) assert.match(res.error.message, /Unsupported Thinking/u);
  groups.close();

  // When the model did not change, an explicit unsupported thinkingOptionId must still reach thinking/select and surface its error.
  const unchangedCalls: string[] = [];
  const unchangedRpc = new RpcRegistry();
  const unchangedGroups = new WebGroups(
    {
      request: async <T>(method: string, params: Record<string, unknown>): Promise<T> => {
        unchangedCalls.push(method);
        if (method === GROUPS_UPDATE_MEMBER_CONFIG_METHOD) {
          throw Object.assign(new Error("Unknown Group Room method"), { code: -32601 });
        }
        if (method === GROUPS_GET_METHOD) {
          return { room: ROOM, messages: [], hasMore: false } as T;
        }
        if (method === "codexhost/thread/inspect") {
          return {
            owner: "external",
            harnessId: "antigravity",
            transportModelId: "antigravity",
            effectiveModel: { id: "orchestrator-neon" },
            history: { fork: false, forkAcrossCwd: false, rollbackLastTurn: false },
            locked: true,
          } as T;
        }
        if (method === "codexhost/thread/model/select") {
          return {
            effectiveModel: params.model,
            availableThinkingOptions: [],
          } as T;
        }
        if (method === "codexhost/thread/thinking/select") {
          throw new Error("Thinking option 'high' is not supported for orchestrator-neon");
        }
        throw new Error(`unexpected method ${method}`);
      },
    },
    { emit: () => undefined },
  );
  unchangedGroups.register(unchangedRpc);
  const unchangedRes = await unchangedRpc.dispatch(GROUPS_UPDATE_MEMBER_CONFIG_METHOD, {
    args: {
      roomId: ROOM_ID,
      memberId: MEMBER_ID,
      model: { id: "orchestrator-neon" },
      thinkingOptionId: "high",
    },
  });
  assert.equal(unchangedRes.ok, false);
  assert.ok(unchangedCalls.includes("codexhost/thread/thinking/select"));
  if (!unchangedRes.ok) {
    assert.match(unchangedRes.error.message, /not supported for orchestrator-neon/);
  }
  unchangedGroups.close();

  // When codexhost/thread/inspect omits effectiveModel or fails, unknown previousModel must not skip thinking/select.
  for (const inspectError of [false, true]) {
    const unknownCalls: string[] = [];
    const unknownRpc = new RpcRegistry();
    const unknownGroups = new WebGroups(
      {
        request: async <T>(method: string, params: Record<string, unknown>): Promise<T> => {
          unknownCalls.push(method);
          if (method === GROUPS_UPDATE_MEMBER_CONFIG_METHOD) {
            throw Object.assign(new Error("Unknown Group Room method"), { code: -32601 });
          }
          if (method === GROUPS_GET_METHOD) {
            return { room: ROOM, messages: [], hasMore: false } as T;
          }
          if (method === "codexhost/thread/inspect") {
            if (inspectError) throw new Error("inspect failed");
            return {
              owner: "external",
              harnessId: "antigravity",
              transportModelId: "antigravity",
              history: { fork: false, forkAcrossCwd: false, rollbackLastTurn: false },
              locked: true,
            } as T;
          }
          if (method === "codexhost/thread/model/select") {
            return {
              effectiveModel: params.model,
              availableThinkingOptions: [],
            } as T;
          }
          if (method === "codexhost/thread/thinking/select") {
            throw new Error("Thinking option 'high' is not supported for orchestrator-neon");
          }
          throw new Error(`unexpected method ${method}`);
        },
      },
      { emit: () => undefined },
    );
    unknownGroups.register(unknownRpc);
    const unknownRes = await unknownRpc.dispatch(GROUPS_UPDATE_MEMBER_CONFIG_METHOD, {
      args: {
        roomId: ROOM_ID,
        memberId: MEMBER_ID,
        model: { id: "orchestrator-neon" },
        thinkingOptionId: "high",
      },
    });
    assert.equal(unknownRes.ok, false);
    assert.ok(unknownCalls.includes("codexhost/thread/thinking/select"));
    unknownGroups.close();
  }
});

it("forwards groups/wake/cancel (including memberIds) to remote peers and maps legacy unsupported errors cleanly", async () => {
  const HOST_ID = "peer-cancel-wake";
  const REMOTE_ROOM_ID = "99999999-9999-4999-8999-999999999999";
  const PROJECTED_ID = remoteGroupRoomId(HOST_ID, REMOTE_ROOM_ID);
  const forwarded: Array<{ method: string; params: Record<string, unknown> }> = [];
  const emitted: Array<{ event: string; args: unknown[] }> = [];

  const peer = {
    hostId: HOST_ID,
    displayName: "remote-a",
    state: "connected",
    online: true,
    host: {
      request: async <T>(method: string, params: Record<string, unknown>) => {
        forwarded.push({ method, params });
        if (method === GROUPS_CANCEL_WAKE_METHOD) {
          return {
            room: { ...ROOM, roomId: REMOTE_ROOM_ID },
            clearedPendingMemberIds: [MEMBER_ID],
          } as T;
        }
        throw new Error(`unexpected method ${method}`);
      },
    },
  };
  const rpc = new RpcRegistry();
  const groups = new WebGroups(
    {
      request: async () => {
        throw new Error("unexpected local call");
      },
    },
    { emit: (event, ...args) => emitted.push({ event, args }) },
    { peers: () => [peer], peer: (id) => (id === HOST_ID ? peer : undefined) },
  );
  groups.register(rpc);

  const okRes = await rpc.dispatch(GROUPS_CANCEL_WAKE_METHOD, {
    args: { roomId: PROJECTED_ID, memberIds: [MEMBER_ID] },
  });
  assert.equal(okRes.ok, true, okRes.ok ? undefined : okRes.error.message);
  if (okRes.ok) {
    const value = okRes.value as { room: GroupRoom; clearedPendingMemberIds: string[] };
    assert.equal(value.room.roomId, PROJECTED_ID);
    assert.deepEqual(value.clearedPendingMemberIds, [MEMBER_ID]);
  }
  assert.deepEqual(forwarded, [
    {
      method: GROUPS_CANCEL_WAKE_METHOD,
      params: { roomId: REMOTE_ROOM_ID, memberIds: [MEMBER_ID] },
    },
  ]);
  assert.equal(emitted.length, 1);
  groups.close();

  const legacyPeer = {
    ...peer,
    host: {
      request: async () => {
        throw Object.assign(new Error("Unknown Group Room method"), { code: -32601 });
      },
    },
  };
  const legacyRpc = new RpcRegistry();
  const legacyGroups = new WebGroups(
    {
      request: async () => {
        throw new Error("unexpected local call");
      },
    },
    { emit: () => undefined },
    { peers: () => [legacyPeer], peer: (id) => (id === HOST_ID ? legacyPeer : undefined) },
  );
  legacyGroups.register(legacyRpc);
  const unsupportedRes = await legacyRpc.dispatch(GROUPS_CANCEL_WAKE_METHOD, {
    args: { roomId: PROJECTED_ID },
  });
  assert.equal(unsupportedRes.ok, false);
  if (!unsupportedRes.ok) {
    assert.equal(unsupportedRes.error.code, "groups/unsupported");
    assert.match(unsupportedRes.error.message, /Remote peer/u);
  }
  legacyGroups.close();

  const legacyLocalRpc = new RpcRegistry();
  const legacyLocalGroups = new WebGroups(
    {
      request: async () => {
        throw Object.assign(new Error("Unknown Group Room method"), { code: -32601 });
      },
    },
    { emit: () => undefined },
  );
  legacyLocalGroups.register(legacyLocalRpc);
  const localUnsupportedRes = await legacyLocalRpc.dispatch(GROUPS_CANCEL_WAKE_METHOD, {
    args: { roomId: ROOM_ID },
  });
  assert.equal(localUnsupportedRes.ok, false);
  if (!localUnsupportedRes.ok) {
    assert.equal(localUnsupportedRes.error.code, "groups/unsupported");
    assert.match(localUnsupportedRes.error.message, /Local host/u);
  }
  legacyLocalGroups.close();
});

it("forwards member/session reset and room reset to remote peers with projected thread IDs, rejects offline peers, and maps legacy unsupported errors cleanly", async () => {
  const HOST_ID = "peer-reset-member";
  const REMOTE_ROOM_ID = "88888888-8888-4888-8888-888888888888";
  const PROJECTED_ID = remoteGroupRoomId(HOST_ID, REMOTE_ROOM_ID);
  const NEW_THREAD_ID = "thread-reset-new";
  const resetTargets = [
    [GROUPS_RESET_MEMBER_METHOD, { roomId: PROJECTED_ID, memberId: MEMBER_ID }],
    [GROUPS_RESET_MEMBERS_METHOD, { roomId: PROJECTED_ID }],
  ] as const;
  const forwarded: Array<{ method: string; params: Record<string, unknown> }> = [];
  const emitted: Array<{ event: string; args: unknown[] }> = [];
  const peer = {
    hostId: HOST_ID,
    displayName: "remote-reset",
    state: "connected",
    online: true,
    host: {
      request: async <T>(method: string, params: Record<string, unknown>) => {
        forwarded.push({ method, params });
        if (method === GROUPS_RESET_MEMBER_METHOD) {
          return {
            room: {
              ...ROOM,
              roomId: REMOTE_ROOM_ID,
              members: [{ ...MEMBER, threadId: NEW_THREAD_ID }],
            },
            member: { ...MEMBER, threadId: NEW_THREAD_ID, showInSidebar: false },
            previousThreadId: "thread-1",
          } as T;
        }
        if (method === GROUPS_RESET_MEMBERS_METHOD) {
          return {
            room: { ...ROOM, roomId: REMOTE_ROOM_ID },
            reset: [RESET_ENTRY],
            skipped: [{ ...RESET_ENTRY, reason: BUSY_REASON }],
            failed: [{ ...RESET_ENTRY, message: "Session file is corrupted" }],
          } as T;
        }
        throw new Error(`unexpected method ${method}`);
      },
    },
  };
  const unexpectedLocal = {
    request: async (): Promise<never> => {
      throw new Error("unexpected local call");
    },
  };
  const rpc = new RpcRegistry();
  const groups = new WebGroups(
    unexpectedLocal,
    { emit: (event, ...args) => emitted.push({ event, args }) },
    { peers: () => [peer], peer: (id) => (id === HOST_ID ? peer : undefined) },
  );
  groups.register(rpc);

  const resetRes = await rpc.dispatch(GROUPS_RESET_MEMBER_METHOD, {
    args: resetTargets[0][1],
  });
  assert.equal(resetRes.ok, true, resetRes.ok ? undefined : resetRes.error.message);
  if (resetRes.ok) {
    const value = resetRes.value as {
      room: GroupRoom;
      member: GroupMember;
      previousThreadId: string;
    };
    assert.equal(value.room.roomId, PROJECTED_ID);
    assert.equal(value.room.members[0]?.threadId, remoteSessionId(HOST_ID, NEW_THREAD_ID));
    assert.equal(value.member.threadId, remoteSessionId(HOST_ID, NEW_THREAD_ID));
    assert.equal(value.member.showInSidebar, false);
    assert.equal(value.previousThreadId, remoteSessionId(HOST_ID, "thread-1"));
  }
  const resetAllRes = await rpc.dispatch(GROUPS_RESET_MEMBERS_METHOD, {
    args: resetTargets[1][1],
  });
  assert.equal(resetAllRes.ok, true, resetAllRes.ok ? undefined : resetAllRes.error.message);
  if (resetAllRes.ok) {
    const value = resetAllRes.value as {
      room: GroupRoom;
      reset: unknown[];
      skipped: unknown[];
      failed: unknown[];
    };
    assert.equal(value.room.roomId, PROJECTED_ID);
    assert.deepEqual(value.reset, [RESET_ENTRY]);
    assert.deepEqual(value.skipped, [{ ...RESET_ENTRY, reason: BUSY_REASON }]);
    assert.deepEqual(value.failed, [{ ...RESET_ENTRY, message: "Session file is corrupted" }]);
  }
  assert.deepEqual(forwarded, [
    { method: GROUPS_RESET_MEMBER_METHOD, params: { roomId: REMOTE_ROOM_ID, memberId: MEMBER_ID } },
    { method: GROUPS_RESET_MEMBERS_METHOD, params: { roomId: REMOTE_ROOM_ID } },
  ]);
  assert.deepEqual(
    emitted.map(({ event, args }) => ({ event, args })),
    Array.from({ length: 2 }, () => ({
      event: GROUPS_CHANGED_EVENT,
      args: [{ roomId: PROJECTED_ID }],
    })),
  );
  groups.close();

  // An offline peer is rejected before anything is forwarded.
  const offlinePeer = { ...peer, state: "disconnected", online: false };
  const offlineRpc = new RpcRegistry();
  const offlineGroups = new WebGroups(
    unexpectedLocal,
    { emit: () => undefined },
    {
      peers: () => [offlinePeer],
      peer: (id) => (id === HOST_ID ? offlinePeer : undefined),
    },
  );
  offlineGroups.register(offlineRpc);
  for (const [method, args] of resetTargets) {
    const offline = await offlineRpc.dispatch(method, { args });
    assert.equal(offline.ok, false);
    if (!offline.ok) assert.equal(offline.error.code, "remote/offline");
  }
  assert.equal(forwarded.length, 2);
  offlineGroups.close();

  // A legacy peer or Host without the method answers with method-not-found, which becomes the
  // actionable upgrade hint; other failures keep their own code.
  const legacyError = () =>
    Promise.reject(Object.assign(new Error("Unknown Group Room method"), { code: -32601 }));
  const legacyPeer = { ...peer, host: { request: legacyError } };
  const legacyRpc = new RpcRegistry();
  const legacyGroups = new WebGroups(
    unexpectedLocal,
    { emit: () => undefined },
    {
      peers: () => [legacyPeer],
      peer: (id) => (id === HOST_ID ? legacyPeer : undefined),
    },
  );
  legacyGroups.register(legacyRpc);
  for (const [method, args] of resetTargets) {
    const unsupported = await legacyRpc.dispatch(method, { args });
    assert.equal(unsupported.ok, false);
    if (!unsupported.ok) {
      assert.equal(unsupported.error.code, "groups/unsupported");
      assert.match(
        unsupported.error.message,
        /Remote peer “remote-reset” does not support resetting group member sessions; update the remote host\./u,
      );
    }
  }
  legacyGroups.close();

  const legacyLocalRpc = new RpcRegistry();
  const legacyLocalGroups = new WebGroups({ request: legacyError }, { emit: () => undefined });
  legacyLocalGroups.register(legacyLocalRpc);
  for (const [method, args] of [
    [GROUPS_RESET_MEMBER_METHOD, { roomId: ROOM_ID, memberId: MEMBER_ID }],
    [GROUPS_RESET_MEMBERS_METHOD, { roomId: ROOM_ID }],
  ] as const) {
    const unsupported = await legacyLocalRpc.dispatch(method, { args });
    assert.equal(unsupported.ok, false);
    if (!unsupported.ok) {
      assert.equal(unsupported.error.code, "groups/unsupported");
      assert.match(
        unsupported.error.message,
        /This Host version does not support resetting group member sessions; update codexhost and try again\./u,
      );
    }
  }
  // A busy seat is a real failure and must reach the caller unchanged.
  const busyLocalRpc = new RpcRegistry();
  const busyLocalGroups = new WebGroups(
    {
      request: async <T>(): Promise<T> =>
        Promise.reject(
          new RpcError(
            "host/delegation-failed",
            "Cannot reset this group member while a Turn is still running.",
          ),
        ),
    },
    { emit: () => undefined },
  );
  busyLocalGroups.register(busyLocalRpc);
  const busy = await busyLocalRpc.dispatch(GROUPS_RESET_MEMBER_METHOD, {
    args: { roomId: ROOM_ID, memberId: MEMBER_ID },
  });
  assert.equal(busy.ok, false);
  if (!busy.ok) {
    assert.equal(busy.error.code, "host/delegation-failed");
    assert.match(busy.error.message, /Turn is still running/u);
  }
  legacyLocalGroups.close();
  busyLocalGroups.close();
});

it("rejects private whispers targeting remote peer group rooms with groups/unsupported", async () => {
  const HOST_ID = "peer-whisper";
  const remoteRoom = remoteGroupRoomId(HOST_ID, ROOM_ID);
  const forwarded: string[] = [];
  const peer: RemoteGroupPeer = {
    hostId: HOST_ID,
    displayName: "remote-whisper",
    state: "connected",
    online: true,
    host: {
      request: async <T>(method: string): Promise<T> => {
        forwarded.push(method);
        return {} as T;
      },
    },
  };
  const rpc = new RpcRegistry();
  const groups = new WebGroups(
    {
      request: async () => {
        throw new Error("unexpected local request");
      },
    },
    { emit: () => undefined },
    {
      peers: () => [peer],
      peer: (id) => (id === HOST_ID ? peer : undefined),
    },
  );
  groups.register(rpc);
  try {
    const blocked = await rpc.dispatch(GROUPS_POST_MESSAGE_METHOD, {
      args: {
        roomId: remoteRoom,
        content: "@member secret",
        targetMemberIds: [MEMBER_ID],
        private: true,
      },
    });
    assert.equal(blocked.ok, false);
    if (!blocked.ok) {
      assert.equal(blocked.error.code, "groups/unsupported");
      assert.match(blocked.error.message, /Private messages are not supported/u);
    }
    assert.deepEqual(forwarded, []);
  } finally {
    groups.close();
  }
});

it("reconciles pending interactions for local and remote members on groups/get and proxies room interactions RPCs", async () => {
  const HOST_ID = "remote-peer:int";
  const REMOTE_MEMBER_ID = "33333333-3333-4333-8333-333333333333";
  const mixedRoom: GroupRoom = {
    ...ROOM,
    members: [
      MEMBER,
      {
        ...MEMBER,
        memberId: REMOTE_MEMBER_ID,
        hostId: HOST_ID,
        threadId: "remote-thread-9",
        handle: "remote-peer",
        displayName: "Remote Peer",
      },
    ],
  };
  const reconciled: Array<{ hostId?: string | undefined; threadId: string }> = [];
  const peer = {
    hostId: HOST_ID,
    displayName: "Room owner",
    state: "connected",
    online: true,
    host: { request: async <T>() => ({ room: mixedRoom, messages: [], hasMore: false }) as T },
  };
  const respondedCalls: Array<Record<string, unknown>> = [];
  const rpc = new RpcRegistry();
  const groups = new WebGroups(
    {
      request: async <T>(method: string, params?: Record<string, unknown>): Promise<T> => {
        if (method === GROUPS_GET_METHOD) {
          return { room: mixedRoom, messages: [], hasMore: false } as T;
        }
        if (method === GROUPS_LIST_INTERACTIONS_METHOD) {
          return {
            roomId: ROOM_ID,
            interactions: [
              {
                memberId: MEMBER_ID,
                threadId: "thread-1",
                epoch: EPOCH,
                interaction: {
                  requestId: "req-1",
                  threadId: "thread-1",
                  kind: "question",
                  interaction: {
                    type: "question",
                    questions: [
                      {
                        type: "choice",
                        id: "q1",
                        prompt: "Pick one?",
                        multiple: false,
                        allowOther: false,
                        options: [{ value: "a", label: "Option A" }],
                      },
                    ],
                  },
                  request: { method: "item/tool/requestUserInput", params: {} },
                },
              },
            ],
          } as T;
        }
        if (method === GROUPS_RESPOND_INTERACTION_METHOD) {
          respondedCalls.push(params ?? {});
          return { resolved: true } as T;
        }
        throw new Error(`unexpected method: ${method}`);
      },
    },
    { emit: () => undefined },
    { peers: () => [peer], peer: (id) => (id === HOST_ID ? peer : undefined) },
    {
      reconcileMemberInteractions: (target) => reconciled.push(target),
    },
  );
  groups.register(rpc);
  try {
    const got = await rpc.dispatch(GROUPS_GET_METHOD, { args: { roomId: ROOM_ID } });
    assert.equal(got.ok, true);
    assert.deepEqual(reconciled, [
      { threadId: "thread-1" },
      { hostId: HOST_ID, threadId: "remote-thread-9" },
    ]);

    // The owner uses HOST_ID for a third host. Only the owner's own seat is local to it.
    reconciled.length = 0;
    const remote = await rpc.dispatch(GROUPS_GET_METHOD, {
      args: { roomId: remoteGroupRoomId(HOST_ID, ROOM_ID) },
    });
    assert.equal(remote.ok, true);
    assert.deepEqual(reconciled, [{ hostId: HOST_ID, threadId: "thread-1" }]);

    const listed = await rpc.dispatch(GROUPS_LIST_INTERACTIONS_METHOD, {
      args: { roomId: ROOM_ID },
    });
    assert.equal(listed.ok, true);
    if (listed.ok) {
      assert.equal((listed.value as { interactions: unknown[] }).interactions.length, 1);
    }

    const answered = await rpc.dispatch(GROUPS_RESPOND_INTERACTION_METHOD, {
      args: {
        roomId: ROOM_ID,
        memberId: MEMBER_ID,
        requestId: "req-1",
        epoch: EPOCH,
        result: { answers: { q1: { answers: ["Option A"] } } },
      },
    });
    assert.equal(answered.ok, true);
    assert.equal(respondedCalls.length, 1);
  } finally {
    groups.close();
  }
});

it("invokes ChInteractions onQuestionAnswered only after successful non-cancelled question replies", async () => {
  const events = new EventHub();
  const captured: Array<{
    sessionId: string;
    threadId: string;
    requestId: string | number;
    turnId?: string | undefined;
    items: readonly { prompt: string; answers: readonly string[]; skipped?: boolean | undefined }[];
  }> = [];
  const hostRespondCalls: unknown[] = [];
  const pendingInvocations: Array<{
    eventId: string;
    event: string;
    request: unknown;
  }> = [];
  const sink: StreamSink = {
    id: "sink-1",
    closed: false,
    push(value: unknown) {
      const record = value as {
        type?: string;
        eventId?: string;
        event?: string;
        request?: unknown;
      };
      if (record.type === "waterfall" && record.eventId && record.event) {
        pendingInvocations.push({
          eventId: record.eventId,
          event: record.event,
          request: record.request,
        });
      }
    },
    end() {},
    fail() {},
    onClose() {},
  };
  events.handler({}, sink);
  const interactions = new ChInteractions(
    {
      subscribe: () => () => {},
      snapshot: async () => {
        throw new Error("unexpected");
      },
      respond: async (payload) => {
        hostRespondCalls.push(payload);
      },
      request: async () => ({}),
    },
    events,
    () => {},
    {
      onQuestionAnswered: (event) => {
        captured.push(event);
      },
    },
  );
  interactions.update(
    {
      cursor: { epoch: EPOCH, sequence: 1 },
      activeTurnId: "turn-7",
      thread: { id: "thread-r1", status: { type: "active" }, turns: [] },
      turnsPage: { data: [], hasMore: false },
      configuration: {},
      queue: { items: [] },
      interactions: [
        {
          requestId: "q-req-1",
          threadId: "thread-r1",
          kind: "question",
          interaction: {
            type: "question",
            questions: [
              {
                type: "choice",
                id: "q1",
                prompt: "Choose color",
                multiple: true,
                allowOther: false,
                options: [
                  { value: "red", label: "Red" },
                  { value: "blue", label: "Blue" },
                ],
              },
            ],
          },
          request: {
            method: "item/tool/requestUserInput",
            params: { threadId: "thread-r1", turnId: "turn-7" },
          },
        },
      ],
    } as never,
    "remote-session-1",
  );
  assert.equal(pendingInvocations.length, 1);
  events.settle({
    eventId: pendingInvocations[0]!.eventId,
    outcome: {
      kind: "resolved",
      value: { answers: [{ id: "q1", selected: ["Red", "Blue"] }] },
    },
  });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(hostRespondCalls.length, 1);
  assert.deepEqual(captured, [
    {
      sessionId: "remote-session-1",
      threadId: "thread-r1",
      requestId: "q-req-1",
      turnId: "turn-7",
      items: [{ prompt: "Choose color", answers: ["Red", "Blue"] }],
    },
  ]);
  interactions.clear();
});

it("degrades gracefully when a legacy remote Peer returns -32601 for groups/interactions/list or respond", async () => {
  const HOST_ID = "remote-peer:peer-legacy";
  const REMOTE_ROOM_ID = "88888888-8888-4888-8888-888888888881";
  const PROJECTED_ROOM_ID = remoteGroupRoomId(HOST_ID, REMOTE_ROOM_ID);
  const peer = {
    hostId: HOST_ID,
    displayName: "Legacy Peer",
    state: "connected",
    online: true,
    host: {
      request: async () => {
        const err = new Error("Unknown group room method") as Error & { code: number };
        err.code = -32601;
        throw err;
      },
    },
  };
  const rpc = new RpcRegistry();
  const groups = new WebGroups(
    {
      request: async () => {
        throw new Error("unexpected local call");
      },
    },
    { emit: () => undefined },
    {
      peers: () => [peer],
      peer: (hostId) => (hostId === HOST_ID ? peer : undefined),
    },
  );
  groups.register(rpc);

  const listResult = await rpc.dispatch(GROUPS_LIST_INTERACTIONS_METHOD, {
    args: { roomId: PROJECTED_ROOM_ID },
  });
  assert.equal(listResult.ok, true);
  if (listResult.ok) {
    assert.deepEqual(listResult.value, { roomId: PROJECTED_ROOM_ID, interactions: [] });
  }

  const respondResult = await rpc.dispatch(GROUPS_RESPOND_INTERACTION_METHOD, {
    args: {
      roomId: PROJECTED_ROOM_ID,
      memberId: MEMBER_ID,
      requestId: "req-legacy",
      epoch: "epoch-1",
      result: { answers: {} },
    },
  });
  assert.equal(respondResult.ok, false);
  if (!respondResult.ok) {
    assert.equal(respondResult.error.code, "groups/unsupported");
    assert.match(respondResult.error.message, /Legacy Peer/);
  }
  groups.close();
});
