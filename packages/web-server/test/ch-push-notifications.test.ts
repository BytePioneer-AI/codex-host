import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import webpush from "web-push";
import type { HostClientUpdate } from "@codexhost/desktop-control";
import type { ClientInteraction } from "@codexhost/shared-contracts";
import {
  ChPushNotifications,
  type ChPushNotificationOptions,
} from "../src/ch-push-notifications.ts";
import {
  GroupSidebarVisibility,
  resolveGroupMemberSidebarMuteDecision,
} from "../src/group-sidebar-visibility.ts";
import { PushNotifier, type PushMessage } from "../src/push.ts";
import { DataDir } from "../src/store.ts";
import { RpcRegistry } from "../src/transport.ts";
import { remoteGroupRoomId } from "../src/groups.ts";
import { remoteSessionId } from "../src/remote-sessions.ts";
import { FakeChChannel } from "./support/ch-channel.ts";

function fixture(options?: ChPushNotificationOptions) {
  const host = new FakeChChannel();
  const row = host.add("thread/id", "/workspace", "My task");
  const messages: PushMessage[] = [];
  const push = {
    subscriptionCount: 1,
    hasMutedChildSessions: false,
    async notify(message: PushMessage) {
      messages.push(message);
      return 1;
    },
  };
  const notifications = new ChPushNotifications(host.realtime, push, options);
  const emit = (event: HostClientUpdate) => {
    for (const listener of host.listeners) listener(event);
  };
  return { host, row, push, messages, notifications, emit };
}

for (const owner of ["external", "codex"])
  it(`pushes ${owner} completion without any browser or history follower`, async (t) => {
    const f = fixture();
    t.after(() => f.notifications.close());
    if (owner === "codex") f.row.modelProvider = "openai";
    await delay(0);
    assert.equal(f.messages.length, 0, "startup must not notify for old history");
    assert.equal(f.host.snapshots, 0);
    f.host.changed(f.row.id, "turn/completed");
    await delay(0);
    assert.deepEqual(f.messages, [
      {
        kind: "turn",
        title: "My task",
        body: "已回复",
        tag: f.row.id,
        sessionId: f.row.id,
        url: "./?session=thread%2Fid",
      },
    ]);
    assert.deepEqual(f.host.snapshotOptions, [{ truncateToolOutput: true }]);
    assert.equal(f.host.answers.length, 0, "notifications must not answer interactions");
  });

it("reports failures, ignores interrupted turns and deduplicates terminal invalidations", async (t) => {
  const f = fixture();
  t.after(() => f.notifications.close());
  f.row.turns = [{ id: "failed", status: "failed", items: [] }];
  f.host.changed(f.row.id, "turn/completed");
  f.host.changed(f.row.id, "turn/completed");
  await delay(0);
  assert.deepEqual(
    f.messages.map((message) => message.kind),
    ["error"],
  );
  assert.equal(f.messages[0]?.title, "My task");
  assert.equal(f.messages[0]?.body, "运行失败");
  f.row.turns = [{ id: "cancelled", status: "interrupted", items: [] }];
  f.host.changed(f.row.id, "turn/completed");
  await delay(0);
  assert.equal(f.messages.length, 1);
  f.row.turns = [
    { id: "failed", status: "failed", items: [] },
    { id: "next", status: "completed", items: [] },
    { id: "queued", status: "inProgress", items: [] },
  ];
  f.host.changed(f.row.id, "turn/completed");
  await delay(0);
  assert.deepEqual(
    f.messages.map((message) => message.kind),
    ["error", "turn"],
  );
});

it("delivers restored notifications once per original turn", async (t) => {
  const f = fixture();
  t.after(() => f.notifications.close());
  const emit = (method: string, status: string) =>
    f.emit({
      type: "changed",
      cursor: { epoch: f.host.epoch, sequence: ++f.host.sequence },
      threadId: f.row.id,
      method,
      completedTurn: { id: status, status },
    });
  for (const status of ["failed", "completed"]) emit("codexhost/turn/notification", status);
  await delay(0);
  assert.deepEqual(
    f.messages.map(({ kind }) => kind),
    ["error", "turn"],
  );
  emit("turn/completed", "failed");
  emit("codexhost/turn/notification", "completed");
  await delay(0);
  assert.equal(f.messages.length, 2);
});

it("reports the parent's failure if a suppressed success overtakes its snapshot read", async (t) => {
  const f = fixture();
  t.after(() => f.notifications.close());
  const failure = { id: "draft", status: "failed" };
  const success = { id: "follow-up", status: "completed" };
  for (const turn of [failure, success]) {
    f.row.turns.push({ ...turn, items: [] });
    f.emit({
      type: "changed",
      cursor: { epoch: f.host.epoch, sequence: ++f.host.sequence },
      threadId: f.row.id,
      method: "turn/completed",
      completedTurn: turn,
      ...(turn === success ? { delegationNotificationSuppressed: true } : {}),
    });
  }
  await delay(0);
  assert.deepEqual(
    f.messages.map(({ kind }) => kind),
    ["error"],
  );
});

it("keeps pending interactions on delegation-suppressed completions for online and push subscribers", async (t) => {
  const online: PushMessage[] = [];
  const f = fixture({ onNotification: (message) => online.push(message) });
  t.after(() => f.notifications.close());
  for (const status of ["completed", "failed"] as const) {
    f.row.turns = [{ id: status, status, items: [] }];
    f.host.pending =
      status === "completed"
        ? [
            {
              threadId: f.row.id,
              requestId: 1,
              kind: "approval",
              interaction: { type: "approval", title: "Allow?", actions: [] },
              request: { method: "item/commandExecution/requestApproval" },
            },
          ]
        : [
            {
              threadId: f.row.id,
              requestId: 2,
              kind: "question",
              interaction: { type: "question", title: "Which option?", questions: [] },
              request: { method: "item/tool/requestUserInput" },
            },
          ];
    f.emit({
      type: "changed",
      cursor: { epoch: f.host.epoch, sequence: ++f.host.sequence },
      threadId: f.row.id,
      method: "turn/completed",
      delegationNotificationSuppressed: true,
    });
    await delay(0);
  }
  assert.deepEqual(
    f.messages.map(({ kind }) => kind),
    ["approval", "question"],
  );
  assert.deepEqual(online, f.messages);
});

