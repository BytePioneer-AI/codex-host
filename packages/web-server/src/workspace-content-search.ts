/** Bounded full-text content search inside one workspace root. */
import { open, readdir, realpath, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import type {
  WorkspaceContentSearchMatch,
  WorkspaceContentSearchResult,
} from "@codexhost/shared-contracts";
import { RpcError } from "./transport.ts";
import { DEFAULT_FILE_SEARCH_EXCLUDED_DIRECTORIES } from "./workspace-file-search.ts";

export const DEFAULT_CONTENT_SEARCH_MAX_RESULTS = 50;
export const MAX_CONTENT_SEARCH_RESULTS = 100;
export const DEFAULT_CONTENT_SEARCH_TIMEOUT_MS = 2_500;
export const DEFAULT_CONTENT_SEARCH_MAX_FILE_BYTES = 512 * 1024;
export const DEFAULT_CONTENT_SEARCH_MAX_FILES_SCANNED = 4_000;
const BINARY_PROBE_BYTES = 8_192;
const MAX_PREVIEW_CHARS = 200;

export interface WorkspaceContentSearchOptions {
  readonly maxResults?: number;
  readonly caseSensitive?: boolean;
  readonly timeoutMs?: number;
  readonly maxFileBytes?: number;
  readonly maxFilesScanned?: number;
  readonly excludedDirectories?: readonly string[];
  readonly signal?: AbortSignal;
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function isBinaryBuffer(buffer: Buffer): boolean {
  const limit = Math.min(buffer.length, BINARY_PROBE_BYTES);
  for (let i = 0; i < limit; i += 1) {
    if (buffer[i] === 0) return true;
  }
  return false;
}

function formatLinePreview(line: string, matchIndex: number, matchLength: number): string {
  const clean = line.replace(/\r$/u, "");
  if (clean.length <= MAX_PREVIEW_CHARS) return clean.trimEnd();
  // Spend the preview budget on the match first, then on surrounding context.
  const leadingContext = Math.min(48, Math.max(0, MAX_PREVIEW_CHARS - matchLength));
  let sliceStart = Math.max(
    0,
    Math.min(matchIndex - leadingContext, clean.length - MAX_PREVIEW_CHARS),
  );
  let tail = sliceStart + MAX_PREVIEW_CHARS;
  // Offsets are UTF-16 code units. Trim partial pairs at the window edges.
  if (clean.charCodeAt(sliceStart) >= 0xdc00 && clean.charCodeAt(sliceStart) <= 0xdfff)
    sliceStart++;
  if (clean.charCodeAt(tail - 1) >= 0xd800 && clean.charCodeAt(tail - 1) <= 0xdbff) tail--;
  const prefix = sliceStart > 0 ? "…" : "";
  const suffix = tail < clean.length ? "…" : "";
  return `${prefix}${clean.slice(sliceStart, tail).trimEnd()}${suffix}`;
}

/**
 * Find the first match of `needle` inside `rawLine` and return its UTF-16 code-unit
 * `[start, length)` in the original `rawLine`, accounting for characters whose
 * `.toLowerCase()` expansion changes string length (such as `İ` -> `i\u0307`).
 */
function findLineMatchSpan(
  rawLine: string,
  needle: string,
  caseSensitive: boolean,
): { readonly index: number; readonly length: number } | undefined {
  if (caseSensitive) {
    const index = rawLine.indexOf(needle);
    return index < 0 ? undefined : { index, length: needle.length };
  }
  const lowered = rawLine.toLowerCase();
  const loweredIdx = lowered.indexOf(needle);
  if (loweredIdx < 0) return undefined;
  const loweredEnd = loweredIdx + needle.length;
  let rawPos = 0;
  let lowerPos = 0;
  let rawStart: number | undefined;
  let rawEnd: number | undefined;
  for (const ch of rawLine) {
    const lowerLen = ch.toLowerCase().length;
    if (rawStart === undefined && loweredIdx < lowerPos + lowerLen) {
      rawStart = rawPos;
    }
    rawPos += ch.length;
    lowerPos += lowerLen;
    if (loweredEnd <= lowerPos) {
      rawEnd = rawPos;
      break;
    }
  }
  if (rawStart === undefined) return undefined;
  return { index: rawStart, length: Math.max(1, (rawEnd ?? rawPos) - rawStart) };
}

async function readBoundedTextFile(
  absolutePath: string,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<string | undefined> {
  signal?.throwIfAborted();
  let handle;
  try {
    const info = await stat(absolutePath);
    if (!info.isFile() || info.size === 0 || info.size > maxBytes) {
      return undefined;
    }
    handle = await open(absolutePath, "r");
    const opened = await handle.stat();
    if (!opened.isFile() || opened.size === 0 || opened.size > maxBytes) return undefined;
    const buffer = Buffer.allocUnsafe(opened.size);
    let offset = 0;
    while (offset < opened.size) {
      signal?.throwIfAborted();
      const { bytesRead } = await handle.read(buffer, offset, opened.size - offset, offset);
      if (bytesRead <= 0) break;
      offset += bytesRead;
    }
    const content = offset === opened.size ? buffer : buffer.subarray(0, offset);
    if (isBinaryBuffer(content)) return undefined;
    return content.toString("utf8");
  } catch (error) {
    if (signal?.aborted) throw error;
    return undefined;
  } finally {
    await handle?.close().catch(() => {});
  }
}

/**
 * Search plain-text files inside `root` for literal substring `rawQuery`.
 * Stops cleanly at result, file-count, file-size, or time bounds.
 */
export async function searchWorkspaceContent(
  root: string,
  rawQuery: string,
  options: WorkspaceContentSearchOptions = {},
): Promise<WorkspaceContentSearchResult> {
  const callerSignal = options.signal;
  callerSignal?.throwIfAborted();
  if (!rawQuery.isWellFormed()) {
    throw new RpcError("gateway/bad-request", "Search query must be well-formed Unicode.");
  }
  const query = rawQuery.trim();
  if (query.length === 0) {
    return { matches: [], truncated: false };
  }
  const maxResults = Math.min(
    MAX_CONTENT_SEARCH_RESULTS,
    Math.max(1, Math.trunc(options.maxResults ?? DEFAULT_CONTENT_SEARCH_MAX_RESULTS)),
  );
  const caseSensitive = options.caseSensitive === true;
  const timeoutMs = Math.max(
    50,
    Math.trunc(options.timeoutMs ?? DEFAULT_CONTENT_SEARCH_TIMEOUT_MS),
  );
  const maxFileBytes = Math.max(
    1024,
    Math.trunc(options.maxFileBytes ?? DEFAULT_CONTENT_SEARCH_MAX_FILE_BYTES),
  );
  const maxFilesScanned = Math.max(
    1,
    Math.trunc(options.maxFilesScanned ?? DEFAULT_CONTENT_SEARCH_MAX_FILES_SCANNED),
  );
  const excluded = new Set(options.excludedDirectories ?? DEFAULT_FILE_SEARCH_EXCLUDED_DIRECTORIES);
  const needle = caseSensitive ? query : query.toLowerCase();
  const deadline = Date.now() + timeoutMs;

  const resolvedRoot = resolve(root);
  const rootReal = await realpath(resolvedRoot).catch((error: unknown) => {
    if (callerSignal?.aborted) throw error;
    return resolvedRoot;
  });
  const visitedRealpaths = new Set<string>([rootReal]);
  const matches: WorkspaceContentSearchMatch[] = [];
  const realQueue: { absolute: string; relative: string; realPath: string }[] = [
    { absolute: resolvedRoot, relative: "", realPath: rootReal },
  ];
  const symlinkQueue: { absolute: string; relative: string; realPath: string }[] = [];
  let realCursor = 0;
  let symlinkCursor = 0;
  let scannedFiles = 0;
  let truncated = false;
  let timedOut = false;

  while (realCursor < realQueue.length || symlinkCursor < symlinkQueue.length) {
    callerSignal?.throwIfAborted();
    if (Date.now() >= deadline) {
      timedOut = true;
      truncated = true;
      break;
    }
    const fromSymlink = realCursor >= realQueue.length;
    const current = fromSymlink ? symlinkQueue[symlinkCursor++] : realQueue[realCursor++];
    if (current === undefined) break;
    if (fromSymlink) {
      if (visitedRealpaths.has(current.realPath)) continue;
      visitedRealpaths.add(current.realPath);
    }
    let entries;
    try {
      entries = await readdir(current.absolute, { withFileTypes: true });
    } catch {
      continue;
    }
    entries.sort((left, right) => compareText(left.name, right.name));

    for (const entry of entries) {
      callerSignal?.throwIfAborted();
      if (Date.now() >= deadline) {
        timedOut = true;
        truncated = true;
        break;
      }
      const relativePath =
        current.relative === "" ? entry.name : `${current.relative}/${entry.name}`;
      const absolutePath = join(current.absolute, entry.name);
      let fileToRead: string | undefined;
      if (entry.isDirectory()) {
        if (excluded.has(entry.name)) continue;
        const childReal = join(current.realPath, entry.name);
        if (!visitedRealpaths.has(childReal)) {
          if (fromSymlink) {
            symlinkQueue.push({
              absolute: absolutePath,
              relative: relativePath,
              realPath: childReal,
            });
          } else {
            visitedRealpaths.add(childReal);
            realQueue.push({ absolute: absolutePath, relative: relativePath, realPath: childReal });
          }
        }
        continue;
      } else if (entry.isFile()) {
        fileToRead = absolutePath;
      } else if (entry.isSymbolicLink()) {
        let targetReal: string;
        let targetStat;
        try {
          targetReal = await realpath(absolutePath);
          callerSignal?.throwIfAborted();
          targetStat = await stat(targetReal);
          callerSignal?.throwIfAborted();
        } catch (error) {
          if (callerSignal?.aborted) throw error;
          continue;
        }
        if (targetStat.isDirectory()) {
          if (excluded.has(entry.name)) continue;
          if (!visitedRealpaths.has(targetReal)) {
            symlinkQueue.push({
              absolute: absolutePath,
              relative: relativePath,
              realPath: targetReal,
            });
          }
          continue;
        }
        if (!targetStat.isFile()) continue;
        fileToRead = targetReal;
      } else {
        continue;
      }
      if (scannedFiles >= maxFilesScanned) {
        truncated = true;
        break;
      }
      scannedFiles += 1;
      const text = await readBoundedTextFile(fileToRead, maxFileBytes, callerSignal);
      if (text === undefined) continue;
      const haystack = caseSensitive ? text : text.toLowerCase();
      if (!haystack.includes(needle)) continue;

      const lines = text.split("\n");
      for (let lineIdx = 0; lineIdx < lines.length; lineIdx += 1) {
        const rawLine = lines[lineIdx] ?? "";
        const span = findLineMatchSpan(rawLine, needle, caseSensitive);
        if (span === undefined) continue;
        if (matches.length >= maxResults) {
          truncated = true;
          break;
        }
        matches.push({
          path: relativePath,
          line: lineIdx + 1,
          column: span.index + 1,
          preview: formatLinePreview(rawLine, span.index, span.length),
        });
      }
      if (truncated) break;
    }
    if (truncated) break;
  }

  return {
    matches,
    truncated,
    ...(timedOut ? { timedOut: true } : {}),
  };
}
