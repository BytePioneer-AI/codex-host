import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";

import { createGrokUsageStatistics } from "../src/usage-statistics.js";
import { writeUnifiedGrokSession } from "./unified-storage-fixture.js";

let home: string;
const signal = new AbortController().signal;

beforeEach(async () => {
  home = await mkdtemp(path.join(os.tmpdir(), "grok-usage-"));
});
afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

function turn(prompt: string, atMs: number, usage: Record<string, unknown>) {
  return JSON.stringify({
    timestamp: Math.floor(atMs / 1000),
    method: "_x.ai/session/update",
    params: {
      update: {
        sessionUpdate: "turn_completed",
        prompt_id: prompt,
        usage: { modelUsage: { "grok-4.7": usage } },
      },
      _meta: { agentTimestampMs: atMs },
    },
  });
}

const usage = {
  inputTokens: 100,
  outputTokens: 20,
  totalTokens: 120,
  cachedReadTokens: 60,
  cacheCreationTokens: 0,
  reasoningTokens: 5,
};

async function session(id: string, lines: string[], summary: object = {}): Promise<void> {
  const directory = path.join(home, "sessions", "%2Fwork", id);
  await mkdir(directory, { recursive: true });
  await writeFile(path.join(directory, "updates.jsonl"), lines.join("\n"));
  await writeFile(path.join(directory, "summary.json"), JSON.stringify(summary));
}

it("reads turn usage by model and leaves out a fork's copies of its source's turns", async () => {
  await session("parent", [
    turn("p1", 1_000_000, usage),
    turn("p2", 2_000_000, { ...usage, cacheCreationTokens: 7 }),
  ]);
  await session("fork", [turn("p1", 2_500_000, usage), turn("p3", 4_000_000, usage)], {
    parent_session_id: "parent",
    created_at: new Date(3_000_000).toISOString(),
  });
  const capability = createGrokUsageStatistics({ GROK_HOME: home });
  const sources = await capability.listSources(signal);
  expect(sources.map((source) => path.basename(source.id))).toEqual([
    "updates.jsonl",
    "updates.jsonl",
  ]);
  const entries = (
    await Promise.all(sources.map((source) => capability.readSource(source.id, signal)))
  )
    .flat()
    .sort((a, b) => a.occurredAtMs - b.occurredAtMs);
  expect(entries).toEqual([
    {
      id: "p1:grok-4.7",
      occurredAtMs: 1_000_000,
      model: "grok-4.7",
      inputTokens: 100,
      cachedInputTokens: 60,
      cacheWriteInputTokens: 0,
      outputTokens: 20,
      reasoningOutputTokens: 5,
      // The session folder and its URL-encoded parent folder.
      sessionId: "parent",
      cwd: "/work",
    },
    // A nonzero cache write has unverified semantics: cache counts stay unknown.
    {
      id: "p2:grok-4.7",
      occurredAtMs: 2_000_000,
      model: "grok-4.7",
      inputTokens: 100,
      outputTokens: 20,
      reasoningOutputTokens: 5,
      sessionId: "parent",
      cwd: "/work",
    },
    expect.objectContaining({ id: "p3:grok-4.7", occurredAtMs: 4_000_000, sessionId: "fork" }),
  ]);
});

it("keeps the cost Grok recorded, from xAI's ticks of 1e-10 USD", async () => {
  await session("priced", [turn("p9", 1_000_000, { ...usage, costUsdTicks: 63_549_400 })]);
  const capability = createGrokUsageStatistics({ GROK_HOME: home });
  const [source] = await capability.listSources(signal);
  const [entry] = await capability.readSource(source?.id ?? "", signal);
  expect(entry?.costUsd).toBeCloseTo(0.00635494, 10);
});

it("counts a turn Grok marks incomplete, which has no cost of its own, as free", async () => {
  const incomplete = JSON.parse(turn("p10", 1_000_000, usage)) as {
    params: { update: { usage: Record<string, unknown> } };
  };
  incomplete.params.update.usage.usageIsIncomplete = true;
  await session("cut-short", [JSON.stringify(incomplete), turn("p11", 2_000_000, usage)]);
  const capability = createGrokUsageStatistics({ GROK_HOME: home });
  const [source] = await capability.listSources(signal);
  const entries = await capability.readSource(source?.id ?? "", signal);
  expect(entries.map((entry) => [entry.id, entry.costUsd])).toEqual([
    ["p10:grok-4.7", 0],
    // Without the mark and without a recorded cost, the price list decides.
    ["p11:grok-4.7", undefined],
  ]);
});

