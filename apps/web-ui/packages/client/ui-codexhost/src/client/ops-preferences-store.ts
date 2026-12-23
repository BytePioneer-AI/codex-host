import type { HostObservable } from "@deepseek-ai/dsh-client-ui-slots";
import {
  QUOTA_REMINDER_CHANGE_EVENT,
  QUOTA_REMINDER_DISMISSED_STORAGE_KEY,
  QUOTA_REMINDER_THRESHOLD_STORAGE_KEY,
  normalizeQuotaReminderThreshold,
  type QuotaReminderThreshold,
} from "@codexhost/shared-contracts/constants";

export const CLI_UPDATES_MUTED_KEY = "codexhost.ops.cliUpdatesMuted";
export const CLI_UPDATES_DISMISSED_VERSIONS_KEY = "codexhost.ops.cliUpdatesDismissedVersions";
export const QUOTA_ORB_HIDDEN_KEY = "codexhost.ops.quotaOrbHidden";
export const QUOTA_ORB_TOP_RATIO_KEY = "codexhost.ops.quotaOrbTopRatio";
export const QUOTA_ORB_POSITION_KEY = "codexhost.ops.quotaOrbPosition";
export const QUOTA_ORB_HIDDEN_ACCOUNTS_KEY = "codexhost.ops.quotaOrbHiddenAccounts";

export const DEFAULT_ORB_TOP_RATIO = 0.46;

export type QuotaOrbEdge = "top" | "right" | "bottom" | "left";

export interface QuotaOrbPosition {
  readonly xRatio: number;
  readonly yRatio: number;
  readonly edge: QuotaOrbEdge | null;
}

export const DEFAULT_ORB_POSITION: QuotaOrbPosition = {
  xRatio: 1,
  yRatio: DEFAULT_ORB_TOP_RATIO,
  edge: "right",
};

/** Identity snapshot of an account hidden from the quota orb, kept for re-enabling after reload. */
export interface HiddenQuotaOrbAccount {
  /** Stable account key (`codex:<accountId>` / `harness:<harnessId>:<identity>`), never an index. */
  readonly key: string;
  readonly harnessId: string;
  readonly harnessName: string;
  readonly accountLabel?: string;
  readonly plan?: string;
}

/** Last observed account keys per Harness with hidden entries; drives all-hidden probe skipping. */
export type KnownHarnessAccountKeys = Readonly<Record<string, readonly string[]>>;

/** Per-CLI latestVersion map muted by "Ignore current"; resurfaces once any CLI publishes a newer version. */
export type DismissedCliUpdateVersions = Readonly<Record<string, string>>;

export interface OpsPreferencesSnapshot {
  readonly cliUpdatesMuted: boolean;
  readonly dismissedCliUpdateVersions: DismissedCliUpdateVersions;
  readonly quotaOrbHidden: boolean;
  readonly quotaOrbPosition: QuotaOrbPosition;
  readonly hasCustomOrbPosition: boolean;
  readonly quotaOrbHiddenAccounts: readonly HiddenQuotaOrbAccount[];
  readonly knownHarnessAccountKeys: KnownHarnessAccountKeys;
  readonly quotaReminderThreshold: QuotaReminderThreshold;
  readonly dismissedQuotaReminderKeys: readonly string[];
}

function clampUnitRatio(value: number, fallback: number): number {
  if (!Number.isFinite(value)) return fallback;
  return Math.min(1, Math.max(0, value));
}

function isQuotaOrbEdge(value: unknown): value is QuotaOrbEdge {
  return value === "top" || value === "right" || value === "bottom" || value === "left";
}

function normalizeOrbPosition(position: QuotaOrbPosition): QuotaOrbPosition {
  const edge = isQuotaOrbEdge(position.edge) ? position.edge : null;
  return {
    xRatio: clampUnitRatio(position.xRatio, edge === "left" ? 0 : 1),
    yRatio: clampUnitRatio(position.yRatio, DEFAULT_ORB_TOP_RATIO),
    edge,
  };
}

