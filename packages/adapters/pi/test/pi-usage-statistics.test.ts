import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";

import { createPiUsageStatistics } from "../src/pi-usage-statistics.js";

let home: string;
const signal = new AbortController().signal;

beforeEach(async () => {
  home = await mkdtemp(path.join(os.tmpdir(), "pi-usage-"));
});
afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

function message(responseId: string | null, timestamp: number, output: number, id = "native-a") {
  return JSON.stringify({
    type: "message",
    id,
    timestamp: new Date(timestamp).toISOString(),
    message: {
      role: "assistant",
      model: "deepseek-flash",
      ...(responseId ? { responseId } : {}),
      timestamp,
      usage: { input: 10, output, cacheRead: 30, cacheWrite: 0 },
    },
  });
}

it("reads session and subagent files; a fork repeats its parent's request IDs", async () => {
  const project = path.join(home, "sessions", "--work--");
  await mkdir(path.join(project, "s1", "agent", "run-0"), { recursive: true });
  const parent = [
    JSON.stringify({ type: "session", version: 3, id: "s1", cwd: "/work" }),
    message("resp-1", 1_000, 5),
    message(null, 2_000, 6),
    JSON.stringify({ type: "message", message: { role: "user", content: "assistant" } }),
  ];
  await writeFile(path.join(project, "s1.jsonl"), parent.join("\n"));
  await writeFile(
    path.join(project, "s2.jsonl"),
    [
      JSON.stringify({ type: "session", version: 3, id: "s2", parentSession: "s1" }),
      ...parent.slice(1),
      message("resp-3", 3_000, 7),
    ].join("\n"),
  );
  await writeFile(
    path.join(project, "s1", "agent", "run-0", "session.jsonl"),
    [message("resp-4", 4_000, 8), message(null, 2_000, 9, "native-b")].join("\n"),
  );
  const capability = createPiUsageStatistics({ PI_CODING_AGENT_DIR: home });
  const sources = await capability.listSources(signal);
  expect(sources).toHaveLength(3);
  const ids = (await Promise.all(sources.map((source) => capability.readSource(source.id, signal))))
    .flat()
    .map((entry) => `${entry.id}@${entry.occurredAtMs}:${entry.inputTokens}/${entry.outputTokens}`);
  expect(ids.sort()).toEqual([
    "entry:native-a:t2000@2000:40/6",
    "entry:native-a:t2000@2000:40/6",
    "entry:native-b:t2000@2000:40/9",
    "resp-1@1000:40/5",
    "resp-1@1000:40/5",
    "resp-3@3000:40/7",
    "resp-4@4000:40/8",
  ]);
  // The header names each file's session; a header without cwd leaves it out.
  const [first] = await capability.readSource(path.join(project, "s1.jsonl"), signal);
  expect(first).toMatchObject({ sessionId: "s1", cwd: "/work" });
  const [copy] = await capability.readSource(path.join(project, "s2.jsonl"), signal);
  expect(copy).toMatchObject({ sessionId: "s2" });
  expect(copy).not.toHaveProperty("cwd");
});

it("pre-filters toolResult lines while preserving first user title, late session_info renames, and whitespace variants", async () => {
  const project = path.join(home, "sessions", "--work--");
  await mkdir(project, { recursive: true });
  const spacedAssistant = ` { "type" : "message" , "id" : "m-spaced" , "timestamp" : "2026-10-05T01:00:00.000Z" , "message" : { "role" : "assistant" , "model" : "deepseek-flash" , "responseId" : "resp-spaced" , "timestamp" : 5000 , "usage" : { "input" : 10 , "output" : 5 , "cacheRead" : 0 , "cacheWrite" : 0 } } } `;
  const escapedUsageAssistant =
    '{"type":"message","id":"m-escaped-usage","timestamp":"2026-10-05T01:01:00.000Z","message":{"role":"assistant","model":"deepseek-flash","responseId":"resp-escaped-usage","timestamp":6000,"\\u0075sage":{"input":3,"output":1,"cacheRead":0,"cacheWrite":0}}}';
  const escapedRename = '{"\\u0074ype":"session_info","name":"Final Renamed Session"}';
  await writeFile(
    path.join(project, "prefilter.jsonl"),
    [
      JSON.stringify({ type: "session", version: 3, id: "s-pre", cwd: "/work" }),
      // Huge toolResult containing literal "assistant" and "usage" must be skipped cleanly.
      JSON.stringify({
        type: "message",
        id: "tool-1",
        message: {
          role: "toolResult",
          content: `${"y".repeat(300_000)} "assistant" "usage"`,
        },
      }),
      // First user prompt sets fallback title before any session_info.
      ' { "type" : "message" , "message" : { "role" : "user" , "content" : "Initial prompt" } } ',
      // Later user message must not override it.
      JSON.stringify({ type: "message", message: { role: "user", content: "Later user prompt" } }),
      spacedAssistant,
      escapedUsageAssistant,
      // Blank session_info keeps existing name; later non-empty rename updates all entries.
      JSON.stringify({ type: "session_info", name: "   " }),
      escapedRename,
    ].join("\n"),
  );

  const capability = createPiUsageStatistics({ PI_CODING_AGENT_DIR: home });
  const entries = await capability.readSource(path.join(project, "prefilter.jsonl"), signal);
  expect(entries).toEqual([
    expect.objectContaining({
      id: "resp-spaced",
      occurredAtMs: 5000,
      sessionId: "s-pre",
      cwd: "/work",
      sessionTitle: "Final Renamed Session",
    }),
    expect.objectContaining({
      id: "resp-escaped-usage",
      occurredAtMs: 6000,
      inputTokens: 3,
      outputTokens: 1,
      sessionId: "s-pre",
      cwd: "/work",
      sessionTitle: "Final Renamed Session",
    }),
  ]);
});
