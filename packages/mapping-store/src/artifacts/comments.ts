import type { DatabaseSync, SQLInputValue } from "node:sqlite";

import {
  ARTIFACT_ERROR_CODES,
  artifactCommentAnchorSchema,
  artifactCommentIdSchema,
  artifactCommentsCreateDraftParamsSchema,
  artifactCommentsDeleteDraftParamsSchema,
  artifactCommentsListParamsSchema,
  artifactCommentsMarkSentParamsSchema,
  artifactCommentsReplyParamsSchema,
  artifactCommentsResolveParamsSchema,
  artifactCommentsUpdateDraftParamsSchema,
  type ArtifactAnchorStatus,
  type ArtifactCommentAnchor,
  type ArtifactCommentRecord,
  type ArtifactCommentReply,
  type ArtifactCommentStatus,
  type ArtifactCommentTargetScope,
  type ArtifactCommentsCreateDraftParams,
  type ArtifactCommentsDeleteDraftParams,
  type ArtifactCommentsListParams,
  type ArtifactCommentsListResult,
  type ArtifactCommentsMarkSentParams,
  type ArtifactCommentsReplyParams,
  type ArtifactCommentsResolveParams,
  type ArtifactCommentsUpdateDraftParams,
} from "@codexhost/shared-contracts";

import type { ArtifactCasStore } from "./cas.js";
import { isTextMediaType, looksBinaryBuffer } from "./diff.js";
import { ArtifactsStoreError, type MonotonicUlidGenerator } from "./helpers.js";

export interface ListArtifactCommentsInput extends ArtifactCommentsListParams {
  readonly hideDrafts?: boolean | undefined;
}

export interface DeleteArtifactCommentDraftResult {
  readonly deleted: true;
  readonly commentId: string;
  readonly artifactId: string;
}

export interface CommentsStoreContext {
  readonly db: DatabaseSync;
  readonly cas: ArtifactCasStore;
  readonly ulid: MonotonicUlidGenerator;
  readonly now: () => Date;
  readonly runInTransaction: <T>(db: DatabaseSync, work: () => T) => T;
}

interface ArtifactCommentRow {
  readonly id: string;
  readonly artifact_id: string;
  readonly anchor_version: number;
  readonly anchor_json: string;
  readonly body: string;
  readonly status: ArtifactCommentStatus;
  readonly target_host_id: string | null;
  readonly target_scope_kind: "thread" | "group" | null;
  readonly target_thread_id: string | null;
  readonly target_room_id: string | null;
  readonly sent_at: string | null;
  readonly resolved_at: string | null;
  readonly resolved_by: string | null;
  readonly created_at: string;
  readonly updated_at: string;
}

interface ArtifactCommentReplyRow {
  readonly id: string;
  readonly comment_id: string;
  readonly author_kind: "user" | "agent";
  readonly author_id: string | null;
  readonly body: string;
  readonly created_at: string;
}

interface HeadFileLookup {
  readonly sha256: string;
  readonly media_type: string;
}

function parseTargetScope(row: ArtifactCommentRow): ArtifactCommentTargetScope | null {
  if (!row.target_host_id || !row.target_scope_kind) return null;
  return {
    hostId: row.target_host_id,
    scopeKind: row.target_scope_kind,
    ...(row.target_thread_id !== null ? { threadId: row.target_thread_id } : {}),
    ...(row.target_room_id !== null ? { roomId: row.target_room_id } : {}),
  };
}

function parseAnchor(raw: string): ArtifactCommentAnchor {
  return artifactCommentAnchorSchema.parse(JSON.parse(raw));
}

function loadRepliesByCommentIds(
  db: DatabaseSync,
  commentIds: readonly string[],
): Map<string, ArtifactCommentReply[]> {
  const map = new Map<string, ArtifactCommentReply[]>();
  if (commentIds.length === 0) return map;
  const uniqueIds = [...new Set(commentIds)];
  const placeholders = uniqueIds.map(() => "?").join(", ");
  const rows = db
    .prepare(
      `SELECT id, comment_id, author_kind, author_id, body, created_at
       FROM artifact_comment_replies
       WHERE comment_id IN (${placeholders})
       ORDER BY created_at ASC, id ASC`,
    )
    .all(...uniqueIds) as unknown as ArtifactCommentReplyRow[];

  for (const row of rows) {
    const reply: ArtifactCommentReply = {
      id: row.id,
      authorKind: row.author_kind,
      authorId: row.author_id,
      body: row.body,
      createdAt: row.created_at,
    };
    const existing = map.get(row.comment_id);
    if (existing) existing.push(reply);
    else map.set(row.comment_id, [reply]);
  }
  return map;
}