function readStorage(key: string): string | null {
  try {
    if (typeof window === "undefined" || !window.localStorage) return null;
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeStorage(key: string, value: string): void {
  try {
    if (typeof window === "undefined" || !window.localStorage) return;
    window.localStorage.setItem(key, value);
  } catch {
    // Ignore storage errors in restricted browser contexts.
  }
}

function removeStorage(key: string): void {
  try {
    if (typeof window === "undefined" || !window.localStorage) return;
    window.localStorage.removeItem(key);
  } catch {
    // Ignore storage errors in restricted browser contexts.
  }
}

function parseDismissedCliUpdateVersions(): DismissedCliUpdateVersions {
  const raw = readStorage(CLI_UPDATES_DISMISSED_VERSIONS_KEY)?.trim() ?? "";
  if (raw.length === 0) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const result: Record<string, string> = {};
    for (const [id, version] of Object.entries(parsed as Record<string, unknown>)) {
      const normalizedId = id.trim();
      const normalizedVersion = typeof version === "string" ? version.trim() : "";
      if (normalizedId.length > 0 && normalizedVersion.length > 0) {
        result[normalizedId] = normalizedVersion;
      }
    }
    return result;
  } catch {
    return {};
  }
}

function writeDismissedCliUpdateVersions(versions: DismissedCliUpdateVersions): void {
  const entries = Object.entries(versions).sort(([left], [right]) => left.localeCompare(right));
  if (entries.length === 0) {
    removeStorage(CLI_UPDATES_DISMISSED_VERSIONS_KEY);
    return;
  }
  writeStorage(CLI_UPDATES_DISMISSED_VERSIONS_KEY, JSON.stringify(Object.fromEntries(entries)));
}

function parseStoredPosition(): {
  readonly position: QuotaOrbPosition;
  readonly hasCustom: boolean;
} {
  const rawPosition = readStorage(QUOTA_ORB_POSITION_KEY)?.trim() ?? "";
  if (rawPosition.length > 0) {
    try {
      const parsed = JSON.parse(rawPosition) as Partial<QuotaOrbPosition> | null;
      if (
        parsed &&
        typeof parsed === "object" &&
        typeof parsed.xRatio === "number" &&
        Number.isFinite(parsed.xRatio) &&
        typeof parsed.yRatio === "number" &&
        Number.isFinite(parsed.yRatio) &&
        (parsed.edge === null || isQuotaOrbEdge(parsed.edge))
      ) {
        return {
          position: normalizeOrbPosition({
            xRatio: parsed.xRatio,
            yRatio: parsed.yRatio,
            edge: parsed.edge,
          }),
          hasCustom: true,
        };
      }
    } catch {
      // Fall through to legacy ratio or default.
    }
  }

  // Legacy migration: previous versions stored only a vertical ratio on the right edge.
  const rawLegacyRatio = readStorage(QUOTA_ORB_TOP_RATIO_KEY)?.trim() ?? "";
  if (rawLegacyRatio.length > 0) {
    const parsedRatio = Number(rawLegacyRatio);
    if (Number.isFinite(parsedRatio)) {
      return {
        position: {
          xRatio: 1,
          yRatio: clampUnitRatio(parsedRatio, DEFAULT_ORB_TOP_RATIO),
          edge: "right",
        },
        hasCustom: true,
      };
    }
  }

  return { position: DEFAULT_ORB_POSITION, hasCustom: false };
}

function parseStoredHiddenAccount(value: unknown): HiddenQuotaOrbAccount | null {
  if (!value || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  if (typeof record.key !== "string" || record.key.trim().length === 0) return null;
  if (typeof record.harnessId !== "string" || record.harnessId.trim().length === 0) return null;
  if (typeof record.harnessName !== "string" || record.harnessName.trim().length === 0) return null;
  return {
    key: record.key,
    harnessId: record.harnessId,
    harnessName: record.harnessName,
    ...(typeof record.accountLabel === "string" && record.accountLabel.length > 0
      ? { accountLabel: record.accountLabel }
      : {}),
    ...(typeof record.plan === "string" && record.plan.length > 0 ? { plan: record.plan } : {}),
  };
}

function parseStoredHiddenAccounts(): {
  readonly accounts: readonly HiddenQuotaOrbAccount[];
  readonly knownHarnessAccountKeys: KnownHarnessAccountKeys;
} {
  const raw = readStorage(QUOTA_ORB_HIDDEN_ACCOUNTS_KEY)?.trim() ?? "";
  if (raw.length === 0) return { accounts: [], knownHarnessAccountKeys: {} };
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object") return { accounts: [], knownHarnessAccountKeys: {} };
    const record = parsed as Record<string, unknown>;
    const seen = new Set<string>();
    const accounts: HiddenQuotaOrbAccount[] = [];
    if (Array.isArray(record.accounts)) {
      for (const value of record.accounts) {
        const entry = parseStoredHiddenAccount(value);
        // Corrupt or duplicate rows are dropped, keeping the surviving set valid.
        if (entry && !seen.has(entry.key)) {
          seen.add(entry.key);
          accounts.push(entry);
        }
      }
    }
    const knownHarnessAccountKeys: Record<string, readonly string[]> = {};
    if (record.knownHarnessKeys && typeof record.knownHarnessKeys === "object") {
      for (const [harnessId, keys] of Object.entries(
        record.knownHarnessKeys as Record<string, unknown>,
      )) {
        if (!Array.isArray(keys)) continue;
        const valid = keys.filter((key): key is string => typeof key === "string");
        if (valid.length > 0) knownHarnessAccountKeys[harnessId] = valid;
      }
    }
    return { accounts, knownHarnessAccountKeys };
  } catch {
    return { accounts: [], knownHarnessAccountKeys: {} };
  }
}

function writeStoredHiddenAccounts(
  accounts: readonly HiddenQuotaOrbAccount[],
  knownHarnessAccountKeys: KnownHarnessAccountKeys,
): void {
  if (accounts.length === 0) {
    // Zero hidden entries means zero hidden state to persist.
    try {
      if (typeof window !== "undefined" && window.localStorage) {
        window.localStorage.removeItem(QUOTA_ORB_HIDDEN_ACCOUNTS_KEY);
      }
    } catch {
      // Ignore storage errors in restricted browser contexts.
    }
    return;
  }
  writeStorage(
    QUOTA_ORB_HIDDEN_ACCOUNTS_KEY,
    JSON.stringify({ accounts, knownHarnessKeys: knownHarnessAccountKeys }),
  );
}

function parseStoredDismissedQuotaReminders(): readonly string[] {
  const raw = readStorage(QUOTA_REMINDER_DISMISSED_STORAGE_KEY)?.trim() ?? "";
  if (raw.length === 0) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((entry): entry is string => typeof entry === "string" && entry.length > 0)
      .slice(-64);
  } catch {
    return [];
  }
}

