import { afterEach, expect, it, vi } from "vitest";
import {
  composerSuggestionFor,
  resetComposerSuggestionStreamForTest,
  setComposerSuggestion,
  updateComposerSuggestionSubscription,
} from "../src/client/composer-suggestions.ts";

interface FetchCall {
  readonly url: string;
  readonly init?: RequestInit;
  readonly body?: { method: string; params: Record<string, unknown> };
}

function streamFetch(options?: {
  subscribeOk?: (index: number) => boolean;
  subscribeDelay?: (index: number) => Promise<void> | undefined;
}): {
  calls: FetchCall[];
  streams: Array<ReadableStreamDefaultController<Uint8Array>>;
  fetch: typeof fetch;
} {
  const calls: FetchCall[] = [];
  const streams: Array<ReadableStreamDefaultController<Uint8Array>> = [];
  let subscribeCount = 0;
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const rawBody = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    calls.push({ url, init, body: rawBody });
    if (init?.method === "GET") {
      let controller!: ReadableStreamDefaultController<Uint8Array>;
      const body = new ReadableStream<Uint8Array>({
        start(c) {
          controller = c;
        },
      });
      streams.push(controller);
      return { ok: true, body } as Response;
    }
    const isSubscribe = rawBody?.params?.action === "subscribe";
    const subscribeIndex = isSubscribe ? ++subscribeCount : 0;
    const ok = isSubscribe ? (options?.subscribeOk?.(subscribeIndex) ?? true) : true;
    const delay = isSubscribe ? options?.subscribeDelay?.(subscribeIndex) : undefined;
    if (delay !== undefined) await delay;
    return { ok, body: null } as Response;
  }) as unknown as typeof fetch;
  return { calls, streams, fetch: fetchMock };
}

async function flush(): Promise<void> {
  for (let index = 0; index < 6; index += 1) await Promise.resolve();
}