function normalizeWhitespace(value: string): string {
  return value.replace(/\s+/gu, " ").trim();
}

function decodeBasicHtmlEntities(value: string): string {
  return value
    .replace(/&nbsp;/giu, " ")
    .replace(/&amp;/giu, "&")
    .replace(/&lt;/giu, "<")
    .replace(/&gt;/giu, ">")
    .replace(/&quot;/giu, '"')
    .replace(/&#39;|&apos;/giu, "'");
}

function stripInlineMarkdown(text: string): string {
  const codeSpans: string[] = [];
  let result = text.replace(/(`+)([^`\n]+?)\1/gu, (_match, _ticks: string, body: string) => {
    const token = `\u0000CODE${codeSpans.length}\u0000`;
    codeSpans.push(body);
    return token;
  });

  // Autolinks before HTML tag stripping so `<https://...>` preserves its visible text.
  result = result.replace(/<(https?:\/\/[^>\s]+)>/giu, "$1");
  // Images and links keep their rendered label/alt text.
  result = result.replace(/!\[([^\]]*)\]\([^)\n]*\)/gu, "$1");
  result = result.replace(/\[([^\]]+)\]\([^)\n]*\)/gu, "$1");
  result = result.replace(/\[([^\]]+)\]\[[^\]]*\]/gu, "$1");

  // Simple inline HTML tags (treat <br> as space so words on adjacent lines separate cleanly).
  result = result.replace(/<br\s*\/?>/giu, " ");
  result = result.replace(/<\/?[A-Za-z][A-Za-z0-9-]*(?:\s+[^<>]*?)?\/?>/gu, "");

  // Paired emphasis / strong / strikethrough (run twice for nested formatting such as **a _b_**).
  for (let pass = 0; pass < 2; pass += 1) {
    result = result
      .replace(/(?<!\\)\*\*\*((?:(?!\n\n)[\s\S])+?)(?<!\\)\*\*\*/gu, "$1")
      .replace(/(?<!\\)\*\*((?:(?!\n\n)[\s\S])+?)(?<!\\)\*\*/gu, "$1")
      .replace(/(?<!\w)___((?:(?!\n\n)[\s\S])+?)___(?!\w)/gu, "$1")
      .replace(/(?<!\w)__((?:(?!\n\n)[\s\S])+?)__(?!\w)/gu, "$1")
      .replace(/(?<!\\)~~((?:(?!\n\n)[\s\S])+?)(?<!\\)~~/gu, "$1")
      .replace(/(?<!\\)\*([^\s*](?:(?:(?!\n\n)[^*])*[^\s*])?)\*/gu, "$1")
      .replace(/(?<!\w)_([^\s_](?:(?:(?!\n\n)[^_])*[^\s_])?)_(?!\w)/gu, "$1");
  }

  result = result.replace(/\\([\\`*_{}[\]()#+\-.!|>~])/gu, "$1");
  result = decodeBasicHtmlEntities(result);

  if (codeSpans.length > 0) {
    result = result.replace(/\u0000CODE(\d+)\u0000/gu, (_match, rawIdx: string) => {
      return codeSpans[Number(rawIdx)] ?? "";
    });
  }
  return result;
}

function normalizeMarkdownToRenderedText(markdown: string): string {
  const lines = markdown.replace(/\r\n?/gu, "\n").split("\n");
  const normalizedLines: string[] = [];
  let inFence = false;
  let fenceChar = "";

  for (const rawLine of lines) {
    const fenceMatch = /^\s{0,3}(`{3,}|~{3,})/u.exec(rawLine);
    if (fenceMatch) {
      const markerChar = fenceMatch[1]![0]!;
      if (!inFence) {
        inFence = true;
        fenceChar = markerChar;
        continue;
      }
      if (markerChar === fenceChar) {
        inFence = false;
        fenceChar = "";
        continue;
      }
    }

    if (inFence) {
      normalizedLines.push(rawLine);
      continue;
    }

    // Skip link reference definitions, thematic breaks, and GFM table delimiter rows.
    if (/^\s{0,3}\[[^\]]+\]:[ \t]*\S+.*$/u.test(rawLine)) continue;
    if (/^\s{0,3}(?:[-*_][ \t]*){3,}$/u.test(rawLine)) continue;
    if (/^\s*\|?(?:[ \t]*:?-{3,}:?[ \t]*\|)+[ \t]*:?-{3,}:?[ \t]*\|?\s*$/u.test(rawLine)) {
      continue;
    }

    let line = rawLine;
    // Strip blockquotes, ATX headings, list markers, and task-list checkboxes.
    line = line.replace(/^\s{0,3}(?:>[ \t]?)+/u, "");
    line = line.replace(/^\s{0,3}#{1,6}[ \t]+/u, "").replace(/[ \t]+#+[ \t]*$/u, "");
    line = line.replace(/^\s*(?:[-*+]|\d+[.)])[ \t]+(?:\[[ xX]\][ \t]+)?/u, "");

    // Convert unescaped GFM table cell pipes to spaces while preserving escaped `\|`.
    if (line.includes("|")) {
      line = line.replace(/(?<!\\)\|/gu, " ");
    }

    normalizedLines.push(stripInlineMarkdown(line));
  }

  return normalizeWhitespace(normalizedLines.join("\n"));
}

