import type {
  AccountCreditsSnapshot,
  CodexAccountListResult,
  CodexAccountSummary,
  HarnessAuthStatus,
  HarnessId,
  HarnessPluginDescriptor,
} from "@codexhost/shared-contracts";

import {
  activeCodexAccountScope,
  onCodexHomeScopeChanged,
  scopedStorageKey,
} from "../renderer-codex-isolation-client.js";
import type { HarnessAccountRowData } from "./accounts-list.js";
import { RendererSettingsPageScope, type RendererSettingsPageMountContext } from "./core.js";

const ACCOUNTS_SNAPSHOT_STORAGE_KEY = "codexhost.settings.accounts.snapshot.v1";
const PAUSED_PROBES_STORAGE_KEY = "codexhost.settings.accounts.paused-probes.v1";
const MAX_SNAPSHOT_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_PAUSED_PROBE_KEYS = 256;

export const ACCOUNTS_PROBE_CONCURRENCY = 2;
export const ACCOUNTS_SNAPSHOT_FRESH_MS = 45_000;

export async function runWithConcurrencyLimit<T>(
  items: readonly T[],
  limit: number,
  worker: (item: T) => Promise<void>,
  shouldStop?: () => boolean,
): Promise<void> {
  if (items.length === 0 || shouldStop?.()) return;
  const workerCount = Math.max(1, Math.min(limit, items.length));
  let nextIndex = 0;
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (nextIndex < items.length) {
        if (shouldStop?.()) return;
        const index = nextIndex++;
        await worker(items[index]!);
      }
    }),
  );
}

export interface AccountsPageSettledFlags {
  readonly codex?: boolean;
  readonly harnessAccounts?: boolean;
  readonly auth?: boolean;
  readonly plugins?: boolean;
}

export interface AccountsPageSettledTimestamps {
  readonly codex?: number;
  readonly codexUsage?: number;
  readonly harnessAccounts?: number;
  readonly auth?: number;
  readonly plugins?: number;
}

export interface CachedCodexUsageEntry {
  readonly credits: AccountCreditsSnapshot;
  readonly freshness: "live" | "cached";
  readonly observedAt?: string;
}

export interface AccountsPageCachedSnapshot {
  readonly version: 1;
  readonly savedAt: number;
  readonly codex?: {
    readonly accounts: readonly CodexAccountSummary[];
    readonly currentAccountId: string | null;
    readonly phase: CodexAccountListResult["phase"];
  };
  readonly codexUsage?: Readonly<Record<string, CachedCodexUsageEntry>>;
  readonly harnessAccounts?: readonly HarnessAccountRowData[];
  readonly sourceHarnessIds?: readonly HarnessId[];
  readonly authByHarness?: readonly HarnessAuthStatus[];
  readonly plugins?: readonly HarnessPluginDescriptor[];
  readonly settled?: AccountsPageSettledFlags;
  readonly settledAt?: AccountsPageSettledTimestamps;
}

export interface FreshAccountsSnapshotFlags {
  readonly codex: boolean;
  readonly codexUsage: boolean;
  readonly harnessAccounts: boolean;
  readonly auth: boolean;
  readonly plugins: boolean;
}

export function selectAuthProbeTargets<T extends { readonly id: HarnessId }>(
  candidates: readonly T[],
  options: {
    readonly mode: "initial" | "resync" | "refresh";
    readonly skipInitial: boolean;
    readonly probed: ReadonlySet<HarnessId>;
    readonly unavailable: ReadonlySet<HarnessId>;
    readonly hasPendingLogin: (harnessId: HarnessId) => boolean;
  },
): T[] {
  if (options.mode !== "initial") return [...candidates];
  if (options.skipInitial) {
    return candidates.filter((candidate) => options.hasPendingLogin(candidate.id));
  }
  return candidates.filter(
    (candidate) => !options.probed.has(candidate.id) && !options.unavailable.has(candidate.id),
  );
}

