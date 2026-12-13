import assert from "node:assert/strict";
import test from "node:test";
import type { HostClientUpdate } from "@codexhost/desktop-control";
import type { PeerWatchNudgeParams } from "@codexhost/shared-contracts";
import { attachPeerWatchNudge, isWatchRelevantPeerMethod } from "../src/peer-watch-nudge.ts";

function fakePeerRealtime() {
  const listeners = new Set<(event: HostClientUpdate) => void>();
  return {
    subscribe(listener: (event: HostClientUpdate) => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    emit(event: HostClientUpdate) {
      for (const listener of [...listeners]) listener(event);
    },
    listenerCount() {
      return listeners.size;
    },
  };
}

const cursor = (sequence: number) => ({
  epoch: "11111111-1111-4111-8111-111111111111",
  sequence,
});

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test("peer-watch-nudge forwards relevant thread events and ignores streaming noise", async () => {
  const peer = fakePeerRealtime();
  const sent: PeerWatchNudgeParams[] = [];
  const handle = attachPeerWatchNudge({
    hostId: "remote-peer:peer-b",
    peerRealtime: peer,
    sendNudge: (params) => {
      sent.push(params);
    },
    coalesceMs: 15,
  });

  // Noise events must not trigger nudges.
  peer.emit({
    type: "changed",
    cursor: cursor(1),
    threadId: "t-noise",
    method: "item/agentMessage/delta",
  });
  peer.emit({
    type: "changed",
    cursor: cursor(2),
    threadId: "t-noise",
    method: "codexhost/thread/usage/updated",
  });
  peer.emit({ type: "projects-changed", cursor: cursor(3) });
  peer.emit({ type: "connection", online: false });
  await delay(40);
  assert.deepEqual(sent, []);

  // Duplicate relevant events for the same thread coalesce within the window.
  peer.emit({
    type: "changed",
    cursor: cursor(4),
    threadId: "t-1",
    method: "turn/completed",
  });
  peer.emit({
    type: "changed",
    cursor: cursor(5),
    threadId: "t-1",
    method: "thread/status/changed",
  });
  peer.emit({
    type: "changed",
    cursor: cursor(6),
    threadId: "t-2",
    method: "item/tool/requestUserInput",
  });
  await delay(40);
  assert.deepEqual(sent, [
    { hostId: "remote-peer:peer-b", threadId: "t-1" },
    { hostId: "remote-peer:peer-b", threadId: "t-2" },
  ]);

  assert.equal(isWatchRelevantPeerMethod("thread/deleted"), true);
  assert.equal(isWatchRelevantPeerMethod("codexhost/thread/questions/updated"), true);
  assert.equal(isWatchRelevantPeerMethod("mcpServer/elicitation/request"), true);
  assert.equal(isWatchRelevantPeerMethod("item/commandExecution/outputDelta"), false);

  handle.close();
  assert.equal(peer.listenerCount(), 0);
});

test("peer-watch-nudge coalesces hello and reconnect into a single host-wide nudge", async () => {
  const peer = fakePeerRealtime();
  const sent: PeerWatchNudgeParams[] = [];
  const handle = attachPeerWatchNudge({
    hostId: "remote-peer:peer-b",
    peerRealtime: peer,
    sendNudge: (params) => {
      sent.push(params);
    },
    coalesceMs: 15,
  });

  peer.emit({ type: "changed", cursor: cursor(1), threadId: "t-1", method: "turn/completed" });
  peer.emit({ type: "connection", online: true });
  peer.emit({ type: "hello", version: 1, cursor: cursor(2), reset: true });
  await delay(40);

  assert.deepEqual(sent, [{ hostId: "remote-peer:peer-b" }]);
  handle.close();
});

test("peer-watch-nudge swallows sendNudge errors and cancels pending timers on close", async () => {
  const peer = fakePeerRealtime();
  let calls = 0;
  const handle = attachPeerWatchNudge({
    hostId: "remote-peer:peer-b",
    peerRealtime: peer,
    sendNudge: () => {
      calls += 1;
      if (calls === 1) throw new Error("sync failure");
      return Promise.reject(new Error("async failure"));
    },
    coalesceMs: 0,
  });

  assert.doesNotThrow(() => {
    peer.emit({ type: "hello", version: 1, cursor: cursor(1), reset: false });
    peer.emit({ type: "changed", cursor: cursor(2), threadId: "t-1", method: "turn/completed" });
  });
  await delay(10);
  assert.equal(calls, 2);
  handle.close();

  // Pending debounced flush is cancelled by close.
  const sentAfterClose: PeerWatchNudgeParams[] = [];
  const debounced = attachPeerWatchNudge({
    hostId: "remote-peer:peer-b",
    peerRealtime: peer,
    sendNudge: (params) => {
      sentAfterClose.push(params);
    },
    coalesceMs: 30,
  });
  peer.emit({ type: "changed", cursor: cursor(3), threadId: "t-3", method: "turn/completed" });
  debounced.close();
  await delay(50);
  assert.deepEqual(sentAfterClose, []);
});