for (const [method, kind] of [
  ["item/commandExecution/requestApproval", "approval"],
  ["item/fileChange/requestApproval", "approval"],
  ["mcpServer/elicitation/request", "approval"],
  ["item/tool/requestUserInput", "question"],
  ["codexhost/thread/questions/updated", "question"],
] as const)
  it(`pushes current ${kind} on ${method}, only once per request`, async (t) => {
    const f = fixture();
    t.after(() => f.notifications.close());
    const pending: ClientInteraction = {
      threadId: f.row.id,
      requestId: -42,
      kind,
      interaction:
        kind === "approval"
          ? { type: "approval", title: "Allow command?", actions: [] }
          : { type: "question", title: "Choose an option", questions: [] },
      request: { method },
    };
    f.host.pending = [pending];
    f.host.changed(f.row.id, method);
    f.host.changed(f.row.id, method);
    await delay(0);
    assert.equal(f.messages.length, 1);
    assert.equal(f.messages[0]?.kind, kind);
    assert.equal(f.messages[0]?.title, "My task");
    assert.equal(f.messages[0]?.body, kind === "approval" ? "待授权" : "待回答");
    assert.equal(f.host.answers.length, 0);
    f.host.pending = [];
    f.host.changed(f.row.id, method);
    await delay(0);
    assert.equal(f.messages.length, 1, "resolved interactions must not notify");
    f.host.pending = [{ ...pending, requestId: -43 }];
    f.host.changed(f.row.id, method);
    await delay(0);
    assert.equal(f.messages.length, 2);
  });

it("does not read token deltas or read any state without push subscribers", async (t) => {
  const f = fixture();
  t.after(() => f.notifications.close());
  for (let n = 0; n < 100; n++) f.host.changed(f.row.id);
  f.push.subscriptionCount = 0;
  f.host.changed(f.row.id, "turn/completed");
  f.host.changed(f.row.id, "item/tool/requestUserInput");
  await delay(0);
  assert.equal(f.host.snapshots, 0);
  assert.equal(f.messages.length, 0);
  f.push.subscriptionCount = 1;
  f.host.changed(f.row.id, "turn/completed");
  await delay(0);
  assert.equal(f.messages.length, 1);
});

it("accepts journal replay after reconnect without resending a completed turn", async (t) => {
  const f = fixture();
  t.after(() => f.notifications.close());
  f.host.changed(f.row.id, "turn/completed");
  await delay(0);
  f.emit({ type: "connection", online: false });
  f.emit({ type: "connection", online: true });
  const cursor = { epoch: f.host.epoch, sequence: 2 };
  f.emit({ type: "hello", version: 1, cursor, reset: false });
  f.emit({ type: "changed", cursor, threadId: f.row.id, method: "turn/completed" });
  await delay(0);
  assert.equal(f.messages.length, 1);
  // A duplicate delivery of the same event must not even read a snapshot.
  const snapshots = f.host.snapshots;
  f.emit({ type: "changed", cursor, threadId: f.row.id, method: "turn/completed" });
  await delay(0);
  assert.equal(f.host.snapshots, snapshots);
  f.row.turns.push({ id: "new", status: "completed", items: [] });
  const next = { epoch: f.host.epoch, sequence: 3 };
  f.emit({ type: "hello", version: 1, cursor: next, reset: false });
  f.emit({ type: "changed", cursor: next, threadId: f.row.id, method: "turn/completed" });
  await delay(0);
  assert.equal(f.messages.length, 2, "unseen completions in replay still notify");
});

for (const action of ["disconnect", "epoch", "close"])
  it(`discards an in-flight snapshot on ${action}`, async (t) => {
    const f = fixture();
    t.after(() => f.notifications.close());
    const gate = Promise.withResolvers<undefined>();
    f.host.delaySnapshot = () => gate.promise;
    f.host.changed(f.row.id, "turn/completed");
    await delay(0);
    assert.equal(f.host.snapshots, 1);
    if (action === "disconnect") f.host.connection(false);
    else if (action === "epoch") {
      f.host.epoch = randomUUID();
      f.host.connection(true);
    } else f.notifications.close();
    gate.resolve(undefined);
    await delay(0);
    assert.equal(f.messages.length, 0);
    if (action === "close") assert.equal(f.host.listeners.size, 0);
  });

it("broadcasts deduplicated notifications to online listeners even with zero Web Push subscriptions", async (t) => {
  const online: PushMessage[] = [];
  let connectedClients = 0;
  const f = fixture({
    onNotification: (message) => online.push(message),
    hasListeners: () => connectedClients > 0,
  });
  t.after(() => f.notifications.close());

  f.push.subscriptionCount = 0;
  f.host.changed(f.row.id, "turn/completed");
  await delay(0);
  assert.equal(
    f.host.snapshots,
    0,
    "must skip snapshot when neither push nor online listeners exist",
  );
  assert.equal(online.length, 0);
  assert.equal(f.messages.length, 0);

  connectedClients = 1;
  f.host.changed(f.row.id, "turn/completed");
  f.host.changed(f.row.id, "turn/completed");
  await delay(0);
  assert.equal(f.messages.length, 0, "must not call push.notify when subscriptionCount is 0");
  assert.deepEqual(online, [
    {
      kind: "turn",
      title: "My task",
      body: "已回复",
      tag: f.row.id,
      sessionId: f.row.id,
      url: "./?session=thread%2Fid",
    },
  ]);

  f.push.subscriptionCount = 1;
  f.row.turns.push({ id: "turn-2", status: "failed", items: [] });
  f.host.changed(f.row.id, "turn/completed");
  await delay(0);
  assert.equal(online.length, 2);
  assert.equal(f.messages.length, 1);
  assert.equal(online[1]?.kind, "error");
  assert.equal(f.messages[0]?.kind, "error");
});

it("maps remote Peer notifications with remoteSessionId to avoid local threadId collisions", async (t) => {
  const online: PushMessage[] = [];
  const hostId = "remote-peer:peer-42";
  const f = fixture({
    onNotification: (message) => online.push(message),
    hasListeners: () => true,
    sessionId: (threadId) => remoteSessionId(hostId, threadId),
  });
  t.after(() => f.notifications.close());
  f.push.subscriptionCount = 0;

  f.host.changed(f.row.id, "turn/completed");
  await delay(0);

  const expectedId = remoteSessionId(hostId, f.row.id);
  assert.notEqual(expectedId, f.row.id);
  assert.deepEqual(online, [
    {
      kind: "turn",
      title: "My task",
      body: "已回复",
      tag: expectedId,
      sessionId: expectedId,
      url: `./?session=${encodeURIComponent(expectedId)}`,
    },
  ]);
});

