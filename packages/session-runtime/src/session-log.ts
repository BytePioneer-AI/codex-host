/**
 * One Session's DSH-shaped event journal.
 *
 * The DSH Web client consumes an append-only, densely sequenced event log plus process-local
 * assistant presentation frames. This class owns that journal for one codexhost Session:
 * persistence (JSONL), live follower fan-out, the assistant-stream revision counter, and the
 * projection values the client reads from control, follow, and list rows.
 */

import { randomUUID } from "node:crypto";
import type { SessionDataStore } from "./contracts.js";
import type { SessionSink } from "./contracts.js";

export interface WireEvent {
  type: string;
  seq: number;
  time: number;
  data: unknown;
  surfaceOp?: unknown;
  sourceEventSeqs?: number[];
  ignorable?: true;
}

export interface SessionHeader {
  version: 4;
  id: string;
  createdAt: number;
  cwd?: string;
  isSeeded: false;
  agentPreset?: string;
}

export interface ActiveAttempt {
  attemptId: string;
  startedAfterSeq: number;
  turn: number;
  step: number;
  nextIndex: number;
  stream: Array<{ type: "chunk"; time: number; chunk: unknown }>;
}

/** Window sizing carried by follow and page requests. */
export interface PageWindow {
  maxMessages?: number;
  maxBytes?: number;
  turnWindow?: { minMessages: number; minTurns: number };
}

export const DEFAULT_SESSION_WINDOW_MAX_BYTES = 4 * 1024 * 1024;
/** Per-record JSON wrapper overhead for `{"type":"event","event":...},`. */
const EVENT_RECORD_OVERHEAD_BYTES = 26;
const wireEventByteLengths = new WeakMap<WireEvent, number>();

function eventRecordBytes(event: WireEvent): number {
  const cached = wireEventByteLengths.get(event);
  if (cached !== undefined) return cached;
  const bytes = Buffer.byteLength(JSON.stringify(event), "utf8") + EVENT_RECORD_OVERHEAD_BYTES;
  wireEventByteLengths.set(event, bytes);
  return bytes;
}

export type ProjectionListener = (
  sessionId: string,
  key: string,
  value: unknown,
  seq: number,
) => void;

export function defaultProjections(): Record<string, unknown> {
  return {
    title: null,
    goal: null,
    codexhostUsage: null,
    tokenUsage: {
      uncachedInputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    },
    contextPressure: {},
    agentPreset: "standard",
    subagentCatalog: [],
    subagentTiming: { settledMs: 0 },
    subagent: null,
    inbox: { "next-turn": [], "next-step": [] },
    queueState: { pausedReason: null },
    turnOutline: [],
    userQuestions: { active: [], settled: [] },
    permissions: { currentValue: "default" },
    sessionStats: {
      turns: 0,
      steps: 0,
      llmMs: 0,
      toolMs: 0,
      ttftMs: 0,
      ttftSteps: 0,
      decodeMs: 0,
      decodeTokens: 0,
    },
    todos: null,
    plan: { active: false, pending: false },
    modelSelection: { lastUsed: null, next: null },
    sessionListMetadata: { blank: true, lastPromptAt: null },
    // Disabled by default. A session source with an image store explicitly
    // publishes its supported intake; standalone still submits text only.
    attachmentInput: { enabled: false },
    imageLimits: {
      maxImageBytes: 50 * 1024 * 1024,
      maxImagesPerMessage: 20,
      maxMessageImageBytes: 50 * 1024 * 1024,
      maxImagePixels: 64000000,
      mediaTypes: ["image/png", "image/jpeg", "image/webp", "image/gif"],
    },
  };
}

function sameProjectionValue(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
      if (!sameProjectionValue(a[i], b[i])) return false;
    }
    return true;
  }
  const protoA = Object.getPrototypeOf(a);
  if (protoA !== Object.getPrototypeOf(b) || (protoA !== Object.prototype && protoA !== null)) {
    return false;
  }
  const aRecord = a as Record<string, unknown>;
  const bRecord = b as Record<string, unknown>;
  const aKeys = Object.keys(aRecord);
  const bKeys = Object.keys(bRecord);
  if (aKeys.length !== bKeys.length) return false;
  for (const key of aKeys) {
    if (!Object.hasOwn(bRecord, key)) return false;
    if (!sameProjectionValue(aRecord[key], bRecord[key])) return false;
  }
  return true;
}

