import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { dataRoot, transcriptPath } from "../src/paths.js";
import { result } from "../src/receipt.js";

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
