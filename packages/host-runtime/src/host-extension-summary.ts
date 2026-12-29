import { mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { hostExtensionTargets, tryCompareExtensionVersions } from "@codexhost/shared-contracts";

export const EXTENSIONS_SUMMARY_RELATIVE_PATH = "cache/extensions-summary.md";
const MAX_SUMMARY_CHARS = 160;

type LocalizedText = string | { readonly en?: string; readonly "zh-CN"?: string };

export interface SummaryExtension {
  readonly id: string;
  readonly name?: LocalizedText | undefined;
  readonly description?: LocalizedText | undefined;
  readonly categories?: readonly string[] | undefined;
  readonly targets?: readonly string[] | undefined;
  readonly version?: string | undefined;
}

export type SummaryStatus = "not-installed" | "enabled" | "installed-disabled" | "update-available";

function pickText(value: LocalizedText | undefined, fallback: string): string {
  if (typeof value === "string") return value.trim() || fallback;
  if (!value) return fallback;
  return (value["zh-CN"] || value.en || fallback).trim() || fallback;
}

function compact(text: string, max = MAX_SUMMARY_CHARS): string {
  const cleaned = text
    .replace(/!\[[^\]]*\]\([^)]*\)/gu, "")
    .replace(/\[([^\]]+)\]\([^)]*\)/gu, "$1")
    .replace(/\[([^\]]+)\]\[[^\]]*\]/gu, "$1")
    .replace(/^\s*\[[^\]]+\]:\s*\S+.*$/gmu, "")
    .replace(/<https?:\/\/[^>]*>/giu, "")
    .replace(/https?:\/\/[^\s)>\]]+/giu, "")
    .replace(/[\r\n\t|]+/gu, " ")
    .replace(/\s{2,}/gu, " ")
    .trim();
  return cleaned.length > max ? `${cleaned.slice(0, max - 1).trimEnd()}…` : cleaned;
}

export function extensionSummaryStatus(
  installed: SummaryExtension | undefined,
  catalog: SummaryExtension | undefined,
  enabledIds: ReadonlySet<string>,
): SummaryStatus {
  if (!installed) return "not-installed";
  const cmp =
    catalog?.version && installed.version
      ? tryCompareExtensionVersions(catalog.version, installed.version)
      : null;
  if (cmp !== null && cmp > 0) return "update-available";
  return enabledIds.has(installed.id) ? "enabled" : "installed-disabled";
}

export function buildExtensionsSummaryMarkdown({
  catalog,
  installed,
  enabled,
  generatedAt,
}: {
  catalog: readonly SummaryExtension[];
  installed: ReadonlyMap<string, SummaryExtension>;
  enabled: ReadonlySet<string>;
  generatedAt: string;
}): string {
  const byId = new Map(catalog.map((entry) => [entry.id, entry]));
  const ids = [...new Set([...byId.keys(), ...installed.keys()])].sort();
  const lines = [
    "# Extensions summary (read-only)",
    "",
    `> Generated: ${generatedAt} | Total: ${ids.length}`,
    "> Status: not-installed | enabled | installed-disabled | update-available",
    "> Use this list to recommend extensions; installation remains a manual user action.",
    "",
  ];
  for (const id of ids) {
    const item = byId.get(id) ?? installed.get(id);
    const name = compact(pickText(item?.name, id), 80);
    const description = compact(pickText(item?.description, ""));
    const categories =
      (byId.get(id)?.categories ?? installed.get(id)?.categories ?? []).join(", ") || "-";
    const platforms = (byId.get(id)?.targets ?? installed.get(id)?.targets ?? []).join(", ") || "-";
    const status = extensionSummaryStatus(installed.get(id), byId.get(id), enabled);
    lines.push(
      `- **${name}** (${id}) | categories: ${categories} | platforms: ${platforms} | status: ${status} | ${description}`,
    );
  }
  if (ids.length === 0) lines.push("- (none)");
  return `${lines.join("\n")}\n`;
}

