// SPDX-License-Identifier: LGPL-3.0-only

import { GrokConnectError } from "./errors.js";

export const MAX_WATCH_FRAME_BYTES = 4 * 1024 * 1024;

function parseDurationMs(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) return value * 1000;
  if (typeof value === "string") {
    const match = /^(\d+(?:\.\d+)?)s$/u.exec(value.trim());
    if (match) return Number(match[1]) * 1000;
  }
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    const seconds = Number(record["seconds"] ?? 0);
    const nanos = Number(record["nanos"] ?? 0);
    if (Number.isFinite(seconds) && (seconds > 0 || nanos > 0)) {
      return seconds * 1000 + nanos / 1e6;
    }
  }
  return undefined;
}

export function parseRetryAfterMs(headers: Headers, body: string): number | undefined {
  const header = headers.get("retry-after")?.trim();
  if (header) {
    if (/^\d+(?:\.\d+)?$/u.test(header)) return Number(header) * 1000;
    const at = Date.parse(header);
    if (Number.isFinite(at)) return Math.max(0, at - Date.now());
  }
  try {
    const parsed = JSON.parse(body) as {
      retryDelay?: unknown;
      retry_delay?: unknown;
      details?: unknown[];
      error?: { details?: unknown[] };
    };
    const direct = parseDurationMs(parsed.retryDelay ?? parsed.retry_delay);
    if (direct !== undefined) return direct;
    const details = [
      ...(Array.isArray(parsed.details) ? parsed.details : []),
      ...(Array.isArray(parsed.error?.details) ? parsed.error.details : []),
    ];
    for (const detail of details) {
      if (!detail || typeof detail !== "object") continue;
      const rec = detail as Record<string, unknown>;
      const delayMs = parseDurationMs(rec["retryDelay"] ?? rec["retry_delay"]);
      if (delayMs !== undefined) return delayMs;
    }
  } catch {
    // Non-JSON body
  }
  return undefined;
}

function connectTrailerHttpStatus(code: string | undefined): number {
  if (code === "unauthenticated") return 401;
  if (code === "permission_denied") return 403;
  if (code === "resource_exhausted") return 429;
  if (code === "not_found") return 404;
  return 0;
}

/** Encode a single 5-byte ConnectRPC envelope frame (1-byte flags + 4-byte BE length + payload). */
export function encodeConnectEnvelope(payload: unknown, flags = 0): Uint8Array {
  const bodyBytes = new TextEncoder().encode(JSON.stringify(payload ?? {}));
  const envelope = new Uint8Array(5 + bodyBytes.length);
  envelope[0] = flags & 0xff;
  new DataView(envelope.buffer).setUint32(1, bodyBytes.length, false);
  envelope.set(bodyBytes, 5);
  return envelope;
}

/** Decode a ConnectRPC `application/connect+json` 5-byte framed response body into JSON frames. */
export async function* readConnectJsonStream(
  body: ReadableStream<Uint8Array>,
  signal?: AbortSignal,
): AsyncGenerator<Record<string, unknown>, void, void> {
  const reader = body.getReader();
  const cancel = () => {
    void reader.cancel().catch(() => undefined);
  };
  signal?.addEventListener("abort", cancel, { once: true });
  const decoder = new TextDecoder();
  const header = Buffer.alloc(5);
  let chunks: Buffer[] = [];
  let bufferedBytes = 0;

  try {
    while (true) {
      signal?.throwIfAborted();
      const { done, value } = await reader.read();
      signal?.throwIfAborted();
      if (done) break;
      if (value.byteLength > 0) {
        chunks.push(Buffer.from(value));
        bufferedBytes += value.byteLength;
      }
      while (bufferedBytes >= 5) {
        signal?.throwIfAborted();
        if (chunks[0]!.length >= 5) {
          chunks[0]!.copy(header, 0, 0, 5);
        } else {
          let copied = 0;
          for (const chunk of chunks) {
            const count = Math.min(chunk.length, 5 - copied);
            chunk.copy(header, copied, 0, count);
            copied += count;
            if (copied === 5) break;
          }
        }
        const flags = header[0]!;
        const length = header.readUInt32BE(1);
        if (length > MAX_WATCH_FRAME_BYTES) {
          throw new GrokConnectError(
            0,
            `Watch frame length ${length} exceeds the ${MAX_WATCH_FRAME_BYTES}-byte limit`,
            "frame_too_large",
          );
        }
        const frameLength = 5 + length;
        if (bufferedBytes < frameLength) break;
        if (chunks.length > 1) {
          chunks = [Buffer.concat(chunks, bufferedBytes)];
        }
        const frame = chunks[0]!;
        const payload = frame.subarray(5, frameLength);
        bufferedBytes -= frameLength;
        chunks = bufferedBytes > 0 ? [frame.subarray(frameLength)] : [];

        if (flags & 0x02) {
          if (payload.length > 0) {
            const rawTrailer = payload.toString("utf8");
            try {
              const trailer = JSON.parse(rawTrailer) as {
                error?: { code?: string; message?: string };
              };
              if (trailer.error) {
                throw new GrokConnectError(
                  connectTrailerHttpStatus(trailer.error.code),
                  trailer.error.message ?? "Watch stream ended with error",
                  trailer.error.code,
                  parseRetryAfterMs(new Headers(), rawTrailer),
                );
              }
            } catch (error) {
              if (error instanceof GrokConnectError) throw error;
            }
          }
          return;
        }
        if (payload.length === 0) continue;
        try {
          const parsed = JSON.parse(decoder.decode(payload)) as unknown;
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            yield parsed as Record<string, unknown>;
          }
        } catch {
          // Skip malformed JSON payload
        }
      }
    }
  } finally {
    signal?.removeEventListener("abort", cancel);
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}
