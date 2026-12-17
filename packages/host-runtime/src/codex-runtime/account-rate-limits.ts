import { parseHostUsage, type HostUsage } from "@codexhost/harness-adapter";
import {
  observeCodexRateLimitResetCredits,
  observeCodexRateLimitSnapshot,
  observeCodexRateLimits,
  type CodexRateLimitResetCredits,
  type CodexRateLimitSnapshot,
  type JsonObject,
} from "@codexhost/protocol-core";

interface AccountSnapshot {
  usage: HostUsage | null;
  snapshot: CodexRateLimitSnapshot | null;
  resetCredits: CodexRateLimitResetCredits | null;
  observedAt: string | null;
  freshUntil: number;
  refreshSeq: number;
  refresh?: Promise<AccountRateLimitRefresh>;
}

export interface AccountRateLimitRefresh {
  status: "live" | "cached" | "failed";
  observedAt: string | null;
}

/** Quota and in-flight reads belong to one Account, never the Desktop default. */
export class AccountRateLimits {
  readonly #accounts = new Map<string, AccountSnapshot>();

  get(accountId: string): HostUsage | null {
    return this.#accounts.get(accountId)?.usage ?? null;
  }

  getSnapshot(accountId: string): CodexRateLimitSnapshot | null {
    return this.#accounts.get(accountId)?.snapshot ?? null;
  }

  getResetCredits(accountId: string): CodexRateLimitResetCredits | null {
    return this.#accounts.get(accountId)?.resetCredits ?? null;
  }

  getObservedAt(accountId: string): string | null {
    return this.#accounts.get(accountId)?.observedAt ?? null;
  }

  reset(accountId: string): void {
    this.#accounts.delete(accountId);
  }

  clear(): void {
    this.#accounts.clear();
  }

  #state(accountId: string): AccountSnapshot {
    let state = this.#accounts.get(accountId);
    if (!state) {
      state = {
        usage: null,
        snapshot: null,
        resetCredits: null,
        observedAt: null,
        freshUntil: 0,
        refreshSeq: 0,
      };
      this.#accounts.set(accountId, state);
    }
    return state;
  }

  observe(accountId: string, usage: Partial<HostUsage>): void {
    const state = this.#state(accountId);
    state.freshUntil = 0;
    if (state.usage) return;
    try {
      state.usage = parseHostUsage(usage);
      state.observedAt = new Date().toISOString();
    } catch {
      // Preserve the previous snapshot when the native update is malformed.
    }
  }

  observeSnapshot(accountId: string, snapshot: CodexRateLimitSnapshot): void {
    const state = this.#state(accountId);
    state.freshUntil = 0;
    if (state.snapshot) return;
    state.snapshot = snapshot;
    state.observedAt = new Date().toISOString();
  }

  refresh(
    accountId: string,
    request: () => Promise<JsonObject>,
    force = false,
  ): Promise<AccountRateLimitRefresh> {
    const state = this.#state(accountId);
    if (!force && (state.snapshot || state.usage) && Date.now() < state.freshUntil) {
      return Promise.resolve({ status: "cached", observedAt: state.observedAt });
    }
    if (!force && state.refresh) return state.refresh;
    const seq = ++state.refreshSeq;
    const nextRefresh = request()
      .then((response): AccountRateLimitRefresh => {
        if (this.#accounts.get(accountId) !== state || state.refreshSeq !== seq) {
          return { status: "failed", observedAt: state.observedAt };
        }
        const snapshot = observeCodexRateLimitSnapshot(response);
        const usage = observeCodexRateLimits(response);
        state.resetCredits = observeCodexRateLimitResetCredits(response);
        if (!snapshot && !usage) return { status: "failed", observedAt: state.observedAt };
        if (snapshot) {
          state.snapshot = snapshot;
        }
        if (usage) {
          state.usage = parseHostUsage({ ...(state.usage ?? {}), ...usage });
        } else {
          state.usage = null;
        }
        state.observedAt = new Date().toISOString();
        state.freshUntil = Date.now() + 15_000;
        return { status: "live", observedAt: state.observedAt };
      })
      .catch((): AccountRateLimitRefresh => ({ status: "failed", observedAt: state.observedAt }))
      .finally(() => {
        if (state.refreshSeq === seq) delete state.refresh;
      });
    state.refresh = nextRefresh;
    return nextRefresh;
  }
}
