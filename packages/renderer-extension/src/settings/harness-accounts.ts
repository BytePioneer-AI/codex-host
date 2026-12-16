import type {
  HarnessAccountInspectParams,
  HarnessAccountInspectResult,
  HarnessAccountListParams,
  HarnessAccountListResult,
  HarnessAccountSourceListResult,
  HarnessAccountsChanged,
  HarnessId,
} from "@codexhost/shared-contracts";

export interface RendererHarnessAccountClient {
  listHarnessAccountSources?(): Promise<HarnessAccountSourceListResult>;
  inspectHarnessAccount?(input: HarnessAccountInspectParams): Promise<HarnessAccountInspectResult>;
  /** Compatibility fallback for Hosts that predate progressive account inspection. */
  listHarnessAccounts?(input?: HarnessAccountListParams): Promise<HarnessAccountListResult>;
  subscribeHarnessAccounts?(listener: (event: HarnessAccountsChanged) => void): () => void;
}

type HarnessAccount = HarnessAccountListResult["accounts"][number];

function accountKey(account: HarnessAccount): string {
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
  let sourceHarnessIds = new Set<HarnessId>(initial?.sourceHarnessIds ?? []);
  let refreshing = false;
  let silentRefreshing = false;
  /** The newest refresh owns the list; a superseded refresh discards its late results. */
  let currentRefresh = 0;
  let pendingSilentRefresh = false;

  const loadProgressively = async (
    client: Required<
      Pick<RendererHarnessAccountClient, "listHarnessAccountSources" | "inspectHarnessAccount">
    >,
    force: boolean,
    silent: boolean,
    isCurrent: () => boolean,
  ): Promise<boolean> => {
    let sources: HarnessAccountSourceListResult;
    try {
      sources = await client.listHarnessAccountSources();
    } catch {
      return false;
    }
    if (!isCurrent()) return true;
    sourceHarnessIds = new Set(sources.sources.map((source) => source.harnessId));
    onChange();
    const byAccount = new Map(accounts.map((account) => [accountKey(account), account]));
    await Promise.all(
      sources.sources.map(async (source) => {
        if (initial?.shouldSkipHarness?.(source.harnessId)) return;
        try {
          const result = await client.inspectHarnessAccount({
            harnessId: source.harnessId,
            ...(force ? { refresh: true } : {}),
            ...(silent ? { allowCredentialRefresh: false } : {}),
          });
          if (!isCurrent() || result.harnessId !== source.harnessId) return;
          for (const key of [...byAccount.keys()]) {
            if (byAccount.get(key)?.harnessId === result.harnessId) byAccount.delete(key);
          }
          const reported = result.accounts ?? (result.account ? [result.account] : []);
          for (const account of reported) {
            const row = {
              ...account,
              harnessId: result.harnessId,
              harnessName: result.harnessName,
            };
            byAccount.set(accountKey(row), row);
          }
        } catch {
          if (isCurrent()) {
            for (const key of [...byAccount.keys()]) {
              if (byAccount.get(key)?.harnessId === source.harnessId) byAccount.delete(key);
            }
          }
        }
        if (isCurrent()) {
          accounts = sortedAccounts(byAccount.values());
          onChange();
        }
      }),
    );
    if (isCurrent()) {
      let pruned = false;
      for (const [key, row] of [...byAccount.entries()]) {
        if (!sourceHarnessIds.has(row.harnessId)) {
          byAccount.delete(key);
          pruned = true;
        }
      }
      if (pruned) {
        accounts = sortedAccounts(byAccount.values());
        onChange();
      }
    }
    return true;
  };

  /**
   * `silent` re-reads what the Host already has without clearing the list or
   * blocking the manual action, for a Host notification that its cache changed.
   */
  const refresh = async (force = false, options?: { silent?: boolean }): Promise<void> => {
    if (signal.aborted) return;
    const silent = options?.silent === true;
    if (refreshing || (silent && silentRefreshing)) {
      // A notification that lands mid-refresh is replayed once, after that refresh.
      if (silent) pendingSilentRefresh = true;
      return;
    }
    const client = getClient();
    if (!client) return;
    const refreshId = ++currentRefresh;
    const isCurrent = (): boolean => refreshId === currentRefresh && !signal.aborted;
    if (silent) silentRefreshing = true;
    else refreshing = true;
    if (!silent) {
      onChange();
    }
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
          : false;
      if (progressive || !isCurrent()) return;
      sourceHarnessIds.clear();
      if (!client.listHarnessAccounts) return;
      const result = await client.listHarnessAccounts({
        ...(force ? { refresh: true } : {}),
        ...(silent ? { allowCredentialRefresh: false } : {}),
      });
      if (isCurrent()) accounts = sortedAccounts(result.accounts);
    } catch {
      // Do not keep stale identities after authentication changes or a failed query.
      // A silent re-read keeps the list that is already shown.
      if (isCurrent() && !silent) accounts = [];
    } finally {
      if (silent) silentRefreshing = false;
      else refreshing = false;
      if (isCurrent()) onChange();
      if (pendingSilentRefresh && !refreshing && !silentRefreshing && !signal.aborted) {
        pendingSilentRefresh = false;
        void refresh(false, { silent: true });
      }
    }
  };

  const refreshHarness = async (harnessId: HarnessId, force = false): Promise<void> => {
    if (signal.aborted) return;
    const client = getClient();
    if (!client?.inspectHarnessAccount) {
      await refresh(force, { silent: true });
      return;
    }
    try {
      const result = await client.inspectHarnessAccount({
        harnessId,
        ...(force ? { refresh: true } : {}),
      });
      if (signal.aborted || result.harnessId !== harnessId) return;
      const byAccount = new Map(accounts.map((account) => [accountKey(account), account]));
      for (const key of [...byAccount.keys()]) {
        if (byAccount.get(key)?.harnessId === harnessId) byAccount.delete(key);
      }
      const reported = result.accounts ?? (result.account ? [result.account] : []);
      for (const account of reported) {
        const row = {
          ...account,
          harnessId: result.harnessId,
          harnessName: result.harnessName,
        };
        byAccount.set(accountKey(row), row);
      }
      sourceHarnessIds.add(harnessId);
      accounts = sortedAccounts(byAccount.values());
      onChange();
    } catch {
      // Keep existing cached rows on single-harness resume failure.
    }
  };

  return {
    get sourceHarnessIds(): ReadonlySet<HarnessId> {
      return sourceHarnessIds;
    },
    get accounts(): readonly HarnessAccount[] {
      return accounts;
    },
    get refreshing() {
      return refreshing;
    },
    refresh,
    refreshHarness,
  };
}
