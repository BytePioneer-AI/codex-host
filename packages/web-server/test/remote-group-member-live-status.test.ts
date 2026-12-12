import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { THREAD_CATALOG_READ_METHOD } from "@codexhost/shared-contracts";
import type { PeerChHostClient } from "../src/peer-ch-host-client.ts";
import { PeerThreadSource } from "../src/peer-thread-source.ts";
import {
  RemoteSessions,
  remoteSessionId,
  type RemotePeerProvider,
} from "../src/remote-sessions.ts";
import { DataDir } from "../src/store.ts";
import { EventHub, type StreamSink } from "../src/transport.ts";
import { Workspaces } from "../src/workspaces.ts";
import { FakeChChannel } from "./support/ch-channel.ts";

interface EventFrame {
  type?: string;
  event?: string;
  args?: unknown[];
}

function eventSink() {
  const frames: EventFrame[] = [];
  const cleanups: Array<() => void> = [];
  let closed = false;
  const sink: StreamSink = {
    id: "remote-group-live-status-test",
    get closed() {
      return closed;
    },
    push: (frame) => frames.push(frame as EventFrame),
    end() {
      closed = true;
      for (const stop of cleanups.splice(0)) stop();
    },
    fail(code, message) {
      throw new Error(`${code}: ${message}`);
    },
    onClose: (fn) => cleanups.push(fn),
  };
  return { frames, sink };
}

async function waitFor(check: () => boolean, timeoutMs = 3000): Promise<void> {
  const until = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > until) throw new Error("Timed out waiting for condition");
    await delay(10);
  }
}

function createPeerHarness(options: {
  root: string;
  hostId: string;
  blockCatalog?: boolean;
  onCatalogChanged?: () => void;
}) {
  const peerChannel = new FakeChChannel();
  let releaseCatalog: (() => void) | undefined;
  let catalogBlockActive = options.blockCatalog === true;
  let catalogRequests = 0;

  const baseRequest = peerChannel.request.bind(peerChannel);
  peerChannel.request = async <T>(method: string, params: Record<string, unknown>): Promise<T> => {
    if (method === THREAD_CATALOG_READ_METHOD || method === "thread/list") {
      catalogRequests++;
      if (catalogBlockActive) {
        // Capture pre-block result to simulate a slow in-flight catalog page carrying stale status.
        const staleResult = await baseRequest<T>(method, params);
        await new Promise<void>((resolve) => {
          releaseCatalog = resolve;
        });
        return staleResult;
      }
    }
    return baseRequest<T>(method, params);
  };

  const peerHost = Object.assign(peerChannel, {
    manifestEpoch: () => peerChannel.epoch,
  }) as unknown as PeerChHostClient;

  let onThreadChanged: ((hostId: string, threadId: string) => unknown) | undefined;
  let onThreadInteraction: ((hostId: string, threadId: string) => unknown) | undefined;
  let onThreadStatusChanged: ((hostId: string, threadId: string) => unknown) | undefined;
  let onConnection: ((hostId: string, online: boolean) => void) | undefined;
  let onReset: ((hostId: string, epoch: string, full: boolean) => void) | undefined;

  const source = new PeerThreadSource({
    hostId: options.hostId,
    host: peerHost,
    onCatalogChanged: () => options.onCatalogChanged?.(),
    onThreadChanged: (threadId) => onThreadChanged?.(options.hostId, threadId),
    onThreadInteraction: (threadId) => onThreadInteraction?.(options.hostId, threadId),
    onThreadStatusChanged: (threadId) => onThreadStatusChanged?.(options.hostId, threadId),
    onConnection: (online) => onConnection?.(options.hostId, online),
    onReset: (epoch, full) => onReset?.(options.hostId, epoch, full),
  });

  const provider: RemotePeerProvider = {
    source: (candidate) => (candidate === options.hostId ? source : undefined),
    get onThreadChanged() {
      return onThreadChanged;
    },
    set onThreadChanged(fn) {
      onThreadChanged = fn;
    },
    get onThreadInteraction() {
      return onThreadInteraction;
    },
    set onThreadInteraction(fn) {
      onThreadInteraction = fn;
    },
    get onThreadStatusChanged() {
      return onThreadStatusChanged;
    },
    set onThreadStatusChanged(fn) {
      onThreadStatusChanged = fn;
    },
    get onConnection() {
      return onConnection;
    },
    set onConnection(fn) {
      onConnection = fn;
    },
    get onReset() {
      return onReset;
    },
    set onReset(fn) {
      onReset = fn;
    },
  };

  return {
    peerChannel,
    source,
    provider,
    get catalogRequests() {
      return catalogRequests;
    },
    unblockCatalog() {
      catalogBlockActive = false;
      releaseCatalog?.();
      releaseCatalog = undefined;
    },
  };
}

