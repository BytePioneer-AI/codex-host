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
