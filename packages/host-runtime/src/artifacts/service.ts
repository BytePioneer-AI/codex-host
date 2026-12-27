import { lstat, readFile, readdir, realpath } from "node:fs/promises";
import path from "node:path";

import {
  ArtifactsStore,
  ArtifactsStoreError,
  type ArtifactFileWriteInput,
  type ArtifactPatchInput,
  type ArtifactStreamEventScopeInput,
  type SweepArtifactsTrashResult,
} from "@codexhost/mapping-store";
import {
  ARTIFACT_DISK_FILE_MAX_BYTES,
  ARTIFACT_ERROR_CODES,
  ARTIFACT_INLINE_FILE_MAX_BYTES,
  ARTIFACT_VERSION_MAX_BYTES,
  ARTIFACT_VERSION_MAX_FILES,
  groupRoomIdSchema,
  hostThreadIdSchema,
  normalizeArtifactRelPath,
  type ArtifactDetail,
  type ArtifactDiffResult,
  type ArtifactDiffVersionsParams,
  type ArtifactGetManifestParams,
  type ArtifactGetParams,
  type ArtifactKind,
  type ArtifactListEventsForScopeParams,
  type ArtifactListEventsForScopeResult,
  type ArtifactListParams,
  type ArtifactListResult,
  type ArtifactListVersionsParams,
  type ArtifactListVersionsResult,
  type ArtifactManifest,
  type ArtifactReadFileParams,
  type ArtifactReadFileResult,
  type ArtifactRenameParams,
  type ArtifactRestoreVersionParams,
  type ArtifactSummary,
  type ArtifactUpdateUserEditParams,
  type GroupRoomId,
  type HostThreadId,
} from "@codexhost/shared-contracts";

import { DelegationControlError } from "../delegation-types.js";

const SWEEP_INTERVAL_MS = 24 * 60 * 60 * 1_000;

export interface ArtifactsChangedPayload {
  readonly artifactId?: string | undefined;
  readonly threadId?: string | undefined;
  readonly roomId?: string | undefined;
}

export type ArtifactActiveTurnResolver = (
  threadId: HostThreadId,
) => Promise<string | null | undefined> | string | null | undefined;

export type ArtifactThreadCwdResolver = (
  threadId: HostThreadId,
) => Promise<string | null | undefined> | string | null | undefined;

export interface ResolvedArtifactGroupContext {
  readonly roomId: GroupRoomId;
  readonly groupSeq?: number | undefined;
}

export interface ArtifactsServiceOptions {
  readonly directory?: string | undefined;
  readonly store?: ArtifactsStore | undefined;
  readonly changed?: ((event: ArtifactsChangedPayload) => void) | undefined;
  readonly resolveActiveTurnId?: ArtifactActiveTurnResolver | undefined;
  readonly resolveFallbackTurnId?: ArtifactActiveTurnResolver | undefined;
  readonly resolveThreadCwd?: ArtifactThreadCwdResolver | undefined;
  readonly resolveGroupContextForThread?:
    | ((
        threadId: HostThreadId,
        roomId?: GroupRoomId,
      ) => Promise<ResolvedArtifactGroupContext | null>)
    | undefined;
  readonly sweepIntervalMs?: number | undefined;
  readonly now?: (() => Date) | undefined;
  readonly diagnose?: ((error: unknown) => void) | undefined;
}

export interface CliArtifactInlineFileInput {
  readonly path: string;
  readonly content: string;
  readonly encoding?: "utf8" | "base64" | undefined;
  readonly mediaType?: string | undefined;
}

export interface CliArtifactDiskFileInput {
  readonly path: string;
  readonly diskPath: string;
  readonly mediaType?: string | undefined;
}

