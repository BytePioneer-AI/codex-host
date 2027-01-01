import type {
  HarnessAccountInspectParams,
  HarnessAccountInspectResult,
  HarnessAccountListParams,
  HarnessAccountListResult,
  HarnessAccountSourceListResult,
  HarnessAccountsChanged,
  HarnessAuthParams,
  HarnessAuthStatus,
  HarnessId,
} from "@codexhost/shared-contracts";

import type { HarnessAccountRowData as HarnessAccount } from "./accounts-list.js";
import { ACCOUNTS_PROBE_CONCURRENCY, runWithConcurrencyLimit } from "./accounts-cache.js";

/** Returns true when an auth status update changes the active live identity for a Harness. */
export function hasHarnessActiveIdentityChanged(
  previous: HarnessAuthStatus | undefined,
  next: HarnessAuthStatus,
): boolean {
  if (next.error) return false;
  return (
    next.authenticated !== (previous?.authenticated ?? false) ||
    (next.activeAccountId ?? null) !== (previous?.activeAccountId ?? null)
  );
}

function isStandbySlot(status: HarnessAuthStatus | undefined, accountId: string): boolean {
  return (
    status?.mode === "single-slot" &&
    status.activeAccountId !== accountId &&
    status.accounts.some((account) => account.id === accountId && !account.active)
  );
}

/** A targeted standby quota snapshot is already in the auth reply; don't probe other accounts. */
export function shouldSyncExternalAuth(
  params: HarnessAuthParams,
  previous: HarnessAuthStatus | undefined,
  next: HarnessAuthStatus,
): boolean {
  if (params.harnessId === "codex") return false;
  return !(
    params.action === "status" &&
    params.refresh === true &&
    params.accountId &&
    isStandbySlot(previous, params.accountId) &&
    isStandbySlot(next, params.accountId) &&
    previous?.authenticated === next.authenticated &&
    previous?.activeAccountId === next.activeAccountId
  );
}

export interface RendererHarnessAccountClient {
  listHarnessAccountSources?(): Promise<HarnessAccountSourceListResult>;
  inspectHarnessAccount?(input: HarnessAccountInspectParams): Promise<HarnessAccountInspectResult>;
  /** Compatibility fallback for Hosts that predate progressive account inspection. */
  listHarnessAccounts?(input?: HarnessAccountListParams): Promise<HarnessAccountListResult>;
  subscribeHarnessAccounts?(listener: (event: HarnessAccountsChanged) => void): () => void;
}

function accountKey(account: HarnessAccount): string {
  if (account.billingSourceId) return JSON.stringify([account.harnessId, account.billingSourceId]);
  return [account.harnessId, account.email ?? "", account.label ?? "", account.plan ?? ""].join(
    "\0",
  );
}

function sortedAccounts(accounts: Iterable<HarnessAccount>): HarnessAccount[] {
  return [...accounts].sort((a, b) => {
    if (a.harnessId === "antigravity") return b.harnessId === "antigravity" ? 0 : 1;
    if (b.harnessId === "antigravity") return -1;
    return (
      a.harnessId.localeCompare(b.harnessId) ||
      (a.label ?? "").localeCompare(b.label ?? "") ||
      (a.email ?? "").localeCompare(b.email ?? "")
    );
  });
}

export interface HarnessAccountsInitialSnapshot {
  readonly accounts?: readonly HarnessAccount[];
  readonly sourceHarnessIds?: readonly HarnessId[];
  readonly settledAt?: number | undefined;
  readonly shouldSkipHarness?: (harnessId: HarnessId) => boolean;
}

