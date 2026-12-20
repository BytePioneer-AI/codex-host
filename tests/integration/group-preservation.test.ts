import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { setImmediate } from "node:timers/promises";
import { MappingStore } from "@codexhost/mapping-store";
import {
  GROUP_NO_REPLY_MARKER,
  GROUPS_LIST_METHOD,
  GROUPS_STOP_METHOD,
  GROUPS_UPDATE_METHOD,
  groupsStopParamsSchema,
  groupsUpdateParamsSchema,
  type GroupMember,
  type GroupMessage,
  type GroupRoom,
} from "@codexhost/shared-contracts";
import { expect, it, onTestFinished, vi } from "vitest";
import {
  GroupRequestError,
  setGroupRpcTransport,
} from "../../apps/web-ui/packages/client/ui-codexhost/src/client/groups/api.js";
import { GroupStore } from "../../apps/web-ui/packages/client/ui-codexhost/src/client/groups/store.js";
import {
  GroupRoomHost,
  type GroupRoomStore,
} from "../../packages/host-runtime/src/group-room-host.js";
import { groupMember, groupRoom } from "../../packages/host-runtime/test/group-chat-fixture.js";

function startHost(store: GroupRoomStore) {
  const busy = new Set<string>();
  const starts: Array<{ threadId: string; context: string }> = [];
  const notifications: Array<{ turnId: string; roomId?: string; silent: boolean }> = [];
  const errors: unknown[] = [];
  const host = new GroupRoomHost({
    store,
    getRole: async () => null,
    getThread: async () => null,
    createThread: async () => {
      throw new Error("Expected an existing member Thread");
    },
    activeTurn: (threadId) => (busy.has(threadId) ? `busy-${threadId}` : null),
    startTurn: async (threadId, context, claimWake) => {
      if (!claimWake()) return null;
      starts.push({ threadId, context });
      return `turn-${starts.length}`;
    },
    changed: () => {},
    onTurnNotification: (event) => notifications.push(event),
    diagnose: (error) => errors.push(error),
  });
  onTestFinished(() => {
    host.close();
    expect(errors).toEqual([]);
  });
  function idle(member: GroupMember) {
    busy.delete(member.threadId);
    host.threadIdle(member.threadId);
  }
  return { host, busy, starts, idle, notifications, errors };
}

async function diskStore() {
  const directory = await mkdtemp(path.join(tmpdir(), "group-preservation-"));
  let store = new MappingStore({ directory });
  onTestFinished(async () => {
    await store.close();
    await rm(directory, { recursive: true, force: true });
  });
  await store.initialize();
  async function reopen() {
    await store.close();
    store = new MappingStore({ directory });
    await store.initialize();
    return store;
  }
  return { store, reopen, directory };
}

async function queuedRoom() {
  const { store, reopen } = await diskStore();
  const humanTarget = groupMember("writer");
  const relayTarget = groupMember("reviewer");
  const sender = groupMember("lead");
  const room = groupRoom([humanTarget, relayTarget, sender]);
  const { roomId } = room;
  await store.saveGroupRoom(room);
  const runtime = startHost(store);
  for (const member of room.members) runtime.busy.add(member.threadId);
  const human = await runtime.host.post({
    roomId,
    content: "draft",
    targetMemberIds: [humanTarget.memberId],
  });
  const relay = await runtime.host.postFromCli(
    { roomId, content: "@reviewer check" },
    [],
    sender.threadId,
  );
  const humanWake = { memberId: humanTarget.memberId, hop: 0, triggerSeq: human.message.seq };
  const pending = [
    humanWake,
    { memberId: relayTarget.memberId, hop: 1, triggerSeq: relay.message.seq },
  ];
  expect((await runtime.host.get({ roomId })).room?.pendingWakes).toEqual(pending);
  expect(runtime.starts).toEqual([]);
  async function restart() {
    runtime.host.close();
    return startHost(await reopen());
  }
  return {
    ...runtime,
    restart,
    roomId,
    humanTarget,
    relayTarget,
    sender,
    pending,
    humanWake,
    history: [human.message, relay.message],
  };
}