function loadInitialSnapshot(): OpsPreferencesSnapshot {
  const { position, hasCustom } = parseStoredPosition();
  const { accounts, knownHarnessAccountKeys } = parseStoredHiddenAccounts();
  return {
    cliUpdatesMuted: readStorage(CLI_UPDATES_MUTED_KEY) === "1",
    dismissedCliUpdateVersions: parseDismissedCliUpdateVersions(),
    quotaOrbHidden: readStorage(QUOTA_ORB_HIDDEN_KEY) === "1",
    quotaOrbPosition: position,
    hasCustomOrbPosition: hasCustom,
    quotaOrbHiddenAccounts: accounts,
    knownHarnessAccountKeys,
    quotaReminderThreshold: normalizeQuotaReminderThreshold(
      readStorage(QUOTA_REMINDER_THRESHOLD_STORAGE_KEY),
    ),
    dismissedQuotaReminderKeys: parseStoredDismissedQuotaReminders(),
  };
}

let snapshot: OpsPreferencesSnapshot = loadInitialSnapshot();
const listeners = new Set<() => void>();

function positionsEqual(a: QuotaOrbPosition, b: QuotaOrbPosition): boolean {
  return a.xRatio === b.xRatio && a.yRatio === b.yRatio && a.edge === b.edge;
}

