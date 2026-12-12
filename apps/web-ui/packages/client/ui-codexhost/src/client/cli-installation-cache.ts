import type { CodexInstallationState, HarnessInstallationState } from "@codexhost/shared-contracts";
import {
  codexInstallationToCliCheckInput,
  summarizeCliUpdates,
  type HarnessCliCheckInput,
  type OpsCliUpdate,
} from "./cli-update-summary.ts";

/** Matches the sidebar CLI update polling window so cached results stay reusable across jumps. */
export const CLI_INSTALLATION_CACHE_TTL_MS = 12 * 60_000;

export interface CachedHarnessInstallation {
  readonly state: HarnessInstallationState;
  readonly checkedAt: number;
  readonly pluginName?: string;
}

export interface CachedCodexInstallation {
  readonly state: CodexInstallationState;
  readonly checkedAt: number;
}

export interface CliInstallationCache {
  getHarness(harnessId: string, now?: number): CachedHarnessInstallation | undefined;
  setHarness(
    harnessId: string,
    state: HarnessInstallationState,
    options?: {
      readonly checkedAt?: number;
      readonly pluginName?: string;
      readonly silent?: boolean;
    },
  ): void;
  invalidateHarness(harnessId?: string): void;
  listHarnesses(now?: number): ReadonlyMap<string, CachedHarnessInstallation>;
  getCodex(now?: number): CachedCodexInstallation | undefined;
  setCodex(
    state: CodexInstallationState,
    options?: { readonly checkedAt?: number; readonly silent?: boolean },
  ): void;
  invalidateCodex(): void;
  invalidateAll(): void;
  notify(): void;
  subscribe(listener: () => void): () => void;
}

export function createCliInstallationCache(options?: {
  readonly ttlMs?: number;
  readonly now?: () => number;
}): CliInstallationCache {
  const ttlMs = options?.ttlMs ?? CLI_INSTALLATION_CACHE_TTL_MS;
  const currentNow = options?.now ?? (() => Date.now());
  const harnesses = new Map<string, CachedHarnessInstallation>();
  let codex: CachedCodexInstallation | undefined;
  const listeners = new Set<() => void>();

  const notify = (): void => {
    for (const listener of [...listeners]) {
      try {
        listener();
      } catch {
        // Isolate subscriber failures.
      }
    }
  };

  const isFresh = (checkedAt: number, now: number): boolean => now - checkedAt < ttlMs;

  return {
    getHarness(harnessId, now = currentNow()) {
      const entry = harnesses.get(harnessId);
      if (!entry) return undefined;
      if (!isFresh(entry.checkedAt, now)) {
        harnesses.delete(harnessId);
        return undefined;
      }
      return entry;
    },
    setHarness(harnessId, state, writeOptions) {
      const existing = harnesses.get(harnessId);
      const pluginName = writeOptions?.pluginName ?? existing?.pluginName;
      harnesses.set(harnessId, {
        state,
        checkedAt: writeOptions?.checkedAt ?? currentNow(),
        ...(pluginName ? { pluginName } : {}),
      });
      if (!writeOptions?.silent) notify();
    },
    invalidateHarness(harnessId) {
      if (harnessId === undefined) {
        if (harnesses.size === 0) return;
        harnesses.clear();
        notify();
        return;
      }
      if (harnesses.delete(harnessId)) notify();
    },
    listHarnesses(now = currentNow()) {
      const active = new Map<string, CachedHarnessInstallation>();
      for (const [id, entry] of harnesses) {
        if (isFresh(entry.checkedAt, now)) {
          active.set(id, entry);
        } else {
          harnesses.delete(id);
        }
      }
      return active;
    },
    getCodex(now = currentNow()) {
      if (!codex) return undefined;
      if (!isFresh(codex.checkedAt, now)) {
        codex = undefined;
        return undefined;
      }
      return codex;
    },
    setCodex(state, writeOptions) {
      codex = {
        state,
        checkedAt: writeOptions?.checkedAt ?? currentNow(),
      };
      if (!writeOptions?.silent) notify();
    },
    invalidateCodex() {
      if (!codex) return;
      codex = undefined;
      notify();
    },
    invalidateAll() {
      const hadEntries = harnesses.size > 0 || codex !== undefined;
      harnesses.clear();
      codex = undefined;
      if (hadEntries) notify();
    },
    notify,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

export function summarizeCachedCliUpdates(
  cache: CliInstallationCache,
  now?: number,
): OpsCliUpdate[] {
  const inputs: HarnessCliCheckInput[] = [];
  for (const [harnessId, entry] of cache.listHarnesses(now)) {
    inputs.push({
      plugin: { id: harnessId, name: entry.pluginName ?? harnessId },
      state: entry.state,
    });
  }
  const cachedCodex = cache.getCodex(now);
  if (cachedCodex) {
    const codexInput = codexInstallationToCliCheckInput(cachedCodex.state);
    if (codexInput) inputs.push(codexInput);
  }
  return summarizeCliUpdates(inputs);
}

/** Shared across SettingsLauncher and the mounted CodexHost settings bundle in the same window. */
export const sharedCliInstallationCache: CliInstallationCache = createCliInstallationCache();
