import path from "node:path";
import type { DatabaseSync, SQLInputValue } from "node:sqlite";

import {
  ARTIFACT_DEFAULT_LIST_LIMIT,
  ARTIFACT_DISK_FILE_MAX_BYTES,
  ARTIFACT_ERROR_CODES,
  ARTIFACT_MAX_LIST_LIMIT,
  ARTIFACT_MAX_PATCHES_PER_UPDATE,
  ARTIFACT_TRASH_RETENTION_DAYS,
  artifactDiffVersionsParamsSchema,
  artifactGetManifestParamsSchema,
  artifactGetParamsSchema,
  artifactIdSchema,
  artifactKindSchema,
  artifactListEventsForScopeParamsSchema,
  artifactListParamsSchema,
  artifactListVersionsParamsSchema,
  artifactReadFileParamsSchema,
  artifactRenameParamsSchema,
  artifactRestoreVersionParamsSchema,
  uiCardIdSchema,
  type ArtifactCommentRecord,
  type ArtifactCommentsCreateDraftParams,
  type ArtifactCommentsDeleteDraftParams,
  type ArtifactCommentsListResult,
  type ArtifactCommentsMarkSentParams,
  type ArtifactCommentsReplyParams,
  type ArtifactCommentsResolveParams,
  type ArtifactCommentsUpdateDraftParams,
  type ArtifactDetail,
  type ArtifactDiffFile,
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
  type ArtifactShareRecord,
  type ArtifactSharesListParams,
  type ArtifactSharesRemoveParams,
  type ArtifactSharesUpsertParams,
  type ArtifactStreamAction,
  type ArtifactSummary,
  type ArtifactWorkspaceSyncParams,
  type ArtifactWorkspaceSyncResult,
} from "@codexhost/shared-contracts";

import { ArtifactCasStore } from "./cas.js";
import {
  countSentCommentsByArtifactIds,
  createArtifactCommentDraft,
  deleteArtifactCommentDraft,
  getArtifactCommentById,
  listArtifactComments,
  markArtifactCommentsSent,
  replyArtifactComment,
  resolveArtifactComment,
  updateArtifactCommentDraft,
  type CommentsStoreContext,
  type DeleteArtifactCommentDraftResult,
  type ListArtifactCommentsInput,
} from "./comments.js";
import { buildArtifactDiffFile, isTextMediaType, looksBinaryBuffer } from "./diff.js";
import {
  ArtifactsStoreError,
  MonotonicUlidGenerator,
  countOccurrences,
  decodeListCursor,
  defaultEntryPathForKind,
  encodeListCursor,
  extractArtifactExcerpt,
  inferArtifactMediaType,
  normalizeAndValidateMediaType,
  normalizeNote,
  normalizeRelPathOrThrow,
  normalizeTitle,
  rowToFileEntry,
  rowToStreamEvent,
  rowToSummary,
  rowToVersionSummary,
  validateVersionBudget,
  type ArtifactFileWriteInput,
  type ArtifactPatchInput,
  type ArtifactRow,
  type ArtifactStreamEventRow,
  type ArtifactStreamEventScopeInput,
  type ArtifactVersionFileRow,
  type ArtifactVersionRow,
  type ArtifactsStoreOptions,
  type CreateArtifactInput,
  type PreparedFileEntry,
  type RestoreArtifactVersionInput,
  type SweepArtifactsTrashResult,
  type UpdateArtifactInput,
} from "./helpers.js";
import { openArtifactsDatabase } from "./schema.js";
import {
  listArtifactShares,
  listArtifactSharesByIds,
  removeArtifactShare,
  upsertArtifactShare,
  type ArtifactSharesListResult,
  type ArtifactSharesRemoveResult,
} from "./shares.js";
import {
  resolveContainedWorkspaceTarget,
  runArtifactWorkspaceSync,
  syncArtifactWorkspaceIfArtifactAhead,
  syncArtifactWorkspaceIfDiskAhead,
  type WorkspaceSyncStoreContext,
} from "./workspace-sync.js";

export { ArtifactsStoreError, extractArtifactExcerpt, inferArtifactMediaType };
export type {
  ArtifactFileWriteInput,
  ArtifactPatchInput,
  ArtifactStreamEventScopeInput,
  ArtifactsStoreOptions,
  CreateArtifactInput,
  RestoreArtifactVersionInput,
  SweepArtifactsTrashResult,
  UpdateArtifactInput,
};

const DAY_MS = 24 * 60 * 60 * 1_000;

/**
 * Independent SQLite (`node:sqlite` `DatabaseSync`) + SHA-256 CAS store for CodexHost Artifacts.
 * Persisted at `<artifactsDir>/artifacts.sqlite` and `<artifactsDir>/blobs/<aa>/<sha256>`.
 */
export class ArtifactsStore {
  readonly #directory: string;
  readonly #dbPath: string;
  readonly #cas: ArtifactCasStore;
  readonly #now: () => Date;
  readonly #ulid = new MonotonicUlidGenerator();
  #db: DatabaseSync | null = null;
  #closed = false;

  constructor(artifactsDirectory: string, options?: ArtifactsStoreOptions) {
    this.#directory = path.resolve(artifactsDirectory);
    this.#dbPath = path.join(this.#directory, "artifacts.sqlite");
    this.#cas = new ArtifactCasStore(this.#directory);
    this.#now = options?.now ?? (() => new Date());
  }

  get directory(): string {
    return this.#directory;
  }

  get databasePath(): string {
    return this.#dbPath;
  }

  get blobsDirectory(): string {
    return this.#cas.blobsDirectory;
  }

