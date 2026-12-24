import { createReadStream } from "node:fs";
import { lstat, realpath } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import { createInterface } from "node:readline";
import { readStableFiles } from "@codexhost/harness-adapter/session-import";
import type { DesktopTurn, Receipt } from "./bridge.js";
import { dataRoot, transcriptPath } from "./paths.js";
import {
  clipped,
  extendsAnswer,
  finalPlanner,
  visibleStep,
  noTools,
  peerHeader,
  turnInput,
  requestMarkerId,
} from "./transcript-step.js";
import { continuationNotice, executorConfirms } from "./cancel.js";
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
  #original: Answer | undefined;

  constructor(
    private readonly receipt: Receipt,
    private readonly input: Step,
    private readonly events: TranscriptTurn,
    private readonly committed?: string,
  ) {
    this.#marker = "[codexhost:" + receipt.requestId + "]";
    this.#closed =
      !manual(input, receipt.requestId) &&
      turnInput(input, receipt.conversationId, this.#marker) !== "request";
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
      if (step.content === this.committed) this.#original = step;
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
    // A reused index has one current public reply even if the preceding
    // wake has a higher step number. Never concatenate its old revisions.
    const latest = this.events.head;
    if (publicAnswer(latest) && this.events.plannerTimes(Number(latest.step_index)))
      return [latest];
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

  // A receipt stays immutable. Only display a longer revision of the same
  // public answer when its original prefix and native executor both agree.
  async #extended(home: string, last: Answer) {
    const old = this.#original;
    if (!old || !extendsAnswer(old, last)) return false;
    const snapshot = await this.events.snapshot(home);
    return (
      snapshot.reply === last.content &&
      executorConfirms(
        home,
        { conversationId: this.receipt.conversationId, marker: this.#marker, afterStep: -1 },
        {
          ...snapshot,
          notices: this.events.notices,
          systemInput: this.input.type === "SYSTEM_MESSAGE",
        },
        "normal",
      )
    );
  }

  async collect(home: string, item: DesktopTurn): Promise<ReplyRestore | undefined> {
    if (this.#closed || item.status !== "succeeded" || this.events.conflicted) return;
    const parts = this.parts;
    const last = parts.at(-1);
    if (!last || last !== this.events.head) return;
    if (last.content !== item.reply) {
      if (!(await this.#extended(home, last))) return;
    } else if (parts.length === 1 && !clipped(last)) return;
    return { item, input: visibleStep(this.input), parts: parts.map(visibleStep) };
  }
}

export type ReplyRestore = { item: DesktopTurn; input: Step; parts: Answer[] };

export async function projectReplies(home: string, id: string, entries: ReplyRestore[]) {
  const wanted = new Set(
    entries.filter(({ parts }) => parts.some(clipped)).map(({ item }) => item.requestId),
  );
  const fullLog = wanted.size
    ? await answers(
        home,
        join(dirname(transcriptPath(home, id)), "transcript_full.jsonl"),
        id,
        wanted,
      ).catch(() => undefined)
    : undefined;
  for (const { item, input, parts } of entries) {
    const last = parts.at(-1)!;
    const full = fullLog?.get(item.requestId);
    const aligned =
      full &&
      full.parts.length === parts.length &&
      sameStep(last, full.final) &&
      (last.content === full.final.content ||
        expand(input, last, full.input, full.final) === full.final.content);
    const replies = parts.map(
      (step, i) =>
        (aligned ? expand(input, step, full.input, full.parts[i]!) : undefined) ?? step.content,
    );
    item.reply = replies.pop()!;
    if (replies.length) item.previousReplies = replies;
  }
}

function manual(input: Step, key: string) {
  return (
    key === "step-" + input.step_index &&
    input.type === "USER_INPUT" &&
    input.source === "USER_EXPLICIT" &&
    typeof input.content === "string" &&
    !!input.content.trim() &&
    !input.content.includes("[codexhost:")
  );
}

type PublicReplies = Map<string, { input: Step; final: Answer; parts: Answer[] }>;

// Index only public planner text, once per history read. A repeated input
// key in either transcript makes full-text matching ambiguous.
async function answers(home: string, path: string, id: string, wanted: ReadonlySet<string>) {
  if (relative(path, await realpath(path)) || !(await lstat(path)).isFile()) return;
  return readStableFiles([path], async () => {
    const stream = createReadStream(path, { encoding: "utf8" });
    const lines = createInterface({ input: stream, crlfDelay: Infinity });
    const seen = new Set<string>();
    const result: PublicReplies = new Map();
    let active: { key: string; input: Step; events: TranscriptTurn; tail: ReplyTail } | undefined;
    function finish() {
      if (!active) return;
      const { key, input, events, tail } = active;
      const final = events.head;
      if (publicAnswer(final))
        result.set(key, {
          input: visibleStep(input),
          final: visibleStep(final),
          parts: tail.parts.map(visibleStep),
        });
      active = undefined;
    }
    try {
      for await (const line of lines) {
        if (!line.trim()) continue;
        const step: Step = JSON.parse(line);
        const i = step.step_index;
        if (typeof i !== "number" || !Number.isSafeInteger(i) || i < 0) return;
        const key =
          (step.type === "USER_INPUT" || step.type === "SYSTEM_MESSAGE") &&
          typeof step.content === "string"
            ? requestMarkerId(step.content)
            : undefined;
        const message = turnInput(step, id, "[codexhost:" + key + "]");
        if (message === "request" || step.type === "USER_INPUT") {
          finish();
          const base = key ?? "step-" + i;
          if (!wanted.has(base)) continue;
          if (seen.has(base)) {
            result.delete(base);
            continue;
          }
          seen.add(base);
          if (!key && !manual(step, base)) continue;
          if (key && message !== "request") continue;
          const events = new TranscriptTurn(id, i);
          active = {
            key: base,
            input: step,
            events,
            tail: new ReplyTail({ conversationId: id, requestId: base }, step, events),
          };
          continue;
        }
        if (!active) continue;
        const { events, tail } = active;
        if (message === "reminder") {
          events.reminder(i);
          continue;
        }
        if (message === "boundary") {
          const header = peerHeader(step);
          const notice =
            header && (await continuationNotice(home, id, events.inputStep, i, header));
          if (!notice) finish();
          else events.wake(i, notice);
          continue;
        }
        if (message ? events.wake(i, message) : events.observe(step)) tail.push(step);
      }
      finish();
      return result;
    } finally {
      lines.close();
      stream.destroy();
    }
  });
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
  if (
    manual(input, "step-" + input.step_index) &&
    (input.status !== "DONE" ||
      input.error ||
      fullInput.error ||
      typeof input.created_at !== "string" ||
      !Number.isFinite(Date.parse(input.created_at)) ||
      input.content !== fullInput.content ||
      clipped(input) ||
      clipped(fullInput))
  )
    return;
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
  const lookup = async (file: string) =>
    (await answers(home, file, receipt.conversationId, new Set([receipt.requestId])))?.get(
      receipt.requestId,
    );
  const visible = await lookup(path);
  if (visible?.final.content !== reply || !clipped(visible.final)) return;
  const full = await lookup(join(dirname(path), "transcript_full.jsonl"));
  if (full) return expand(visible.input, visible.final, full.input, full.final);
}