/** Read-only telemetry, deliberately separate from Codex Account IDs and mutations. */
export function createHarnessAccounts(
  signal: AbortSignal,
  getClient: () => RendererHarnessAccountClient | null,
  onChange: () => void,
  initial?: HarnessAccountsInitialSnapshot,
) {
  let accounts: HarnessAccount[] = initial?.accounts ? sortedAccounts(initial.accounts) : [];
  let settledAt = initial?.settledAt;
  let identityRevision = 0;
  let sourceHarnessIds = new Set<HarnessId>(initial?.sourceHarnessIds ?? []);
  const sourceHarnessNames = new Map<HarnessId, string>();
  for (const row of accounts) {
    if (row.harnessName) sourceHarnessNames.set(row.harnessId, row.harnessName);
  }
  let refreshing = false;
  let silentRefreshing = false;
  /** The newest refresh owns the list; a superseded refresh discards its late results. */
  let currentRefresh = 0;
  let pendingSilentRefresh = false;
  const pendingAuthRefreshes = new Set<HarnessId>();
  /** Per-Harness generation so clearing stale telemetry rejects earlier in-flight probes. */
  const harnessGenerations = new Map<HarnessId, { manual: boolean }>();

  const bumpHarnessGeneration = (harnessId: HarnessId, manual = false) => {
    const next = { manual };
    harnessGenerations.set(harnessId, next);
    return next;
  };

  const replaceHarnessRows = (
    harnessId: HarnessId,
    result: HarnessAccountInspectResult,
    billingSourceId?: string,
  ): void => {
    // Overwrite a targeted entry in place so same-label plans keep their order.
    const retained = billingSourceId
      ? accounts
      : accounts.filter((row) => row.harnessId !== harnessId);
    const byAccount = new Map(retained.map((account) => [accountKey(account), account]));
    const reported = result.accounts ?? (result.account ? [result.account] : []);
    for (const account of reported) {
      const row = {
        ...account,
        harnessId: result.harnessId,
        harnessName: result.harnessName,
      };
      byAccount.set(accountKey(row), row);
    }
    accounts = sortedAccounts(byAccount.values());
  };

  const clearHarness = (harnessId: HarnessId): void => {
    // onChange can immediately persist the empty rows, before the replacement read finishes.
    settledAt = undefined;
    identityRevision += 1;
    bumpHarnessGeneration(harnessId);
    const next = accounts.filter((account) => account.harnessId !== harnessId);
    if (next.length === accounts.length) return;
    accounts = next;
    onChange();
  };

  const loadProgressively = async (
    client: Required<
      Pick<RendererHarnessAccountClient, "listHarnessAccountSources" | "inspectHarnessAccount">
    >,
    force: boolean,
    silent: boolean,
    isCurrent: () => boolean,
  ): Promise<"ok" | "failed" | "fallback"> => {
    let sources: HarnessAccountSourceListResult;
    try {
      sources = await client.listHarnessAccountSources();
    } catch {
      return "fallback";
    }
    if (!isCurrent()) return "ok";
    sourceHarnessIds = new Set(sources.sources.map((source) => source.harnessId));
    for (const source of sources.sources) {
      if (source.harnessName) sourceHarnessNames.set(source.harnessId, source.harnessName);
    }
    onChange();
    let hadFailure = false;
    await runWithConcurrencyLimit(
      sources.sources,
      ACCOUNTS_PROBE_CONCURRENCY,
      async (source) => {
        if (!isCurrent() || initial?.shouldSkipHarness?.(source.harnessId)) return;
        const generation = harnessGenerations.get(source.harnessId);
        const isFresh = (): boolean =>
          isCurrent() && harnessGenerations.get(source.harnessId) === generation;
        try {
          const result = await client.inspectHarnessAccount({
            harnessId: source.harnessId,
            ...(force ? { refresh: true } : {}),
            ...(silent ? { allowCredentialRefresh: false } : {}),
          });
          if (!isFresh() || result.harnessId !== source.harnessId) return;
          replaceHarnessRows(result.harnessId, result);
        } catch {
          if (!isFresh()) return;
          hadFailure = true;
          accounts = accounts.filter((account) => account.harnessId !== source.harnessId);
        }
        if (isFresh()) {
          onChange();
        }
      },
      () => !isCurrent(),
    );
    if (isCurrent()) {
      const pruned = accounts.filter((row) => sourceHarnessIds.has(row.harnessId));
      if (pruned.length !== accounts.length) {
        accounts = pruned;
        onChange();
      }
    }
    return hadFailure ? "failed" : "ok";
  };

  /**
   * `silent` re-reads what the Host already has without clearing the list or
   * blocking the manual action, for a Host notification that its cache changed.
   */
  const refresh = async (
    force = false,
    options?: { silent?: boolean },
  ): Promise<"ok" | "failed" | "skipped"> => {
    if (signal.aborted) return "skipped";
    const silent = options?.silent === true;
    if (refreshing || (silent && silentRefreshing)) {
      // A notification that lands mid-refresh is replayed once, after that refresh.
      if (silent) pendingSilentRefresh = true;
      return "skipped";
    }
    const client = getClient();
    if (!client) {
      settledAt = undefined;
      return "failed";
    }
    const revision = identityRevision;
    const refreshId = ++currentRefresh;
    const isCurrent = (): boolean => refreshId === currentRefresh && !signal.aborted;
    if (silent) silentRefreshing = true;
    else refreshing = true;
    if (!silent) {
      onChange();
    }
    let outcome: "ok" | "failed" | "skipped" = "ok";
    try {
      const progressive =
        client.listHarnessAccountSources && client.inspectHarnessAccount
          ? await loadProgressively(
              {
                listHarnessAccountSources: client.listHarnessAccountSources.bind(client),
                inspectHarnessAccount: client.inspectHarnessAccount.bind(client),
              },
              force,
              silent,
              isCurrent,
            )
          : "fallback";
      if (!isCurrent()) return "skipped";
      if (progressive !== "fallback") {
        outcome = progressive;
        return outcome;
      }
      sourceHarnessIds.clear();
      if (!client.listHarnessAccounts) {
        outcome = "failed";
        return outcome;
      }
      // Legacy Hosts return every Harness in one response. Clearing one identity
      // while that request is pending must discard only its old rows.
      const generations = new Map(harnessGenerations);
      const isFresh = (row: HarnessAccount): boolean =>
        harnessGenerations.get(row.harnessId) === generations.get(row.harnessId);
      const result = await client.listHarnessAccounts({
        ...(force ? { refresh: true } : {}),
        ...(silent ? { allowCredentialRefresh: false } : {}),
      });
      if (isCurrent()) {
        accounts = sortedAccounts([
          ...accounts.filter((row) => !isFresh(row)),
          ...result.accounts.filter(isFresh),
        ]);
      } else {
        outcome = "skipped";
      }
    } catch {
      // Do not keep stale identities after authentication changes or a failed query.
      // A silent re-read keeps the list that is already shown.
      if (isCurrent()) {
        outcome = "failed";
        if (!silent) accounts = [];
      } else {
        outcome = "skipped";
      }
    } finally {
      if (silent) silentRefreshing = false;
      else refreshing = false;
      if (isCurrent()) {
        // A read that started before an account switch cannot settle the new snapshot.
        settledAt = outcome === "ok" && revision === identityRevision ? Date.now() : undefined;
        onChange();
      }
      const replayAuthRefresh =
        !refreshing &&
        !signal.aborted &&
        [...pendingAuthRefreshes].some((harnessId) => !initial?.shouldSkipHarness?.(harnessId));
      if (!refreshing) pendingAuthRefreshes.clear();
      if (replayAuthRefresh) {
        void refresh(true);
      } else if (pendingSilentRefresh && !refreshing && !silentRefreshing && !signal.aborted) {
        pendingSilentRefresh = false;
        void refresh(false, { silent: true });
      }
    }
    return outcome;
  };

  const refreshHarness = async (
    harnessId: HarnessId,
    force = false,
    target?: { email: string | undefined; billingSourceId?: string | undefined },
  ): Promise<boolean> => {
    if (signal.aborted || (!force && initial?.shouldSkipHarness?.(harnessId))) return false;
    const client = getClient();
    if (!client?.inspectHarnessAccount) {
      if (target || !force) return false;
      return (await refresh(force, { silent: true })) === "ok";
    }
    // Resuming automatic probes has already saved the preference. Let the manual
    // read finish instead of superseding it with a second, unscoped inspection.
    if (force && !target && harnessGenerations.get(harnessId)?.manual) return false;
    const generation = bumpHarnessGeneration(harnessId, !!target);
    try {
      const result = await client.inspectHarnessAccount({
        harnessId,
        ...(target?.billingSourceId ? { billingSourceId: target.billingSourceId } : {}),
        ...(force ? { refresh: true } : { allowCredentialRefresh: false }),
      });
      if (
        signal.aborted ||
        harnessGenerations.get(harnessId) !== generation ||
        result.harnessId !== harnessId
      ) {
        return false;
      }
      // The forced read publishes even a null snapshot. A deferred notification must
      // preserve the previous reading unless the auth resync already cleared that identity.
      if (!force && !result.account) return false;
      // A failed inspection can return null or a cached fallback. Neither confirms a
      // manual refresh, and only a fresh reading for the same account may replace it.
      if (
        target &&
        (!result.account ||
          result.account.freshness === "cached" ||
          (target.billingSourceId && result.account.billingSourceId !== target.billingSourceId) ||
          (result.accounts?.length ?? 1) > 1 ||
          (target.email &&
            result.account.email &&
            target.email.toLowerCase() !== result.account.email.toLowerCase()))
      ) {
        return false;
      }
      sourceHarnessIds.add(harnessId);
      replaceHarnessRows(harnessId, result, target?.billingSourceId);
      if (!target) onChange();
      return true;
    } catch (error) {
      if (target) throw error;
      // Keep existing cached rows on single-harness resume failure.
      return false;
    } finally {
      generation.manual = false;
    }
  };

  const refreshAfterAuthChange = async (
    harnessId: HarnessId,
    liveChanged: boolean,
    options?: { silent?: boolean },
  ): Promise<"ok" | "failed" | "skipped"> => {
    if (liveChanged) {
      clearHarness(harnessId);
      // The account's auth status already refers to the new identity.
      if (initial?.shouldSkipHarness?.(harnessId)) {
        pendingAuthRefreshes.delete(harnessId);
        return "skipped";
      }
      if (sourceHarnessIds.has(harnessId) && getClient()?.inspectHarnessAccount) {
        return (await refreshHarness(harnessId, !options?.silent)) ? "ok" : "failed";
      }
      // A legacy Host can only re-read the entire list. Silent reads already coalesce.
      if (options?.silent) return refresh(false, options);
      // Without a single-Harness probe, retry the forced aggregate read once
      // the in-flight manual refresh has settled rather than dropping it.
      if (refreshing) {
        pendingAuthRefreshes.add(harnessId);
        return "skipped";
      }
    }
    return refresh(true);
  };

  const reconcileAuthProbe = async (
    previous: HarnessAuthStatus | undefined,
    next: HarnessAuthStatus,
    mode: "initial" | "resync" | "refresh" | "targeted",
  ): Promise<void> => {
    const { harnessId } = next;
    if (
      harnessId === "codex" ||
      (!previous && mode !== "targeted") ||
      !hasHarnessActiveIdentityChanged(previous, next)
    ) {
      return;
    }
    if (mode === "targeted") {
      // The row resync already owns the follow-up read.
      clearHarness(harnessId);
      return;
    }
    // The parallel quota read may already have skipped the old, paused identity.
    await refreshAfterAuthChange(harnessId, true, { silent: mode !== "refresh" });
  };

  return {
    get sourceHarnessIds(): ReadonlySet<HarnessId> {
      return sourceHarnessIds;
    },
    sourceName(harnessId: HarnessId): string | undefined {
      return sourceHarnessNames.get(harnessId);
    },
    get accounts(): readonly HarnessAccount[] {
      return accounts;
    },
    get settledAt(): number | undefined {
      return settledAt;
    },
    get refreshing() {
      return refreshing;
    },
    clearHarness,
    reconcileAuthProbe,
    refresh,
    refreshAfterAuthChange,
    refreshHarness,
  };
}
