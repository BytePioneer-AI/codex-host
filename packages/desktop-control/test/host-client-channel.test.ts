import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import type { ClientChannelDescriptor } from "@codexhost/shared-contracts";
import { afterEach, expect, it, vi } from "vitest";

import { HostClientChannel, type HostClientUpdate } from "../src/host-client-channel.js";

const cleanup: Array<() => unknown> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

async function fixture() {
  const directory = await mkdtemp(path.join(tmpdir(), "codexhost-client-channel-"));
  cleanup.push(() => rm(directory, { recursive: true, force: true }));
  const descriptor: ClientChannelDescriptor = {
    version: 1,
    pid: process.pid,
    port: 9000,
    token: randomBytes(32).toString("hex"),
    startedAt: Date.now(),
    epoch: randomUUID(),
    owner: "service",
  };
  await writeFile(path.join(directory, `host-${descriptor.pid}.json`), JSON.stringify(descriptor), {
    mode: 0o600,
  });
  const channel = new HostClientChannel(directory, descriptor);
  cleanup.push(() => channel.close());
  const hello = (sequence: number) => ({
    type: "hello" as const,
    version: 1 as const,
    cursor: { epoch: descriptor.epoch, sequence },
    reset: true,
  });
  return { channel, hello };
}

function encode(frame: unknown) {
  return new TextEncoder().encode(`${JSON.stringify(frame)}\n`);
}

it("reconnects even when the timed-out event read and its cancellation stay pending", async () => {
  const { channel, hello } = await fixture();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const lateRead = Promise.withResolvers<ReadableStreamReadResult<Uint8Array>>();
  const cancel = Promise.withResolvers<void>();
  let reads = 0;
  cleanup.push(() => {
    lateRead.resolve({ done: true, value: undefined });
    cancel.resolve();
  });
  const oldResponse = {
    ok: true,
    body: {
      getReader: () => ({
        read() {
          switch (reads++) {
            case 0:
              return Promise.resolve({ done: false, value: encode(hello(1)) });
            case 1:
              return lateRead.promise;
            default:
              return Promise.resolve({ done: true, value: undefined });
          }
        },
        cancel: () => cancel.promise,
      }),
    },
  };
  const subscriptions: URL[] = [];
  vi.stubGlobal("fetch", async (input: string | URL) => {
    const url = new URL(input);
    if (url.pathname === "/v1/rpc") return Response.json({ result: { threads: [] } });
    expect(url.pathname).toBe("/v1/events");
    subscriptions.push(url);
    if (subscriptions.length === 1) return oldResponse;
    return new Response(new ReadableStream({ start: (body) => body.enqueue(encode(hello(2))) }));
  });
  const connectionStates: boolean[] = [];
  const reconnected = Promise.withResolvers<void>();
  channel.subscribe((update) => {
    if (update.type === "connection") connectionStates.push(update.online);
    if (update.type === "hello" && update.cursor.sequence === 2) reconnected.resolve();
  });
  await channel.start();

  await vi.advanceTimersByTimeAsync(45_000);
  expect(connectionStates).toEqual([false, true, false]);
  await expect(channel.request("thread/list", {})).rejects.toThrow("CH is disconnected");

  await vi.advanceTimersByTimeAsync(1_000);
  await reconnected.promise;
  expect(subscriptions[1]?.searchParams.get("after")).toBe("1");
  expect(connectionStates).toEqual([false, true, false, true]);
  await expect(channel.request("thread/list", {})).resolves.toEqual({ threads: [] });

  // A late frame from the retired stream must not replace the new cursor or restart the timer.
  lateRead.resolve({ done: false, value: encode(hello(99)) });
  await vi.advanceTimersByTimeAsync(1_000);
  const current: HostClientUpdate[] = [];
  channel.subscribe((update) => current.push(update))();
  expect(current).toEqual([{ type: "connection", online: true }, hello(2)]);
  expect(connectionStates).toEqual([false, true, false, true]);
});

it("ends a stalled handshake at its deadline and does not retry after close", async () => {
  const { channel, hello } = await fixture();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const fetching = Promise.withResolvers<void>();
  const response = Promise.withResolvers<Response>();
  const paths: string[] = [];
  vi.stubGlobal("fetch", (input: string | URL) => {
    paths.push(new URL(input).pathname);
    fetching.resolve();
    return response.promise;
  });
  let startupError: unknown;
  void channel.start().catch((error: unknown) => {
    startupError = error;
  });
  await fetching.promise;

  await vi.advanceTimersByTimeAsync(5_000);
  expect(startupError).toEqual(new Error("Host event connection unavailable"));
  channel.close();

  let canceled = false;
  response.resolve(
    new Response(
      new ReadableStream({
        start: (body) => body.enqueue(encode(hello(1))),
        cancel() {
          canceled = true;
        },
      }),
    ),
  );
  await vi.advanceTimersByTimeAsync(46_000);
  expect(canceled).toBe(true);
  expect(paths).toEqual(["/v1/events"]);
});

