/** Pure state, filtering, search parsing, and drag-payload helpers for FilesBody workbench. */
import type {
  GitFileStatus,
  WebGitStatusResult,
  WebTurnFileSummary,
} from "@codexhost/shared-contracts";
import { childPath } from "./root.ts";
import type { LevelState } from "./store.ts";

/** Custom HTML5 drag MIME shared between FilesBody and the main conversation composer. */
export const WORKSPACE_FILE_DRAG_MIME = "application/x-codexhost-workspace-file";

export type FilesFilterMode = "all" | "changed" | "turn";

export interface WorkspaceFileDragPayload {
  readonly path: string;
  readonly relativePath: string;
  readonly kind: "file" | "directory";
  readonly workspaceRoot?: string;
  readonly sessionId?: string;
}

export interface ResolvedGitEntryPaths {
  readonly path: string;
  readonly relativePath: string;
}

export interface FilesSearchQuery {
  readonly mode: "none" | "path" | "content";
  readonly needle: string;
}

export interface GitChangedFileItem {
  readonly path: string;
  readonly status: GitFileStatus;
  readonly additions: number;
  readonly deletions: number;
  readonly staged: boolean;
  readonly unstaged: boolean;
}

export interface TurnChangedFileItem {
  readonly path: string;
  readonly relativePath: string;
  readonly added: number;
  readonly removed: number;
}

export interface FlattenedTreeEntry {
  readonly path: string;
  readonly relativePath: string;
  readonly kind: "file" | "directory";
}

export interface SearchedTreeEntry extends FlattenedTreeEntry {
  readonly referencePath: string;
}

const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/u;

/** Parse raw search input: leading `?` enters workspace content search, otherwise path filter. */
export function parseFilesSearchQuery(raw: string): FilesSearchQuery {
  const trimmedStart = raw.trimStart();
  if (trimmedStart === "") return { mode: "none", needle: "" };
  if (trimmedStart.startsWith("?")) {
    return { mode: "content", needle: trimmedStart.slice(1).trim() };
  }
  return { mode: "path", needle: trimmedStart.trim() };
}

/** Normalize separators and strip leading/trailing slashes for relative display paths. */
function normalizeSlashes(value: string): string {
  return value.replaceAll("\\", "/");
}

function lexicalNormalizePath(raw: string): string {
  const unix = normalizeSlashes(raw);
  const driveMatch = /^([A-Za-z]:)(\/|$)/u.exec(unix);
  const prefix = driveMatch ? `${driveMatch[1]!.toLowerCase()}/` : unix.startsWith("/") ? "/" : "";
  const rest = driveMatch
    ? unix.slice(driveMatch[0].length)
    : unix.startsWith("/")
      ? unix.slice(1)
      : unix;
  const parts: string[] = [];
  for (const segment of rest.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      if (parts.length > 0 && parts.at(-1) !== "..") parts.pop();
      else if (prefix === "") parts.push("..");
    } else {
      parts.push(segment);
    }
  }
  if (prefix !== "") return parts.length === 0 ? prefix : `${prefix}${parts.join("/")}`;
  return parts.length === 0 ? "." : parts.join("/");
}

/** Whether `targetPath` is lexically equal to or inside `root`. */
export function isPathWithinRoot(root: string | undefined, targetPath: string): boolean {
  if (root === undefined || root === "") return false;
  const normTarget = lexicalNormalizePath(targetPath);
  if (root === ".") {
    if (normTarget === ".") return true;
    return !(
      normTarget.startsWith("/") ||
      /^[a-z]:\//u.test(normTarget) ||
      normTarget === ".." ||
      normTarget.startsWith("../")
    );
  }
  const normRoot = lexicalNormalizePath(root);
  if (normTarget === normRoot) return true;
  if (normRoot.endsWith("/")) return normTarget.startsWith(normRoot);
  return normTarget.startsWith(`${normRoot}/`);
}

