import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, beforeEach, expect, it } from "vitest";

import { dataRoot, transcriptPath } from "../src/paths.js";
import { handleStop } from "../src/stop.js";

const conversationId = randomUUID();
const requestId = randomUUID();
const marker = `[codexhost:${requestId}]`;
const input = {
  source: "USER_EXPLICIT",
  type: "USER_INPUT",
  content: `<USER_REQUEST>\nask\n${marker}\n</USER_REQUEST>`,
};
const model = { source: "MODEL", type: "PLANNER_RESPONSE", content: "answer" };
let home: string;
let pending: string;
let transcript: string;
let completed: string;

beforeEach(async () => {
  home = await realpath(await mkdtemp(join(tmpdir(), "codexhost-desktop-stop-")));
  pending = join(dataRoot(home), "pending", requestId + ".json");
  transcript = transcriptPath(home, conversationId);
  completed = join(dataRoot(home), "completed");
  for (const dir of [dirname(pending), dirname(transcript), completed]) {
    await mkdir(dir, { recursive: true });
  }
  await bind();
});

afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

function bind(overrides = {}) {
  return writeFile(
    pending,
    JSON.stringify({ requestId, conversationId, marker, afterStep: -1, ...overrides }),
  );
}

function steps(...entries: object[]) {
  return writeFile(
    transcript,
    entries
      .map((step, step_index) => JSON.stringify({ step_index, status: "DONE", ...step }))
      .join("\n"),
  );
}

function stop(overrides = {}) {
  return handleStop(home, {
    hookEventName: "Stop",
    conversationId,
    rootConversationId: conversationId,
    terminationReason: "NO_TOOL_CALL",
    transcriptPath: transcript,
    fullyIdle: true,
    ...overrides,
  });
}

async function result() {
  return JSON.parse(await readFile(join(completed, requestId + ".json"), "utf8"));
}

it("publishes only the final visible reply once, including simultaneous Stop calls", async () => {
  await steps(
    input,
    { ...model, content: "progress" },
    { type: "TOOL_RESULT", content: "internal" },
    { ...model, thinking: "private" },
  );
  await Promise.all(Array.from({ length: 8 }, () => stop()));
  expect(await readdir(dirname(pending))).toEqual([]);
  await stop({ terminationReason: "ERROR" });
  expect(await readdir(completed)).toEqual([requestId + ".json"]);
  expect(await result()).toEqual({
    requestId,
    conversationId,
    status: "succeeded",
    reply: "answer",
  });
});

it("matches a new trajectory even if its step numbers restart", async () => {
  await bind({ afterStep: 55, afterLines: 1 });
  await steps({ type: "CHECKPOINT" }, input, model);
  await stop();
  expect(await result()).toMatchObject({ status: "succeeded", reply: "answer" });
});

it("uses the visible transcript when App 2.41 reports the full log path", async () => {
  await steps(input, model);
  await stop({ transcriptPath: join(dirname(transcript), "transcript_full.jsonl") });
  expect(await result()).toMatchObject({ status: "succeeded", reply: "answer" });
});

it("requires a matching top-level App event and a fully idle answer", async () => {
  await steps(input, model);
  await stop({ rootConversationId: randomUUID() });
  await stop({ hookEventName: "PostInvocation" });
  await stop({ transcriptPath: transcript.replace("antigravity", "antigravity-cli") });
  await stop({ conversationId: "../invalid", rootConversationId: "../invalid" });
  await stop({ fullyIdle: false });
  await stop({ lastUserInput: `[codexhost:${randomUUID()}]` });
  expect(await readdir(completed)).toEqual([]);
});

it("excludes old steps, marker echoes, and unrelated later user messages", async () => {
  await bind({ afterStep: 1 });
  await steps(input, model, { ...model, content: marker }, model);
  await stop();
  await steps(input, model, input, model, { ...input, content: "different question" }, model);
  await stop();
  expect(await readdir(completed)).toEqual([]);
});

it("fails closed when a terminal Stop leaves only progress and tool output", async () => {
  await steps(input, model, { type: "TOOL_RESULT", content: "internal" });
  await stop();
  expect(await result()).toMatchObject({ status: "failed", reply: "" });
});

it.each([
  ["USER_CANCELED", "cancelled"],
  ["ERROR", "failed"],
  ["MAX_TOKEN_BUDGET_EXCEEDED", "failed"],
])(
  "maps %s without forwarding prior messages or native errors",
  async (terminationReason, status) => {
    await steps(input, model);
    await stop({ terminationReason, error: "sensitive detail" });
    const value = await result();
    expect(value).toMatchObject({ requestId, conversationId, reply: "", status });
    expect(JSON.stringify(value)).not.toContain("sensitive detail");
  },
);

it("waits for Sidecar binding on fast first responses and accepts the documented home shorthand", async () => {
  await bind({ conversationId: undefined });
  await steps(
    {
      source: "SYSTEM",
      type: "SYSTEM_MESSAGE",
      content: `<SYSTEM_MESSAGE>\n${marker}\n</SYSTEM_MESSAGE>`,
    },
    model,
  );
  const task = stop({
    transcriptPath: `~/.gemini/antigravity/brain/${conversationId}/.system_generated/logs/transcript.jsonl`,
  });
  await delay(25);
  expect(await readdir(completed)).toEqual([]);
  await bind();
  await task;
  expect(await result()).toMatchObject({ status: "succeeded", reply: "answer" });
});

it("skips a stale binding left behind after a successful publication", async () => {
  const stale = "00000000-0000-0000-0000-000000000000";
  const receipt = { requestId: stale, conversationId, status: "succeeded", reply: "prior" };
  await writeFile(join(completed, stale + ".json"), JSON.stringify(receipt));
  await writeFile(
    join(dirname(pending), stale + ".json"),
    JSON.stringify({
      requestId: stale,
      conversationId,
      marker: "[codexhost:" + stale + "]",
      afterStep: -1,
    }),
  );
  await steps(input, model);
  await stop();
  expect(await result()).toMatchObject({ status: "succeeded", reply: "answer" });
  expect(JSON.parse(await readFile(join(completed, stale + ".json"), "utf8"))).toEqual(receipt);
});

it("keeps the next turn active when a delayed, unmarked Stop sees only its input", async () => {
  await bind({ afterLines: 1 });
  await steps(model, input);
  await stop();
  expect(await readdir(completed)).toEqual([]);
  await stop({ lastUserInput: "truncated", terminationReason: "USER_CANCELED" });
  expect(await readdir(completed)).toEqual([]);
  await steps(model, input, model);
  await stop();
  expect(await result()).toMatchObject({ status: "succeeded", reply: "answer" });
});

it("does not attach an old callback to a newer submission even when its text has arrived", async () => {
  const received = Date.now();
  await bind({ submittedAt: received + 1, afterStep: 0 });
  await steps({ type: "CHECKPOINT" }, input, model);
  await handleStop(
    home,
    {
      hookEventName: "Stop",
      conversationId,
      rootConversationId: conversationId,
      terminationReason: "NO_TOOL_CALL",
      transcriptPath: transcript,
      fullyIdle: true,
    },
    received,
  );
  expect(await readdir(completed)).toEqual([]);
});

it("stores no notice for an unrelated Stop after a first submission has expired", async () => {
  await bind({ conversationId: undefined, submittedAt: Date.now() - 60_000 });
  await stop();
  expect(await readdir(dirname(pending))).toEqual([requestId + ".json"]);
});
