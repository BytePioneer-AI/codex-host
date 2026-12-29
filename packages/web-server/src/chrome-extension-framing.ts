/**
 * Wire framing and chunking for Chrome Native Messaging IPC.
 *
 * Chrome Native Messaging enforces a strict 1 MiB ceiling per stdin/stdout message.
 * Large payloads (such as full-page PNG screenshots or large DOM snapshots) are transparently
 * base64-split into <= 768 KiB chunk envelopes and reassembled on the receiving side.
 */

export const MAX_NATIVE_FRAME_BYTES = 1024 * 1024;
export const DEFAULT_CHUNK_LIMIT_BYTES = 768 * 1024;
export const DEFAULT_CHUNK_SLICE_CHARS = 700 * 1024;
const DEFAULT_MAX_REASSEMBLED_BYTES = 64 * 1024 * 1024;
const DEFAULT_CHUNK_TTL_MS = 30_000;
const MAX_CHUNKS_PER_MESSAGE = 2048;

export interface ExtensionChunkEnvelope {
  readonly type: "chunk";
  readonly id: string;
  readonly seq: number;
  readonly total: number;
  readonly data: string;
}

export function isExtensionChunkEnvelope(value: unknown): value is ExtensionChunkEnvelope {
  if (typeof value !== "object" || value === null) return false;
  const rec = value as Record<string, unknown>;
  return (
    rec.type === "chunk" &&
    typeof rec.id === "string" &&
    rec.id.length > 0 &&
    rec.id.length <= 128 &&
    typeof rec.seq === "number" &&
    typeof rec.total === "number" &&
    typeof rec.data === "string"
  );
}

let chunkSequence = 0;

/** Split a JSON-serializable message into <= 768 KiB frames when it exceeds the Native Messaging ceiling. */
export function encodeExtensionFrames(
  message: unknown,
  options?: {
    readonly limitBytes?: number;
    readonly sliceChars?: number;
  },
): unknown[] {
  const limitBytes = options?.limitBytes ?? DEFAULT_CHUNK_LIMIT_BYTES;
  const sliceChars = options?.sliceChars ?? DEFAULT_CHUNK_SLICE_CHARS;
  const serialized = Buffer.from(JSON.stringify(message), "utf8");
  if (serialized.byteLength <= limitBytes) return [message];

  const encoded = serialized.toString("base64");
  const id = `c${String(++chunkSequence)}-${Date.now().toString(36)}`;
  const total = Math.ceil(encoded.length / sliceChars);
  const frames: ExtensionChunkEnvelope[] = [];
  for (let seq = 0; seq < total; seq += 1) {
    frames.push({
      type: "chunk",
      id,
      seq,
      total,
      data: encoded.slice(seq * sliceChars, (seq + 1) * sliceChars),
    });
  }
  return frames;
}

/** Pack a single JSON object into a 4-byte little-endian length-prefixed Native Messaging frame. */
export function packNativeFrame(message: unknown): Buffer {
  const body = Buffer.from(JSON.stringify(message), "utf8");
  if (body.byteLength > MAX_NATIVE_FRAME_BYTES) {
    throw new Error(`Native Messaging frame exceeds 1 MiB (${String(body.byteLength)} bytes)`);
  }
  const out = Buffer.allocUnsafe(4 + body.byteLength);
  out.writeUInt32LE(body.byteLength, 0);
  body.copy(out, 4);
  return out;
}

/** Incrementally decodes 4-byte LE length-prefixed JSON frames from a socket stream. */
export class NativeFrameDecoder {
  private buffer: Buffer<ArrayBufferLike> = Buffer.alloc(0);

  push(chunk: Buffer): unknown[] {
    this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);
    const messages: unknown[] = [];
    while (this.buffer.length >= 4) {
      const length = this.buffer.readUInt32LE(0);
      if (length > MAX_NATIVE_FRAME_BYTES) {
        this.buffer = Buffer.alloc(0);
        throw new Error(`Incoming Native Messaging frame exceeds 1 MiB (${String(length)} bytes)`);
      }
      if (this.buffer.length < 4 + length) break;
      const payload = this.buffer.subarray(4, 4 + length);
      this.buffer = this.buffer.subarray(4 + length);
      if (length === 0) continue;
      messages.push(JSON.parse(payload.toString("utf8")));
    }
    return messages;
  }

  reset(): void {
    this.buffer = Buffer.alloc(0);
  }
}

interface PendingChunkMessage {
  readonly total: number;
  readonly parts: Array<string | undefined>;
  received: number;
  bytes: number;
  updatedAt: number;
}

/** Reassembles chunked extension messages while bounding memory and pruning stale transfers. */
export class ExtensionChunkReassembler {
  private readonly pending = new Map<string, PendingChunkMessage>();
  private readonly maxBytes: number;
  private readonly ttlMs: number;

  constructor(options?: { readonly maxBytes?: number; readonly ttlMs?: number }) {
    this.maxBytes = options?.maxBytes ?? DEFAULT_MAX_REASSEMBLED_BYTES;
    this.ttlMs = options?.ttlMs ?? DEFAULT_CHUNK_TTL_MS;
  }

  push(raw: unknown, now = Date.now()): unknown | undefined {
    this.prune(now);
    if (!isExtensionChunkEnvelope(raw)) return raw;

    const { id, seq, total, data } = raw;
    if (
      !Number.isInteger(total) ||
      total < 1 ||
      total > MAX_CHUNKS_PER_MESSAGE ||
      !Number.isInteger(seq) ||
      seq < 0 ||
      seq >= total
    ) {
      this.pending.delete(id);
      throw new Error(
        `Invalid extension chunk envelope (id=${id}, seq=${String(seq)}, total=${String(total)})`,
      );
    }

    let entry = this.pending.get(id);
    if (!entry) {
      entry = {
        total,
        parts: new Array<string | undefined>(total),
        received: 0,
        bytes: 0,
        updatedAt: now,
      };
      this.pending.set(id, entry);
    } else if (entry.total !== total) {
      this.pending.delete(id);
      throw new Error(`Conflicting chunk total for extension message ${id}`);
    }

    if (entry.parts[seq] === undefined) {
      entry.parts[seq] = data;
      entry.received += 1;
      entry.bytes += Buffer.byteLength(data, "utf8");
      if (entry.bytes > this.maxBytes) {
        this.pending.delete(id);
        throw new Error(
          `Reassembled extension message ${id} exceeded ${String(this.maxBytes)} bytes`,
        );
      }
    }
    entry.updatedAt = now;

    if (entry.received < entry.total) return undefined;
    this.pending.delete(id);
    const decoded = Buffer.from(entry.parts.join(""), "base64").toString("utf8");
    return JSON.parse(decoded);
  }

  prune(now = Date.now()): void {
    for (const [id, entry] of this.pending) {
      if (now - entry.updatedAt > this.ttlMs) this.pending.delete(id);
    }
  }

  clear(): void {
    this.pending.clear();
  }
}
