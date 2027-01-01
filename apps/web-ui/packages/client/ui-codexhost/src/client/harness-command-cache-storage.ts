/** Persistent localStorage cache (bounded LRU) for Harness slash-command catalogs. */
import type { HarnessCommandCatalog, HarnessCommandDescriptor } from "@codexhost/shared-contracts";

const STORAGE_KEY = "codexhost:harness-command-catalog:v1";
const MAX_PERSISTED_ENTRIES = 64;

export interface PersistedHarnessCommandSnapshot {
  readonly catalog: HarnessCommandCatalog;
  readonly reserved: ReadonlySet<string>;
}

interface StoredHarnessCommandRecord {
  readonly catalog: HarnessCommandCatalog;
  readonly reserved: readonly string[];
  readonly updatedAt: number;
}

interface PersistedEnvelope {
  readonly version: 1;
  readonly entries: Record<string, StoredHarnessCommandRecord>;
}

function readStorage(): Storage | null {
  try {
    return typeof globalThis.localStorage !== "undefined" ? globalThis.localStorage : null;
  } catch {
    return null;
  }
}

function isCommandDescriptor(value: unknown): value is HarnessCommandDescriptor {
  if (typeof value !== "object" || value === null) return false;
  const rec = value as Record<string, unknown>;
  if (typeof rec.id !== "string" || rec.id.length === 0) return false;
  if (typeof rec.invocation !== "string" || !rec.invocation.startsWith("/")) return false;
  if (typeof rec.label !== "string") return false;
  if (rec.argumentMode !== "none" && rec.argumentMode !== "text") return false;
  if (rec.description !== undefined && typeof rec.description !== "string") return false;
  if (rec.kind !== undefined && typeof rec.kind !== "string") return false;
  return true;
}

function isCatalog(value: unknown): value is HarnessCommandCatalog {
  if (typeof value !== "object" || value === null) return false;
  const rec = value as Record<string, unknown>;
  if (!Array.isArray(rec.commands) || !rec.commands.every(isCommandDescriptor)) return false;
  if (rec.source !== undefined && rec.source !== "static" && rec.source !== "live") return false;
  if (
    rec.warnings !== undefined &&
    (!Array.isArray(rec.warnings) || !rec.warnings.every((w) => typeof w === "string"))
  ) {
    return false;
  }
  return true;
}

function loadEnvelope(storage: Storage): PersistedEnvelope {
  try {
    const raw = storage.getItem(STORAGE_KEY);
    if (!raw) return { version: 1, entries: {} };
    const parsed = JSON.parse(raw) as unknown;
    if (
      typeof parsed !== "object" ||
      parsed === null ||
      (parsed as { version?: unknown }).version !== 1 ||
      typeof (parsed as { entries?: unknown }).entries !== "object" ||
      (parsed as { entries?: unknown }).entries === null
    ) {
      return { version: 1, entries: {} };
    }
    const rawEntries = (parsed as { entries: Record<string, unknown> }).entries;
    const entries: Record<string, StoredHarnessCommandRecord> = {};
    for (const [key, item] of Object.entries(rawEntries)) {
      if (typeof item !== "object" || item === null) continue;
      const rec = item as { catalog?: unknown; reserved?: unknown; updatedAt?: unknown };
      if (!isCatalog(rec.catalog)) continue;
      const reserved = Array.isArray(rec.reserved)
        ? rec.reserved.filter((v): v is string => typeof v === "string")
        : [];
      entries[key] = {
        catalog: rec.catalog,
        reserved,
        updatedAt:
          typeof rec.updatedAt === "number" && Number.isFinite(rec.updatedAt) ? rec.updatedAt : 0,
      };
    }
    return { version: 1, entries };
  } catch {
    return { version: 1, entries: {} };
  }
}

function saveEnvelope(storage: Storage, envelope: PersistedEnvelope): void {
  const keys = Object.keys(envelope.entries);
  let entries = envelope.entries;
  if (keys.length > MAX_PERSISTED_ENTRIES) {
    const sorted = keys.toSorted(
      (a, b) => (entries[b]?.updatedAt ?? 0) - (entries[a]?.updatedAt ?? 0),
    );
    const trimmed: typeof entries = {};
    for (const key of sorted.slice(0, MAX_PERSISTED_ENTRIES)) {
      const value = entries[key];
      if (value !== undefined) trimmed[key] = value;
    }
    entries = trimmed;
  }
  try {
    storage.setItem(STORAGE_KEY, JSON.stringify({ version: 1, entries }));
  } catch {
    /* ignore quota or private-mode storage errors */
  }
}

function normalizeCwd(cwd: string | undefined): string {
  return typeof cwd === "string" ? cwd.trim() : "";
}

function workspaceKey(hostId: string, harnessId: string, cwd: string | undefined): string {
  const cleanCwd = normalizeCwd(cwd);
  return cleanCwd.length > 0 ? `${hostId}\0${harnessId}\0${cleanCwd}` : `${hostId}\0${harnessId}`;
}

function agentKey(hostId: string, harnessId: string): string {
  return `${hostId}\0${harnessId}`;
}

export function readPersistedHarnessCommandSnapshot(params: {
  readonly hostId: string;
  readonly harnessId: string;
  readonly cwd?: string | undefined;
}): PersistedHarnessCommandSnapshot | undefined {
  const storage = readStorage();
  if (storage === null) return undefined;
  const entries = loadEnvelope(storage).entries;
  const exact = entries[workspaceKey(params.hostId, params.harnessId, params.cwd)];
  const hit = exact ?? entries[agentKey(params.hostId, params.harnessId)];
  if (hit === undefined) return undefined;
  return {
    catalog: hit.catalog,
    reserved: new Set(hit.reserved),
  };
}

export function writePersistedHarnessCommandSnapshot(
  params: {
    readonly hostId: string;
    readonly harnessId: string;
    readonly cwd?: string | undefined;
  },
  snapshot: PersistedHarnessCommandSnapshot,
): void {
  // Never persist an empty non-live snapshot that could mask a cold remote catalog.
  if (snapshot.catalog.commands.length === 0 && snapshot.catalog.source !== "live") return;
  const storage = readStorage();
  if (storage === null) return;
  const envelope = loadEnvelope(storage);
  const record: StoredHarnessCommandRecord = {
    catalog: snapshot.catalog,
    reserved: [...snapshot.reserved],
    updatedAt: Date.now(),
  };
  const primary = workspaceKey(params.hostId, params.harnessId, params.cwd);
  const fallback = agentKey(params.hostId, params.harnessId);
  envelope.entries[primary] = record;
  if (primary !== fallback) {
    envelope.entries[fallback] = record;
  }
  saveEnvelope(storage, envelope);
}