export interface CreateArtifactFromCliInput {
  readonly threadId: string;
  readonly roomId?: string | undefined;
  readonly turnId?: string | undefined;
  readonly anchorAfterItemId?: string | undefined;
  readonly kind?: ArtifactKind | undefined;
  readonly title: string;
  readonly entryPath?: string | undefined;
  readonly inlineFiles?: readonly CliArtifactInlineFileInput[] | undefined;
  readonly diskFiles?: readonly CliArtifactDiskFileInput[] | undefined;
  readonly diskDir?: string | undefined;
  readonly note?: string | undefined;
}

export interface UpdateArtifactFromCliInput {
  readonly threadId: string;
  readonly roomId?: string | undefined;
  readonly turnId?: string | undefined;
  readonly anchorAfterItemId?: string | undefined;
  readonly artifactId: string;
  readonly baseVersion: number;
  readonly title?: string | undefined;
  readonly entryPath?: string | undefined;
  readonly patches?: readonly ArtifactPatchInput[] | undefined;
  readonly inlineFiles?: readonly CliArtifactInlineFileInput[] | undefined;
  readonly diskFiles?: readonly CliArtifactDiskFileInput[] | undefined;
  readonly diskDir?: string | undefined;
  readonly removePaths?: readonly string[] | undefined;
  readonly note?: string | undefined;
}

export interface RestoreArtifactFromCliInput {
  readonly threadId: string;
  readonly roomId?: string | undefined;
  readonly turnId?: string | undefined;
  readonly anchorAfterItemId?: string | undefined;
  readonly artifactId: string;
  readonly targetVersion: number;
  readonly baseVersion: number;
  readonly note?: string | undefined;
}