function statusEvents(frames: readonly EventFrame[], sessionId: string): boolean[] {
  return frames
    .filter(
      (frame) =>
        frame.type === "emit" &&
        frame.event === "api-session/status" &&
        Array.isArray(frame.args) &&
        frame.args[0] === sessionId,
    )
    .map((frame) => frame.args![1] as boolean);
}

function addedRunningValues(frames: readonly EventFrame[], sessionId: string): boolean[] {
  return frames
    .filter(
      (frame) =>
        frame.type === "emit" &&
        frame.event === "api-session/added" &&
        Array.isArray(frame.args) &&
        (frame.args[0] as { sessionId?: string } | undefined)?.sessionId === sessionId,
    )
    .map((frame) => (frame.args![0] as { running: boolean }).running);
}

it("publishes running true and false immediately for unwatched registered remote group members even while full catalog listing is blocked or in cooldown", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "remote-group-live-status-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const hostId = "remote-peer:peer-c";
  const hiddenMemberThreadId = "member-hidden-1";
  const hiddenMemberSessionId = remoteSessionId(hostId, hiddenMemberThreadId);

  let remoteSessionsRef: RemoteSessions | undefined;
  const harness = createPeerHarness({
    root,
    hostId,
    onCatalogChanged: () => remoteSessionsRef?.hostsChanged(hostId),
  });
  t.after(() => harness.source.close());

  const row = harness.peerChannel.add(hiddenMemberThreadId, root);
  row.status = { type: "idle" };

  const data = new DataDir(root);
  const workspaces = new Workspaces(data, root);
  const events = new EventHub(root);
  const client = eventSink();
  events.handler({}, client.sink);
  t.after(() => client.sink.end());

  const remoteSessions = new RemoteSessions(
    events,
    async (op) => {
      if (op.kind === "hosts") {
        return [{ hostId, online: true, epoch: harness.peerChannel.epoch, displayName: "Peer C" }];
      }
      return [];
    },
    workspaces,
    harness.provider,
  );
  remoteSessionsRef = remoteSessions;
  t.after(() => remoteSessions.close());

  // Register as a hidden group member (`showInSidebar: false`).
  remoteSessions.setHiddenGroupVisibilityProvider(() => ({
    hiddenIds: new Set([hiddenMemberSessionId]),
    visibleIds: new Set(),
  }));

  // Initial catalog sync puts the peer into synced cooldown (600ms-10s).
  await remoteSessions.refresh(hostId);
  const initialCatalogCount = harness.catalogRequests;
  assert.equal(harness.peerChannel.snapshots, 0);
  client.frames.length = 0;

  // Remote peer starts a turn on the unwatched group member thread while catalog refresh is in cooldown.
  row.status = { type: "active" };
  harness.peerChannel.changed(hiddenMemberThreadId, "turn/started");

  await waitFor(() => statusEvents(client.frames, hiddenMemberSessionId).includes(true));
  assert.deepEqual(statusEvents(client.frames, hiddenMemberSessionId), [true]);
  assert.deepEqual(addedRunningValues(client.frames, hiddenMemberSessionId), [true]);
  assert.equal(harness.peerChannel.snapshots, 1);
  // Full peer catalog crawl was NOT needed to publish running: true.
  assert.equal(harness.catalogRequests, initialCatalogCount);

  // Remote peer completes the turn while the thread is still unwatched.
  row.status = { type: "idle" };
  harness.peerChannel.changed(hiddenMemberThreadId, "turn/completed");

  await waitFor(() => statusEvents(client.frames, hiddenMemberSessionId).length === 2);
  assert.deepEqual(statusEvents(client.frames, hiddenMemberSessionId), [true, false]);
  assert.deepEqual(addedRunningValues(client.frames, hiddenMemberSessionId), [true, false]);
  assert.equal(harness.peerChannel.snapshots, 2);
});

