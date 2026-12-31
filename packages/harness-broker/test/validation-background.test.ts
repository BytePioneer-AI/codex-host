import { describe, expect, it } from "vitest";

import { harnessErrorSchema, harnessOutputSchema } from "../src/validation.js";

it("accepts native Session title and quota updates without accepting unknown fields", () => {
  const valid = (event: unknown) => harnessOutputSchema.safeParse({ kind: "event", event }).success;
  expect(valid({ type: "session.title.changed", title: "Native title" })).toBe(true);
  expect(valid({ type: "session.title.changed", title: 42 })).toBe(false);
  expect(valid({ type: "session.accountCredits.changed" })).toBe(true);
  expect(valid({ type: "session.accountCredits.changed", credits: {} })).toBe(false);
  expect(valid({ type: "turn.suggestion", turnId: "turn-1", text: "run the tests" })).toBe(true);
  expect(valid({ type: "turn.suggestion", turnId: "turn-1", text: null })).toBe(false);
});

it("accepts an optional boolean sharedCard on question interactions only", () => {
  const output = (fields: Record<string, unknown>) => ({
    kind: "interaction",
    interaction: {
      type: "question",
      interactionId: "ask-1",
      turnId: "turn-1",
      questions: [],
      ...fields,
    },
  });
  expect(harnessOutputSchema.safeParse(output({})).success).toBe(true);
  expect(harnessOutputSchema.safeParse(output({ sharedCard: true })).success).toBe(true);
  expect(harnessOutputSchema.safeParse(output({ sharedCard: false })).success).toBe(true);
  expect(harnessOutputSchema.safeParse(output({ sharedCard: "yes" })).success).toBe(false);
});

it("accepts only an explicit non-blocking opt-in on a detached command", () => {
  const event = { type: "item.detached", turnId: "turn-1", itemId: "item-1" };
  const accepts = (fields: object) =>
    harnessOutputSchema.safeParse({ kind: "event", event: { ...event, ...fields } }).success;
  expect(accepts({})).toBe(true);
  expect(accepts({ nonBlocking: true })).toBe(true);
  expect(accepts({ nonBlocking: "true" })).toBe(false);
});

it("validates explicit compaction receipts", () => {
  const valid = (compactionResult: string) =>
    harnessOutputSchema.safeParse({
      kind: "event",
      event: {
        type: "item.completed",
        turnId: "turn",
        snapshot: {
          item: { type: "contextCompaction", itemId: "item", compactionResult },
          outcome: { status: "succeeded" },
        },
      },
    }).success;
  expect(valid("committed")).toBe(true);
  expect(valid("invalid")).toBe(false);
});

describe("background output validation", () => {
  const item = { type: "agentMessage", itemId: "item-1", text: "hello" };
  const output = (turnId: unknown, value: unknown) => ({
    kind: "event",
    event: { type: "item.background.started", turnId, item: value },
  });

  it("accepts text Items and rejects malformed or extra fields", () => {
    expect(harnessOutputSchema.safeParse(output("turn-1", item)).success).toBe(true);
    expect(
      harnessOutputSchema.safeParse(output("turn-1", { ...item, type: "reasoning" })).success,
    ).toBe(true);
    for (const invalid of [
      output("", item),
      output("turn-1", { ...item, type: "commandExecution" }),
      output("turn-1", { ...item, itemId: "" }),
      output("turn-1", { ...item, text: 1 }),
      output("turn-1", { ...item, extra: true }),
    ]) {
      expect(harnessOutputSchema.safeParse(invalid).success).toBe(false);
    }
  });
});