it("routes group-originated completions to roomId, suppresses silent [[NO_REPLY]], and maps remote rooms", async (t) => {
  const online: PushMessage[] = [];
  const hostId = "remote-peer:peer-42";
  const f = fixture({
    onNotification: (message) => online.push(message),
    hasListeners: () => true,
    sessionId: (threadId) => remoteSessionId(hostId, threadId),
    roomId: (roomId) => remoteGroupRoomId(hostId, roomId),
  });
  t.after(() => f.notifications.close());

  // Pending group turn/completed must wait for group-turn-notification instead of firing a 1:1 push.
  const seq1 = ++f.host.sequence;
  f.emit({
    type: "changed",
    cursor: { epoch: f.host.epoch, sequence: seq1 },
    threadId: f.row.id,
    method: "turn/completed",
    groupNotificationPending: true,
  });
  await delay(0);
  assert.equal(f.messages.length, 0);
  assert.equal(online.length, 0);

  // Silent [[NO_REPLY]] settlement suppresses the notification completely.
  const seq2 = ++f.host.sequence;
  f.emit({
    type: "group-turn-notification",
    cursor: { epoch: f.host.epoch, sequence: seq2 },
    threadId: f.row.id,
    turnId: "turn-1",
    roomId: "room-abc",
    silent: true,
  });
  await delay(0);
  assert.equal(f.messages.length, 0);
  assert.equal(online.length, 0);

  // Legacy group-turn-notification missing turnId AND failed must not fall back to an older turn.
  const seqMissingLegacy = ++f.host.sequence;
  f.emit({
    type: "group-turn-notification",
    cursor: { epoch: f.host.epoch, sequence: seqMissingLegacy },
    threadId: f.row.id,
    turnId: "missing-legacy-turn",
    roomId: "room-abc",
    silent: false,
  });
  await delay(0);
  assert.equal(f.messages.length, 0);
  assert.equal(online.length, 0);

  // Replayed group-turn-notification whose turnId scrolled past the 5-turn turnsPage still
  // generates exact completed/failed notifications from event.failed and deduplicates by turnId.
  const seqOverflowDone = ++f.host.sequence;
  f.emit({
    type: "group-turn-notification",
    cursor: { epoch: f.host.epoch, sequence: seqOverflowDone },
    threadId: f.row.id,
    turnId: "overflow-turn-done",
    roomId: "room-abc",
    silent: false,
    failed: false,
  });
  const seqOverflowDoneDup = ++f.host.sequence;
  f.emit({
    type: "group-turn-notification",
    cursor: { epoch: f.host.epoch, sequence: seqOverflowDoneDup },
    threadId: f.row.id,
    turnId: "overflow-turn-done",
    roomId: "room-abc",
    silent: false,
    failed: false,
  });
  const seqOverflowFailed = ++f.host.sequence;
  f.emit({
    type: "group-turn-notification",
    cursor: { epoch: f.host.epoch, sequence: seqOverflowFailed },
    threadId: f.row.id,
    turnId: "overflow-turn-failed",
    roomId: "room-abc",
    silent: false,
    failed: true,
  });
  await delay(0);
  assert.equal(f.messages.length, 2);
  assert.equal(f.messages[0]?.kind, "turn");
  assert.equal(f.messages[0]?.body, "已回复");
  assert.equal(f.messages[1]?.kind, "error");
  assert.equal(f.messages[1]?.body, "运行失败");
  f.messages.length = 0;
  online.length = 0;

  // Non-silent group reply attaches mapped remote roomId and `./?room=...` URL.
  f.row.turns.push({ id: "turn-2", status: "completed", items: [] });
  const seq3 = ++f.host.sequence;
  f.emit({
    type: "changed",
    cursor: { epoch: f.host.epoch, sequence: seq3 },
    threadId: f.row.id,
    method: "turn/completed",
    groupNotificationPending: true,
  });
  const seq4 = ++f.host.sequence;
  f.emit({
    type: "group-turn-notification",
    cursor: { epoch: f.host.epoch, sequence: seq4 },
    threadId: f.row.id,
    turnId: "turn-2",
    roomId: "room-abc",
    silent: false,
  });
  await delay(0);

  const expectedSessionId = remoteSessionId(hostId, f.row.id);
  const expectedRoomId = remoteGroupRoomId(hostId, "room-abc");
  const expectedMessage: PushMessage = {
    kind: "turn",
    title: "My task",
    body: "已回复",
    tag: expectedSessionId,
    sessionId: expectedSessionId,
    roomId: expectedRoomId,
    url: `./?room=${encodeURIComponent(expectedRoomId)}`,
  };
  assert.deepEqual(f.messages, [expectedMessage]);
  assert.deepEqual(online, [expectedMessage]);

  // Synchronous groupNotificationSuppressed on changed also suppresses without reading snapshot.
  const snapshotsBefore = f.host.snapshots;
  const seq5 = ++f.host.sequence;
  f.emit({
    type: "changed",
    cursor: { epoch: f.host.epoch, sequence: seq5 },
    threadId: f.row.id,
    method: "turn/completed",
    groupNotificationSuppressed: true,
  });
  await delay(0);
  assert.equal(f.host.snapshots, snapshotsBefore);
  assert.equal(f.messages.length, 1);

  // Failed group-turn-notification attaches mapped roomId and `./?room=...` URL.
  f.row.turns.push({ id: "turn-3", status: "failed", items: [] });
  const seq6 = ++f.host.sequence;
  f.emit({
    type: "group-turn-notification",
    cursor: { epoch: f.host.epoch, sequence: seq6 },
    threadId: f.row.id,
    turnId: "turn-3",
    roomId: "room-abc",
    silent: false,
    failed: true,
  });
  await delay(0);
  assert.equal(f.messages.length, 2);
  assert.equal(f.messages[1]?.kind, "error");
  assert.equal(f.messages[1]?.roomId, expectedRoomId);
  assert.equal(f.messages[1]?.url, `./?room=${encodeURIComponent(expectedRoomId)}`);
});