/** Compute a workspace-relative path from an absolute or already-relative entry path. */
export function relativePathFor(root: string | undefined, targetPath: string): string {
  const cleanTarget = normalizeSlashes(targetPath).replace(/\/+$/u, "");
  if (root === undefined || root === "" || root === ".") {
    return cleanTarget.replace(/^\.\//u, "");
  }
  const cleanRoot = normalizeSlashes(root).replace(/\/+$/u, "");
  if (cleanTarget === cleanRoot) return ".";
  if (cleanTarget.startsWith(`${cleanRoot}/`)) {
    return cleanTarget.slice(cleanRoot.length + 1);
  }
  return cleanTarget.replace(/^\.\//u, "");
}

/** Resolve a workspace-relative path against `root` into the path passed to `fileAddressFor`. */
export function resolvePathUnderRoot(root: string, relativePath: string): string {
  const normalized = normalizeSlashes(relativePath).replace(/^\.\//u, "");
  if (root === ".") return normalized;
  if (/^(?:\/|[A-Za-z]:\/)/u.test(normalized)) return normalized;
  return `${root.replace(/[/\\]+$/u, "")}/${normalized}`;
}

/** Align macOS `/private/tmp` or `/private/var` realpaths with non-canonical `cwd` prefixes. */
function alignSystemRootPrefix(path: string, referenceRoot: string | undefined): string {
  if (referenceRoot === undefined) return path;
  const cleanRef = normalizeSlashes(referenceRoot);
  const cleanPath = normalizeSlashes(path);
  if (
    (cleanRef === "/tmp" || cleanRef.startsWith("/tmp/")) &&
    cleanPath.startsWith("/private/tmp/")
  ) {
    return cleanPath.slice("/private".length);
  }
  if (
    (cleanRef === "/var" || cleanRef.startsWith("/var/")) &&
    cleanPath.startsWith("/private/var/")
  ) {
    return cleanPath.slice("/private".length);
  }
  return path;
}

/**
 * Resolve one Git status path (relative to `repoRoot`) into both its
 * addressable path (`path`) and its `workspaceRoot`-relative path (`relativePath`).
 */
export function resolveGitChangedEntry(
  repoRoot: string | undefined,
  workspaceRoot: string | undefined,
  gitRelativePath: string,
): ResolvedGitEntryPaths {
  const base = repoRoot ?? workspaceRoot;
  if (base === undefined) {
    const normalized = normalizeSlashes(gitRelativePath).replace(/^\.\//u, "");
    return { path: normalized, relativePath: normalized };
  }
  const alignedBase = alignSystemRootPrefix(base, workspaceRoot);
  const absPath = resolvePathUnderRoot(alignedBase, gitRelativePath);
  const relativePath =
    workspaceRoot === undefined ? absPath : relativePathFor(workspaceRoot, absPath);
  return { path: absPath, relativePath };
}

/** Serialize one workspace file or directory drag payload into JSON. */
export function serializeWorkspaceFileDrag(payload: WorkspaceFileDragPayload): string {
  return JSON.stringify({
    path: payload.path,
    relativePath: payload.relativePath,
    kind: payload.kind,
    ...(payload.workspaceRoot === undefined ? {} : { workspaceRoot: payload.workspaceRoot }),
    ...(payload.sessionId === undefined ? {} : { sessionId: payload.sessionId }),
  });
}

/** Parse and validate one workspace file drag payload; returns undefined if malformed. */
export function parseWorkspaceFileDrag(raw: string): WorkspaceFileDragPayload | undefined {
  if (raw === "") return undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null) return undefined;
    const candidate = parsed as Record<string, unknown>;
    const path = typeof candidate.path === "string" ? candidate.path : "";
    const relativePath = typeof candidate.relativePath === "string" ? candidate.relativePath : "";
    const kind = candidate.kind;
    if (
      path.trim() === "" ||
      relativePath.trim() === "" ||
      CONTROL_CHARS_RE.test(path) ||
      CONTROL_CHARS_RE.test(relativePath) ||
      (kind !== "file" && kind !== "directory")
    ) {
      return undefined;
    }
    const workspaceRoot =
      typeof candidate.workspaceRoot === "string" &&
      candidate.workspaceRoot.trim() !== "" &&
      !CONTROL_CHARS_RE.test(candidate.workspaceRoot)
        ? candidate.workspaceRoot
        : undefined;
    const sessionId =
      typeof candidate.sessionId === "string" &&
      candidate.sessionId.trim() !== "" &&
      !CONTROL_CHARS_RE.test(candidate.sessionId)
        ? candidate.sessionId
        : undefined;
    return {
      path,
      relativePath,
      kind,
      ...(workspaceRoot === undefined ? {} : { workspaceRoot }),
      ...(sessionId === undefined ? {} : { sessionId }),
    };
  } catch {
    return undefined;
  }
}

const STATUS_PRIORITY: Readonly<Record<GitFileStatus, number>> = {
  conflicted: 0,
  deleted: 1,
  modified: 2,
  renamed: 3,
  copied: 4,
  added: 5,
  untracked: 6,
};

/** Merge conflicted, staged, and unstaged Git entries into one deduplicated, sorted list. */
export function normalizeGitChangedFiles(
  status: WebGitStatusResult | undefined,
): GitChangedFileItem[] {
  if (status === undefined || !status.isGitRepo) return [];
  const byPath = new Map<string, GitChangedFileItem>();
  const upsert = (
    entry: WebGitStatusResult["staged"][number],
    bucket: "conflicted" | "staged" | "unstaged",
  ): void => {
    const path = normalizeSlashes(entry.path).replace(/^\.\//u, "");
    const existing = byPath.get(path);
    const additions = entry.additions ?? 0;
    const deletions = entry.deletions ?? 0;
    if (existing === undefined) {
      byPath.set(path, {
        path,
        status: bucket === "conflicted" ? "conflicted" : entry.status,
        additions,
        deletions,
        staged: bucket === "staged",
        unstaged: bucket === "unstaged" || bucket === "conflicted",
      });
      return;
    }
    const nextStatus =
      bucket === "conflicted"
        ? "conflicted"
        : STATUS_PRIORITY[entry.status] < STATUS_PRIORITY[existing.status]
          ? entry.status
          : existing.status;
    byPath.set(path, {
      path,
      status: nextStatus,
      additions: existing.additions + additions,
      deletions: existing.deletions + deletions,
      staged: existing.staged || bucket === "staged",
      unstaged: existing.unstaged || bucket === "unstaged" || bucket === "conflicted",
    });
  };
  for (const entry of status.conflicted) upsert(entry, "conflicted");
  for (const entry of status.staged) upsert(entry, "staged");
  for (const entry of status.unstaged) upsert(entry, "unstaged");
  return [...byPath.values()].sort((left, right) => left.path.localeCompare(right.path));
}

/** Short single-letter indicator for one Git file status. */
export function gitStatusShortLabel(status: GitFileStatus): string {
  switch (status) {
    case "added":
      return "A";
    case "modified":
      return "M";
    case "deleted":
      return "D";
    case "renamed":
      return "R";
    case "copied":
      return "C";
    case "untracked":
      return "U";
    case "conflicted":
      return "!";
  }
}

/** Extract the latest turn's changed files from the `codexhostTurnChanges` session projection. */
export function extractLatestTurnChangedFiles(
  turnChanges: Readonly<Record<string, readonly WebTurnFileSummary[]>> | undefined,
  root?: string,
): TurnChangedFileItem[] {
  if (turnChanges === undefined) return [];
  let latestKey: string | undefined;
  let latestTurn = -Infinity;
  for (const key of Object.keys(turnChanges)) {
    const parsed = Number(key);
    if (!Number.isFinite(parsed)) continue;
    if (parsed > latestTurn) {
      latestTurn = parsed;
      latestKey = key;
    }
  }
  if (latestKey === undefined) return [];
  const entries = turnChanges[latestKey];
  if (!Array.isArray(entries) || entries.length === 0) return [];
  const byPath = new Map<string, TurnChangedFileItem>();
  for (const entry of entries) {
    if (typeof entry?.path !== "string" || entry.path.trim() === "") continue;
    const relativePath = relativePathFor(root, entry.path);
    byPath.set(relativePath, {
      path: entry.path,
      relativePath,
      added: Math.max(0, entry.added ?? 0),
      removed: Math.max(0, entry.removed ?? 0),
    });
  }
  return [...byPath.values()];
}

/** Score a path against a case-insensitive fuzzy needle; returns undefined when not matched. */
export function fuzzyMatchPath(path: string, rawNeedle: string): number | undefined {
  const needle = normalizeSlashes(rawNeedle).trim().toLowerCase();
  if (needle === "") return 0;
  const target = normalizeSlashes(path).toLowerCase();
  const base = target.slice(target.lastIndexOf("/") + 1);
  if (base === needle) return 1_000;
  if (base.startsWith(needle)) return 900;
  if (base.includes(needle)) return 700;
  if (target.includes(needle)) return 500;
  let cursor = 0;
  let gaps = 0;
  for (const ch of needle) {
    const found = target.indexOf(ch, cursor);
    if (found < 0) return undefined;
    gaps += found - cursor;
    cursor = found + 1;
  }
  return Math.max(1, 300 - gaps);
}

/** Filter and rank items by fuzzy path match. */
export function filterItemsByPath<T>(
  items: readonly T[],
  getPath: (item: T) => string,
  needle: string,
): T[] {
  if (needle.trim() === "") return [...items];
  const scored: { item: T; path: string; score: number }[] = [];
  for (const item of items) {
    const path = getPath(item);
    const score = fuzzyMatchPath(path, needle);
    if (score !== undefined) scored.push({ item, path, score });
  }
  scored.sort(
    (left, right) =>
      right.score - left.score ||
      left.path.length - right.path.length ||
      left.path.localeCompare(right.path),
  );
  return scored.map((entry) => entry.item);
}

/** Flatten all currently loaded directory levels for local fallback filtering. */
export function flattenLoadedTreeEntries(
  root: string,
  levels: Readonly<Record<string, LevelState>>,
): FlattenedTreeEntry[] {
  const seen = new Set<string>();
  const results: FlattenedTreeEntry[] = [];
  for (const [parent, level] of Object.entries(levels)) {
    if (level.kind !== "ready") continue;
    for (const entry of level.level.entries) {
      if (entry.type !== "file" && entry.type !== "directory") continue;
      const path = childPath(parent, entry.name);
      if (seen.has(path)) continue;
      seen.add(path);
      results.push({
        path,
        relativePath: relativePathFor(root, path),
        kind: entry.type,
      });
    }
  }
  return results;
}

/**
 * Filter loaded tree entries relative to `searchRoot` for display while computing
 * `referencePath` relative to `workspaceRoot` so outside-workspace drags insert full paths.
 */
export function searchLoadedTreeEntries(
  searchRoot: string,
  workspaceRoot: string | undefined,
  levels: Readonly<Record<string, LevelState>>,
  needle: string,
): SearchedTreeEntry[] {
  return filterItemsByPath(
    flattenLoadedTreeEntries(searchRoot, levels),
    (item) => item.relativePath,
    needle,
  ).map((item) => ({
    ...item,
    referencePath: relativePathFor(workspaceRoot, item.path),
  }));
}

/** Normalize separators and trailing slashes for deduplicating multi-root paths. */
export function rootCompareKey(raw: string): string {
  const clean = normalizeSlashes(raw).replace(/\/+$/u, "");
  return clean === "" ? "/" : clean;
}

/** Compact basename label for a workspace directory pill or multi-root section header. */
export function compactWorkspaceLabel(rootPath: string, remoteDisplayName?: string): string {
  if (rootPath === "." && remoteDisplayName?.trim()) return remoteDisplayName.trim();
  const clean = normalizeSlashes(rootPath).replace(/\/+$/u, "");
  const slash = clean.lastIndexOf("/");
  const leaf = slash >= 0 ? clean.slice(slash + 1) : clean;
  if (leaf !== "") return leaf;
  return remoteDisplayName?.trim() || rootPath;
}

/** Merge `cwd` and workspace `rootPaths` into a deduplicated ordered root list. */
export function deduplicateSessionRoots(
  cwd: string | undefined,
  workspaceRootPaths: readonly string[],
): readonly string[] {
  if (cwd === undefined) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  const add = (candidate: string): void => {
    if (!candidate) return;
    const key = rootCompareKey(candidate);
    if (seen.has(key)) return;
    seen.add(key);
    out.push(candidate);
  };
  add(cwd);
  for (const candidate of workspaceRootPaths) add(candidate);
  return out;
}

/** Format a multi-root file path concisely as `<folderName>/...` for flat result lists. */
export function displayPathAcrossRoots(
  absPath: string,
  fallbackRelative: string,
  roots: readonly string[],
): string {
  if (roots.length < 2) return fallbackRelative;
  const cleanTarget = normalizeSlashes(absPath).replace(/\/+$/u, "");
  for (let i = 0; i < roots.length; i += 1) {
    const root = roots[i]!;
    const cleanRoot = normalizeSlashes(root).replace(/\/+$/u, "");
    if (cleanTarget === cleanRoot) return compactWorkspaceLabel(root);
    if (cleanTarget.startsWith(`${cleanRoot}/`)) {
      const inner = cleanTarget.slice(cleanRoot.length + 1);
      return i === 0 ? inner : `${compactWorkspaceLabel(root)}/${inner}`;
    }
  }
  return fallbackRelative;
}
