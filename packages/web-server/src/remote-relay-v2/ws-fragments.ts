import { gunzipSync, gzipSync } from "node:zlib";
import {
  MUX_MAX_CHUNK_BYTES,
  MUX_WS_BINARY,
  MUX_WS_BINARY_PART,
  MUX_WS_MAX_MESSAGE_BYTES,
  MUX_WS_TEXT,
  MUX_WS_TEXT_GZIP,
  MUX_WS_TEXT_GZIP_PART,
  MUX_WS_TEXT_PART,
  splitMuxChunks,
  type MuxFrame,
} from "./crypto.ts";

export { splitMuxChunks } from "./crypto.ts";

export const WS_GZIP_MIN_BYTES = 4096;
export const WS_GZIP_MAX_RATIO = 0.85;
const WS_GZIP_LEVEL = 6;

export type WsDataMuxFrame = Extract<
  MuxFrame,
  | { type: typeof MUX_WS_TEXT }
  | { type: typeof MUX_WS_TEXT_PART }
  | { type: typeof MUX_WS_BINARY }
  | { type: typeof MUX_WS_BINARY_PART }
  | { type: typeof MUX_WS_TEXT_GZIP }
  | { type: typeof MUX_WS_TEXT_GZIP_PART }
>;

export type WsFragmentAssemblyResult =
  | { status: "incomplete" }
  | { status: "message"; kind: "text"; text: string }
  | { status: "message"; kind: "binary"; data: Buffer }
  | { status: "error"; closeCode: number; reason: string };

/**
 * Splits UTF-8 bytes into chunks of at most `maxBytes` without cutting inside any multi-byte
 * UTF-8 code point, so every piece decodes cleanly on its own.
 */
export function splitUtf8SafeChunks(buf: Buffer, maxBytes = MUX_MAX_CHUNK_BYTES): Buffer[] {
  if (buf.length <= maxBytes) return [buf];
  const chunks: Buffer[] = [];
  let offset = 0;
  while (offset < buf.length) {
    let end = Math.min(offset + maxBytes, buf.length);
    if (end < buf.length) {
      // Back up past UTF-8 continuation bytes (10xxxxxx) so every slice is valid UTF-8.
      while (end > offset && (buf[end]! & 0xc0) === 0x80) {
        end -= 1;
      }
      if (end === offset) end = Math.min(offset + maxBytes, buf.length);
    }
    chunks.push(buf.subarray(offset, end));
    offset = end;
  }
  return chunks;
}

/** Case-insensitive RFC-style `Accept-Encoding` token match for `gzip` (rejecting `q=0`). */
export function acceptsGzipEncoding(acceptEncoding: string | undefined): boolean {
  if (typeof acceptEncoding !== "string" || acceptEncoding.length === 0) return false;
  for (const part of acceptEncoding.split(",")) {
    const fields = part.split(";");
    if (fields[0]?.trim().toLowerCase() !== "gzip") continue;
    let rejected = false;
    for (let i = 1; i < fields.length; i += 1) {
      const [rawKey, rawValue] = fields[i]!.split("=", 2);
      if (rawKey?.trim().toLowerCase() === "q" && rawValue !== undefined) {
        const q = Number.parseFloat(rawValue.trim());
        if (Number.isFinite(q) && q <= 0) rejected = true;
      }
    }
    if (!rejected) return true;
  }
  return false;
}

/**
 * Encodes one outbound WebSocket payload into one or more Relay v2 Mux frames sized `<= maxChunkBytes`.
 * When `compressText` is true and a text payload exceeds 4 KiB and compresses below 85% of its raw
 * UTF-8 length, emits `MUX_WS_TEXT_GZIP_PART` / `MUX_WS_TEXT_GZIP` slices.
 */
export function encodeWsMuxFrames(
  streamId: number,
  payload: Buffer,
  isBinary: boolean,
  options: {
    compressText?: boolean | undefined;
    maxChunkBytes?: number | undefined;
  } = {},
): WsDataMuxFrame[] {
  const maxChunkBytes = options.maxChunkBytes ?? MUX_MAX_CHUNK_BYTES;
  if (isBinary) {
    if (payload.length <= maxChunkBytes) {
      return [{ type: MUX_WS_BINARY, streamId, data: payload }];
    }
    const parts = splitMuxChunks(payload, maxChunkBytes);
    return parts.map((data, index) => ({
      type: index === parts.length - 1 ? MUX_WS_BINARY : MUX_WS_BINARY_PART,
      streamId,
      data,
    }));
  }

  if (options.compressText === true && payload.length > WS_GZIP_MIN_BYTES) {
    const gzipped = gzipSync(payload, { level: WS_GZIP_LEVEL });
    if (gzipped.length < payload.length * WS_GZIP_MAX_RATIO) {
      if (gzipped.length <= maxChunkBytes) {
        return [{ type: MUX_WS_TEXT_GZIP, streamId, data: gzipped }];
      }
      const parts = splitMuxChunks(gzipped, maxChunkBytes);
      return parts.map((data, index) => ({
        type: index === parts.length - 1 ? MUX_WS_TEXT_GZIP : MUX_WS_TEXT_GZIP_PART,
        streamId,
        data,
      }));
    }
  }

  if (payload.length <= maxChunkBytes) {
    return [{ type: MUX_WS_TEXT, streamId, text: payload.toString("utf8") }];
  }
  const parts = splitUtf8SafeChunks(payload, maxChunkBytes);
  return parts.map((chunk, index) => ({
    type: index === parts.length - 1 ? MUX_WS_TEXT : MUX_WS_TEXT_PART,
    streamId,
    text: chunk.toString("utf8"),
  }));
}

