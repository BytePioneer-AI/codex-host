import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { dataRoot, transcriptPath } from "../src/paths.js";
import { result } from "../src/receipt.js";
import { snapshotHistory } from "../src/native-import.js";
import { harnessId, projectTurn } from "../src/session.js";

const receipt = { requestId: randomUUID(), conversationId: randomUUID() };
const input = {
  step_index: 10,
  type: "USER_INPUT",
  source: "USER_EXPLICIT",
  status: "DONE",
  content: `<USER_REQUEST>\nexample\n[codexhost:${receipt.requestId}]\n</USER_REQUEST>`,
};
const sender = receipt.conversationId + "/task-11";
const notice = {
  step_index: 12,
  type: "SYSTEM_MESSAGE",
  source: "SYSTEM",
  status: "DONE",
  content: `[Message] timestamp=2026-01-01T00:00:01Z sender=${sender} priority=MESSAGE_PRIORITY_HIGH content=Task id "${sender}" finished with result:\nOK`,
};
const start = "A".repeat(2048);
const end = "Z".repeat(2047);
const middle = "示例".repeat(256);
const clipped = start + "\n<truncated 1536 bytes>\n" + end;
const reply = {
  step_index: 13,
  type: "PLANNER_RESPONSE",
  source: "MODEL",
  status: "DONE",
  created_at: "2026-01-01T00:00:02Z",
  model: "demo",
  input_tokens: 123,
  cache_read_tokens: 12,
  output_tokens: 456,
};
const visible = { ...reply, content: clipped, truncated_fields: ["content"] };
const full = { ...reply, content: start + middle + end, thinking: "private" };
let home: string, root: string, saved: string, transcript: string, complete: string;

function log(path: string, ...steps: object[]) {
  return writeFile(path, steps.map((step) => JSON.stringify(step)).join("\n"));
}

beforeEach(async () => {
  home = await realpath(await mkdtemp(join(tmpdir(), "desktop-reply-")));
  root = dataRoot(home);
  transcript = transcriptPath(home, receipt.conversationId);
  complete = join(dirname(transcript), "transcript_full.jsonl");
  saved = join(root, "completed", receipt.requestId + ".json");
  await mkdir(dirname(saved), { recursive: true });
  await mkdir(dirname(transcript), { recursive: true });
  await writeFile(saved, JSON.stringify({ ...receipt, status: "succeeded", reply: clipped }));
  await log(transcript, input, notice, visible);
});

afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

const background = {
  step_index: 11,
  type: "GENERIC",
  source: "MODEL",
  status: "RUNNING",
  content: "Tool is running as a background task with task id: " + sender,
};
const finished = { ...notice, step_index: 14 };
const supplement = { ...reply, step_index: 15, content: "verified" };

async function displayed() {
  const [turn] = await snapshotHistory(home, receipt.conversationId);
  const ref = { harnessId, nativeSessionId: receipt.conversationId, formatVersion: 1 };
  return projectTurn(ref, turn!).items.map(({ item }) => item);
}

it("keeps the public report before a late task completion and its supplement in one answer", async () => {
  await writeFile(
    saved,
    JSON.stringify({ ...receipt, status: "succeeded", reply: supplement.content }),
  );
  const progress = { ...reply, step_index: 12, content: "draft", tool_calls: [{ name: "check" }] };
  await log(
    transcript,
    input,
    background,
    progress,
    visible,
    finished,
    { ...supplement, content: "checking", output_tokens: 1 },
    supplement,
  );
  await log(complete, input, background, progress, full, finished, supplement);
  expect(await displayed()).toMatchObject([
    { phase: "commentary" },
    { itemId: receipt.requestId, phase: "final_answer", text: full.content + "\n\nverified" },
  ]);
  expect(JSON.parse(await readFile(saved, "utf8")).reply).toBe("verified");
  await log(
    complete,
    input,
    background,
    progress,
    { ...full, model: "other" },
    finished,
    supplement,
  );
  expect((await displayed()).at(-1)).toMatchObject({ text: clipped + "\n\nverified" });
  await log(complete, input, background, progress, full, finished, {
    ...supplement,
    content: "other branch",
  });
  expect((await displayed()).at(-1)).toMatchObject({ text: clipped + "\n\nverified" });
});

it("excludes unfinished, unrelated or superseded answers even when a receipt exists", async () => {
  await writeFile(saved, JSON.stringify({ ...receipt, status: "succeeded", reply: "verified" }));
  const report = { ...reply, content: "draft" };
  for (const steps of [
    [{ ...background, content: "unrelated tool" }, report, finished],
    [report, finished, { ...supplement, step_index: 14 }],
    [
      report,
      { ...finished, content: finished.content.replace(receipt.conversationId, randomUUID()) },
    ],
    [
      report,
      {
        ...finished,
        content: finished.content.replace(
          /content=[\s\S]+/u,
          "content=Background command is still running after 10s",
        ),
      },
    ],
    [{ ...report, status: "RUNNING" }, finished],
    [{ ...report, error: "failed" }, finished],
    [{ ...report, tool_calls: [{ name: "check" }] }, finished],
    [report, finished, { type: "TOOL_RESULT", step_index: 15, content: "private" }],
    [report, finished, { ...input, step_index: 15, content: "new request" }],
    [report, finished, { ...supplement, content: "different answer" }],
  ]) {
    await log(transcript, input, background, ...steps, { ...supplement, step_index: 16 });
    expect((await displayed()).at(-1)).toMatchObject({ text: "verified" });
  }
  await log(transcript, input, background, report, finished, {
    ...supplement,
    content: "different",
  });
  expect((await displayed()).at(-1)).toMatchObject({ text: "verified" });
  for (const update of [
    { ...supplement, model: "other" },
    { ...supplement, created_at: "2026-01-01T00:00:03Z" },
    { ...supplement, status: "RUNNING" },
    { ...supplement, tool_calls: [{ name: "check" }] },
    { ...supplement, error: "failed" },
  ]) {
    await log(transcript, input, background, report, finished, supplement, update);
    expect((await displayed()).at(-1)).toMatchObject({ text: "verified" });
  }
});