afterEach(() => {
  resetComposerSuggestionStreamForTest();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it("opens a dedicated feed and subscribes active Threads once it is ready", async () => {
  const mock = streamFetch();
  vi.stubGlobal("fetch", mock.fetch);

  await updateComposerSuggestionSubscription("thread-a", "subscribe");
  await flush();
  expect(mock.calls[0]?.url.split("?")[0]).toBe("api/ch/v1/events");
  expect(mock.calls[0]?.url).toContain("consumerId=");
  expect(mock.calls[0]?.init?.signal).toBeInstanceOf(AbortSignal);
  expect(mock.calls).toContainEqual(
    expect.objectContaining({
      url: "api/ch/v1/rpc",
      body: expect.objectContaining({
        params: expect.objectContaining({ threadId: "thread-a", action: "subscribe" }),
      }),
    }),
  );

  await updateComposerSuggestionSubscription("thread-b", "subscribe");
  await updateComposerSuggestionSubscription("thread-a", "subscribe");
  const subscribeRpcs = mock.calls.filter((call) => call.body?.params?.action === "subscribe");
  expect(subscribeRpcs.map((call) => call.body?.params.threadId).sort()).toEqual([
    "thread-a",
    "thread-b",
  ]);

  await updateComposerSuggestionSubscription("thread-a", "unsubscribe");
  expect(mock.calls.at(-1)?.body?.params).toMatchObject({
    threadId: "thread-a",
    action: "unsubscribe",
  });
  expect(mock.calls[0]?.init?.signal?.aborted).toBe(false);

  await updateComposerSuggestionSubscription("thread-b", "unsubscribe");
  expect(mock.calls[0]?.init?.signal?.aborted).toBe(true);
  expect(mock.calls.filter((call) => call.url.startsWith("api/ch/v1/events"))).toHaveLength(1);
});

it("uses a new consumerId for each reconnected feed and its subscribe RPCs", async () => {
  vi.useFakeTimers();
  const mock = streamFetch();
  vi.stubGlobal("fetch", mock.fetch);

  await updateComposerSuggestionSubscription("thread-reconnect", "subscribe");
  await flush();
  const firstFeed = mock.calls.find((call) => call.url.startsWith("api/ch/v1/events"));
  const firstConsumerId = new URL(`http://local/${firstFeed?.url}`).searchParams.get("consumerId");
  expect(firstConsumerId).toBeTruthy();
  expect(
    mock.calls.find((call) => call.body?.params?.action === "subscribe")?.body?.params?.consumerId,
  ).toBe(firstConsumerId);

  mock.streams[0]?.close();
  await flush();
  await vi.advanceTimersByTimeAsync(1_001);
  await flush();
  const feeds = mock.calls.filter((call) => call.url.startsWith("api/ch/v1/events"));
  expect(feeds).toHaveLength(2);
  const secondConsumerId = new URL(`http://local/${feeds[1]?.url}`).searchParams.get("consumerId");
  expect(secondConsumerId).toBeTruthy();
  expect(secondConsumerId).not.toBe(firstConsumerId);
  const subscribeRpcs = mock.calls.filter((call) => call.body?.params?.action === "subscribe");
  expect(subscribeRpcs).toHaveLength(2);
  expect(subscribeRpcs[1]?.body?.params?.consumerId).toBe(secondConsumerId);
});

it("aborts the feed and retries after a failed subscribe RPC", async () => {
  vi.useFakeTimers();
  const mock = streamFetch({ subscribeOk: (index) => index > 1 });
  vi.stubGlobal("fetch", mock.fetch);

  await updateComposerSuggestionSubscription("thread-retry", "subscribe");
  await flush();
  const firstFeed = mock.calls.find((call) => call.url.startsWith("api/ch/v1/events"));
  const firstConsumerId = new URL(`http://local/${firstFeed?.url}`).searchParams.get("consumerId");
  expect(firstFeed?.init?.signal?.aborted).toBe(true);
  const unsubscribeRpcs = mock.calls.filter((call) => call.body?.params?.action === "unsubscribe");
  expect(unsubscribeRpcs).toHaveLength(1);
  expect(unsubscribeRpcs[0]?.body?.params).toMatchObject({
    threadId: "thread-retry",
    consumerId: firstConsumerId,
    action: "unsubscribe",
  });

  await vi.advanceTimersByTimeAsync(1_001);
  await flush();
  const feeds = mock.calls.filter((call) => call.url.startsWith("api/ch/v1/events"));
  expect(feeds).toHaveLength(2);
  expect(feeds[1]?.init?.signal?.aborted).toBe(false);
  const subscribeRpcs = mock.calls.filter((call) => call.body?.params?.action === "subscribe");
  expect(subscribeRpcs).toHaveLength(2);
  expect(subscribeRpcs[1]?.body?.params).toMatchObject({
    threadId: "thread-retry",
    action: "subscribe",
  });
});

it("backs off progressively while subscribe RPC keeps failing", async () => {
  vi.useFakeTimers();
  const mock = streamFetch({ subscribeOk: () => false });
  vi.stubGlobal("fetch", mock.fetch);

  await updateComposerSuggestionSubscription("thread-backoff", "subscribe");
  await flush();
  expect(mock.streams).toHaveLength(1);
  expect(mock.calls[0]?.init?.signal?.aborted).toBe(true);

  await vi.advanceTimersByTimeAsync(1_001);
  await flush();
  expect(mock.streams).toHaveLength(2);
  expect(mock.calls.filter((call) => call.body?.params?.action === "subscribe")).toHaveLength(2);
  const secondFeedAborted = mock.calls
    .filter((call) => call.url.startsWith("api/ch/v1/events"))
    .at(-1)?.init?.signal?.aborted;
  expect(secondFeedAborted).toBe(true);

  await vi.advanceTimersByTimeAsync(1_001);
  await flush();
  expect(mock.streams).toHaveLength(2);

  await vi.advanceTimersByTimeAsync(1_000);
  await flush();
  expect(mock.streams).toHaveLength(3);
  expect(mock.calls.filter((call) => call.body?.params?.action === "subscribe")).toHaveLength(3);
});

it("reopens an interrupted feed and resubscribes active Threads", async () => {
  vi.useFakeTimers();
  const mock = streamFetch();
  vi.stubGlobal("fetch", mock.fetch);

  await updateComposerSuggestionSubscription("thread-reconnect", "subscribe");
  await flush();
  expect(mock.streams).toHaveLength(1);
  expect(mock.calls.filter((call) => call.body?.params?.action === "subscribe")).toHaveLength(1);

  mock.streams[0]?.close();
  await flush();
  await vi.advanceTimersByTimeAsync(1_001);
  await flush();
  expect(mock.streams).toHaveLength(2);
  expect(mock.calls.filter((call) => call.body?.params?.action === "subscribe")).toHaveLength(2);
  expect(mock.calls.at(-1)?.body?.params).toMatchObject({
    threadId: "thread-reconnect",
    action: "subscribe",
  });

  await updateComposerSuggestionSubscription("thread-reconnect", "unsubscribe");
  const feeds = mock.calls.filter((call) => call.url.startsWith("api/ch/v1/events"));
  expect(feeds.at(-1)?.init?.signal?.aborted).toBe(true);
});

it("aborts the feed immediately when the last Thread leaves even if unsubscribe hangs", async () => {
  vi.useFakeTimers();
  const calls: FetchCall[] = [];
  let streamController!: ReadableStreamDefaultController<Uint8Array>;
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const rawBody = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    calls.push({ url, init, body: rawBody });
    if (init?.method === "GET") {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          streamController = controller;
        },
      });
      return { ok: true, body } as Response;
    }
    if (rawBody?.params?.action === "unsubscribe") return new Promise<Response>(() => undefined);
    return { ok: true, body: null } as Response;
  }) as unknown as typeof fetch;
  vi.stubGlobal("fetch", fetchMock);

  await updateComposerSuggestionSubscription("thread-last", "subscribe");
  await flush();
  const feedSignal = calls.find((call) => call.url.startsWith("api/ch/v1/events"))?.init?.signal;
  expect(feedSignal?.aborted).toBe(false);

  void updateComposerSuggestionSubscription("thread-last", "unsubscribe");
  expect(feedSignal?.aborted).toBe(true);
  await vi.advanceTimersByTimeAsync(20_000);
  expect(calls.filter((call) => call.url.startsWith("api/ch/v1/events"))).toHaveLength(1);
  expect(streamController).toBeDefined();
});

