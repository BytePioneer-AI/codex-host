import type { JsonObject, JsonValue } from "@codexhost/protocol-core";
import { expect, it, vi } from "vitest";
import type { ComposerSuggestion } from "@codexhost/shared-contracts";

import {
  ComposerSuggestions,
  type ComposerSuggestionRequest,
} from "../src/codex-runtime/composer-suggestions.js";
import { OfficialRequestBroker } from "../src/official-request-broker.js";

type Handler = (params: JsonObject) => unknown;

function sourceHandlers(): Record<string, Handler> {
  return {
    "thread/read": () => ({
      thread: {
        id: "thread-1",
        modelProvider: "openai",
        status: { type: "idle" },
        turns: [],
      },
    }),
    "thread/queue/list": () => ({ data: [] }),
  };
}

function setup(
  handlers: Record<string, Handler>,
  timeoutMs = 1_000,
): {
  suggestions: ComposerSuggestions;
  request: ComposerSuggestionRequest;
  calls: Array<{ method: string; params: JsonObject }>;
  published: ComposerSuggestion[];
} {
  const calls: Array<{ method: string; params: JsonObject }> = [];
  const published: ComposerSuggestion[] = [];
  let sampleId = 0;
  const request: ComposerSuggestionRequest = async (method, params, onRequestId) => {
    calls.push({ method, params });
    if (method === "thread/sample" && onRequestId !== undefined) {
      sampleId += 1;
      onRequestId(`codexhost:official:sample-${String(sampleId)}`);
    }
    const handler = handlers[method];
    if (handler === undefined) {
      return { error: { code: -32601, message: `Unknown method ${method}` } };
    }
    const out = await handler(params);
    if (
      out !== null &&
      typeof out === "object" &&
      "error" in out &&
      typeof (out as { error?: { code?: unknown } }).error?.code === "number"
    ) {
      return out as { error: { code: number; message: string } };
    }
    return { result: out as JsonValue };
  };
  const suggestions = new ComposerSuggestions({
    publish: (suggestion) => published.push(suggestion),
    request,
    timeoutMs,
  });
  return { suggestions, request, calls, published };
}

