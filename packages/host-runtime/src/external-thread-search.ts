import { createHash } from "node:crypto";

import type { JsonObject, JsonValue } from "@codexhost/protocol-core";

const DEFAULT_LIMIT = 250;
const MAX_LIMIT = 250;
const SNIPPET_CONTEXT_LENGTH = 80;

interface SearchCursor {
  readonly version: 1;
  readonly queryKey: string;
  readonly offset: number;
}

export class ExternalThreadSearchRequestError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ExternalThreadSearchRequestError";
  }
}

function queryKey(threadId: string, searchTerm: string): string {
  return createHash("sha256").update(threadId).update("\0").update(searchTerm).digest("base64url");
}

function parseCursor(value: JsonValue | undefined, expectedQueryKey: string): number {
  if (value === undefined || value === null) {
    return 0;
  }
  if (typeof value !== "string" || value.length === 0) {
    throw new ExternalThreadSearchRequestError("cursor must be a non-empty string");
  }
  try {
    const decoded = Buffer.from(value, "base64url").toString("utf8");
    if (Buffer.from(decoded, "utf8").toString("base64url") !== value) {
      throw new Error();
    }
    const cursor = JSON.parse(decoded) as Partial<SearchCursor> | null;
    if (
      cursor?.version !== 1 ||
      cursor.queryKey !== expectedQueryKey ||
      !Number.isSafeInteger(cursor.offset) ||
      (cursor.offset ?? -1) < 0
    ) {
      throw new Error();
    }
    return cursor.offset as number;
  } catch {
    throw new ExternalThreadSearchRequestError("cursor is invalid for this search");
  }
}

function encodeCursor(query: string, offset: number): string {
  const cursor: SearchCursor = { version: 1, queryKey: query, offset };
  return Buffer.from(JSON.stringify(cursor), "utf8").toString("base64url");
}

function occurrenceLimit(value: JsonValue | undefined): number {
  if (value === undefined || value === null) {
    return DEFAULT_LIMIT;
  }
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new ExternalThreadSearchRequestError("limit must be a non-negative integer");
  }
  return Math.max(1, Math.min(MAX_LIMIT, value));
}

function visibleText(item: JsonObject): string | null {
  if (item.type === "agentMessage") {
    return typeof item.text === "string" ? item.text : null;
  }
  if (item.type !== "userMessage" || !Array.isArray(item.content)) {
    return null;
  }
  return item.content
    .flatMap((part) => {
      if (
        typeof part === "object" &&
        part !== null &&
        !Array.isArray(part) &&
        part.type === "text" &&
        typeof part.text === "string"
      ) {
        return [part.text];
      }
      return [];
    })
    .join("");
}

function snippet(
  text: string,
  start: number,
  end: number,
): {
  text: string;
  matchStart: number;
  matchEnd: number;
} {
  let from = Math.max(0, start - SNIPPET_CONTEXT_LENGTH);
  let to = Math.min(text.length, end + SNIPPET_CONTEXT_LENGTH);
  if (from > 0 && text.charCodeAt(from) >= 0xdc00 && text.charCodeAt(from) <= 0xdfff) {
    from -= 1;
  }
  if (to < text.length && text.charCodeAt(to - 1) >= 0xd800 && text.charCodeAt(to - 1) <= 0xdbff) {
    to += 1;
  }
  return { text: text.slice(from, to), matchStart: start - from, matchEnd: end - from };
}

function escapeRegExp(value: string): string {
  let escaped = "";
  for (const character of value) {
    if (character === "\\" || "^$.*+?()[]{}|".includes(character)) {
      escaped += "\\";
    }
    escaped += character;
  }
  return escaped;
}

/** Search the visible user and assistant messages in one External Thread history. */
export function searchExternalThreadOccurrences(
  threadId: string,
  turns: readonly JsonObject[],
  params: JsonObject,
): JsonObject {
  if (typeof params.searchTerm !== "string") {
    throw new ExternalThreadSearchRequestError("searchTerm must be a string");
  }
  const searchTerm = params.searchTerm.trim();
  if (searchTerm.length === 0) {
    return { data: [], nextCursor: null };
  }

  const key = queryKey(threadId, searchTerm);
  const offset = parseCursor(params.cursor, key);
  const limit = occurrenceLimit(params.limit);
  const expression = new RegExp(escapeRegExp(searchTerm), "giu");
  const data: JsonObject[] = [];
  let skipped = 0;
  let hasMore = false;

  for (const turn of turns) {
    if (typeof turn.id !== "string" || !Array.isArray(turn.items)) {
      continue;
    }
    for (const candidate of turn.items) {
      if (typeof candidate !== "object" || candidate === null || Array.isArray(candidate)) {
        continue;
      }
      const item = candidate as JsonObject;
      if (typeof item.id !== "string") {
        continue;
      }
      const text = visibleText(item);
      if (text === null) {
        continue;
      }
      expression.lastIndex = 0;
      let match: RegExpExecArray | null;
      while ((match = expression.exec(text)) !== null) {
        if (skipped < offset) {
          skipped += 1;
          continue;
        }
        if (data.length === limit) {
          hasMore = true;
          break;
        }
        const start = match.index;
        const end = start + match[0].length;
        const matchedSnippet = snippet(text, start, end);
        data.push({
          itemId: item.id,
          snippet: matchedSnippet.text,
          snippetMatchRange: {
            start: matchedSnippet.matchStart,
            end: matchedSnippet.matchEnd,
          },
          turnCursor: JSON.stringify({ anchor: turn.id, includeAnchor: true }),
          turnId: turn.id,
        });
      }
      if (hasMore) {
        break;
      }
    }
    if (hasMore) {
      break;
    }
  }

  return {
    data,
    nextCursor: hasMore ? encodeCursor(key, offset + data.length) : null,
  };
}