/**
 * Checks whether a rendered-text selection quote still exists in the Markdown source.
 * Tries verbatim inclusion first, then falls back to normalized Markdown plain text so
 * selections crossing inline emphasis, code spans, links, list prefixes, or table cells
 * stay active until the underlying words are actually edited or removed.
 */
export function matchesDocumentTextQuote(markdown: string, quote: string): boolean {
  if (quote.trim().length === 0) return false;
  if (markdown.includes(quote)) return true;

  const normalizedQuote = normalizeWhitespace(quote);
  if (normalizedQuote.length === 0) return false;
  if (normalizeWhitespace(markdown).includes(normalizedQuote)) return true;

  return normalizeMarkdownToRenderedText(markdown).includes(normalizedQuote);
}

async function resolveAnchorStatus(
  db: DatabaseSync,
  cas: ArtifactCasStore,
  artifactId: string,
  anchor: ArtifactCommentAnchor,
  headTextCache: Map<string, string | null>,
  headFileExistsCache: Map<string, boolean>,
): Promise<ArtifactAnchorStatus> {
  if (anchor.kind === "general" && anchor.filePath === undefined) {
    return "active";
  }
  const targetPath = anchor.filePath ?? "document.md";
  const cacheKey = `${artifactId}\0${targetPath}`;

  if (anchor.kind === "document_text") {
    let text = headTextCache.get(cacheKey);
    if (text === undefined) {
      const fileRow = db
        .prepare(
          `SELECT f.sha256, f.media_type
           FROM artifacts a
           INNER JOIN artifact_version_files f
             ON f.artifact_id = a.id AND f.version = a.head_version AND f.rel_path = ?
           WHERE a.id = ?`,
        )
        .get(targetPath, artifactId) as HeadFileLookup | undefined;
      if (!fileRow || !isTextMediaType(fileRow.media_type)) {
        text = null;
      } else {
        try {
          const buf = await cas.readAll(fileRow.sha256);
          text = looksBinaryBuffer(buf) ? null : buf.toString("utf8");
        } catch {
          text = null;
        }
      }
      headTextCache.set(cacheKey, text);
    }
    return text !== null && matchesDocumentTextQuote(text, anchor.quote) ? "active" : "stale";
  }

  let exists = headFileExistsCache.get(cacheKey);
  if (exists === undefined) {
    const row = db
      .prepare(
        `SELECT 1 AS present
         FROM artifacts a
         INNER JOIN artifact_version_files f
           ON f.artifact_id = a.id AND f.version = a.head_version AND f.rel_path = ?
         WHERE a.id = ?`,
      )
      .get(targetPath, artifactId);
    exists = row !== undefined;
    headFileExistsCache.set(cacheKey, exists);
  }
  return exists ? "active" : "stale";
}

