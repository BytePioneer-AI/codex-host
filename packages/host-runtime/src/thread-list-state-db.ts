import { readdir, stat } from "node:fs/promises";
import path from "node:path";

const OFFICIAL_STATE_DB_PATTERN = /^state(?:_\d+)?\.sqlite$/iu;
const DEFAULT_PROBE_TTL_MS = 5_000;
const MAX_ROLLOUT_SCAN_DEPTH = 4;

export function isAutoStateDbFastPathDisabled(
  environment: NodeJS.ProcessEnv = process.env,
): boolean {
  return environment.CODEXHOST_THREAD_LIST_STATE_DB_FAST_PATH === "0";
}

/** Whether `codexHome` contains a non-empty Codex state SQLite database file. */
export async function hasOfficialStateDb(codexHome: string): Promise<boolean> {
  try {
    const entries = await readdir(codexHome, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isFile() || !OFFICIAL_STATE_DB_PATTERN.test(entry.name)) continue;
      const info = await stat(path.join(codexHome, entry.name)).catch(() => null);
      if (info && info.size > 0) return true;
    }
  } catch {
    // Missing or unreadable CODEX_HOME keeps the default official scan.
  }
  return false;
}

async function containsJsonlFile(directory: string, depth: number): Promise<boolean> {
  if (depth > MAX_ROLLOUT_SCAN_DEPTH) return false;
  let entries;
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch {
    return false;
  }
  for (const entry of entries) {
    if (entry.isFile() && entry.name.endsWith(".jsonl")) return true;
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    if (await containsJsonlFile(path.join(directory, entry.name), depth + 1)) return true;
  }
  return false;
}

/** Whether legacy Codex rollout JSONL files exist under `<codexHome>/sessions`. */
export async function hasLegacyOfficialRollouts(codexHome: string): Promise<boolean> {
  return containsJsonlFile(path.join(codexHome, "sessions"), 0);
}

/**
 * Caches `CODEX_HOME` state-DB availability and tracks per-generation fallbacks so
 * eligible descending `thread/list` requests can safely use `useStateDbOnly: true`.
 */
export class OfficialStateDbProbe {
  readonly #codexHome: string;
  readonly #environment: () => NodeJS.ProcessEnv;
  readonly #ttlMs: number;
  readonly #now: () => number;
  #cachedAvailable: { value: boolean; checkedAtMs: number } | undefined;
  #fallbackGeneration: number | undefined;

  constructor(
    codexHome: string,
    environment: () => NodeJS.ProcessEnv = () => process.env,
    options: { ttlMs?: number; now?: () => number } = {},
  ) {
    this.#codexHome = codexHome;
    this.#environment = environment;
    this.#ttlMs = options.ttlMs ?? DEFAULT_PROBE_TTL_MS;
    this.#now = options.now ?? Date.now;
  }

  async canUseStateDbOnly(generation: number): Promise<boolean> {
    if (isAutoStateDbFastPathDisabled(this.#environment())) return false;
    if (this.#fallbackGeneration === generation) return false;
    const now = this.#now();
    if (this.#cachedAvailable && now - this.#cachedAvailable.checkedAtMs < this.#ttlMs) {
      return this.#cachedAvailable.value;
    }
    const available = await hasOfficialStateDb(this.#codexHome);
    this.#cachedAvailable = { value: available, checkedAtMs: now };
    return available;
  }

  async hasLegacyRollouts(): Promise<boolean> {
    return hasLegacyOfficialRollouts(this.#codexHome);
  }

  markFallback(generation: number): void {
    this.#fallbackGeneration = generation;
  }
}