it("keeps public history but never dispatches queued human or relay wakes after restart", async () => {
  const { restart, roomId, humanTarget, relayTarget, sender, history } = await queuedRoom();
  const { host, starts, busy, idle } = await restart();
  // Deferred wakes are only visible while the corresponding Thread is busy.
  busy.add(humanTarget.threadId);
  busy.add(relayTarget.threadId);
  const restored = await host.get({ roomId });
  expect(restored.room?.pendingWakes).toBeUndefined();
  expect(restored.messages).toEqual(history);
  expect((await host.list()).rooms[0]?.pendingWakes).toBeUndefined();
  idle(humanTarget);
  idle(relayTarget);
  await host.get({ roomId });
  expect(starts).toEqual([]);
  const fresh = await host.post({
    roomId,
    content: "fresh request",
    targetMemberIds: [sender.memberId],
  });
  await vi.waitFor(async () => {
    const { room } = await host.get({ roomId });
    expect(room?.members.find((m) => m.memberId === sender.memberId)?.lastDeliveredSeq).toBe(
      fresh.message.seq,
    );
  });
  expect(starts).toEqual([
    { threadId: sender.threadId, context: expect.stringContaining("fresh request") },
  ]);
});

it.each(["legacy", "modern"])(
  "shows and dispatches only work left by a %s room stop",
  async (peer) => {
    const { host, starts, idle, roomId, humanTarget, relayTarget, sender, pending, humanWake } =
      await queuedRoom();
    setGroupRpcTransport(async <T>(method: string, args: Record<string, unknown>) => {
      if (method === GROUPS_LIST_METHOD) return (await host.list()) as T;
      if (method === GROUPS_STOP_METHOD) {
        if (peer === "legacy") throw new GroupRequestError("Missing stop", "rpc/method-not-found");
        return (await host.stop(groupsStopParamsSchema.parse(args))) as T;
      }
      if (method === GROUPS_UPDATE_METHOD)
        return (await host.update(groupsUpdateParamsSchema.parse(args))) as T;
      throw new Error(`Unexpected group RPC ${method}`);
    });
    onTestFinished(() => setGroupRpcTransport(undefined));
    const client = new GroupStore({
      selectGroupPanel: () => {},
      closeGroupPanelIfActive: () => {},
      openNativeThread: () => {},
      isGroupPanelActive: () => true,
      markMemberSessionsRead: () => {},
    });
    onTestFinished(() => client.dispose());
    expect((await client.loadRooms())[0]?.pendingWakes).toEqual(pending);
    const stopped = await client.stopRoom(roomId);
    const residual = peer === "legacy" ? [humanWake] : undefined;
    expect(stopped.relayPaused).toBe(true);
    expect(client.store.getSnapshot().rooms[0]?.pendingWakes).toEqual(residual);
    expect((await host.get({ roomId })).room?.pendingWakes).toEqual(residual);

    idle(humanTarget);
    idle(relayTarget);
    if (peer === "legacy") {
      await vi.waitFor(() =>
        expect(starts).toEqual([
          { threadId: humanTarget.threadId, context: expect.stringContaining("draft") },
        ]),
      );
    }
    idle(sender);
    await host.post({ roomId, content: "resume", targetMemberIds: [sender.memberId] });
    await vi.waitFor(() =>
      expect(starts.map((turn) => turn.threadId)).toEqual(
        peer === "legacy" ? [humanTarget.threadId, sender.threadId] : [sender.threadId],
      ),
    );
    expect((await client.refreshRooms())[0]?.pendingWakes).toBeUndefined();
  },
);

