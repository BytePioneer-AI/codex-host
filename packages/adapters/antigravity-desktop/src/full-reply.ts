import { createReadStream } from "node:fs";
import { lstat, realpath } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import { createInterface } from "node:readline";
import type { Receipt } from "./bridge.js";
import { dataRoot, transcriptPath } from "./paths.js";
import { finalPlanner, noTools, peerHeader, turnInput } from "./transcript-step.js";
import { continuationNotice } from "./cancel.js";
import { TranscriptTurn } from "./transcript-turn.js";

type Step = Record<string, unknown>;
type Answer = Step & { content: string };

function publicAnswer(step?: Step): step is Answer {
  return (
    !!step &&
    finalPlanner(step) &&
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
  readonly #candidates = new Map<number, Answer | { task: number }>();
  #discardThrough = -1;
  readonly #marker: string;
  #closed: boolean;

  constructor(
    private readonly receipt: Receipt,
    private readonly input: Step,
    private readonly events: TranscriptTurn,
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
    const index = Number(step.step_index);
    if (index <= this.#discardThrough) return;
    if (message?.finished && index > message.task) {
      this.#candidates.set(index, { task: message.task });
      return;
    }
    if (publicAnswer(step)) {
      this.#candidates.set(index, step);
      return;
    }
    if (
      step.type === "PLANNER_RESPONSE" &&
      step.source === "MODEL" &&
      step.status === "RUNNING" &&
      !step.error &&
      noTools(step)
    ) {
      this.#candidates.delete(index);
      return;
    }
    // Discard drafts before a new tool call, progress update or error.
    this.#discardThrough = index;
    for (const n of this.#candidates.keys()) if (n <= index) this.#candidates.delete(n);
  }

  // Completion can arrive after its supplement. Only consecutive public
  // answers linked by a matching task finish belong to the same reply.
  get parts() {
    const parts: Answer[] = [];
    let finished = false;
    const included = new Set<number>();
    for (const [, entry] of [...this.#candidates].sort(([a], [b]) => a - b)) {
      if ("content" in entry) {
        if (!finished) parts.length = 0;
        parts.push(entry);
        finished = false;
      } else if (
        this.events.ownsCommand(entry.task) &&
        !included.has(entry.task) &&
        entry.task < Number(parts.at(-1)?.step_index)
      ) {
        included.add(entry.task);
        finished = true;
      } else {
        parts.length = 0;
        finished = false;
      }
    }
    return finished ? [] : parts;
  }

  async previous(home: string, reply: string) {
    const parts = this.parts;
    if (parts.length < 2) return;
    const path = transcriptPath(home, this.receipt.conversationId);
    const full = parts.some(clipped)
      ? await answer(home, join(dirname(path), "transcript_full.jsonl"), this.receipt).catch(
          () => undefined,
        )
      : undefined;
    const last = parts.at(-1)!;
    const aligned =
      full &&
      full.parts.length === parts.length &&
      sameStep(last, full.final) &&
      (last.content === full.final.content ||
        expand(this.input, last, full.input, full.final) === full.final.content);
    if (last.content !== reply && (!aligned || full.final.content !== reply)) return;
    return parts.slice(0, -1).map((step, i) => {
      const restored = aligned ? expand(this.input, step, full.input, full.parts[i]!) : undefined;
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
  let events: TranscriptTurn | undefined;
  try {
    for await (const line of lines) {
      if (!line.trim()) continue;
      const step: Step = JSON.parse(line);
      if (!Number.isSafeInteger(step.step_index)) return;
      const message = turnInput(step, conversationId, marker);
      if (message === "request") {
        if (input) return;
        input = step;
        events = new TranscriptTurn(conversationId, Number(step.step_index));
        tail = new ReplyTail({ conversationId, requestId }, step, events);
        continue;
      }
      if (!input || !events) continue;
      if (message === "reminder") {
        events.reminder(Number(step.step_index));
        continue;
      }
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
      if (message) {
        if (
          !events.wake(Number(step.step_index), typeof message === "object" ? message : undefined)
        )
          continue;
      } else if (!events.observe(step)) continue;
      tail?.push(step);
    }
  } finally {
    lines.close();
    stream.destroy();
  }
  const final = events?.head;
  if (input && tail && publicAnswer(final)) return { input, final, parts: tail.parts };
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