function hiddenAccountsEqual(
  a: readonly HiddenQuotaOrbAccount[],
  b: readonly HiddenQuotaOrbAccount[],
): boolean {
  return a.length === b.length && a.every((entry, index) => entry.key === b[index]?.key);
}

function knownHarnessKeysEqual(a: KnownHarnessAccountKeys, b: KnownHarnessAccountKeys): boolean {
  const aIds = Object.keys(a);
  const bIds = Object.keys(b);
  return (
    aIds.length === bIds.length &&
    aIds.every((id) => {
      const aKeys = a[id];
      const bKeys = b[id];
      return (
        aKeys !== undefined &&
        bKeys !== undefined &&
        aKeys.length === bKeys.length &&
        aKeys.every((key, index) => key === bKeys[index])
      );
    })
  );
}

function dismissedCliVersionsEqual(
  a: DismissedCliUpdateVersions,
  b: DismissedCliUpdateVersions,
): boolean {
  const aIds = Object.keys(a);
  const bIds = Object.keys(b);
  return aIds.length === bIds.length && aIds.every((id) => a[id] === b[id]);
}

function stringArraysEqual(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((value, index) => value === b[index]);
}

function updateSnapshot(patch: Partial<OpsPreferencesSnapshot>): void {
  const next: OpsPreferencesSnapshot = {
    cliUpdatesMuted: patch.cliUpdatesMuted ?? snapshot.cliUpdatesMuted,
    dismissedCliUpdateVersions:
      patch.dismissedCliUpdateVersions ?? snapshot.dismissedCliUpdateVersions,
    quotaOrbHidden: patch.quotaOrbHidden ?? snapshot.quotaOrbHidden,
    quotaOrbPosition:
      patch.quotaOrbPosition === undefined
        ? snapshot.quotaOrbPosition
        : normalizeOrbPosition(patch.quotaOrbPosition),
    hasCustomOrbPosition: patch.hasCustomOrbPosition ?? snapshot.hasCustomOrbPosition,
    quotaOrbHiddenAccounts: patch.quotaOrbHiddenAccounts ?? snapshot.quotaOrbHiddenAccounts,
    knownHarnessAccountKeys: patch.knownHarnessAccountKeys ?? snapshot.knownHarnessAccountKeys,
    quotaReminderThreshold: patch.quotaReminderThreshold ?? snapshot.quotaReminderThreshold,
    dismissedQuotaReminderKeys:
      patch.dismissedQuotaReminderKeys ?? snapshot.dismissedQuotaReminderKeys,
  };
  if (
    next.cliUpdatesMuted === snapshot.cliUpdatesMuted &&
    dismissedCliVersionsEqual(
      next.dismissedCliUpdateVersions,
      snapshot.dismissedCliUpdateVersions,
    ) &&
    next.quotaOrbHidden === snapshot.quotaOrbHidden &&
    positionsEqual(next.quotaOrbPosition, snapshot.quotaOrbPosition) &&
    next.hasCustomOrbPosition === snapshot.hasCustomOrbPosition &&
    hiddenAccountsEqual(next.quotaOrbHiddenAccounts, snapshot.quotaOrbHiddenAccounts) &&
    knownHarnessKeysEqual(next.knownHarnessAccountKeys, snapshot.knownHarnessAccountKeys) &&
    next.quotaReminderThreshold === snapshot.quotaReminderThreshold &&
    stringArraysEqual(next.dismissedQuotaReminderKeys, snapshot.dismissedQuotaReminderKeys)
  ) {
    return;
  }
  snapshot = next;
  for (const listener of listeners) listener();
}

/** Reactive browser-local preferences for the floating quota orb and inline CLI reminder. */
export const opsPreferencesStore: HostObservable<OpsPreferencesSnapshot> = {
  getSnapshot: () => snapshot,
  subscribe: (listener) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  },
};