export function isAccountsSnapshotFresh(
  snapshot: AccountsPageCachedSnapshot | null,
  now = Date.now(),
  freshMs = ACCOUNTS_SNAPSHOT_FRESH_MS,
): snapshot is AccountsPageCachedSnapshot {
  if (!snapshot) return false;
  const age = now - snapshot.savedAt;
  return age >= 0 && age < freshMs;
}

function isFreshTimestamp(timestamp: number | undefined, now: number, freshMs: number): boolean {
  if (typeof timestamp !== "number" || !Number.isFinite(timestamp)) return false;
  const age = now - timestamp;
  return age >= 0 && age < freshMs;
}

export function resolveFreshAccountsSnapshotFlags(
  snapshot: AccountsPageCachedSnapshot | null,
  now = Date.now(),
  freshMs = ACCOUNTS_SNAPSHOT_FRESH_MS,
): FreshAccountsSnapshotFlags {
  if (!isAccountsSnapshotFresh(snapshot, now, freshMs) || !snapshot.settled) {
    return {
      codex: false,
      codexUsage: false,
      harnessAccounts: false,
      auth: false,
      plugins: false,
    };
  }
  const hasCodexUsage = Boolean(snapshot.codexUsage && Object.keys(snapshot.codexUsage).length > 0);
  const sectionFresh = (
    section: keyof AccountsPageSettledTimestamps,
    settled: boolean,
  ): boolean => {
    if (!settled) return false;
    const timestamp = snapshot.settledAt?.[section];
    if (timestamp !== undefined) return isFreshTimestamp(timestamp, now, freshMs);
    return snapshot.settledAt === undefined;
  };
  const codex = sectionFresh("codex", snapshot.settled.codex === true);
  return {
    codex,
    codexUsage: codex && hasCodexUsage && sectionFresh("codexUsage", true),
    harnessAccounts: sectionFresh("harnessAccounts", snapshot.settled.harnessAccounts === true),
    auth: sectionFresh("auth", snapshot.settled.auth === true),
    plugins: sectionFresh("plugins", snapshot.settled.plugins === true),
  };
}

export type AccountsPageSnapshotInput = Omit<AccountsPageCachedSnapshot, "version" | "savedAt">;

const documentSnapshots = new WeakMap<Document, Map<string, AccountsPageCachedSnapshot>>();
const documentPausedProbes = new WeakMap<Document, Set<string>>();

export function codexAccountProbeKey(accountId: string): string {
  return scopedStorageKey(`codex:${accountId}`, activeCodexAccountScope() ?? "unknown");
}

export function externalAccountProbeKey(
  harnessId: HarnessId,
  accountId?: string,
  fallbackIdentity?: string,
): string {
  if (accountId) return `harness:${harnessId}:slot:${accountId}`;
  return `harness:${harnessId}:row:${fallbackIdentity || harnessId}`;
}