// Keep the thousands of single-wake rooms off disk. The Host still packs, claims,
// delivers and completes every wake through its ordinary Thread interface.
function pressureStore(): GroupRoomStore {
  const rooms = new Map<string, GroupRoom>();
  const history = new Map<string, GroupMessage[]>();
  const unexpected = async (): Promise<never> => {
    throw new Error("Unexpected storage operation in reply test");
  };
  return {
    listGroupRooms: async () => structuredClone([...rooms.values()]),
    listGroupRoomsStrict: async () => structuredClone([...rooms.values()]),
    listGroupRoomIds: async () => [...rooms.keys()],
    getGroupRoom: async (id) => structuredClone(rooms.get(id) ?? null),
    getGroupRoomStrict: async (id) => structuredClone(rooms.get(id) ?? null),
    saveGroupRoom: async (room) => {
      rooms.set(room.roomId, structuredClone(room));
      return room;
    },
    appendGroupMessage: async (message) => {
      history.set(message.roomId, [...(history.get(message.roomId) ?? []), message]);
      return message;
    },
    readGroupMessages: async (id, options) => {
      const matches = (history.get(id) ?? []).filter(
        (m) =>
          m.seq >= (options?.fromSeq ?? 1) &&
          m.seq <= (options?.toSeq ?? Infinity) &&
          m.seq < (options?.beforeSeq ?? Infinity),
      );
      const messages = matches.slice(-(options?.limit ?? matches.length));
      return { messages, hasMore: matches.length > messages.length };
    },
    readGroupMemory: async () => "",
    writeGroupMemory: unexpected,
    deleteGroupRoom: unexpected,
    readFormerGroupSeatThreads: unexpected,
  };
}

it("evicts the oldest of 2,049 sticky Threads and keeps a refreshed multi-room reply private", async () => {
  const store = pressureStore();
  const older = groupMember("older", { showInSidebar: false });
  const refreshed = groupMember("refreshed", { showInSidebar: false });
  const observer = groupMember("observer");
  const first = groupRoom([refreshed, older]);
  const second = groupRoom([
    groupMember("older", { threadId: older.threadId, showInSidebar: false }),
    groupMember("refreshed", { threadId: refreshed.threadId, showInSidebar: false }),
    observer,
  ]);
  await store.saveGroupRoom(first);
  await store.saveGroupRoom(second);
  const { host, starts } = startHost(store);
  await host.list();
  async function wake(
    room: GroupRoom,
    member: GroupMember,
    content: string,
    privateMessage = false,
  ) {
    await host.post({
      roomId: room.roomId,
      targetMemberIds: [member.memberId],
      content,
      private: privateMessage,
    });
    // All storage here resolves in microtasks, including the delivery cursor write.
    await setImmediate();
    expect(starts.at(-1)?.threadId).toBe(member.threadId);
    host.turnCompleted(member.threadId, `turn-${starts.length}`, () => GROUP_NO_REPLY_MARKER);
  }
  await wake(first, refreshed, "initial");
  await wake(first, older, "confidential", true);
  async function fillSlot() {
    const worker = groupMember("worker");
    const room = groupRoom([worker]);
    await store.saveGroupRoom(room);
    await wake(room, worker, "work");
  }
  for (let i = 0; i < 2046; i++) await fillSlot();
  expect(starts).toHaveLength(2048);
  const recipient = second.members[1]!;
  await wake(second, recipient, "private request", true);
  expect(host.classifyTurnNotification(older.threadId, "old")).toEqual({ kind: "pending" });
  await fillSlot();
  expect(host.classifyTurnNotification(older.threadId, "probe")).toEqual({ kind: "none" });
  expect(host.classifyTurnNotification(refreshed.threadId, "kept")).toEqual({ kind: "pending" });
  host.turnCompleted(older.threadId, "old", () => "ambiguous reply");
  host.turnCompleted(refreshed.threadId, "kept", () => "@observer private result");
  await setImmediate();
  expect((await host.read({ roomId: first.roomId })).messages.map((m) => m.content)).toEqual([
    "initial",
    "confidential",
  ]);
  const { roomId } = second;
  const { messages } = await host.read({ roomId }, refreshed.threadId);
  expect(messages.map((m) => m.content)).toEqual(["private request", "@observer private result"]);
  expect(messages[1]).toMatchObject({
    sourceTurnId: "kept",
    visibleToMemberIds: [recipient.memberId],
  });
  expect((await host.read({ roomId }, observer.threadId)).messages).toEqual([]);
  expect(starts.some((turn) => turn.threadId === observer.threadId)).toBe(false);
});