export class SessionLog {
  readonly events: WireEvent[];
  readonly projections: Record<string, unknown>;
  private readonly followers = new Set<SessionSink>();
  private revision = 0;
  /** Identity of this append-only rendering generation; never persisted. */
  epoch: string = randomUUID();
  private attempt: ActiveAttempt | undefined;
  private attemptCounter = 0;
  /** Replay clock: while set, appended events take historical timestamps. */
  clock: (() => number) | undefined;

  constructor(
    readonly header: SessionHeader,
    private readonly data: Pick<
      SessionDataStore,
      "readLines" | "readJson" | "writeLines" | "writeJson" | "appendLine"
    >,
    private readonly onProjection: ProjectionListener,
    private sequenceStart = 0,
    private readonly hasEarlier: () => boolean = () => false,
  ) {
    this.events = data.readLines<WireEvent>(this.file);
    this.projections = {
      ...defaultProjections(),
      ...data.readJson<Record<string, unknown>>(this.projectionFile, {}),
    };
    // Web session sources report total context pressure, not its composition.
    // Discard the zero-filled placeholder persisted by older Web versions too.
    delete this.projections.contextBreakdown;
    this.attemptCounter = this.events.filter((event) => event.type === "assistant/message").length;
  }

  /** Drop every event (rebuild from a fresh native transcript); projections are kept. */
  reset(): void {
    this.epoch = randomUUID();
    this.events.length = 0;
    this.data.writeLines(this.file, []);
    this.attempt = undefined;
  }

  /**
   * Close a Turn the previous server process left open (crash or restart mid-turn), using DSH's
   * `interrupted` reason so the client stops showing it as running.
   * @returns whether anything was appended.
   */
  closeOrphanedTurn(): boolean {
    let openTurn: number | undefined;
    let openStep: { turn: number; step: number } | undefined;
    for (const event of this.events) {
      const data = event.data as { turn?: number; step?: number };
      if (event.type === "turn/start") openTurn = data.turn;
      else if (event.type === "turn/end") openTurn = undefined;
      else if (event.type === "step/start")
        openStep = { turn: data.turn ?? 0, step: data.step ?? 0 };
      else if (event.type === "step/end") openStep = undefined;
    }
    if (openTurn === undefined && openStep === undefined) return false;
    if (openStep !== undefined) this.append("step/end", openStep);
    if (openTurn !== undefined)
      this.append("turn/end", { turn: openTurn, reason: { kind: "interrupted" } });
    return true;
  }

  private get file(): string {
    return `sessions/${this.header.id}/events.jsonl`;
  }

  private get projectionFile(): string {
    return `sessions/${this.header.id}/projections.json`;
  }

  get lastSeq(): number {
    return this.sequenceStart + this.events.length - 1;
  }

  get firstSeq(): number {
    return this.sequenceStart;
  }

  /** Prepend an already projected, completed page in a disposable journal only.
   * Existing event/message identities and live cursors must never be renumbered.
   */
  prepend(events: readonly WireEvent[]): void {
    if (!events.length) return;
    const start = this.sequenceStart - events.length;
    if (start < 0) throw new Error("History rendering sequence range exhausted");
    const shift = start - (events[0]?.seq ?? 0);
    const mapped = events.map((event) => ({
      ...event,
      seq: event.seq + shift,
      ...(event.sourceEventSeqs
        ? { sourceEventSeqs: event.sourceEventSeqs.map((seq) => seq + shift) }
        : {}),
    }));
    this.events.unshift(...mapped);
    this.sequenceStart = start;
  }

