import { randomUUID } from "node:crypto";
import { lstat, mkdir, open, realpath, rename, rm } from "node:fs/promises";
import path from "node:path";

import { ArtifactsStoreError, type ArtifactsStore } from "@codexhost/mapping-store";
import {
  ARTIFACT_ERROR_CODES,
  artifactOpenLocalParamsSchema,
  type ArtifactOpenLocalParams,
  type ArtifactOpenLocalResult,
} from "@codexhost/shared-contracts";

import {
  buildGroupLocalFileOpenCommand,
  defaultGroupLocalFileOpener,
  type GroupLocalFileOpener,
} from "../group-local-files.js";

function isWithinRoot(candidateRealPath: string, rootRealPath: string): boolean {
  const rel = path.relative(rootRealPath, candidateRealPath);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function isEnoent(error: unknown): boolean {
  return (
    typeof error === "object" && error !== null && (error as { code?: unknown }).code === "ENOENT"
  );
}

function sanitizeMaterializedBasename(relPath: string): string {
  const cleaned = path.posix
    .basename(relPath)
    .replace(/[<>:"/\\|?*\x00-\x1f\x7f]/gu, "_")
    .replace(/^[.\s]+|[.\s]+$/gu, "");
  return cleaned.length > 0 && cleaned !== "." && cleaned !== ".." ? cleaned : "artifact";
}

export interface OpenLocalArtifactOptions {
  readonly localFileOpener?: GroupLocalFileOpener | undefined;
  readonly platform?: NodeJS.Platform | undefined;
}

export async function openLocalArtifact(
  store: ArtifactsStore,
  params: ArtifactOpenLocalParams,
  options: OpenLocalArtifactOptions = {},
): Promise<ArtifactOpenLocalResult> {
  const parsed = artifactOpenLocalParamsSchema.parse(params);
  const detail = store.get({
    artifactId: parsed.artifactId,
    ...(parsed.version !== undefined ? { version: parsed.version } : {}),
  });
  const targetVersion = detail.version.version;
  const manifest = store.getManifest({
    artifactId: detail.artifact.id,
    version: targetVersion,
  });
  const targetPath = parsed.path ?? manifest.entryPath;
  if (!manifest.files.some((entry) => entry.path === targetPath)) {
    throw new ArtifactsStoreError(
      ARTIFACT_ERROR_CODES.NOT_FOUND,
      `File "${targetPath}" not found in artifact ${detail.artifact.id} v${targetVersion}`,
    );
  }

  const mode = parsed.mode ?? "open";
  const platform = options.platform ?? process.platform;
  const opener = options.localFileOpener ?? defaultGroupLocalFileOpener;
  const launch = async (
    realPath: string,
    source: "workspace" | "materialized",
  ): Promise<ArtifactOpenLocalResult> => {
    const spec = buildGroupLocalFileOpenCommand(realPath, mode, { isDirectory: false, platform });
    await opener({ ...spec, platform });
    return { opened: true, mode, source, path: realPath };
  };

  const { workspaceSyncPath, headVersion } = detail.artifact;
  const workspaceRoot = workspaceSyncPath ? store.workspaceRoot(detail.artifact.id) : null;
  const isLatestEntry =
    targetVersion === headVersion &&
    (parsed.path === undefined || targetPath === manifest.entryPath);
  if (
    isLatestEntry &&
    workspaceRoot !== null &&
    path.isAbsolute(workspaceRoot) &&
    workspaceSyncPath !== null &&
    workspaceSyncPath.trim().length > 0
  ) {
    const projectRealRoot = await realpath(workspaceRoot)
      .then(async (resolved) => ((await lstat(resolved)).isDirectory() ? resolved : null))
      .catch(() => null);
    if (projectRealRoot !== null) {
      const candidate = path.resolve(projectRealRoot, workspaceSyncPath);
      if (!isWithinRoot(candidate, projectRealRoot)) {
        throw new ArtifactsStoreError(
          ARTIFACT_ERROR_CODES.WORKSPACE_SYNC_FORBIDDEN_PATH,
          `Workspace file "${workspaceSyncPath}" escapes project root`,
        );
      }
      const realTarget = await realpath(candidate).catch((error) => {
        if (isEnoent(error)) return null;
        throw error;
      });
      if (realTarget !== null) {
        if (!isWithinRoot(realTarget, projectRealRoot)) {
          throw new ArtifactsStoreError(
            ARTIFACT_ERROR_CODES.WORKSPACE_SYNC_FORBIDDEN_PATH,
            `Workspace file "${workspaceSyncPath}" escapes project root`,
          );
        }
        if ((await lstat(realTarget)).isFile()) {
          return launch(realTarget, "workspace");
        }
      }
    }
  }

  const chunks: Buffer[] = [];
  let offset = 0;
  for (;;) {
    const chunk = await store.readFile({
      artifactId: detail.artifact.id,
      version: targetVersion,
      path: targetPath,
      encoding: "base64",
      ...(offset > 0 ? { offset } : {}),
    });
    const piece = Buffer.from(chunk.content, "base64");
    chunks.push(piece);
    offset += piece.byteLength;
    if (!chunk.truncated || piece.byteLength === 0) break;
  }
  const rawBytes = chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks);

  const openedRoot = path.join(store.directory, "opened");
  await mkdir(openedRoot, { recursive: true, mode: 0o700 });
  const openedRootReal = await realpath(openedRoot);
  const versionDir = path.join(openedRootReal, detail.artifact.id, `v${String(targetVersion)}`);
  await mkdir(versionDir, { recursive: true, mode: 0o700 });
  const versionDirReal = await realpath(versionDir);
  const targetFile = path.join(versionDirReal, sanitizeMaterializedBasename(targetPath));
  if (
    !isWithinRoot(versionDirReal, openedRootReal) ||
    !isWithinRoot(targetFile, openedRootReal) ||
    path.dirname(targetFile) !== versionDirReal
  ) {
    throw new ArtifactsStoreError(
      ARTIFACT_ERROR_CODES.INVALID_PATH,
      "Materialized artifact path escapes opened root",
    );
  }

  const tempFile = path.join(versionDirReal, `.tmp-${randomUUID()}`);
  const handle = await open(tempFile, "wx", 0o600);
  try {
    await handle.writeFile(rawBytes);
  } finally {
    await handle.close();
  }
  try {
    await rename(tempFile, targetFile);
  } catch (error) {
    await rm(tempFile, { force: true }).catch(() => undefined);
    throw error;
  }

  const realMaterialized = await realpath(targetFile);
  if (!isWithinRoot(realMaterialized, openedRootReal)) {
    throw new ArtifactsStoreError(
      ARTIFACT_ERROR_CODES.INVALID_PATH,
      "Materialized artifact file escapes opened root",
    );
  }
  return launch(realMaterialized, "materialized");
}
