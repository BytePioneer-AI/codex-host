/** Persistent localStorage cache (bounded LRU) for interface command directories. */
import type { CommandDescriptor } from "@deepseek-ai/dsh-commands/types";

const STORAGE_KEY = "codexhost:command-directory:v1";
const MAX_PERSISTED_ENTRIES = 64;

interface PersistedEnvelope {
  readonly version: 1;
  readonly entries: Record<
    string,
    { readonly commands: readonly CommandDescriptor[]; readonly updatedAt: number }
  >;
}

function isCommandDescriptor(value: unknown): value is CommandDescriptor {
  if (typeof value !== "object" || value === null) return false;
  const record = value as Record<string, unknown>;
  if (typeof record.name !== "string" || record.name.length === 0) return false;
  if (typeof record.description !== "string") return false;
  if (record.definitionId !== undefined && typeof record.definitionId !== "string") return false;
  if (record.input !== undefined) {
    if (typeof record.input !== "object" || record.input === null) return false;
    const input = record.input as Record<string, unknown>;
    if (typeof input.hint !== "string") return false;
    if (input.attachments !== undefined && typeof input.attachments !== "boolean") return false;
  }
  return true;
}

function readStorage(): Storage | null {
  try {
    return typeof globalThis.localStorage !== "undefined" ? globalThis.localStorage : null;
  } catch {
    return null;
  }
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
    const entries: Record<
      string,
      { readonly commands: readonly CommandDescriptor[]; readonly updatedAt: number }
    > = {};
    for (const [key, item] of Object.entries(rawEntries)) {
      if (typeof item !== "object" || item === null) continue;
      const rec = item as { commands?: unknown; updatedAt?: unknown };
      if (!Array.isArray(rec.commands) || !rec.commands.every(isCommandDescriptor)) continue;
      entries[key] = {
        commands: rec.commands.map((c) => ({
          name: c.name,
          description: c.description,
          ...(c.definitionId !== undefined ? { definitionId: c.definitionId } : {}),
          ...(c.input !== undefined
            ? {
                input: {
                  hint: c.input.hint,
                  ...(c.input.attachments !== undefined
                    ? { attachments: c.input.attachments }
                    : {}),
                },
              }
            : {}),
        })),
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

/** Structural equality for host command descriptor arrays (avoids spurious UI refreshes). */
export function commandCatalogsEqual(
  left: readonly CommandDescriptor[],
  right: readonly CommandDescriptor[],
): boolean {
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i += 1) {
    const a = left[i];
    const b = right[i];
    if (
      a?.name !== b?.name ||
      a?.description !== b?.description ||
      a?.definitionId !== b?.definitionId ||
      a?.input?.hint !== b?.input?.hint ||
      a?.input?.attachments !== b?.input?.attachments
    ) {
      return false;
    }
  }
  return true;
}

export function readPersistedCommandCatalog(
  cacheKey: string,
): readonly CommandDescriptor[] | undefined {
  const storage = readStorage();
  if (storage === null) return undefined;
  const hit = loadEnvelope(storage).entries[cacheKey];
  return hit?.commands;
}

export function writePersistedCommandCatalog(
  cacheKey: string,
  commands: readonly CommandDescriptor[],
): void {
  const storage = readStorage();
  if (storage === null) return;
  const envelope = loadEnvelope(storage);
  envelope.entries[cacheKey] = {
    commands,
    updatedAt: Date.now(),
  };
  saveEnvelope(storage, envelope);
}
