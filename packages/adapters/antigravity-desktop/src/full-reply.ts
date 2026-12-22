import { createReadStream } from "node:fs";
import { lstat, realpath } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import { createInterface } from "node:readline";
import type { Receipt } from "./bridge.js";
import { dataRoot, transcriptPath } from "./paths.js";
import { peerHeader, turnInput } from "./transcript-step.js";
import { continuationNotice } from "./cancel.js";

type Step = Record<string, unknown>;

// A step number can be reused after a revert. Locate the marked request
// independently in each log and retain only its final public model answer.
async function answer(home: string, path: string, { conversationId, requestId }: Receipt) {
  if (relative(path, await realpath(path)) || !(await lstat(path)).isFile()) return;
  const stream = createReadStream(path, { encoding: "utf8" });
  const lines = createInterface({ input: stream, crlfDelay: Infinity });
  const marker = `[codexhost:${requestId}]`;
  let input: Step | undefined;
  let final: Step | undefined;
  try {
    for await (const line of lines) {
      if (!line.trim()) continue;
      const step: Step = JSON.parse(line);
      if (!Number.isSafeInteger(step.step_index)) return;
      const message = turnInput(step, conversationId, marker);
      if (message === "request") {
        if (input) return;
        input = step;
        continue;
      }
      if (!input || message === "reminder") continue;
      if (message === "boundary") {
        const peer = peerHeader(step);
        const notice =
          peer &&
          (await continuationNotice(
            home,
            conversationId,
            Number(input.step_index),
            Number(step.step_index),
            peer,
          ));
        if (!notice) break;
        if (notice === "system") continue;
      }
      final = step;
    }
  } finally {
    lines.close();
    stream.destroy();
  }
  if (
    !input ||
    final?.type !== "PLANNER_RESPONSE" ||
    final.source !== "MODEL" ||
    final.status !== "DONE" ||
    final.error ||
    (final.tool_calls !== undefined &&
      (!Array.isArray(final.tool_calls) || final.tool_calls.length)) ||
    typeof final.created_at !== "string" ||
    !Number.isFinite(Date.parse(final.created_at)) ||
    typeof final.content !== "string" ||
    !final.content.isWellFormed()
  )
    return;
  return { input, final, content: final.content };
}

export async function fullReply(root: string, receipt: Receipt, reply: string) {
  const gap = /\n<truncated ([1-9]\d*) bytes>\n/gu;
  const match = gap.exec(reply);
  if (!match || gap.test(reply) || !Number.isSafeInteger(Number(match[1]))) return;
  const prefix = reply.slice(0, match.index);
  const suffix = reply.slice(match.index + match[0].length);
  if (!prefix || !suffix) return;
  const home = join(root, "../../../../..");
  if (relative(root, dataRoot(home))) return;
  const path = transcriptPath(home, receipt.conversationId);
  const visible = await answer(home, path, receipt);
  if (
    visible?.content !== reply ||
    !Array.isArray(visible.final.truncated_fields) ||
    !visible.final.truncated_fields.includes("content")
  )
    return;

  const full = await answer(home, join(dirname(path), "transcript_full.jsonl"), receipt);
  if (!full || full.final.truncated_fields !== undefined) return;
  for (const key of ["step_index", "type", "source", "status", "created_at"]) {
    if (visible.input[key] !== full.input[key] || visible.final[key] !== full.final[key]) return;
  }
  for (const key of ["model", "input_tokens", "cache_read_tokens", "output_tokens"]) {
    if (visible.final[key] !== full.final[key]) return;
  }
  if (
    full.content.startsWith(prefix) &&
    full.content.endsWith(suffix) &&
    Buffer.byteLength(full.content) ===
      Buffer.byteLength(prefix) + Number(match[1]) + Buffer.byteLength(suffix)
  )
    return full.content;
}