function isWithinRoot(candidateRealPath: string, rootRealPath: string): boolean {
  const rel = path.relative(rootRealPath, candidateRealPath);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function invalid(message: string, details?: Record<string, unknown>): DelegationControlError {
  return new DelegationControlError("INVALID_ARGUMENT", message, details);
}

function forbidden(message: string): DelegationControlError {
  return new DelegationControlError("FORBIDDEN", message);
}

/**
 * Single-instance Host Runtime service for Artifacts: wraps `ArtifactsStore`, runs periodic
 * 30-day trash/orphan sweeps, resolves caller scope/workspace containment, and emits change events.
 */
export class ArtifactsService {
  readonly #store: ArtifactsStore;
  readonly #ownsStore: boolean;
  readonly #options: ArtifactsServiceOptions;
  readonly #changeListeners = new Set<(event: ArtifactsChangedPayload) => void>();
  readonly #activeTurnResolvers = new Set<ArtifactActiveTurnResolver>();
  readonly #threadCwdResolvers = new Set<ArtifactThreadCwdResolver>();
  #sweepTimer: NodeJS.Timeout | undefined;
  #closed = false;

  constructor(options: ArtifactsServiceOptions) {
    if (options.store) {
      this.#store = options.store;
      this.#ownsStore = false;
    } else if (options.directory) {
      this.#store = new ArtifactsStore(options.directory, { now: options.now });
      this.#ownsStore = true;
    } else {
      throw new Error("ArtifactsService requires either directory or store");
    }
    this.#options = options;
    if (options.resolveActiveTurnId) {
      this.#activeTurnResolvers.add(options.resolveActiveTurnId);
    }
    if (options.resolveThreadCwd) {
      this.#threadCwdResolvers.add(options.resolveThreadCwd);
    }

    const sweepInterval = options.sweepIntervalMs ?? SWEEP_INTERVAL_MS;
    if (sweepInterval > 0) {
      this.#sweepTimer = setInterval(() => {
        void this.sweepTrash().catch((error) => this.#options.diagnose?.(error));
      }, sweepInterval);
      this.#sweepTimer.unref();
    }
  }

  get store(): ArtifactsStore {
    return this.#store;
  }

  subscribeChanged(listener: (event: ArtifactsChangedPayload) => void): () => void {
    this.#changeListeners.add(listener);
    return () => {
      this.#changeListeners.delete(listener);
    };
  }

  registerActiveTurnResolver(resolver: ArtifactActiveTurnResolver): () => void {
    this.#activeTurnResolvers.add(resolver);
    return () => {
      this.#activeTurnResolvers.delete(resolver);
    };
  }

  registerThreadCwdResolver(resolver: ArtifactThreadCwdResolver): () => void {
    this.#threadCwdResolvers.add(resolver);
    return () => {
      this.#threadCwdResolvers.delete(resolver);
    };
  }

  #emitChanged(event: ArtifactsChangedPayload): void {
    this.#options.changed?.(event);
    for (const listener of this.#changeListeners) {
      try {
        listener(event);
      } catch (error) {
        this.#options.diagnose?.(error);
      }
    }
  }

  #summaryChangedEvent(summary: ArtifactSummary): ArtifactsChangedPayload {
    return {
      artifactId: summary.id,
      ...(summary.originThreadId ? { threadId: summary.originThreadId } : {}),
      ...(summary.originRoomId ? { roomId: summary.originRoomId } : {}),
    };
  }

  async #resolveActiveTurnId(threadId: HostThreadId): Promise<string | undefined> {
    for (const resolver of this.#activeTurnResolvers) {
      try {
        const candidate = await resolver(threadId);
        if (typeof candidate === "string" && candidate.trim().length > 0) {
          return candidate.trim();
        }
      } catch (error) {
        this.#options.diagnose?.(error);
      }
    }
    if (this.#options.resolveFallbackTurnId) {
      try {
        const fallback = await this.#options.resolveFallbackTurnId(threadId);
        if (typeof fallback === "string" && fallback.trim().length > 0) {
          return fallback.trim();
        }
      } catch (error) {
        this.#options.diagnose?.(error);
      }
    }
    return undefined;
  }

  async #resolveThreadCwd(threadId: HostThreadId): Promise<string | null> {
    for (const resolver of this.#threadCwdResolvers) {
      try {
        const candidate = await resolver(threadId);
        if (typeof candidate === "string" && candidate.trim().length > 0) {
          return path.resolve(candidate.trim());
        }
      } catch (error) {
        this.#options.diagnose?.(error);
      }
    }
    return null;
  }

  async #resolveCallerScope(input: {
    readonly threadId: string;
    readonly roomId?: string | undefined;
    readonly turnId?: string | undefined;
    readonly anchorAfterItemId?: string | undefined;
  }): Promise<{
    readonly threadId: HostThreadId;
    readonly roomId: GroupRoomId | null;
    readonly projectPath: string | null;
    readonly streamEvent: ArtifactStreamEventScopeInput;
  }> {
    const parsedThread = hostThreadIdSchema.safeParse(input.threadId);
    if (!parsedThread.success) {
      throw invalid("threadId is invalid");
    }
    const threadId = parsedThread.data;

    let parsedRoomId: GroupRoomId | undefined;
    if (input.roomId !== undefined) {
      const checked = groupRoomIdSchema.safeParse(input.roomId);
      if (!checked.success) throw invalid("roomId is invalid");
      parsedRoomId = checked.data;
    }

    const projectPath = await this.#resolveThreadCwd(threadId);
    const explicitTurnId = input.turnId?.trim();
    const resolvedTurnId = explicitTurnId || (await this.#resolveActiveTurnId(threadId)) || null;
    const anchorAfterItemId = input.anchorAfterItemId?.trim() || null;

    if (this.#options.resolveGroupContextForThread) {
      const groupContext = await this.#options.resolveGroupContextForThread(threadId, parsedRoomId);
      if (groupContext) {
        return {
          threadId,
          roomId: groupContext.roomId,
          projectPath,
          streamEvent: {
            scopeKind: "group",
            roomId: groupContext.roomId,
            threadId,
            turnId: resolvedTurnId,
            anchorAfterItemId,
            groupSeq: groupContext.groupSeq ?? null,
          },
        };
      }
      if (parsedRoomId !== undefined) {
        throw forbidden(`Thread ${threadId} is not an active member of Group Room ${parsedRoomId}`);
      }
    } else if (parsedRoomId !== undefined) {
      return {
        threadId,
        roomId: parsedRoomId,
        projectPath,
        streamEvent: {
          scopeKind: "group",
          roomId: parsedRoomId,
          threadId,
          turnId: resolvedTurnId,
          anchorAfterItemId,
        },
      };
    }

    return {
      threadId,
      roomId: null,
      projectPath,
      streamEvent: {
        scopeKind: "thread",
        threadId,
        turnId: resolvedTurnId,
        anchorAfterItemId,
      },
    };
  }

  async #requireWorkspaceRootRealPath(threadId: HostThreadId): Promise<string> {
    const cwd = await this.#resolveThreadCwd(threadId);
    if (!cwd) {
      throw forbidden(
        "Disk file ingestion requires a resolved workspace directory for the calling session",
      );
    }
    try {
      return await realpath(cwd);
    } catch {
      throw forbidden("Caller workspace directory does not exist or is inaccessible");
    }
  }

  async #readContainedDiskFile(
    rawDiskPath: string,
    workspaceRootRealPath: string,
  ): Promise<Buffer> {
    if (typeof rawDiskPath !== "string" || rawDiskPath.trim().length === 0) {
      throw invalid("diskPath must be a non-empty path");
    }
    const resolved = path.isAbsolute(rawDiskPath)
      ? rawDiskPath
      : path.resolve(workspaceRootRealPath, rawDiskPath);
    let targetReal: string;
    try {
      targetReal = await realpath(resolved);
    } catch {
      throw invalid(`Disk file does not exist or is unreadable: ${rawDiskPath}`);
    }
    if (!isWithinRoot(targetReal, workspaceRootRealPath)) {
      throw forbidden(`Disk file "${rawDiskPath}" escapes the session workspace directory`);
    }
    const info = await lstat(targetReal).catch(() => {
      throw invalid(`Disk file cannot be inspected: ${rawDiskPath}`);
    });
    if (!info.isFile()) {
      throw invalid(`Disk path "${rawDiskPath}" is not a regular file`);
    }
    if (info.size > ARTIFACT_DISK_FILE_MAX_BYTES) {
      throw new ArtifactsStoreError(
        ARTIFACT_ERROR_CODES.TOO_LARGE,
        `Disk file "${rawDiskPath}" exceeds ${ARTIFACT_DISK_FILE_MAX_BYTES} bytes`,
        { byteLength: info.size, maxBytes: ARTIFACT_DISK_FILE_MAX_BYTES },
      );
    }
    const data = await readFile(targetReal);
    if (data.byteLength > ARTIFACT_DISK_FILE_MAX_BYTES) {
      throw new ArtifactsStoreError(
        ARTIFACT_ERROR_CODES.TOO_LARGE,
        `Disk file "${rawDiskPath}" exceeds ${ARTIFACT_DISK_FILE_MAX_BYTES} bytes`,
        { byteLength: data.byteLength, maxBytes: ARTIFACT_DISK_FILE_MAX_BYTES },
      );
    }
    return data;
  }

  async #collectDiskDirFiles(
    rawDiskDir: string,
    workspaceRootRealPath: string,
  ): Promise<ArtifactFileWriteInput[]> {
    const resolved = path.isAbsolute(rawDiskDir)
      ? rawDiskDir
      : path.resolve(workspaceRootRealPath, rawDiskDir);
    let dirReal: string;
    try {
      dirReal = await realpath(resolved);
    } catch {
      throw invalid(`Disk directory does not exist or is unreadable: ${rawDiskDir}`);
    }
    if (!isWithinRoot(dirReal, workspaceRootRealPath)) {
      throw forbidden(`Disk directory "${rawDiskDir}" escapes the session workspace directory`);
    }
    const rootInfo = await lstat(dirReal).catch(() => {
      throw invalid(`Disk directory cannot be inspected: ${rawDiskDir}`);
    });
    if (!rootInfo.isDirectory()) {
      throw invalid(`Disk path "${rawDiskDir}" is not a directory`);
    }

    const collected: ArtifactFileWriteInput[] = [];
    let totalBytes = 0;

    const walk = async (currentDir: string, relPrefix: string): Promise<void> => {
      const entries = await readdir(currentDir, { withFileTypes: true });
      entries.sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of entries) {
        if (entry.name.startsWith(".")) continue;
        const abs = path.join(currentDir, entry.name);
        const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
        const normalizedRel = normalizeArtifactRelPath(rel);
        if (!normalizedRel) {
          throw new ArtifactsStoreError(
            ARTIFACT_ERROR_CODES.INVALID_PATH,
            `Invalid artifact relative path in directory: "${rel}"`,
            { path: rel },
          );
        }
        const entryReal = await realpath(abs).catch(() => {
          throw invalid(`Directory entry "${rel}" is unreadable`);
        });
        if (!isWithinRoot(entryReal, dirReal) || !isWithinRoot(entryReal, workspaceRootRealPath)) {
          throw forbidden(`Directory entry "${rel}" escapes the session workspace directory`);
        }
        const info = await lstat(entryReal);
        if (info.isDirectory()) {
          await walk(entryReal, normalizedRel);
          continue;
        }
        if (!info.isFile()) continue;
        if (collected.length >= ARTIFACT_VERSION_MAX_FILES) {
          throw new ArtifactsStoreError(
            ARTIFACT_ERROR_CODES.TOO_LARGE,
            `Directory contains more than ${ARTIFACT_VERSION_MAX_FILES} files`,
          );
        }
        if (info.size > ARTIFACT_DISK_FILE_MAX_BYTES) {
          throw new ArtifactsStoreError(
            ARTIFACT_ERROR_CODES.TOO_LARGE,
            `File "${normalizedRel}" exceeds ${ARTIFACT_DISK_FILE_MAX_BYTES} bytes`,
            { path: normalizedRel, byteLength: info.size, maxBytes: ARTIFACT_DISK_FILE_MAX_BYTES },
          );
        }
        const data = await readFile(entryReal);
        totalBytes += data.byteLength;
        if (totalBytes > ARTIFACT_VERSION_MAX_BYTES) {
          throw new ArtifactsStoreError(
            ARTIFACT_ERROR_CODES.TOO_LARGE,
            `Directory total size exceeds ${ARTIFACT_VERSION_MAX_BYTES} bytes`,
          );
        }
        collected.push({ path: normalizedRel, data });
      }
    };

    await walk(dirReal, "");
    return collected;
  }

  async #materializeCliFiles(
    threadId: HostThreadId,
    input: {
      readonly inlineFiles?: readonly CliArtifactInlineFileInput[] | undefined;
      readonly diskFiles?: readonly CliArtifactDiskFileInput[] | undefined;
      readonly diskDir?: string | undefined;
    },
  ): Promise<ArtifactFileWriteInput[]> {
    const result: ArtifactFileWriteInput[] = [];
    const seen = new Set<string>();

    const addFile = (entry: ArtifactFileWriteInput) => {
      const normalized = normalizeArtifactRelPath(entry.path);
      if (!normalized) {
        throw new ArtifactsStoreError(
          ARTIFACT_ERROR_CODES.INVALID_PATH,
          `Invalid artifact relative path: "${entry.path}"`,
          { path: entry.path },
        );
      }
      if (seen.has(normalized)) {
        throw new ArtifactsStoreError(
          ARTIFACT_ERROR_CODES.INVALID_PATH,
          `Duplicate artifact file path: "${normalized}"`,
          { path: normalized },
        );
      }
      seen.add(normalized);
      result.push({ ...entry, path: normalized });
    };

    if (input.inlineFiles) {
      for (const file of input.inlineFiles) {
        const buffer =
          file.encoding === "base64"
            ? Buffer.from(file.content, "base64")
            : Buffer.from(file.content, "utf8");
        if (buffer.byteLength > ARTIFACT_INLINE_FILE_MAX_BYTES) {
          throw new ArtifactsStoreError(
            ARTIFACT_ERROR_CODES.INLINE_TOO_LARGE,
            `Inline file "${file.path}" (${buffer.byteLength} bytes) exceeds inline limit (${ARTIFACT_INLINE_FILE_MAX_BYTES} bytes); pass --file <path> or --files-dir <dir> instead`,
            {
              path: file.path,
              byteLength: buffer.byteLength,
              maxInlineBytes: ARTIFACT_INLINE_FILE_MAX_BYTES,
            },
          );
        }
        addFile({
          path: file.path,
          data: buffer,
          ...(file.mediaType !== undefined ? { mediaType: file.mediaType } : {}),
        });
      }
    }

    const needsDisk =
      (input.diskFiles && input.diskFiles.length > 0) || input.diskDir !== undefined;
    if (needsDisk) {
      const workspaceRootReal = await this.#requireWorkspaceRootRealPath(threadId);
      if (input.diskDir !== undefined) {
        const dirFiles = await this.#collectDiskDirFiles(input.diskDir, workspaceRootReal);
        for (const file of dirFiles) addFile(file);
      }
      if (input.diskFiles) {
        for (const file of input.diskFiles) {
          const data = await this.#readContainedDiskFile(file.diskPath, workspaceRootReal);
          addFile({
            path: file.path,
            data,
            ...(file.mediaType !== undefined ? { mediaType: file.mediaType } : {}),
          });
        }
      }
    }

    return result;
  }

  // ---- RPC Operations ----

  async list(params: ArtifactListParams = {}): Promise<ArtifactListResult> {
    return this.#store.list(params);
  }

  async get(params: ArtifactGetParams): Promise<ArtifactDetail> {
    return this.#store.get(params);
  }

  async getManifest(params: ArtifactGetManifestParams): Promise<ArtifactManifest> {
    return this.#store.getManifest(params);
  }

  async readFile(params: ArtifactReadFileParams): Promise<ArtifactReadFileResult> {
    return this.#store.readFile(params);
  }

  async listVersions(params: ArtifactListVersionsParams): Promise<ArtifactListVersionsResult> {
    return this.#store.listVersions(params);
  }

  async diffVersions(params: ArtifactDiffVersionsParams): Promise<ArtifactDiffResult> {
    return this.#store.diffVersions(params);
  }

  async updateUserEdit(params: ArtifactUpdateUserEditParams): Promise<ArtifactDetail> {
    const existing = this.#store.get({ artifactId: params.artifactId, includeDeleted: true });
    const updated = await this.#store.update({
      artifactId: params.artifactId,
      baseVersion: params.baseVersion,
      files: [{ path: existing.artifact.entryPath, data: params.content }],
      authorKind: "user",
      ...(params.note !== undefined ? { note: params.note } : {}),
    });
    this.#emitChanged(this.#summaryChangedEvent(updated.artifact));
    return updated;
  }

  async rename(params: ArtifactRenameParams): Promise<ArtifactSummary> {
    const updated = this.#store.rename(params);
    this.#emitChanged(this.#summaryChangedEvent(updated));
    return updated;
  }

  async restoreVersion(params: ArtifactRestoreVersionParams): Promise<ArtifactDetail> {
    const restored = await this.#store.restoreVersion({
      ...params,
      authorKind: "user",
    });
    this.#emitChanged(this.#summaryChangedEvent(restored.artifact));
    return restored;
  }

  async delete(artifactId: string): Promise<ArtifactSummary> {
    const deleted = this.#store.delete(artifactId);
    this.#emitChanged(this.#summaryChangedEvent(deleted));
    return deleted;
  }

  async restoreDeleted(artifactId: string): Promise<ArtifactSummary> {
    const restored = this.#store.restoreDeleted(artifactId);
    this.#emitChanged(this.#summaryChangedEvent(restored));
    return restored;
  }

  async purgeDeleted(
    artifactId: string,
  ): Promise<{ readonly purged: true; readonly artifactId: string }> {
    let previous: ArtifactDetail | undefined;
    try {
      previous = this.#store.get({ artifactId, includeDeleted: true });
    } catch {
      previous = undefined;
    }
    const result = this.#store.purgeDeleted(artifactId);
    this.#emitChanged(previous ? this.#summaryChangedEvent(previous.artifact) : { artifactId });
    return result;
  }

  async listEventsForScope(
    params: ArtifactListEventsForScopeParams,
  ): Promise<ArtifactListEventsForScopeResult> {
    return this.#store.listEventsForScope(params);
  }

  // ---- CLI Operations ----

  async createFromCli(input: CreateArtifactFromCliInput): Promise<ArtifactDetail> {
    const scope = await this.#resolveCallerScope(input);
    const files = await this.#materializeCliFiles(scope.threadId, input);
    const created = await this.#store.create({
      kind: input.kind ?? "document",
      title: input.title,
      ...(input.entryPath !== undefined ? { entryPath: input.entryPath } : {}),
      files,
      projectPath: scope.projectPath,
      originThreadId: scope.threadId,
      originRoomId: scope.roomId,
      authorKind: "agent",
      authorId: scope.threadId,
      ...(input.note !== undefined ? { note: input.note } : {}),
      streamEvent: {
        ...scope.streamEvent,
        ...(input.note ? { summary: input.note } : {}),
      },
    });
    this.#emitChanged({
      artifactId: created.artifact.id,
      threadId: scope.threadId,
      ...(scope.roomId ? { roomId: scope.roomId } : {}),
    });
    return created;
  }

  async updateFromCli(input: UpdateArtifactFromCliInput): Promise<ArtifactDetail> {
    const scope = await this.#resolveCallerScope(input);
    const files = await this.#materializeCliFiles(scope.threadId, input);
    const updated = await this.#store.update({
      artifactId: input.artifactId,
      baseVersion: input.baseVersion,
      ...(input.title !== undefined ? { title: input.title } : {}),
      ...(input.entryPath !== undefined ? { entryPath: input.entryPath } : {}),
      ...(input.patches && input.patches.length > 0 ? { patches: input.patches } : {}),
      ...(files.length > 0 ? { files } : {}),
      ...(input.removePaths && input.removePaths.length > 0
        ? { removePaths: input.removePaths }
        : {}),
      authorKind: "agent",
      authorId: scope.threadId,
      ...(input.note !== undefined ? { note: input.note } : {}),
      streamEvent: {
        ...scope.streamEvent,
        ...(input.note ? { summary: input.note } : {}),
      },
    });
    this.#emitChanged({
      artifactId: updated.artifact.id,
      threadId: scope.threadId,
      ...(scope.roomId ? { roomId: scope.roomId } : {}),
    });
    return updated;
  }

  async restoreFromCli(input: RestoreArtifactFromCliInput): Promise<ArtifactDetail> {
    const scope = await this.#resolveCallerScope(input);
    const restored = await this.#store.restoreVersion({
      artifactId: input.artifactId,
      targetVersion: input.targetVersion,
      baseVersion: input.baseVersion,
      ...(input.note !== undefined ? { note: input.note } : {}),
      authorKind: "agent",
      authorId: scope.threadId,
      streamEvent: {
        ...scope.streamEvent,
        ...(input.note ? { summary: input.note } : {}),
      },
    });
    this.#emitChanged({
      artifactId: restored.artifact.id,
      threadId: scope.threadId,
      ...(scope.roomId ? { roomId: scope.roomId } : {}),
    });
    return restored;
  }

  sweepTrash(nowMs?: number): Promise<SweepArtifactsTrashResult> {
    return this.#store.sweepTrash(nowMs);
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    if (this.#sweepTimer) {
      clearInterval(this.#sweepTimer);
      this.#sweepTimer = undefined;
    }
    this.#changeListeners.clear();
    this.#activeTurnResolvers.clear();
    this.#threadCwdResolvers.clear();
    if (this.#ownsStore) {
      this.#store.close();
    }
  }
}