async function hydrateCommentRows(
  db: DatabaseSync,
  cas: ArtifactCasStore,
  rows: readonly ArtifactCommentRow[],
): Promise<ArtifactCommentRecord[]> {
  if (rows.length === 0) return [];
  const repliesMap = loadRepliesByCommentIds(
    db,
    rows.map((r) => r.id),
  );
  const headTextCache = new Map<string, string | null>();
  const headFileExistsCache = new Map<string, boolean>();
  const records: ArtifactCommentRecord[] = [];

  for (const row of rows) {
    const anchor = parseAnchor(row.anchor_json);
    const anchorStatus = await resolveAnchorStatus(
      db,
      cas,
      row.artifact_id,
      anchor,
      headTextCache,
      headFileExistsCache,
    );
    records.push({
      id: row.id,
      artifactId: row.artifact_id,
      anchorVersion: row.anchor_version,
      anchor,
      anchorStatus,
      body: row.body,
      status: row.status,
      targetScope: parseTargetScope(row),
      sentAt: row.sent_at,
      resolvedAt: row.resolved_at,
      resolvedBy: row.resolved_by,
      replies: repliesMap.get(row.id) ?? [],
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    });
  }
  return records;
}

export function countSentCommentsByArtifactIds(
  db: DatabaseSync,
  artifactIds: readonly string[],
): Map<string, number> {
  const counts = new Map<string, number>();
  if (artifactIds.length === 0) return counts;
  const uniqueIds = [...new Set(artifactIds)];
  const placeholders = uniqueIds.map(() => "?").join(", ");
  const rows = db
    .prepare(
      `SELECT artifact_id, COUNT(*) AS cnt
       FROM artifact_comments
       WHERE status = 'sent' AND artifact_id IN (${placeholders})
       GROUP BY artifact_id`,
    )
    .all(...uniqueIds) as unknown as Array<{ readonly artifact_id: string; readonly cnt: number }>;
  for (const row of rows) {
    counts.set(row.artifact_id, Number(row.cnt));
  }
  return counts;
}

export async function getArtifactCommentById(
  ctx: CommentsStoreContext,
  commentId: string,
): Promise<ArtifactCommentRecord | null> {
  const parsed = artifactCommentIdSchema.safeParse(commentId);
  if (!parsed.success) return null;
  const row = ctx.db.prepare("SELECT * FROM artifact_comments WHERE id = ?").get(parsed.data) as
    ArtifactCommentRow | undefined;
  if (!row) return null;
  const hydrated = await hydrateCommentRows(ctx.db, ctx.cas, [row]);
  return hydrated[0] ?? null;
}

export async function listArtifactComments(
  ctx: CommentsStoreContext,
  params: ListArtifactCommentsInput = {},
): Promise<ArtifactCommentsListResult> {
  const { hideDrafts, ...rest } = params;
  const parsed = artifactCommentsListParamsSchema.parse(rest);
  const where: string[] = [];
  const args: SQLInputValue[] = [];

  if (parsed.artifactId !== undefined) {
    where.push("artifact_id = ?");
    args.push(parsed.artifactId);
  }
  if (hideDrafts === true) {
    where.push("status != 'draft'");
  }
  if (parsed.status !== undefined) {
    where.push("status = ?");
    args.push(parsed.status);
  } else if (parsed.includeResolved !== true) {
    where.push("status != 'resolved'");
  }
  if (parsed.scopeKind !== undefined) {
    where.push("target_scope_kind = ?");
    args.push(parsed.scopeKind);
  }
  if (parsed.threadId !== undefined) {
    where.push("target_thread_id = ?");
    args.push(parsed.threadId);
  }
  if (parsed.roomId !== undefined) {
    where.push("target_room_id = ?");
    args.push(parsed.roomId);
  }

  const whereClause = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
  const rows = ctx.db
    .prepare(
      `SELECT * FROM artifact_comments
       ${whereClause}
       ORDER BY created_at ASC, id ASC`,
    )
    .all(...args) as unknown as ArtifactCommentRow[];

  return {
    comments: await hydrateCommentRows(ctx.db, ctx.cas, rows),
  };
}