it("mutes delegated and native children only on opted-in devices across subscription refresh", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "codexhost-child-push-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const data = new DataDir(root);
  const subscribe = async (push: PushNotifier, device: string, options = {}) => {
    const rpc = new RpcRegistry();
    push.register(rpc);
    const subscription = {
      endpoint: "https://push.test/" + device,
      keys: { p256dh: "p", auth: "a" },
    };
    const result = await rpc.dispatch("codexhost/pushSubscribe", {
      args: { subscription, ...options },
    });
    assert.equal(result.ok, true);
  };
  const initial = new PushNotifier(data);
  await subscribe(initial, "all");
  await subscribe(initial, "quiet", { muteChildSessions: true });
  await subscribe(initial, "quiet");
  await subscribe(initial, "renewed", { previousEndpoint: "https://push.test/quiet" });
  const push = new PushNotifier(data);
  const host = new FakeChChannel();
  const parent = host.add("parent", "/workspace");
  const child = host.add("child", "/workspace");
  const native = host.add("native", "/workspace");
  native.parentThreadId = child.id;
  const spawned = host.add("spawned", "/workspace");
  Object.assign(spawned, { modelProvider: "openai", threadSource: "subAgentThreadSpawn" });
  host.pending = [
    {
      threadId: child.id,
      requestId: 1,
      kind: "approval",
      interaction: { type: "approval", title: "Allow?", actions: [] },
      request: { method: "item/commandExecution/requestApproval" },
    },
  ];
  const notifications = new ChPushNotifications(
    {
      ...host.realtime,
      request: async <T>() => ({ parents: { [child.id]: parent.id } }) as T,
    },
    push,
  );
  t.after(() => notifications.close());
  const deliveries: string[] = [];
  t.mock.method(
    webpush,
    "sendNotification",
    async ({ endpoint }: { endpoint: string }, payload: string) => {
      const message = JSON.parse(payload) as PushMessage;
      deliveries.push([endpoint.split("/").pop(), message.sessionId, message.kind].join(":"));
    },
  );
  for (const row of [parent, child, native, spawned]) host.changed(row.id, "turn/completed");
  await delay(0);
  assert.deepEqual(deliveries.sort(), [
    "all:child:approval",
    "all:child:turn",
    "all:native:turn",
    "all:parent:turn",
    "all:spawned:turn",
    "renewed:parent:turn",
  ]);
  await subscribe(push, "renewed", { muteChildSessions: false });
  native.turns.push({ id: "again", status: "failed", items: [] });
  host.changed(native.id, "turn/completed");
  await delay(0);
  assert.deepEqual(deliveries.slice(-2).sort(), ["all:native:error", "renewed:native:error"]);
});

it("derives stable, distinct eventIds for approval -> question -> turn and across local vs peers", async (t) => {
  const localEvents: Array<{ message: PushMessage; eventId: string }> = [];
  const local = fixture({
    onNotification: (message, meta) => localEvents.push({ message, eventId: meta.eventId }),
    hasListeners: () => true,
  });
  t.after(() => local.notifications.close());
  local.push.subscriptionCount = 0;

  local.host.pending = [
    {
      threadId: local.row.id,
      requestId: 101,
      kind: "approval",
      interaction: { type: "approval", title: "Run command?", actions: [] },
      request: { method: "item/commandExecution/requestApproval" },
    },
  ];
  local.host.changed(local.row.id, "item/commandExecution/requestApproval");
  await delay(0);

  local.host.pending = [
    {
      threadId: local.row.id,
      requestId: 102,
      kind: "question",
      interaction: { type: "question", title: "Pick option", questions: [] },
      request: { method: "item/tool/requestUserInput" },
    },
  ];
  local.host.changed(local.row.id, "item/tool/requestUserInput");
  await delay(0);

  local.host.pending = [];
  local.row.turns = [{ id: "turn-final", status: "completed", items: [] }];
  local.host.changed(local.row.id, "turn/completed");
  await delay(0);

  assert.deepEqual(
    localEvents.map((entry) => entry.message.kind),
    ["approval", "question", "turn"],
  );
  const localIds = localEvents.map((entry) => entry.eventId);
  assert.equal(new Set(localIds).size, 3, "consecutive events in one session must have unique IDs");
  for (const id of localIds) {
    assert.match(id, /^[0-9a-f]{32}$/u);
    assert.notEqual(id, local.row.id, "eventId must never reuse tag/sessionId");
    assert.equal(id.includes("/workspace"), false, "eventId must not leak internal paths");
  }

  // Re-observing the same business event yields the exact same eventId.
  const replayEvents: string[] = [];
  const second = new ChPushNotifications(local.host.realtime, local.push, {
    onNotification: (_message, meta) => replayEvents.push(meta.eventId),
    hasListeners: () => true,
  });
  t.after(() => second.close());
  local.host.changed(local.row.id, "turn/completed");
  await delay(0);
  assert.deepEqual(replayEvents, [localIds[2]]);

  // Same raw epoch/threadId/turnId across local and two different peers must produce distinct eventIds
  // and keep opaque remote sessionId/roomId untouched.
  const peerIds: string[] = [];
  for (const peerHostId of ["remote-peer:peer-a", "remote-peer:peer-b"]) {
    const peer = fixture({
      onNotification: (message, meta) => {
        assert.equal(message.sessionId, remoteSessionId(peerHostId, peer.row.id));
        peerIds.push(meta.eventId);
      },
      hasListeners: () => true,
      sessionId: (threadId) => remoteSessionId(peerHostId, threadId),
      roomId: (roomId) => remoteGroupRoomId(peerHostId, roomId),
    });
    t.after(() => peer.notifications.close());
    peer.push.subscriptionCount = 0;
    peer.host.epoch = local.host.epoch;
    peer.emit({
      type: "hello",
      version: 1,
      cursor: { epoch: peer.host.epoch, sequence: 0 },
      reset: true,
    });
    peer.row.turns = [{ id: "turn-final", status: "completed", items: [] }];
    peer.host.changed(peer.row.id, "turn/completed");
    await delay(0);
  }
  assert.equal(
    new Set([localIds[2], ...peerIds]).size,
    3,
    "local and distinct peers must never collide on eventId",
  );
});

it("attaches hostId, hostName, and host-scoped click URLs for session and room notifications", async (t) => {
  const f = fixture({
    hostId: () => "host-alpha-123",
    hostName: () => "Studio Mac",
  });
  t.after(() => f.notifications.close());

  f.host.changed(f.row.id, "turn/completed");
  await delay(0);
  assert.deepEqual(f.messages, [
    {
      kind: "turn",
      title: "My task",
      body: "已回复",
      hostId: "host-alpha-123",
      hostName: "Studio Mac",
      tag: f.row.id,
      sessionId: f.row.id,
      url: "./?hostId=host-alpha-123&session=thread%2Fid",
    },
  ]);

  f.row.turns.push({ id: "group-turn-1", status: "completed", items: [] });
  f.emit({
    type: "group-turn-notification",
    cursor: { epoch: f.host.epoch, sequence: ++f.host.sequence },
    threadId: f.row.id,
    turnId: "group-turn-1",
    roomId: "room/42",
    silent: false,
  });
  await delay(0);
  assert.equal(f.messages.length, 2);
  assert.equal(f.messages[1]?.hostId, "host-alpha-123");
  assert.equal(f.messages[1]?.hostName, "Studio Mac");
  assert.equal(f.messages[1]?.roomId, "room/42");
  assert.equal(f.messages[1]?.url, "./?hostId=host-alpha-123&room=room%2F42");
});

