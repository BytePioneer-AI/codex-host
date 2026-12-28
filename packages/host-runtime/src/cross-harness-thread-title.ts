import type { HarnessAdapter, HarnessSampleRequest } from "@codexhost/harness-adapter";
import type { ThreadTitleInput } from "@codexhost/shared-contracts";

import { decodeThreadTitleSample, TITLE_INSTRUCTIONS } from "./native-thread-title.js";

/** In-memory cooldown applied after a title provider fails, times out, or is unavailable. */
export const TITLE_PROVIDER_COOLDOWN_MS = 5 * 60_000;
const CODEX_PROVIDER_KEY = "codex";
/** Verified local fallback adapters guaranteed to clean up ephemeral samples without leaving history. */
export const DEFAULT_TITLE_FALLBACK_POOL: readonly string[] = ["antigravity", "claude-code"];

export interface ThreadTitleSampleTarget {
  readonly harnessId: string;
  readonly session?: {
    sample?(request: HarnessSampleRequest): Promise<string>;
  };
}

export interface ThreadTitleGeneratorOptions {
  readonly nativeGenerate?: ((input: ThreadTitleInput) => Promise<string | null>) | undefined;
  readonly loadedThread?: ((threadId: string) => ThreadTitleSampleTarget | undefined) | undefined;
  readonly adapters?: (() => ReadonlyMap<string, HarnessAdapter>) | undefined;
  readonly fallbackPool?: readonly string[] | undefined;
  readonly timeoutMs?: number | undefined;
  readonly cooldownMs?: number | undefined;
  readonly now?: (() => number) | undefined;
  readonly diagnose?:
    | ((event: { provider: string; stage: "cooldown" | "sample"; reason: string }) => void)
    | undefined;
}

/**
 * Orchestrates automatic Thread title generation across providers without leaking dirty history:
 * 1. Native Codex ephemeral lightweight model (when available and not cooling down)
 * 2. Current Thread's own ephemeral sampler (adapter `sample` preferred over session `sample`)
 * 3. Verified local clean fallback pool (`antigravity`, `claude-code`)
 * 4. `null` so the caller gracefully falls back to first-prompt truncation
 */
export class ThreadTitleGenerator {
  readonly #cooldownUntil = new Map<string, number>();
  readonly #timeoutMs: number;
  readonly #cooldownMs: number;
  readonly #now: () => number;
  readonly #fallbackPool: readonly string[];

  constructor(private readonly options: ThreadTitleGeneratorOptions) {
    this.#timeoutMs = options.timeoutMs ?? 30_000;
    this.#cooldownMs = options.cooldownMs ?? TITLE_PROVIDER_COOLDOWN_MS;
    this.#now = options.now ?? (() => Date.now());
    this.#fallbackPool = options.fallbackPool ?? DEFAULT_TITLE_FALLBACK_POOL;
  }

  async generate(input: ThreadTitleInput): Promise<string | null> {
    if (this.options.nativeGenerate && !this.#isCoolingDown(CODEX_PROVIDER_KEY)) {
      let generated: string | null = null;
      try {
        generated = await this.options.nativeGenerate(input);
      } catch {
        generated = null;
      }
      if (generated) {
        this.#cooldownUntil.delete(CODEX_PROVIDER_KEY);
        return generated;
      }
      this.#markCooldown(CODEX_PROVIDER_KEY, "failed");
    }

    const adapters = this.options.adapters?.();
    const thread = input.threadId ? this.options.loadedThread?.(input.threadId) : undefined;
    const tried = new Set<string>();

    if (thread) {
      const ownId = thread.harnessId;
      tried.add(ownId);
      if (!this.#isCoolingDown(ownId)) {
        const ownAdapter = adapters?.get(ownId);
        const sampler = ownAdapter?.sample
          ? (request: HarnessSampleRequest) => ownAdapter.sample!(request)
          : thread.session?.sample
            ? (request: HarnessSampleRequest) => thread.session!.sample!(request)
            : undefined;
        if (sampler) {
          const title = await this.#trySample(ownId, sampler, input.prompt);
          if (title) return title;
        }
      }
    }

    if (adapters) {
      for (const poolId of this.#fallbackPool) {
        if (tried.has(poolId) || this.#isCoolingDown(poolId)) continue;
        const adapter = adapters.get(poolId);
        if (!adapter?.sample) continue;
        tried.add(poolId);
        const title = await this.#trySample(
          poolId,
          (request) => adapter.sample!(request),
          input.prompt,
        );
        if (title) return title;
      }
    }

    return null;
  }

  /** Clears provider cooldown state (for example when the official Codex connection resets). */
  reset(provider?: string): void {
    if (provider !== undefined) this.#cooldownUntil.delete(provider);
    else this.#cooldownUntil.clear();
  }

  #isCoolingDown(provider: string): boolean {
    const until = this.#cooldownUntil.get(provider);
    if (until === undefined) return false;
    if (this.#now() >= until) {
      this.#cooldownUntil.delete(provider);
      return false;
    }
    return true;
  }

  #markCooldown(provider: string, reason: string): void {
    this.#cooldownUntil.set(provider, this.#now() + this.#cooldownMs);
    try {
      this.options.diagnose?.({ provider, stage: "cooldown", reason });
    } catch {
      // Diagnostics must not affect optional title generation.
    }
  }

  async #trySample(
    provider: string,
    sample: (request: HarnessSampleRequest) => Promise<string>,
    prompt: string,
  ): Promise<string | null> {
    const controller = new AbortController();
    const timer = setTimeout(
      () => controller.abort(new Error("Title sample timed out")),
      this.#timeoutMs,
    );
    timer.unref?.();
    let onAbort = (): void => undefined;
    try {
      const request: HarnessSampleRequest = {
        instructions: TITLE_INSTRUCTIONS,
        input: `First user message (data): ${JSON.stringify(prompt)}`,
        signal: controller.signal,
      };
      const timedOut = new Promise<null>((resolve) => {
        onAbort = () => resolve(null);
        controller.signal.addEventListener("abort", onAbort, { once: true });
      });
      const raw = await Promise.race([sample(request).catch(() => null), timedOut]);
      if (raw === null || controller.signal.aborted) {
        this.#markCooldown(provider, controller.signal.aborted ? "timed_out" : "sample_failed");
        return null;
      }
      const title = decodeThreadTitleSample(raw);
      if (title) {
        this.#cooldownUntil.delete(provider);
        return title;
      }
      this.#markCooldown(provider, "invalid_response");
      return null;
    } catch {
      this.#markCooldown(provider, "sample_failed");
      return null;
    } finally {
      clearTimeout(timer);
      controller.signal.removeEventListener("abort", onAbort);
    }
  }
}
