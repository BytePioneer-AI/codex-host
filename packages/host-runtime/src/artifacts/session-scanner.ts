import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import {
  type ArtifactsStore,
  inferArtifactMediaType,
  validateWorkspaceSyncRelPath,
} from "@codexhost/mapping-store";
import {
  inferArtifactKindFromPath,
  type ArtifactImportBatchItem,
  type ArtifactImportWorkspaceBatchResult,
  type ArtifactKind,
  type ArtifactScannedSession,
  type ArtifactSessionCandidate,
} from "@codexhost/shared-contracts";

const SKIP_DIRS = new Set([
  "node_modules",
  ".git",
  ".hg",
  ".svn",
  ".venv",
  "venv",
  "__pycache__",
  "dist",
  "build",
  "out",
  "work",
  ".next",
  ".turbo",
  "coverage",
]);

const SKIP_BASENAMES = new Set([
  "package.json",
  "package-lock.json",
  "pnpm-lock.yaml",
  "yarn.lock",
  "tsconfig.json",
  "jsconfig.json",
  "cargo.toml",
  "cargo.lock",
  "pyproject.toml",
  "readme.md",
  "changelog.md",
  "contributing.md",
  "agents.md",
  "claude.md",
  "soul.md",
  "skill.md",
  "auth.json",
]);

const SENSITIVE_NAME_RE =
  /(?:ssh[-_]?key|private[-_.]?key|[-_.]private\.|secret|token|credential|password|passwd|\.env(?:\.|$)|\.(?:pem|key|p12|pfx)$)/iu;

const MAX_SCAN_FILE_BYTES = 10 * 1024 * 1024;
const MAX_FILES_PER_SESSION = 60;

export interface ScannableThreadSource {
  readonly threadId: string | null;
  readonly title: string;
  readonly harnessId: string | null;
  readonly projectPath: string;
  readonly updatedAt: string | null;
}

function isSensitiveOrExcluded(relPath: string): boolean {
  const base = path.basename(relPath).toLowerCase();
  if (base.startsWith(".")) return true;
  if (SKIP_BASENAMES.has(base)) return true;
  if (SENSITIVE_NAME_RE.test(relPath)) return true;
  return false;
}

function deriveTitleFromRelPath(relPath: string): string {
  const base = path.basename(relPath, path.extname(relPath));
  return base.replace(/[-_]+/gu, " ").trim() || path.basename(relPath);
}

function collectDeliverables(
  rootDir: string,
  boundPaths: ReadonlySet<string>,
): ArtifactSessionCandidate[] {
  let rootReal: string;
  try {
    rootReal = realpathSync(rootDir);
  } catch {
    return [];
  }

  const results: ArtifactSessionCandidate[] = [];
  const queue: string[] = [rootReal];

  while (queue.length > 0 && results.length < MAX_FILES_PER_SESSION) {
    const dir = queue.shift()!;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const entry of entries) {
      if (results.length >= MAX_FILES_PER_SESSION) break;
      if (entry.name.startsWith(".") || entry.isSymbolicLink()) continue;

      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name.toLowerCase())) {
          queue.push(abs);
        }
        continue;
      }
      if (!entry.isFile()) continue;

      const relPath = path.relative(rootReal, abs).split(path.sep).join("/");
      if (isSensitiveOrExcluded(relPath)) continue;

      const kind = inferArtifactKindFromPath(relPath);
      if (!kind) continue;

      let byteLength = 0;
      try {
        const st = lstatSync(abs);
        byteLength = st.size;
      } catch {
        continue;
      }
      if (byteLength === 0 || byteLength > MAX_SCAN_FILE_BYTES) continue;

      let bindable = false;
      try {
        validateWorkspaceSyncRelPath(relPath, kind);
        bindable = true;
      } catch {
        bindable = false;
      }

      results.push({
        relPath,
        kind,
        title: deriveTitleFromRelPath(relPath),
        byteLength,
        bindable,
        alreadyBound: boundPaths.has(relPath),
      });
    }
  }

  results.sort(
    (a, b) => Number(a.alreadyBound) - Number(b.alreadyBound) || a.relPath.localeCompare(b.relPath),
  );
  return results;
}