it("passes peer-invariant APNs collapseId for identical events without leaking it to Web Push", async (t) => {
  const source = new FakeChChannel();
  const row = source.add("thread-same-id", "/workspace", "Shared task");
  const webMessagesLocal: PushMessage[] = [];
  const webMessagesPeer: PushMessage[] = [];
  const apnsLocal: PushMessage[] = [];
  const apnsPeerA: PushMessage[] = [];
  const apnsPeerB: PushMessage[] = [];
  const eventLocal: PushMessage[] = [];
  const eventPeerA: PushMessage[] = [];

  const makeApns = (sink: PushMessage[]) => ({
    hasActiveAlertDevices: true,
    async notify(message: PushMessage) {
      sink.push(message);
      return 1;
    },
  });
  const makeWebPush = (sink: PushMessage[]) => ({
    subscriptionCount: 1,
    hasMutedChildSessions: false,
    async notify(message: PushMessage) {
      sink.push(message);
      return 1;
    },
  });

  const localNotifier = new ChPushNotifications(source.realtime, makeWebPush(webMessagesLocal), {
    apns: makeApns(apnsLocal),
    onNotification: (msg) => eventLocal.push(msg),
    hostId: () => "relay-b",
  });
  const peerANotifier = new ChPushNotifications(source.realtime, makeWebPush(webMessagesPeer), {
    apns: makeApns(apnsPeerA),
    onNotification: (msg) => eventPeerA.push(msg),
    hostId: () => "relay-a",
    sessionId: (id) => remoteSessionId("remote-peer:alpha", id),
    roomId: (id) => remoteGroupRoomId("remote-peer:alpha", id),
  });
  const peerBNotifier = new ChPushNotifications(source.realtime, makeWebPush([]), {
    apns: makeApns(apnsPeerB),
    hostId: () => "relay-c",
    sessionId: (id) => remoteSessionId("remote-peer:beta-different", id),
    roomId: (id) => remoteGroupRoomId("remote-peer:beta-different", id),
  });
  t.after(() => {
    localNotifier.close();
    peerANotifier.close();
    peerBNotifier.close();
  });

  // 1. Approval interaction
  source.pending = [
    {
      threadId: row.id,
      requestId: 101,
      kind: "approval",
      interaction: { type: "approval", title: "Approve?", actions: [] },
      request: { method: "item/commandExecution/requestApproval" },
    },
  ];
  source.changed(row.id, "item/commandExecution/requestApproval");
  await delay(0);

  // 2. Question interaction
  source.pending = [
    {
      threadId: row.id,
      requestId: 102,
      kind: "question",
      interaction: { type: "question", title: "Pick one", questions: [] },
      request: { method: "item/tool/requestUserInput" },
    },
  ];
  source.changed(row.id, "item/tool/requestUserInput");
  await delay(0);

  // 3. Turn completion
  source.pending = [];
  row.turns = [{ id: "turn-1", status: "completed", items: [] }];
  source.changed(row.id, "turn/completed");
  await delay(0);

  // 4. Group turn notification
  row.turns.push({ id: "turn-group-1", status: "completed", items: [] });
  for (const listener of source.listeners) {
    listener({
      type: "group-turn-notification",
      cursor: { epoch: source.epoch, sequence: ++source.sequence },
      threadId: row.id,
      turnId: "turn-group-1",
      roomId: "room-42",
      silent: false,
    });
  }
  await delay(0);

  assert.equal(apnsLocal.length, 4);
  assert.equal(apnsPeerA.length, 4);
  assert.equal(apnsPeerB.length, 4);

  for (let i = 0; i < 4; i += 1) {
    const idLocal = apnsLocal[i]?.collapseId;
    const idA = apnsPeerA[i]?.collapseId;
    const idB = apnsPeerB[i]?.collapseId;
    assert.ok(typeof idLocal === "string" && idLocal.length > 0);
    assert.ok(Buffer.byteLength(idLocal) <= 64);
    assert.equal(idA, idLocal, `event ${String(i)}: peer A collapseId must match source host`);
    assert.equal(idB, idLocal, `event ${String(i)}: peer B collapseId must match source host`);
    // Single-bind A preserves hostId and mapped sessionId/roomId for deep-link navigation.
    assert.equal(apnsPeerA[i]?.hostId, "relay-a");
    assert.equal(apnsPeerA[i]?.sessionId, remoteSessionId("remote-peer:alpha", row.id));
    assert.equal(apnsPeerA[i]?.tag, remoteSessionId("remote-peer:alpha", row.id));
    // Web Push and EventHub messages keep their original shape without collapseId.
    assert.equal("collapseId" in webMessagesLocal[i]!, false);
    assert.equal("collapseId" in webMessagesPeer[i]!, false);
    assert.equal("collapseId" in eventLocal[i]!, false);
    assert.equal("collapseId" in eventPeerA[i]!, false);
  }

  // Distinct events on the same session must never collapse into each other.
  assert.equal(
    new Set(apnsLocal.map((msg) => msg.collapseId)).size,
    4,
    "approval, question, turn, and group-turn must produce distinct collapseIds",
  );

  // Same threadId/turnId on a different host (different epoch) must never collapse.
  const otherHost = new FakeChChannel();
  const otherRow = otherHost.add("thread-same-id", "/workspace", "Other host task");
  otherRow.turns = [{ id: "turn-1", status: "completed", items: [] }];
  const apnsOther: PushMessage[] = [];
  const otherNotifier = new ChPushNotifications(otherHost.realtime, makeWebPush([]), {
    apns: makeApns(apnsOther),
    hostId: () => "relay-other",
  });
  t.after(() => otherNotifier.close());
  otherHost.changed(otherRow.id, "turn/completed");
  await delay(0);

  assert.equal(apnsOther.length, 1);
  assert.notEqual(apnsOther[0]?.collapseId, apnsLocal[2]?.collapseId);
});

