import { createReadStream } from "node:fs";
import { lstat, realpath } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import { createInterface } from "node:readline";
import type { Receipt } from "./bridge.js";
import { dataRoot, transcriptPath } from "./paths.js";
import { backgroundTask, peerHeader, turnInput } from "./transcript-step.js";
import { continuationNotice } from "./cancel.js";

type Step = Record<string, unknown>;
type Answer = Step & { content: string };

function noTools(step: Step) {
  return (
    step.tool_calls === undefined || (Array.isArray(step.tool_calls) && !step.tool_calls.length)
  );
}

function publicAnswer(step?: Step): step is Answer {
  return (
    step?.type === "PLANNER_RESPONSE" &&
    step.source === "MODEL" &&
    step.status === "DONE" &&
    !step.error &&
    noTools(step) &&
    typeof step.created_at === "string" &&
    Number.isFinite(Date.parse(step.created_at)) &&
    typeof step.content === "string" &&
    !!step.content.trim() &&
    step.content.isWellFormed()
  );
}

// Stop owns settlement. During the existing history scan, keep only the
// trailing answers separated by completion of this request's background tasks.
export class ReplyTail {
  readonly #tasks = new Set<number>();
  readonly #parts: Answer[] = [];
  readonly #marker: string;
  #closed: boolean;
  #finishIndex = -1;
  #updating = false;

  constructor(
    private readonly receipt: Receipt,
    private readonly input: Step,
  ) {
    this.#marker = "[codexhost:" + receipt.requestId + "]";
    this.#closed = turnInput(input, receipt.conversationId, this.#marker) !== "request";
  }

  push(step: Step) {
    if (this.#closed) return;
    const message = turnInput(step, this.receipt.conversationId, this.#marker);
    if (message === "reminder") return;
    if (typeof message === "string") {
      this.#closed = true;
      return;
    }
    const last = this.#parts.at(-1);
    const index = Number(step.step_index);
    if (
      message?.finished &&
      this.#tasks.delete(message.task) &&
      last &&
      !this.#updating &&
      message.task < Number(last.step_index) &&
      index > Number(last.step_index) &&
      index > this.#finishIndex
    ) {
      this.#finishIndex = index;
      return;
    }
    if (step.type === "GENERIC" && step.source === "MODEL") {
      this.#tasks.delete(index);
      if (
        !step.error &&
        index > Number(this.input.step_index) &&
        backgroundTask(step, this.receipt.conversationId)
      )
        this.#tasks.add(index);
    }
    const follows = this.#finishIndex >= 0 && index > this.#finishIndex;
    // Desktop can revise a DONE step, including its text and usage. Retain
    // the earlier reports, but don't publish a revision still streaming.
    const updates =
      last !== undefined &&
      step.step_index === last.step_index &&
      step.created_at === last.created_at &&
      step.model === last.model;
    if (
      (follows || updates) &&
      step.type === "PLANNER_RESPONSE" &&
      step.source === "MODEL" &&
      step.status === "RUNNING" &&
      !step.error &&
      noTools(step)
    ) {
      this.#updating = updates;
      return;
    }
    this.#updating = false;
    const answer = publicAnswer(step);
    if (updates && answer) {
      this.#parts[this.#parts.length - 1] = step;
      return;
    }
    if (!follows || !answer) this.#parts.length = 0;
    this.#finishIndex = -1;
    if (answer) this.#parts.push(step);
  }

  async previous(home: string, reply: string) {
    if (this.#parts.length < 2 || this.#finishIndex >= 0 || this.#updating) return;
    const path = transcriptPath(home, this.receipt.conversationId);
    const full = this.#parts.some(clipped)
      ? await answer(home, join(dirname(path), "transcript_full.jsonl"), this.receipt).catch(
          () => undefined,
        )
      : undefined;
    const last = this.#parts.at(-1)!;
    const aligned =
      full &&
      full.tail.#parts.length === this.#parts.length &&
      sameStep(last, full.final) &&
      (last.content === full.final.content ||
        expand(this.input, last, full.input, full.final) === full.final.content);
    if (last.content !== reply && (!aligned || full.final.content !== reply)) return;
    return this.#parts.slice(0, -1).map((step, i) => {
      const restored = aligned
        ? expand(this.input, step, full.input, full.tail.#parts[i]!)
        : undefined;
      return restored ?? step.content;
    });
  }
}

// A step number can be reused after a revert. Locate the marked request
// independently in each log before expanding any public model text.
async function answer(home: string, path: string, { conversationId, requestId }: Receipt) {
  if (relative(path, await realpath(path)) || !(await lstat(path)).isFile()) return;
  const stream = createReadStream(path, { encoding: "utf8" });
  const lines = createInterface({ input: stream, crlfDelay: Infinity });
  const marker = `[codexhost:${requestId}]`;
  let input: Step | undefined;
  let tail: ReplyTail | undefined;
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
        tail = new ReplyTail({ conversationId, requestId }, step);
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
      tail?.push(step);
      final = step;
    }
  } finally {
    lines.close();
    stream.destroy();
  }
  if (input && tail && publicAnswer(final)) return { input, final, tail };
}

function clipped(step: Step) {
  return Array.isArray(step.truncated_fields) && step.truncated_fields.includes("content");
}

function sameStep(visible: Step, full: Step) {
  return ["step_index", "type", "source", "status", "created_at"].every(
    (key) => visible[key] === full[key],
  );
}

function expand(input: Step, visible: Answer, fullInput: Step, full: Answer) {
  if (!clipped(visible) || full.truncated_fields !== undefined) return;
  const reply = visible.content;
  const gap = /\n<truncated ([1-9]\d*) bytes>\n/gu;
  const match = gap.exec(reply);
  if (!match || gap.test(reply) || !Number.isSafeInteger(Number(match[1]))) return;
  const prefix = reply.slice(0, match.index);
  const suffix = reply.slice(match.index + match[0].length);
  if (!prefix || !suffix) return;
  if (!sameStep(input, fullInput) || !sameStep(visible, full)) return;
  for (const key of ["model", "input_tokens", "cache_read_tokens", "output_tokens"]) {
    if (visible[key] !== full[key]) return;
  }
  if (
    full.content.startsWith(prefix) &&
    full.content.endsWith(suffix) &&
    Buffer.byteLength(full.content) ===
      Buffer.byteLength(prefix) + Number(match[1]) + Buffer.byteLength(suffix)
  )
    return full.content;
}

export async function fullReply(root: string, receipt: Receipt, reply: string) {
  if (!/\n<truncated [1-9]\d* bytes>\n/u.test(reply)) return;
  const home = join(root, "../../../../..");
  if (relative(root, dataRoot(home))) return;
  const path = transcriptPath(home, receipt.conversationId);
  const visible = await answer(home, path, receipt);
  if (visible?.final.content !== reply || !clipped(visible.final)) return;
  const full = await answer(home, join(dirname(path), "transcript_full.jsonl"), receipt);
  if (full) return expand(visible.input, visible.final, full.input, full.final);
}
