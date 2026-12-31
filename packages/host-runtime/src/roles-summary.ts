import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { parse } from "yaml";
import {
  agentRoleSchema,
  roleCatalogDocumentSchema,
  roleSlugSchema,
} from "@codexhost/shared-contracts";

export const ROLES_SUMMARY_RELATIVE_PATH = "cache/roles-summary.md";
const MAX_DESCRIPTION_CHARS = 160;
const CACHE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1_000;
const FRONTMATTER_RE = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)(?:\r?\n)?/u;

type LocalizedRoleText = string | { readonly en?: string; readonly "zh-CN"?: string } | undefined;

export interface SummaryRole {
  readonly slug: string;
  readonly name?: LocalizedRoleText;
  readonly description?: LocalizedRoleText;
  readonly harnessId?: string | undefined;
  readonly recommendedHarnessId?: string | undefined;
  readonly updatedAt?: string | undefined;
}

export type RoleSummaryStatus = "未安装" | "已安装" | "可更新";

function pickText(value: LocalizedRoleText, fallback: string): string {
  if (typeof value === "string") return value.trim() || fallback;
  if (!value) return fallback;
  return (value["zh-CN"] || value.en || fallback).trim() || fallback;
}

function compact(text: string, max = MAX_DESCRIPTION_CHARS): string {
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

export function roleSummaryStatus(
  installed: SummaryRole | undefined,
  catalog: SummaryRole | undefined,
): RoleSummaryStatus {
  if (!installed) return "未安装";
  const catalogMs = catalog?.updatedAt ? Date.parse(catalog.updatedAt) : NaN;
  const installedMs = installed.updatedAt ? Date.parse(installed.updatedAt) : NaN;
  if (Number.isFinite(catalogMs) && Number.isFinite(installedMs) && catalogMs > installedMs) {
    return "可更新";
  }
  return "已安装";
}

export function buildRolesSummaryMarkdown({
  catalog,
  installed,
  generatedAt,
}: {
  catalog: readonly SummaryRole[];
  installed: readonly SummaryRole[];
  generatedAt: string;
}): string {
  const bySlug = new Map(catalog.map((entry) => [entry.slug, entry]));
  const localBySlug = new Map(installed.map((entry) => [entry.slug, entry]));
  const slugs = [...new Set([...bySlug.keys(), ...localBySlug.keys()])].sort();
  const lines = [
    "# Roles summary (read-only)",
    "",
    `> Generated: ${generatedAt} | Total: ${slugs.length}`,
    "> Status: 未安装 | 已安装 | 可更新",
    "> Use this list to recommend roles; adding roles remains a manual user action.",
    "",
  ];
  for (const slug of slugs) {
    const item = bySlug.get(slug) ?? localBySlug.get(slug);
    const name = compact(pickText(item?.name, slug), 80);
    const description = compact(pickText(item?.description, ""));
    const harness =
      bySlug.get(slug)?.recommendedHarnessId ||
      localBySlug.get(slug)?.harnessId ||
      bySlug.get(slug)?.harnessId ||
      "-";
    const status = roleSummaryStatus(localBySlug.get(slug), bySlug.get(slug));
    lines.push(
      `- **${name}** (${slug}) | harness: ${harness} | status: ${status} | ${description}`,
    );
  }
  if (slugs.length === 0) lines.push("- (none)");
  return `${lines.join("\n")}\n`;
}

export async function atomicWriteRolesSummary(file: string, content: string): Promise<void> {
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

async function readJson(file: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(file, "utf8"));
  } catch {
    return undefined;
  }
}

interface CatalogSnapshot {
  readonly fetchedAt: string;
  readonly roles: readonly SummaryRole[];
}

const lastKnownCatalog = new Map<string, CatalogSnapshot>();

async function readCatalogSnapshot(codexhostHome: string): Promise<CatalogSnapshot | undefined> {
  const cached = (await readJson(join(codexhostHome, "roles", ".catalog-cache.json"))) as
    { fetchedAt?: unknown; document?: unknown } | undefined;
  if (typeof cached?.fetchedAt !== "string") return undefined;
  const fetchedAtMs = Date.parse(cached.fetchedAt);
  if (!Number.isFinite(fetchedAtMs) || Date.now() - fetchedAtMs > CACHE_MAX_AGE_MS)
    return undefined;
  const document = roleCatalogDocumentSchema.safeParse(cached.document);
  if (!document.success) return undefined;
  return {
    fetchedAt: cached.fetchedAt,
    roles: document.data.roles.map((role) => ({
      slug: role.slug,
      name: role.name,
      description: role.description,
      ...(role.recommendedHarnessId ? { recommendedHarnessId: role.recommendedHarnessId } : {}),
      updatedAt: role.updatedAt,
    })),
  };
}

