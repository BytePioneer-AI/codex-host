import { lstat, readFile, readdir, realpath } from "node:fs/promises";
import { applyAgentPolicies, scanAgentPolicies } from "./agent-policy.js";
import {
  importWorkspaceBatch as importWorkspaceBatchFiles,
  scanHistoricalSessionDeliverables,
  type ScannableThreadSource,
} from "./session-scanner.js";
import path from "node:path";

import {
  ArtifactsStore,
  ArtifactsStoreError,
  isTextMediaType,
  validateWorkspaceSyncRelPath,
  type ArtifactFileWriteInput,
  type ArtifactPatchInput,
  type ArtifactSharesListResult,
  type ArtifactSharesRemoveResult,
  type ArtifactStreamEventScopeInput,
  type DeleteArtifactCommentDraftResult,
  type SweepArtifactsTrashResult,
} from "@codexhost/mapping-store";
import {
  ARTIFACT_DISK_FILE_MAX_BYTES,
  ARTIFACT_ERROR_CODES,
  ARTIFACT_INLINE_FILE_MAX_BYTES,
  ARTIFACT_VERSION_MAX_BYTES,
  ARTIFACT_VERSION_MAX_FILES,
  artifactCommentIdSchema,
  artifactIdSchema,
  artifactListBySourceUiCardsParamsSchema,
  artifactPromoteFromUiCardParamsSchema,
  artifactWorkspaceSyncParamsSchema,
  groupRoomIdSchema,
  hostThreadIdSchema,
  isBinaryArtifactPath,
  normalizeArtifactRelPath,
  type ArtifactAgentPolicyApplyParams,
  type ArtifactAgentPolicyApplyResult,
  type ArtifactAgentPolicyScanResult,
  type ArtifactCommentRecord,
  type ArtifactCommentsCreateDraftParams,
  type ArtifactCommentsDeleteDraftParams,
  type ArtifactCommentsListParams,
  type ArtifactCommentsListResult,
  type ArtifactCommentsMarkSentParams,
  type ArtifactCommentsReplyParams,
  type ArtifactCommentsResolveParams,
  type ArtifactCommentsUpdateDraftParams,
  type ArtifactCreateUserParams,
  type ArtifactDetail,
  type ArtifactDiffResult,
  type ArtifactDiffVersionsParams,
  type ArtifactGetManifestParams,
  type ArtifactImportWorkspaceBatchParams,
  type ArtifactImportWorkspaceBatchResult,
  type ArtifactScanSessionsParams,
  type ArtifactScanSessionsResult,
  type ArtifactGetParams,
  type ArtifactKind,
  type ArtifactListBySourceUiCardsParams,
  type ArtifactListBySourceUiCardsResult,
  type ArtifactListEventsForScopeParams,
  type ArtifactListEventsForScopeResult,
  type ArtifactListParams,
  type ArtifactListResult,
  type ArtifactListVersionsParams,
  type ArtifactListVersionsResult,
  type ArtifactManifest,
  type ArtifactOpenLocalParams,
  type ArtifactOpenLocalResult,
  type ArtifactPromoteFromUiCardParams,
  type ArtifactPromoteFromUiCardResult,
  type ArtifactReadFileParams,
  type ArtifactReadFileResult,
  type ArtifactRenameParams,
  type ArtifactRestoreVersionParams,
  type ArtifactShareRecord,
  type ArtifactSharesListParams,
  type ArtifactSharesRemoveParams,
  type ArtifactSharesUpsertParams,
  type ArtifactSummary,
  type ArtifactUpdateUserEditParams,
  type ArtifactWorkspaceSyncParams,
  type ArtifactWorkspaceSyncResult,
  type GroupRoomId,
  type HostThreadId,
  type UiCardId,
  type UiCardRecord,
} from "@codexhost/shared-contracts";

import { DelegationControlError } from "../delegation-types.js";
import type { GroupLocalFileOpener } from "../group-local-files.js";
import { openLocalArtifact } from "./open-local.js";
import { createUserArtifact } from "./user-create.js";

const SWEEP_INTERVAL_MS = 24 * 60 * 60 * 1_000;

export interface ArtifactsChangedPayload {
  readonly artifactId?: string | undefined;
  readonly threadId?: string | undefined;
  readonly roomId?: string | undefined;
}

export type ArtifactActiveTurnResolver = (
  threadId: HostThreadId,
) => Promise<string | null | undefined> | string | null | undefined;