it("requests liveDeltaV1=1 and routes item-delta only to opt-in subscribers while tolerating non-advancing sequences", async () => {
  const { channel, hello } = await fixture();
  const subscriptions: URL[] = [];
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  vi.stubGlobal("fetch", async (input: string | URL) => {
    const url = new URL(input);
    expect(url.pathname).toBe("/v1/events");
    subscriptions.push(url);
    return new Response(
      new ReadableStream({
        start(streamController) {
          controller = streamController;
          streamController.enqueue(encode(hello(5)));
        },
      }),
    );
  });

  const legacyUpdates: HostClientUpdate[] = [];
  const liveDeltaUpdates: HostClientUpdate[] = [];
  const offLegacy = channel.subscribe((update) => legacyUpdates.push(update));
  const offLive = channel.subscribe((update) => liveDeltaUpdates.push(update), undefined, {
    liveDelta: true,
  });
  cleanup.push(offLegacy, offLive);

  await channel.start();
  expect(subscriptions).toHaveLength(1);
  expect(subscriptions[0]?.searchParams.get("liveDeltaV1")).toBe("1");

  const epoch = hello(5).cursor.epoch;
  // High-frequency item-delta bypasses the 512-entry history ring by reusing the current sequence.
  const sameSeqDelta = {
    type: "item-delta" as const,
    cursor: { epoch, sequence: 5 },
    threadId: "thread-1",
    turnId: "turn-1",
    itemId: "msg-1",
    kind: "text" as const,
    offset: 0,
    delta: "Hello",
  };
  const nextChanged = {
    type: "changed" as const,
    cursor: { epoch, sequence: 6 },
    threadId: "thread-1",
    method: "turn/completed",
  };
  controller.enqueue(encode(sameSeqDelta));
  controller.enqueue(encode(nextChanged));

  await vi.waitFor(() => {
    expect(legacyUpdates.some((u) => u.type === "changed" && u.method === "turn/completed")).toBe(
      true,
    );
  });

  expect(legacyUpdates.filter((u) => u.type === "item-delta")).toEqual([]);
  expect(liveDeltaUpdates.filter((u) => u.type === "item-delta")).toEqual([sameSeqDelta]);
  expect(liveDeltaUpdates.some((u) => u.type === "changed" && u.method === "turn/completed")).toBe(
    true,
  );
  controller.close();
});

it("requests composerSuggestionV1=1 and routes composer-suggestion only to opt-in subscribers", async () => {
  const { channel, hello } = await fixture();
  const subscriptions: URL[] = [];
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  vi.stubGlobal("fetch", async (input: string | URL) => {
    const url = new URL(input);
    expect(url.pathname).toBe("/v1/events");
    subscriptions.push(url);
    return new Response(
      new ReadableStream({
        start(streamController) {
          controller = streamController;
          streamController.enqueue(encode(hello(5)));
        },
      }),
    );
  });

  const legacyUpdates: HostClientUpdate[] = [];
  const suggestionUpdates: HostClientUpdate[] = [];
  const offLegacy = channel.subscribe((update) => legacyUpdates.push(update));
  const offSuggestion = channel.subscribe((update) => suggestionUpdates.push(update), undefined, {
    composerSuggestion: true,
  });
  cleanup.push(offLegacy, offSuggestion);

  await channel.start();
  expect(subscriptions).toHaveLength(1);
  expect(subscriptions[0]?.searchParams.get("composerSuggestionV1")).toBe("1");

  const epoch = hello(5).cursor.epoch;
  const sameSeqSuggestion = {
    type: "composer-suggestion" as const,
    cursor: { epoch, sequence: 5 },
    threadId: "thread-1",
    sourceTurnId: "turn-1",
    text: "Next step",
  };
  const nextChanged = {
    type: "changed" as const,
    cursor: { epoch, sequence: 6 },
    threadId: "thread-1",
    method: "turn/completed",
  };
  controller.enqueue(encode(sameSeqSuggestion));
  controller.enqueue(encode(nextChanged));

  await vi.waitFor(() => {
    expect(legacyUpdates.some((u) => u.type === "changed" && u.method === "turn/completed")).toBe(
      true,
    );
  });

  expect(legacyUpdates.filter((u) => u.type === "composer-suggestion")).toEqual([]);
  expect(suggestionUpdates.filter((u) => u.type === "composer-suggestion")).toEqual([
    sameSeqSuggestion,
  ]);
  expect(suggestionUpdates.some((u) => u.type === "changed" && u.method === "turn/completed")).toBe(
    true,
  );
  controller.close();
});

