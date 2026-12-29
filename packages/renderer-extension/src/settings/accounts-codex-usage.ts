import type {
  CodexAccountSummary,
  CodexAccountUsageParams,
  CodexAccountUsageResult,
} from "@codexhost/shared-contracts";

import {
  ACCOUNTS_PROBE_CONCURRENCY,
  codexAccountProbeKey,
  runWithConcurrencyLimit,
} from "./accounts-cache.js";
import type { AccountUsageViewState } from "./accounts-usage.js";

type InspectUsage = (params: CodexAccountUsageParams) => Promise<CodexAccountUsageResult>;

/** Manual and background reads share a generation per account, never the list of targets. */
export function createCodexUsage(options: {
  signal: AbortSignal;
  getInspect: () => InspectUsage | undefined;
  paused: ReadonlySet<string>;
  render: () => void;
  persist: () => void;
  setSettledAt: (value: number | undefined) => void;
}) {
  const usage = new Map<string, AccountUsageViewState>();
  const stale = new Set<string>();
  // Token identity rejects stale replies, while manual reads survive probe toggles.
  const requests = new Map<string, { readonly manual: boolean }>();
  const settled = (list: readonly CodexAccountSummary[]) =>
    list.every(({ accountId }) => {
      if (options.paused.has(codexAccountProbeKey(accountId))) return true;
      if (requests.has(accountId) || stale.has(accountId)) return false;
      const entry = usage.get(accountId);
      return entry?.status === "ready" || entry?.status === "empty";
    });

  function cancel(id: string): void {
    requests.delete(id);
    stale.delete(id);
    if (usage.get(id)?.status === "loading") usage.delete(id);
  }

  async function load(
    list: readonly CodexAccountSummary[],
    input?: { force?: boolean; target?: string },
  ): Promise<boolean> {
    const inspect = options.getInspect();
    const saved = [...list];
    const keep = new Set(saved.map((account) => account.accountId));
    for (const id of usage.keys()) {
      if (!keep.has(id)) {
        cancel(id);
        usage.delete(id);
      }
    }
    const manual = input?.target !== undefined;
    const force = manual || input?.force === true;
    const pending = saved.filter(({ accountId }) =>
      manual
        ? accountId === input.target
        : !requests.get(accountId)?.manual &&
          !options.paused.has(codexAccountProbeKey(accountId)) &&
          (force || !usage.has(accountId) || stale.has(accountId)),
    );
    if (!inspect || pending.length === 0) {
      options.render();
      return false;
    }
    options.setSettledAt(undefined);
    const batch = pending.map(({ accountId }) => {
      stale.delete(accountId);
      const token = { manual };
      requests.set(accountId, token);
      const hadReady = usage.get(accountId)?.status === "ready";
      if (!hadReady) usage.set(accountId, { status: "loading" });
      return { accountId, token, hadReady };
    });
    options.render();
    let ok = true;
    await runWithConcurrencyLimit(
      batch,
      ACCOUNTS_PROBE_CONCURRENCY,
      async ({ accountId, token, hadReady }) => {
        const isCurrent = () => !options.signal.aborted && requests.get(accountId) === token;
        if (!isCurrent()) {
          ok = false;
          return;
        }
        try {
          const result = await inspect(force ? { accountId, refresh: true } : { accountId });
          if (!isCurrent()) {
            ok = false;
            return;
          }
          requests.delete(accountId);
          if (
            manual &&
            (result.accountId !== accountId ||
              !result.accountCredits ||
              result.freshness !== "live")
          ) {
            ok = false;
            if (!hadReady) usage.set(accountId, { status: "error" });
            return;
          }
          usage.set(
            accountId,
            result.accountCredits
              ? {
                  status: "ready",
                  credits: result.accountCredits,
                  freshness: result.freshness,
                  observedAt: result.observedAt,
                }
              : { status: "empty" },
          );
          if (settled(saved)) options.setSettledAt(Date.now());
          options.persist();
        } catch (error) {
          ok = false;
          if (!isCurrent()) return;
          requests.delete(accountId);
          options.setSettledAt(undefined);
          if (!hadReady) usage.set(accountId, { status: "error" });
          if (manual) throw error;
        } finally {
          if (!options.signal.aborted) options.render();
        }
      },
      () => options.signal.aborted,
    );
    return ok;
  }
  return { usage, stale, requests, settled, cancel, load };
}
