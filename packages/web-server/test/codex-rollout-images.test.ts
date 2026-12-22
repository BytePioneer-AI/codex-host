import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { readCodexRolloutImages } from "../src/codex-rollout-images.ts";
import { inspectImage } from "../src/web-images.ts";
import { PNG } from "./support/image.ts";

function makePngVariant(tag: number): Buffer {
  return Buffer.concat([Buffer.from(PNG, "base64"), Buffer.from([tag])]);
}

function writeRollout(path: string, threadId: string, lines: unknown[]): void {
  writeFileSync(
    path,
    [
      JSON.stringify({ type: "session_meta", payload: { id: threadId } }),
      ...lines.map((line) => JSON.stringify(line)),
    ].join("\n") + "\n",
  );
}

function toolImageLine(callId: string, images: readonly Buffer[]) {
  return {
    type: "response_item",
    payload: {
      type: "custom_tool_call_output",
      call_id: callId,
      output: images.map((bytes) => ({
        type: "input_image",
        image_url: `data:image/png;base64,${bytes.toString("base64")}`,
      })),
    },
  };
}

it("bounds retained rollout image buffers by entry count while keeping exact metadata", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "ch-rollout-entry-budget-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const sessionsDir = join(root, "sessions");
  mkdirSync(sessionsDir, { recursive: true });
  const rolloutPath = join(sessionsDir, "rollout-entry-budget.jsonl");

  const img1 = makePngVariant(1);
  const img2 = makePngVariant(2);
  const img3 = makePngVariant(3);
  writeRollout(rolloutPath, "thread-budget", [
    toolImageLine("call-1", [img1]),
    toolImageLine("call-2", [img2]),
    toolImageLine("call-3", [img3]),
  ]);

  const found = await readCodexRolloutImages({
    threadId: "thread-budget",
    rolloutPath,
    callIds: new Set(["call-1", "call-2", "call-3"]),
    maxRetainedEntries: 2,
  });

  assert.equal(found.size, 3);
  assert.equal(found.get("call-1")?.leaf, inspectImage(img1).leaf);
  assert.equal(found.get("call-1")?.bytes, undefined);
  assert.deepEqual(found.get("call-2")?.bytes, img2);
  assert.deepEqual(found.get("call-3")?.bytes, img3);
});

it("bounds retained rollout image buffers by total bytes and handles oversized items without evicting smaller ones", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "ch-rollout-byte-budget-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const sessionsDir = join(root, "sessions");
  mkdirSync(sessionsDir, { recursive: true });
  const rolloutPath = join(sessionsDir, "rollout-byte-budget.jsonl");

  const img1 = makePngVariant(11);
  const img2 = makePngVariant(12);
  const maxTotalBytes = img1.length + img2.length;
  const imgHuge = Buffer.concat([Buffer.from(PNG, "base64"), Buffer.alloc(maxTotalBytes, 0x13)]);
  const img3 = makePngVariant(14);
  writeRollout(rolloutPath, "thread-bytes", [
    toolImageLine("call-1", [img1]),
    toolImageLine("call-2", [img2]),
    toolImageLine("call-huge", [imgHuge]),
    toolImageLine("call-3", [img3]),
  ]);
  const found = await readCodexRolloutImages({
    threadId: "thread-bytes",
    rolloutPath,
    callIds: new Set(["call-1", "call-2", "call-huge", "call-3"]),
    maxTotalBytes,
  });

  assert.equal(found.size, 4);
  assert.equal(found.get("call-1")?.bytes, undefined);
  assert.equal(found.get("call-1")?.leaf, inspectImage(img1).leaf);
  assert.equal(found.get("call-huge")?.bytes, undefined);
  assert.equal(found.get("call-huge")?.leaf, inspectImage(imgHuge).leaf);
  assert.deepEqual(found.get("call-2")?.bytes, img2);
  assert.deepEqual(found.get("call-3")?.bytes, img3);
  const retainedBytes = [...found.values()].reduce(
    (sum, item) => sum + (item.bytes?.length ?? 0),
    0,
  );
  assert.ok(retainedBytes <= maxTotalBytes);
});

it("drops ambiguous call_id entries and releases their byte budget while deduplicating identical leaves", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "ch-rollout-ambiguous-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const sessionsDir = join(root, "sessions");
  mkdirSync(sessionsDir, { recursive: true });
  const rolloutPath = join(sessionsDir, "rollout-ambiguous.jsonl");

  const imgA1 = makePngVariant(21);
  const imgA2 = makePngVariant(22);
  const imgB = makePngVariant(23);
  const imgC = makePngVariant(24);
  writeRollout(rolloutPath, "thread-ambig", [
    toolImageLine("call-ambig", [imgA1, imgA2]),
    toolImageLine("call-dup", [imgB, imgB]),
    toolImageLine("call-after", [imgC]),
  ]);

  const found = await readCodexRolloutImages({
    threadId: "thread-ambig",
    rolloutPath,
    callIds: new Set(["call-ambig", "call-dup", "call-after"]),
    maxRetainedEntries: 2,
  });

  assert.equal(found.has("call-ambig"), false);
  assert.deepEqual(found.get("call-dup")?.bytes, imgB);
  assert.deepEqual(found.get("call-after")?.bytes, imgC);
});