/**
 * Reassembles inbound fragmented text, binary, and gzip-compressed text WebSocket Mux frames
 * while bounding both compressed wire bytes and decompressed output at `maxMessageBytes`.
 */
export class WsFragmentAssembler {
  private kind: "none" | "text" | "binary" | "text-gzip" = "none";
  private textParts: string[] = [];
  private binaryParts: Buffer[] = [];
  private totalBytes = 0;

  constructor(private readonly maxMessageBytes = MUX_WS_MAX_MESSAGE_BYTES) {}

  reset(): void {
    this.kind = "none";
    this.textParts = [];
    this.binaryParts = [];
    this.totalBytes = 0;
  }

  push(frame: WsDataMuxFrame): WsFragmentAssemblyResult {
    switch (frame.type) {
      case MUX_WS_TEXT_PART: {
        if (this.kind !== "none" && this.kind !== "text") {
          this.reset();
          return { status: "error", closeCode: 1002, reason: "interleaved websocket fragments" };
        }
        const partBytes = Buffer.byteLength(frame.text, "utf8");
        if (this.totalBytes + partBytes > this.maxMessageBytes) {
          this.reset();
          return { status: "error", closeCode: 1009, reason: "message too large" };
        }
        this.kind = "text";
        this.textParts.push(frame.text);
        this.totalBytes += partBytes;
        return { status: "incomplete" };
      }
      case MUX_WS_TEXT: {
        if (this.kind !== "none" && this.kind !== "text") {
          this.reset();
          return { status: "error", closeCode: 1002, reason: "interleaved websocket fragments" };
        }
        const finalBytes = Buffer.byteLength(frame.text, "utf8");
        if (this.totalBytes + finalBytes > this.maxMessageBytes) {
          this.reset();
          return { status: "error", closeCode: 1009, reason: "message too large" };
        }
        if (this.kind === "none") {
          return { status: "message", kind: "text", text: frame.text };
        }
        this.textParts.push(frame.text);
        const text = this.textParts.join("");
        this.reset();
        return { status: "message", kind: "text", text };
      }
      case MUX_WS_BINARY_PART: {
        if (this.kind !== "none" && this.kind !== "binary") {
          this.reset();
          return { status: "error", closeCode: 1002, reason: "interleaved websocket fragments" };
        }
        if (this.totalBytes + frame.data.length > this.maxMessageBytes) {
          this.reset();
          return { status: "error", closeCode: 1009, reason: "message too large" };
        }
        this.kind = "binary";
        this.binaryParts.push(frame.data);
        this.totalBytes += frame.data.length;
        return { status: "incomplete" };
      }
      case MUX_WS_BINARY: {
        if (this.kind !== "none" && this.kind !== "binary") {
          this.reset();
          return { status: "error", closeCode: 1002, reason: "interleaved websocket fragments" };
        }
        if (this.totalBytes + frame.data.length > this.maxMessageBytes) {
          this.reset();
          return { status: "error", closeCode: 1009, reason: "message too large" };
        }
        if (this.kind === "none") {
          return { status: "message", kind: "binary", data: frame.data };
        }
        this.binaryParts.push(frame.data);
        const data = Buffer.concat(this.binaryParts);
        this.reset();
        return { status: "message", kind: "binary", data };
      }
      case MUX_WS_TEXT_GZIP_PART: {
        if (this.kind !== "none" && this.kind !== "text-gzip") {
          this.reset();
          return { status: "error", closeCode: 1002, reason: "interleaved websocket fragments" };
        }
        if (this.totalBytes + frame.data.length > this.maxMessageBytes) {
          this.reset();
          return { status: "error", closeCode: 1009, reason: "message too large" };
        }
        this.kind = "text-gzip";
        this.binaryParts.push(frame.data);
        this.totalBytes += frame.data.length;
        return { status: "incomplete" };
      }
      case MUX_WS_TEXT_GZIP: {
        if (this.kind !== "none" && this.kind !== "text-gzip") {
          this.reset();
          return { status: "error", closeCode: 1002, reason: "interleaved websocket fragments" };
        }
        if (this.totalBytes + frame.data.length > this.maxMessageBytes) {
          this.reset();
          return { status: "error", closeCode: 1009, reason: "message too large" };
        }
        const compressed =
          this.kind === "none" ? frame.data : Buffer.concat([...this.binaryParts, frame.data]);
        this.reset();
        let decompressed: Buffer;
        try {
          decompressed = gunzipSync(compressed, { maxOutputLength: this.maxMessageBytes });
        } catch (error) {
          const code = (error as NodeJS.ErrnoException | undefined)?.code;
          if (code === "ERR_BUFFER_TOO_LARGE") {
            return { status: "error", closeCode: 1009, reason: "message too large" };
          }
          return { status: "error", closeCode: 1002, reason: "invalid gzip websocket payload" };
        }
        if (decompressed.length > this.maxMessageBytes) {
          return { status: "error", closeCode: 1009, reason: "message too large" };
        }
        return { status: "message", kind: "text", text: decompressed.toString("utf8") };
      }
    }
  }
}