function listAllBoundArtifacts(store: ArtifactsStore) {
  const all: ReturnType<ArtifactsStore["list"]>["items"][number][] = [];
  let cursor: string | undefined;
  for (;;) {
    const page = store.list({ limit: 200, ...(cursor ? { cursor } : {}) });
    all.push(...page.items);
    if (!page.nextCursor) break;
    cursor = page.nextCursor;
  }
  return all;
}

/** Scan historical sessions for deliverable files eligible to be bound into Artifacts. */
export function scanHistoricalSessionDeliverables(input: {
  readonly sessions: readonly ScannableThreadSource[];
  readonly store: ArtifactsStore;
  readonly sinceDays?: number | null | undefined;
  readonly now?: () => Date;
}): { readonly sessions: ArtifactScannedSession[] } {
  const nowMs = (input.now ?? (() => new Date()))().getTime();
  const cutoffMs =
    typeof input.sinceDays === "number" && input.sinceDays > 0
      ? nowMs - input.sinceDays * 24 * 60 * 60 * 1000
      : null;

  const existingItems = listAllBoundArtifacts(input.store);
  const boundByProject = new Map<string, Set<string>>();
  for (const item of existingItems) {
    if (!item.projectPath || !item.workspaceSyncPath) continue;
    let resolvedProject = item.projectPath;
    try {
      resolvedProject = realpathSync(item.projectPath);
    } catch {
      // Keep raw projectPath if directory is unavailable.
    }
    const set = boundByProject.get(resolvedProject) ?? new Set<string>();
    set.add(item.workspaceSyncPath);
    boundByProject.set(resolvedProject, set);
  }

  const seenDirs = new Set<string>();
  const scanned: ArtifactScannedSession[] = [];

  for (const session of input.sessions) {
    if (!session.projectPath || !existsSync(session.projectPath)) continue;
    if (cutoffMs !== null && session.updatedAt) {
      const updatedMs = Date.parse(session.updatedAt);
      if (Number.isFinite(updatedMs) && updatedMs < cutoffMs) continue;
    }

    let realDir: string;
    try {
      realDir = realpathSync(session.projectPath);
    } catch {
      continue;
    }
    if (seenDirs.has(realDir)) continue;
    seenDirs.add(realDir);

    const boundPaths = boundByProject.get(realDir) ?? new Set<string>();
    const candidates = collectDeliverables(realDir, boundPaths);
    if (candidates.length === 0) continue;

    scanned.push({
      threadId: session.threadId,
      title: session.title,
      harnessId: session.harnessId,
      projectPath: realDir,
      updatedAt: session.updatedAt,
      candidates,
    });
  }

  return { sessions: scanned };
}

