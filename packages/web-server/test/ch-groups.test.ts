import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { it } from "node:test";
import type { HostClientUpdate } from "@codexhost/desktop-control";
import {
  GROUPS_ADD_MEMBER_METHOD,
  GROUPS_CHANGED_EVENT,
  GROUPS_CREATE_METHOD,
  GROUPS_CREATE_TASK_METHOD,
  GROUPS_DELETE_METHOD,
  GROUPS_DELETE_TASK_METHOD,
  GROUPS_GET_METHOD,
  GROUPS_INSPECT_CWD_METHOD,
  GROUPS_LIST_METHOD,
  GROUPS_LIST_TASKS_METHOD,
  GROUPS_POST_MESSAGE_METHOD,
  GROUPS_READ_MEMORY_METHOD,
  GROUPS_READ_MESSAGES_METHOD,
  GROUPS_REMOVE_MEMBER_METHOD,
  GROUPS_UPDATE_MEMBER_METHOD,
  GROUPS_UPDATE_MEMORY_METHOD,
  GROUPS_UPDATE_METHOD,
  GROUPS_UPDATE_TASK_METHOD,
  GROUP_MEMORY_HARD_MAX_BYTES,
  GROUP_MEMORY_MAX_BYTES,
  GROUP_MEMORY_MIN_BYTES,
  GROUP_TASK_TITLE_MAX_LENGTH,
  type GroupMember,
  type GroupMessage,
  type GroupRoom,
  type GroupTask,
} from "@codexhost/shared-contracts";
import { DesktopChHostClient } from "../src/ch-host-client.ts";
import { REMOTE_GROUPS_LIST_TIMEOUT_MS, WebGroups, remoteGroupRoomId } from "../src/groups.ts";
import { PeerChHostClient } from "../src/peer-ch-host-client.ts";
import { PeerHostClient } from "../src/peer-host-client.ts";
import { remoteSessionId } from "../src/remote-sessions.ts";
import { EventHub, RpcRegistry, type StreamSink } from "../src/transport.ts";
import { FakeChHost, startFakeChDebugger } from "./support/ch-host.ts";

const ROOM_ID = "11111111-1111-4111-8111-111111111111";
const MEMBER_ID = "22222222-2222-4222-8222-222222222222";
const TASK_ID = "77777777-7777-4777-8777-777777777777";
const EPOCH = "44444444-4444-4444-8444-444444444444";
const TIMESTAMP = "2026-12-02T00:00:00.000Z";

const MEMBER: GroupMember = {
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
  lastBoardVersion: 0,
  createdAt: TIMESTAMP,
};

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
  boardVersion: 0,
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

const TASK: GroupTask = {
  taskId: TASK_ID,
  shortId: 1,
  roomId: ROOM_ID,
  title: "Verify retry backoff",
  status: "in_progress",
  needsHuman: true,
  createdByType: "user",
  assignedByType: "user",
  assigneeMemberId: MEMBER_ID,
  progressNote: "Waiting on prod logs",
  sourceMessageSeq: 1,
  createdAt: TIMESTAMP,
  updatedAt: TIMESTAMP,
};