it("retries a read-only snapshot once on a transient socket error while never retrying RPC mutations", async () => {
  const { channel, hello } = await fixture();
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  let snapshotAttempts = 0;
  let rpcAttempts = 0;
  const epoch = hello(1).cursor.epoch;

  vi.stubGlobal("fetch", async (input: string | URL) => {
    const url = new URL(input);
    if (url.pathname === "/v1/events") {
      return new Response(
        new ReadableStream({
          start(streamController) {
            controller = streamController;
            streamController.enqueue(encode(hello(1)));
          },
        }),
      );
    }
    if (url.pathname === "/v1/snapshot") {
      snapshotAttempts += 1;
      if (snapshotAttempts === 1) {
        throw new TypeError("fetch failed: ECONNRESET");
      }
      return Response.json({
        result: {
          cursor: { epoch, sequence: 1 },
          activeTurnId: null,
          thread: {
            id: "thread-1",
            preview: "",
            modelProvider: "codexhost",
            createdAt: 1,
            updatedAt: 1,
            status: { type: "idle" },
            path: null,
            cwd: "/tmp",
            cliVersion: "1.0.0",
            source: "appServer",
            turns: [],
          },
          turnsPage: { data: [], nextCursor: null },
          configuration: {},
          interactions: [],
        },
      });
    }
    if (url.pathname === "/v1/rpc") {
      rpcAttempts += 1;
      throw new TypeError("fetch failed: ECONNRESET");
    }
    throw new Error(`Unexpected path: ${url.pathname}`);
  });

  await channel.start();

  const snap = await channel.snapshot("thread-1");
  expect(snap.thread.id).toBe("thread-1");
  expect(snapshotAttempts).toBe(2);

  await expect(channel.request("turn/start", { threadId: "thread-1" })).rejects.toMatchObject({
    code: -32093,
    message: expect.stringContaining("CH connection lost"),
  });
  expect(rpcAttempts).toBe(1);

  controller.close();
});

it("distinguishes per-request timeout from connection loss while keeping the channel online", async () => {
  const { channel, hello } = await fixture();
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  let slowRequestAborted = false;

  vi.stubGlobal("fetch", async (input: string | URL, init?: RequestInit) => {
    const url = new URL(input);
    if (url.pathname === "/v1/events") {
      return new Response(
        new ReadableStream({
          start(streamController) {
            controller = streamController;
            streamController.enqueue(encode(hello(1)));
          },
        }),
      );
    }
    if (url.pathname === "/v1/rpc") {
      const payload = JSON.parse(String(init?.body ?? "{}")) as { method?: string };
      if (payload.method === "codexhost/storage/worktrees/list") {
        return await new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener(
            "abort",
            () => {
              slowRequestAborted = true;
              reject(init.signal?.reason ?? new DOMException("Timed out", "TimeoutError"));
            },
            { once: true },
          );
        });
      }
      if (payload.method === "thread/list") {
        return Response.json({ result: { threads: [] } });
      }
      throw new TypeError("fetch failed: ECONNRESET");
    }
    throw new Error(`Unexpected path: ${url.pathname}`);
  });

  await channel.start();

  // Per-request timeout while event stream stays connected reports timeout, not connection lost.
  await expect(
    channel.request("codexhost/storage/worktrees/list", { includeSizes: true }, 40),
  ).rejects.toMatchObject({
    code: -32093,
    message: expect.stringMatching(
      /CH request timed out.*still connected.*outcome may be unknown/i,
    ),
  });
  expect(slowRequestAborted).toBe(true);

  // Channel remains online and subsequent fast requests succeed immediately.
  await expect(channel.request("thread/list", {})).resolves.toEqual({ threads: [] });

  // Transport drop without timeout still reports connection lost.
  await expect(channel.request("turn/start", { threadId: "thread-1" })).rejects.toMatchObject({
    code: -32093,
    message: expect.stringContaining("CH connection lost"),
  });

  controller.close();
});