export async function createArtifactCommentDraft(
  ctx: CommentsStoreContext,
  params: ArtifactCommentsCreateDraftParams,
): Promise<ArtifactCommentRecord> {
  const parsed = artifactCommentsCreateDraftParamsSchema.parse(params);
  const nowDate = ctx.now();
  const nowMs = nowDate.getTime();
  const nowIso = nowDate.toISOString();
  const commentId = `cmt_${ctx.ulid.next(nowMs)}`;
  const targetScope = parsed.targetScope ?? null;

  const row = ctx.runInTransaction(ctx.db, () => {
    const artifact = ctx.db
      .prepare("SELECT id, deleted_at FROM artifacts WHERE id = ?")
      .get(parsed.artifactId) as
      { readonly id: string; readonly deleted_at: string | null } | undefined;
    if (!artifact) {
      throw new ArtifactsStoreError(
        ARTIFACT_ERROR_CODES.NOT_FOUND,
        `Artifact not found: ${parsed.artifactId}`,
      );
    }
    if (artifact.deleted_at !== null) {
      throw new ArtifactsStoreError(
        ARTIFACT_ERROR_CODES.DELETED,
        `Cannot comment on deleted artifact: ${parsed.artifactId}`,
      );
    }
    const versionRow = ctx.db
      .prepare("SELECT version FROM artifact_versions WHERE artifact_id = ? AND version = ?")
      .get(parsed.artifactId, parsed.anchorVersion);
    if (!versionRow) {
      throw new ArtifactsStoreError(
        ARTIFACT_ERROR_CODES.NOT_FOUND,
        `Artifact version ${parsed.anchorVersion} not found for ${parsed.artifactId}`,
      );
    }

    ctx.db
      .prepare(
        `INSERT INTO artifact_comments (
          id, artifact_id, anchor_version, anchor_json, body, status,
          target_host_id, target_scope_kind, target_thread_id, target_room_id,
          sent_at, resolved_at, resolved_by, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, 'draft', ?, ?, ?, ?, NULL, NULL, NULL, ?, ?)`,
      )
      .run(
        commentId,
        parsed.artifactId,
        parsed.anchorVersion,
        JSON.stringify(parsed.anchor),
        parsed.body,
        targetScope?.hostId ?? null,
        targetScope?.scopeKind ?? null,
        targetScope?.threadId ?? null,
        targetScope?.roomId ?? null,
        nowIso,
        nowIso,
      );

    return ctx.db
      .prepare("SELECT * FROM artifact_comments WHERE id = ?")
      .get(commentId) as unknown as ArtifactCommentRow;
  });

  const hydrated = await hydrateCommentRows(ctx.db, ctx.cas, [row]);
  return hydrated[0]!;
}

export async function updateArtifactCommentDraft(
  ctx: CommentsStoreContext,
  params: ArtifactCommentsUpdateDraftParams,
): Promise<ArtifactCommentRecord> {
  const parsed = artifactCommentsUpdateDraftParamsSchema.parse(params);
  const nowIso = ctx.now().toISOString();

  const row = ctx.runInTransaction(ctx.db, () => {
    const existing = ctx.db
      .prepare("SELECT * FROM artifact_comments WHERE id = ?")
      .get(parsed.commentId) as ArtifactCommentRow | undefined;
    if (!existing) {
      throw new ArtifactsStoreError(
        ARTIFACT_ERROR_CODES.COMMENT_NOT_FOUND,
        `Artifact comment not found: ${parsed.commentId}`,
      );
    }
    if (existing.status !== "draft") {
      throw new ArtifactsStoreError(
        ARTIFACT_ERROR_CODES.VERSION_CONFLICT,
        `Only draft comments can be edited (comment ${parsed.commentId} is "${existing.status}")`,
        { commentId: parsed.commentId, status: existing.status },
      );
    }
    ctx.db
      .prepare("UPDATE artifact_comments SET body = ?, updated_at = ? WHERE id = ?")
      .run(parsed.body, nowIso, parsed.commentId);
    return ctx.db
      .prepare("SELECT * FROM artifact_comments WHERE id = ?")
      .get(parsed.commentId) as unknown as ArtifactCommentRow;
  });

  const hydrated = await hydrateCommentRows(ctx.db, ctx.cas, [row]);
  return hydrated[0]!;
}