export function setCliUpdatesMuted(muted: boolean): void {
  writeStorage(CLI_UPDATES_MUTED_KEY, muted ? "1" : "0");
  if (!muted) {
    removeStorage(CLI_UPDATES_DISMISSED_VERSIONS_KEY);
    updateSnapshot({ cliUpdatesMuted: false, dismissedCliUpdateVersions: {} });
    return;
  }
  updateSnapshot({ cliUpdatesMuted: true });
}

export function dismissCliUpdateVersions(
  updates: readonly { readonly harnessId: string; readonly latestVersion: string }[],
): void {
  const next: Record<string, string> = {};
  for (const item of updates) {
    const id = item.harnessId.trim();
    const version = item.latestVersion.trim();
    if (id.length > 0 && version.length > 0) {
      next[id] = version;
    }
  }
  writeDismissedCliUpdateVersions(next);
  updateSnapshot({ dismissedCliUpdateVersions: next });
}

export function clearDismissedCliUpdateVersions(): void {
  removeStorage(CLI_UPDATES_DISMISSED_VERSIONS_KEY);
  updateSnapshot({ dismissedCliUpdateVersions: {} });
}

/** True when every currently available CLI update matches a version already ignored by the user. */
export function areCliUpdatesDismissed(
  updates: readonly { readonly harnessId: string; readonly latestVersion: string }[],
  dismissed: DismissedCliUpdateVersions,
): boolean {
  if (updates.length === 0) return false;
  return updates.every((item) => dismissed[item.harnessId] === item.latestVersion);
}

export function setQuotaOrbHidden(hidden: boolean): void {
  writeStorage(QUOTA_ORB_HIDDEN_KEY, hidden ? "1" : "0");
  updateSnapshot({ quotaOrbHidden: hidden });
}

export function setQuotaOrbPosition(position: QuotaOrbPosition): void {
  const normalized = normalizeOrbPosition({
    xRatio: Number(clampUnitRatio(position.xRatio, 1).toFixed(4)),
    yRatio: Number(clampUnitRatio(position.yRatio, DEFAULT_ORB_TOP_RATIO).toFixed(4)),
    edge: position.edge,
  });
  writeStorage(QUOTA_ORB_POSITION_KEY, JSON.stringify(normalized));
  updateSnapshot({ quotaOrbPosition: normalized, hasCustomOrbPosition: true });
}

/**
 * Hides one quota-orb account. `knownKeysForHarness` records the Harness's full observed key set
 * (used later to decide whether the whole Harness can skip passive probes); it may be omitted for
 * Codex, whose accounts are skipped individually.
 */
export function setQuotaOrbAccountHidden(
  entry: HiddenQuotaOrbAccount,
  knownKeysForHarness?: readonly string[],
): void {
  const accounts = snapshot.quotaOrbHiddenAccounts.some((hidden) => hidden.key === entry.key)
    ? snapshot.quotaOrbHiddenAccounts
    : [...snapshot.quotaOrbHiddenAccounts, entry];
  let knownHarnessAccountKeys = snapshot.knownHarnessAccountKeys;
  if (knownKeysForHarness !== undefined && knownKeysForHarness.length > 0) {
    knownHarnessAccountKeys = {
      ...knownHarnessAccountKeys,
      [entry.harnessId]: knownKeysForHarness,
    };
  }
  writeStoredHiddenAccounts(accounts, knownHarnessAccountKeys);
  updateSnapshot({ quotaOrbHiddenAccounts: accounts, knownHarnessAccountKeys });
}

/** Re-shows one hidden account; drops the Harness bookkeeping once nothing of its stays hidden. */
export function setQuotaOrbAccountVisible(key: string): void {
  const removed = snapshot.quotaOrbHiddenAccounts.find((hidden) => hidden.key === key);
  if (!removed) return;
  const accounts = snapshot.quotaOrbHiddenAccounts.filter((hidden) => hidden.key !== key);
  let knownHarnessAccountKeys = snapshot.knownHarnessAccountKeys;
  if (!accounts.some((hidden) => hidden.harnessId === removed.harnessId)) {
    knownHarnessAccountKeys = { ...knownHarnessAccountKeys };
    delete knownHarnessAccountKeys[removed.harnessId];
  }
  writeStoredHiddenAccounts(accounts, knownHarnessAccountKeys);
  updateSnapshot({ quotaOrbHiddenAccounts: accounts, knownHarnessAccountKeys });
}