  #openDb(): DatabaseSync {
    if (this.#closed) {
      throw new Error("ArtifactsStore has been closed");
    }
    if (!this.#db) {
      this.#db = openArtifactsDatabase(this.#dbPath);
    }
    return this.#db;
  }

  close(): void {
    this.#closed = true;
    if (this.#db) {
      try {
        this.#db.close();
      } finally {
        this.#db = null;
      }
    }
  }

  #runInTransaction<T>(db: DatabaseSync, work: () => T): T {
    db.exec("BEGIN IMMEDIATE;");
    try {
      const result = work();
      db.exec("COMMIT;");
      return result;
    } catch (error) {
      try {
        db.exec("ROLLBACK;");
      } catch {
        // Ignore rollback failure.
      }
      throw error;
    }
  }

  #selectArtifactRow(db: DatabaseSync, artifactId: string): ArtifactRow | undefined {
    return db.prepare("SELECT * FROM artifacts WHERE id = ?").get(artifactId) as
      ArtifactRow | undefined;
  }

  #selectVersionRow(
    db: DatabaseSync,
    artifactId: string,
    version: number,
  ): ArtifactVersionRow | undefined {
    return db
      .prepare("SELECT * FROM artifact_versions WHERE artifact_id = ? AND version = ?")
      .get(artifactId, version) as ArtifactVersionRow | undefined;
  }

  #enrichSummaries(db: DatabaseSync, rows: readonly ArtifactRow[]): ArtifactSummary[] {
    if (rows.length === 0) return [];
    const ids = rows.map((row) => row.id);
    const sentCounts = countSentCommentsByArtifactIds(db, ids);
    const sharesById = listArtifactSharesByIds(db, ids);
    return rows.map((row) => ({
      ...rowToSummary(row),
      sentCommentCount: sentCounts.get(row.id) ?? 0,
      shares: sharesById.get(row.id) ?? [],
    }));
  }

  #enrichSummary(db: DatabaseSync, row: ArtifactRow): ArtifactSummary {
    return this.#enrichSummaries(db, [row])[0]!;
  }

  #commentsContext(db: DatabaseSync): CommentsStoreContext {
    return {
      db,
      cas: this.#cas,
      ulid: this.#ulid,
      now: this.#now,
      runInTransaction: (txDb, work) => this.#runInTransaction(txDb, work),
    };
  }

  #selectVersionFiles(
    db: DatabaseSync,
    artifactId: string,
    version: number,
  ): ArtifactVersionFileRow[] {
    return db
      .prepare(
        `SELECT rel_path, sha256, media_type, byte_length
         FROM artifact_version_files
         WHERE artifact_id = ? AND version = ?
         ORDER BY rel_path ASC`,
      )
      .all(artifactId, version) as unknown as ArtifactVersionFileRow[];
  }

  #insertStreamEvent(
    db: DatabaseSync,
    input: {
      readonly artifactId: string;
      readonly version: number;
      readonly action: ArtifactStreamAction;
      readonly scope: ArtifactStreamEventScopeInput;
      readonly createdAt: string;
      readonly nowMs: number;
    },
  ): string {
    const eventId = `aev_${this.#ulid.next(input.nowMs)}`;
    db.prepare(
      `INSERT INTO artifact_stream_events (
        id, artifact_id, version, action, scope_kind,
        thread_id, turn_id, anchor_after_item_id, room_id, group_seq,
        summary, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      eventId,
      input.artifactId,
      input.version,
      input.action,
      input.scope.scopeKind,
      input.scope.threadId ?? null,
      input.scope.turnId ?? null,
      input.scope.anchorAfterItemId ?? null,
      input.scope.roomId ?? null,
      input.scope.groupSeq ?? null,
      input.scope.summary ?? null,
      input.createdAt,
    );
    return eventId;
  }

  async #excerptForEntry(entry: PreparedFileEntry, fallbackTitle: string): Promise<string> {
    if (!isTextMediaType(entry.mediaType)) {
      return extractArtifactExcerpt(fallbackTitle);
    }
    const buf = entry.buffer ?? (await this.#cas.readAll(entry.sha256));
    if (looksBinaryBuffer(buf)) return extractArtifactExcerpt(fallbackTitle);
    return extractArtifactExcerpt(buf.toString("utf8"));
  }

  async create(input: CreateArtifactInput): Promise<ArtifactDetail> {
    const kindParsed = artifactKindSchema.safeParse(input.kind ?? "document");
    if (!kindParsed.success) {
      throw new ArtifactsStoreError(
        ARTIFACT_ERROR_CODES.UNSUPPORTED_MEDIA_TYPE,
        `Unsupported artifact kind: ${String(input.kind)}`,
      );
    }
    const kind = kindParsed.data;
    const title = normalizeTitle(input.title);
    const note = normalizeNote(input.note);
    if (!Array.isArray(input.files) || input.files.length === 0) {
      throw new ArtifactsStoreError(
        ARTIFACT_ERROR_CODES.INVALID_PATH,
        "Artifact creation requires at least one file",
      );
    }

    const seenPaths = new Set<string>();
    const prepared: PreparedFileEntry[] = [];
    for (const file of input.files) {
      const relPath = normalizeRelPathOrThrow(file.path);
      if (seenPaths.has(relPath)) {
        throw new ArtifactsStoreError(
          ARTIFACT_ERROR_CODES.INVALID_PATH,
          `Duplicate artifact file path: "${relPath}"`,
          { path: relPath },
        );
      }
      seenPaths.add(relPath);
      const mediaType = normalizeAndValidateMediaType(file.mediaType, relPath);
      const buffer = Buffer.isBuffer(file.data) ? file.data : Buffer.from(file.data, "utf8");
      if (buffer.byteLength > ARTIFACT_DISK_FILE_MAX_BYTES) {
        throw new ArtifactsStoreError(
          ARTIFACT_ERROR_CODES.TOO_LARGE,
          `Artifact file "${relPath}" exceeds ${ARTIFACT_DISK_FILE_MAX_BYTES} bytes`,
          { path: relPath, byteLength: buffer.byteLength, maxBytes: ARTIFACT_DISK_FILE_MAX_BYTES },
        );
      }
      const stored = await this.#cas.put(buffer);
      prepared.push({
        path: relPath,
        mediaType,
        sha256: stored.sha256,
        byteLength: stored.byteLength,
        buffer,
      });
    }

    const entryPath =
      input.entryPath !== undefined
        ? normalizeRelPathOrThrow(input.entryPath)
        : defaultEntryPathForKind(
            kind,
            prepared.map((entry) => entry.path),
          );
    const totalBytes = validateVersionBudget(prepared, entryPath);
    const entryFile = prepared.find((entry) => entry.path === entryPath)!;
    const excerpt = await this.#excerptForEntry(entryFile, title);

    const nowDate = this.#now();
    const nowMs = nowDate.getTime();
    const nowIso = nowDate.toISOString();
    const artifactId = `art_${this.#ulid.next(nowMs)}`;
    const authorKind = input.authorKind ?? "agent";
    const authorId = input.authorId ?? null;
    const projectPath = input.projectPath?.trim() ? input.projectPath.trim() : null;
    const originThreadId = input.originThreadId?.trim() ? input.originThreadId.trim() : null;
    const originRoomId = input.originRoomId?.trim() ? input.originRoomId.trim() : null;
    const sourceUiCardId = input.sourceUiCardId?.trim() ? input.sourceUiCardId.trim() : null;
    const workspaceSyncPath = input.workspaceSyncPath?.trim()
      ? input.workspaceSyncPath.trim()
      : null;

    const streamScope: ArtifactStreamEventScopeInput | undefined =
      input.streamEvent ??
      (originRoomId
        ? { scopeKind: "group", roomId: originRoomId, threadId: originThreadId }
        : originThreadId
          ? { scopeKind: "thread", threadId: originThreadId }
          : undefined);

    const db = this.#openDb();
    const existingId = this.#runInTransaction(db, (): string | null => {
      if (sourceUiCardId !== null) {
        const existingByCard = db
          .prepare("SELECT id FROM artifacts WHERE source_ui_card_id = ?")
          .get(sourceUiCardId) as { readonly id: string } | undefined;
        if (existingByCard) {
          return existingByCard.id;
        }
      }

      db.prepare(
        `INSERT INTO artifacts (
          id, kind, title, excerpt, entry_path,
          project_path, workspace_root, origin_thread_id, origin_room_id,
          source_ui_card_id, workspace_sync_path, workspace_sync_sha256,
          head_version, file_count, total_bytes,
          created_at, updated_at, deleted_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 1, ?, ?, ?, ?, NULL)`,
      ).run(
        artifactId,
        kind,
        title,
        excerpt,
        entryPath,
        projectPath,
        projectPath && input.workspaceRoot !== projectPath ? (input.workspaceRoot ?? null) : null,
        originThreadId,
        originRoomId,
        sourceUiCardId,
        workspaceSyncPath,
        prepared.length,
        totalBytes,
        nowIso,
        nowIso,
      );

      db.prepare(
        `INSERT INTO artifact_versions (
          artifact_id, version, entry_path, author_kind, author_id, note,
          restored_from_version, file_count, total_bytes, created_at
        ) VALUES (?, 1, ?, ?, ?, ?, NULL, ?, ?, ?)`,
      ).run(artifactId, entryPath, authorKind, authorId, note, prepared.length, totalBytes, nowIso);

      const insertFile = db.prepare(
        `INSERT INTO artifact_version_files (
          artifact_id, version, rel_path, sha256, media_type, byte_length
        ) VALUES (?, 1, ?, ?, ?, ?)`,
      );
      for (const file of prepared) {
        insertFile.run(artifactId, file.path, file.sha256, file.mediaType, file.byteLength);
      }

      if (streamScope) {
        this.#insertStreamEvent(db, {
          artifactId,
          version: 1,
          action: authorKind === "promote" ? "promoted" : "created",
          scope: streamScope,
          createdAt: nowIso,
          nowMs,
        });
      }
      return null;
    });

    if (existingId !== null) {
      return this.get({ artifactId: existingId, includeDeleted: true });
    }
    return this.get({ artifactId, version: 1 });
  }

  async update(input: UpdateArtifactInput): Promise<ArtifactDetail> {
    const parsedId = artifactIdSchema.safeParse(input.artifactId);
    if (!parsedId.success) {
      throw new ArtifactsStoreError(
        ARTIFACT_ERROR_CODES.NOT_FOUND,
        `Artifact not found: ${input.artifactId}`,
      );
    }
    const artifactId = parsedId.data;
    if (!Number.isInteger(input.baseVersion) || input.baseVersion < 1) {
      throw new ArtifactsStoreError(
        ARTIFACT_ERROR_CODES.VERSION_CONFLICT,
        "baseVersion must be a positive integer",
      );
    }

    const db = this.#openDb();
    const existing = this.#selectArtifactRow(db, artifactId);
    if (!existing) {
      throw new ArtifactsStoreError(
        ARTIFACT_ERROR_CODES.NOT_FOUND,
        `Artifact not found: ${artifactId}`,
      );
    }
    if (existing.deleted_at !== null || existing.head_version !== input.baseVersion) {
      throw new ArtifactsStoreError(
        ARTIFACT_ERROR_CODES.VERSION_CONFLICT,
        existing.deleted_at !== null
          ? `Artifact ${artifactId} is deleted`
          : `Version conflict for ${artifactId}: expected ${input.baseVersion}, current is ${existing.head_version}`,
        {
          currentVersion: existing.head_version,
          deleted: existing.deleted_at !== null,
        },
      );
    }

    const nextTitle = input.title !== undefined ? normalizeTitle(input.title) : existing.title;
    const nextEntryPath =
      input.entryPath !== undefined
        ? normalizeRelPathOrThrow(input.entryPath)
        : existing.entry_path;
    const note = normalizeNote(input.note);

    const currentRows = this.#selectVersionFiles(db, artifactId, existing.head_version);
    const fileMap = new Map<string, PreparedFileEntry>();
    for (const row of currentRows) {
      fileMap.set(row.rel_path, {
        path: row.rel_path,
        mediaType: row.media_type,
        sha256: row.sha256,
        byteLength: row.byte_length,
      });
    }

    // 1. Apply removals.
    if (input.removePaths) {
      for (const rawPath of input.removePaths) {
        const relPath = normalizeRelPathOrThrow(rawPath);
        fileMap.delete(relPath);
      }
    }

    // 2. Apply full file additions/replacements.
    const dirtyBuffers = new Map<string, { readonly mediaType: string; readonly buffer: Buffer }>();
    if (input.files) {
      for (const file of input.files) {
        const relPath = normalizeRelPathOrThrow(file.path);
        const mediaType = normalizeAndValidateMediaType(
          file.mediaType ?? fileMap.get(relPath)?.mediaType,
          relPath,
        );
        const buffer = Buffer.isBuffer(file.data) ? file.data : Buffer.from(file.data, "utf8");
        if (buffer.byteLength > ARTIFACT_DISK_FILE_MAX_BYTES) {
          throw new ArtifactsStoreError(
            ARTIFACT_ERROR_CODES.TOO_LARGE,
            `Artifact file "${relPath}" exceeds ${ARTIFACT_DISK_FILE_MAX_BYTES} bytes`,
            {
              path: relPath,
              byteLength: buffer.byteLength,
              maxBytes: ARTIFACT_DISK_FILE_MAX_BYTES,
            },
          );
        }
        dirtyBuffers.set(relPath, { mediaType, buffer });
      }
    }

    // 3. Apply text patches atomically in memory.
    if (input.patches && input.patches.length > 0) {
      if (input.patches.length > ARTIFACT_MAX_PATCHES_PER_UPDATE) {
        throw new ArtifactsStoreError(
          ARTIFACT_ERROR_CODES.TOO_LARGE,
          `Too many patches (${input.patches.length}); maximum is ${ARTIFACT_MAX_PATCHES_PER_UPDATE}`,
        );
      }
      const textCache = new Map<string, { readonly mediaType: string; text: string }>();
      for (let i = 0; i < input.patches.length; i += 1) {
        const patch = input.patches[i]!;
        const targetPath =
          patch.path !== undefined ? normalizeRelPathOrThrow(patch.path) : nextEntryPath;
        if (typeof patch.old !== "string" || patch.old.length === 0) {
          throw new ArtifactsStoreError(
            ARTIFACT_ERROR_CODES.PATCH_NOT_FOUND,
            `Patch #${i + 1} old text must be non-empty`,
            { index: i, path: targetPath },
          );
        }
        let cached = textCache.get(targetPath);
        if (!cached) {
          const pending = dirtyBuffers.get(targetPath);
          let buf: Buffer;
          let mediaType: string;
          if (pending) {
            buf = pending.buffer;
            mediaType = pending.mediaType;
          } else {
            const existingEntry = fileMap.get(targetPath);
            if (!existingEntry) {
              throw new ArtifactsStoreError(
                ARTIFACT_ERROR_CODES.PATCH_NOT_FOUND,
                `Patch #${i + 1} target file "${targetPath}" does not exist`,
                { index: i, path: targetPath },
              );
            }
            mediaType = existingEntry.mediaType;
            buf = await this.#cas.readAll(existingEntry.sha256);
          }
          if (!isTextMediaType(mediaType) || looksBinaryBuffer(buf)) {
            throw new ArtifactsStoreError(
              ARTIFACT_ERROR_CODES.UNSUPPORTED_MEDIA_TYPE,
              `Cannot apply text patch to binary file "${targetPath}"`,
              { index: i, path: targetPath, mediaType },
            );
          }
          cached = { mediaType, text: buf.toString("utf8") };
          textCache.set(targetPath, cached);
        }

        const occurrences = countOccurrences(cached.text, patch.old);
        if (occurrences === 0) {
          throw new ArtifactsStoreError(
            ARTIFACT_ERROR_CODES.PATCH_NOT_FOUND,
            `Patch #${i + 1} did not match any text in "${targetPath}"`,
            { index: i, path: targetPath },
          );
        }
        if (occurrences > 1) {
          throw new ArtifactsStoreError(
            ARTIFACT_ERROR_CODES.PATCH_AMBIGUOUS,
            `Patch #${i + 1} matched multiple locations in "${targetPath}"`,
            { index: i, path: targetPath },
          );
        }
        const matchIndex = cached.text.indexOf(patch.old);
        cached.text =
          cached.text.slice(0, matchIndex) +
          patch.new +
          cached.text.slice(matchIndex + patch.old.length);
      }

      for (const [relPath, entry] of textCache) {
        const buffer = Buffer.from(entry.text, "utf8");
        if (buffer.byteLength > ARTIFACT_DISK_FILE_MAX_BYTES) {
          throw new ArtifactsStoreError(
            ARTIFACT_ERROR_CODES.TOO_LARGE,
            `Patched file "${relPath}" exceeds ${ARTIFACT_DISK_FILE_MAX_BYTES} bytes`,
            {
              path: relPath,
              byteLength: buffer.byteLength,
              maxBytes: ARTIFACT_DISK_FILE_MAX_BYTES,
            },
          );
        }
        dirtyBuffers.set(relPath, { mediaType: entry.mediaType, buffer });
      }
    }

    // Store all dirty buffers in CAS before acquiring SQLite write transaction.
    for (const [relPath, pending] of dirtyBuffers) {
      const stored = await this.#cas.put(pending.buffer);
      fileMap.set(relPath, {
        path: relPath,
        mediaType: pending.mediaType,
        sha256: stored.sha256,
        byteLength: stored.byteLength,
        buffer: pending.buffer,
      });
    }

    const nextFiles = [...fileMap.values()].sort((a, b) => a.path.localeCompare(b.path));
    const totalBytes = validateVersionBudget(nextFiles, nextEntryPath);
    const entryFile = fileMap.get(nextEntryPath)!;
    const excerpt = await this.#excerptForEntry(entryFile, nextTitle);

    const nextVersion = input.baseVersion + 1;
    const nowDate = this.#now();
    const nowMs = nowDate.getTime();
    const nowIso = nowDate.toISOString();
    const authorKind = input.authorKind ?? "agent";
    const authorId = input.authorId ?? null;

    this.#runInTransaction(db, () => {
      const current = this.#selectArtifactRow(db, artifactId);
      if (!current) {
        throw new ArtifactsStoreError(
          ARTIFACT_ERROR_CODES.NOT_FOUND,
          `Artifact not found: ${artifactId}`,
        );
      }
      if (current.deleted_at !== null || current.head_version !== input.baseVersion) {
        throw new ArtifactsStoreError(
          ARTIFACT_ERROR_CODES.VERSION_CONFLICT,
          current.deleted_at !== null
            ? `Artifact ${artifactId} is deleted`
            : `Version conflict for ${artifactId}: expected ${input.baseVersion}, current is ${current.head_version}`,
          {
            currentVersion: current.head_version,
            deleted: current.deleted_at !== null,
          },
        );
      }

      db.prepare(
        `UPDATE artifacts
         SET title = ?, excerpt = ?, entry_path = ?,
             head_version = ?, file_count = ?, total_bytes = ?, updated_at = ?
         WHERE id = ?`,
      ).run(
        nextTitle,
        excerpt,
        nextEntryPath,
        nextVersion,
        nextFiles.length,
        totalBytes,
        nowIso,
        artifactId,
      );

      db.prepare(
        `INSERT INTO artifact_versions (
          artifact_id, version, entry_path, author_kind, author_id, note,
          restored_from_version, file_count, total_bytes, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?, ?)`,
      ).run(
        artifactId,
        nextVersion,
        nextEntryPath,
        authorKind,
        authorId,
        note,
        nextFiles.length,
        totalBytes,
        nowIso,
      );

      const insertFile = db.prepare(
        `INSERT INTO artifact_version_files (
          artifact_id, version, rel_path, sha256, media_type, byte_length
        ) VALUES (?, ?, ?, ?, ?, ?)`,
      );
      for (const file of nextFiles) {
        insertFile.run(
          artifactId,
          nextVersion,
          file.path,
          file.sha256,
          file.mediaType,
          file.byteLength,
        );
      }

      if (input.streamEvent) {
        this.#insertStreamEvent(db, {
          artifactId,
          version: nextVersion,
          action: "updated",
          scope: input.streamEvent,
          createdAt: nowIso,
          nowMs,
        });
      }
    });

    return this.get({ artifactId, version: nextVersion });
  }

  get(params: ArtifactGetParams): ArtifactDetail {
    const parsed = artifactGetParamsSchema.parse(params);
    const db = this.#openDb();
    const artifact = this.#selectArtifactRow(db, parsed.artifactId);
    if (!artifact || (artifact.deleted_at !== null && parsed.includeDeleted !== true)) {
      throw new ArtifactsStoreError(
        ARTIFACT_ERROR_CODES.NOT_FOUND,
        `Artifact not found: ${parsed.artifactId}`,
      );
    }
    const targetVersion = parsed.version ?? artifact.head_version;
    const versionRow = this.#selectVersionRow(db, artifact.id, targetVersion);
    if (!versionRow) {
      throw new ArtifactsStoreError(
        ARTIFACT_ERROR_CODES.NOT_FOUND,
        `Artifact version ${targetVersion} not found for ${artifact.id}`,
      );
    }
    const files = this.#selectVersionFiles(db, artifact.id, targetVersion).map(rowToFileEntry);
    return {
      artifact: this.#enrichSummary(db, artifact),
      version: rowToVersionSummary(versionRow),
      files,
    };
  }

  getManifest(params: ArtifactGetManifestParams): ArtifactManifest {
    const parsed = artifactGetManifestParamsSchema.parse(params);
    const db = this.#openDb();
    const artifact = this.#selectArtifactRow(db, parsed.artifactId);
    if (!artifact || (artifact.deleted_at !== null && parsed.includeDeleted !== true)) {
      throw new ArtifactsStoreError(
        ARTIFACT_ERROR_CODES.NOT_FOUND,
        `Artifact not found: ${parsed.artifactId}`,
      );
    }
    const targetVersion = parsed.version ?? artifact.head_version;
    const versionRow = this.#selectVersionRow(db, artifact.id, targetVersion);
    if (!versionRow) {
      throw new ArtifactsStoreError(
        ARTIFACT_ERROR_CODES.NOT_FOUND,
        `Artifact version ${targetVersion} not found for ${artifact.id}`,
      );
    }
    const files = this.#selectVersionFiles(db, artifact.id, targetVersion).map(rowToFileEntry);
    return {
      artifactId: artifact.id,
      version: versionRow.version,
      entryPath: versionRow.entry_path,
      files,
      totalBytes: versionRow.total_bytes,
    };
  }

  async readFile(params: ArtifactReadFileParams): Promise<ArtifactReadFileResult> {
    const parsed = artifactReadFileParamsSchema.parse(params);
    const db = this.#openDb();
    const artifact = this.#selectArtifactRow(db, parsed.artifactId);
    if (!artifact || (artifact.deleted_at !== null && parsed.includeDeleted !== true)) {
      throw new ArtifactsStoreError(
        ARTIFACT_ERROR_CODES.NOT_FOUND,
        `Artifact not found: ${parsed.artifactId}`,
      );
    }
    const targetVersion = parsed.version ?? artifact.head_version;
    const versionRow = this.#selectVersionRow(db, artifact.id, targetVersion);
    if (!versionRow) {
      throw new ArtifactsStoreError(
        ARTIFACT_ERROR_CODES.NOT_FOUND,
        `Artifact version ${targetVersion} not found for ${artifact.id}`,
      );
    }
    const targetPath = parsed.path ?? versionRow.entry_path;
    const fileRow = db
      .prepare(
        `SELECT rel_path, sha256, media_type, byte_length
         FROM artifact_version_files
         WHERE artifact_id = ? AND version = ? AND rel_path = ?`,
      )
      .get(artifact.id, targetVersion, targetPath) as ArtifactVersionFileRow | undefined;
    if (!fileRow) {
      throw new ArtifactsStoreError(
        ARTIFACT_ERROR_CODES.NOT_FOUND,
        `File "${targetPath}" not found in artifact ${artifact.id} v${targetVersion}`,
      );
    }

    const slice = await this.#cas.readSlice(fileRow.sha256, {
      offset: parsed.offset,
      limit: parsed.limit,
    });
    const encoding: "utf8" | "base64" =
      parsed.encoding ??
      (isTextMediaType(fileRow.media_type) && !looksBinaryBuffer(slice.data) ? "utf8" : "base64");
    const content =
      encoding === "base64" ? slice.data.toString("base64") : slice.data.toString("utf8");

    return {
      artifactId: artifact.id,
      version: targetVersion,
      path: fileRow.rel_path,
      sha256: fileRow.sha256,
      mediaType: fileRow.media_type,
      byteLength: fileRow.byte_length,
      encoding,
      content,
      truncated: slice.truncated,
    };
  }

  list(params: ArtifactListParams = {}): ArtifactListResult {
    const parsed = artifactListParamsSchema.parse(params);
    const db = this.#openDb();
    const where: string[] = [];
    const args: SQLInputValue[] = [];

    if (parsed.deletedOnly === true) {
      where.push("deleted_at IS NOT NULL");
    } else if (parsed.includeDeleted !== true) {
      where.push("deleted_at IS NULL");
    }

    if (parsed.projectPath !== undefined) {
      where.push("project_path = ?");
      args.push(parsed.projectPath);
    }
    if (parsed.originThreadId !== undefined) {
      where.push("origin_thread_id = ?");
      args.push(parsed.originThreadId);
    }
    if (parsed.originRoomId !== undefined) {
      where.push("origin_room_id = ?");
      args.push(parsed.originRoomId);
    }
    if (parsed.kind !== undefined) {
      where.push("kind = ?");
      args.push(parsed.kind);
    }
    if (parsed.query !== undefined && parsed.query.trim().length > 0) {
      const escaped = parsed.query.trim().replace(/[\\%_]/gu, (ch) => `\\${ch}`);
      const pattern = `%${escaped}%`;
      where.push("(title LIKE ? ESCAPE '\\' OR excerpt LIKE ? ESCAPE '\\')");
      args.push(pattern, pattern);
    }

    const sortBy = parsed.sortBy ?? "updatedAt";
    const sortColumn =
      sortBy === "createdAt" ? "created_at" : sortBy === "title" ? "title" : "updated_at";
    const isAsc = sortBy === "title";

    if (parsed.cursor) {
      const decoded = decodeListCursor(parsed.cursor, sortBy);
      if (decoded) {
        const cmp = isAsc ? ">" : "<";
        where.push(`(${sortColumn} ${cmp} ? OR (${sortColumn} = ? AND id ${cmp} ?))`);
        args.push(decoded.value, decoded.value, decoded.id);
      }
    }

    const limit = Math.min(
      Math.max(1, parsed.limit ?? ARTIFACT_DEFAULT_LIST_LIMIT),
      ARTIFACT_MAX_LIST_LIMIT,
    );
    const whereClause = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
    const direction = isAsc ? "ASC" : "DESC";
    const sql = `
      SELECT * FROM artifacts
      ${whereClause}
      ORDER BY ${sortColumn} ${direction}, id ${direction}
      LIMIT ?
    `;
    const rows = db.prepare(sql).all(...args, limit + 1) as unknown as ArtifactRow[];
    const hasMore = rows.length > limit;
    const pageRows = hasMore ? rows.slice(0, limit) : rows;
    const items = this.#enrichSummaries(db, pageRows);

    let nextCursor: string | null = null;
    if (hasMore && pageRows.length > 0) {
      const last = pageRows[pageRows.length - 1]!;
      const value =
        sortBy === "createdAt"
          ? last.created_at
          : sortBy === "title"
            ? last.title
            : last.updated_at;
      nextCursor = encodeListCursor({ sortBy, value, id: last.id });
    }

    return { items, nextCursor };
  }

  listVersions(params: ArtifactListVersionsParams): ArtifactListVersionsResult {
    const parsed = artifactListVersionsParamsSchema.parse(params);
    const db = this.#openDb();
    const artifact = this.#selectArtifactRow(db, parsed.artifactId);
    if (!artifact || (artifact.deleted_at !== null && parsed.includeDeleted !== true)) {
      throw new ArtifactsStoreError(
        ARTIFACT_ERROR_CODES.NOT_FOUND,
        `Artifact not found: ${parsed.artifactId}`,
      );
    }
    const rows = db
      .prepare(
        `SELECT * FROM artifact_versions
         WHERE artifact_id = ?
         ORDER BY version DESC`,
      )
      .all(artifact.id) as unknown as ArtifactVersionRow[];
    return {
      artifactId: artifact.id,
      versions: rows.map(rowToVersionSummary),
    };
  }

  async diffVersions(params: ArtifactDiffVersionsParams): Promise<ArtifactDiffResult> {
    const parsed = artifactDiffVersionsParamsSchema.parse(params);
    const db = this.#openDb();
    const artifact = this.#selectArtifactRow(db, parsed.artifactId);
    if (!artifact || (artifact.deleted_at !== null && parsed.includeDeleted !== true)) {
      throw new ArtifactsStoreError(
        ARTIFACT_ERROR_CODES.NOT_FOUND,
        `Artifact not found: ${parsed.artifactId}`,
      );
    }
    const fromRow = this.#selectVersionRow(db, artifact.id, parsed.fromVersion);
    if (!fromRow) {
      throw new ArtifactsStoreError(
        ARTIFACT_ERROR_CODES.NOT_FOUND,
        `Artifact version ${parsed.fromVersion} not found for ${artifact.id}`,
      );
    }
    const toRow = this.#selectVersionRow(db, artifact.id, parsed.toVersion);
    if (!toRow) {
      throw new ArtifactsStoreError(
        ARTIFACT_ERROR_CODES.NOT_FOUND,
        `Artifact version ${parsed.toVersion} not found for ${artifact.id}`,
      );
    }

    const fromFiles = new Map(
      this.#selectVersionFiles(db, artifact.id, parsed.fromVersion).map((row) => [
        row.rel_path,
        row,
      ]),
    );
    const toFiles = new Map(
      this.#selectVersionFiles(db, artifact.id, parsed.toVersion).map((row) => [row.rel_path, row]),
    );

    const allPaths = [...new Set([...fromFiles.keys(), ...toFiles.keys()])].sort((a, b) =>
      a.localeCompare(b),
    );
    const diffFiles: ArtifactDiffFile[] = [];

    for (const relPath of allPaths) {
      const oldRow = fromFiles.get(relPath);
      const newRow = toFiles.get(relPath);
      if (oldRow && newRow && oldRow.sha256 === newRow.sha256) {
        continue;
      }
      const status: "added" | "removed" | "modified" = !oldRow
        ? "added"
        : !newRow
          ? "removed"
          : "modified";
      const mediaType = newRow?.media_type ?? oldRow!.media_type;
      const oldBuffer = oldRow ? await this.#cas.readAll(oldRow.sha256) : undefined;
      const newBuffer = newRow ? await this.#cas.readAll(newRow.sha256) : undefined;
      diffFiles.push(
        buildArtifactDiffFile({
          path: relPath,
          status,
          mediaType,
          oldBuffer,
          newBuffer,
        }),
      );
    }

    return {
      artifactId: artifact.id,
      fromVersion: parsed.fromVersion,
      toVersion: parsed.toVersion,
      files: diffFiles,
    };
  }

  rename(params: ArtifactRenameParams): ArtifactSummary {
    const parsed = artifactRenameParamsSchema.parse(params);
    const db = this.#openDb();
    const nowIso = this.#now().toISOString();
    return this.#runInTransaction(db, () => {
      const existing = this.#selectArtifactRow(db, parsed.artifactId);
      if (!existing) {
        throw new ArtifactsStoreError(
          ARTIFACT_ERROR_CODES.NOT_FOUND,
          `Artifact not found: ${parsed.artifactId}`,
        );
      }
      if (existing.deleted_at !== null) {
        throw new ArtifactsStoreError(
          ARTIFACT_ERROR_CODES.DELETED,
          `Cannot rename deleted artifact: ${parsed.artifactId}`,
        );
      }
      db.prepare("UPDATE artifacts SET title = ?, updated_at = ? WHERE id = ?").run(
        parsed.title,
        nowIso,
        parsed.artifactId,
      );
      return this.#enrichSummary(db, this.#selectArtifactRow(db, parsed.artifactId)!);
    });
  }

  async restoreVersion(input: RestoreArtifactVersionInput): Promise<ArtifactDetail> {
    const parsed = artifactRestoreVersionParamsSchema.parse({
      artifactId: input.artifactId,
      targetVersion: input.targetVersion,
      baseVersion: input.baseVersion,
      ...(input.note !== undefined ? { note: input.note } : {}),
    });
    const db = this.#openDb();
    const existing = this.#selectArtifactRow(db, parsed.artifactId);
    if (!existing) {
      throw new ArtifactsStoreError(
        ARTIFACT_ERROR_CODES.NOT_FOUND,
        `Artifact not found: ${parsed.artifactId}`,
      );
    }
    if (existing.deleted_at !== null || existing.head_version !== parsed.baseVersion) {
      throw new ArtifactsStoreError(
        ARTIFACT_ERROR_CODES.VERSION_CONFLICT,
        existing.deleted_at !== null
          ? `Artifact ${parsed.artifactId} is deleted`
          : `Version conflict for ${parsed.artifactId}: expected ${parsed.baseVersion}, current is ${existing.head_version}`,
        {
          currentVersion: existing.head_version,
          deleted: existing.deleted_at !== null,
        },
      );
    }
    const targetVersionRow = this.#selectVersionRow(db, parsed.artifactId, parsed.targetVersion);
    if (!targetVersionRow) {
      throw new ArtifactsStoreError(
        ARTIFACT_ERROR_CODES.NOT_FOUND,
        `Target version ${parsed.targetVersion} not found for ${parsed.artifactId}`,
      );
    }
    const targetFiles = this.#selectVersionFiles(db, parsed.artifactId, parsed.targetVersion);
    const entryFileRow = targetFiles.find((row) => row.rel_path === targetVersionRow.entry_path);
    const excerpt = entryFileRow
      ? await this.#excerptForEntry(
          {
            path: entryFileRow.rel_path,
            mediaType: entryFileRow.media_type,
            sha256: entryFileRow.sha256,
            byteLength: entryFileRow.byte_length,
          },
          existing.title,
        )
      : existing.excerpt;

    const nextVersion = parsed.baseVersion + 1;
    const nowDate = this.#now();
    const nowMs = nowDate.getTime();
    const nowIso = nowDate.toISOString();
    const note = normalizeNote(parsed.note);
    const authorKind = input.authorKind ?? "user";
    const authorId = input.authorId ?? null;

    this.#runInTransaction(db, () => {
      const current = this.#selectArtifactRow(db, parsed.artifactId);
      if (!current) {
        throw new ArtifactsStoreError(
          ARTIFACT_ERROR_CODES.NOT_FOUND,
          `Artifact not found: ${parsed.artifactId}`,
        );
      }
      if (current.deleted_at !== null || current.head_version !== parsed.baseVersion) {
        throw new ArtifactsStoreError(
          ARTIFACT_ERROR_CODES.VERSION_CONFLICT,
          current.deleted_at !== null
            ? `Artifact ${parsed.artifactId} is deleted`
            : `Version conflict for ${parsed.artifactId}: expected ${parsed.baseVersion}, current is ${current.head_version}`,
          {
            currentVersion: current.head_version,
            deleted: current.deleted_at !== null,
          },
        );
      }

      db.prepare(
        `UPDATE artifacts
         SET excerpt = ?, entry_path = ?, head_version = ?,
             file_count = ?, total_bytes = ?, updated_at = ?
         WHERE id = ?`,
      ).run(
        excerpt,
        targetVersionRow.entry_path,
        nextVersion,
        targetVersionRow.file_count,
        targetVersionRow.total_bytes,
        nowIso,
        parsed.artifactId,
      );

      db.prepare(
        `INSERT INTO artifact_versions (
          artifact_id, version, entry_path, author_kind, author_id, note,
          restored_from_version, file_count, total_bytes, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        parsed.artifactId,
        nextVersion,
        targetVersionRow.entry_path,
        authorKind,
        authorId,
        note,
        parsed.targetVersion,
        targetVersionRow.file_count,
        targetVersionRow.total_bytes,
        nowIso,
      );

      // Zero-copy CAS manifest clone.
      db.prepare(
        `INSERT INTO artifact_version_files (
          artifact_id, version, rel_path, sha256, media_type, byte_length
        )
        SELECT artifact_id, ?, rel_path, sha256, media_type, byte_length
        FROM artifact_version_files
        WHERE artifact_id = ? AND version = ?`,
      ).run(nextVersion, parsed.artifactId, parsed.targetVersion);

      if (input.streamEvent) {
        this.#insertStreamEvent(db, {
          artifactId: parsed.artifactId,
          version: nextVersion,
          action: "restored",
          scope: input.streamEvent,
          createdAt: nowIso,
          nowMs,
        });
      }
    });

    return this.get({ artifactId: parsed.artifactId, version: nextVersion });
  }

  delete(artifactId: string): ArtifactSummary {
    const parsedId = artifactIdSchema.parse(artifactId);
    const db = this.#openDb();
    const nowIso = this.#now().toISOString();
    return this.#runInTransaction(db, () => {
      const existing = this.#selectArtifactRow(db, parsedId);
      if (!existing) {
        throw new ArtifactsStoreError(
          ARTIFACT_ERROR_CODES.NOT_FOUND,
          `Artifact not found: ${parsedId}`,
        );
      }
      if (existing.deleted_at === null) {
        db.prepare("UPDATE artifacts SET deleted_at = ?, updated_at = ? WHERE id = ?").run(
          nowIso,
          nowIso,
          parsedId,
        );
      }
      return this.#enrichSummary(db, this.#selectArtifactRow(db, parsedId)!);
    });
  }

  restoreDeleted(artifactId: string): ArtifactSummary {
    const parsedId = artifactIdSchema.parse(artifactId);
    const db = this.#openDb();
    const nowIso = this.#now().toISOString();
    return this.#runInTransaction(db, () => {
      const existing = this.#selectArtifactRow(db, parsedId);
      if (!existing) {
        throw new ArtifactsStoreError(
          ARTIFACT_ERROR_CODES.NOT_FOUND,
          `Artifact not found: ${parsedId}`,
        );
      }
      if (existing.deleted_at !== null) {
        db.prepare("UPDATE artifacts SET deleted_at = NULL, updated_at = ? WHERE id = ?").run(
          nowIso,
          parsedId,
        );
      }
      return this.#enrichSummary(db, this.#selectArtifactRow(db, parsedId)!);
    });
  }

  purgeDeleted(artifactId: string): { readonly purged: true; readonly artifactId: string } {
    const parsedId = artifactIdSchema.parse(artifactId);
    const db = this.#openDb();
    return this.#runInTransaction(db, () => {
      const existing = this.#selectArtifactRow(db, parsedId);
      if (!existing) {
        throw new ArtifactsStoreError(
          ARTIFACT_ERROR_CODES.NOT_FOUND,
          `Artifact not found: ${parsedId}`,
        );
      }
      if (existing.deleted_at === null) {
        throw new ArtifactsStoreError(
          ARTIFACT_ERROR_CODES.VERSION_CONFLICT,
          `Artifact ${parsedId} must be in trash before purging`,
          { currentVersion: existing.head_version, deleted: false },
        );
      }
      db.prepare("DELETE FROM artifacts WHERE id = ?").run(parsedId);
      return { purged: true, artifactId: parsedId };
    });
  }

  async sweepTrash(nowMs = this.#now().getTime()): Promise<SweepArtifactsTrashResult> {
    const db = this.#openDb();
    const cutoffIso = new Date(nowMs - ARTIFACT_TRASH_RETENTION_DAYS * DAY_MS).toISOString();
    let purgedArtifacts = 0;
    const referenced = new Set<string>();

    this.#runInTransaction(db, () => {
      const result = db
        .prepare("DELETE FROM artifacts WHERE deleted_at IS NOT NULL AND deleted_at <= ?")
        .run(cutoffIso);
      purgedArtifacts = Number(result.changes ?? 0);
      const rows = db
        .prepare("SELECT DISTINCT sha256 FROM artifact_version_files")
        .all() as unknown as Array<{ readonly sha256: string }>;
      for (const row of rows) {
        referenced.add(row.sha256);
      }
    });

    const deletedBlobs = await this.#cas.sweepOrphans(referenced, nowMs);
    return { purgedArtifacts, deletedBlobs };
  }

  listEventsForScope(params: ArtifactListEventsForScopeParams): ArtifactListEventsForScopeResult {
    const parsed = artifactListEventsForScopeParamsSchema.parse(params);
    const db = this.#openDb();
    const rows =
      parsed.scopeKind === "thread"
        ? (db
            .prepare(
              `SELECT
                 e.id, e.artifact_id, e.version, e.action, e.scope_kind,
                 e.thread_id, e.turn_id, e.anchor_after_item_id,
                 e.room_id, e.group_seq, e.summary, e.created_at,
                 a.title, a.kind, a.deleted_at
               FROM artifact_stream_events e
               INNER JOIN artifacts a ON a.id = e.artifact_id
               WHERE e.scope_kind = 'thread' AND e.thread_id = ?
               ORDER BY e.created_at ASC, e.id ASC`,
            )
            .all(parsed.threadId!) as unknown as ArtifactStreamEventRow[])
        : (db
            .prepare(
              `SELECT
                 e.id, e.artifact_id, e.version, e.action, e.scope_kind,
                 e.thread_id, e.turn_id, e.anchor_after_item_id,
                 e.room_id, e.group_seq, e.summary, e.created_at,
                 a.title, a.kind, a.deleted_at
               FROM artifact_stream_events e
               INNER JOIN artifacts a ON a.id = e.artifact_id
               WHERE e.scope_kind = 'group' AND e.room_id = ?
               ORDER BY e.created_at ASC, e.id ASC`,
            )
            .all(parsed.roomId!) as unknown as ArtifactStreamEventRow[]);

    return {
      events: rows.map(rowToStreamEvent),
    };
  }

  // ---- Promote (UI Card -> Artifact) ----

  findBySourceUiCardId(cardId: string): ArtifactSummary | null {
    const parsed = uiCardIdSchema.safeParse(cardId);
    if (!parsed.success) return null;
    const db = this.#openDb();
    const row = db
      .prepare("SELECT * FROM artifacts WHERE source_ui_card_id = ?")
      .get(parsed.data) as ArtifactRow | undefined;
    return row ? this.#enrichSummary(db, row) : null;
  }

  listBySourceUiCards(cardIds: readonly string[]): Record<string, ArtifactSummary> {
    if (cardIds.length === 0) return {};
    const validIds: string[] = [];
    const seen = new Set<string>();
    for (const rawId of cardIds) {
      const parsed = uiCardIdSchema.safeParse(rawId);
      if (parsed.success && !seen.has(parsed.data)) {
        seen.add(parsed.data);
        validIds.push(parsed.data);
      }
    }
    if (validIds.length === 0) return {};
    const db = this.#openDb();
    const placeholders = validIds.map(() => "?").join(", ");
    const rows = db
      .prepare(
        `SELECT * FROM artifacts
         WHERE source_ui_card_id IN (${placeholders}) AND deleted_at IS NULL`,
      )
      .all(...validIds) as unknown as ArtifactRow[];
    const summaries = this.#enrichSummaries(db, rows);
    const result: Record<string, ArtifactSummary> = {};
    for (const summary of summaries) {
      if (summary.sourceUiCardId) {
        result[summary.sourceUiCardId] = summary;
      }
    }
    return result;
  }

  // ---- Comments ----

  getComment(commentId: string): Promise<ArtifactCommentRecord | null> {
    return getArtifactCommentById(this.#commentsContext(this.#openDb()), commentId);
  }

  listComments(params: ListArtifactCommentsInput = {}): Promise<ArtifactCommentsListResult> {
    return listArtifactComments(this.#commentsContext(this.#openDb()), params);
  }

  createCommentDraft(params: ArtifactCommentsCreateDraftParams): Promise<ArtifactCommentRecord> {
    return createArtifactCommentDraft(this.#commentsContext(this.#openDb()), params);
  }

  updateCommentDraft(params: ArtifactCommentsUpdateDraftParams): Promise<ArtifactCommentRecord> {
    return updateArtifactCommentDraft(this.#commentsContext(this.#openDb()), params);
  }

  deleteCommentDraft(params: ArtifactCommentsDeleteDraftParams): DeleteArtifactCommentDraftResult {
    return deleteArtifactCommentDraft(this.#commentsContext(this.#openDb()), params);
  }

  markCommentsSent(params: ArtifactCommentsMarkSentParams): Promise<ArtifactCommentsListResult> {
    return markArtifactCommentsSent(this.#commentsContext(this.#openDb()), params);
  }

  replyComment(params: ArtifactCommentsReplyParams): Promise<ArtifactCommentRecord> {
    return replyArtifactComment(this.#commentsContext(this.#openDb()), params);
  }

  resolveComment(params: ArtifactCommentsResolveParams): Promise<ArtifactCommentRecord> {
    return resolveArtifactComment(this.#commentsContext(this.#openDb()), params);
  }

  // ---- Workspace Sync ----

  #workspaceSyncContext(): WorkspaceSyncStoreContext {
    return {
      db: this.#openDb(),
      cas: this.#cas,
      now: this.#now,
      getDetail: (artifactId) => this.get({ artifactId }),
      updateArtifact: (input) => this.update(input),
      restoreVersion: (input) => this.restoreVersion(input),
    };
  }

  validateWorkspaceSyncTarget(
    projectPath: string,
    rawRelPath: string,
    kind: ArtifactKind = "document",
  ): string {
    return resolveContainedWorkspaceTarget(projectPath, rawRelPath, kind).relPath;
  }

  /** Keep the binding root local to the store, out of the public artifact summary. */
  workspaceRoot(artifactId: string): string | null {
    const row = this.#selectArtifactRow(this.#openDb(), artifactId);
    return row?.workspace_root ?? row?.project_path ?? null;
  }

  workspaceSync(params: ArtifactWorkspaceSyncParams): Promise<ArtifactWorkspaceSyncResult> {
    return runArtifactWorkspaceSync(this.#workspaceSyncContext(), params);
  }

  syncWorkspaceIfDiskAhead(artifactId: string): Promise<ArtifactDetail | null> {
    return syncArtifactWorkspaceIfDiskAhead(this.#workspaceSyncContext(), artifactId);
  }

  syncWorkspaceIfArtifactAhead(artifactId: string): Promise<"pushed" | "diverged" | "skipped"> {
    return syncArtifactWorkspaceIfArtifactAhead(this.#workspaceSyncContext(), artifactId);
  }

  // ---- Share Ledger (no CASCADE delete with artifact trash) ----

  listShares(params: ArtifactSharesListParams = {}): ArtifactSharesListResult {
    return listArtifactShares(this.#openDb(), params);
  }

  upsertShare(params: ArtifactSharesUpsertParams): ArtifactShareRecord {
    return upsertArtifactShare(this.#openDb(), params);
  }

  removeShare(params: ArtifactSharesRemoveParams): ArtifactSharesRemoveResult {
    return removeArtifactShare(this.#openDb(), params);
  }
}