it("reads Grok 2.0.x unified usage.json alongside 1.0.x updates.jsonl and excludes fork copies", async () => {
  await session("legacy-1", [turn("p-legacy", 1_000_000, usage)], {
    generated_title: "Legacy Session",
  });
  await writeUnifiedGrokSession(home, {
    cwd: "/work/unified",
    sessionId: "unified-parent",
    title: "Unified Session",
    turns: [{ promptId: "p-u1", requestId: "req-u1", userText: "Hi", assistantText: "Hey" }],
    usage: {
      sessionId: "unified-parent",
      updatedAt: new Date(2_000_000).toISOString(),
      turns: [
        {
          turnNumber: 1,
          endedAt: new Date(2_000_000).toISOString(),
          turnId: "req-u1",
          modelUsage: {
            "grok-4.6": { ...usage, costUsdTicks: 25_000_000 },
          },
        },
      ],
    },
  });
  await writeUnifiedGrokSession(home, {
    cwd: "/work/unified",
    sessionId: "unified-fork",
    title: "Unified Fork",
    forkParentId: "unified-parent",
    forkCreatedAt: new Date(3_000_000).toISOString(),
    turns: [{ promptId: "p-u1", requestId: "req-u1", userText: "Hi", assistantText: "Hey" }],
    usage: {
      sessionId: "unified-fork",
      updatedAt: new Date(4_000_000).toISOString(),
      turns: [
        {
          turnNumber: 1,
          endedAt: new Date(2_000_000).toISOString(),
          turnId: "req-u1",
          modelUsage: { "grok-4.6": usage },
        },
        {
          turnNumber: 2,
          endedAt: new Date(4_000_000).toISOString(),
          turnId: "req-u2",
          modelUsage: { "grok-4.6": usage },
        },
      ],
    },
  });

  const capability = createGrokUsageStatistics({ GROK_HOME: home });
  const sources = await capability.listSources(signal);
  expect(sources.map((source) => path.basename(source.id)).sort()).toEqual([
    "updates.jsonl",
    "usage.json",
    "usage.json",
  ]);
  const entries = (
    await Promise.all(sources.map((source) => capability.readSource(source.id, signal)))
  )
    .flat()
    .sort((a, b) => a.occurredAtMs - b.occurredAtMs);
  expect(entries).toEqual([
    expect.objectContaining({
      id: "p-legacy:grok-4.7",
      sessionId: "legacy-1",
      cwd: "/work",
      sessionTitle: "Legacy Session",
    }),
    expect.objectContaining({
      id: "req-u1:grok-4.6",
      occurredAtMs: 2_000_000,
      model: "grok-4.6",
      inputTokens: 100,
      cachedInputTokens: 60,
      cacheWriteInputTokens: 0,
      outputTokens: 20,
      reasoningOutputTokens: 5,
      costUsd: 0.0025,
      sessionId: "unified-parent",
      cwd: path.resolve("/work/unified"),
      sessionTitle: "Unified Session",
    }),
    expect.objectContaining({
      id: "req-u2:grok-4.6",
      occurredAtMs: 4_000_000,
      sessionId: "unified-fork",
      cwd: path.resolve("/work/unified"),
      sessionTitle: "Unified Fork",
    }),
  ]);
});