/**
 * Records the latest observed account keys of a probed Harness so cold starts can still tell
 * whether every account of that Harness is hidden. Bookkeeping only exists for Harnesses that
 * currently hide at least one account.
 */
export function syncKnownHarnessAccountKeys(
  harnessId: string,
  observedKeys: readonly string[],
): void {
  const hasHidden = snapshot.quotaOrbHiddenAccounts.some(
    (hidden) => hidden.harnessId === harnessId,
  );
  const current = snapshot.knownHarnessAccountKeys[harnessId];
  if (!hasHidden) {
    if (current === undefined) return;
    const knownHarnessAccountKeys = { ...snapshot.knownHarnessAccountKeys };
    delete knownHarnessAccountKeys[harnessId];
    writeStoredHiddenAccounts(snapshot.quotaOrbHiddenAccounts, knownHarnessAccountKeys);
    updateSnapshot({ knownHarnessAccountKeys });
    return;
  }
  if (
    observedKeys.length === 0 ||
    (current !== undefined && current.join("\n") === observedKeys.join("\n"))
  ) {
    return;
  }
  const knownHarnessAccountKeys = {
    ...snapshot.knownHarnessAccountKeys,
    [harnessId]: observedKeys,
  };
  writeStoredHiddenAccounts(snapshot.quotaOrbHiddenAccounts, knownHarnessAccountKeys);
  updateSnapshot({ knownHarnessAccountKeys });
}

export function setQuotaReminderThreshold(threshold: QuotaReminderThreshold): void {
  const normalized = normalizeQuotaReminderThreshold(threshold);
  writeStorage(QUOTA_REMINDER_THRESHOLD_STORAGE_KEY, String(normalized));
  updateSnapshot({ quotaReminderThreshold: normalized });
  try {
    if (typeof window !== "undefined" && typeof CustomEvent === "function") {
      window.dispatchEvent(
        new CustomEvent(QUOTA_REMINDER_CHANGE_EVENT, { detail: { threshold: normalized } }),
      );
    }
  } catch {
    // Ignore dispatch failures in restricted environments.
  }
}

export function dismissQuotaReminderKeys(keys: readonly string[]): void {
  const existing = new Set(snapshot.dismissedQuotaReminderKeys);
  const appended: string[] = [];
  for (const key of keys) {
    const trimmed = key.trim();
    if (!trimmed || existing.has(trimmed)) continue;
    existing.add(trimmed);
    appended.push(trimmed);
  }
  if (appended.length === 0) return;
  const next = [...snapshot.dismissedQuotaReminderKeys, ...appended].slice(-64);
  writeStorage(QUOTA_REMINDER_DISMISSED_STORAGE_KEY, JSON.stringify(next));
  updateSnapshot({ dismissedQuotaReminderKeys: next });
}

export function dismissQuotaReminderKey(key: string): void {
  dismissQuotaReminderKeys([key]);
}

/** Re-sync from localStorage (useful when storage is updated externally or in tests). */
export function reloadOpsPreferences(): void {
  snapshot = loadInitialSnapshot();
  for (const listener of listeners) listener();
}

if (typeof window !== "undefined") {
  window.addEventListener(QUOTA_REMINDER_CHANGE_EVENT, (event) => {
    const value = (event as CustomEvent<{ threshold?: unknown }>).detail?.threshold;
    const nextThreshold = normalizeQuotaReminderThreshold(
      value ?? readStorage(QUOTA_REMINDER_THRESHOLD_STORAGE_KEY),
    );
    updateSnapshot({ quotaReminderThreshold: nextThreshold });
  });
  window.addEventListener("storage", (event) => {
    if (
      event.key === QUOTA_REMINDER_THRESHOLD_STORAGE_KEY ||
      event.key === QUOTA_REMINDER_DISMISSED_STORAGE_KEY
    ) {
      reloadOpsPreferences();
    }
  });
}
