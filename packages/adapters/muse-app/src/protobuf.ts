// SPDX-License-Identifier: MIT
// Minimal proto3 wire codec and HTTP-over-Noise chunked framing for Muse gateway.

import { randomBytes } from "node:crypto";

import type { CipherState } from "./noise.js";

const EMPTY = new Uint8Array(0);
export const MAX_NOISE_CHUNK = 65_489;
export const MAX_NOISE_CHUNKS = 256;
const MAX_ASSEMBLY_BYTES = MAX_NOISE_CHUNK * MAX_NOISE_CHUNKS;

export const SERVICE = {
  daemon: 0,
  sentinel: 1,
  vault: 2,
  authd: 3,
  ssh_access: 4,
} as const;

export type ServiceName = keyof typeof SERVICE;

const SERVICE_BY_CODE = new Map<number, ServiceName>(
  Object.entries(SERVICE).map(([name, code]) => [code, name as ServiceName]),
);

export class NoisePayloadTooLargeError extends Error {
  constructor() {
    super("Payload too large for Muse Noise transport framing");
    this.name = "NoisePayloadTooLargeError";
  }
}

export class PbWriter {
  #parts: number[] = [];

  #varint(value: bigint): void {
    let x = BigInt.asUintN(64, value);
    while (x > 0x7fn) {
      this.#parts.push(Number((x & 0x7fn) | 0x80n));
      x >>= 7n;
    }
    this.#parts.push(Number(x));
  }

  #tag(field: number, wire: number): void {
    this.#varint(BigInt((field << 3) | wire));
  }

  uint(field: number, value: number | bigint): this {
    this.#tag(field, 0);
    this.#varint(BigInt(value));
    return this;
  }

  bool(field: number, value: boolean): this {
    return this.uint(field, value ? 1 : 0);
  }

  bytes(field: number, value: Uint8Array): this {
    this.#tag(field, 2);
    this.#varint(BigInt(value.length));
    for (let i = 0; i < value.length; i += 1) {
      this.#parts.push(value[i]!);
    }
    return this;
  }

  string(field: number, value: string): this {
    return this.bytes(field, utf8.enc(value));
  }

  finish(): Uint8Array {
    return Uint8Array.from(this.#parts);
  }
}

export interface PbField {
  field: number;
  wire: number;
  int?: bigint;
  bytes?: Uint8Array;
}

export function pbDecode(buf: Uint8Array): PbField[] {
  const out: PbField[] = [];
  let pos = 0;
  const readVarint = (): bigint => {
    let result = 0n;
    let shift = 0n;
    for (;;) {
      if (pos >= buf.length) throw new Error("pb: truncated varint");
      const byte = buf[pos++]!;
      result |= BigInt(byte & 0x7f) << shift;
      if ((byte & 0x80) === 0) return result;
      shift += 7n;
      if (shift > 70n) throw new Error("pb: varint too long");
    }
  };
  while (pos < buf.length) {
    const key = Number(readVarint());
    const field = key >>> 3;
    const wire = key & 7;
    if (field === 0) throw new Error("pb: invalid field 0");
    if (wire === 0) {
      out.push({ field, wire, int: readVarint() });
    } else if (wire === 2) {
      const length = Number(readVarint());
      if (pos + length > buf.length) throw new Error("pb: truncated bytes");
      out.push({ field, wire, bytes: buf.subarray(pos, pos + length) });
      pos += length;
    } else if (wire === 1) {
      if (pos + 8 > buf.length) throw new Error("pb: truncated fixed64");
      pos += 8;
    } else if (wire === 5) {
      if (pos + 4 > buf.length) throw new Error("pb: truncated fixed32");
      pos += 4;
    } else {
      throw new Error(`pb: unsupported wire type ${wire}`);
    }
  }
  return out;
}

export function pbGet(fields: PbField[], fieldNumber: number): PbField | undefined {
  return fields.find((field) => field.field === fieldNumber);
}

export const utf8 = {
  enc: (text: string): Uint8Array => new TextEncoder().encode(text),
  dec: (bytes: Uint8Array): string => new TextDecoder().decode(bytes),
};

