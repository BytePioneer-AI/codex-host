import { randomBytes } from "node:crypto";
import path from "node:path";

import {
  ARTIFACT_DISK_FILE_MAX_BYTES,
  ARTIFACT_ERROR_CODES,
  ARTIFACT_EXCERPT_MAX_CHARS,
  ARTIFACT_NOTE_MAX_CHARS,
  ARTIFACT_TITLE_MAX_CHARS,
  ARTIFACT_VERSION_MAX_BYTES,
  ARTIFACT_VERSION_MAX_FILES,
  artifactNoteSchema,
  artifactTitleSchema,
  normalizeArtifactRelPath,
  type ArtifactAuthorKind,
  type ArtifactErrorCode,
  type ArtifactFileEntry,
  type ArtifactKind,
  type ArtifactRestoreVersionParams,
  type ArtifactStreamAction,
  type ArtifactStreamEvent,
  type ArtifactSummary,
  type ArtifactVersionSummary,
} from "@codexhost/shared-contracts";

const CROCKFORD_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const ULID_TIME_LEN = 10;
const ULID_RAND_LEN = 16;

const EXTENSION_MEDIA_TYPES: Readonly<Record<string, string>> = {
  ".md": "text/markdown",
  ".markdown": "text/markdown",
  ".pdf": "application/pdf",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  ".txt": "text/plain",
  ".csv": "text/csv",
  ".tsv": "text/tab-separated-values",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".xls": "application/vnd.ms-excel",
  ".html": "text/html",
  ".htm": "text/html",
  ".css": "text/css",
  ".js": "application/javascript",
  ".mjs": "application/javascript",
  ".cjs": "application/javascript",
  ".ts": "application/typescript",
  ".tsx": "application/typescript",
  ".jsx": "application/javascript",
  ".json": "application/json",
  ".jsonc": "application/json",
  ".hujson": "application/json",
  ".yaml": "application/yaml",
  ".yml": "application/yaml",
  ".toml": "application/toml",
  ".xml": "application/xml",
  ".svg": "image/svg+xml",
  ".mmd": "text/vnd.mermaid",
  ".mermaid": "text/vnd.mermaid",
  ".excalidraw": "application/vnd.excalidraw+json",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
};

const ALLOWED_NON_TEXT_MEDIA_TYPES = new Set([
  "application/pdf",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  "application/vnd.ms-excel",
  "application/vnd.excalidraw+json",
  "application/json",
  "application/ld+json",
  "application/xml",
  "application/xhtml+xml",
  "application/javascript",
  "application/typescript",
  "application/yaml",
  "application/x-yaml",
  "application/toml",
  "image/svg+xml",
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
  "image/x-icon",
  "font/woff",
  "font/woff2",
  "font/ttf",
  "font/otf",
]);

export class ArtifactsStoreError extends Error {
  constructor(
    readonly code: ArtifactErrorCode,
    message: string,
    readonly details?: Record<string, unknown> | undefined,
  ) {
    super(message);
    this.name = "ArtifactsStoreError";
  }
}

export interface ArtifactsStoreOptions {
  readonly now?: (() => Date) | undefined;
}

export interface ArtifactFileWriteInput {
  readonly path: string;
  readonly data: Buffer | string;
  readonly mediaType?: string | undefined;
}

export interface ArtifactPatchInput {
  readonly path?: string | undefined;
  readonly old: string;
  readonly new: string;
}

export interface ArtifactStreamEventScopeInput {
  readonly scopeKind: "thread" | "group";
  readonly threadId?: string | null | undefined;
  readonly turnId?: string | null | undefined;
  readonly anchorAfterItemId?: string | null | undefined;
  readonly roomId?: string | null | undefined;
  readonly groupSeq?: number | null | undefined;
  readonly summary?: string | null | undefined;
}

export interface CreateArtifactInput {
  readonly kind?: ArtifactKind | undefined;
  readonly title: string;
  readonly entryPath?: string | undefined;
  readonly files: readonly ArtifactFileWriteInput[];
  readonly projectPath?: string | null | undefined;
  /** Original working directory when assignment differs from file location. */
  readonly workspaceRoot?: string | null | undefined;
  readonly originThreadId?: string | null | undefined;
  readonly originRoomId?: string | null | undefined;
  readonly sourceUiCardId?: string | null | undefined;
  readonly workspaceSyncPath?: string | null | undefined;
  readonly authorKind?: ArtifactAuthorKind | undefined;
  readonly authorId?: string | null | undefined;
  readonly note?: string | null | undefined;
  readonly streamEvent?: ArtifactStreamEventScopeInput | undefined;
}