/** Import and optionally workspace-bind user-selected deliverables directly on the Host. */
export async function importWorkspaceBatch(input: {
  readonly items: readonly ArtifactImportBatchItem[];
  readonly store: ArtifactsStore;
  readonly emitChanged: (event: {
    readonly artifactId?: string;
    readonly threadId?: string;
  }) => void;
}): Promise<ArtifactImportWorkspaceBatchResult> {
  const imported: ArtifactImportWorkspaceBatchResult["imported"] = [];
  const skipped: ArtifactImportWorkspaceBatchResult["skipped"] = [];
  const failed: ArtifactImportWorkspaceBatchResult["failed"] = [];

  const existingItems = listAllBoundArtifacts(input.store);
  const boundKeys = new Set<string>();
  for (const item of existingItems) {
    if (item.projectPath && item.workspaceSyncPath) {
      boundKeys.add(`${item.projectPath}::${item.workspaceSyncPath}`);
    }
  }

  for (const item of input.items) {
    let realProject: string;
    try {
      realProject = realpathSync(item.projectPath);
    } catch {
      failed.push({
        projectPath: item.projectPath,
        relPath: item.relPath,
        error: "Project directory does not exist",
      });
      continue;
    }

    const dedupeKey = `${realProject}::${item.relPath}`;
    if (boundKeys.has(dedupeKey)) {
      skipped.push({
        projectPath: realProject,
        relPath: item.relPath,
        reason: "already_bound",
      });
      continue;
    }

    const absFile = path.resolve(realProject, item.relPath);
    const relCheck = path.relative(realProject, absFile);
    if (relCheck.startsWith("..") || path.isAbsolute(relCheck)) {
      failed.push({
        projectPath: realProject,
        relPath: item.relPath,
        error: "Path escapes project directory",
      });
      continue;
    }

    let bytes: Buffer;
    try {
      const realFile = realpathSync(absFile);
      const realRel = path.relative(realProject, realFile);
      if (realRel.startsWith("..") || path.isAbsolute(realRel)) {
        failed.push({
          projectPath: realProject,
          relPath: item.relPath,
          error: "Symlink escapes project directory",
        });
        continue;
      }
      bytes = readFileSync(realFile);
    } catch (error) {
      failed.push({
        projectPath: realProject,
        relPath: item.relPath,
        error: error instanceof Error ? error.message : "Failed to read file",
      });
      continue;
    }

    const kind: ArtifactKind = item.kind ?? inferArtifactKindFromPath(item.relPath) ?? "document";
    const title = item.title?.trim() || deriveTitleFromRelPath(item.relPath);
    const entryPath = path.basename(item.relPath);
    const mediaType = inferArtifactMediaType(item.relPath);

    let canBind = item.bindWorkspace !== false;
    if (canBind) {
      try {
        validateWorkspaceSyncRelPath(item.relPath, kind);
      } catch {
        canBind = false;
      }
    }

    try {
      const detail = await input.store.create({
        kind,
        title,
        entryPath,
        projectPath: realProject,
        originThreadId: item.originThreadId ?? undefined,
        workspaceSyncPath: canBind ? item.relPath : undefined,
        files: [{ path: entryPath, data: bytes, ...(mediaType ? { mediaType } : {}) }],
        authorKind: "agent",
        note: `Imported from ${item.relPath}`,
      });

      if (canBind) {
        await input.store.workspaceSync({
          artifactId: detail.artifact.id,
          action: "bind",
          relPath: item.relPath,
        });
        boundKeys.add(dedupeKey);
      }

      imported.push({
        projectPath: realProject,
        relPath: item.relPath,
        artifactId: detail.artifact.id,
        bound: canBind,
      });
      input.emitChanged({
        artifactId: detail.artifact.id,
        ...(item.originThreadId ? { threadId: item.originThreadId } : {}),
      });
    } catch (error) {
      failed.push({
        projectPath: realProject,
        relPath: item.relPath,
        error: error instanceof Error ? error.message : "Failed to create artifact",
      });
    }
  }

  return { imported, skipped, failed };
}

/** Resolve the default entry file path from an artifact kind and list of file paths. */
export function resolveDefaultEntryPathForKind(
  kind: ArtifactKind,
  filePaths: readonly string[],
): string {
  if (kind === "document") {
    if (filePaths.includes("document.md")) return "document.md";
    const matched = filePaths.find((filePath) =>
      /\.(?:md|markdown|pdf|docx|pptx)$/iu.test(filePath),
    );
    return matched ?? filePaths[0] ?? "document.md";
  }
  if (kind === "diagram") {
    for (const preferred of ["diagram.mmd", "diagram.svg", "diagram.excalidraw", "diagram.html"]) {
      if (filePaths.includes(preferred)) return preferred;
    }
    const matched = filePaths.find((filePath) =>
      /\.(?:mmd|mermaid|svg|excalidraw)$/iu.test(filePath),
    );
    return matched ?? filePaths[0] ?? "diagram.mmd";
  }
  if (kind === "web") {
    for (const preferred of ["index.html", "App.tsx", "App.jsx"]) {
      if (filePaths.includes(preferred)) return preferred;
    }
    const matched = filePaths.find((filePath) => /\.(?:html|htm|tsx|jsx)$/iu.test(filePath));
    return matched ?? filePaths[0] ?? "index.html";
  }
  if (kind === "data") {
    const matched = filePaths.find((filePath) =>
      /\.(?:csv|tsv|xlsx|xls|json|yaml|yml|toml|xml)$/iu.test(filePath),
    );
    return matched ?? filePaths[0] ?? "data.json";
  }
  const matched = filePaths.find((filePath) => /\.(?:png|jpg|jpeg|webp|gif)$/iu.test(filePath));
  return matched ?? filePaths[0] ?? "image.png";
}