export interface NoiseHttpRequest {
  service: ServiceName;
  verb: string;
  path: string;
  headers: Array<[string, string]>;
  body: Uint8Array;
}

export type InboundNoiseFrame =
  | {
      kind: "response";
      streamId: bigint;
      status: number;
      headers: Array<[string, string]>;
      body: Uint8Array;
      endBody: boolean;
    }
  | {
      kind: "bodyChunk";
      streamId: bigint;
      data: Uint8Array;
      endBody: boolean;
    }
  | {
      kind: "reset";
      streamId: bigint;
      code: number;
      reason: string;
    };

export type DecodedClientFrame =
  | {
      kind: "request";
      service: ServiceName;
      streamId: bigint;
      verb: string;
      path: string;
      headers: Array<[string, string]>;
      body: Uint8Array;
    }
  | {
      kind: "reset";
      service: ServiceName;
      streamId: bigint;
      code: number;
      reason: string;
    };

function encodeHeaders(writer: PbWriter, field: number, headers: Array<[string, string]>): void {
  for (const [name, value] of headers) {
    writer.bytes(field, new PbWriter().string(1, name).string(2, value).finish());
  }
}

function decodeHeaders(fields: PbField[], field: number): Array<[string, string]> {
  return fields
    .filter((entry) => entry.field === field && entry.bytes)
    .map((entry) => {
      const header = pbDecode(entry.bytes!);
      return [
        utf8.dec(pbGet(header, 1)?.bytes ?? EMPTY),
        utf8.dec(pbGet(header, 2)?.bytes ?? EMPTY),
      ] as [string, string];
    });
}

interface PendingAssembly {
  total: number;
  chunks: Map<number, Uint8Array>;
  bytes: number;
  createdAt: number;
}

export class NoiseChunkAssembler {
  #assemblies = new Map<bigint, PendingAssembly>();

  push(plainTransportFrame: Uint8Array): Uint8Array | null {
    const fields = pbDecode(plainTransportFrame);
    const chunkId = BigInt.asIntN(64, pbGet(fields, 1)?.int ?? 0n);
    const index = Number(pbGet(fields, 2)?.int ?? 0n);
    const total = Number(pbGet(fields, 3)?.int ?? 1n);
    const payload = pbGet(fields, 4)?.bytes ?? EMPTY;

    if (total < 1 || total > MAX_NOISE_CHUNKS || index < 0 || index >= total) {
      throw new Error("NoiseTransport: invalid chunk header");
    }
    if (total === 1) return payload;

    const now = Date.now();
    for (const [key, entry] of this.#assemblies) {
      if (now - entry.createdAt > 60_000) this.#assemblies.delete(key);
    }
    let assembly = this.#assemblies.get(chunkId);
    if (!assembly) {
      if (this.#assemblies.size >= 16) {
        throw new Error("NoiseTransport: too many pending chunk assemblies");
      }
      assembly = { total, chunks: new Map(), bytes: 0, createdAt: now };
      this.#assemblies.set(chunkId, assembly);
    }
    if (assembly.total !== total || assembly.chunks.has(index)) {
      throw new Error("NoiseTransport: inconsistent noise chunk sequence");
    }
    assembly.bytes += payload.length;
    if (assembly.bytes > MAX_ASSEMBLY_BYTES) {
      throw new Error("NoiseTransport: chunk assembly exceeded byte budget");
    }
    assembly.chunks.set(index, new Uint8Array(payload));
    if (assembly.chunks.size < total) return null;

    this.#assemblies.delete(chunkId);
    const whole = new Uint8Array(assembly.bytes);
    let offset = 0;
    for (let i = 0; i < total; i += 1) {
      const part = assembly.chunks.get(i)!;
      whole.set(part, offset);
      offset += part.length;
    }
    return whole;
  }
}