export interface UpdateArtifactInput {
  readonly artifactId: string;
  readonly baseVersion: number;
  readonly title?: string | undefined;
  readonly entryPath?: string | undefined;
  readonly patches?: readonly ArtifactPatchInput[] | undefined;
  readonly files?: readonly ArtifactFileWriteInput[] | undefined;
  readonly removePaths?: readonly string[] | undefined;
  readonly authorKind?: ArtifactAuthorKind | undefined;
  readonly authorId?: string | null | undefined;
  readonly note?: string | null | undefined;
  readonly streamEvent?: ArtifactStreamEventScopeInput | undefined;
}

export interface RestoreArtifactVersionInput extends ArtifactRestoreVersionParams {
  readonly authorKind?: ArtifactAuthorKind | undefined;
  readonly authorId?: string | null | undefined;
  readonly streamEvent?: ArtifactStreamEventScopeInput | undefined;
}

export interface SweepArtifactsTrashResult {
  readonly purgedArtifacts: number;
  readonly deletedBlobs: number;
}

export interface ArtifactRow {
  readonly id: string;
  readonly kind: ArtifactKind;
  readonly title: string;
  readonly excerpt: string;
  readonly entry_path: string;
  readonly project_path: string | null;
  readonly workspace_root: string | null;
  readonly origin_thread_id: string | null;
  readonly origin_room_id: string | null;
  readonly source_ui_card_id: string | null;
  readonly workspace_sync_path: string | null;
  readonly workspace_sync_sha256: string | null;
  readonly head_version: number;
  readonly file_count: number;
  readonly total_bytes: number;
  readonly created_at: string;
  readonly updated_at: string;
  readonly deleted_at: string | null;
}

export interface ArtifactVersionRow {
  readonly artifact_id: string;
  readonly version: number;
  readonly entry_path: string;
  readonly author_kind: ArtifactAuthorKind;
  readonly author_id: string | null;
  readonly note: string | null;
  readonly restored_from_version: number | null;
  readonly file_count: number;
  readonly total_bytes: number;
  readonly created_at: string;
}

export interface ArtifactVersionFileRow {
  readonly rel_path: string;
  readonly sha256: string;
  readonly media_type: string;
  readonly byte_length: number;
}

export interface ArtifactStreamEventRow {
  readonly id: string;
  readonly artifact_id: string;
  readonly version: number;
  readonly action: ArtifactStreamAction;
  readonly scope_kind: "thread" | "group";
  readonly thread_id: string | null;
  readonly turn_id: string | null;
  readonly anchor_after_item_id: string | null;
  readonly room_id: string | null;
  readonly group_seq: number | null;
  readonly summary: string | null;
  readonly created_at: string;
  readonly title: string;
  readonly kind: ArtifactKind;
  readonly deleted_at: string | null;
}

export interface PreparedFileEntry {
  readonly path: string;
  readonly mediaType: string;
  readonly sha256: string;
  readonly byteLength: number;
  readonly buffer?: Buffer | undefined;
}

export interface ListCursorPayload {
  readonly sortBy: "updatedAt" | "createdAt" | "title";
  readonly value: string;
  readonly id: string;
}

export class MonotonicUlidGenerator {
  #lastTime = -1;
  #lastRand = new Uint8Array(ULID_RAND_LEN);

