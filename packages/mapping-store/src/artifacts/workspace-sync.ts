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
  normalizeArtifactRelPath,
  type ArtifactDetail,
  type ArtifactWorkspaceSyncParams,
  type ArtifactWorkspaceSyncResult,
  type ArtifactWorkspaceSyncState,
} from "@codexhost/shared-contracts";

import type { ArtifactCasStore } from "./cas.js";
import { ArtifactsStoreError, type ArtifactRow, type UpdateArtifactInput } from "./helpers.js";

export interface WorkspaceSyncStoreContext {
  readonly db: DatabaseSync;
  readonly cas: ArtifactCasStore;
  readonly now: () => Date;
  readonly getDetail: (artifactId: string) => ArtifactDetail;
  readonly updateArtifact: (input: UpdateArtifactInput) => Promise<ArtifactDetail>;
}

const MARKDOWN_EXTENSION_RE = /\.(?:md|markdown)$/iu;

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

export function validateWorkspaceSyncRelPath(rawRelPath: string): string {
  const normalized = normalizeArtifactRelPath(rawRelPath);
  if (normalized === null || !MARKDOWN_EXTENSION_RE.test(normalized)) {
    throw new ArtifactsStoreError(
      ARTIFACT_ERROR_CODES.WORKSPACE_SYNC_FORBIDDEN_PATH,
      `Workspace sync path must be a relative non-hidden .md/.markdown file: "${rawRelPath}"`,
      { relPath: rawRelPath },
    );
  }
  return normalized;
}

interface ResolvedWorkspaceTarget {
  readonly relPath: string;
  readonly projectRootReal: string;
  readonly absPath: string;
  readonly diskExists: boolean;
}

function resolveContainedWorkspaceTarget(
  projectPath: string,
  rawRelPath: string,
): ResolvedWorkspaceTarget {
  const relPath = validateWorkspaceSyncRelPath(rawRelPath);

  let projectRootReal: string;
  try {
    projectRootReal = realpathSync(projectPath);
    if (!statSync(projectRootReal).isDirectory()) {
      throw new Error("not a directory");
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

function selectArtifactForSync(db: DatabaseSync, artifactId: string): ArtifactRow {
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
  if (artifact.kind !== "document") {
    throw new ArtifactsStoreError(
      ARTIFACT_ERROR_CODES.UNSUPPORTED_MEDIA_TYPE,
      `Workspace sync is only supported for document artifacts (got "${artifact.kind}")`,
      { kind: artifact.kind },
    );
  }
  if (!artifact.project_path) {
    throw new ArtifactsStoreError(
      ARTIFACT_ERROR_CODES.WORKSPACE_SYNC_FORBIDDEN_PATH,
      `Artifact ${artifactId} has no projectPath for workspace sync`,
    );
  }
  return artifact;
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

export async function runArtifactWorkspaceSync(
  ctx: WorkspaceSyncStoreContext,
  params: ArtifactWorkspaceSyncParams,
): Promise<ArtifactWorkspaceSyncResult> {
  const parsed = artifactWorkspaceSyncParamsSchema.parse(params);
  const artifact = selectArtifactForSync(ctx.db, parsed.artifactId);
  const artifactSha256 = selectEntrySha256(ctx.db, artifact);
  const projectPath = artifact.project_path!;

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
    const target = resolveContainedWorkspaceTarget(projectPath, parsed.relPath);
    const diskBuf = readDiskFileBounded(target);
    const diskSha256 = diskBuf ? sha256Hex(diskBuf) : null;
    const lastSyncedSha256 =
      diskSha256 !== null && diskSha256 === artifactSha256 ? artifactSha256 : null;
    const nowIso = ctx.now().toISOString();

    ctx.db
      .prepare(
        `UPDATE artifacts
         SET workspace_sync_path = ?, workspace_sync_sha256 = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(target.relPath, lastSyncedSha256, nowIso, artifact.id);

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
      detail: ctx.getDetail(artifact.id),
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
    const target = resolveContainedWorkspaceTarget(projectPath, effectiveRelPath);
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
      `Artifact ${artifact.id} is not bound to a workspace Markdown path`,
    );
  }
  const target = resolveContainedWorkspaceTarget(projectPath, effectiveRelPath);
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
    const artifactText = (await ctx.cas.readAll(artifactSha256)).toString("utf8");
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
    let detail: ArtifactDetail;
    if (diskSha256 !== artifactSha256) {
      detail = await ctx.updateArtifact({
        artifactId: artifact.id,
        baseVersion: artifact.head_version,
        files: [{ path: artifact.entry_path, data: diskBuf, mediaType: "text/markdown" }],
        authorKind: "sync",
        note: `Pulled from ${target.relPath}`,
      });
    } else {
      detail = ctx.getDetail(artifact.id);
    }

    const nowIso = ctx.now().toISOString();
    ctx.db
      .prepare(
        `UPDATE artifacts
         SET workspace_sync_path = ?, workspace_sync_sha256 = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(target.relPath, diskSha256, nowIso, artifact.id);
    detail = ctx.getDetail(artifact.id);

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

  const artifactBuf = await ctx.cas.readAll(artifactSha256);
  writeDiskFileAtomic(target, artifactBuf);
  const nowIso = ctx.now().toISOString();
  ctx.db
    .prepare(
      `UPDATE artifacts
       SET workspace_sync_path = ?, workspace_sync_sha256 = ?, updated_at = ?
       WHERE id = ?`,
    )
    .run(target.relPath, artifactSha256, nowIso, artifact.id);

  return {
    artifactId: artifact.id,
    boundPath: target.relPath,
    state: "synced",
    headVersion: artifact.head_version,
    artifactSha256,
    diskSha256: artifactSha256,
    lastSyncedSha256: artifactSha256,
    diskExists: true,
    detail: ctx.getDetail(artifact.id),
  };
}
