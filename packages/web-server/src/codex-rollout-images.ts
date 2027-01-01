/** Read-only extraction of embedded `input_image` outputs from a Codex thread's rollout JSONL. */
import { constants } from "node:fs";
import { lstat, open } from "node:fs/promises";
import { basename } from "node:path";
import {
  inspectImage,
  isReadableLocalImagePath,
  normalizeLocalImagePath,
  WEB_IMAGE_LIMITS,
  type WebImageRef,
} from "./web-images.ts";

const CHUNK_BYTES = 256 * 1024;
const MAX_LINE_BYTES = Math.ceil(WEB_IMAGE_LIMITS.maxImageBytes / 3) * 4 + 1024 * 1024;
const MAX_DATA_URL_LENGTH = Math.ceil(WEB_IMAGE_LIMITS.maxImageBytes / 3) * 4 + 64;
const DATA_IMAGE_URL = /^data:(image\/(?:png|jpeg|webp|gif));base64,([A-Za-z0-9+/]+={0,2})$/u;
const SESSION_META_MARKER = Buffer.from('"session_meta"');
const INPUT_IMAGE_MARKER = Buffer.from('"input_image"');

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export function threadRolloutPath(thread: unknown): string | undefined {
  if (!thread || typeof thread !== "object") return undefined;
  const rolloutPath = (thread as { path?: unknown }).path;
  return typeof rolloutPath === "string" && rolloutPath.length > 0 ? rolloutPath : undefined;
}

export interface RolloutImageMatch {
  readonly ref: WebImageRef;
  readonly leaf: string;
  readonly bytes?: Buffer;
}

type DecodedRolloutImageMatch = RolloutImageMatch & { readonly bytes: Buffer };

function isAllowedCodexRolloutPath(filePath: string): string | undefined {
  const normalized = normalizeLocalImagePath(filePath);
  if (!isReadableLocalImagePath(normalized)) return undefined;
  const fileName = basename(normalized);
  if (!fileName.startsWith("rollout-") || !fileName.endsWith(".jsonl")) return undefined;
  const segments = normalized.split(/[\\/]/u);
  if (segments.includes("..")) return undefined;
  if (!segments.includes("sessions") && !segments.includes("archived_sessions")) return undefined;
  return normalized;
}

// 只检查官方本地历史文件的长度。预留 JSON 编码、拷贝和同步期间文件增长的空间。
export async function largeCodexRollout(thread: unknown): Promise<boolean> {
  const path = threadRolloutPath(thread);
  if (!path) return false;
  const local = process.platform === "win32" ? path.replace(/^\\\\\?\\(?=[A-Za-z]:\\)/u, "") : path;
  const safe = isAllowedCodexRolloutPath(local);
  if (!safe) return false;
  const info = await lstat(safe).catch(() => undefined);
  return !!info?.isFile() && info.size >= 256 * 1024 * 1024;
}

function decodeInputImageDataUrl(url: string): DecodedRolloutImageMatch | undefined {
  if (url.length > MAX_DATA_URL_LENGTH) return undefined;
  const match = DATA_IMAGE_URL.exec(url);
  if (!match?.[1] || !match[2]) return undefined;
  const bytes = Buffer.from(match[2], "base64");
  if (bytes.toString("base64") !== match[2]) return undefined;
  try {
    const inspected = inspectImage(bytes, match[1]);
    return { ref: inspected.ref, leaf: inspected.leaf, bytes: inspected.bytes };
  } catch {
    return undefined;
  }
}

/**
 * Scan one Codex rollout JSONL file for embedded `input_image` tool outputs matching `callIds`.
 * When `expectedFingerprints` is supplied, only images matching that exact SHA-256 leaf qualify.
 * Otherwise, only `callIds` that resolve to a single distinct image leaf are returned so callers
 * never guess between multiple images emitted by one tool call.
 */