it("refreshes unlisted remote group member status while full catalog crawl is blocked without exposing hidden member workspaces", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "remote-group-unlisted-status-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const hostId = "remote-peer:peer-slow";
  const threadId = "member-unlisted-1";
  const sessionId = remoteSessionId(hostId, threadId);

  const harness = createPeerHarness({
    root,
    hostId,
    blockCatalog: true,
  });
  t.after(() => {
    harness.unblockCatalog();
    harness.source.close();
  });

  const row = harness.peerChannel.add(threadId, "/srv/hidden-group-cwd");
  row.status = { type: "idle" };

  const data = new DataDir(root);
  const workspaces = new Workspaces(data, root);
  const events = new EventHub(root);
  const client = eventSink();
  events.handler({}, client.sink);
  t.after(() => client.sink.end());

  const remoteSessions = new RemoteSessions(
    events,
    async (op) => {
      if (op.kind === "hosts") {
        return [
          { hostId, online: true, epoch: harness.peerChannel.epoch, displayName: "Slow Peer" },
        ];
      }
      return [];
    },
    workspaces,
    harness.provider,
  );
  t.after(() => remoteSessions.close());

  remoteSessions.setHiddenGroupVisibilityProvider(() => ({
    hiddenIds: new Set([sessionId]),
    visibleIds: new Set(),
  }));

  // Start a slow multi-page catalog refresh that stays blocked in flight.
  const pendingCatalog = remoteSessions.refresh(hostId);
  await waitFor(() => harness.catalogRequests === 1);
  const remoteGroupsBefore = workspaces
    .list()
    .filter((w) => w.workspaceId.startsWith("remote-workspace:"))
    .map((w) => ({ id: w.workspaceId, sessionIds: [...w.sessionIds] }));

  // Even before catalog listing completes, thread/status/changed publishes running: true immediately.
  row.status = { type: "active" };
  harness.peerChannel.changed(threadId, "thread/status/changed");

  await waitFor(() => statusEvents(client.frames, sessionId).includes(true));
  assert.deepEqual(statusEvents(client.frames, sessionId), [true]);
  assert.deepEqual(addedRunningValues(client.frames, sessionId), [true]);
  // Creating the unlisted hidden group entry must not push a new remote workspace into the sidebar.
  const remoteGroupsAfter = workspaces
    .list()
    .filter((w) => w.workspaceId.startsWith("remote-workspace:"))
    .map((w) => ({ id: w.workspaceId, sessionIds: [...w.sessionIds] }));
  assert.deepEqual(remoteGroupsAfter, remoteGroupsBefore);

  // Even if the slow in-flight catalog eventually finishes with its earlier stale idle row,
  // our fresher peerDetailRevision preserves running: true until the peer actually completes.
  harness.unblockCatalog();
  await pendingCatalog;
  assert.deepEqual(statusEvents(client.frames, sessionId), [true]);
  assert.ok(addedRunningValues(client.frames, sessionId).every((running) => running === true));

  // Explicit turn/completed flips it back to running: false.
  row.status = { type: "idle" };
  harness.peerChannel.changed(threadId, "turn/completed");
  await waitFor(() => statusEvents(client.frames, sessionId).length === 2);
  assert.deepEqual(statusEvents(client.frames, sessionId), [true, false]);
  assert.equal(addedRunningValues(client.frames, sessionId).at(-1), false);
});

it("does not trigger targeted status snapshots for unwatched non-group remote threads", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "remote-non-group-status-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const hostId = "remote-peer:peer-other";
  const groupThreadId = "member-registered";
  const regularThreadId = "regular-remote-thread";

  const harness = createPeerHarness({ root, hostId });
  t.after(() => harness.source.close());

  const groupRow = harness.peerChannel.add(groupThreadId, root);
  const regularRow = harness.peerChannel.add(regularThreadId, root);
  groupRow.status = { type: "idle" };
  regularRow.status = { type: "idle" };

  const events = new EventHub(root);
  const client = eventSink();
  events.handler({}, client.sink);
  t.after(() => client.sink.end());

  const remoteSessions = new RemoteSessions(
    events,
    async (op) => {
      if (op.kind === "hosts") {
        return [{ hostId, online: true, epoch: harness.peerChannel.epoch, displayName: "Peer O" }];
      }
      return [];
    },
    undefined,
    harness.provider,
  );
  t.after(() => remoteSessions.close());

  remoteSessions.setHiddenGroupVisibilityProvider(() => ({
    hiddenIds: new Set(),
    visibleIds: new Set([remoteSessionId(hostId, groupThreadId)]),
  }));

  await remoteSessions.refresh(hostId);
  client.frames.length = 0;

  regularRow.status = { type: "active" };
  harness.peerChannel.changed(regularThreadId, "turn/started");
  harness.peerChannel.changed(regularThreadId, "thread/status/changed");
  regularRow.status = { type: "idle" };
  harness.peerChannel.changed(regularThreadId, "turn/completed");

  await delay(50);
  assert.equal(harness.peerChannel.snapshots, 0);
  assert.deepEqual(statusEvents(client.frames, remoteSessionId(hostId, regularThreadId)), []);
});