function storageFor(document: Document): Storage | null {
  try {
    return document.defaultView?.localStorage ?? null;
  } catch {
    return null;
  }
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sanitizeAuthStatus(status: HarnessAuthStatus): HarnessAuthStatus {
  return {
    harnessId: status.harnessId,
    mode: status.mode,
    authenticated: status.authenticated,
    ...(status.activeAccountId !== undefined ? { activeAccountId: status.activeAccountId } : {}),
    accounts: status.accounts,
    methods: status.methods,
    ...(status.externalAppName !== undefined ? { externalAppName: status.externalAppName } : {}),
  };
}

function parseSnapshot(raw: unknown, now: number): AccountsPageCachedSnapshot | null {
  if (!isObjectRecord(raw)) return null;
  if (raw.version !== 1 || typeof raw.savedAt !== "number" || !Number.isFinite(raw.savedAt)) {
    return null;
  }
  if (now - raw.savedAt > MAX_SNAPSHOT_AGE_MS || raw.savedAt - now > 60_000) {
    return null;
  }

  let codex: AccountsPageCachedSnapshot["codex"];
  if (isObjectRecord(raw.codex) && Array.isArray(raw.codex.accounts)) {
    const phase: CodexAccountListResult["phase"] =
      raw.codex.phase === "ready" ? "ready" : "unavailable";
    codex = {
      accounts: raw.codex.accounts as CodexAccountSummary[],
      currentAccountId:
        typeof raw.codex.currentAccountId === "string" ? raw.codex.currentAccountId : null,
      phase,
    };
  }

  let codexUsage: Record<string, CachedCodexUsageEntry> | undefined;
  if (isObjectRecord(raw.codexUsage)) {
    const entries: Record<string, CachedCodexUsageEntry> = {};
    for (const [accountId, value] of Object.entries(raw.codexUsage)) {
      if (!isObjectRecord(value) || !isObjectRecord(value.credits)) continue;
      entries[accountId] = {
        credits: value.credits as unknown as AccountCreditsSnapshot,
        freshness: value.freshness === "live" ? "live" : "cached",
        ...(typeof value.observedAt === "string" ? { observedAt: value.observedAt } : {}),
      };
    }
    if (Object.keys(entries).length > 0) codexUsage = entries;
  }

  const harnessAccounts = Array.isArray(raw.harnessAccounts)
    ? (raw.harnessAccounts as HarnessAccountRowData[])
    : undefined;
  const sourceHarnessIds = Array.isArray(raw.sourceHarnessIds)
    ? raw.sourceHarnessIds.filter((id): id is HarnessId => typeof id === "string")
    : undefined;
  const authByHarness = Array.isArray(raw.authByHarness)
    ? (
        raw.authByHarness.filter(
          (entry): entry is HarnessAuthStatus =>
            isObjectRecord(entry) &&
            typeof entry.harnessId === "string" &&
            Array.isArray(entry.accounts) &&
            Array.isArray(entry.methods),
        ) as HarnessAuthStatus[]
      ).map(sanitizeAuthStatus)
    : undefined;
  const plugins = Array.isArray(raw.plugins)
    ? (raw.plugins.filter(
        (plugin): plugin is HarnessPluginDescriptor =>
          isObjectRecord(plugin) && typeof plugin.id === "string",
      ) as HarnessPluginDescriptor[])
    : undefined;
  let settled: AccountsPageSettledFlags | undefined;
  if (isObjectRecord(raw.settled)) {
    const next: {
      codex?: boolean;
      harnessAccounts?: boolean;
      auth?: boolean;
      plugins?: boolean;
    } = {};
    if (typeof raw.settled.codex === "boolean") next.codex = raw.settled.codex;
    if (typeof raw.settled.harnessAccounts === "boolean") {
      next.harnessAccounts = raw.settled.harnessAccounts;
    }
    if (typeof raw.settled.auth === "boolean") next.auth = raw.settled.auth;
    if (typeof raw.settled.plugins === "boolean") next.plugins = raw.settled.plugins;
    if (Object.keys(next).length > 0) settled = next;
  }

  let settledAt: AccountsPageSettledTimestamps | undefined;
  if (isObjectRecord(raw.settledAt)) {
    const next: {
      codex?: number;
      codexUsage?: number;
      harnessAccounts?: number;
      auth?: number;
      plugins?: number;
    } = {};
    for (const key of ["codex", "codexUsage", "harnessAccounts", "auth", "plugins"] as const) {
      const value = raw.settledAt[key];
      if (typeof value === "number" && Number.isFinite(value) && value - now <= 60_000) {
        next[key] = value;
      }
    }
    if (Object.keys(next).length > 0) settledAt = next;
  }

  return {
    version: 1,
    savedAt: raw.savedAt,
    ...(codex ? { codex } : {}),
    ...(codexUsage ? { codexUsage } : {}),
    ...(harnessAccounts ? { harnessAccounts } : {}),
    ...(sourceHarnessIds ? { sourceHarnessIds } : {}),
    ...(authByHarness ? { authByHarness } : {}),
    ...(plugins ? { plugins } : {}),
    ...(settled ? { settled } : {}),
    ...(settledAt ? { settledAt } : {}),
  };
}

// The old combined snapshot has no trustworthy Codex owner. External Harnesses
// share their own snapshot across Codex profiles on the same Relay Host.
function snapshotKeys() {
  const scope = activeCodexAccountScope();
  return {
    external: scopedStorageKey(`${ACCOUNTS_SNAPSHOT_STORAGE_KEY}:external`, "shared"),
    codex: scope && scopedStorageKey(`${ACCOUNTS_SNAPSHOT_STORAGE_KEY}:codex`, scope),
  };
}

function snapshotsFor(document: Document) {
  let snapshots = documentSnapshots.get(document);
  if (!snapshots) documentSnapshots.set(document, (snapshots = new Map()));
  return snapshots;
}

export function readAccountsPageSnapshot(
  document: Document,
  now = Date.now(),
): AccountsPageCachedSnapshot | null {
  const snapshots = snapshotsFor(document);
  const read = (key: string | null) => {
    if (!key) return null;
    const cached = snapshots.get(key);
    if (cached && now - cached.savedAt <= MAX_SNAPSHOT_AGE_MS) return cached;
    try {
      const serialized = storageFor(document)?.getItem(key);
      const parsed = serialized ? parseSnapshot(JSON.parse(serialized), now) : null;
      if (parsed) snapshots.set(key, parsed);
      return parsed;
    } catch {
      return null;
    }
  };
  const keys = snapshotKeys();
  const external = read(keys.external);
  const codex = read(keys.codex);
  if (!external || !codex) return external ?? codex;
  return {
    ...external,
    ...codex,
    authByHarness: [...(codex.authByHarness ?? []), ...(external.authByHarness ?? [])],
    savedAt: Math.max(external.savedAt, codex.savedAt),
    settled: { ...external.settled, ...codex.settled },
    settledAt: { ...external.settledAt, ...codex.settledAt },
  };
}

export function writeAccountsPageSnapshot(
  document: Document,
  input: AccountsPageSnapshotInput,
  now = Date.now(),
): void {
  const keys = snapshotKeys();
  const save = (key: string, part: AccountsPageSnapshotInput) => {
    const snapshot = { version: 1 as const, savedAt: now, ...part };
    snapshotsFor(document).set(key, snapshot);
    try {
      storageFor(document)?.setItem(key, JSON.stringify(snapshot));
    } catch {
      // In-memory cache remains usable in private mode.
    }
  };
  // Keep section timestamps independent when combining snapshots of different ages.
  const times = input.settledAt ?? {
    codex: now,
    codexUsage: now,
    harnessAccounts: now,
    auth: now,
    plugins: now,
  };
  // The Harness auth probe also lists Codex standby slots. Its freshness
  // must never skip that probe on the first visit to a different profile.
  const authByHarness = input.authByHarness?.map(sanitizeAuthStatus);
  const { codex, auth, ...externalFlags } = input.settled ?? {};
  const { codex: accountsAt, codexUsage, auth: authAt, ...externalTimes } = times;
  if (keys.codex) {
    save(keys.codex, {
      ...(input.codex && { codex: input.codex }),
      ...(input.codexUsage && { codexUsage: input.codexUsage }),
      ...(authByHarness && {
        authByHarness: authByHarness.filter((entry) => entry.harnessId === "codex"),
      }),
      settled: {
        ...(codex !== undefined && { codex }),
        ...(auth !== undefined && { auth }),
      },
      settledAt: {
        ...(accountsAt !== undefined && { codex: accountsAt }),
        ...(codexUsage !== undefined && { codexUsage }),
        ...(authAt !== undefined && { auth: authAt }),
      },
    });
  }
  save(keys.external, {
    ...(input.harnessAccounts && {
      harnessAccounts: input.harnessAccounts.filter((row) => row.harnessId !== "codex"),
    }),
    ...(input.sourceHarnessIds && {
      sourceHarnessIds: input.sourceHarnessIds.filter((id) => id !== "codex"),
    }),
    ...(authByHarness && {
      authByHarness: authByHarness.filter((entry) => entry.harnessId !== "codex"),
    }),
    ...(input.plugins && { plugins: input.plugins }),
    settled: externalFlags,
    settledAt: externalTimes,
  });
}

export function clearAccountsPageSnapshot(document: Document): void {
  for (const key of Object.values(snapshotKeys())) {
    if (!key) continue;
    documentSnapshots.get(document)?.delete(key);
    try {
      storageFor(document)?.removeItem(key);
    } catch {
      // Ignore storage removal errors.
    }
  }
}

// Retire old subscriptions and async probes before the new profile can save.
export function withScopedAccounts(
  mount: (context: RendererSettingsPageMountContext) => () => void,
) {
  return (context: RendererSettingsPageMountContext) => {
    let page: RendererSettingsPageScope;
    let cleanup: (() => void) | undefined;
    const remount = () => {
      if (context.signal.aborted) return;
      if (cleanup) {
        page.dispose();
        cleanup();
        context.content.replaceChildren();
      }
      page = new RendererSettingsPageScope();
      cleanup = mount({ ...context, signal: page.signal, runLatest: page.runLatest.bind(page) });
    };
    // The first subscription can itself discover a changed Desktop route.
    const initialScope = activeCodexAccountScope();
    remount();
    const unsubscribe = onCodexHomeScopeChanged(remount);
    if (activeCodexAccountScope() !== initialScope) remount();
    const dispose = () => {
      unsubscribe();
      page?.dispose();
      cleanup?.();
      cleanup = undefined;
    };
    context.signal.addEventListener("abort", dispose, { once: true });
    return () => {
      context.signal.removeEventListener("abort", dispose);
      dispose();
    };
  };
}

export function readPausedAccountProbes(document: Document): Set<string> {
  const inMemory = documentPausedProbes.get(document);
  if (inMemory) return new Set(inMemory);
  const storage = storageFor(document);
  if (!storage) return new Set();
  try {
    const raw = storage.getItem(PAUSED_PROBES_STORAGE_KEY);
    if (!raw) return new Set();
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return new Set();
    const keys = new Set(
      parsed
        .filter((entry): entry is string => typeof entry === "string" && entry.length > 0)
        .slice(0, MAX_PAUSED_PROBE_KEYS),
    );
    documentPausedProbes.set(document, new Set(keys));
    return keys;
  } catch {
    return new Set();
  }
}

export function writePausedAccountProbes(document: Document, keys: ReadonlySet<string>): void {
  const bounded = [...keys]
    .filter(
      (key) => typeof key === "string" && key.length > 0 && !key.endsWith(":codex-profile:unknown"),
    )
    .slice(0, MAX_PAUSED_PROBE_KEYS);
  documentPausedProbes.set(document, new Set(bounded));
  const storage = storageFor(document);
  if (!storage) return;
  try {
    if (bounded.length === 0) storage.removeItem(PAUSED_PROBES_STORAGE_KEY);
    else storage.setItem(PAUSED_PROBES_STORAGE_KEY, JSON.stringify(bounded));
  } catch {
    // Ignore storage quota or private-mode write failures; in-memory set still applies.
  }
}

export function clearPausedAccountProbes(document: Document): void {
  documentPausedProbes.delete(document);
  const storage = storageFor(document);
  if (!storage) return;
  try {
    storage.removeItem(PAUSED_PROBES_STORAGE_KEY);
  } catch {
    // Ignore storage removal errors.
  }
}