it("evicts the oldest pending notification and releases retained ones without a room after detach", async () => {
  const { store } = await diskStore();
  const member = groupMember("writer", { showInSidebar: false, lastDeliveredSeq: 1 });
  const { roomId } = await store.saveGroupRoom(groupRoom([member], { lastSeq: 1 }));
  const { host, notifications } = startHost(store);
  await host.list();
  for (let i = 0; i <= 256; i++) {
    expect(host.classifyTurnNotification(member.threadId, `bg-${i}`)).toEqual({ kind: "pending" });
  }
  host.clearStickyReply(member.threadId);
  for (const turnId of ["bg-0", "bg-1", "bg-256"]) {
    host.turnCompleted(member.threadId, turnId, () => "direct reply");
  }
  expect(notifications.map(({ turnId, roomId }) => [turnId, roomId])).toEqual([
    ["bg-1", undefined],
    ["bg-256", undefined],
  ]);
  expect((await host.read({ roomId })).messages).toEqual([]);
});

it.each([
  { startup: "warm", unrelated: 2048 },
  { startup: "cold", unrelated: 4097 },
  { startup: "partial", unrelated: 2048 },
])(
  "keeps direct replies out of the group after $unrelated unrelated detachments on a $startup Host",
  async ({ startup, unrelated }) => {
    const { store, reopen, directory } = await diskStore();
    const detached = groupMember("writer", { showInSidebar: false });
    const observer = groupMember("observer");
    const { roomId } = await store.saveGroupRoom(groupRoom([detached, observer]));
    const initial = startHost(store);
    await initial.host.list();
    await initial.host.post({
      roomId,
      content: "public work",
      targetMemberIds: [detached.memberId],
    });
    await vi.waitFor(async () => {
      expect((await initial.host.get({ roomId })).room?.members[0]?.lastDeliveredSeq).toBe(1);
    });
    initial.host.turnCompleted(detached.threadId, "turn-1", () => GROUP_NO_REPLY_MARKER);
    await vi.waitFor(() =>
      expect(initial.notifications.some((n) => n.turnId === "turn-1")).toBe(true),
    );

    // Direct input can precede the first room listing on a restarted Host.
    let runtime = initial;
    const file = path.join(directory, "groups", roomId + ".json");
    const saved = await readFile(file);
    if (startup !== "warm") {
      initial.host.close();
      if (startup === "partial") await writeFile(file, "{");
      runtime = startHost(await reopen());
      if (startup === "partial") expect((await runtime.host.list()).rooms).toEqual([]);
    }
    const { host, notifications, starts } = runtime;
    host.clearStickyReply(detached.threadId);
    for (let i = 0; i < unrelated - 1; i++) host.clearStickyReply(`other-${i}`);
    expect(host.classifyTurnNotification(detached.threadId, "before")).toEqual({ kind: "none" });
    host.clearStickyReply("overflow");
    if (startup === "partial") {
      await vi.waitFor(() => expect(runtime.errors).toHaveLength(1));
      runtime.errors.splice(0, 1);
      await writeFile(file, saved);
      await host.list();
    }
    if (startup === "cold") await host.list();
    const classification = host.classifyTurnNotification(detached.threadId, "direct");
    host.turnCompleted(detached.threadId, "direct", () => "private 1:1 answer");
    if (classification.kind === "pending") {
      await vi.waitFor(() => expect(notifications.some((n) => n.turnId === "direct")).toBe(true));
    }
    const beforeWake = await host.read({ roomId }, observer.threadId);

    const previousStarts = starts.length;
    const wake = await host.post({
      roomId,
      content: "resume public work",
      targetMemberIds: [detached.memberId],
    });
    await vi.waitFor(async () => {
      expect((await host.get({ roomId })).room?.members[0]?.lastDeliveredSeq).toBe(
        wake.message.seq,
      );
    });
    expect(starts.slice(previousStarts)).toEqual([
      { threadId: detached.threadId, context: expect.stringContaining("resume public work") },
    ]);
    const turnId = `turn-${starts.length}`;
    host.turnCompleted(detached.threadId, turnId, () => "public result");
    await vi.waitFor(() =>
      expect(notifications).toContainEqual(
        expect.objectContaining({ turnId, roomId, silent: false }),
      ),
    );
    const afterWake = await host.read({ roomId }, observer.threadId);
    expect(afterWake.messages.at(-1)?.content).toBe("public result");
    expect(beforeWake.messages.map((m) => m.content)).toEqual(["public work"]);
    expect((await host.read({ roomId })).messages.map((m) => m.content)).toEqual([
      "public work",
      "resume public work",
      "public result",
    ]);
  },
);