  next(nowMs: number): string {
    const time = Math.max(0, Math.floor(nowMs));
    const timeChars = new Array<string>(ULID_TIME_LEN);
    let remaining = time;
    for (let i = ULID_TIME_LEN - 1; i >= 0; i -= 1) {
      timeChars[i] = CROCKFORD_ALPHABET[remaining % 32]!;
      remaining = Math.floor(remaining / 32);
    }

    if (time === this.#lastTime) {
      for (let i = ULID_RAND_LEN - 1; i >= 0; i -= 1) {
        if (this.#lastRand[i]! < 31) {
          this.#lastRand[i] = this.#lastRand[i]! + 1;
          break;
        }
        this.#lastRand[i] = 0;
      }
    } else {
      this.#lastTime = time;
      const bytes = randomBytes(ULID_RAND_LEN);
      for (let i = 0; i < ULID_RAND_LEN; i += 1) {
        this.#lastRand[i] = bytes[i]! & 31;
      }
    }

    let randStr = "";
    for (let i = 0; i < ULID_RAND_LEN; i += 1) {
      randStr += CROCKFORD_ALPHABET[this.#lastRand[i]!]!;
    }
    return `${timeChars.join("")}${randStr}`;
  }
}

export function inferArtifactMediaType(relPath: string): string | null {
  const ext = path.posix.extname(relPath).toLowerCase();
  return EXTENSION_MEDIA_TYPES[ext] ?? null;
}

export function normalizeAndValidateMediaType(
  rawMediaType: string | undefined,
  relPath: string,
): string {
  const candidate = (rawMediaType?.trim() || inferArtifactMediaType(relPath) || "").toLowerCase();
  const baseType = candidate.split(";")[0]?.trim() ?? "";
  if (
    !baseType ||
    !/^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/u.test(baseType) ||
    (!baseType.startsWith("text/") && !ALLOWED_NON_TEXT_MEDIA_TYPES.has(baseType))
  ) {
    throw new ArtifactsStoreError(
      ARTIFACT_ERROR_CODES.UNSUPPORTED_MEDIA_TYPE,
      `Unsupported media type "${rawMediaType ?? baseType}" for "${relPath}"`,
      { path: relPath, mediaType: rawMediaType ?? baseType },
    );
  }
  return baseType;
}

function looksLikeBinaryText(text: string): boolean {
  if (text.length === 0) return false;
  const sampleLen = Math.min(text.length, 2_048);
  let suspicious = 0;
  let replacement = 0;
  for (let i = 0; i < sampleLen; i += 1) {
    const code = text.charCodeAt(i);
    if (code === 0) return true;
    if (code === 0xfffd) {
      replacement += 1;
      suspicious += 1;
    } else if (code < 0x09 || (code > 0x0d && code < 0x20) || code === 0x7f) {
      suspicious += 1;
    }
  }
  if (suspicious / sampleLen > 0.1) return true;
  if (replacement >= 4 && replacement / sampleLen > 0.05) return true;
  return false;
}

export function extractArtifactExcerpt(
  text: string,
  maxChars = ARTIFACT_EXCERPT_MAX_CHARS,
): string {
  if (looksLikeBinaryText(text)) return "";
  const cleaned = text
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\ufffd]+/gu, " ")
    .replace(/<!--[\s\S]*?-->/gu, " ")
    .replace(/<(style|script|noscript|template)\b[^>]*>[\s\S]*?<\/\1>/giu, " ")
    .replace(/```[\s\S]*?```/gu, " ")
    .replace(/`([^`]*)`/gu, "$1")
    .replace(/!\[([^\]]*)\]\([^)]*\)/gu, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/gu, "$1")
    .replace(/^#{1,6}\s+/gmu, "")
    .replace(/^>\s?/gmu, "")
    .replace(/^[-*+]\s+/gmu, "")
    .replace(/[*_~]+/gu, "")
    .replace(/<[^>]+>/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
  if (cleaned.length <= maxChars) return cleaned;
  return cleaned.slice(0, maxChars).trimEnd();
}

export function defaultEntryPathForKind(kind: ArtifactKind, filePaths: readonly string[]): string {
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
      /\.(?:csv|tsv|xlsx|xls|json|jsonc|hujson|yaml|yml|toml|xml)$/iu.test(filePath),
    );
    return matched ?? filePaths[0] ?? "data.json";
  }
  const matched = filePaths.find((filePath) => /\.(?:png|jpg|jpeg|webp|gif)$/iu.test(filePath));
  return matched ?? filePaths[0] ?? "image.png";
}

export function normalizeTitle(rawTitle: string): string {
  const parsed = artifactTitleSchema.safeParse(rawTitle);
  if (!parsed.success) {
    throw new ArtifactsStoreError(
      ARTIFACT_ERROR_CODES.INVALID_PATH,
      `Invalid artifact title (must be 1-${ARTIFACT_TITLE_MAX_CHARS} non-whitespace characters)`,
    );
  }
  return parsed.data;
}

export function normalizeNote(rawNote: string | null | undefined): string | null {
  if (rawNote === undefined || rawNote === null) return null;
  const trimmed = rawNote.trim();
  if (trimmed.length === 0) return null;
  const parsed = artifactNoteSchema.safeParse(trimmed);
  if (!parsed.success) {
    throw new ArtifactsStoreError(
      ARTIFACT_ERROR_CODES.TOO_LARGE,
      `Artifact note exceeds ${ARTIFACT_NOTE_MAX_CHARS} characters`,
    );
  }
  return parsed.data;
}

export function normalizeRelPathOrThrow(rawPath: string): string {
  const normalized = normalizeArtifactRelPath(rawPath);
  if (normalized === null) {
    throw new ArtifactsStoreError(
      ARTIFACT_ERROR_CODES.INVALID_PATH,
      `Invalid artifact relative path: "${rawPath}"`,
      { path: rawPath },
    );
  }
  return normalized;
}

export function rowToSummary(row: ArtifactRow): ArtifactSummary {
  return {
    id: row.id,
    kind: row.kind,
    title: row.title,
    excerpt: row.excerpt,
    entryPath: row.entry_path,
    projectPath: row.project_path,
    originThreadId: row.origin_thread_id,
    originRoomId: row.origin_room_id,
    sourceUiCardId: row.source_ui_card_id,
    workspaceSyncPath: row.workspace_sync_path,
    headVersion: row.head_version,
    fileCount: row.file_count,
    totalBytes: row.total_bytes,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    deletedAt: row.deleted_at,
  };
}

export function rowToVersionSummary(row: ArtifactVersionRow): ArtifactVersionSummary {
  return {
    version: row.version,
    authorKind: row.author_kind,
    authorId: row.author_id,
    note: row.note,
    restoredFromVersion: row.restored_from_version,
    fileCount: row.file_count,
    totalBytes: row.total_bytes,
    createdAt: row.created_at,
  };
}

export function rowToFileEntry(row: ArtifactVersionFileRow): ArtifactFileEntry {
  return {
    path: row.rel_path,
    sha256: row.sha256,
    mediaType: row.media_type,
    byteLength: row.byte_length,
  };
}

export function rowToStreamEvent(row: ArtifactStreamEventRow): ArtifactStreamEvent {
  return {
    id: row.id,
    artifactId: row.artifact_id,
    version: row.version,
    action: row.action,
    scopeKind: row.scope_kind,
    threadId: row.thread_id,
    turnId: row.turn_id,
    anchorAfterItemId: row.anchor_after_item_id,
    roomId: row.room_id,
    groupSeq: row.group_seq,
    title: row.title,
    kind: row.kind,
    summary: row.summary,
    deletedAt: row.deleted_at,
    createdAt: row.created_at,
  };
}

export function encodeListCursor(payload: ListCursorPayload): string {
  return Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
}

export function decodeListCursor(
  raw: string,
  expectedSortBy: ListCursorPayload["sortBy"],
): ListCursorPayload | null {
  try {
    const parsed = JSON.parse(
      Buffer.from(raw, "base64url").toString("utf8"),
    ) as Partial<ListCursorPayload>;
    if (
      parsed.sortBy === expectedSortBy &&
      typeof parsed.value === "string" &&
      typeof parsed.id === "string" &&
      parsed.id.length > 0
    ) {
      return { sortBy: parsed.sortBy, value: parsed.value, id: parsed.id };
    }
  } catch {
    // Malformed cursor treated as invalid.
  }
  return null;
}

export function countOccurrences(haystack: string, needle: string): number {
  if (needle.length === 0) return 0;
  let count = 0;
  let from = 0;
  while (from <= haystack.length) {
    const idx = haystack.indexOf(needle, from);
    if (idx === -1) break;
    count += 1;
    if (count > 1) return count;
    from = idx + needle.length;
  }
  return count;
}

export function validateVersionBudget(
  files: readonly PreparedFileEntry[],
  entryPath: string,
): number {
  if (files.length === 0) {
    throw new ArtifactsStoreError(
      ARTIFACT_ERROR_CODES.INVALID_PATH,
      "Artifact version must contain at least one file",
    );
  }
  if (files.length > ARTIFACT_VERSION_MAX_FILES) {
    throw new ArtifactsStoreError(
      ARTIFACT_ERROR_CODES.TOO_LARGE,
      `Artifact version exceeds maximum of ${ARTIFACT_VERSION_MAX_FILES} files`,
      { fileCount: files.length, maxFiles: ARTIFACT_VERSION_MAX_FILES },
    );
  }
  let totalBytes = 0;
  let hasEntry = false;
  for (const file of files) {
    if (file.byteLength > ARTIFACT_DISK_FILE_MAX_BYTES) {
      throw new ArtifactsStoreError(
        ARTIFACT_ERROR_CODES.TOO_LARGE,
        `Artifact file "${file.path}" exceeds ${ARTIFACT_DISK_FILE_MAX_BYTES} bytes`,
        { path: file.path, byteLength: file.byteLength, maxBytes: ARTIFACT_DISK_FILE_MAX_BYTES },
      );
    }
    totalBytes += file.byteLength;
    if (file.path === entryPath) hasEntry = true;
  }
  if (totalBytes > ARTIFACT_VERSION_MAX_BYTES) {
    throw new ArtifactsStoreError(
      ARTIFACT_ERROR_CODES.TOO_LARGE,
      `Artifact version total size ${totalBytes} exceeds ${ARTIFACT_VERSION_MAX_BYTES} bytes`,
      { totalBytes, maxBytes: ARTIFACT_VERSION_MAX_BYTES },
    );
  }
  if (!hasEntry) {
    throw new ArtifactsStoreError(
      ARTIFACT_ERROR_CODES.INVALID_PATH,
      `Artifact entryPath "${entryPath}" must exist in version files`,
      { entryPath },
    );
  }
  return totalBytes;
}