// File input always uses cwd, including projectless Threads and worktrees.
type ArtifactThreadCwd =
  | string
  | { readonly cwd: string; readonly projectless: true }
  | { readonly cwd: string; readonly projectPath: string | null }
  | null
  | undefined;

export type ArtifactThreadCwdResolver = (
  threadId: HostThreadId,
  purpose?: "project" | "file",
) => Promise<ArtifactThreadCwd> | ArtifactThreadCwd;

export interface ResolvedArtifactGroupContext {
  readonly roomId: GroupRoomId;
  readonly groupSeq?: number | undefined;
}

export type ArtifactUiCardLookup = (cardId: UiCardId) => Promise<UiCardRecord | null>;

export interface ArtifactsServiceOptions {
  readonly directory?: string | undefined;
  readonly store?: ArtifactsStore | undefined;
  readonly changed?: ((event: ArtifactsChangedPayload) => void) | undefined;
  readonly getUiCard?: ArtifactUiCardLookup | undefined;
  readonly resolveActiveTurnId?: ArtifactActiveTurnResolver | undefined;
  readonly resolveFallbackTurnId?: ArtifactActiveTurnResolver | undefined;
  readonly resolveThreadCwd?: ArtifactThreadCwdResolver | undefined;
  readonly resolveGroupContextForThread?:
    | ((
        threadId: HostThreadId,
        roomId?: GroupRoomId,
      ) => Promise<ResolvedArtifactGroupContext | null>)
    | undefined;
  readonly listScannableSessions?: (() => Promise<readonly ScannableThreadSource[]>) | undefined;
  readonly sweepIntervalMs?: number | undefined;
  readonly now?: (() => Date) | undefined;
  readonly diagnose?: ((error: unknown) => void) | undefined;
  readonly localFileOpener?: GroupLocalFileOpener | undefined;
  readonly platform?: NodeJS.Platform | undefined;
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
  readonly workspaceSyncPath?: string | undefined;
  readonly bindWorkspace?: boolean | undefined;
  readonly sourceDiskPath?: string | undefined;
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

export type DeleteArtifactFromCliDisposition = "unregistered" | "trashed";

export interface DeleteArtifactFromCliResult {
  readonly disposition: DeleteArtifactFromCliDisposition;
  readonly artifact: ArtifactSummary;
}

export interface ListArtifactCommentsFromCliInput {
  readonly threadId: string;
  readonly roomId?: string | undefined;
  readonly artifactId?: string | undefined;
  readonly includeResolved?: boolean | undefined;
}

export interface ReplyArtifactCommentFromCliInput {
  readonly threadId: string;
  readonly roomId?: string | undefined;
  readonly commentId: string;
  readonly body: string;
}

export interface ResolveArtifactCommentFromCliInput {
  readonly threadId: string;
  readonly roomId?: string | undefined;
  readonly commentId: string;
  readonly resolved?: boolean | undefined;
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

function resolveDefaultEntryPathForKind(kind: ArtifactKind, filePaths: readonly string[]): string {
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
  readonly #uiCardLookups = new Set<ArtifactUiCardLookup>();
  readonly #promoteChains = new Map<string, Promise<void>>();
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
    if (options.getUiCard) {
      this.#uiCardLookups.add(options.getUiCard);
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

  registerUiCardLookup(lookup: ArtifactUiCardLookup): () => void {
    this.#uiCardLookups.add(lookup);
    return () => {
      this.#uiCardLookups.delete(lookup);
    };
  }

  #serializePromote<T>(cardId: string, work: () => Promise<T>): Promise<T> {
    const previous = this.#promoteChains.get(cardId) ?? Promise.resolve();
    const run = previous.then(work, work);
    const tail = run.then(
      () => undefined,
      () => undefined,
    );
    this.#promoteChains.set(cardId, tail);
    void tail.finally(() => {
      if (this.#promoteChains.get(cardId) === tail) {
        this.#promoteChains.delete(cardId);
      }
    });
    return run;
  }

  async #lookupUiCard(cardId: UiCardId): Promise<UiCardRecord | null> {
    if (this.#uiCardLookups.size === 0) {
      throw new ArtifactsStoreError(
        ARTIFACT_ERROR_CODES.PROMOTE_UNSUPPORTED,
        "UI Card lookup is unavailable on this Host Runtime",
      );
    }
    for (const lookup of this.#uiCardLookups) {
      const found = await lookup(cardId);
      if (found) return found;
    }
    return null;
  }