export async function atomicWriteSummary(file: string, content: string): Promise<void> {
  await mkdir(dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`;
  try {
    await writeFile(temp, content, "utf8");
    await rename(temp, file);
  } catch (error) {
    await rm(temp, { force: true }).catch(() => undefined);
    throw error;
  }
}

async function readJsonFile(file: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(file, "utf8"));
  } catch {
    return undefined;
  }
}

async function readEnabledIds(dataDir: string): Promise<Set<string>> {
  const raw = await readJsonFile(join(dataDir, "host-extensions", "enabled.json"));
  const enabled = (raw as { enabled?: unknown } | undefined)?.enabled;
  return new Set(
    Array.isArray(enabled) ? enabled.filter((id): id is string => typeof id === "string") : [],
  );
}

async function readInstalledSummaries(dataDir: string): Promise<Map<string, SummaryExtension>> {
  const installed = new Map<string, SummaryExtension>();
  const root = join(dataDir, "host-extensions");
  let entries: string[];
  try {
    entries = await readdir(root, { withFileTypes: true }).then((rows) =>
      rows.filter((row) => row.isDirectory()).map((row) => row.name),
    );
  } catch {
    return installed;
  }
  for (const id of entries) {
    try {
      const pointer = (await readJsonFile(join(root, id, "active.json"))) as
        { generation?: unknown } | undefined;
      const generation = typeof pointer?.generation === "string" ? pointer.generation : undefined;
      if (!generation) continue;
      const manifest = (await readJsonFile(join(root, id, generation, "manifest.json"))) as
        | {
            name?: LocalizedText;
            description?: LocalizedText;
            categories?: string[];
            version?: string;
            page?: unknown;
            widget?: unknown;
            desktop?: unknown;
            web?: unknown;
            backend?: unknown;
          }
        | undefined;
      if (!manifest || manifest.version === undefined) continue;
      installed.set(id, {
        id,
        ...(manifest.name !== undefined ? { name: manifest.name } : {}),
        ...(manifest.description !== undefined ? { description: manifest.description } : {}),
        ...(manifest.categories !== undefined ? { categories: manifest.categories } : {}),
        targets: hostExtensionTargets(
          manifest as unknown as Parameters<typeof hostExtensionTargets>[0],
        ),
        version: manifest.version,
      });
    } catch {
      // Ignore a single unreadable installation; the summary is best-effort.
    }
  }
  return installed;
}

async function readDiskCatalog(dataDir: string): Promise<SummaryExtension[]> {
  const raw = (await readJsonFile(join(dataDir, "cache", "host-extension-catalog.v2.json"))) as
    { extensions?: unknown } | undefined;
  if (!Array.isArray(raw?.extensions)) return [];
  return raw.extensions.filter(
    (entry): entry is SummaryExtension =>
      typeof entry === "object" &&
      entry !== null &&
      typeof (entry as { id?: unknown }).id === "string",
  );
}

const summaryWriteChains = new Map<string, Promise<void>>();

/** Serializes read+build+write per summary path so an older refresh cannot overwrite a newer one. */
export function enqueueSummaryWrite<T>(file: string, task: () => Promise<T>): Promise<T> {
  const previous = summaryWriteChains.get(file) ?? Promise.resolve();
  const run = previous.then(task, task);
  const marker = run.then(
    () => undefined,
    () => undefined,
  );
  summaryWriteChains.set(file, marker);
  void marker.finally(() => {
    if (summaryWriteChains.get(file) === marker) summaryWriteChains.delete(file);
  });
  return run;
}

export interface SummaryWriteHooks {
  /** Test hook: runs after content is built and before the atomic rename. */
  beforeWrite?: (() => Promise<void> | void) | undefined;
}

/**
 * Best-effort writer: never throws. Without an explicit catalog it reuses the
 * on-disk catalog cache and never triggers a network request.
 */
export async function writeExtensionsSummary(
  dataDir: string,
  catalog?: readonly SummaryExtension[],
  onError?: (error: unknown) => void,
  hooks?: SummaryWriteHooks,
): Promise<void> {
  const file = join(dataDir, EXTENSIONS_SUMMARY_RELATIVE_PATH);
  await enqueueSummaryWrite(file, async () => {
    try {
      const [enabled, installed, entries] = await Promise.all([
        readEnabledIds(dataDir),
        readInstalledSummaries(dataDir),
        catalog ? Promise.resolve(catalog) : readDiskCatalog(dataDir),
      ]);
      const content = buildExtensionsSummaryMarkdown({
        catalog: entries,
        installed,
        enabled,
        generatedAt: new Date().toISOString(),
      });
      await hooks?.beforeWrite?.();
      await atomicWriteSummary(file, content);
    } catch (error) {
      onError?.(error);
    }
  });
}
