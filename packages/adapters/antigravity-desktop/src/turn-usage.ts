import type { HostUsageRequest } from "@codexhost/harness-adapter";
import type { TranscriptTurn } from "./transcript-turn.js";
import type { DesktopTurn } from "./bridge.js";

type Usage = Omit<HostUsageRequest, "requestId">;
type Planner = {
  step_index: number;
  created_at?: unknown;
  status?: unknown;
  input_tokens?: unknown;
  output_tokens?: unknown;
  cache_read_tokens?: unknown;
  model?: unknown;
};

function count(n: unknown): n is number {
  return typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
}

function tokens(step: Planner): Usage | undefined {
  const cached = step.cache_read_tokens ?? 0;
  const { input_tokens: input, output_tokens: output } = step;
  if (
    (step.status === "DONE" || step.status === "CANCELED" || step.status === "ERROR") &&
    count(input) &&
    count(output) &&
    count(cached) &&
    count(input + cached)
  )
    return {
      inputTokens: input + cached,
      outputTokens: output,
      ...(step.cache_read_tokens != null ? { cachedInputTokens: cached } : {}),
      ...(typeof step.model === "string" && step.model.trim() ? { model: step.model } : {}),
    };
}

// A native step may have multiple streaming revisions. If a notification
// wakes the planner, it may also reuse a number for a distinct request.
export class TurnUsage {
  readonly #calls = new Map<number, Map<number, { usage: Usage | undefined; model: unknown }>>();
  #ambiguous = false;
  #hasCounts = false;
  planner(step: Planner) {
    const index = step.step_index;
    const time = typeof step.created_at === "string" ? Date.parse(step.created_at) : NaN;
    let calls = this.#calls.get(index);
    if (!calls) {
      calls = new Map();
      this.#calls.set(index, calls);
    }
    this.#hasCounts ||= step.input_tokens !== undefined || step.output_tokens !== undefined;
    const previous = calls.get(time);
    if (previous?.usage && step.status === "RUNNING") return;
    // A replay of a superseded planner cannot rewrite its original totals.
    if (
      previous &&
      ((previous.model !== undefined && previous.model !== step.model) ||
        (calls.size > 1 && [...calls.keys()].some((t) => t > time)))
    ) {
      this.#ambiguous = true;
      return;
    }
    const usage = tokens(step);
    if (
      previous?.usage &&
      usage &&
      Number.isFinite(time) &&
      previous.usage.inputTokens === usage.inputTokens &&
      previous.usage.cachedInputTokens === usage.cachedInputTokens &&
      previous.usage.outputTokens > usage.outputTokens
    )
      return;
    calls.set(time, { model: step.model, usage });
  }

  apply(turn: DesktopTurn, events: TranscriptTurn) {
    let ordinal = 0;
    for (const [index, calls] of [...this.#calls].sort(([a], [b]) => a - b)) {
      const times = events.plannerTimes(index);
      if (calls.size > 1 && !times) this.#ambiguous = true;
      for (const time of times ?? [calls.keys().next().value!]) {
        const usage = calls.get(time)?.usage;
        if (usage)
          (turn.requests ??= []).push({ requestId: turn.requestId + "/" + ordinal, ...usage });
        ordinal++;
      }
    }
    if (this.#ambiguous || (this.#hasCounts && turn.requests?.length !== ordinal))
      turn.incompleteUsage = true;
  }
}