  #emitChangedForArtifactId(artifactId: string): void {
    try {
      const detail = this.#store.get({ artifactId, includeDeleted: true });
      this.#emitChanged(this.#summaryChangedEvent(detail.artifact));
    } catch {
      this.#emitChanged({ artifactId });
    }
  }

  async #isCallerMemberOfRoom(
    threadId: HostThreadId,
    roomId: string,
    explicitRoomId?: GroupRoomId,
  ): Promise<boolean> {
    const parsedRoom = groupRoomIdSchema.safeParse(roomId);
    if (!parsedRoom.success) return false;
    if (this.#options.resolveGroupContextForThread) {
      const ctx = await this.#options.resolveGroupContextForThread(threadId, parsedRoom.data);
      return ctx !== null && ctx.roomId === parsedRoom.data;
    }
    return explicitRoomId !== undefined && explicitRoomId === parsedRoom.data;
  }

  async #isCommentVisibleToCaller(
    comment: ArtifactCommentRecord,
    callerThreadId: HostThreadId,
    explicitRoomId?: GroupRoomId,
  ): Promise<boolean> {
    if (comment.status === "draft") return false;
    const target = comment.targetScope;
    if (target) {
      if (target.scopeKind === "thread") {
        return target.threadId === callerThreadId;
      }
      if (target.roomId) {
        if (await this.#isCallerMemberOfRoom(callerThreadId, target.roomId, explicitRoomId)) {
          return true;
        }
      }
      return target.threadId !== undefined && target.threadId === callerThreadId;
    }

    try {
      const detail = this.#store.get({ artifactId: comment.artifactId, includeDeleted: true });
      if (detail.artifact.originThreadId === callerThreadId) return true;
      if (detail.artifact.originRoomId) {
        return this.#isCallerMemberOfRoom(
          callerThreadId,
          detail.artifact.originRoomId,
          explicitRoomId,
        );
      }
    } catch {
      return false;
    }
    return false;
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

  async #resolveThreadWorkspace(
    threadId: HostThreadId,
    purpose: "project" | "file" = "project",
  ): Promise<{ projectPath: string | null; workspaceRoot: string | null }> {
    // An assigned Thread may know its cwd before another owner resolves the project.
    let workspaceRoot: string | null = null;
    for (const resolver of this.#threadCwdResolvers) {
      try {
        const candidate = await resolver(threadId, purpose);
        if (!candidate) continue;
        const cwd = (typeof candidate === "string" ? candidate : candidate.cwd).trim();
        if (!cwd) continue;
        if (typeof candidate === "string" && workspaceRoot) continue;
        workspaceRoot ??= path.resolve(cwd);
        if (purpose === "file" || typeof candidate === "string")
          return { workspaceRoot, projectPath: workspaceRoot };
        if ("projectless" in candidate) return { workspaceRoot: null, projectPath: null };
        const project = candidate.projectPath?.trim();
        if (project) return { workspaceRoot, projectPath: path.resolve(project) };
      } catch (error) {
        this.#options.diagnose?.(error);
      }
    }
    return { workspaceRoot, projectPath: null };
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
    readonly workspaceRoot: string | null;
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

    const workspace = await this.#resolveThreadWorkspace(threadId);
    const explicitTurnId = input.turnId?.trim();
    const resolvedTurnId = explicitTurnId || (await this.#resolveActiveTurnId(threadId)) || null;
    const anchorAfterItemId = input.anchorAfterItemId?.trim() || null;

    if (this.#options.resolveGroupContextForThread) {
      const groupContext = await this.#options.resolveGroupContextForThread(threadId, parsedRoomId);
      if (groupContext) {
        return {
          threadId,
          roomId: groupContext.roomId,
          ...workspace,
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
        ...workspace,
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
      ...workspace,
      streamEvent: {
        scopeKind: "thread",
        threadId,
        turnId: resolvedTurnId,
        anchorAfterItemId,
      },
    };
  }

  async #requireWorkspaceRootRealPath(threadId: HostThreadId): Promise<string> {
    const { workspaceRoot: cwd } = await this.#resolveThreadWorkspace(threadId, "file");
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
    const visitedDirs = new Set<string>([dirReal]);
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
          if (visitedDirs.has(entryReal)) {
            continue;
          }
          visitedDirs.add(entryReal);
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
    if (params.version === undefined) {
      const synced = await this.#store.syncWorkspaceIfDiskAhead(params.artifactId);
      if (synced) {
        this.#emitChanged(this.#summaryChangedEvent(synced.artifact));
        return synced;
      }
    }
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

  async createUser(params: ArtifactCreateUserParams): Promise<ArtifactDetail> {
    const created = await createUserArtifact(this.#store, params);
    this.#emitChanged(this.#summaryChangedEvent(created.artifact));
    return created;
  }

  async updateUserEdit(params: ArtifactUpdateUserEditParams): Promise<ArtifactDetail> {
    const existing = this.#store.get({ artifactId: params.artifactId, includeDeleted: true });
    const entryPath = existing.artifact.entryPath;
    const entryFile = existing.files.find((file) => file.path === entryPath);
    if (
      isBinaryArtifactPath(entryPath) ||
      (entryFile !== undefined && !isTextMediaType(entryFile.mediaType))
    ) {
      throw new ArtifactsStoreError(
        ARTIFACT_ERROR_CODES.UNSUPPORTED_MEDIA_TYPE,
        `Cannot apply text edit to binary artifact entry "${entryPath}"`,
        {
          artifactId: params.artifactId,
          entryPath,
          ...(entryFile !== undefined ? { mediaType: entryFile.mediaType } : {}),
        },
      );
    }
    const updated = await this.#store.update({
      artifactId: params.artifactId,
      baseVersion: params.baseVersion,
      files: [{ path: entryPath, data: params.content }],
      authorKind: "user",
      ...(params.note !== undefined ? { note: params.note } : {}),
    });
    await this.#store.syncWorkspaceIfArtifactAhead(updated.artifact.id);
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
    await this.#store.syncWorkspaceIfArtifactAhead(restored.artifact.id);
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

  // ---- Wave 2: Promote from HTML UI Card ----

  async promoteFromUiCard(
    params: ArtifactPromoteFromUiCardParams,
  ): Promise<ArtifactPromoteFromUiCardResult> {
    const parsed = artifactPromoteFromUiCardParamsSchema.parse(params);
    return this.#serializePromote(parsed.cardId, async () => {
      const existing = this.#store.findBySourceUiCardId(parsed.cardId);
      if (existing) {
        return {
          created: false,
          ...(existing.deletedAt !== null ? { inTrash: true } : {}),
          artifact: existing,
        };
      }

      const card = await this.#lookupUiCard(parsed.cardId);
      if (!card) {
        throw new ArtifactsStoreError(
          ARTIFACT_ERROR_CODES.NOT_FOUND,
          `UI Card not found: ${parsed.cardId}`,
          { cardId: parsed.cardId },
        );
      }
      if (card.payload.kind !== "html") {
        throw new ArtifactsStoreError(
          ARTIFACT_ERROR_CODES.PROMOTE_UNSUPPORTED,
          `Only HTML UI cards can be promoted to Artifacts (got "${card.payload.kind}")`,
          { cardId: card.cardId, kind: card.payload.kind },
        );
      }

      const html = card.payload.html;
      const containsCardBridgeCalls = html.includes("window.codexhostUi");
      const title = parsed.title ?? card.payload.title;

      let originThreadId: HostThreadId | null = null;
      let originRoomId: string | null = null;
      let streamEvent: ArtifactStreamEventScopeInput;

      if (card.scope.kind === "group") {
        originRoomId = card.scope.roomId;
        originThreadId = card.scope.senderThreadId ?? null;
        streamEvent = {
          scopeKind: "group",
          roomId: card.scope.roomId,
          threadId: originThreadId,
          groupSeq: card.scope.seq ?? null,
        };
      } else {
        originThreadId = card.scope.threadId;
        streamEvent = {
          scopeKind: "thread",
          threadId: card.scope.threadId,
          turnId: card.scope.turnId ?? null,
          anchorAfterItemId: card.scope.anchorAfterItemId ?? null,
        };
      }

      const detail = await this.#store.create({
        kind: "web",
        title,
        entryPath: "index.html",
        files: [{ path: "index.html", data: html, mediaType: "text/html" }],
        ...(originThreadId ? await this.#resolveThreadWorkspace(originThreadId) : {}),
        originThreadId,
        originRoomId,
        sourceUiCardId: card.cardId,
        authorKind: "promote",
        authorId: null,
        note: `Promoted from UI card ${card.cardId}`,
        streamEvent,
      });

      this.#emitChanged(this.#summaryChangedEvent(detail.artifact));
      return {
        created: true,
        artifact: detail.artifact,
        containsCardBridgeCalls,
      };
    });
  }

  async listBySourceUiCards(
    params: ArtifactListBySourceUiCardsParams,
  ): Promise<ArtifactListBySourceUiCardsResult> {
    const parsed = artifactListBySourceUiCardsParamsSchema.parse(params);
    return {
      items: this.#store.listBySourceUiCards(parsed.cardIds),
    };
  }

  // ---- Wave 3: Comments ----

  async listComments(params: ArtifactCommentsListParams = {}): Promise<ArtifactCommentsListResult> {
    return this.#store.listComments(params);
  }

  async createCommentDraft(
    params: ArtifactCommentsCreateDraftParams,
  ): Promise<ArtifactCommentRecord> {
    const created = await this.#store.createCommentDraft(params);
    this.#emitChangedForArtifactId(created.artifactId);
    return created;
  }

  async updateCommentDraft(
    params: ArtifactCommentsUpdateDraftParams,
  ): Promise<ArtifactCommentRecord> {
    const updated = await this.#store.updateCommentDraft(params);
    this.#emitChangedForArtifactId(updated.artifactId);
    return updated;
  }

  async deleteCommentDraft(
    params: ArtifactCommentsDeleteDraftParams,
  ): Promise<DeleteArtifactCommentDraftResult> {
    const deleted = this.#store.deleteCommentDraft(params);
    this.#emitChangedForArtifactId(deleted.artifactId);
    return deleted;
  }

  async markCommentsSent(
    params: ArtifactCommentsMarkSentParams,
  ): Promise<ArtifactCommentsListResult> {
    const result = await this.#store.markCommentsSent(params);
    const notified = new Set<string>();
    for (const comment of result.comments) {
      if (!notified.has(comment.artifactId)) {
        notified.add(comment.artifactId);
        this.#emitChangedForArtifactId(comment.artifactId);
      }
    }
    return result;
  }

  async replyComment(params: ArtifactCommentsReplyParams): Promise<ArtifactCommentRecord> {
    const updated = await this.#store.replyComment(params);
    this.#emitChangedForArtifactId(updated.artifactId);
    return updated;
  }

  async resolveComment(params: ArtifactCommentsResolveParams): Promise<ArtifactCommentRecord> {
    const updated = await this.#store.resolveComment(params);
    this.#emitChangedForArtifactId(updated.artifactId);
    return updated;
  }

  // ---- Wave 3: Workspace .md Sync ----

  async workspaceSync(params: ArtifactWorkspaceSyncParams): Promise<ArtifactWorkspaceSyncResult> {
    const parsed = artifactWorkspaceSyncParamsSchema.parse(params);
    const existing = this.#store.get({ artifactId: parsed.artifactId });
    const projectPath = this.#store.workspaceRoot(parsed.artifactId);
    if (!projectPath || !path.isAbsolute(projectPath)) {
      throw new ArtifactsStoreError(
        ARTIFACT_ERROR_CODES.WORKSPACE_SYNC_FORBIDDEN_PATH,
        `Artifact ${parsed.artifactId} does not have a valid absolute projectPath`,
      );
    }
    let realProjectPath: string;
    try {
      realProjectPath = await realpath(projectPath);
      const info = await lstat(realProjectPath);
      if (!info.isDirectory() || path.dirname(realProjectPath) === realProjectPath) {
        throw new Error("invalid project root");
      }
    } catch {
      throw new ArtifactsStoreError(
        ARTIFACT_ERROR_CODES.WORKSPACE_SYNC_FORBIDDEN_PATH,
        `Artifact projectPath "${projectPath}" is not an accessible workspace directory`,
      );
    }

    const result = await this.#store.workspaceSync(parsed);
    if (
      parsed.action === "bind" ||
      parsed.action === "unbind" ||
      parsed.action === "pull" ||
      parsed.action === "push"
    ) {
      this.#emitChanged(this.#summaryChangedEvent(result.detail?.artifact ?? existing.artifact));
    }
    return result;
  }

  // ---- Wave 4: Share Ledger Persistence ----

  async listShares(params: ArtifactSharesListParams = {}): Promise<ArtifactSharesListResult> {
    return this.#store.listShares(params);
  }

  async upsertShare(params: ArtifactSharesUpsertParams): Promise<ArtifactShareRecord> {
    const record = this.#store.upsertShare(params);
    this.#emitChangedForArtifactId(record.artifactId);
    return record;
  }

  async removeShare(params: ArtifactSharesRemoveParams): Promise<ArtifactSharesRemoveResult> {
    const result = this.#store.removeShare(params);
    if (result.removed) {
      this.#emitChangedForArtifactId(result.artifactId);
    }
    return result;
  }

  async openLocal(params: ArtifactOpenLocalParams): Promise<ArtifactOpenLocalResult> {
    return openLocalArtifact(this.#store, params, {
      localFileOpener: this.#options.localFileOpener,
      platform: this.#options.platform,
    });
  }

  // ---- CLI Comments Operations (strictly hideDrafts: true + caller scope isolation) ----

  async listCommentsFromCli(
    input: ListArtifactCommentsFromCliInput,
  ): Promise<ArtifactCommentsListResult> {
    const parsedThread = hostThreadIdSchema.safeParse(input.threadId);
    if (!parsedThread.success) throw invalid("threadId is invalid");
    const callerThreadId = parsedThread.data;

    let explicitRoomId: GroupRoomId | undefined;
    if (input.roomId !== undefined) {
      const checked = groupRoomIdSchema.safeParse(input.roomId);
      if (!checked.success) throw invalid("roomId is invalid");
      explicitRoomId = checked.data;
    }

    let artifactId: string | undefined;
    if (input.artifactId !== undefined) {
      const checked = artifactIdSchema.safeParse(input.artifactId);
      if (!checked.success) throw invalid("artifactId is invalid");
      artifactId = checked.data;
    }

    const raw = await this.#store.listComments({
      ...(artifactId !== undefined ? { artifactId } : {}),
      ...(input.includeResolved !== undefined ? { includeResolved: input.includeResolved } : {}),
      hideDrafts: true,
    });
    const visible: ArtifactCommentRecord[] = [];
    for (const comment of raw.comments) {
      if (await this.#isCommentVisibleToCaller(comment, callerThreadId, explicitRoomId)) {
        visible.push(comment);
      }
    }
    return { comments: visible };
  }

  async replyCommentFromCli(
    input: ReplyArtifactCommentFromCliInput,
  ): Promise<ArtifactCommentRecord> {
    const parsedThread = hostThreadIdSchema.safeParse(input.threadId);
    if (!parsedThread.success) throw invalid("threadId is invalid");
    const callerThreadId = parsedThread.data;
    const parsedCommentId = artifactCommentIdSchema.safeParse(input.commentId);
    if (!parsedCommentId.success) throw invalid("commentId is invalid");
    let explicitRoomId: GroupRoomId | undefined;
    if (input.roomId !== undefined) {
      const checked = groupRoomIdSchema.safeParse(input.roomId);
      if (!checked.success) throw invalid("roomId is invalid");
      explicitRoomId = checked.data;
    }

    const existing = await this.#store.getComment(parsedCommentId.data);
    if (!existing || existing.status === "draft") {
      throw new ArtifactsStoreError(
        ARTIFACT_ERROR_CODES.COMMENT_NOT_FOUND,
        `Artifact comment not found: ${parsedCommentId.data}`,
      );
    }
    const visible = await this.#isCommentVisibleToCaller(existing, callerThreadId, explicitRoomId);
    if (!visible) {
      throw forbidden(`Comment ${parsedCommentId.data} is not accessible from this session`);
    }

    const updated = await this.#store.replyComment({
      commentId: parsedCommentId.data,
      body: input.body,
      authorKind: "agent",
      authorId: callerThreadId,
    });
    this.#emitChangedForArtifactId(updated.artifactId);
    return updated;
  }

  async resolveCommentFromCli(
    input: ResolveArtifactCommentFromCliInput,
  ): Promise<ArtifactCommentRecord> {
    const parsedThread = hostThreadIdSchema.safeParse(input.threadId);
    if (!parsedThread.success) throw invalid("threadId is invalid");
    const callerThreadId = parsedThread.data;
    const parsedCommentId = artifactCommentIdSchema.safeParse(input.commentId);
    if (!parsedCommentId.success) throw invalid("commentId is invalid");
    let explicitRoomId: GroupRoomId | undefined;
    if (input.roomId !== undefined) {
      const checked = groupRoomIdSchema.safeParse(input.roomId);
      if (!checked.success) throw invalid("roomId is invalid");
      explicitRoomId = checked.data;
    }

    const existing = await this.#store.getComment(parsedCommentId.data);
    if (!existing || existing.status === "draft") {
      throw new ArtifactsStoreError(
        ARTIFACT_ERROR_CODES.COMMENT_NOT_FOUND,
        `Artifact comment not found: ${parsedCommentId.data}`,
      );
    }
    const visible = await this.#isCommentVisibleToCaller(existing, callerThreadId, explicitRoomId);
    if (!visible) {
      throw forbidden(`Comment ${parsedCommentId.data} is not accessible from this session`);
    }

    const updated = await this.#store.resolveComment({
      commentId: parsedCommentId.data,
      resolved: input.resolved ?? true,
      resolvedBy: callerThreadId,
    });
    this.#emitChangedForArtifactId(updated.artifactId);
    return updated;
  }

  // ---- CLI Operations ----

  async #resolveCreateWorkspaceSyncPath(
    projectPath: string | null,
    kind: ArtifactKind,
    input: CreateArtifactFromCliInput,
    normalizedEntryPath?: string,
  ): Promise<string | null> {
    const explicit = input.workspaceSyncPath?.trim();
    const requested = explicit !== undefined || input.bindWorkspace === true;
    if (!requested) return null;

    if (!projectPath || !path.isAbsolute(projectPath)) {
      throw new ArtifactsStoreError(
        ARTIFACT_ERROR_CODES.WORKSPACE_SYNC_FORBIDDEN_PATH,
        "Workspace binding requires a valid absolute projectPath for the calling session",
      );
    }

    let projectRootReal: string;
    try {
      projectRootReal = await realpath(projectPath);
      const info = await lstat(projectRootReal);
      if (!info.isDirectory() || path.dirname(projectRootReal) === projectRootReal) {
        throw new Error("invalid project root");
      }
    } catch {
      throw new ArtifactsStoreError(
        ARTIFACT_ERROR_CODES.WORKSPACE_SYNC_FORBIDDEN_PATH,
        `Session projectPath "${projectPath}" is not an accessible workspace directory`,
      );
    }

    let rawRelPath: string;
    if (explicit !== undefined) {
      if (explicit.length === 0) {
        throw new ArtifactsStoreError(
          ARTIFACT_ERROR_CODES.WORKSPACE_SYNC_FORBIDDEN_PATH,
          "workspaceSyncPath must be a non-empty relative path",
        );
      }
      rawRelPath = explicit;
    } else {
      const candidateDiskPath =
        input.sourceDiskPath ??
        input.diskFiles?.find((entry) => entry.path === input.entryPath)?.diskPath ??
        (input.diskFiles?.length === 1 ? input.diskFiles[0]?.diskPath : undefined);
      if (!candidateDiskPath) {
        throw new ArtifactsStoreError(
          ARTIFACT_ERROR_CODES.WORKSPACE_SYNC_FORBIDDEN_PATH,
          "bindWorkspace requires a local --file path inside projectPath or an explicit workspaceSyncPath",
        );
      }
      const absCandidate = path.isAbsolute(candidateDiskPath)
        ? candidateDiskPath
        : path.resolve(projectRootReal, candidateDiskPath);
      let fileReal: string;
      try {
        fileReal = await realpath(absCandidate);
      } catch {
        throw new ArtifactsStoreError(
          ARTIFACT_ERROR_CODES.WORKSPACE_SYNC_FORBIDDEN_PATH,
          `Workspace bind source file does not exist or is unreadable: "${candidateDiskPath}"`,
        );
      }
      if (!isWithinRoot(fileReal, projectRootReal)) {
        throw new ArtifactsStoreError(
          ARTIFACT_ERROR_CODES.WORKSPACE_SYNC_FORBIDDEN_PATH,
          `Workspace bind source file "${candidateDiskPath}" escapes project root`,
        );
      }
      rawRelPath = path.relative(projectRootReal, fileReal).split(path.sep).join("/");
    }

    const validatedRelPath = this.#store.validateWorkspaceSyncTarget(
      projectRootReal,
      rawRelPath,
      kind,
    );
    if (normalizedEntryPath !== undefined) {
      validateWorkspaceSyncRelPath(validatedRelPath, kind, normalizedEntryPath);
    }
    return validatedRelPath;
  }

  async createFromCli(input: CreateArtifactFromCliInput): Promise<ArtifactDetail> {
    const scope = await this.#resolveCallerScope(input);
    const kind = input.kind ?? "document";
    let normalizedEntryPath: string | undefined;
    if (input.entryPath !== undefined) {
      const normalized = normalizeArtifactRelPath(input.entryPath);
      if (!normalized) {
        throw new ArtifactsStoreError(
          ARTIFACT_ERROR_CODES.INVALID_PATH,
          `Invalid artifact entry path: "${input.entryPath}"`,
          { path: input.entryPath },
        );
      }
      normalizedEntryPath = normalized;
    }
    const boundRelPath = await this.#resolveCreateWorkspaceSyncPath(
      scope.workspaceRoot,
      kind,
      input,
      normalizedEntryPath,
    );
    const files = await this.#materializeCliFiles(scope.threadId, input);
    if (boundRelPath !== null && normalizedEntryPath === undefined && files.length > 0) {
      const effectiveEntryPath = resolveDefaultEntryPathForKind(
        kind,
        files.map((file) => file.path),
      );
      validateWorkspaceSyncRelPath(boundRelPath, kind, effectiveEntryPath);
    }
    let created = await this.#store.create({
      kind,
      title: input.title,
      ...(normalizedEntryPath !== undefined ? { entryPath: normalizedEntryPath } : {}),
      files,
      projectPath: scope.projectPath,
      workspaceRoot: scope.workspaceRoot,
      originThreadId: scope.threadId,
      originRoomId: scope.roomId,
      ...(boundRelPath !== null ? { workspaceSyncPath: boundRelPath } : {}),
      authorKind: "agent",
      authorId: scope.threadId,
      ...(input.note !== undefined ? { note: input.note } : {}),
      streamEvent: {
        ...scope.streamEvent,
        ...(input.note ? { summary: input.note } : {}),
      },
    });
    if (boundRelPath !== null) {
      const bindResult = await this.#store.workspaceSync({
        artifactId: created.artifact.id,
        action: "bind",
        relPath: boundRelPath,
      });
      if (bindResult.state === "missing") {
        const pushResult = await this.#store.workspaceSync({
          artifactId: created.artifact.id,
          action: "push",
          baseVersion: created.artifact.headVersion,
          expectedDiskSha256: null,
        });
        created = pushResult.detail ?? created;
      } else {
        created = bindResult.detail ?? created;
      }
    }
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
    await this.#store.syncWorkspaceIfArtifactAhead(updated.artifact.id);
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
    await this.#store.syncWorkspaceIfArtifactAhead(restored.artifact.id);
    this.#emitChanged({
      artifactId: restored.artifact.id,
      threadId: scope.threadId,
      ...(scope.roomId ? { roomId: scope.roomId } : {}),
    });
    return restored;
  }

  async deleteFromCli(artifactId: string): Promise<DeleteArtifactFromCliResult> {
    const existing = this.#store.get({ artifactId, includeDeleted: true });
    if (existing.artifact.workspaceSyncPath !== null) {
      const deleted = this.#store.delete(artifactId);
      this.#store.purgeDeleted(artifactId);
      void this.#store.sweepTrash().catch((error) => this.#options.diagnose?.(error));
      this.#emitChanged(this.#summaryChangedEvent(deleted));
      return {
        disposition: "unregistered",
        artifact: existing.artifact,
      };
    }
    const summary = await this.delete(artifactId);
    return {
      disposition: "trashed",
      artifact: summary,
    };
  }

  sweepTrash(nowMs?: number): Promise<SweepArtifactsTrashResult> {
    return this.#store.sweepTrash(nowMs);
  }

  scanAgentPolicies(): ArtifactAgentPolicyScanResult {
    return scanAgentPolicies();
  }

  applyAgentPolicies(input: ArtifactAgentPolicyApplyParams): ArtifactAgentPolicyApplyResult {
    return applyAgentPolicies(input);
  }

  async scanSessionDeliverables(
    input: ArtifactScanSessionsParams = {},
  ): Promise<ArtifactScanSessionsResult> {
    const sessions = this.#options.listScannableSessions
      ? await this.#options.listScannableSessions()
      : [];
    return scanHistoricalSessionDeliverables({
      sessions,
      store: this.#store,
      sinceDays: input.sinceDays,
      ...(this.#options.now ? { now: this.#options.now } : {}),
    });
  }

  async importWorkspaceBatch(
    input: ArtifactImportWorkspaceBatchParams,
  ): Promise<ArtifactImportWorkspaceBatchResult> {
    return importWorkspaceBatchFiles({
      items: input.items,
      store: this.#store,
      emitChanged: (event) => this.#emitChanged(event),
    });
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
    this.#uiCardLookups.clear();
    this.#promoteChains.clear();
    if (this.#ownsStore) {
      this.#store.close();
    }
  }
}
