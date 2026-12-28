// Chunking and reassembly helpers mirroring packages/web-server/src/chrome-extension-framing.ts.

const CHUNK_LIMIT_BYTES = 768 * 1024;
const CHUNK_SLICE_CHARS = 700 * 1024;
const MAX_CHUNKS = 2048;
const CHUNK_TTL_MS = 30_000;

let chunkCounter = 0;

function bytesToBase64(bytes) {
  const step = 0x8000;
  let binary = "";
  for (let i = 0; i < bytes.length; i += step) {
    const slice = bytes.subarray(i, i + step);
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

function base64ToBytes(b64) {
  const binary = atob(b64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

export function encodeOutgoingFrames(message) {
  const serialized = new TextEncoder().encode(JSON.stringify(message));
  if (serialized.byteLength <= CHUNK_LIMIT_BYTES) return [message];
  const encoded = bytesToBase64(serialized);
  const id = `e${++chunkCounter}-${Date.now().toString(36)}`;
  const total = Math.ceil(encoded.length / CHUNK_SLICE_CHARS);
  const frames = [];
  for (let seq = 0; seq < total; seq += 1) {
    frames.push({
      type: "chunk",
      id,
      seq,
      total,
      data: encoded.slice(seq * CHUNK_SLICE_CHARS, (seq + 1) * CHUNK_SLICE_CHARS),
    });
  }
  return frames;
}

export class IncomingChunkReassembler {
  constructor() {
    this.pending = new Map();
  }

  push(raw) {
    const now = Date.now();
    for (const [id, entry] of this.pending) {
      if (now - entry.updatedAt > CHUNK_TTL_MS) this.pending.delete(id);
    }
    if (!raw || typeof raw !== "object" || raw.type !== "chunk") return raw;
    const { id, seq, total, data } = raw;
    if (
      typeof id !== "string" ||
      !Number.isInteger(total) ||
      total < 1 ||
      total > MAX_CHUNKS ||
      !Number.isInteger(seq) ||
      seq < 0 ||
      seq >= total ||
      typeof data !== "string"
    ) {
      return undefined;
    }
    let entry = this.pending.get(id);
    if (!entry) {
      entry = { total, parts: new Array(total), received: 0, updatedAt: now };
      this.pending.set(id, entry);
    }
    if (entry.parts[seq] === undefined) {
      entry.parts[seq] = data;
      entry.received += 1;
    }
    entry.updatedAt = now;
    if (entry.received < entry.total) return undefined;
    this.pending.delete(id);
    const decoded = new TextDecoder().decode(base64ToBytes(entry.parts.join("")));
    return JSON.parse(decoded);
  }

  clear() {
    this.pending.clear();
  }
}