const ALL_GROUP_METHODS = [
  GROUPS_LIST_METHOD,
  GROUPS_GET_METHOD,
  GROUPS_CREATE_METHOD,
  GROUPS_UPDATE_METHOD,
  GROUPS_DELETE_METHOD,
  GROUPS_ADD_MEMBER_METHOD,
  GROUPS_UPDATE_MEMBER_METHOD,
  GROUPS_REMOVE_MEMBER_METHOD,
  GROUPS_POST_MESSAGE_METHOD,
  GROUPS_READ_MESSAGES_METHOD,
  GROUPS_READ_MEMORY_METHOD,
  GROUPS_UPDATE_MEMORY_METHOD,
  GROUPS_LIST_TASKS_METHOD,
  GROUPS_CREATE_TASK_METHOD,
  GROUPS_UPDATE_TASK_METHOD,
  GROUPS_DELETE_TASK_METHOD,
  GROUPS_INSPECT_CWD_METHOD,
] as const;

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
    [GROUPS_DELETE_METHOD]: { deleted: true },
    [GROUPS_ADD_MEMBER_METHOD]: { room: ROOM, member: MEMBER },
    [GROUPS_UPDATE_MEMBER_METHOD]: { room: ROOM, member: { ...MEMBER, status: "muted" } },
    [GROUPS_REMOVE_MEMBER_METHOD]: { room: ROOM },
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
    [GROUPS_LIST_TASKS_METHOD]: {
      roomId: ROOM_ID,
      boardVersion: 1,
      updatedAt: TIMESTAMP,
      tasks: [TASK],
    },
    [GROUPS_CREATE_TASK_METHOD]: {
      room: { ...ROOM, boardVersion: 1 },
      boardVersion: 1,
      task: TASK,
    },
    [GROUPS_UPDATE_TASK_METHOD]: {
      room: { ...ROOM, boardVersion: 2 },
      boardVersion: 2,
      task: { ...TASK, status: "done", needsHuman: false, completedAt: TIMESTAMP },
    },
    [GROUPS_DELETE_TASK_METHOD]: {
      room: { ...ROOM, boardVersion: 3 },
      boardVersion: 3,
      deleted: true,
    },
    [GROUPS_INSPECT_CWD_METHOD]: { isGitRepo: true },
  };
  const rpc = new RpcRegistry();
  const groups = new WebGroups(
    {
      request: async <T>(method: string, params: Record<string, unknown>) => {
        forwarded.push({ method, params });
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
      method: GROUPS_LIST_TASKS_METHOD,
      args: { roomId: ROOM_ID },
      writes: false,
    },
    {
      method: GROUPS_CREATE_TASK_METHOD,
      args: {
        roomId: ROOM_ID,
        title: "Verify retry backoff",
        status: "in_progress",
        assigneeMemberId: MEMBER_ID,
        needsHuman: true,
        progressNote: "Waiting on prod logs",
        sourceMessageSeq: 1,
      },
      writes: true,
    },
    {
      method: GROUPS_UPDATE_TASK_METHOD,
      args: {
        roomId: ROOM_ID,
        taskId: TASK_ID,
        status: "done",
        needsHuman: false,
      },
      writes: true,
    },
    {
      method: GROUPS_DELETE_TASK_METHOD,
      args: { roomId: ROOM_ID, taskId: TASK_ID },
      writes: true,
    },
    {
      method: GROUPS_INSPECT_CWD_METHOD,
      args: { cwd: "/tmp/project" },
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
    { method: GROUPS_POST_MESSAGE_METHOD, args: { roomId: ROOM_ID, content: "   " } },
    { method: GROUPS_READ_MESSAGES_METHOD, args: { roomId: ROOM_ID, limit: 0 } },
    { method: GROUPS_READ_MEMORY_METHOD, args: { roomId: "bad-room" } },
    {
      method: GROUPS_UPDATE_MEMORY_METHOD,
      args: { roomId: ROOM_ID, content: "x".repeat(GROUP_MEMORY_HARD_MAX_BYTES + 1) },
    },
    { method: GROUPS_LIST_TASKS_METHOD, args: { roomId: "bad-room" } },
    {
      method: GROUPS_CREATE_TASK_METHOD,
      args: { roomId: ROOM_ID, title: "x".repeat(GROUP_TASK_TITLE_MAX_LENGTH + 1) },
    },
    {
      method: GROUPS_UPDATE_TASK_METHOD,
      args: { roomId: ROOM_ID, taskId: TASK_ID, status: "unknown" },
    },
    { method: GROUPS_DELETE_TASK_METHOD, args: { roomId: ROOM_ID, taskId: "not-a-uuid" } },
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

it("allows all Group Chat RPC methods through DesktopChHostClient allowlist", async (t) => {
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

  const remoteRoom: GroupRoom = {
    ...ROOM,
    roomId: REMOTE_ROOM_ID,
    title: "Home Remote Group",
    updatedAt: "2026-12-03T00:00:00.000Z",
    members: [{ ...MEMBER, threadId: REMOTE_THREAD_ID }],
  };
  const remoteMessage: GroupMessage = {
    ...MESSAGE,
    roomId: REMOTE_ROOM_ID,
    senderType: "agent",
    senderMemberId: MEMBER_ID,
    senderThreadId: REMOTE_THREAD_ID,
  };
  const remoteTask: GroupTask = {
    ...TASK,
    roomId: REMOTE_ROOM_ID,
  };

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
        if (method === GROUPS_LIST_METHOD) return { rooms: [remoteRoom] } as T;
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
        if (method === GROUPS_LIST_TASKS_METHOD) {
          return {
            roomId: REMOTE_ROOM_ID,
            boardVersion: 1,
            updatedAt: TIMESTAMP,
            tasks: [remoteTask],
          } as T;
        }
        if (method === GROUPS_CREATE_TASK_METHOD) {
          return {
            room: { ...remoteRoom, boardVersion: 1 },
            boardVersion: 1,
            task: remoteTask,
          } as T;
        }
        if (method === GROUPS_UPDATE_TASK_METHOD) {
          return {
            room: { ...remoteRoom, boardVersion: 2 },
            boardVersion: 2,
            task: { ...remoteTask, status: "done", needsHuman: false, completedAt: TIMESTAMP },
          } as T;
        }
        if (method === GROUPS_DELETE_TASK_METHOD) {
          return {
            room: { ...remoteRoom, boardVersion: 3 },
            boardVersion: 3,
            deleted: true,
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
      request: async <T>(method: string) => {
        if (method === GROUPS_LIST_METHOD) return { rooms: [ROOM] } as T;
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

  const listResult = await rpc.dispatch(GROUPS_LIST_METHOD, { args: {} });
  assert.ok(listResult.ok);
  const listValue = listResult.value as { rooms: GroupRoom[]; failedHostIds?: string[] };
  const listed = listValue.rooms;
  assert.deepEqual(listValue.failedHostIds, ["remote-peer:peer-legacy"]);
  assert.equal(listed.length, 2);
  assert.equal(listed[0]?.roomId, PROJECTED_ROOM_ID);
  assert.equal(listed[0]?.members[0]?.threadId, PROJECTED_THREAD_ID);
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

  const remoteTasksList = await rpc.dispatch(GROUPS_LIST_TASKS_METHOD, {
    args: { roomId: PROJECTED_ROOM_ID },
  });
  assert.ok(remoteTasksList.ok);
  assert.deepEqual(remoteTasksList.value, {
    roomId: PROJECTED_ROOM_ID,
    boardVersion: 1,
    updatedAt: TIMESTAMP,
    tasks: [{ ...remoteTask, roomId: PROJECTED_ROOM_ID }],
  });
  assert.deepEqual(remoteCalls.at(-1), {
    method: GROUPS_LIST_TASKS_METHOD,
    params: { roomId: REMOTE_ROOM_ID },
  });

  const remoteTaskCreate = await rpc.dispatch(GROUPS_CREATE_TASK_METHOD, {
    args: { roomId: PROJECTED_ROOM_ID, title: "Verify retry backoff", assigneeMemberId: MEMBER_ID },
  });
  assert.ok(remoteTaskCreate.ok);
  assert.equal((remoteTaskCreate.value as { room: GroupRoom }).room.roomId, PROJECTED_ROOM_ID);
  assert.equal((remoteTaskCreate.value as { task: GroupTask }).task.roomId, PROJECTED_ROOM_ID);
  assert.deepEqual(remoteCalls.at(-1), {
    method: GROUPS_CREATE_TASK_METHOD,
    params: { roomId: REMOTE_ROOM_ID, title: "Verify retry backoff", assigneeMemberId: MEMBER_ID },
  });
  assert.deepEqual(emitted.at(-1), {
    event: GROUPS_CHANGED_EVENT,
    args: [{ roomId: PROJECTED_ROOM_ID }],
  });

  const remoteTaskUpdate = await rpc.dispatch(GROUPS_UPDATE_TASK_METHOD, {
    args: { roomId: PROJECTED_ROOM_ID, taskId: TASK_ID, status: "done", needsHuman: false },
  });
  assert.ok(remoteTaskUpdate.ok);
  assert.equal((remoteTaskUpdate.value as { room: GroupRoom }).room.roomId, PROJECTED_ROOM_ID);
  assert.equal((remoteTaskUpdate.value as { task: GroupTask }).task.roomId, PROJECTED_ROOM_ID);
  assert.deepEqual(remoteCalls.at(-1), {
    method: GROUPS_UPDATE_TASK_METHOD,
    params: { roomId: REMOTE_ROOM_ID, taskId: TASK_ID, status: "done", needsHuman: false },
  });
  assert.deepEqual(emitted.at(-1), {
    event: GROUPS_CHANGED_EVENT,
    args: [{ roomId: PROJECTED_ROOM_ID }],
  });

  const remoteTaskDelete = await rpc.dispatch(GROUPS_DELETE_TASK_METHOD, {
    args: { roomId: PROJECTED_ROOM_ID, taskId: TASK_ID },
  });
  assert.ok(remoteTaskDelete.ok);
  assert.equal((remoteTaskDelete.value as { room: GroupRoom }).room.roomId, PROJECTED_ROOM_ID);
  assert.deepEqual(remoteCalls.at(-1), {
    method: GROUPS_DELETE_TASK_METHOD,
    params: { roomId: REMOTE_ROOM_ID, taskId: TASK_ID },
  });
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
