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
  readonly mtimeNs: bigint;
  readonly size: bigint;
  readonly records: readonly ImportRecord[];
}

const importIndexCache = new Map<string, CachedImportIndex>();

function setCachedImportIndex(filePath: string, entry: CachedImportIndex): void {
  importIndexCache.delete(filePath);
  importIndexCache.set(filePath, entry);
  while (importIndexCache.size > MAX_CACHED_IMPORT_INDEXES) {
    const oldest = importIndexCache.keys().next().value;
    if (oldest === undefined) break;
    importIndexCache.delete(oldest);
  }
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
    const fileStat = await stat(filePath, { bigint: true });
    if (!fileStat.isFile() || fileStat.size > IMPORT_INDEX_MAX_BYTES_BIGINT) {
      setCachedImportIndex(filePath, {
        mtimeNs: fileStat.mtimeNs,
        size: fileStat.size,
        records: [],
      });
      return [];
    }
    const cached = importIndexCache.get(filePath);
    if (cached && cached.mtimeNs === fileStat.mtimeNs && cached.size === fileStat.size) {
      return cached.records;
    }
    const handle = await open(filePath, "r");
    try {
      const handleStat = await handle.stat({ bigint: true });
      if (!handleStat.isFile() || handleStat.size > IMPORT_INDEX_MAX_BYTES_BIGINT) {
        setCachedImportIndex(filePath, {
          mtimeNs: handleStat.mtimeNs,
          size: handleStat.size,
          records: [],
        });
        return [];
      }
      let records: ImportRecord[] = [];
      try {
        records = importRecords(JSON.parse(await handle.readFile("utf8")));
      } catch {
        records = [];
      }
      setCachedImportIndex(filePath, {
        mtimeNs: handleStat.mtimeNs,
        size: handleStat.size,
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
  const sessionFiles = new Set(records.flatMap((record) => sessionFile(record) ?? []));
  const claudeSessionIds = new Set(
    records.filter((record) => record.harnessId === "claude-code").flatMap(nativeSessionIds),
  );
  return new Map(
    imports
      .filter((entry) => isCodexhostSessionSource(entry.sourcePath, sessionFiles, claudeSessionIds))
      .map((entry) => [entry.importedThreadId, entry.importedAt]),
  );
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