it("mutes routine intermediate group member turns across online, Web Push, and APNs while keeping approvals, questions, failures, and settled group summaries (#3441)", async (t) => {
  const online: PushMessage[] = [];
  const apnsSent: PushMessage[] = [];
  let muted = true;
  const groupMemberIds = new Set(["member/a", "member/b"]);
  const host = new FakeChChannel();
  const memberA = host.add("member/a", "/workspace", "Worker A");
  const memberB = host.add("member/b", "/workspace", "Worker B");
  const standalone = host.add("solo/1", "/workspace", "Solo Task");
  const webPushSent: PushMessage[] = [];
  const push = {
    subscriptionCount: 1,
    hasMutedChildSessions: false,
    async notify(message: PushMessage) {
      webPushSent.push(message);
      return 1;
    },
  };
  const notifications = new ChPushNotifications(host.realtime, push, {
    apns: {
      hasActiveAlertDevices: true,
      async notify(message: PushMessage) {
        apnsSent.push(message);
        return 1;
      },
    },
    onNotification: (message) => online.push(message),
    hasListeners: () => true,
    muteGroupMemberNotifications: () => muted,
    isGroupMemberSession: (sessionId) => groupMemberIds.has(sessionId),
  });
  t.after(() => notifications.close());

  const emit = (event: HostClientUpdate) => {
    for (const listener of host.listeners) listener(event);
  };

  // 1. Intermediate group member turn (`roomSettled: false`) is silenced everywhere.
  memberA.turns = [{ id: "g-turn-1", status: "completed", items: [] }];
  emit({
    type: "group-turn-notification",
    cursor: { epoch: host.epoch, sequence: ++host.sequence },
    threadId: memberA.id,
    turnId: "g-turn-1",
    roomId: "room-team",
    silent: false,
    roomSettled: false,
  });
  // 2. Standalone routine completion on a group member thread is also silenced.
  memberB.turns = [{ id: "direct-turn-1", status: "completed", items: [] }];
  host.changed(memberB.id, "turn/completed");
  await delay(0);

  assert.equal(online.length, 0);
  assert.equal(webPushSent.length, 0);
  assert.equal(apnsSent.length, 0);

  // 3. Approval & question on a group member thread STILL notify across all channels.
  host.pending = [
    {
      threadId: memberA.id,
      requestId: 501,
      kind: "approval",
      interaction: { type: "approval", title: "Approve?", actions: [] },
      request: { method: "item/commandExecution/requestApproval" },
    },
  ];
  host.changed(memberA.id, "item/commandExecution/requestApproval");
  await delay(0);

  host.pending = [
    {
      threadId: memberB.id,
      requestId: 502,
      kind: "question",
      interaction: { type: "question", title: "Clarify?", questions: [] },
      request: { method: "item/tool/requestUserInput" },
    },
  ];
  host.changed(memberB.id, "item/tool/requestUserInput");
  await delay(0);
  host.pending = [];

  // 4. Failure (`failed: true`) in an intermediate group member turn STILL notifies.
  memberA.turns.push({ id: "g-turn-fail", status: "failed", items: [] });
  emit({
    type: "group-turn-notification",
    cursor: { epoch: host.epoch, sequence: ++host.sequence },
    threadId: memberA.id,
    turnId: "g-turn-fail",
    roomId: "room-team",
    silent: false,
    failed: true,
    roomSettled: false,
  });
  await delay(0);

  // 5. Final settled group summary (`roomSettled: true`) notifies ONCE with roomId.
  memberB.turns.push({ id: "g-turn-final", status: "completed", items: [] });
  emit({
    type: "group-turn-notification",
    cursor: { epoch: host.epoch, sequence: ++host.sequence },
    threadId: memberB.id,
    turnId: "g-turn-final",
    roomId: "room-team",
    silent: false,
    roomSettled: true,
  });
  await delay(0);

  // 6. Unrelated normal session still notifies normally.
  standalone.turns = [{ id: "solo-1", status: "completed", items: [] }];
  host.changed(standalone.id, "turn/completed");
  await delay(0);

  const expectedKinds = ["approval", "question", "error", "turn", "turn"];
  assert.deepEqual(
    online.map((m) => m.kind),
    expectedKinds,
  );
  assert.deepEqual(
    webPushSent.map((m) => m.kind),
    expectedKinds,
  );
  assert.deepEqual(
    apnsSent.map((m) => m.kind),
    expectedKinds,
  );
  assert.equal(online[3]?.roomId, "room-team");
  assert.equal(online[4]?.sessionId, standalone.id);

  // 7. Turning the mute toggle off restores intermediate group member notifications.
  muted = false;
  memberA.turns.push({ id: "g-turn-unmuted", status: "completed", items: [] });
  emit({
    type: "group-turn-notification",
    cursor: { epoch: host.epoch, sequence: ++host.sequence },
    threadId: memberA.id,
    turnId: "g-turn-unmuted",
    roomId: "room-team",
    silent: false,
    roomSettled: false,
  });
  await delay(0);
  assert.equal(online.length, 6);
  assert.equal(webPushSent.length, 6);
  assert.equal(apnsSent.length, 6);

  // 8. Deferred settlement for an already-delivered unmuted turn must NOT duplicate.
  emit({
    type: "group-turn-notification",
    cursor: { epoch: host.epoch, sequence: ++host.sequence },
    threadId: memberA.id,
    turnId: "g-turn-unmuted",
    roomId: "room-team",
    silent: false,
    roomSettled: true,
  });
  await delay(0);
  assert.equal(online.length, 6);
  assert.equal(webPushSent.length, 6);
  assert.equal(apnsSent.length, 6);

  // 9. When muted, if memberA finishes publicly (`roomSettled: false`) and trailing memberB
  // finishes silently, the deferred `roomSettled: true` event releases memberA's summary once.
  muted = true;
  memberA.turns.push({ id: "g-turn-deferred", status: "completed", items: [] });
  emit({
    type: "group-turn-notification",
    cursor: { epoch: host.epoch, sequence: ++host.sequence },
    threadId: memberA.id,
    turnId: "g-turn-deferred",
    roomId: "room-team",
    silent: false,
    roomSettled: false,
  });
  await delay(0);
  assert.equal(online.length, 6);
  assert.equal(webPushSent.length, 6);
  assert.equal(apnsSent.length, 6);

  emit({
    type: "group-turn-notification",
    cursor: { epoch: host.epoch, sequence: ++host.sequence },
    threadId: memberB.id,
    turnId: "g-turn-silent-tail",
    roomId: "room-team",
    silent: true,
  });
  emit({
    type: "group-turn-notification",
    cursor: { epoch: host.epoch, sequence: ++host.sequence },
    threadId: memberA.id,
    turnId: "g-turn-deferred",
    roomId: "room-team",
    silent: false,
    roomSettled: true,
  });
  await delay(0);
  assert.equal(online.length, 7);
  assert.equal(webPushSent.length, 7);
  assert.equal(apnsSent.length, 7);
  assert.equal(online[6]?.kind, "turn");
  assert.equal(online[6]?.roomId, "room-team");
  assert.equal(online[6]?.sessionId, memberA.id);
});

