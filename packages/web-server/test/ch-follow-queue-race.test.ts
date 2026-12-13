import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import type { ClientThreadSnapshot } from "@codexhost/shared-contracts";
import { ChSessions } from "../src/ch-sessions.ts";
import { DataDir } from "../src/store.ts";
import { Workspaces } from "../src/workspaces.ts";
import {
  EventHub,
  RpcRegistry,
  StreamRegistry,
  type StreamHandler,
  type StreamSink,
} from "../src/transport.ts";
import { FakeChChannel } from "./support/ch-channel.ts";

class Streams extends StreamRegistry {
  readonly endpoints = new Map<string, StreamHandler>();
  override register(name: string, handler: StreamHandler): void {
    super.register(name, handler);
    this.endpoints.set(name, handler);
  }
}

for (const removal of [false, true])
  it(`reconciles queue changes before subscription (removal: ${removal})`, async (t) => {
    const directory = mkdtempSync(join(tmpdir(), "ch-follow-queue-"));
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    const host = new FakeChChannel();
    const row = host.add("queue-thread", directory);
    const item: NonNullable<ClientThreadSnapshot["queue"]>["items"][number] = {
      id: "queued",
      clientUserMessageId: "input",
      input: [{ type: "text", text: "queued message" }],
      presentationInput: null,
    };
    let queue: NonNullable<ClientThreadSnapshot["queue"]> = {
      pausedReason: null,
      items: removal ? [item] : [],
    };
    const snapshot = host.snapshot.bind(host);
    host.snapshot = async (id) => {
      const captured = structuredClone(queue);
      return { ...(await snapshot(id)), queue: captured };
    };
    const sessions = new ChSessions(
      host,
      new Workspaces(new DataDir(directory), directory),
      new EventHub(directory),
    );
    t.after(() => sessions.close());
    const rpc = new RpcRegistry();
    const streams = new Streams();
    sessions.register(rpc, streams);
    const read = () =>
      rpc.dispatch("session/projections", { args: { request: { sessionId: row.id } } });
    assert.ok((await read()).ok);

    const requested = Promise.withResolvers<undefined>();
    const release = Promise.withResolvers<undefined>();
    t.after(() => release.resolve(undefined));
    host.delaySnapshot = async () => {
      requested.resolve(undefined);
      await release.promise;
    };
    // A projection lookup is already reading while this Thread has no follower.
    const reading = read();
    await requested.promise;
    queue = { items: removal ? [] : [item], pausedReason: null };
    host.changed(row.id, "codexhost/thread/queue/updated");

    const frames: Array<{
      type?: string;
      projections?: { values: { inbox: { "next-turn": Array<{ id: string }> } } };
    }> = [];
    const cleanups: Array<() => void> = [];
    let closed = false;
    const sink: StreamSink = {
      id: "follow",
      get closed() {
        return closed;
      },
      push: (frame) => frames.push(frame as (typeof frames)[number]),
      onClose: (cleanup) => cleanups.push(cleanup),
      end: () => {
        closed = true;
        for (const cleanup of cleanups.splice(0)) cleanup();
      },
      fail: (code, message) => {
        throw new Error(`${code}: ${message}`);
      },
    };
    t.after(() => sink.end());
    const follow = streams.endpoints.get("session/follow");
    assert.ok(follow);
    const opening = follow({ request: { address: { sessionId: row.id } } }, sink);
    host.delaySnapshot = undefined;
    release.resolve(undefined);
    assert.ok((await reading).ok);
    await opening;
    assert.deepEqual(
      frames
        .find((frame) => frame.type === "snapshot")
        ?.projections?.values.inbox["next-turn"].map((entry) => entry.id),
      removal ? [] : [item.id],
      "opening must reconcile changes that predate the subscription, not reuse the old in-flight snapshot",
    );
  });