export function deleteArtifactCommentDraft(
  ctx: CommentsStoreContext,
  params: ArtifactCommentsDeleteDraftParams,
): DeleteArtifactCommentDraftResult {
  const parsed = artifactCommentsDeleteDraftParamsSchema.parse(params);
  return ctx.runInTransaction(ctx.db, () => {
    const existing = ctx.db
      .prepare("SELECT id, artifact_id, status FROM artifact_comments WHERE id = ?")
      .get(parsed.commentId) as
      | {
          readonly id: string;
          readonly artifact_id: string;
          readonly status: ArtifactCommentStatus;
        }
      | undefined;
    if (!existing) {
      throw new ArtifactsStoreError(
        ARTIFACT_ERROR_CODES.COMMENT_NOT_FOUND,
        `Artifact comment not found: ${parsed.commentId}`,
      );
    }
    if (existing.status !== "draft") {
      throw new ArtifactsStoreError(
        ARTIFACT_ERROR_CODES.VERSION_CONFLICT,
        `Only draft comments can be deleted (comment ${parsed.commentId} is "${existing.status}")`,
        { commentId: parsed.commentId, status: existing.status },
      );
    }
    ctx.db.prepare("DELETE FROM artifact_comments WHERE id = ?").run(parsed.commentId);
    return {
      deleted: true,
      commentId: existing.id,
      artifactId: existing.artifact_id,
    };
  });
}

export async function markArtifactCommentsSent(
  ctx: CommentsStoreContext,
  params: ArtifactCommentsMarkSentParams,
): Promise<ArtifactCommentsListResult> {
  const parsed = artifactCommentsMarkSentParamsSchema.parse(params);
  const uniqueIds = [...new Set(parsed.commentIds)];
  const nowIso = ctx.now().toISOString();

  const updatedRows = ctx.runInTransaction(ctx.db, () => {
    const placeholders = uniqueIds.map(() => "?").join(", ");
    const existingRows = ctx.db
      .prepare(`SELECT * FROM artifact_comments WHERE id IN (${placeholders})`)
      .all(...uniqueIds) as unknown as ArtifactCommentRow[];
    const byId = new Map(existingRows.map((row) => [row.id, row]));

    for (const id of uniqueIds) {
      if (!byId.has(id)) {
        throw new ArtifactsStoreError(
          ARTIFACT_ERROR_CODES.COMMENT_NOT_FOUND,
          `Artifact comment not found: ${id}`,
        );
      }
    }

    const updateWithScope = ctx.db.prepare(
      `UPDATE artifact_comments
       SET status = 'sent',
           sent_at = COALESCE(sent_at, ?),
           target_host_id = ?,
           target_scope_kind = ?,
           target_thread_id = ?,
           target_room_id = ?,
           updated_at = ?
       WHERE id = ?
         AND (status = 'draft' OR (status = 'sent' AND target_thread_id LIKE 'draft-%'))`,
    );
    const updateWithoutScope = ctx.db.prepare(
      `UPDATE artifact_comments
       SET status = 'sent',
           sent_at = COALESCE(sent_at, ?),
           updated_at = ?
       WHERE id = ? AND status = 'draft'`,
    );

    for (const id of uniqueIds) {
      if (parsed.targetScope) {
        updateWithScope.run(
          nowIso,
          parsed.targetScope.hostId,
          parsed.targetScope.scopeKind,
          parsed.targetScope.threadId ?? null,
          parsed.targetScope.roomId ?? null,
          nowIso,
          id,
        );
      } else {
        updateWithoutScope.run(nowIso, nowIso, id);
      }
    }

    const reloaded = ctx.db
      .prepare(`SELECT * FROM artifact_comments WHERE id IN (${placeholders})`)
      .all(...uniqueIds) as unknown as ArtifactCommentRow[];
    const reloadedById = new Map(reloaded.map((row) => [row.id, row]));
    return uniqueIds.map((id) => reloadedById.get(id)!);
  });

  return {
    comments: await hydrateCommentRows(ctx.db, ctx.cas, updatedRows),
  };
}

