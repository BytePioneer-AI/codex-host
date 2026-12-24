import type { JsonObject, JsonValue } from "@codexhost/protocol-core";
import { expect, it, vi } from "vitest";
import type { ComposerSuggestion } from "@codexhost/shared-contracts";

import {
  ComposerSuggestions,
  type ComposerSuggestionRequest,
} from "../src/codex-runtime/composer-suggestions.js";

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
    "thread/turns/list": () => ({
      data: [{ id: "turn-1", status: "completed" }],
      nextCursor: null,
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
    timeoutMs,
  });
  return { suggestions, request, calls, published };
}

it("projects a supported native prediction and reuses it for the same Turn", async () => {
  const { suggestions, request, calls, published } = setup({
    ...sourceHandlers(),
    "thread/prediction/request": () => ({}),
  });
  await suggestions.requestSuggestion("thread-1", request);
  expect(calls.map((call) => call.method)).toEqual([
    "thread/read",
    "thread/turns/list",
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
  await suggestions.requestSuggestion("thread-1", request);
  expect(calls.slice(before).map((call) => call.method)).toEqual([
    "thread/read",
    "thread/turns/list",
    "thread/queue/list",
  ]);
  expect(published).toHaveLength(2);
});

it("falls back to sampling when prediction is unsupported and decodes fenced JSON", async () => {
  const { suggestions, request, calls, published } = setup({
    ...sourceHandlers(),
    "thread/prediction/request": () => ({ error: { code: -32601, message: "Unknown method" } }),
    "thread/sample": () => ({
      responseId: "response-1",
      sourceTurnId: "turn-1",
      text: '```json\n{"suggestion":"Run the focused tests"}\n```',
    }),
  });
  await suggestions.requestSuggestion("thread-1", request);
  expect(calls.some((call) => call.method === "thread/sample")).toBe(true);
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
  await nullSuggestion.suggestions.requestSuggestion("thread-1", nullSuggestion.request);
  await new Promise((resolve) => setTimeout(resolve, 10));
  expect(nullSuggestion.published).toEqual([]);
  // The empty result is cached for this Turn, so a repeat never re-samples.
  await nullSuggestion.suggestions.requestSuggestion("thread-1", nullSuggestion.request);
  expect(nullSuggestion.calls.filter((call) => call.method === "thread/sample")).toHaveLength(1);

  const unsupported = setup({
    ...sourceHandlers(),
    "thread/prediction/request": () => ({ error: { code: -32601, message: "Unknown method" } }),
    "thread/sample": () => ({ error: { code: -32601, message: "Unknown method" } }),
  });
  await unsupported.suggestions.requestSuggestion("thread-1", unsupported.request);
  await new Promise((resolve) => setTimeout(resolve, 10));
  expect(unsupported.published).toEqual([]);
});

it("cancels an in-flight sample when a new Turn starts and drops its late result", async () => {
  let resolveSample!: (value: unknown) => void;
  const pending = new Promise<unknown>((resolve) => {
    resolveSample = resolve;
  });
  const { suggestions, request, calls, published } = setup({
    ...sourceHandlers(),
    "thread/prediction/request": () => ({ error: { code: -32601, message: "Unknown method" } }),
    "thread/sample": () => pending,
  });
  await suggestions.requestSuggestion("thread-1", request);
  expect(calls.some((call) => call.method === "thread/sample")).toBe(true);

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

it("cancels a timed-out sample", async () => {
  vi.useFakeTimers();
  try {
    const { suggestions, request, calls } = setup(
      {
        ...sourceHandlers(),
        "thread/prediction/request": () => ({ error: { code: -32601, message: "Unknown method" } }),
        "thread/sample": () => new Promise(() => undefined),
      },
      30,
    );
    await suggestions.requestSuggestion("thread-1", request);
    await vi.advanceTimersByTimeAsync(31);
    expect(calls).toContainEqual({
      method: "thread/sample/cancel",
      params: { requestId: "codexhost:official:sample-1" },
    });
  } finally {
    vi.useRealTimers();
  }
});

it("clears pending predictions and cached results on account changes and explicit cancel", async () => {
  const { suggestions, request, calls, published } = setup({
    ...sourceHandlers(),
    "thread/prediction/request": () => ({}),
  });
  await suggestions.requestSuggestion("thread-1", request);
  suggestions.observeMessage("account/updated", {});
  suggestions.observeMessage("thread/prediction/updated", {
    threadId: "thread-1",
    sourceTurnId: "turn-1",
    result: { type: "completed", text: "Late" },
  });
  expect(published).toEqual([]);

  const before = calls.length;
  await suggestions.requestSuggestion("thread-1", request);
  expect(calls.filter((call) => call.method === "thread/prediction/request").length).toBe(2);
  expect(calls.slice(before).map((call) => call.method)).toContain("thread/prediction/request");

  suggestions.observeMessage("thread/prediction/updated", {
    threadId: "thread-1",
    sourceTurnId: "turn-1",
    result: { type: "completed", text: "First" },
  });
  expect(published).toHaveLength(1);
  suggestions.cancel("thread-1");
  const afterCancel = calls.length;
  await suggestions.requestSuggestion("thread-1", request);
  expect(calls.slice(afterCancel).map((call) => call.method)).toContain(
    "thread/prediction/request",
  );
});

it("ignores prediction updates whose Turn does not match the pending request", async () => {
  const { suggestions, request, published } = setup({
    ...sourceHandlers(),
    "thread/prediction/request": () => ({}),
  });
  await suggestions.requestSuggestion("thread-1", request);
  suggestions.observeMessage("thread/prediction/updated", {
    threadId: "thread-1",
    sourceTurnId: "other-turn",
    result: { type: "completed", text: "Wrong turn" },
  });
  expect(published).toEqual([]);
});