it("pushes cached loaded view immediately on session/follow and reconciles host changes in cursor order", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "ch-follow-swr-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const host = new FakeChChannel();
  const row = host.add("swr-thread", directory);
  row.turns.push({
    id: "turn-1",
    status: "completed",
    items: [
      { id: "u1", type: "userMessage", content: [{ type: "text", text: "first" }] },
      { id: "a1", type: "agentMessage", text: "reply-1" },
    ],
  });
  const sessions = new ChSessions(
    host,
    new Workspaces(new DataDir(directory), directory),
    new EventHub(directory),
  );
  t.after(() => sessions.close());
  const rpc = new RpcRegistry();
  const streams = new Streams();
  sessions.register(rpc, streams);

  const follow = streams.endpoints.get("session/follow");
  assert.ok(follow);

  // First open warms the loaded view in WebThreadStates, then unfollows cleanly.
  const makeSink = (id: string) => {
    const frames: Array<Record<string, unknown>> = [];
    const cleanups: Array<() => void> = [];
    let closed = false;
    const sink: StreamSink = {
      id,
      get closed() {
        return closed;
      },
      push: (frame) => frames.push(frame as Record<string, unknown>),
      onClose: (cleanup) => cleanups.push(cleanup),
      end: () => {
        closed = true;
        for (const cleanup of cleanups.splice(0)) cleanup();
      },
      fail: (code, message) => {
        throw new Error(`${code}: ${message}`);
      },
    };
    return { sink, frames };
  };

  const warm = makeSink("warm");
  await follow({ request: { address: { sessionId: row.id } } }, warm.sink);
  assert.equal(warm.frames[0]?.type, "snapshot");
  warm.sink.end();

  // Pause the Host snapshot during reopen and add a newer turn on the Host.
  const requested = Promise.withResolvers<undefined>();
  const release = Promise.withResolvers<undefined>();
  t.after(() => release.resolve(undefined));
  host.delaySnapshot = async () => {
    requested.resolve(undefined);
    await release.promise;
  };
  row.turns.push({
    id: "turn-2",
    status: "completed",
    items: [
      { id: "u2", type: "userMessage", content: [{ type: "text", text: "second" }] },
      { id: "a2", type: "agentMessage", text: "reply-2" },
    ],
  });

  const reopen = makeSink("reopen");
  t.after(() => reopen.sink.end());
  await follow({ request: { address: { sessionId: row.id } } }, reopen.sink);
  // First snapshot arrives immediately from the cached view while Host snapshot is still blocked.
  assert.equal(reopen.frames[0]?.type, "snapshot");
  const initialCursor = reopen.frames[0]?.cursor as number;
  assert.ok(initialCursor >= 0);

  await requested.promise;
  host.delaySnapshot = undefined;
  release.resolve(undefined);

  // Wait for background reconciliation to append the new turn with strictly advancing seq.
  const deadline = Date.now() + 2000;
  while (
    Date.now() < deadline &&
    !reopen.frames.some(
      (frame) => frame.type === "event" && JSON.stringify(frame).includes("reply-2"),
    )
  ) {
    await new Promise((r) => setTimeout(r, 10));
  }
  const eventSeqs = reopen.frames
    .filter((frame) => frame.type === "event")
    .map((frame) => (frame.event as { seq: number }).seq);
  assert.ok(
    eventSeqs.length > 0,
    "background reconciliation must stream newly arrived turn events",
  );
  assert.ok(
    eventSeqs[0]! > initialCursor,
    "reconciled event seq must strictly advance past the cached opening cursor",
  );
  for (let i = 1; i < eventSeqs.length; i++) {
    assert.ok(eventSeqs[i]! > eventSeqs[i - 1]!, "reconciled event seqs must never move backwards");
  }
});

it("skips cancelled SWR reconciliations and coalesces rapid reopen without serial double reads", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "ch-follow-swr-rapid-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const host = new FakeChChannel();
  const row = host.add("rapid-thread", directory);
  const sessions = new ChSessions(
    host,
    new Workspaces(new DataDir(directory), directory),
    new EventHub(directory),
  );
  t.after(() => sessions.close());
  const rpc = new RpcRegistry();
  const streams = new Streams();
  sessions.register(rpc, streams);
  const follow = streams.endpoints.get("session/follow");
  assert.ok(follow);

  const makeSink = (id: string) => {
    const frames: Array<Record<string, unknown>> = [];
    const cleanups: Array<() => void> = [];
    let closed = false;
    const sink: StreamSink = {
      id,
      get closed() {
        return closed;
      },
      push: (frame) => frames.push(frame as Record<string, unknown>),
      onClose: (cleanup) => cleanups.push(cleanup),
      end: () => {
        closed = true;
        for (const cleanup of cleanups.splice(0)) cleanup();
      },
      fail: (code, message) => {
        throw new Error(`${code}: ${message}`);
      },
    };
    return { sink, frames };
  };

  // Warm the view once via follow.
  const warm = makeSink("warm");
  await follow({ request: { address: { sessionId: row.id } } }, warm.sink);
  warm.sink.end();
  const snapshotsAfterWarm = host.snapshots;

  // Immediate open + close (rapid A -> B -> C switch-away) must not pile up background snapshots.
  const transient = makeSink("transient");
  await follow({ request: { address: { sessionId: row.id } } }, transient.sink);
  transient.sink.end();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(host.snapshots, snapshotsAfterWarm);

  // While one SWR snapshot is in flight, a second follow gets the cached frame immediately
  // and shares the in-flight SWR read instead of chaining a second serial snapshot.
  const requested = Promise.withResolvers<undefined>();
  const release = Promise.withResolvers<undefined>();
  t.after(() => release.resolve(undefined));
  host.delaySnapshot = async () => {
    requested.resolve(undefined);
    await release.promise;
  };
  const firstReopen = makeSink("reopen-1");
  t.after(() => firstReopen.sink.end());
  await follow({ request: { address: { sessionId: row.id } } }, firstReopen.sink);
  await requested.promise;

  const secondReopen = makeSink("reopen-2");
  t.after(() => secondReopen.sink.end());
  await follow({ request: { address: { sessionId: row.id } } }, secondReopen.sink);
  assert.equal(secondReopen.frames[0]?.type, "snapshot");

  host.delaySnapshot = undefined;
  release.resolve(undefined);
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(
    host.snapshots,
    snapshotsAfterWarm + 1,
    "concurrent SWR follow must share the in-flight read instead of chaining a duplicate snapshot",
  );
});
