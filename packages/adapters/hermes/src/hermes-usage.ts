import type { HostUsage } from "@codexhost/harness-adapter";
import { gatewayRecord } from "./gateway-transport.js";

function safeTokenCount(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

/** Only fields actually published by Hermes; account text and credits are not USD. */
export function projectGatewayUsage(value: unknown): HostUsage | null {
  const raw = gatewayRecord(value);
  const usage: HostUsage = {};
  const tokens = [
    [raw.input ?? raw.input_tokens ?? raw.prompt_tokens, "inputTokens"],
    [raw.output ?? raw.output_tokens ?? raw.completion_tokens, "outputTokens"],
    [raw.reasoning ?? raw.reasoning_tokens, "reasoningOutputTokens"],
    [raw.total ?? raw.total_tokens, "totalTokens"],
  ] as const;
  for (const [candidate, host] of tokens) {
    const count = safeTokenCount(candidate);
    if (count !== undefined) usage[host] = count;
  }
  const contextUsed = safeTokenCount(raw.context_used ?? raw.context_tokens);
  const contextWindow = safeTokenCount(raw.context_max ?? raw.context_length);
  if (contextUsed !== undefined && contextWindow !== undefined && contextWindow > 0) {
    usage.contextUsedTokens = contextUsed;
    usage.contextWindowTokens = contextWindow;
  }
  if (
    typeof raw.cache_hit_pct === "number" &&
    Number.isFinite(raw.cache_hit_pct) &&
    raw.cache_hit_pct >= 0 &&
    raw.cache_hit_pct <= 100
  ) {
    usage.cacheHitRatePercent = raw.cache_hit_pct;
  } else if (raw.cache_hit_pct == null) {
    const promptTokens = safeTokenCount(raw.prompt_tokens);
    const cacheReadTokens = safeTokenCount(raw.cache_read_tokens);
    if (
      promptTokens !== undefined &&
      promptTokens > 0 &&
      cacheReadTokens !== undefined &&
      cacheReadTokens > 0
    ) {
      usage.cacheHitRatePercent = Math.max(
        0,
        Math.min(100, Math.round((cacheReadTokens / promptTokens) * 100)),
      );
    }
  }
  if (
    typeof raw.context_percent === "number" &&
    Number.isFinite(raw.context_percent) &&
    raw.context_percent >= 0
  ) {
    usage.contextUsagePercent = raw.context_percent;
  } else if (
    raw.context_percent == null &&
    usage.contextUsedTokens !== undefined &&
    usage.contextWindowTokens !== undefined &&
    usage.contextWindowTokens > 0
  ) {
    usage.contextUsagePercent = Math.max(
      0,
      Math.min(100, Math.round((usage.contextUsedTokens / usage.contextWindowTokens) * 100)),
    );
  }
  return Object.keys(usage).length ? usage : null;
}

/** Latest native observations, with coalesced optional reads and stale-reply protection. */
export class HermesUsage {
  #latest: HostUsage | null = null;
  #revision = 0;
  #refresh: Promise<void> | null = null;
  constructor(
    readonly read: (() => Promise<HostUsage | null>) | undefined,
    readonly available: () => boolean,
    readonly publish: (usage: HostUsage) => void,
  ) {}
  merge(usage: HostUsage): HostUsage {
    this.#revision++;
    return (this.#latest = { ...this.#latest, ...usage });
  }
  observe(usage: HostUsage): void {
    if (this.available()) this.publish(this.merge(usage));
  }
  refresh(ensureFresh = false): Promise<void> {
    const read = this.read;
    if (!this.available() || !read) return Promise.resolve();
    if (ensureFresh) this.#revision++;
    if (this.#refresh) {
      // Model/Turn boundaries require a new read after an already-running poll.
      return ensureFresh ? this.#refresh.then(() => this.refresh()) : this.#refresh;
    }
    const revision = this.#revision;
    this.#refresh = (async () => {
      try {
        const usage = await read();
        if (usage && revision === this.#revision) this.observe(usage);
      } catch {
        // Optional metadata failures must not interrupt an otherwise healthy chat.
      }
    })().finally(() => {
      this.#refresh = null;
    });
    return this.#refresh;
  }
}