export function splitAndEncryptPayload(
  cipher: CipherState,
  payload: Uint8Array,
  maxChunk = MAX_NOISE_CHUNK,
): Uint8Array[] {
  const total = Math.max(1, Math.ceil(payload.length / maxChunk));
  if (total > MAX_NOISE_CHUNKS) throw new NoisePayloadTooLargeError();
  const chunkId = BigInt.asIntN(64, randomBytes(8).readBigUInt64LE());
  const frames: Uint8Array[] = [];
  for (let index = 0; index < total; index += 1) {
    const part = payload.subarray(index * maxChunk, (index + 1) * maxChunk);
    const frame = new PbWriter()
      .uint(1, chunkId)
      .uint(2, index)
      .uint(3, total)
      .bytes(4, part)
      .finish();
    frames.push(cipher.encryptWithAd(EMPTY, frame));
  }
  return frames;
}

export class NoiseTransport {
  #nextStreamId = 1n;
  #dead = false;
  #assembler = new NoiseChunkAssembler();
  readonly #send: CipherState;
  readonly #recv: CipherState;

  constructor(send: CipherState, recv: CipherState) {
    this.#send = send;
    this.#recv = recv;
  }

  isDead(): boolean {
    return this.#dead;
  }

  destroy(): void {
    this.#dead = true;
    this.#send.destroy();
    this.#recv.destroy();
  }

  #guard<T>(fn: () => T): T {
    if (this.#dead) throw new Error("NoiseTransport: transport is dead after prior failure");
    try {
      return fn();
    } catch (error) {
      this.#dead = true;
      throw error;
    }
  }

  encryptRequest(request: NoiseHttpRequest): { streamId: bigint; frames: Uint8Array[] } {
    if (request.body.length > MAX_ASSEMBLY_BYTES) throw new NoisePayloadTooLargeError();
    const streamId = this.#nextStreamId;
    const appRequest = new PbWriter().string(1, request.verb).string(2, request.path);
    encodeHeaders(appRequest, 3, request.headers);
    if (request.body.length > 0) appRequest.bytes(4, request.body);
    appRequest.bool(5, true);

    const serviceFrame = new PbWriter().uint(1, streamId).bytes(2, appRequest.finish()).finish();
    const frames = this.#wrap(request.service, serviceFrame);
    this.#nextStreamId += 1n;
    return { streamId, frames };
  }

  encryptReset(service: ServiceName, streamId: bigint, reason = ""): Uint8Array[] {
    const reset = new PbWriter().uint(1, 1);
    if (reason) reset.string(2, reason);
    const serviceFrame = new PbWriter().uint(1, streamId).bytes(5, reset.finish()).finish();
    return this.#wrap(service, serviceFrame);
  }

  #wrap(service: ServiceName, serviceFrame: Uint8Array): Uint8Array[] {
    const serviceRequest = new PbWriter();
    if (SERVICE[service] !== 0) serviceRequest.uint(1, SERVICE[service]);
    serviceRequest.bytes(2, serviceFrame);
    const payload = serviceRequest.finish();
    return this.#guard(() => splitAndEncryptPayload(this.#send, payload));
  }

  decrypt(message: Uint8Array): InboundNoiseFrame | null {
    return this.#guard(() => {
      const plain = this.#recv.decryptWithAd(EMPTY, message);
      const whole = this.#assembler.push(plain);
      if (!whole) return null;

      const responseBytes = pbGet(pbDecode(whole), 1)?.bytes;
      if (!responseBytes || responseBytes.length === 0) {
        throw new Error("NoiseTransport: empty ServiceResponse payload");
      }
      const serviceFrame = pbDecode(responseBytes);
      const streamId = BigInt.asIntN(64, pbGet(serviceFrame, 1)?.int ?? 0n);

      const responsePayload = pbGet(serviceFrame, 3)?.bytes;
      if (responsePayload) {
        const parsed = pbDecode(responsePayload);
        return {
          kind: "response",
          streamId,
          status: Number(pbGet(parsed, 1)?.int ?? 0n),
          headers: decodeHeaders(parsed, 2),
          body: new Uint8Array(pbGet(parsed, 3)?.bytes ?? EMPTY),
          endBody: (pbGet(parsed, 4)?.int ?? 0n) !== 0n,
        };
      }
      const bodyChunkPayload = pbGet(serviceFrame, 4)?.bytes;
      if (bodyChunkPayload) {
        const parsed = pbDecode(bodyChunkPayload);
        return {
          kind: "bodyChunk",
          streamId,
          data: new Uint8Array(pbGet(parsed, 1)?.bytes ?? EMPTY),
          endBody: (pbGet(parsed, 2)?.int ?? 0n) !== 0n,
        };
      }
      const resetPayload = pbGet(serviceFrame, 5)?.bytes;
      if (resetPayload) {
        const parsed = pbDecode(resetPayload);
        return {
          kind: "reset",
          streamId,
          code: Number(pbGet(parsed, 1)?.int ?? 0n),
          reason: utf8.dec(pbGet(parsed, 2)?.bytes ?? EMPTY),
        };
      }
      if (pbGet(serviceFrame, 2)) {
        throw new Error("NoiseTransport: unexpected request frame from server");
      }
      return null;
    });
  }
}