async function readInstalledRoles(codexhostHome: string): Promise<SummaryRole[]> {
  const dir = join(codexhostHome, "roles");
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const roles: SummaryRole[] = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(".md")) continue;
    const slug = roleSlugSchema.safeParse(entry.name.slice(0, -3));
    if (!slug.success) continue;
    const file = join(dir, entry.name);
    try {
      const [text, info] = await Promise.all([readFile(file, "utf8"), stat(file)]);
      const header = FRONTMATTER_RE.exec(text);
      if (!header) continue;
      const metadata: unknown = parse(header[1] ?? "");
      if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) continue;
      // Match RoleStore#parseFile: frontmatter updatedAt overrides mtime, and
      // invalid Role files must not be reported as installed.
      const parsed = agentRoleSchema.safeParse({
        updatedAt: info.mtime.toISOString(),
        ...metadata,
        slug: slug.data,
        instructions: text.slice(header[0].length),
      });
      if (!parsed.success) continue;
      roles.push({
        slug: parsed.data.slug,
        name: parsed.data.name,
        description: parsed.data.description,
        harnessId: parsed.data.harnessId,
        updatedAt: parsed.data.updatedAt,
      });
    } catch {
      // Ignore a single unreadable Role file; the summary is best-effort.
    }
  }
  return roles;
}

export interface RolesSummaryWriteHooks {
  /** Test hook: runs after content is built and before the atomic rename. */
  beforeWrite?: (() => Promise<void> | void) | undefined;
}

export function createRolesSummaryRefresher({
  codexhostHome,
  isClosed,
  onError,
}: {
  readonly codexhostHome: string;
  readonly isClosed: () => boolean;
  readonly onError: (error: unknown) => void;
}): (catalogRoles?: readonly SummaryRole[], catalogFetchedAt?: string) => Promise<void> {
  return async (catalogRoles, catalogFetchedAt) => {
    if (isClosed()) return;
    await writeRolesSummary({
      codexhostHome,
      ...(catalogRoles ? { catalogRoles, catalogFetchedAt } : {}),
      onError,
    });
  };
}

/**
 * Best-effort writer: never throws. Reads the local Role catalog cache and Role files
 * directly; never triggers a network request.
 */
export async function writeRolesSummary({
  codexhostHome,
  catalogRoles,
  catalogFetchedAt,
  installedRoles,
  onError,
  hooks,
}: {
  codexhostHome: string;
  catalogRoles?: readonly SummaryRole[];
  catalogFetchedAt?: string | undefined;
  installedRoles?: readonly SummaryRole[];
  onError?: (error: unknown) => void;
  hooks?: RolesSummaryWriteHooks;
}): Promise<void> {
  const file = join(codexhostHome, ROLES_SUMMARY_RELATIVE_PATH);
  await enqueueSummaryWrite(file, async () => {
    try {
      const [diskSnapshot, installed] = await Promise.all([
        catalogRoles ? Promise.resolve(undefined) : readCatalogSnapshot(codexhostHome),
        installedRoles ? Promise.resolve(installedRoles) : readInstalledRoles(codexhostHome),
      ]);
      const memorySnapshot = lastKnownCatalog.get(codexhostHome);
      const explicitSnapshot: CatalogSnapshot | undefined = catalogRoles
        ? { fetchedAt: catalogFetchedAt ?? new Date().toISOString(), roles: catalogRoles }
        : undefined;
      const newerDisk =
        diskSnapshot && memorySnapshot
          ? Date.parse(diskSnapshot.fetchedAt) >= Date.parse(memorySnapshot.fetchedAt)
          : Boolean(diskSnapshot);
      const chosen =
        explicitSnapshot ?? (newerDisk ? diskSnapshot : (memorySnapshot ?? diskSnapshot));
      if (chosen) lastKnownCatalog.set(codexhostHome, chosen);
      const content = buildRolesSummaryMarkdown({
        catalog: chosen?.roles ?? [],
        installed,
        generatedAt: new Date().toISOString(),
      });
      await hooks?.beforeWrite?.();
      await atomicWriteRolesSummary(file, content);
    } catch (error) {
      onError?.(error);
    }
  });
}