it("deduplicates an upgraded session present in both legacy updates.jsonl and unified usage.json by sessionId", async () => {
  await session("upgraded-same-id", [turn("p-legacy-1", 1_000_000, usage)], {
    generated_title: "Legacy Title",
  });
  await writeUnifiedGrokSession(home, {
    cwd: "/work",
    sessionId: "upgraded-same-id",
    title: "Upgraded Title",
    turns: [
      { promptId: "p-legacy-1", requestId: "req-migrated-1", userText: "Hi", assistantText: "Hey" },
    ],
    usage: {
      sessionId: "upgraded-same-id",
      updatedAt: new Date(2_000_000).toISOString(),
      turns: [
        {
          turnNumber: 1,
          endedAt: new Date(1_000_000).toISOString(),
          turnId: "req-migrated-1",
          modelUsage: { "grok-4.7": usage },
        },
        {
          turnNumber: 2,
          endedAt: new Date(2_000_000).toISOString(),
          turnId: "req-new-2",
          modelUsage: { "grok-4.7": usage },
        },
      ],
    },
  });

  // When unified usage.json exists for the same sessionId but has no turns, keep legacy.
  await session("empty-unified-upgrade", [turn("p-only-legacy", 1_500_000, usage)]);
  await writeUnifiedGrokSession(home, {
    cwd: "/work",
    sessionId: "empty-unified-upgrade",
    turns: [],
    usage: {
      sessionId: "empty-unified-upgrade",
      updatedAt: new Date(1_500_000).toISOString(),
      turns: [],
    },
  });

  const capability = createGrokUsageStatistics({ GROK_HOME: home });
  const sources = await capability.listSources(signal);
  expect(
    sources
      .map((source) => `${path.basename(path.dirname(source.id))}/${path.basename(source.id)}`)
      .sort(),
  ).toEqual([
    "empty-unified-upgrade/updates.jsonl",
    "empty-unified-upgrade/usage.json",
    "upgraded-same-id/usage.json",
  ]);

  const entries = (
    await Promise.all(sources.map((source) => capability.readSource(source.id, signal)))
  )
    .flat()
    .sort((a, b) => a.occurredAtMs - b.occurredAtMs);
  expect(
    entries.map((entry) => ({
      id: entry.id,
      sessionId: entry.sessionId,
      title: entry.sessionTitle,
    })),
  ).toEqual([
    { id: "req-migrated-1:grok-4.7", sessionId: "upgraded-same-id", title: "Upgraded Title" },
    { id: "p-only-legacy:grok-4.7", sessionId: "empty-unified-upgrade", title: undefined },
    { id: "req-new-2:grok-4.7", sessionId: "upgraded-same-id", title: "Upgraded Title" },
  ]);
});

it("propagates unified usage.json read errors instead of returning empty entries", async () => {
  const dir = await writeUnifiedGrokSession(home, {
    cwd: "/work",
    sessionId: "unreadable-usage",
    turns: [{ promptId: "p-1", requestId: "req-1", userText: "Hi", assistantText: "Hey" }],
  });
  await mkdir(path.join(dir, "usage.json"), { recursive: true });

  const capability = createGrokUsageStatistics({ GROK_HOME: home });
  await expect(capability.readSource(path.join(dir, "usage.json"), signal)).rejects.toThrow();
});

it("pre-filters irrelevant updates while keeping first user prompt fallback, whitespace variants, and escaped keys", async () => {
  const spacedTurn = ` { "timestamp" : 1000 , "method" : "_x.ai/session/update" , "params" : { "_meta" : { "agentTimestampMs" : 1000000 } , "update" : { "sessionUpdate" : "turn_completed" , "prompt_id" : "p-spaced" , "usage" : { "modelUsage" : { "grok-4.7" : ${JSON.stringify(usage)} } } } } } `;
  const escapedTurn = JSON.stringify({
    timestamp: 2000,
    method: "_x.ai/session/update",
    params: {
      update: {
        sessionUpdate: "turn_completed",
        prompt_id: "p-escaped",
        usage: { modelUsage: { "grok-4.7": usage } },
      },
      _meta: { agentTimestampMs: 2_000_000 },
    },
  }).replace('"turn_completed"', '"\\u0074urn_completed"');

  await session("prefilter", [
    // Huge tool output mentioning turn_completed should be skipped cleanly without corrupting parsing.
    JSON.stringify({
      timestamp: 500,
      params: {
        update: {
          sessionUpdate: "tool_call_update",
          output: `${"x".repeat(300_000)} "turn_completed"`,
        },
      },
    }),
    // Blank first user chunk must not stop looking for the first non-empty user prompt.
    JSON.stringify({
      params: { update: { sessionUpdate: "user_message_chunk", content: { text: "   " } } },
    }),
    ' { "params" : { "update" : { "sessionUpdate" : "user_message_chunk" , "content" : { "text" : "First user prompt" } } } } ',
    // Later user_message_chunk must not overwrite the first prompt.
    JSON.stringify({
      params: {
        update: { sessionUpdate: "user_message_chunk", content: { text: "Second prompt" } },
      },
    }),
    spacedTurn,
    escapedTurn,
  ]);

  const capability = createGrokUsageStatistics({ GROK_HOME: home });
  const [source] = await capability.listSources(signal);
  const entries = await capability.readSource(source?.id ?? "", signal);
  expect(
    entries.map((entry) => ({ id: entry.id, title: entry.sessionTitle, at: entry.occurredAtMs })),
  ).toEqual([
    { id: "p-spaced:grok-4.7", title: "First user prompt", at: 1_000_000 },
    { id: "p-escaped:grok-4.7", title: "First user prompt", at: 2_000_000 },
  ]);
});
