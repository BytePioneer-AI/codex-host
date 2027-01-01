import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { PEER_EXTENSION_NOTIFICATION_METHOD } from "@codexhost/shared-contracts";
import { createWebNotificationStack } from "../src/apns-push.ts";
import { deriveNotificationEventId } from "../src/ch-push-notifications.ts";
import { remoteGroupRoomId } from "../src/groups.ts";
import { remoteSessionId } from "../src/remote-sessions.ts";
import { DataDir } from "../src/store.ts";
import { EventHub } from "../src/transport.ts";
import { FakeChChannel } from "./support/ch-channel.ts";

const sourceHostId = "remote-peer:peer-1";

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "ch-peer-extension-notifications-"));
  const events = new EventHub("/home");
  const local = new FakeChChannel();
  const peer = new FakeChChannel();
  const row = peer.add("thread-1", "/private/project", "Private title");
  const threadId = remoteSessionId(sourceHostId, row.id);
  const stack = createWebNotificationStack({
    data: new DataDir(root),
    events,
    realtime: local.realtime,
    localCredential: "local",
    hostId: () => "local-host-id",
    hostName: () => "My computer",
  });
  const grant = { current: undefined as object | undefined };
  const watcher = stack.watchPeer(sourceHostId, peer.realtime, () => grant.current);
  t.after(() => {
    watcher.close();
    stack.close();
    rmSync(root, { recursive: true, force: true });
  });
  const forwarded = () =>
    local.requests
      .filter(({ method }) => method === PEER_EXTENSION_NOTIFICATION_METHOD)
      .map(({ params }) => params);
  return { events, local, peer, row, threadId, grant, forwarded };
}

it("only forwards authorized, deduplicated Peer event metadata without a browser or push device", async (t) => {
  const { peer, row, threadId, grant, forwarded } = fixture(t);
  const epoch = peer.epoch;
  const roomId = remoteGroupRoomId(sourceHostId, "room-1");
  const started = Date.now();
  peer.changed(row.id, "turn/completed");
  grant.current = {};
  peer.changed(row.id, "item/agentMessage/delta");
  await delay(0);
  assert.equal(peer.snapshots, 0);
  row.turns.push({ id: "turn-A", status: "completed", items: [] });
  peer.changed(row.id, "turn/completed");
  const completionRevision = peer.sequence;
  await delay(0);
  peer.connection(false);
  peer.connection(true);
  peer.changed(row.id, "turn/completed");
  await delay(0);

  const group = (silent: boolean) => {
    const cursor = { epoch, sequence: ++peer.sequence };
    for (const listener of peer.listeners)
      listener({
        type: "group-turn-notification",
        cursor,
        threadId: row.id,
        roomId: "room-1",
        turnId: silent ? "silent" : "turn-B",
        failed: true,
        silent,
      });
  };
  group(true);
  group(false);
  const groupRevision = peer.sequence;
  peer.pending = [
    {
      threadId: row.id,
      requestId: 7,
      kind: "approval",
      interaction: { type: "approval", title: "Private approval", actions: [] },
      request: { method: "item/commandExecution/requestApproval" },
    },
    {
      threadId: row.id,
      requestId: 8,
      kind: "question",
      interaction: { type: "question", title: "Private question", questions: [] },
      request: { method: "item/tool/requestUserInput" },
    },
  ];
  peer.changed(row.id, "item/commandExecution/requestApproval");
  const interactionRevision = peer.sequence;
  peer.changed(row.id, "item/tool/requestUserInput");
  await delay(0);

  const metadata = forwarded().map(({ timestamp, ...rest }) => {
    assert.ok(typeof timestamp === "number" && timestamp >= started && timestamp <= Date.now());
    return rest;
  });
  const base = { sourceHostId, threadId, epoch };
  assert.deepEqual(metadata, [
    {
      ...base,
      kind: "completed",
      revision: completionRevision,
      key: deriveNotificationEventId(epoch, threadId, undefined, "turn", "turn-A"),
    },
    {
      ...base,
      kind: "failed",
      roomId,
      revision: groupRevision,
      key: deriveNotificationEventId(epoch, threadId, roomId, "turn", "turn-B"),
    },
    ...["approval", "question"].map((kind, i) => ({
      ...base,
      kind,
      revision: interactionRevision,
      key: deriveNotificationEventId(epoch, threadId, undefined, "interaction", 7 + i),
    })),
  ]);
  assert.deepEqual(peer.requests, []);
});

it("requires the same Peer grant through snapshot delivery and leaves Web and local events alone", async (t) => {
  const { events, local, peer, row, threadId, grant, forwarded } = fixture(t);
  const online: unknown[] = [];
  await events.handler(
    {},
    {
      id: "web",
      closed: false,
      push(value) {
        if (
          value &&
          typeof value === "object" &&
          "event" in value &&
          value.event === "codexhost/notification"
        )
          online.push(value);
      },
      end() {},
      fail() {},
      onClose() {},
    },
  );
  const complete = (id: string) => {
    row.turns.push({ id, status: "completed", items: [] });
    peer.changed(row.id, "turn/completed");
  };
  complete("before-grant");
  grant.current = {};
  await delay(0);
  for (const action of ["revoke", "regrant", "disconnect"]) {
    grant.current = {};
    const gate = Promise.withResolvers<void>();
    peer.delaySnapshot = () => gate.promise;
    complete(action);
    await delay(0);
    if (action === "disconnect") peer.connection(false);
    else grant.current = action === "revoke" ? undefined : {};
    gate.resolve();
    await delay(0);
  }
  assert.deepEqual(forwarded(), []);
  assert.equal(online.length, 3, "revoking extension access must not revoke Web notifications");

  peer.connection(true);
  local.add(row.id, "/local", "Local title");
  local.changed(row.id, "turn/completed");
  complete("after-grant");
  await delay(0);
  assert.equal(online.length, 5);
  assert.deepEqual(
    forwarded().map(({ threadId, key }) => ({ threadId, key })),
    [
      {
        threadId,
        key: deriveNotificationEventId(peer.epoch, threadId, undefined, "turn", "after-grant"),
      },
    ],
  );
});