it("compensates a subscribe that completes after its feed was replaced", async () => {
  vi.useFakeTimers();
  let releaseSubscribe!: () => void;
  const mock = streamFetch({
    subscribeDelay: (index) =>
      index === 1
        ? new Promise<void>((resolve) => {
            releaseSubscribe = resolve;
          })
        : undefined,
  });
  vi.stubGlobal("fetch", mock.fetch);

  await updateComposerSuggestionSubscription("thread-late", "subscribe");
  await flush();
  mock.streams[0]?.close();
  await flush();
  await vi.advanceTimersByTimeAsync(1_001);
  await flush();

  const feeds = mock.calls.filter((call) => call.url.startsWith("api/ch/v1/events"));
  expect(feeds).toHaveLength(2);
  const firstConsumerId = new URL(`http://local/${feeds[0]?.url}`).searchParams.get("consumerId");
  const secondConsumerId = new URL(`http://local/${feeds[1]?.url}`).searchParams.get("consumerId");
  expect(firstConsumerId).toBeTruthy();
  expect(secondConsumerId).toBeTruthy();
  expect(secondConsumerId).not.toBe(firstConsumerId);
  const subscribeRpcs = mock.calls.filter((call) => call.body?.params?.action === "subscribe");
  expect(subscribeRpcs.map((call) => call.body?.params?.consumerId)).toEqual([
    firstConsumerId,
    secondConsumerId,
  ]);

  releaseSubscribe();
  await flush();
  const unsubscribeRpcs = mock.calls.filter((call) => call.body?.params?.action === "unsubscribe");
  expect(unsubscribeRpcs).toHaveLength(1);
  expect(unsubscribeRpcs[0]?.body?.params).toMatchObject({
    threadId: "thread-late",
    consumerId: firstConsumerId,
    action: "unsubscribe",
  });
  expect(feeds[1]?.init?.signal?.aborted).toBe(false);

  await updateComposerSuggestionSubscription("thread-late", "unsubscribe");
  expect(mock.calls.at(-1)?.body?.params).toMatchObject({
    threadId: "thread-late",
    consumerId: secondConsumerId,
    action: "unsubscribe",
  });
  expect(feeds[1]?.init?.signal?.aborted).toBe(true);
});