it("coalesces burst status events in flight and cancels stale reads on peer reset or close", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "remote-group-coalesce-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const hostId = "remote-peer:peer-burst";
  const threadId = "member-burst-1";
  const sessionId = remoteSessionId(hostId, threadId);

  const harness = createPeerHarness({ root, hostId });
  t.after(() => harness.source.close());

  const row = harness.peerChannel.add(threadId, root);
  row.status = { type: "idle" };

  const pendingSnapshots: Array<() => void> = [];
  harness.peerChannel.delaySnapshot = () =>
    new Promise<void>((resolve) => {
      pendingSnapshots.push(resolve);
    });

  const events = new EventHub(root);
  const client = eventSink();
  events.handler({}, client.sink);
  t.after(() => client.sink.end());

  const remoteSessions = new RemoteSessions(
    events,
    async (op) => {
      if (op.kind === "hosts") {
        return [{ hostId, online: true, epoch: harness.peerChannel.epoch, displayName: "Peer B" }];
      }
      return [];
    },
    undefined,
    harness.provider,
  );
  t.after(() => remoteSessions.close());

  remoteSessions.setHiddenGroupVisibilityProvider(() => ({
    hiddenIds: new Set([sessionId]),
    visibleIds: new Set(),
  }));

  await remoteSessions.refresh(hostId);
  client.frames.length = 0;

  // Synchronous burst of 3 events coalesces into a single snapshot request.
  row.status = { type: "active" };
  harness.peerChannel.changed(threadId, "turn/start");
  harness.peerChannel.changed(threadId, "turn/started");
  harness.peerChannel.changed(threadId, "thread/status/changed");

  await waitFor(() => pendingSnapshots.length === 1);
  assert.equal(harness.peerChannel.snapshots, 1);

  // Burst of 3 more events (ending in idle) while the first snapshot is still in flight
  // must NOT spawn parallel reads.
  row.status = { type: "idle" };
  harness.peerChannel.changed(threadId, "thread/status/changed");
  harness.peerChannel.changed(threadId, "turn/interrupt");
  harness.peerChannel.changed(threadId, "turn/completed");
  await delay(25);
  assert.equal(harness.peerChannel.snapshots, 1);
  assert.equal(pendingSnapshots.length, 1);

  // Release first snapshot (captured while active) -> emits running: true and triggers
  // exactly 1 coalesced follow-up read (which captures idle).
  pendingSnapshots.shift()!();
  await waitFor(() => statusEvents(client.frames, sessionId).includes(true));
  await waitFor(() => pendingSnapshots.length === 1);
  assert.equal(harness.peerChannel.snapshots, 2);

  // Release the single coalesced follow-up snapshot -> converges to running: false.
  pendingSnapshots.shift()!();
  await waitFor(() => statusEvents(client.frames, sessionId).length === 2);
  assert.deepEqual(statusEvents(client.frames, sessionId), [true, false]);
  assert.equal(harness.peerChannel.snapshots, 2);

  // Peer reset while a snapshot is in flight discards the stale pre-reset reply cleanly.
  row.status = { type: "active" };
  harness.peerChannel.changed(threadId, "turn/started");
  await waitFor(() => pendingSnapshots.length === 1);
  harness.provider.onReset?.(hostId, harness.peerChannel.epoch, true);
  pendingSnapshots.shift()!();
  await delay(30);
  assert.deepEqual(statusEvents(client.frames, sessionId), [true, false]);
});