it("retains multiple task follow-ups across streaming updates without duplicating text", async () => {
  await writeFile(saved, JSON.stringify({ ...receipt, status: "succeeded", reply: "verified" }));
  const second = {
    ...background,
    step_index: 12,
    content: background.content.replace("task-11", "task-12"),
  };
  await log(
    transcript,
    input,
    background,
    second,
    { ...reply, content: "superseded" },
    { ...reply, content: "report" },
    finished,
    { ...supplement, status: "RUNNING", content: "draft", tool_calls: [] },
    { ...supplement, content: "old result" },
    { ...supplement, status: "RUNNING", content: "updating" },
    { ...supplement, content: "first result" },
    { ...finished, step_index: 16, content: finished.content.replaceAll("task-11", "task-12") },
    { ...supplement, step_index: 17 },
    { ...supplement, step_index: 17, output_tokens: 80 },
  );
  expect(await displayed()).toMatchObject([{ text: "report\n\nfirst result\n\nverified" }]);
});

it("expands the clipped final reply after the same background command was canceled", async () => {
  const cancelled = {
    ...notice,
    content: notice.content
      .replace("MESSAGE_PRIORITY_HIGH", "MESSAGE_PRIORITY_LOW")
      .replace("finished with result:", "was canceled with result:"),
  };
  await log(transcript, input, background, cancelled, visible);
  await log(
    complete,
    input,
    background,
    { ...cancelled, content: cancelled.content.replace("task-11", "task-20") },
    full,
  );
  expect((await result(root, receipt, ""))?.reply).toBe(clipped);
  await log(complete, input, background, cancelled, full);
  expect((await result(root, receipt, ""))?.reply).toBe(full.content);
});

it("expands the same clipped answer across a late command revision in either log", async () => {
  const started = { ...background, created_at: "2026-01-01T00:00:01Z" };
  const done = { ...started, status: "DONE", content: "private" };
  await log(transcript, input, started, visible, done);
  await log(complete, input, started, done, full);
  expect.soft((await result(root, receipt, ""))?.reply).toBe(full.content);
  await log(transcript, input, started, done, visible);
  await log(complete, input, started, full, done);
  expect((await result(root, receipt, ""))?.reply).toBe(full.content);
});

it("restores only public content from the matching marked answer without rewriting the receipt", async () => {
  expect((await result(root, receipt, ""))?.reply).toBe(clipped);
  await log(complete, input, notice, full);
  expect(await result(root, receipt, "example")).toEqual({
    requestId: receipt.requestId,
    text: "example",
    status: "succeeded",
    reply: full.content,
  });
  expect(JSON.parse(await readFile(saved, "utf8")).reply).toBe(clipped);
  // A compact transcript may omit the newline after the final marker.
  const compact = {
    ...input,
    content: input.content.replace("\n</USER_REQUEST>", "</USER_REQUEST>"),
  };
  await log(transcript, compact, notice, visible);
  await log(complete, compact, notice, full);
  expect((await result(root, receipt, "example"))?.reply).toBe(full.content);
});

it.each([
  ["step", { step_index: 14 }],
  ["time", { created_at: "2026-01-01T00:00:03Z" }],
  ["model", { model: "other" }],
  ["usage", { output_tokens: 455 }],
  ["source", { source: "SYSTEM" }],
  ["type", { type: "TOOL_RESULT" }],
  ["status", { status: "RUNNING" }],
  ["tools", { tool_calls: [{ name: "tool" }] }],
  ["truncation", { truncated_fields: ["content"] }],
  ["prefix", { content: "B" + full.content.slice(1) }],
  ["suffix", { content: full.content.slice(0, -1) + "Y" }],
  ["byte length", { content: start + "c".repeat(middle.length) + end }],
] as const)("keeps the receipt if the full step has a different %s", async (_, change) => {
  await log(complete, input, notice, { ...full, ...change });
  expect((await result(root, receipt, ""))?.reply).toBe(clipped);
});

it("requires explicit truncation and request ownership in both logs, even with reused step numbers", async () => {
  const other = { ...input, content: "another request" };
  await log(complete, input, other, full);
  expect((await result(root, receipt, ""))?.reply).toBe(clipped);
  await log(complete, other, full);
  expect((await result(root, receipt, ""))?.reply).toBe(clipped);
  await log(complete, input, full);
  await log(transcript, other, visible);
  expect((await result(root, receipt, ""))?.reply).toBe(clipped);
  await log(transcript, input, { ...reply, content: clipped });
  expect((await result(root, receipt, ""))?.reply).toBe(clipped);
  await log(transcript, input, { ...visible, content: "x" + clipped });
  expect((await result(root, receipt, ""))?.reply).toBe(clipped);
});