  /** Append one durable event and deliver it to followers. */
  append(
    type: string,
    data: unknown,
    extra: Pick<WireEvent, "surfaceOp" | "sourceEventSeqs" | "ignorable"> = {},
    time?: number,
  ): WireEvent {
    const event: WireEvent = {
      type,
      seq: this.sequenceStart + this.events.length,
      time: time ?? this.clock?.() ?? Date.now(),
      data,
      ...extra,
    };
    this.events.push(event);
    this.data.appendLine(this.file, event);
    for (const sink of this.followers) sink.push({ type: "event", event });
    return event;
  }

  setProjection(key: string, value: unknown): void {
    if (Object.hasOwn(this.projections, key) && sameProjectionValue(this.projections[key], value)) {
      return;
    }
    this.projections[key] = value;
    this.data.writeJson(this.projectionFile, this.projections);
    this.onProjection(this.header.id, key, value, Math.max(this.lastSeq, 0));
  }

  /** Deliver a finished projection to this Session's followers at its existing journal watermark. */
  pushProjection(key: string, value: unknown, seq: number): void {
    for (const sink of this.followers)
      sink.push({ type: "projection", sessionId: this.header.id, key, value, seq });
  }

  projectionBaseline(): { asOfSeq: number; values: Record<string, unknown> } {
    return { asOfSeq: Math.max(this.lastSeq, 0), values: this.projections };
  }

  // ---- assistant presentation stream -------------------------------------------------------

  get activeAttempt(): ActiveAttempt | undefined {
    return this.attempt;
  }

  startAttempt(turn: number, step: number): ActiveAttempt {
    this.attemptCounter += 1;
    const attempt: ActiveAttempt = {
      attemptId: `${this.header.id}:${String(this.attemptCounter)}`,
      startedAfterSeq: this.lastSeq,
      turn,
      step,
      nextIndex: 0,
      stream: [],
    };
    this.attempt = attempt;
    this.revision += 1;
    this.pushStream({
      type: "start",
      attemptId: attempt.attemptId,
      revision: this.revision,
      startedAfterSeq: attempt.startedAfterSeq,
      turn,
      step,
    });
    return attempt;
  }

  chunk(chunk: unknown): void {
    const attempt = this.attempt;
    if (attempt === undefined) return;
    const time = Date.now();
    attempt.stream.push({ type: "chunk", time, chunk });
    this.revision += 1;
    this.pushStream({
      type: "chunk",
      attemptId: attempt.attemptId,
      revision: this.revision,
      index: attempt.nextIndex,
      time,
      chunk,
    });
    attempt.nextIndex += 1;
  }

  /** Close the active attempt, either committed as the given event or abandoned. */
  endAttempt(committed: WireEvent | undefined): void {
    const attempt = this.attempt;
    if (attempt === undefined) return;
    this.attempt = undefined;
    this.revision += 1;
    this.pushStream({
      type: "end",
      attemptId: attempt.attemptId,
      revision: this.revision,
      index: attempt.nextIndex,
      outcome:
        committed === undefined
          ? { kind: "abandoned" }
          : { kind: "committed", eventType: committed.type, seq: committed.seq },
    });
  }

  private pushStream(frame: unknown): void {
    for (const sink of this.followers) sink.push({ type: "assistant-stream", frame });
  }

  /** End the carrier so clients reopen a fresh generation, retaining visible content until then. */
  reconnectFollowers(): void {
    for (const sink of [...this.followers]) sink.end();
  }

  /** Retire a disposable history generation; existing clients must reopen it. */
  invalidate(code: string, message: string): void {
    for (const sink of [...this.followers]) sink.fail(code, message);
  }

  // ---- followers ---------------------------------------------------------------------------

  get hasFollowers(): boolean {
    return this.followers.size > 0;
  }

