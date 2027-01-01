import { createHash, randomUUID } from "node:crypto";
import {
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";

import {
  ARTIFACT_DISK_FILE_MAX_BYTES,
  ARTIFACT_ERROR_CODES,
  artifactWorkspaceSyncParamsSchema,
  isBinaryArtifactPath,
  normalizeArtifactRelPath,
  type ArtifactDetail,
  type ArtifactKind,
  type ArtifactWorkspaceSyncParams,
  type ArtifactWorkspaceSyncResult,
  type ArtifactWorkspaceSyncState,
} from "@codexhost/shared-contracts";

import type { ArtifactCasStore } from "./cas.js";
import { looksBinaryBuffer } from "./diff.js";
import {
  ArtifactsStoreError,
  type ArtifactRow,
  type RestoreArtifactVersionInput,
  type UpdateArtifactInput,
} from "./helpers.js";

export interface WorkspaceSyncStoreContext {
  readonly db: DatabaseSync;
  readonly cas: ArtifactCasStore;
  readonly now: () => Date;
  readonly getDetail: (artifactId: string) => ArtifactDetail;
  readonly updateArtifact: (input: UpdateArtifactInput) => Promise<ArtifactDetail>;
  readonly restoreVersion: (input: RestoreArtifactVersionInput) => Promise<ArtifactDetail>;
}

const WORKSPACE_SYNC_EXTENSION_BY_KIND: Readonly<Record<ArtifactKind, RegExp>> = {
  document: /\.(?:md|markdown|pdf|docx|pptx)$/iu,
  diagram: /\.(?:mmd|mermaid|svg|excalidraw)$/iu,
  web: /\.(?:html|htm|jsx|tsx)$/iu,
  data: /\.(?:csv|tsv|xlsx|xls|json|yaml|yml|toml|xml)$/iu,
  image: /\.(?:png|jpg|jpeg|webp|gif)$/iu,
};

const WORKSPACE_SYNC_EXTENSIONS_LABEL_BY_KIND: Readonly<Record<ArtifactKind, string>> = {
  document: ".md/.markdown/.pdf/.docx/.pptx",
  diagram: ".mmd/.mermaid/.svg/.excalidraw",
  web: ".html/.htm/.jsx/.tsx",
  data: ".csv/.tsv/.xlsx/.xls/.json/.yaml/.yml/.toml/.xml",
  image: ".png/.jpg/.jpeg/.webp/.gif",
};

const WORKSPACE_SYNC_FORMAT_FAMILY: Readonly<Record<string, string>> = {
  md: "markdown",
  markdown: "markdown",
  pdf: "pdf",
  docx: "docx",
  pptx: "pptx",
  mmd: "mermaid",
  mermaid: "mermaid",
  svg: "svg",
  excalidraw: "excalidraw",
  html: "html",
  htm: "html",
  jsx: "jsx",
  tsx: "tsx",
  csv: "csv",
  tsv: "tsv",
  xlsx: "xlsx",
  xls: "xls",
  json: "json",
  yaml: "yaml",
  yml: "yaml",
  toml: "toml",
  xml: "xml",
  png: "png",
  jpg: "jpeg",
  jpeg: "jpeg",
  webp: "webp",
  gif: "gif",
};

function workspaceFormatFamily(filePath: string): string | null {
  const lower = filePath.toLowerCase();
  if (lower.endsWith(".excalidraw.json")) return "excalidraw";
  const dot = lower.lastIndexOf(".");
  if (dot < 0 || dot === lower.length - 1) return null;
  const ext = lower.slice(dot + 1);
  return WORKSPACE_SYNC_FORMAT_FAMILY[ext] ?? ext;
}

function sha256Hex(buffer: Buffer): string {
  return createHash("sha256").update(buffer).digest("hex");
}

function isWithinRoot(candidateRealPath: string, rootRealPath: string): boolean {
  const rel = path.relative(rootRealPath, candidateRealPath);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function isEnoent(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === "ENOENT"
  );
}

export function validateWorkspaceSyncRelPath(
  rawRelPath: string,
  kind: ArtifactKind = "document",
  entryPath?: string,
): string {
  const normalized = normalizeArtifactRelPath(rawRelPath);
  const extensionRe = WORKSPACE_SYNC_EXTENSION_BY_KIND[kind];
  const allowedLabel = WORKSPACE_SYNC_EXTENSIONS_LABEL_BY_KIND[kind];
  if (normalized === null || !extensionRe.test(normalized)) {
    throw new ArtifactsStoreError(
      ARTIFACT_ERROR_CODES.WORKSPACE_SYNC_FORBIDDEN_PATH,
      `Workspace sync path for ${kind} artifact must be a relative non-hidden ${allowedLabel} file: "${rawRelPath}"`,
      { relPath: rawRelPath, kind },
    );
  }
  if (entryPath) {
    const entryFamily = workspaceFormatFamily(entryPath);
    const targetFamily = workspaceFormatFamily(normalized);
    if (entryFamily !== null && targetFamily !== null && entryFamily !== targetFamily) {
      throw new ArtifactsStoreError(
        ARTIFACT_ERROR_CODES.WORKSPACE_SYNC_FORBIDDEN_PATH,
        `Workspace sync path "${rawRelPath}" (${targetFamily}) is incompatible with artifact entry "${entryPath}" (${entryFamily})`,
        { relPath: rawRelPath, entryPath, kind },
      );
    }
  }
  return normalized;
}

interface ResolvedWorkspaceTarget {
  readonly relPath: string;
  readonly projectRootReal: string;
  readonly absPath: string;
  readonly diskExists: boolean;
}

export function resolveContainedWorkspaceTarget(
  projectPath: string,
  rawRelPath: string,
  kind: ArtifactKind = "document",
  entryPath?: string,
): ResolvedWorkspaceTarget {
  const relPath = validateWorkspaceSyncRelPath(rawRelPath, kind, entryPath);

  if (!path.isAbsolute(projectPath)) {
    throw new ArtifactsStoreError(
      ARTIFACT_ERROR_CODES.WORKSPACE_SYNC_FORBIDDEN_PATH,
      `Artifact project directory must be an absolute path: "${projectPath}"`,
      { projectPath },
    );
  }

  let projectRootReal: string;
  try {
    projectRootReal = realpathSync(projectPath);
    if (
      !statSync(projectRootReal).isDirectory() ||
      path.dirname(projectRootReal) === projectRootReal
    ) {
      throw new Error("not a valid project directory");
    }
  } catch {
    throw new ArtifactsStoreError(
      ARTIFACT_ERROR_CODES.WORKSPACE_SYNC_FORBIDDEN_PATH,
      `Artifact project directory does not exist or is inaccessible: "${projectPath}"`,
      { projectPath },
    );
  }

  const segments = relPath.split("/");
  let current = projectRootReal;
  for (let i = 0; i < segments.length - 1; i += 1) {
    const next = path.join(current, segments[i]!);
    let exists = false;
    try {
      lstatSync(next);
      exists = true;
    } catch (error) {
      if (!isEnoent(error)) {
        throw new ArtifactsStoreError(
          ARTIFACT_ERROR_CODES.WORKSPACE_SYNC_FORBIDDEN_PATH,
          `Cannot inspect workspace directory component "${segments[i]}"`,
          { relPath },
        );
      }
    }
    if (!exists) break;
    let nextReal: string;
    try {
      nextReal = realpathSync(next);
    } catch {
      throw new ArtifactsStoreError(
        ARTIFACT_ERROR_CODES.WORKSPACE_SYNC_FORBIDDEN_PATH,
        `Workspace directory component "${segments[i]}" is an invalid symlink`,
        { relPath },
      );
    }
    if (!isWithinRoot(nextReal, projectRootReal) || !statSync(nextReal).isDirectory()) {
      throw new ArtifactsStoreError(
        ARTIFACT_ERROR_CODES.WORKSPACE_SYNC_FORBIDDEN_PATH,
        `Workspace sync path "${relPath}" escapes project root`,
        { relPath },
      );
    }
    current = nextReal;
  }

  const absPath = path.resolve(projectRootReal, relPath);
  if (!isWithinRoot(absPath, projectRootReal)) {
    throw new ArtifactsStoreError(
      ARTIFACT_ERROR_CODES.WORKSPACE_SYNC_FORBIDDEN_PATH,
      `Workspace sync path "${relPath}" escapes project root`,
      { relPath },
    );
  }

  let diskExists = false;
  try {
    lstatSync(absPath);
    diskExists = true;
  } catch (error) {
    if (!isEnoent(error)) {
      throw new ArtifactsStoreError(
        ARTIFACT_ERROR_CODES.WORKSPACE_SYNC_FORBIDDEN_PATH,
        `Cannot inspect workspace file "${relPath}"`,
        { relPath },
      );
    }
  }

  if (diskExists) {
    let targetReal: string;
    try {
      targetReal = realpathSync(absPath);
    } catch {
      throw new ArtifactsStoreError(
        ARTIFACT_ERROR_CODES.WORKSPACE_SYNC_FORBIDDEN_PATH,
        `Workspace sync target "${relPath}" is a dangling or invalid symlink`,
        { relPath },
      );
    }
    if (!isWithinRoot(targetReal, projectRootReal)) {
      throw new ArtifactsStoreError(
        ARTIFACT_ERROR_CODES.WORKSPACE_SYNC_FORBIDDEN_PATH,
        `Workspace sync target "${relPath}" points outside project root`,
        { relPath },
      );
    }
    if (!statSync(targetReal).isFile()) {
      throw new ArtifactsStoreError(
        ARTIFACT_ERROR_CODES.WORKSPACE_SYNC_FORBIDDEN_PATH,
        `Workspace sync target "${relPath}" is not a regular file`,
        { relPath },
      );
    }
  }

  return { relPath, projectRootReal, absPath, diskExists };
}

function readDiskFileBounded(target: ResolvedWorkspaceTarget): Buffer | null {
  if (!target.diskExists) return null;
  const info = statSync(target.absPath);
  if (info.size > ARTIFACT_DISK_FILE_MAX_BYTES) {
    throw new ArtifactsStoreError(
      ARTIFACT_ERROR_CODES.TOO_LARGE,
      `Workspace file "${target.relPath}" exceeds ${ARTIFACT_DISK_FILE_MAX_BYTES} bytes`,
      { relPath: target.relPath, byteLength: info.size, maxBytes: ARTIFACT_DISK_FILE_MAX_BYTES },
    );
  }
  const buf = readFileSync(target.absPath);
  if (buf.byteLength > ARTIFACT_DISK_FILE_MAX_BYTES) {
    throw new ArtifactsStoreError(
      ARTIFACT_ERROR_CODES.TOO_LARGE,
      `Workspace file "${target.relPath}" exceeds ${ARTIFACT_DISK_FILE_MAX_BYTES} bytes`,
      {
        relPath: target.relPath,
        byteLength: buf.byteLength,
        maxBytes: ARTIFACT_DISK_FILE_MAX_BYTES,
      },
    );
  }
  return buf;
}

function writeDiskFileAtomic(target: ResolvedWorkspaceTarget, data: Buffer): void {
  const parentDir = path.dirname(target.absPath);
  mkdirSync(parentDir, { recursive: true });
  const parentReal = realpathSync(parentDir);
  if (!isWithinRoot(parentReal, target.projectRootReal)) {
    throw new ArtifactsStoreError(
      ARTIFACT_ERROR_CODES.WORKSPACE_SYNC_FORBIDDEN_PATH,
      `Workspace sync target parent escapes project root`,
      { relPath: target.relPath },
    );
  }
  const tempPath = path.join(parentReal, `.${path.basename(target.absPath)}.${randomUUID()}.tmp`);
  try {
    writeFileSync(tempPath, data);
    renameSync(tempPath, path.join(parentReal, path.basename(target.absPath)));
  } catch (error) {
    try {
      rmSync(tempPath, { force: true });
    } catch {
      // Ignore cleanup failure.
    }
    throw error;
  }
}

export function computeWorkspaceSyncState(input: {
  readonly boundPath: string | null;
  readonly diskExists: boolean;
  readonly artifactSha256: string | null;
  readonly diskSha256: string | null;
  readonly lastSyncedSha256: string | null;
}): ArtifactWorkspaceSyncState {
  if (input.boundPath === null) return "unbound";
  if (!input.diskExists || input.diskSha256 === null) return "missing";
  if (input.artifactSha256 !== null && input.artifactSha256 === input.diskSha256) {
    return "synced";
  }
  if (
    input.lastSyncedSha256 !== null &&
    input.artifactSha256 === input.lastSyncedSha256 &&
    input.diskSha256 !== input.lastSyncedSha256
  ) {
    return "disk_ahead";
  }
  if (
    input.lastSyncedSha256 !== null &&
    input.diskSha256 === input.lastSyncedSha256 &&
    input.artifactSha256 !== input.lastSyncedSha256
  ) {
    return "artifact_ahead";
  }
  return "diverged";
}

function workspaceRoot(artifact: ArtifactRow): string | null {
  return artifact.workspace_root ?? artifact.project_path;
}

function selectArtifactForSync(db: DatabaseSync, artifactId: string) {
  const artifact = db.prepare("SELECT * FROM artifacts WHERE id = ?").get(artifactId) as
    ArtifactRow | undefined;
  if (!artifact) {
    throw new ArtifactsStoreError(
      ARTIFACT_ERROR_CODES.NOT_FOUND,
      `Artifact not found: ${artifactId}`,
    );
  }
  if (artifact.deleted_at !== null) {
    throw new ArtifactsStoreError(
      ARTIFACT_ERROR_CODES.DELETED,
      `Cannot sync deleted artifact: ${artifactId}`,
    );
  }
  const projectPath = workspaceRoot(artifact);
  if (!projectPath) {
    throw new ArtifactsStoreError(
      ARTIFACT_ERROR_CODES.WORKSPACE_SYNC_FORBIDDEN_PATH,
      `Artifact ${artifactId} has no projectPath for workspace sync`,
    );
  }
  return { artifact, projectPath };
}

function selectEntrySha256(db: DatabaseSync, artifact: ArtifactRow): string {
  const row = db
    .prepare(
      `SELECT sha256 FROM artifact_version_files
       WHERE artifact_id = ? AND version = ? AND rel_path = ?`,
    )
    .get(artifact.id, artifact.head_version, artifact.entry_path) as
    { readonly sha256: string } | undefined;
  if (!row) {
    throw new ArtifactsStoreError(
      ARTIFACT_ERROR_CODES.NOT_FOUND,
      `Entry file "${artifact.entry_path}" not found for artifact ${artifact.id} v${artifact.head_version}`,
    );
  }
  return row.sha256;
}

async function recordBinding(
  ctx: WorkspaceSyncStoreContext,
  artifact: ArtifactRow,
  target: ResolvedWorkspaceTarget,
  syncedSha256: string | null,
): Promise<ArtifactDetail> {
  ctx.db
    .prepare(
      `UPDATE artifacts
       SET workspace_sync_path = ?, workspace_sync_sha256 = ?, updated_at = ?
       WHERE id = ?`,
    )
    .run(target.relPath, syncedSha256, ctx.now().toISOString(), artifact.id);
  const detail = ctx.getDetail(artifact.id);
  if (syncedSha256) await ctx.cas.shareWorkspaceSnapshot(syncedSha256, target.absPath);
  return detail;
}

export async function runArtifactWorkspaceSync(
  ctx: WorkspaceSyncStoreContext,
  params: ArtifactWorkspaceSyncParams,
): Promise<ArtifactWorkspaceSyncResult> {
  const parsed = artifactWorkspaceSyncParamsSchema.parse(params);
  const { artifact, projectPath } = selectArtifactForSync(ctx.db, parsed.artifactId);
  const artifactSha256 = selectEntrySha256(ctx.db, artifact);

  if (parsed.action === "unbind") {
    const nowIso = ctx.now().toISOString();
    ctx.db
      .prepare(
        `UPDATE artifacts
         SET workspace_sync_path = NULL, workspace_sync_sha256 = NULL, updated_at = ?
         WHERE id = ?`,
      )
      .run(nowIso, artifact.id);
    return {
      artifactId: artifact.id,
      boundPath: null,
      state: "unbound",
      headVersion: artifact.head_version,
      artifactSha256,
      diskSha256: null,
      lastSyncedSha256: null,
      diskExists: false,
      detail: ctx.getDetail(artifact.id),
    };
  }

  if (parsed.action === "bind") {
    if (!parsed.relPath) {
      throw new ArtifactsStoreError(
        ARTIFACT_ERROR_CODES.WORKSPACE_SYNC_FORBIDDEN_PATH,
        "Workspace sync bind requires relPath",
      );
    }
    const target = resolveContainedWorkspaceTarget(
      projectPath,
      parsed.relPath,
      artifact.kind,
      artifact.entry_path,
    );
    const diskBuf = readDiskFileBounded(target);
    const diskSha256 = diskBuf ? sha256Hex(diskBuf) : null;
    const lastSyncedSha256 =
      diskSha256 !== null && diskSha256 === artifactSha256 ? artifactSha256 : null;
    const detail = await recordBinding(ctx, artifact, target, lastSyncedSha256);
    const state = computeWorkspaceSyncState({
      boundPath: target.relPath,
      diskExists: target.diskExists,
      artifactSha256,
      diskSha256,
      lastSyncedSha256,
    });
    return {
      artifactId: artifact.id,
      boundPath: target.relPath,
      state,
      headVersion: artifact.head_version,
      artifactSha256,
      diskSha256,
      lastSyncedSha256,
      diskExists: target.diskExists,
      detail,
    };
  }

  const effectiveRelPath = parsed.relPath ?? artifact.workspace_sync_path;
  if (parsed.action === "status") {
    if (!effectiveRelPath) {
      return {
        artifactId: artifact.id,
        boundPath: null,
        state: "unbound",
        headVersion: artifact.head_version,
        artifactSha256,
        diskSha256: null,
        lastSyncedSha256: null,
        diskExists: false,
      };
    }
    const target = resolveContainedWorkspaceTarget(
      projectPath,
      effectiveRelPath,
      artifact.kind,
      artifact.entry_path,
    );
    const diskBuf = readDiskFileBounded(target);
    const diskSha256 = diskBuf ? sha256Hex(diskBuf) : null;
    const state = computeWorkspaceSyncState({
      boundPath: target.relPath,
      diskExists: target.diskExists,
      artifactSha256,
      diskSha256,
      lastSyncedSha256: artifact.workspace_sync_sha256,
    });
    return {
      artifactId: artifact.id,
      boundPath: target.relPath,
      state,
      headVersion: artifact.head_version,
      artifactSha256,
      diskSha256,
      lastSyncedSha256: artifact.workspace_sync_sha256,
      diskExists: target.diskExists,
    };
  }

  if (!effectiveRelPath) {
    throw new ArtifactsStoreError(
      ARTIFACT_ERROR_CODES.WORKSPACE_SYNC_FORBIDDEN_PATH,
      `Artifact ${artifact.id} is not bound to a workspace path`,
    );
  }
  const target = resolveContainedWorkspaceTarget(
    projectPath,
    effectiveRelPath,
    artifact.kind,
    artifact.entry_path,
  );
  const diskBuf = readDiskFileBounded(target);
  const diskSha256 = diskBuf ? sha256Hex(diskBuf) : null;
  const state = computeWorkspaceSyncState({
    boundPath: target.relPath,
    diskExists: target.diskExists,
    artifactSha256,
    diskSha256,
    lastSyncedSha256: artifact.workspace_sync_sha256,
  });

  if (parsed.action === "diff") {
    const artifactBuf = await ctx.cas.readAll(artifactSha256);
    const isBinary =
      isBinaryArtifactPath(artifact.entry_path) ||
      isBinaryArtifactPath(target.relPath) ||
      looksBinaryBuffer(artifactBuf) ||
      (diskBuf !== null && looksBinaryBuffer(diskBuf));
    if (isBinary) {
      return {
        artifactId: artifact.id,
        boundPath: target.relPath,
        state,
        headVersion: artifact.head_version,
        artifactSha256,
        diskSha256,
        lastSyncedSha256: artifact.workspace_sync_sha256,
        diskExists: target.diskExists,
      };
    }
    const artifactText = artifactBuf.toString("utf8");
    const diskText = diskBuf ? diskBuf.toString("utf8") : "";
    const oldText = state === "disk_ahead" ? artifactText : diskText;
    const newText = state === "disk_ahead" ? diskText : artifactText;
    return {
      artifactId: artifact.id,
      boundPath: target.relPath,
      state,
      headVersion: artifact.head_version,
      artifactSha256,
      diskSha256,
      lastSyncedSha256: artifact.workspace_sync_sha256,
      diskExists: target.diskExists,
      oldText,
      newText,
    };
  }

  if (parsed.baseVersion !== undefined && parsed.baseVersion !== artifact.head_version) {
    throw new ArtifactsStoreError(
      ARTIFACT_ERROR_CODES.VERSION_CONFLICT,
      `Version conflict for ${artifact.id}: expected ${parsed.baseVersion}, current is ${artifact.head_version}`,
      { currentVersion: artifact.head_version, deleted: false },
    );
  }

  if (parsed.action === "pull") {
    if (!target.diskExists || !diskBuf || diskSha256 === null) {
      throw new ArtifactsStoreError(
        ARTIFACT_ERROR_CODES.WORKSPACE_SYNC_CONFLICT,
        `Workspace file "${target.relPath}" does not exist`,
        { boundPath: target.relPath, state: "missing" },
      );
    }
    if (parsed.expectedDiskSha256 !== undefined && parsed.expectedDiskSha256 !== diskSha256) {
      throw new ArtifactsStoreError(
        ARTIFACT_ERROR_CODES.WORKSPACE_SYNC_CONFLICT,
        `Workspace file "${target.relPath}" changed on disk`,
        {
          boundPath: target.relPath,
          diskSha256,
          expectedDiskSha256: parsed.expectedDiskSha256,
        },
      );
    }
    if (diskSha256 !== artifactSha256) {
      await ctx.updateArtifact({
        artifactId: artifact.id,
        baseVersion: artifact.head_version,
        files: [{ path: artifact.entry_path, data: diskBuf }],
        authorKind: "sync",
        note: `Pulled from ${target.relPath}`,
      });
    }

    const detail = await recordBinding(ctx, artifact, target, diskSha256);
    return {
      artifactId: artifact.id,
      boundPath: target.relPath,
      state: "synced",
      headVersion: detail.artifact.headVersion,
      artifactSha256: diskSha256,
      diskSha256,
      lastSyncedSha256: diskSha256,
      diskExists: true,
      detail,
    };
  }

  // action === "push"
  if (parsed.force !== true) {
    if (parsed.expectedDiskSha256 !== undefined) {
      if (parsed.expectedDiskSha256 !== diskSha256) {
        throw new ArtifactsStoreError(
          ARTIFACT_ERROR_CODES.WORKSPACE_SYNC_CONFLICT,
          `Workspace file "${target.relPath}" changed on disk since last check`,
          {
            boundPath: target.relPath,
            diskSha256,
            expectedDiskSha256: parsed.expectedDiskSha256,
          },
        );
      }
    } else if (
      target.diskExists &&
      diskSha256 !== artifactSha256 &&
      (artifact.workspace_sync_sha256 === null || diskSha256 !== artifact.workspace_sync_sha256)
    ) {
      throw new ArtifactsStoreError(
        ARTIFACT_ERROR_CODES.WORKSPACE_SYNC_CONFLICT,
        `Workspace file "${target.relPath}" has unsynced local changes; pass expectedDiskSha256 or force: true`,
        {
          boundPath: target.relPath,
          state,
          diskSha256,
          artifactSha256,
          lastSyncedSha256: artifact.workspace_sync_sha256,
        },
      );
    }
  }

  let finalHeadVersion = artifact.head_version;
  if (
    target.diskExists &&
    diskBuf &&
    diskSha256 !== null &&
    diskSha256 !== artifactSha256 &&
    (state === "diverged" || state === "disk_ahead")
  ) {
    const backupDetail = await ctx.updateArtifact({
      artifactId: artifact.id,
      baseVersion: artifact.head_version,
      files: [{ path: artifact.entry_path, data: diskBuf }],
      authorKind: "sync",
      note: `Backup of local ${target.relPath} before overwrite`,
    });
    const restoredDetail = await ctx.restoreVersion({
      artifactId: artifact.id,
      targetVersion: artifact.head_version,
      baseVersion: backupDetail.artifact.headVersion,
      authorKind: "sync",
      note: `Pushed v${artifact.head_version} to ${target.relPath}`,
    });
    finalHeadVersion = restoredDetail.artifact.headVersion;
  }

  if (diskSha256 !== artifactSha256) {
    writeDiskFileAtomic(target, await ctx.cas.readAll(artifactSha256));
  }
  const detail = await recordBinding(ctx, artifact, target, artifactSha256);
  return {
    artifactId: artifact.id,
    boundPath: target.relPath,
    state: "synced",
    headVersion: finalHeadVersion,
    artifactSha256,
    diskSha256: artifactSha256,
    lastSyncedSha256: artifactSha256,
    diskExists: true,
    detail,
  };
}

/**
 * Automatically pull external workspace edits into a new `authorKind: "sync"` artifact version
 * when the bound disk file is strictly ahead (`state === "disk_ahead"`). Never throws.
 */
export async function syncArtifactWorkspaceIfDiskAhead(
  ctx: WorkspaceSyncStoreContext,
  artifactId: string,
): Promise<ArtifactDetail | null> {
  const artifact = ctx.db.prepare("SELECT * FROM artifacts WHERE id = ?").get(artifactId) as
    ArtifactRow | undefined;
  if (!artifact || artifact.deleted_at !== null) return null;
  const root = workspaceRoot(artifact);
  if (!artifact.workspace_sync_path || !root) return null;

  try {
    const target = resolveContainedWorkspaceTarget(
      root,
      artifact.workspace_sync_path,
      artifact.kind,
      artifact.entry_path,
    );
    const diskBuf = readDiskFileBounded(target);
    if (!target.diskExists || !diskBuf) return null;

    const artifactSha256 = selectEntrySha256(ctx.db, artifact);
    const diskSha256 = sha256Hex(diskBuf);
    const state = computeWorkspaceSyncState({
      boundPath: target.relPath,
      diskExists: target.diskExists,
      artifactSha256,
      diskSha256,
      lastSyncedSha256: artifact.workspace_sync_sha256,
    });
    if (state !== "disk_ahead") return null;

    await ctx.updateArtifact({
      artifactId: artifact.id,
      baseVersion: artifact.head_version,
      files: [{ path: artifact.entry_path, data: diskBuf }],
      authorKind: "sync",
      note: `Synced from ${target.relPath}`,
    });

    ctx.db
      .prepare(
        `UPDATE artifacts
         SET workspace_sync_sha256 = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(diskSha256, ctx.now().toISOString(), artifact.id);
    const detail = ctx.getDetail(artifact.id);
    await ctx.cas.shareWorkspaceSnapshot(diskSha256, target.absPath);
    return detail;
  } catch {
    return null;
  }
}

/**
 * Automatically push artifact updates back to the bound workspace file when there is no conflict
 * (`state === "artifact_ahead"` or file not yet created at a validated path). Never overwrites
 * diverged disk edits and never throws.
 */
export async function syncArtifactWorkspaceIfArtifactAhead(
  ctx: WorkspaceSyncStoreContext,
  artifactId: string,
): Promise<"pushed" | "diverged" | "skipped"> {
  const artifact = ctx.db.prepare("SELECT * FROM artifacts WHERE id = ?").get(artifactId) as
    ArtifactRow | undefined;
  if (!artifact || artifact.deleted_at !== null) return "skipped";
  const root = workspaceRoot(artifact);
  if (!artifact.workspace_sync_path || !root) return "skipped";

  try {
    const target = resolveContainedWorkspaceTarget(
      root,
      artifact.workspace_sync_path,
      artifact.kind,
      artifact.entry_path,
    );
    const diskBuf = readDiskFileBounded(target);
    const artifactSha256 = selectEntrySha256(ctx.db, artifact);
    const diskSha256 = diskBuf ? sha256Hex(diskBuf) : null;
    const state = computeWorkspaceSyncState({
      boundPath: target.relPath,
      diskExists: target.diskExists,
      artifactSha256,
      diskSha256,
      lastSyncedSha256: artifact.workspace_sync_sha256,
    });

    if (state === "diverged") return "diverged";
    const shouldWrite = state === "artifact_ahead" || state === "missing";
    if (shouldWrite) {
      writeDiskFileAtomic(target, await ctx.cas.readAll(artifactSha256));
    } else if (state !== "synced" || artifact.workspace_sync_sha256 === artifactSha256) {
      return "skipped";
    }
    // Updating from the bound file itself also establishes a new common base.
    ctx.db
      .prepare(
        `UPDATE artifacts
         SET workspace_sync_sha256 = ?
         WHERE id = ?`,
      )
      .run(artifactSha256, artifact.id);

    await ctx.cas.shareWorkspaceSnapshot(artifactSha256, target.absPath);
    return shouldWrite ? "pushed" : "skipped";
  } catch {
    return "skipped";
  }
}