it("compensates a subscribe that completes after the last Thread unsubscribed", async () => {
  vi.useFakeTimers();
  let releaseSubscribe!: () => void;
  const mock = streamFetch({
    subscribeDelay: (index) =>
      index === 1
        ? new Promise<void>((resolve) => {
            releaseSubscribe = resolve;
          })
        : undefined,
  });
  vi.stubGlobal("fetch", mock.fetch);

  await updateComposerSuggestionSubscription("thread-last-late", "subscribe");
  await flush();
  const feed = mock.calls.find((call) => call.url.startsWith("api/ch/v1/events"));
  const consumerId = new URL(`http://local/${feed?.url}`).searchParams.get("consumerId");
  expect(consumerId).toBeTruthy();
  expect(feed?.init?.signal?.aborted).toBe(false);

  await updateComposerSuggestionSubscription("thread-last-late", "unsubscribe");
  expect(feed?.init?.signal?.aborted).toBe(true);
  releaseSubscribe();
  await flush();
  const unsubscribeRpcs = mock.calls.filter((call) => call.body?.params?.action === "unsubscribe");
  expect(unsubscribeRpcs).toHaveLength(2);
  for (const call of unsubscribeRpcs) {
    expect(call.body?.params).toMatchObject({
      threadId: "thread-last-late",
      consumerId,
      action: "unsubscribe",
    });
  }
  await vi.advanceTimersByTimeAsync(20_000);
  expect(mock.calls.filter((call) => call.url.startsWith("api/ch/v1/events"))).toHaveLength(1);
});

it("caches suggestions only for subscribed Threads and clears them on unsubscribe", async () => {
  const mock = streamFetch();
  vi.stubGlobal("fetch", mock.fetch);

  setComposerSuggestion({ threadId: "thread-b", sourceTurnId: "turn-1", text: "next b" });
  expect(composerSuggestionFor("thread-b")).toBeUndefined();

  await updateComposerSuggestionSubscription("thread-a", "subscribe");
  await flush();
  const suggestion = { threadId: "thread-a", sourceTurnId: "turn-1", text: "next a" };
  setComposerSuggestion(suggestion);
  expect(composerSuggestionFor("thread-a")).toEqual(suggestion);
  setComposerSuggestion({ threadId: "thread-b", sourceTurnId: "turn-2", text: "next b" });
  expect(composerSuggestionFor("thread-b")).toBeUndefined();

  // Editing stops new samples but keeps the last suggestion for an empty draft.
  await updateComposerSuggestionSubscription("thread-a", "pause");
  expect(mock.calls.at(-1)?.body?.params).toMatchObject({
    threadId: "thread-a",
    action: "unsubscribe",
  });
  setComposerSuggestion({ ...suggestion, text: "late result" });
  expect(composerSuggestionFor("thread-a")).toEqual(suggestion);
  await updateComposerSuggestionSubscription("thread-a", "subscribe");
  await flush();
  expect(mock.calls.at(-1)?.body?.params?.action).toBe("subscribe");
  expect(composerSuggestionFor("thread-a")).toEqual(suggestion);

  await updateComposerSuggestionSubscription("thread-a", "unsubscribe");
  expect(composerSuggestionFor("thread-a")).toBeUndefined();

  // Leaving the thread while editing must also discard its paused suggestion.
  await updateComposerSuggestionSubscription("thread-a", "subscribe");
  await flush();
  setComposerSuggestion(suggestion);
  await updateComposerSuggestionSubscription("thread-a", "pause");
  await updateComposerSuggestionSubscription("thread-a", "unsubscribe");
  expect(composerSuggestionFor("thread-a")).toBeUndefined();
});