function completeTurn(
  suggestions: ComposerSuggestions,
  turnId = "turn-1",
  status = "completed",
): void {
  suggestions.observeMessage("turn/completed", {
    threadId: "thread-1",
    turn: { id: turnId, status },
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

it("projects a supported native prediction after a subscribed Turn completes and reuses its cache", async () => {
  const { suggestions, calls, published } = setup({
    ...sourceHandlers(),
    "thread/prediction/request": () => ({}),
  });
  suggestions.subscribe("thread-1", "consumer-a");
  expect(calls).toEqual([]);

  completeTurn(suggestions);
  await vi.waitFor(() =>
    expect(calls.map((call) => call.method)).toContain("thread/prediction/request"),
  );
  expect(calls.map((call) => call.method)).toEqual([
    "thread/read",
    "thread/queue/list",
    "thread/prediction/request",
  ]);
  expect(calls.at(-1)?.params).toEqual({ threadId: "thread-1", sourceTurnId: "turn-1" });

  suggestions.observeMessage("thread/prediction/updated", {
    threadId: "thread-1",
    sourceTurnId: "turn-1",
    result: { type: "completed", text: "  Add focused tests next  " },
  });
  expect(published).toEqual([
    { threadId: "thread-1", sourceTurnId: "turn-1", text: "Add focused tests next" },
  ]);

  const before = calls.length;
  completeTurn(suggestions);
  await vi.waitFor(() => expect(published).toHaveLength(2));
  expect(calls).toHaveLength(before);
});

it("falls back to sampling when prediction is unsupported and decodes fenced JSON", async () => {
  const { suggestions, calls, published } = setup({
    ...sourceHandlers(),
    "thread/prediction/request": () => ({ error: { code: -32601, message: "Unknown method" } }),
    "thread/sample": () => ({
      responseId: "response-1",
      sourceTurnId: "turn-1",
      text: '```json\n{"suggestion":"Run the focused tests"}\n```',
    }),
  });
  suggestions.subscribe("thread-1", "consumer-a");
  completeTurn(suggestions);
  await vi.waitFor(() => expect(calls.some((call) => call.method === "thread/sample")).toBe(true));
  const sample = calls.find((call) => call.method === "thread/sample");
  expect(sample?.params).toMatchObject({
    threadId: "thread-1",
    expectedTurnId: "turn-1",
    threadSource: "composer_predictions",
    turnTrigger: "composer_predictions",
    disableMcp: true,
    responsesapiClientMetadata: {
      prediction_source_thread_id: "thread-1",
      prediction_source_turn_id: "turn-1",
      prediction_trigger: "live",
    },
  });
  await vi.waitFor(() => expect(published).toHaveLength(1));
  expect(published[0]).toEqual({
    threadId: "thread-1",
    sourceTurnId: "turn-1",
    text: "Run the focused tests",
  });
});

it("silently gives up when sampling is unsupported and skips null suggestions", async () => {
  const nullSuggestion = setup({
    ...sourceHandlers(),
    "thread/prediction/request": () => ({ error: { code: -32601, message: "Unknown method" } }),
    "thread/sample": () => ({
      responseId: "response-1",
      sourceTurnId: "turn-1",
      text: '{"suggestion":null}',
    }),
  });
  nullSuggestion.suggestions.subscribe("thread-1", "consumer-a");
  completeTurn(nullSuggestion.suggestions);
  await vi.waitFor(() =>
    expect(nullSuggestion.calls.some((call) => call.method === "thread/sample")).toBe(true),
  );
  await new Promise((resolve) => setTimeout(resolve, 10));
  expect(nullSuggestion.published).toEqual([]);
  // The empty result is cached for this Turn, so a duplicate completion never re-samples.
  completeTurn(nullSuggestion.suggestions);
  await new Promise((resolve) => setTimeout(resolve, 10));
  expect(nullSuggestion.calls.filter((call) => call.method === "thread/sample")).toHaveLength(1);

  const unsupported = setup({
    ...sourceHandlers(),
    "thread/prediction/request": () => ({ error: { code: -32601, message: "Unknown method" } }),
    "thread/sample": () => ({ error: { code: -32601, message: "Unknown method" } }),
  });
  unsupported.suggestions.subscribe("thread-1", "consumer-a");
  completeTurn(unsupported.suggestions);
  await vi.waitFor(() =>
    expect(unsupported.calls.some((call) => call.method === "thread/sample")).toBe(true),
  );
  await new Promise((resolve) => setTimeout(resolve, 10));
  expect(unsupported.published).toEqual([]);
});

it("does not generate for unsubscribed or unsuccessful Turn completions", async () => {
  const { suggestions, calls, published } = setup({
    ...sourceHandlers(),
    "thread/prediction/request": () => ({}),
  });
  completeTurn(suggestions);
  completeTurn(suggestions, "turn-2", "interrupted");
  await new Promise((resolve) => setTimeout(resolve, 10));
  expect(calls).toEqual([]);
  expect(published).toEqual([]);

  suggestions.subscribe("thread-1", "consumer-a");
  completeTurn(suggestions, "turn-3", "failed");
  await new Promise((resolve) => setTimeout(resolve, 10));
  expect(calls).toEqual([]);
});

it("does not backfill an old Turn when subscribing after completion", async () => {
  const { suggestions, calls, published } = setup({
    ...sourceHandlers(),
    "thread/prediction/request": () => ({}),
  });
  completeTurn(suggestions);
  suggestions.subscribe("thread-1", "consumer-a");
  await new Promise((resolve) => setTimeout(resolve, 10));
  expect(calls).toEqual([]);
  expect(published).toEqual([]);

  completeTurn(suggestions, "turn-2");
  await vi.waitFor(() =>
    expect(calls).toContainEqual({
      method: "thread/prediction/request",
      params: { threadId: "thread-1", sourceTurnId: "turn-2" },
    }),
  );
});

it("cancels an in-flight sample when a new Turn starts and drops its late result", async () => {
  let resolveSample!: (value: unknown) => void;
  const pending = new Promise<unknown>((resolve) => {
    resolveSample = resolve;
  });
  const { suggestions, calls, published } = setup({
    ...sourceHandlers(),
    "thread/prediction/request": () => ({ error: { code: -32601, message: "Unknown method" } }),
    "thread/sample": () => pending,
  });
  suggestions.subscribe("thread-1", "consumer-a");
  completeTurn(suggestions);
  await vi.waitFor(() => expect(calls.some((call) => call.method === "thread/sample")).toBe(true));

  suggestions.observeMessage("turn/started", { threadId: "thread-1", turn: { id: "turn-2" } });
  await vi.waitFor(() =>
    expect(calls).toContainEqual({
      method: "thread/sample/cancel",
      params: { requestId: "codexhost:official:sample-1" },
    }),
  );
  resolveSample({ responseId: "response-1", sourceTurnId: "turn-1", text: '{"suggestion":"Old"}' });
  await new Promise((resolve) => setTimeout(resolve, 10));
  expect(published).toEqual([]);
});

it("cancels an in-flight sample and clears the cache when a message is queued", async () => {
  let resolveSample!: (value: unknown) => void;
  const pending = new Promise<unknown>((resolve) => {
    resolveSample = resolve;
  });
  const { suggestions, calls, published } = setup({
    ...sourceHandlers(),
    "thread/prediction/request": () => ({ error: { code: -32601, message: "Unknown method" } }),
    "thread/sample": () => pending,
  });
  suggestions.subscribe("thread-1", "consumer-a");
  completeTurn(suggestions);
  await vi.waitFor(() => expect(calls.some((call) => call.method === "thread/sample")).toBe(true));

  suggestions.observeMessage("thread/queue/updated", {
    threadId: "thread-1",
    data: [{ id: "queued-1" }],
  });
  expect(calls).toContainEqual({
    method: "thread/sample/cancel",
    params: { requestId: "codexhost:official:sample-1" },
  });
  resolveSample({ responseId: "response-1", sourceTurnId: "turn-1", text: '{"suggestion":"Old"}' });
  await new Promise((resolve) => setTimeout(resolve, 10));
  expect(published).toEqual([]);

  completeTurn(suggestions);
  await vi.waitFor(() =>
    expect(calls.filter((call) => call.method === "thread/sample")).toHaveLength(2),
  );
});

it("unsubscribing cancels an in-flight sample and clears the cache", async () => {
  let resolveSample!: (value: unknown) => void;
  const pending = new Promise<unknown>((resolve) => {
    resolveSample = resolve;
  });
  const { suggestions, calls, published } = setup({
    ...sourceHandlers(),
    "thread/prediction/request": () => ({ error: { code: -32601, message: "Unknown method" } }),
    "thread/sample": () => pending,
  });
  suggestions.subscribe("thread-1", "consumer-a");
  completeTurn(suggestions);
  await vi.waitFor(() => expect(calls.some((call) => call.method === "thread/sample")).toBe(true));
  suggestions.unsubscribe("thread-1", "consumer-a");
  expect(calls).toContainEqual({
    method: "thread/sample/cancel",
    params: { requestId: "codexhost:official:sample-1" },
  });
  resolveSample({ responseId: "response-1", sourceTurnId: "turn-1", text: '{"suggestion":"Old"}' });
  await new Promise((resolve) => setTimeout(resolve, 10));
  expect(published).toEqual([]);

  suggestions.subscribe("thread-1", "consumer-a");
  completeTurn(suggestions);
  await vi.waitFor(() =>
    expect(calls.filter((call) => call.method === "thread/sample")).toHaveLength(2),
  );
});

it("cancels a timed-out sample", async () => {
  vi.useFakeTimers();
  try {
    const { suggestions, calls } = setup(
      {
        ...sourceHandlers(),
        "thread/prediction/request": () => ({ error: { code: -32601, message: "Unknown method" } }),
        "thread/sample": () => new Promise(() => undefined),
      },
      30,
    );
    suggestions.subscribe("thread-1", "consumer-a");
    completeTurn(suggestions);
    await vi.advanceTimersByTimeAsync(0);
    expect(calls.some((call) => call.method === "thread/sample")).toBe(true);
    await vi.advanceTimersByTimeAsync(31);
    expect(calls).toContainEqual({
      method: "thread/sample/cancel",
      params: { requestId: "codexhost:official:sample-1" },
    });
  } finally {
    vi.useRealTimers();
  }
});

it("cancels a sample after the OfficialRequestBroker times out first", async () => {
  const sent: JsonObject[] = [];
  let nextId = 0;
  const broker = new OfficialRequestBroker({
    timeoutMs: 20,
    nextId: () => `codexhost:official:${String(++nextId)}`,
    send: async (request) => {
      sent.push(request);
      const method = request.method;
      const id = request.id;
      if (typeof id !== "string") return;
      if (method === "thread/sample") return;
      if (method === "thread/prediction/request") {
        queueMicrotask(() =>
          broker.handle({ id, error: { code: -32601, message: "Unknown method" } }),
        );
        return;
      }
      const result =
        method === "thread/read"
          ? {
              thread: {
                id: "thread-1",
                modelProvider: "openai",
                status: { type: "idle" },
                turns: [],
              },
            }
          : method === "thread/queue/list"
            ? { data: [] }
            : {};
      queueMicrotask(() => broker.handle({ id, result }));
    },
  });
  const request: ComposerSuggestionRequest = async (method, params, onRequestId) => {
    try {
      const reply = await broker.request(method, params, false, onRequestId);
      const error = reply.error;
      if (isRecord(error) && typeof error.code === "number" && typeof error.message === "string") {
        return { error: { code: error.code, message: error.message } };
      }
      return { result: reply.result ?? null };
    } catch (error) {
      return {
        error: {
          code: -32603,
          message: error instanceof Error ? error.message : String(error),
        },
      };
    }
  };
  const published: ComposerSuggestion[] = [];
  const suggestions = new ComposerSuggestions({
    publish: (suggestion) => published.push(suggestion),
    request,
    timeoutMs: 500,
  });
  suggestions.subscribe("thread-1", "consumer-a");
  completeTurn(suggestions);
  await vi.waitFor(() => expect(sent.some((frame) => frame.method === "thread/sample")).toBe(true));
  const sample = sent.find((frame) => frame.method === "thread/sample");
  await vi.waitFor(() =>
    expect(sent).toContainEqual({
      id: expect.any(String),
      method: "thread/sample/cancel",
      params: { requestId: sample?.id },
    }),
  );
  expect(published).toEqual([]);
});

it("clears pending predictions and cached results on account changes", async () => {
  const { suggestions, calls, published } = setup({
    ...sourceHandlers(),
    "thread/prediction/request": () => ({}),
  });
  suggestions.subscribe("thread-1", "consumer-a");
  completeTurn(suggestions);
  await vi.waitFor(() =>
    expect(calls.some((call) => call.method === "thread/prediction/request")).toBe(true),
  );
  suggestions.observeMessage("account/updated", {});
  suggestions.observeMessage("thread/prediction/updated", {
    threadId: "thread-1",
    sourceTurnId: "turn-1",
    result: { type: "completed", text: "Late" },
  });
  expect(published).toEqual([]);

  completeTurn(suggestions);
  await vi.waitFor(() =>
    expect(calls.filter((call) => call.method === "thread/prediction/request").length).toBe(2),
  );
  suggestions.observeMessage("thread/prediction/updated", {
    threadId: "thread-1",
    sourceTurnId: "turn-1",
    result: { type: "completed", text: "First" },
  });
  expect(published).toHaveLength(1);
});

it("ignores prediction updates whose Turn does not match the pending request", async () => {
  const { suggestions, calls, published } = setup({
    ...sourceHandlers(),
    "thread/prediction/request": () => ({}),
  });
  suggestions.subscribe("thread-1", "consumer-a");
  completeTurn(suggestions);
  await vi.waitFor(() =>
    expect(calls.some((call) => call.method === "thread/prediction/request")).toBe(true),
  );
  suggestions.observeMessage("thread/prediction/updated", {
    threadId: "thread-1",
    sourceTurnId: "other-turn",
    result: { type: "completed", text: "Wrong turn" },
  });
  expect(published).toEqual([]);
});

it("keeps a Thread subscribed while another consumer remains and clears the cache on the last leave", async () => {
  const { suggestions, calls, published } = setup({
    ...sourceHandlers(),
    "thread/prediction/request": () => ({}),
  });
  suggestions.subscribe("thread-1", "consumer-a");
  suggestions.subscribe("thread-1", "consumer-b");
  suggestions.unsubscribe("thread-1", "consumer-a");
  completeTurn(suggestions);
  await vi.waitFor(() =>
    expect(calls.filter((call) => call.method === "thread/prediction/request")).toHaveLength(1),
  );
  suggestions.observeMessage("thread/prediction/updated", {
    threadId: "thread-1",
    sourceTurnId: "turn-1",
    result: { type: "completed", text: "Keep for B" },
  });
  expect(published).toEqual([{ threadId: "thread-1", sourceTurnId: "turn-1", text: "Keep for B" }]);

  suggestions.unsubscribe("thread-1", "consumer-b");
  suggestions.subscribe("thread-1", "consumer-a");
  completeTurn(suggestions);
  await vi.waitFor(() =>
    expect(calls.filter((call) => call.method === "thread/prediction/request")).toHaveLength(2),
  );
});

it("releases a closed consumer stream, cancelling in-flight work and stopping future generation", async () => {
  let resolveSample!: (value: unknown) => void;
  const pending = new Promise<unknown>((resolve) => {
    resolveSample = resolve;
  });
  const { suggestions, calls, published } = setup({
    ...sourceHandlers(),
    "thread/prediction/request": () => ({ error: { code: -32601, message: "Unknown method" } }),
    "thread/sample": () => pending,
  });
  suggestions.subscribe("thread-1", "consumer-a");
  completeTurn(suggestions);
  await vi.waitFor(() => expect(calls.some((call) => call.method === "thread/sample")).toBe(true));

  suggestions.releaseConsumer("consumer-a");
  expect(calls).toContainEqual({
    method: "thread/sample/cancel",
    params: { requestId: "codexhost:official:sample-1" },
  });
  resolveSample({
    responseId: "response-1",
    sourceTurnId: "turn-1",
    text: '{"suggestion":"Late"}',
  });
  await new Promise((resolve) => setTimeout(resolve, 10));
  expect(published).toEqual([]);

  const afterRelease = calls.length;
  completeTurn(suggestions, "turn-2");
  await new Promise((resolve) => setTimeout(resolve, 10));
  expect(calls).toHaveLength(afterRelease);
  expect(published).toEqual([]);
});

it("treats duplicate subscriptions and repeated unsubscribes/releases idempotently", async () => {
  const { suggestions, calls, published } = setup({
    ...sourceHandlers(),
    "thread/prediction/request": () => ({}),
  });
  suggestions.subscribe("thread-1", "consumer-a");
  suggestions.subscribe("thread-1", "consumer-a");
  completeTurn(suggestions);
  await vi.waitFor(() =>
    expect(calls.filter((call) => call.method === "thread/prediction/request")).toHaveLength(1),
  );
  suggestions.observeMessage("thread/prediction/updated", {
    threadId: "thread-1",
    sourceTurnId: "turn-1",
    result: { type: "completed", text: "Once" },
  });
  expect(published).toHaveLength(1);

  suggestions.unsubscribe("thread-1", "consumer-a");
  suggestions.unsubscribe("thread-1", "consumer-a");
  suggestions.unsubscribe("thread-1", "unknown");
  suggestions.releaseConsumer("unknown");
  completeTurn(suggestions, "turn-2");
  await new Promise((resolve) => setTimeout(resolve, 10));
  expect(calls.filter((call) => call.method === "thread/prediction/request")).toHaveLength(1);
});