export async function readCodexRolloutImages(input: {
  threadId: string;
  rolloutPath: string;
  callIds: ReadonlySet<string>;
  expectedFingerprints?: ReadonlyMap<string, string>;
  maxTotalBytes?: number;
  maxRetainedEntries?: number;
  signal?: AbortSignal;
}): Promise<Map<string, RolloutImageMatch>> {
  const result = new Map<string, RolloutImageMatch>();
  if (input.callIds.size === 0) return result;
  const maxTotalBytes = input.maxTotalBytes ?? WEB_IMAGE_LIMITS.maxImageBytes;
  const maxRetainedEntries = input.maxRetainedEntries ?? 64;
  const safePath = isAllowedCodexRolloutPath(input.rolloutPath);
  if (!safePath) return result;

  let info;
  try {
    info = await lstat(safePath);
  } catch {
    return result;
  }
  if (info.isSymbolicLink() || !info.isFile()) return result;

  let handle;
  try {
    handle = await open(safePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  } catch {
    return result;
  }

  const candidates = new Map<string, RolloutImageMatch | "ambiguous">();
  const retainedOrder = new Set<string>();
  let retainedBytes = 0;
  let checkedFirstLine = false;

  const handleLine = (rawLine: Buffer): "continue" | "abort" | "done" => {
    const line =
      rawLine.length > 0 && rawLine[rawLine.length - 1] === 0x0d
        ? rawLine.subarray(0, rawLine.length - 1)
        : rawLine;
    if (line.length === 0) return "continue";

    if (!checkedFirstLine) {
      checkedFirstLine = true;
      if (!line.includes(SESSION_META_MARKER)) return "abort";
      try {
        const parsed: unknown = JSON.parse(line.toString("utf8"));
        if (
          !isRecord(parsed) ||
          parsed.type !== "session_meta" ||
          !isRecord(parsed.payload) ||
          parsed.payload.id !== input.threadId
        ) {
          return "abort";
        }
        return "continue";
      } catch {
        return "abort";
      }
    }

    if (!line.includes(INPUT_IMAGE_MARKER)) return "continue";
    let parsed: unknown;
    try {
      parsed = JSON.parse(line.toString("utf8"));
    } catch {
      return "continue";
    }
    if (!isRecord(parsed) || parsed.type !== "response_item" || !isRecord(parsed.payload))
      return "continue";
    const { payload } = parsed;
    if (payload.type !== "custom_tool_call_output" && payload.type !== "function_call_output")
      return "continue";
    const callId = payload.call_id;
    if (typeof callId !== "string" || !input.callIds.has(callId) || !Array.isArray(payload.output))
      return "continue";

    const expectedLeaf = input.expectedFingerprints?.get(callId);
    for (const part of payload.output) {
      if (!isRecord(part) || part.type !== "input_image" || typeof part.image_url !== "string")
        continue;
      if (!input.expectedFingerprints && candidates.get(callId) === "ambiguous") break;
      const decoded = decodeInputImageDataUrl(part.image_url);
      if (!decoded) continue;
      if (input.expectedFingerprints) {
        if (expectedLeaf && decoded.leaf === expectedLeaf) {
          result.set(callId, decoded);
          if (result.size === input.callIds.size) return "done";
        }
        continue;
      }
      const existing = candidates.get(callId);
      if (existing === "ambiguous") break;
      if (existing) {
        if (existing.leaf === decoded.leaf) continue;
        if (existing.bytes) {
          retainedBytes -= existing.bytes.length;
          retainedOrder.delete(callId);
        }
        candidates.set(callId, "ambiguous");
        break;
      }
      if (maxRetainedEntries <= 0 || decoded.bytes.length > maxTotalBytes) {
        candidates.set(callId, { ref: decoded.ref, leaf: decoded.leaf });
        continue;
      }
      candidates.set(callId, decoded);
      retainedOrder.add(callId);
      retainedBytes += decoded.bytes.length;
      for (const oldestId of retainedOrder) {
        if (retainedOrder.size <= maxRetainedEntries && retainedBytes <= maxTotalBytes) break;
        retainedOrder.delete(oldestId);
        const oldest = candidates.get(oldestId);
        if (oldest && oldest !== "ambiguous" && oldest.bytes) {
          retainedBytes -= oldest.bytes.length;
          candidates.set(oldestId, { ref: oldest.ref, leaf: oldest.leaf });
        }
      }
    }
    return "continue";
  };

  try {
    if (!(await handle.stat()).isFile()) return result;
    const readBuffer = Buffer.allocUnsafe(CHUNK_BYTES);
    let parts: Buffer[] = [];
    let partBytes = 0;
    let skippingOversized = false;
    let position = 0;

    while (true) {
      input.signal?.throwIfAborted();
      const { bytesRead } = await handle.read(readBuffer, 0, CHUNK_BYTES, position);
      if (bytesRead === 0) break;
      position += bytesRead;
      let start = 0;
      while (start < bytesRead) {
        const newline = readBuffer.indexOf(0x0a, start);
        if (newline < 0 || newline >= bytesRead) {
          if (!skippingOversized) {
            const sliceLength = bytesRead - start;
            if (partBytes + sliceLength > MAX_LINE_BYTES) {
              if (!checkedFirstLine) return new Map();
              skippingOversized = true;
              parts = [];
              partBytes = 0;
            } else {
              parts.push(Buffer.from(readBuffer.subarray(start, bytesRead)));
              partBytes += sliceLength;
            }
          }
          break;
        }
        if (skippingOversized) {
          skippingOversized = false;
          parts = [];
          partBytes = 0;
        } else {
          const slice = readBuffer.subarray(start, newline);
          const line = parts.length > 0 ? Buffer.concat([...parts, slice]) : slice;
          parts = [];
          partBytes = 0;
          const action = handleLine(line);
          if (action === "abort") return new Map();
          if (action === "done") return result;
        }
        start = newline + 1;
      }
    }

    if (!skippingOversized && partBytes > 0) {
      const action = handleLine(Buffer.concat(parts));
      if (action === "abort") return new Map();
    }
  } catch {
    return input.expectedFingerprints ? result : new Map();
  } finally {
    await handle.close();
  }

  if (!input.expectedFingerprints) {
    for (const [callId, candidate] of candidates) {
      if (candidate !== "ambiguous") result.set(callId, candidate);
    }
  }
  return result;
}