/** Server-side helpers for decoding client requests and encoding ServiceResponse frames (used by mock servers/tests). */
export function decodeServiceRequestPayload(whole: Uint8Array): DecodedClientFrame | null {
  const sr = pbDecode(whole);
  const serviceCode = Number(pbGet(sr, 1)?.int ?? 0n);
  const service = SERVICE_BY_CODE.get(serviceCode) ?? "daemon";
  const frameBytes = pbGet(sr, 2)?.bytes;
  if (!frameBytes) return null;
  const sf = pbDecode(frameBytes);
  const streamId = BigInt.asIntN(64, pbGet(sf, 1)?.int ?? 0n);
  const reqBytes = pbGet(sf, 2)?.bytes;
  if (reqBytes) {
    const req = pbDecode(reqBytes);
    return {
      kind: "request",
      service,
      streamId,
      verb: utf8.dec(pbGet(req, 1)?.bytes ?? EMPTY),
      path: utf8.dec(pbGet(req, 2)?.bytes ?? EMPTY),
      headers: decodeHeaders(req, 3),
      body: new Uint8Array(pbGet(req, 4)?.bytes ?? EMPTY),
    };
  }
  const resetBytes = pbGet(sf, 5)?.bytes;
  if (resetBytes) {
    const reset = pbDecode(resetBytes);
    return {
      kind: "reset",
      service,
      streamId,
      code: Number(pbGet(reset, 1)?.int ?? 0n),
      reason: utf8.dec(pbGet(reset, 2)?.bytes ?? EMPTY),
    };
  }
  return null;
}

export function encodeServiceResponseFrames(
  cipher: CipherState,
  input: {
    streamId: bigint;
    status: number;
    headers?: Array<[string, string]>;
    body?: Uint8Array;
    endBody: boolean;
  },
  maxChunk = MAX_NOISE_CHUNK,
): Uint8Array[] {
  const response = new PbWriter().uint(1, input.status);
  if (input.headers?.length) encodeHeaders(response, 2, input.headers);
  if (input.body?.length) response.bytes(3, input.body);
  if (input.endBody) response.bool(4, true);
  const sf = new PbWriter().uint(1, input.streamId).bytes(3, response.finish()).finish();
  const sr = new PbWriter().bytes(1, sf).finish();
  return splitAndEncryptPayload(cipher, sr, maxChunk);
}

export function encodeServiceBodyChunkFrames(
  cipher: CipherState,
  input: { streamId: bigint; data: Uint8Array; endBody: boolean },
  maxChunk = MAX_NOISE_CHUNK,
): Uint8Array[] {
  const chunk = new PbWriter();
  if (input.data.length > 0) chunk.bytes(1, input.data);
  if (input.endBody) chunk.bool(2, true);
  const sf = new PbWriter().uint(1, input.streamId).bytes(4, chunk.finish()).finish();
  const sr = new PbWriter().bytes(1, sf).finish();
  return splitAndEncryptPayload(cipher, sr, maxChunk);
}

export function encodeServiceResetFrames(
  cipher: CipherState,
  input: { streamId: bigint; code?: number; reason?: string },
): Uint8Array[] {
  const reset = new PbWriter().uint(1, input.code ?? 1);
  if (input.reason) reset.string(2, input.reason);
  const sf = new PbWriter().uint(1, input.streamId).bytes(5, reset.finish()).finish();
  const sr = new PbWriter().bytes(1, sf).finish();
  return splitAndEncryptPayload(cipher, sr);
}