export async function replyArtifactComment(
  ctx: CommentsStoreContext,
  params: ArtifactCommentsReplyParams,
): Promise<ArtifactCommentRecord> {
  const parsed = artifactCommentsReplyParamsSchema.parse(params);
  const nowDate = ctx.now();
  const nowMs = nowDate.getTime();
  const nowIso = nowDate.toISOString();
  const replyId = `cmr_${ctx.ulid.next(nowMs)}`;
  const authorKind = parsed.authorKind ?? "user";
  const authorId = parsed.authorId ?? null;

  const row = ctx.runInTransaction(ctx.db, () => {
    const existing = ctx.db
      .prepare("SELECT * FROM artifact_comments WHERE id = ?")
      .get(parsed.commentId) as ArtifactCommentRow | undefined;
    if (!existing || (authorKind === "agent" && existing.status === "draft")) {
      throw new ArtifactsStoreError(
        ARTIFACT_ERROR_CODES.COMMENT_NOT_FOUND,
        `Artifact comment not found: ${parsed.commentId}`,
      );
    }
    if (existing.status === "draft") {
      throw new ArtifactsStoreError(
        ARTIFACT_ERROR_CODES.VERSION_CONFLICT,
        `Cannot reply to unsent draft comment: ${parsed.commentId}`,
        { commentId: parsed.commentId, status: existing.status },
      );
    }
    ctx.db
      .prepare(
        `INSERT INTO artifact_comment_replies (
          id, comment_id, author_kind, author_id, body, created_at
        ) VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(replyId, parsed.commentId, authorKind, authorId, parsed.body, nowIso);
    ctx.db
      .prepare("UPDATE artifact_comments SET updated_at = ? WHERE id = ?")
      .run(nowIso, parsed.commentId);
    return ctx.db
      .prepare("SELECT * FROM artifact_comments WHERE id = ?")
      .get(parsed.commentId) as unknown as ArtifactCommentRow;
  });

  const hydrated = await hydrateCommentRows(ctx.db, ctx.cas, [row]);
  return hydrated[0]!;
}

export async function resolveArtifactComment(
  ctx: CommentsStoreContext,
  params: ArtifactCommentsResolveParams,
): Promise<ArtifactCommentRecord> {
  const parsed = artifactCommentsResolveParamsSchema.parse(params);
  const resolved = parsed.resolved ?? true;
  const nowIso = ctx.now().toISOString();

  const row = ctx.runInTransaction(ctx.db, () => {
    const existing = ctx.db
      .prepare("SELECT * FROM artifact_comments WHERE id = ?")
      .get(parsed.commentId) as ArtifactCommentRow | undefined;
    if (!existing) {
      throw new ArtifactsStoreError(
        ARTIFACT_ERROR_CODES.COMMENT_NOT_FOUND,
        `Artifact comment not found: ${parsed.commentId}`,
      );
    }
    if (existing.status === "draft") {
      throw new ArtifactsStoreError(
        ARTIFACT_ERROR_CODES.VERSION_CONFLICT,
        `Cannot resolve unsent draft comment: ${parsed.commentId}`,
        { commentId: parsed.commentId, status: existing.status },
      );
    }
    if (resolved) {
      ctx.db
        .prepare(
          `UPDATE artifact_comments
           SET status = 'resolved', resolved_at = ?, resolved_by = ?, updated_at = ?
           WHERE id = ?`,
        )
        .run(nowIso, parsed.resolvedBy ?? null, nowIso, parsed.commentId);
    } else {
      ctx.db
        .prepare(
          `UPDATE artifact_comments
           SET status = 'sent', resolved_at = NULL, resolved_by = NULL, updated_at = ?
           WHERE id = ?`,
        )
        .run(nowIso, parsed.commentId);
    }
    return ctx.db
      .prepare("SELECT * FROM artifact_comments WHERE id = ?")
      .get(parsed.commentId) as unknown as ArtifactCommentRow;
  });

  const hydrated = await hydrateCommentRows(ctx.db, ctx.cas, [row]);
  return hydrated[0]!;
}