describe("completed autonomous Turn validation", () => {
  const nativeTurnRef = {
    harnessId: "antigravity",
    nativeSessionId: "session-1",
    nativeTurnKey: "wake-2",
    formatVersion: 1,
  };
  const entry = {
    item: { type: "agentMessage", itemId: "wake-answer", text: "Timer expired" },
    outcome: { status: "succeeded" },
  };
  const snapshot = {
    nativeTurnRef,
    checkpoint: {
      harnessId: nativeTurnRef.harnessId,
      nativeSessionId: nativeTurnRef.nativeSessionId,
      checkpointId: "wake-2",
      formatVersion: 1,
    },
    input: [],
    items: [entry],
    outcome: { status: "unknown", reason: "No native stop reason" },
    startedAtMs: 10,
    completedAtMs: 20,
  };
  const accepts = (fields: Record<string, unknown>) =>
    harnessOutputSchema.safeParse({
      kind: "event",
      event: { type: "turn.autonomous.completed", ...fields },
    }).success;

  it("accepts a terminal snapshot without a Host Turn ID or user message", () => {
    expect(accepts({ snapshot })).toBe(true);
    expect(
      accepts({
        snapshot: {
          ...snapshot,
          input: [{ type: "text", text: "Native input" }],
          outcome: { status: "cancelled" },
          items: [
            {
              item: {
                type: "toolExecution",
                itemId: "tool-1",
                toolName: "timer",
                arguments: { seconds: 5 },
                output: { content: [{ type: "text", text: "OK" }] },
              },
              outcome: { status: "succeeded" },
            },
            {
              item: {
                type: "mcpToolCall",
                itemId: "mcp-1",
                server: "docs",
                tool: "search",
                arguments: { query: "broker" },
                output: { content: [{ type: "text", text: "matched" }] },
                durationMs: 12,
              },
              outcome: { status: "succeeded" },
            },
            {
              item: {
                type: "webSearch",
                itemId: "search-1",
                query: "codexhost",
                output: { content: [{ type: "text", text: "timed out" }] },
              },
              outcome: {
                status: "failed",
                error: { code: "unavailable", message: "timed out", retryable: true },
              },
            },
          ],
        },
      }),
    ).toBe(true);
  });

  it("accepts a persisted submission identity without relaxing snapshot shape", () => {
    expect(accepts({ snapshot: { ...snapshot, submissionId: "submit-1" } })).toBe(true);
    for (const submissionId of ["", null, 42])
      expect(accepts({ snapshot: { ...snapshot, submissionId } })).toBe(false);
  });

  it("rejects malformed identities, input, items, outcomes, timing and extra fields", () => {
    for (const fields of [
      {},
      { snapshot: null },
      { snapshot, turnId: "unexpected" },
      { snapshot: { ...snapshot, extra: true } },
      { snapshot: { ...snapshot, nativeTurnRef: { ...nativeTurnRef, nativeTurnKey: "" } } },
      {
        snapshot: { ...snapshot, checkpoint: { ...snapshot.checkpoint, nativeSessionId: "other" } },
      },
      { snapshot: { ...snapshot, input: [{ type: "text", text: 123 }] } },
      { snapshot: { ...snapshot, items: [entry, entry] } },
      { snapshot: { ...snapshot, items: [{ ...entry, item: { ...entry.item, extra: true } }] } },
      {
        snapshot: {
          ...snapshot,
          items: [
            {
              item: {
                type: "mcpToolCall",
                itemId: "mcp-bad",
                server: "docs",
                toolName: "search",
                arguments: {},
              },
              outcome: { status: "succeeded" },
            },
          ],
        },
      },
      { snapshot: { ...snapshot, items: [{ ...entry, outcome: { status: "unknown" } }] } },
      { snapshot: { ...snapshot, outcome: { status: "failed" } } },
      { snapshot: { ...snapshot, completedAtMs: 0 } },
    ]) {
      expect(accepts(fields), JSON.stringify(fields)).toBe(false);
    }
  });
});

it("accepts legacy and exact deferred identity markers with strict fields", () => {
  const accepts = (identityPending: unknown) =>
    harnessOutputSchema.safeParse({
      kind: "event",
      event: {
        type: "turn.completed",
        turnId: "turn-1",
        outcome: { status: "succeeded" },
        identityPending,
      },
    }).success;
  for (const identity of [undefined, true, { submissionId: "submit-1" }])
    expect(accepts(identity)).toBe(true);
  for (const identity of [
    false,
    {},
    null,
    { submissionId: "" },
    { submissionId: 42 },
    { submissionId: "submit-1", extra: true },
  ])
    expect(accepts(identity)).toBe(false);
});

it("validates request timing independently of billable usage", () => {
  const event = { type: "usage.request.timing", turnId: "turn-1" };
  const requestId = "step:1";
  const latency = { requestStartedAtMs: 100, timeToFirstOutputMs: 0 };
  const output = { startedAtMs: 100, completedAtMs: 110, outputTokens: 5 };
  const accepts = (fields: Record<string, unknown>) =>
    harnessOutputSchema.safeParse({ kind: "event", event: { ...event, ...fields } }).success;

  for (const timing of [
    { requestId, ...latency },
    { requestId, output },
    { requestId, ...latency, output },
  ]) {
    expect(accepts({ timing })).toBe(true);
  }
  for (const fields of [
    {},
    { timing: null },
    { turnId: "", timing: { requestId, ...latency } },
    { timing: { requestId: "", ...latency } },
    { timing: { requestId } },
    { timing: { requestId, requestStartedAtMs: 100, output } },
    { timing: { requestId, timeToFirstOutputMs: 0, output } },
    { timing: { requestId, ...latency, timeToFirstOutputMs: -1 } },
    { timing: { requestId, ...latency, timeToFirstOutputMs: Number.MAX_SAFE_INTEGER + 1 } },
    { timing: { requestId, ...latency, extra: true } },
    { timing: { requestId, output: { ...output, completedAtMs: 100 } } },
    { timing: { requestId, output: { ...output, outputTokens: 1.5 } } },
    { timing: { requestId, output: { ...output, extra: true } } },
  ]) {
    expect(accepts(fields), JSON.stringify(fields)).toBe(false);
  }
});

it("validates rate-limit and quota-exhausted HarnessError payloads", () => {
  expect(
    harnessErrorSchema.safeParse({
      code: "rateLimited",
      message: "Claude Code rate limit reached",
      retryable: true,
    }).success,
  ).toBe(true);
  expect(
    harnessErrorSchema.safeParse({
      code: "quotaExhausted",
      message: "Claude Code usage limit reached",
      retryable: true,
      resetsAt: "2026-08-26T16:10:00.000Z",
    }).success,
  ).toBe(true);
  expect(
    harnessErrorSchema.safeParse({
      code: "quotaExhausted",
      message: "bad timestamp",
      retryable: true,
      resetsAt: "not-a-timestamp",
    }).success,
  ).toBe(false);
});
