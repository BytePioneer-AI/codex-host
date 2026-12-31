import type { AntigravityAcpEvent } from "./acp-types.js";
import type { TranscriptSnapshot } from "./transcript-ledger.js";

interface SettlementOptions {
  sync: () => Promise<TranscriptSnapshot | null>;
  reconcile: (ids: readonly string[]) => void;
  canSettle: (transcriptConfirmed: boolean) => boolean;
  onSettled: () => void;
  settleMs?: number;
  fallbackMs?: number;
  retryDelaysMs?: readonly number[];
}

type Phase =
  | { kind: "idle" | "settled" }
  | { kind: "streaming"; output: "none" | "thought" | "text" }
  | { kind: "awaiting_verification"; signal: "quiet" | "usage"; generation: number };

type Verification = Extract<Phase, { kind: "awaiting_verification" }>;

function retryDelay(attempt: number): number | undefined {
  return attempt < 5 ? Math.min(250 * 2 ** attempt, 2400) : undefined;
}

/** ACP can report usage before the tool call for the very same step. Only text opens a
 * verification window; tools, interactions and new output invalidate outstanding checks. */
export class TurnSettlement {
  #phase: Phase = { kind: "idle" };
  #generation = 0;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #baseline: Promise<TranscriptSnapshot | null | undefined> = Promise.resolve(null);
  #interactions = 0;
  #requiresTranscript = false;
  readonly #finishedTools = new Set<string>();

  constructor(private readonly options: SettlementOptions) {}

  startTurn(baseline = this.options.sync().catch(() => undefined)): void {
    this.#invalidate();
    this.#baseline = baseline;
    this.#requiresTranscript = false;
    this.#interactions = 0;
    this.#finishedTools.clear();
    this.#phase = { kind: "streaming", output: "none" };
  }

  stop(): void {
    this.#invalidate();
    this.#phase = { kind: "idle" };
  }

  onInteractionStart(): void {
    this.#interactions++;
    this.#discardStep();
  }

  onInteractionEnd(): void {
    if (this.#interactions) this.#interactions--;
  }

  onEvent(event: AntigravityAcpEvent): void {
    const phase = this.#phase;
    if (phase.kind === "idle" || phase.kind === "settled") return;
    switch (event.type) {
      case "tool.call":
      case "tool.update": {
        if (event.type === "tool.update" && this.#finishedTools.has(event.toolCallId)) return;
        if (event.status === "completed" || event.status === "failed") {
          this.#finishedTools.add(event.toolCallId);
          if (event.type === "tool.update") return;
        } else {
          this.#finishedTools.delete(event.toolCallId);
        }
        this.#discardStep();
        return;
      }
      case "agent.thought":
      case "agent.text": {
        if (!event.text || this.#interactions) return;
        this.#invalidate();
        const hasText =
          event.type === "agent.text" || (phase.kind === "streaming" && phase.output === "text");
        this.#phase = { kind: "streaming", output: hasText ? "text" : "thought" };
        if (hasText) this.#schedule("quiet", this.options.fallbackMs ?? 1800);
        return;
      }
      case "usage.context":
        if (this.#interactions) return;
        if (phase.kind === "streaming" && phase.output !== "text") return;
        if (phase.kind === "awaiting_verification" && phase.signal === "usage") return;
        this.#invalidate();
        this.#schedule("usage", this.options.settleMs ?? 350);
    }
  }

  #discardStep(): void {
    if (this.#phase.kind === "idle" || this.#phase.kind === "settled") return;
    this.#invalidate();
    this.#phase = { kind: "streaming", output: "none" };
  }

  #invalidate(): void {
    this.#generation++;
    clearTimeout(this.#timer);
    this.#timer = undefined;
  }

  #stopVerification(check: Verification): void {
    if (
      check.generation === this.#generation &&
      this.#phase.kind === "awaiting_verification" &&
      this.#phase.generation === check.generation
    ) {
      this.#phase = { kind: "streaming", output: "text" };
    }
  }

  #schedule(
    signal: Verification["signal"],
    delay: number,
    attempt = 0,
    previous?: TranscriptSnapshot | null,
  ): void {
    const check: Verification = {
      kind: "awaiting_verification",
      signal,
      generation: this.#generation,
    };
    if (signal === "usage") this.#phase = check;
    this.#timer = setTimeout(() => {
      if (check.generation !== this.#generation) return;
      this.#timer = undefined;
      this.#phase = check;
      void this.#verify(check, attempt, previous);
    }, delay);
    this.#timer.unref?.();
  }

  async #verify(
    check: Verification,
    attempt: number,
    previous?: TranscriptSnapshot | null,
  ): Promise<void> {
    const baseline = await this.#baseline;
    if (check.generation !== this.#generation) return;
    const snapshot = await this.options.sync().catch(() => undefined);
    if (check.generation !== this.#generation) return;
    if (snapshot !== null) this.#requiresTranscript = true;
    if (snapshot) this.options.reconcile(snapshot.completedTaskIds);
    if (check.generation !== this.#generation) return;

    const delay = this.options.retryDelaysMs
      ? this.options.retryDelaysMs[attempt]
      : retryDelay(attempt);
    const retry = () => {
      if (delay !== undefined) {
        this.#schedule(check.signal, delay, attempt + 1, snapshot);
      } else {
        this.#stopVerification(check);
      }
    };
    if (baseline === undefined) {
      this.#requiresTranscript = true;
      if (snapshot) this.#baseline = Promise.resolve(snapshot);
      return retry();
    }
    if (!snapshot) {
      // ENOENT throughout the turn is distinct from an unreadable or disappearing file.
      if (delay !== undefined || this.#requiresTranscript || baseline || check.signal === "quiet") {
        return retry();
      }
    } else {
      const { planner, latest } = snapshot;
      if (!planner || planner.stepIndex <= (baseline?.latest?.stepIndex ?? -1)) return retry();
      if (planner.hasToolCalls || planner.status !== "DONE") {
        this.#stopVerification(check);
        return;
      }
      if (snapshot.pending || snapshot.incomplete) return retry();
      // Allow a trailing system notification time to produce another planner step.
      if (latest?.type === "SYSTEM_MESSAGE" && previous?.latest?.stepIndex !== latest.stepIndex) {
        return retry();
      }
    }
    const transcriptConfirmed = Boolean(snapshot);
    if (!this.options.canSettle(transcriptConfirmed) || check.generation !== this.#generation) {
      this.#stopVerification(check);
      return;
    }
    this.#invalidate();
    this.#phase = { kind: "settled" };
    this.options.onSettled();
  }
}
