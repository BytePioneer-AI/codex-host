import { open, stat } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import type { StoredThreadSummaryV1 } from "@codexhost/mapping-store";
import type { JsonObject } from "@codexhost/protocol-core";

const IMPORT_INDEX_FILE = "external_agent_session_imports.json";
const IMPORT_INDEX_MAX_BYTES = 32 * 1024 * 1024;
const IMPORT_INDEX_MAX_BYTES_BIGINT = BigInt(IMPORT_INDEX_MAX_BYTES);
const MAX_CACHED_IMPORT_INDEXES = 64;
const CLAUDE_PROJECTS_SEGMENT = `${path.sep}.claude${path.sep}projects${path.sep}`;

/** Official Thread ID → seconds when Codex imported the Harness Native Session as that Thread. */
export type OfficialImportTimes = ReadonlyMap<string, number>;

interface ImportRecord {
  sourcePath: string;
  importedThreadId: string;
  importedAt: number;
}

interface CachedImportIndex {
  readonly ino: bigint;
  readonly size: bigint;
  readonly mtimeNs: bigint;
  readonly ctimeNs: bigint;
  readonly records: readonly ImportRecord[];
}

const importIndexCache = new Map<string, CachedImportIndex>();

function setCachedImportIndex(filePath: string, entry: CachedImportIndex): void {
  importIndexCache.delete(filePath);
  while (importIndexCache.size >= MAX_CACHED_IMPORT_INDEXES) {
    const oldest = importIndexCache.keys().next().value;
    if (oldest === undefined) break;
    importIndexCache.delete(oldest);
  }
  importIndexCache.set(filePath, entry);
}

function sourcePathKey(file: string): string {
  const normalized = path.normalize(file);
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

function importRecords(parsed: unknown): ImportRecord[] {
  if (!parsed || typeof parsed !== "object") return [];
  const records = (parsed as { records?: unknown }).records;
  if (!Array.isArray(records)) return [];
  return records.flatMap((entry: unknown) => {
    if (!entry || typeof entry !== "object") return [];
    const { source_path, imported_thread_id, imported_at } = entry as Record<string, unknown>;
    if (
      typeof source_path !== "string" ||
      typeof imported_thread_id !== "string" ||
      typeof imported_at !== "number"
    )
      return [];
    return [
      {
        sourcePath: sourcePathKey(source_path),
        importedThreadId: imported_thread_id,
        importedAt: imported_at,
      },
    ];
  });
}

/** A missing, oversized, or malformed index means "nothing known to hide". */
async function readImportIndex(codexHome: string): Promise<readonly ImportRecord[]> {
  const filePath = path.resolve(codexHome, IMPORT_INDEX_FILE);
  try {
    const current = await stat(filePath, { bigint: true });
    if (!current.isFile() || current.size > IMPORT_INDEX_MAX_BYTES_BIGINT) {
      setCachedImportIndex(filePath, {
        ino: current.ino,
        size: current.size,
        mtimeNs: current.mtimeNs,
        ctimeNs: current.ctimeNs,
        records: [],
      });
      return [];
    }
    const cached = importIndexCache.get(filePath);
    if (
      cached &&
      cached.ino === current.ino &&
      cached.size === current.size &&
      cached.mtimeNs === current.mtimeNs &&
      cached.ctimeNs === current.ctimeNs
    ) {
      importIndexCache.delete(filePath);
      importIndexCache.set(filePath, cached);
      return cached.records;
    }
    const handle = await open(filePath, "r");
    try {
      const info = await handle.stat({ bigint: true });
      if (!info.isFile() || info.size > IMPORT_INDEX_MAX_BYTES_BIGINT) {
        setCachedImportIndex(filePath, {
          ino: info.ino,
          size: info.size,
          mtimeNs: info.mtimeNs,
          ctimeNs: info.ctimeNs,
          records: [],
        });
        return [];
      }
      const raw = await handle.readFile("utf8");
      let records: ImportRecord[] = [];
      try {
        records = importRecords(JSON.parse(raw));
      } catch {
        records = [];
      }
      setCachedImportIndex(filePath, {
        ino: info.ino,
        size: info.size,
        mtimeNs: info.mtimeNs,
        ctimeNs: info.ctimeNs,
        records,
      });
      return records;
    } finally {
      await handle.close();
    }
  } catch {
    importIndexCache.delete(filePath);
    return [];
  }
}

function nativeSessionIds(record: StoredThreadSummaryV1): string[] {
  return [record.nativeSessionRef, record.importSourceRef].flatMap((ref) =>
    ref
      ? [process.platform === "win32" ? ref.nativeSessionId.toLowerCase() : ref.nativeSessionId]
      : [],
  );
}

function sessionFile(record: StoredThreadSummaryV1): string | null {
  const locator = record.nativeSessionRef?.locator;
  if (!locator || typeof locator !== "object" || Array.isArray(locator)) return null;
  const file = (locator as { sessionFile?: unknown }).sessionFile;
  return typeof file === "string" ? sourcePathKey(file) : null;
}

function isCodexhostSessionSource(
  source: string,
  sessionFiles: ReadonlySet<string>,
  claudeSessionIds: ReadonlySet<string>,
): boolean {
  if (sessionFiles.has(source)) return true;
  return (
    source.includes(CLAUDE_PROJECTS_SEGMENT) &&
    claudeSessionIds.has(path.basename(source, ".jsonl"))
  );
}

/**
 * Codex can auto-import a Harness Native Session as a second, unrelated official Thread. Find the
 * official Threads that are such imports of Sessions codexhost already lists itself.
 */
export async function readOfficialImportTimes(
  codexHome: string | undefined,
  records: readonly StoredThreadSummaryV1[],
): Promise<OfficialImportTimes> {
  const home = codexHome ?? path.join(homedir(), ".codex");
  const imports = await readImportIndex(home);
  if (imports.length === 0 || records.length === 0) return new Map();
  const sessionFiles = new Set<string>();
  const claudeSessionIds = new Set<string>();
  for (const record of records) {
    const file = sessionFile(record);
    if (file !== null) sessionFiles.add(file);
    if (record.harnessId === "claude-code") {
      for (const id of nativeSessionIds(record)) claudeSessionIds.add(id);
    }
  }
  const result = new Map<string, number>();
  for (const entry of imports) {
    if (isCodexhostSessionSource(entry.sourcePath, sessionFiles, claudeSessionIds)) {
      result.set(entry.importedThreadId, entry.importedAt);
    }
  }
  return result;
}

/**
 * True for an official import mirror nobody has touched since it was imported. A Thread continued
 * in Codex (`recencyAt` after the import) or placed in a section is the user's own and stays listed.
 */
export function isShadowedOfficialThread(
  importTimes: OfficialImportTimes | undefined,
  thread: JsonObject,
): boolean {
  const section = thread.section;
  if (
    typeof thread.id !== "string" ||
    (section &&
      typeof section === "object" &&
      !Array.isArray(section) &&
      typeof section.id === "string")
  )
    return false;
  const importedAt = importTimes?.get(thread.id);
  return (
    importedAt !== undefined &&
    typeof thread.recencyAt === "number" &&
    thread.recencyAt <= importedAt
  );
}