it("delivers exactly one remote-leader settlement push in both push-before-monitor and monitor-before-push orders and drops deferred push when leader wakes another member (#3441)", async (t) => {
  const peerHostId = "remote-peer:gpu-1";
  const remoteLeaderRaw = "thr-remote-leader";
  const remoteLeaderSessionId = remoteSessionId(peerHostId, remoteLeaderRaw);
  const localWorkerId = "thr-local-worker";
  const makeRoom = (
    steerTargets: Array<{ memberId: string; threadId: string; turnId: string }>,
    pendingWakes: Array<{ memberId: string; count: number }> = [],
  ) =>
    ({
      roomId: "room-mixed-remote-lead",
      title: "Mixed Remote Lead",
      defaultCwd: "/workspace",
      lastSeq: 2,
      rosterVersion: 1,
      memoryVersion: 0,
      humanEpoch: 1,
      relayPaused: false,
      pinned: false,
      allowAgentMentions: true,
      unmentionedPolicy: "none",
      leaderMemberId: "m-remote-lead",
      createdAt: "2027-01-01T00:00:00.000Z",
      updatedAt: "2027-01-01T00:00:00.000Z",
      members: [
        {
          memberId: "m-local-worker",
          displayName: "Local Worker",
          handle: "worker",
          harnessId: "codex",
          threadId: localWorkerId,
          status: "active",
          cwd: "/workspace",
          lastDeliveredSeq: 0,
          lastRosterVersion: 1,
          joinedAt: "2027-01-01T00:00:00.000Z",
        },
        {
          memberId: "m-remote-lead",
          displayName: "Remote Leader",
          handle: "lead",
          harnessId: "codex",
          hostId: peerHostId,
          threadId: remoteLeaderSessionId,
          status: "active",
          cwd: "/remote",
          lastDeliveredSeq: 0,
          lastRosterVersion: 1,
          joinedAt: "2027-01-01T00:00:00.000Z",
        },
      ],
      steerTargets,
      pendingWakes,
    }) as never;

  let currentRoom = makeRoom([
    { memberId: "m-remote-lead", threadId: remoteLeaderSessionId, turnId: "t-lead-1" },
  ]);
  const visibility = new GroupSidebarVisibility(
    () => true,
    async () => [currentRoom],
  );
  const peerHost = new FakeChChannel();
  const leaderRow = peerHost.add(remoteLeaderRaw, "/remote", "Remote Leader");
  const online: PushMessage[] = [];
  const webPushSent: PushMessage[] = [];
  const apnsSent: PushMessage[] = [];
  const watcher = new ChPushNotifications(
    peerHost.realtime,
    {
      subscriptionCount: 1,
      hasMutedChildSessions: false,
      async notify(message: PushMessage) {
        webPushSent.push(message);
        return 1;
      },
    },
    {
      apns: {
        hasActiveAlertDevices: true,
        async notify(message: PushMessage) {
          apnsSent.push(message);
          return 1;
        },
      },
      sessionId: (threadId) => remoteSessionId(peerHostId, threadId),
      roomId: (roomId) => remoteGroupRoomId(peerHostId, roomId),
      onNotification: (message) => online.push(message),
      hasListeners: () => true,
      muteGroupMemberNotifications: () => true,
      isGroupMemberSession: async (sessionId) => {
        const snap = await visibility.ensure();
        if (snap.deferrableMutedMemberIds?.has(sessionId) === true) return "defer";
        return snap.mutedMemberIds?.has(sessionId) === true;
      },
    },
  );
  t.after(() => {
    watcher.close();
    visibility.close();
  });

  // Order 1 (push BEFORE coordinator monitor): room still shows remote leader as sole active steerTarget.
  leaderRow.turns = [{ id: "t-lead-1", status: "completed", items: [] }];
  peerHost.changed(remoteLeaderRaw, "turn/completed");
  await delay(10);
  assert.equal(online.length, 0, "must defer while remote leader is still active in room snapshot");
  assert.equal(webPushSent.length, 0);
  assert.equal(apnsSent.length, 0);

  // Coordinator monitor confirms remote leader finished -> room settles -> deferred push replays ONCE.
  currentRoom = makeRoom([]);
  visibility.invalidateLocal();
  watcher.notifyGroupVisibilityChanged();
  await delay(10);
  assert.equal(online.length, 1);
  assert.equal(webPushSent.length, 1);
  assert.equal(apnsSent.length, 1);
  assert.equal(online[0]?.sessionId, remoteLeaderSessionId);

  // Subsequent visibility change must NOT duplicate the already-replayed settlement push.
  visibility.invalidateLocal();
  watcher.notifyGroupVisibilityChanged();
  await delay(10);
  assert.equal(online.length, 1);

  // Order 2 (coordinator monitor BEFORE push): room is already idle when standalone push arrives -> delivers immediately ONCE.
  leaderRow.turns.push({ id: "t-lead-2", status: "completed", items: [] });
  peerHost.changed(remoteLeaderRaw, "turn/completed");
  await delay(10);
  assert.equal(online.length, 2);
  assert.equal(webPushSent.length, 2);
  assert.equal(apnsSent.length, 2);
  visibility.invalidateLocal();
  watcher.notifyGroupVisibilityChanged();
  await delay(10);
  assert.equal(online.length, 2);

  // Delegation case (push BEFORE monitor, then leader wakes local worker): deferred push must be DROPPED and never resurrect on later settle.
  currentRoom = makeRoom([
    { memberId: "m-remote-lead", threadId: remoteLeaderSessionId, turnId: "t-lead-3" },
  ]);
  visibility.invalidateLocal();
  leaderRow.turns.push({ id: "t-lead-3", status: "completed", items: [] });
  peerHost.changed(remoteLeaderRaw, "turn/completed");
  await delay(10);
  assert.equal(online.length, 2);

  // Monitor reads @worker mention and activates local worker -> room is active with another member, so remote leader's deferred push is discarded.
  currentRoom = makeRoom([
    { memberId: "m-local-worker", threadId: localWorkerId, turnId: "t-worker-1" },
  ]);
  visibility.invalidateLocal();
  watcher.notifyGroupVisibilityChanged();
  await delay(10);
  assert.equal(online.length, 2);

  // When local worker finishes later and room becomes idle, discarded remote-leader turn t-lead-3 must NOT fire.
  currentRoom = makeRoom([]);
  visibility.invalidateLocal();
  watcher.notifyGroupVisibilityChanged();
  await delay(10);
  assert.equal(online.length, 2);
  assert.equal(webPushSent.length, 2);
  assert.equal(apnsSent.length, 2);
});