  follow(
    sink: SessionSink,
    request: PageWindow & { assistantStream?: boolean; resume?: { epoch: string; cursor: number } },
  ): void {
    this.followers.add(sink);
    sink.onClose(() => this.followers.delete(sink));
    const attempt = this.attempt;
    const resume = request.resume;
    const canResume =
      resume !== undefined &&
      resume.epoch === this.epoch &&
      Number.isSafeInteger(resume.cursor) &&
      resume.cursor >= this.firstSeq - 1 &&
      resume.cursor <= this.lastSeq;
    const window = canResume
      ? { start: resume.cursor + 1 - this.firstSeq }
      : this.window(this.events.length, request);
    sink.push({
      type: "snapshot",
      epoch: this.epoch,
      ...(canResume ? { resumedAfter: resume.cursor } : {}),
      header: this.header,
      // The wire's empty-journal cursor is -1 whatever this journal's rendering origin is;
      // the first entry then arrives as a gap that the client repairs with a page read.
      cursor: this.events.length === 0 ? -1 : this.lastSeq,
      records: this.events
        .slice(window.start, this.events.length)
        .map((event) => ({ type: "event", event })),
      hasMore: window.start > 0 || this.hasEarlier(),
      projections: this.projectionBaseline(),
      ...(request.assistantStream === true
        ? {
            assistantStream: {
              revision: this.revision,
              ...(attempt === undefined
                ? {}
                : {
                    activeAttempt: {
                      attemptId: attempt.attemptId,
                      startedAfterSeq: attempt.startedAfterSeq,
                      turn: attempt.turn,
                      step: attempt.step,
                      nextIndex: attempt.nextIndex,
                      stream: attempt.stream,
                    },
                  }),
            },
          }
        : {}),
    });
  }

  /**
   * Choose where a backwards window starts. Walks back from `end` counting append-origin
   * user/assistant messages, Turn starts, and serialized record bytes; stops at a Turn start once
   * both turn-window minima hold, as soon as `maxMessages` messages are included, or when
   * exceeding `maxBytes` (preserving at least the latest complete Turn).
   */
  private window(end: number, request: PageWindow): { start: number } {
    if (end <= 0) return { start: 0 };
    const maxMessages = request.maxMessages ?? 500;
    const maxBytes = request.maxBytes ?? DEFAULT_SESSION_WINDOW_MAX_BYTES;
    const minMessages = request.turnWindow?.minMessages ?? maxMessages;
    const minTurns = request.turnWindow?.minTurns ?? Number.POSITIVE_INFINITY;
    let messages = 0;
    let turns = 0;
    let bytes = 0;
    let lastTurnStart: number | undefined;
    let budgetFallbackStart: number | undefined;
    for (let index = end - 1; index >= 0; index -= 1) {
      const event = this.events[index] as WireEvent;
      bytes += eventRecordBytes(event);
      if (bytes > maxBytes) {
        if (lastTurnStart !== undefined) return { start: lastTurnStart };
        if (budgetFallbackStart === undefined) {
          budgetFallbackStart = Math.min(index + 1, end - 1);
        }
      }
      if (
        (event.type === "user/message" || event.type === "assistant/message") &&
        event.surfaceOp === "append"
      )
        messages += 1;
      if (event.type === "turn/start") {
        turns += 1;
        lastTurnStart = index;
        if (bytes > maxBytes) return { start: index };
        if (messages >= minMessages && turns >= minTurns) return { start: index };
      }
      if (messages >= maxMessages) {
        // Prefer the enclosing Turn start so a window never opens mid-Turn.
        for (let back = index; back >= 0; back -= 1) {
          if ((this.events[back] as WireEvent).type === "turn/start") return { start: back };
        }
        return { start: index };
      }
    }
    return {
      start:
        lastTurnStart === undefined && budgetFallbackStart !== undefined ? budgetFallbackStart : 0,
    };
  }

  /** Backwards page ending before `beforeSeq` (inclusive cut at `throughSeq`). */
  page(
    throughSeq: number,
    beforeSeq: number | undefined,
    request: PageWindow = {},
  ): { records: unknown[]; hasMore: boolean } {
    const end = Math.max(
      0,
      Math.min(
        (beforeSeq ?? throughSeq + 1) - this.sequenceStart,
        throughSeq + 1 - this.sequenceStart,
        this.events.length,
      ),
    );
    const { start } = this.window(end, request);
    return {
      records: this.events.slice(start, end).map((event) => ({ type: "event", event })),
      hasMore: start > 0 || this.hasEarlier(),
    };
  }
}
