import type { HostUsageRequest } from "@codexhost/harness-adapter";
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
  readonly #requests: (Usage | undefined)[] = [];
  readonly #latest = new Map<
    number,
    { ordinal: number; wake: number; time: number; reused: boolean }
  >();
  #wake = 0;
  #ambiguous = false;
  #hasCounts = false;

  wake() {
    this.#wake++;
  }

  planner(step: Planner) {
    const previous = this.#latest.get(step.step_index);
    const time = typeof step.created_at === "string" ? Date.parse(step.created_at) : NaN;
    let ordinal = previous?.ordinal ?? this.#requests.length;
    if (previous && (previous.wake !== this.#wake || previous.reused) && time !== previous.time) {
      if (previous.wake === this.#wake || !(time > previous.time)) {
        // Preserve earlier observations on missing or out-of-order timestamps.
        this.#ambiguous = true;
        return;
      }
      ordinal = this.#requests.length;
    }
    // A late revision of the old step does not consume the wake. A newer
    // timestamp can still identify the first request following that notice.
    if (!previous || ordinal !== previous.ordinal)
      this.#latest.set(step.step_index, { ordinal, wake: this.#wake, time, reused: !!previous });
    this.#hasCounts ||= step.input_tokens !== undefined || step.output_tokens !== undefined;
    this.#requests[ordinal] = tokens(step);
  }

  apply(turn: DesktopTurn) {
    for (const [index, request] of this.#requests.entries()) {
      if (request)
        (turn.requests ??= []).push({ requestId: turn.requestId + "/" + index, ...request });
    }
    if (this.#ambiguous || (this.#hasCounts && turn.requests?.length !== this.#requests.length))
      turn.incompleteUsage = true;
  }
}