it("does not let slow delivery block another room's deferred recheck and retries after transient visibility failure (#3441)", async (t) => {
  const peerHostId = "remote-peer:gpu-2";
  const leadARaw = "thr-lead-a";
  const leadBRaw = "thr-lead-b";
  const leadASession = remoteSessionId(peerHostId, leadARaw);
  const leadBSession = remoteSessionId(peerHostId, leadBRaw);
  let releaseRoomADelivery!: () => void;
  const roomADeliveryBlocker = new Promise<void>((resolve) => {
    releaseRoomADelivery = resolve;
  });
  let stateA: "defer" | "defer-stale" | boolean = "defer";
  let stateB: "defer" | "defer-stale" | boolean = "defer";
  const peerHost = new FakeChChannel();
  const rowA = peerHost.add(leadARaw, "/remote", "Lead A");
  const rowB = peerHost.add(leadBRaw, "/remote", "Lead B");
  const delivered: string[] = [];
  const watcher = new ChPushNotifications(
    peerHost.realtime,
    {
      subscriptionCount: 1,
      hasMutedChildSessions: false,
      async notify(message: PushMessage) {
        if (message.sessionId === leadASession) await roomADeliveryBlocker;
        delivered.push(message.sessionId);
        return 1;
      },
    },
    {
      sessionId: (threadId) => remoteSessionId(peerHostId, threadId),
      roomId: (roomId) => remoteGroupRoomId(peerHostId, roomId),
      hasListeners: () => false,
      muteGroupMemberNotifications: () => true,
      deferredRetryBaseMs: 15,
      isGroupMemberSession: (sessionId) => (sessionId === leadASession ? stateA : stateB),
    },
  );
  t.after(() => watcher.close());

  // Both Room A and Room B defer their remote leader completions.
  rowA.turns = [{ id: "t-a-1", status: "completed", items: [] }];
  rowB.turns = [{ id: "t-b-1", status: "completed", items: [] }];
  peerHost.changed(leadARaw, "turn/completed");
  peerHost.changed(leadBRaw, "turn/completed");
  await delay(10);
  assert.deepEqual(delivered, []);

  // Room A settles (starts slow Web Push delivery) while Room B wakes a worker (hard muted -> must drop B immediately!).
  stateA = false;
  stateB = true;
  watcher.notifyGroupVisibilityChanged();
  await delay(10);

  // Room B then settles BEFORE Room A's slow delivery finishes -> B was already dropped, so B must NOT fire!
  stateB = false;
  watcher.notifyGroupVisibilityChanged();
  await delay(10);
  releaseRoomADelivery();
  await delay(10);
  assert.deepEqual(delivered, [leadASession]);

  // Transient visibility read failure ("defer-stale") schedules bounded retry and delivers once read recovers.
  stateA = "defer-stale";
  rowA.turns.push({ id: "t-a-2", status: "completed", items: [] });
  peerHost.changed(leadARaw, "turn/completed");
  await delay(5);
  assert.deepEqual(delivered, [leadASession]);
  stateA = false;
  await delay(40);
  assert.deepEqual(delivered, [leadASession, leadASession]);
});

it("defers stale hard-muted snapshots on transient visibility failure so a settled remote leader replays while hard-muted workers stay dropped (#3441)", async (t) => {
  const peerHostId = "remote-peer:gpu-3";
  const leadRaw = "thr-remote-lead";
  const workerRaw = "thr-remote-worker";
  const leadSession = remoteSessionId(peerHostId, leadRaw);
  const workerSession = remoteSessionId(peerHostId, workerRaw);

  const makeRoom = (steerTargets: Array<{ memberId: string; threadId: string; turnId: string }>) =>
    ({
      roomId: "room-stale-mixed",
      title: "Mixed Stale Room",
      status: "active",
      leaderMemberId: "m-lead",
      createdAt: "2027-01-01T00:00:00.000Z",
      updatedAt: "2027-01-01T00:00:00.000Z",
      rosterVersion: 1,
      lastSeq: 1,
      members: [
        {
          memberId: "m-lead",
          alias: "Lead",
          threadId: leadSession,
          hostId: peerHostId,
          harnessId: "codex",
          status: "active",
          showInSidebar: false,
          cwd: "/remote",
          lastDeliveredSeq: 0,
          lastRosterVersion: 1,
          joinedAt: "2027-01-01T00:00:00.000Z",
        },
        {
          memberId: "m-worker",
          alias: "Worker",
          threadId: workerSession,
          hostId: peerHostId,
          harnessId: "codex",
          status: "active",
          showInSidebar: false,
          cwd: "/remote",
          lastDeliveredSeq: 0,
          lastRosterVersion: 1,
          joinedAt: "2027-01-01T00:00:00.000Z",
        },
      ],
      steerTargets,
      pendingWakes: [],
    }) as never;

  let failReads = false;
  // Initially BOTH leader and worker are active -> leader is hard-muted (NOT in deferrableMutedMemberIds).
  let currentRoom = makeRoom([
    { memberId: "m-lead", threadId: leadSession, turnId: "t-lead-1" },
    { memberId: "m-worker", threadId: workerSession, turnId: "t-worker-1" },
  ]);
  let watcher: ChPushNotifications | undefined;
  const visibility = new GroupSidebarVisibility(
    () => true,
    async () => {
      if (failReads) throw new Error("transient groups/list failure");
      return [currentRoom];
    },
    () => watcher?.notifyGroupVisibilityChanged(),
  );
  // Warm cache with mixed active room (both leader and worker hard-muted).
  const initialSnap = await visibility.ensure();
  assert.equal(initialSnap.mutedMemberIds?.has(leadSession), true);
  assert.equal(initialSnap.deferrableMutedMemberIds?.has(leadSession) ?? false, false);
  assert.equal(initialSnap.mutedMemberIds?.has(workerSession), true);

  const peerHost = new FakeChChannel();
  const leadRow = peerHost.add(leadRaw, "/remote", "Remote Lead");
  const workerRow = peerHost.add(workerRaw, "/remote", "Remote Worker");
  const delivered: string[] = [];
  watcher = new ChPushNotifications(
    peerHost.realtime,
    {
      subscriptionCount: 1,
      hasMutedChildSessions: false,
      async notify(message: PushMessage) {
        delivered.push(message.sessionId);
        return 1;
      },
    },
    {
      sessionId: (threadId) => remoteSessionId(peerHostId, threadId),
      roomId: (roomId) => remoteGroupRoomId(peerHostId, roomId),
      hasListeners: () => false,
      muteGroupMemberNotifications: () => true,
      deferredRetryBaseMs: 20,
      isGroupMemberSession: async (sessionId) => {
        const snap = await visibility.ensure().catch(() => visibility.snapshot());
        return resolveGroupMemberSidebarMuteDecision(snap, sessionId);
      },
    },
  );
  t.after(() => {
    watcher.close();
    visibility.close();
  });

  // Room settles and invalidates cache, while the first groups/list read transiently fails.
  currentRoom = makeRoom([]);
  failReads = true;
  visibility.invalidateLocal();

  leadRow.turns = [{ id: "t-lead-1", status: "completed", items: [] }];
  workerRow.turns = [{ id: "t-worker-1", status: "completed", items: [] }];
  peerHost.changed(leadRaw, "turn/completed");
  peerHost.changed(workerRaw, "turn/completed");
  await delay(10);
  assert.deepEqual(delivered, [], "must hold stale muted notifications until visibility recovers");

  // Visibility read recovers -> settled remote leader replays ONCE while hard-muted worker stays dropped!
  failReads = false;
  await delay(50);
  assert.deepEqual(delivered, [leadSession]);
});
