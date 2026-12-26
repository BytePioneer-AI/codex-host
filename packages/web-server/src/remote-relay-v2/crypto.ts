import {
  createCipheriv,
  createDecipheriv,
  createECDH,
  createHmac,
  hkdfSync,
  randomBytes,
  timingSafeEqual,
  type ECDH,
} from "node:crypto";

export const PACKET_CLIENT_HELLO = 0x01;
export const PACKET_SERVER_HELLO = 0x02;
export const PACKET_ENCRYPTED_MUX = 0x03;
export const PACKET_RESUME_HELLO = 0x04;
export const PACKET_RESUME_OK = 0x05;
export const PACKET_RESUME_REJECT = 0x06;
export const PACKET_ACCOUNT_PAIR_HELLO = 0x07;
export const PACKET_ACCOUNT_PAIR_OK = 0x08;
export const PACKET_ACCOUNT_PAIR_ERROR = 0x09;
export const MAX_ACCOUNT_PAIR_FRAME_BYTES = 32 * 1024;

export const MUX_HTTP_REQ_HEAD = 0x10;
export const MUX_HTTP_REQ_BODY = 0x11;
export const MUX_HTTP_REQ_END = 0x12;
export const MUX_HTTP_RES_HEAD = 0x13;
export const MUX_HTTP_RES_BODY = 0x14;
export const MUX_HTTP_RES_END = 0x15;
export const MUX_STREAM_RST = 0x16;
export const MUX_WS_OPEN = 0x20;
export const MUX_WS_OPEN_OK = 0x21;
export const MUX_WS_TEXT = 0x22;
export const MUX_WS_BINARY = 0x23;
export const MUX_WS_CLOSE = 0x24;
export const MUX_WS_TEXT_PART = 0x25;
export const MUX_WS_BINARY_PART = 0x26;
export const MUX_WS_TEXT_GZIP = 0x27;
export const MUX_WS_TEXT_GZIP_PART = 0x28;
export const MUX_PING = 0x30;
export const MUX_PONG = 0x31;
export const MUX_ACK = 0x32;

export const MUX_MAX_CHUNK_BYTES = 64 * 1024;
export const MUX_WS_MAX_MESSAGE_BYTES = 16 * 1024 * 1024;
export const RELAY_V2_MAX_FRAME_BYTES = 256 * 1024;
export const RELAY_V2_REPLAY_RING_BYTES = 256 * 1024;
export const RELAY_V2_RESUME_GRACE_MS = 60_000;

const PING_ACK_MAGIC = Buffer.from("PGAK", "ascii");
const PONG_ACK_MAGIC = Buffer.from("POAK", "ascii");

const P256_UNCOMPRESSED_KEY_BYTES = 65;
const NONCE_BYTES = 16;
const PROOF_BYTES = 32;
const AES_KEY_BYTES = 32;
const GCM_IV_BYTES = 12;
const GCM_TAG_BYTES = 16;
const SEQ_BYTES = 8;
const MUX_HEADER_BYTES = 5;
const CLIENT_HELLO_BYTES = 1 + P256_UNCOMPRESSED_KEY_BYTES + NONCE_BYTES + PROOF_BYTES; // 114
const SERVER_HELLO_HEADER_BYTES = 1 + P256_UNCOMPRESSED_KEY_BYTES + NONCE_BYTES + PROOF_BYTES + 2; // 116
const MAX_UINT64 = 0xffff_ffff_ffff_ffffn;

export type RelayV2CryptoErrorCode = "auth" | "format" | "replay" | "decrypt" | "overflow";

export class RelayV2CryptoError extends Error {
  constructor(
    public readonly code: RelayV2CryptoErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "RelayV2CryptoError";
  }
}

export type RelayHostPlatform = "darwin" | "win32" | "linux";

export interface ServerHelloMeta {
  protocol: 2;
  appVersion: string;
  hostId: string;
  hostName?: string | undefined;
  platform?: RelayHostPlatform | undefined;
  peerId?: string | undefined;
  tunnelSessionId?: string | undefined;
}

export function sanitizeRelayPlatform(raw: unknown): RelayHostPlatform | undefined {
  if (raw === "darwin" || raw === "win32" || raw === "linux") return raw;
  return undefined;
}

export function sanitizeRelayHostName(raw: string | undefined): string | undefined {
  if (typeof raw !== "string") return undefined;
  const cleaned = raw
    .replace(/[\u0000-\u001f\u007f]+/gu, " ")
    .trim()
    .replace(/\.(?:local|lan)$/iu, "")
    .trim()
    .slice(0, 64)
    .trim();
  return cleaned.length > 0 ? cleaned : undefined;
}

export type ResumeRejectReason = "unknown" | "expired" | "overflow" | "auth" | "format";

export type MuxHeaders = Record<string, string | string[]>;

export interface HttpReqHead {
  method: string;
  path: string;
  headers: MuxHeaders;
  hasBody: boolean;
}

export interface HttpResHead {
  status: number;
  headers: MuxHeaders;
}

export interface WsOpenPayload {
  path: string;
  protocols?: string[] | undefined;
  acceptEncoding?: string | undefined;
}

export type MuxFrame =
  | { type: typeof MUX_HTTP_REQ_HEAD; streamId: number; head: HttpReqHead }
  | { type: typeof MUX_HTTP_REQ_BODY; streamId: number; chunk: Buffer }
  | { type: typeof MUX_HTTP_REQ_END; streamId: number }
  | { type: typeof MUX_HTTP_RES_HEAD; streamId: number; head: HttpResHead }
  | { type: typeof MUX_HTTP_RES_BODY; streamId: number; chunk: Buffer }
  | { type: typeof MUX_HTTP_RES_END; streamId: number }
  | { type: typeof MUX_STREAM_RST; streamId: number; message: string }
  | { type: typeof MUX_WS_OPEN; streamId: number; open: WsOpenPayload }
  | { type: typeof MUX_WS_OPEN_OK; streamId: number; protocol: string }
  | { type: typeof MUX_WS_TEXT; streamId: number; text: string }
  | { type: typeof MUX_WS_TEXT_PART; streamId: number; text: string }
  | { type: typeof MUX_WS_BINARY; streamId: number; data: Buffer }
  | { type: typeof MUX_WS_BINARY_PART; streamId: number; data: Buffer }
  | { type: typeof MUX_WS_TEXT_GZIP; streamId: number; data: Buffer }
  | { type: typeof MUX_WS_TEXT_GZIP_PART; streamId: number; data: Buffer }
  | { type: typeof MUX_WS_CLOSE; streamId: number; code: number; reason: string }
  | { type: typeof MUX_PING; streamId: number; payload: Buffer }
  | { type: typeof MUX_PONG; streamId: number; payload: Buffer }
  | { type: typeof MUX_ACK; streamId: number; lastRecvSeq: bigint };

function encodeSeqBe(seq: bigint): Buffer {
  if (seq < 0n || seq > MAX_UINT64) {
    throw new RelayV2CryptoError("overflow", "Sequence number out of uint64 range");
  }
  const buf = Buffer.allocUnsafe(SEQ_BYTES);
  buf.writeBigUInt64BE(seq, 0);
  return buf;
}

function makeGcmIv(seq: bigint): { iv: Buffer; aad: Buffer } {
  if (seq < 0n || seq > MAX_UINT64) {
    throw new RelayV2CryptoError("overflow", "Sequence number out of uint64 range");
  }
  const iv = Buffer.alloc(GCM_IV_BYTES);
  iv.writeBigUInt64BE(seq, 4);
  return { iv, aad: iv.subarray(4, 12) };
}

function encryptAesGcm(key: Buffer, seq: bigint, plaintext: Buffer): Buffer {
  const { iv, aad } = makeGcmIv(seq);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(aad);
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([ciphertext, tag]);
}

function decryptAesGcm(key: Buffer, seq: bigint, ciphertextWithTag: Buffer): Buffer {
  if (ciphertextWithTag.length < GCM_TAG_BYTES) {
    throw new RelayV2CryptoError("format", "Encrypted payload too short");
  }
  const { iv, aad } = makeGcmIv(seq);
  const ciphertext = ciphertextWithTag.subarray(0, ciphertextWithTag.length - GCM_TAG_BYTES);
  const tag = ciphertextWithTag.subarray(ciphertextWithTag.length - GCM_TAG_BYTES);
  try {
    const decipher = createDecipheriv("aes-256-gcm", key, iv);
    decipher.setAAD(aad);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  } catch {
    throw new RelayV2CryptoError("decrypt", "AES-256-GCM authentication failed");
  }
}

function computeClientProof(
  pskBytes: Buffer,
  hostId: string,
  clientPub: Buffer,
  clientNonce: Buffer,
): Buffer {
  return createHmac("sha256", pskBytes)
    .update(Buffer.from("ch-v2-c2h|", "utf8"))
    .update(Buffer.from(hostId, "utf8"))
    .update(Buffer.from("|", "utf8"))
    .update(clientPub)
    .update(Buffer.from("|", "utf8"))
    .update(clientNonce)
    .digest();
}

function computeServerProof(
  pskBytes: Buffer,
  hostId: string,
  clientPub: Buffer,
  serverPub: Buffer,
  clientNonce: Buffer,
  serverNonce: Buffer,
): Buffer {
  return createHmac("sha256", pskBytes)
    .update(Buffer.from("ch-v2-h2c|", "utf8"))
    .update(Buffer.from(hostId, "utf8"))
    .update(Buffer.from("|", "utf8"))
    .update(clientPub)
    .update(Buffer.from("|", "utf8"))
    .update(serverPub)
    .update(Buffer.from("|", "utf8"))
    .update(clientNonce)
    .update(Buffer.from("|", "utf8"))
    .update(serverNonce)
    .digest();
}

export function deriveSessionKeys(options: {
  sharedSecret: Buffer;
  psk: string;
  hostId: string;
  clientNonce: Buffer;
  serverNonce: Buffer;
}): { keyC2H: Buffer; keyH2C: Buffer; resumeKey: Buffer } {
  const pskBytes = Buffer.from(options.psk, "utf8");
  const ikm = Buffer.concat([options.sharedSecret, pskBytes]);
  const salt = Buffer.concat([options.clientNonce, options.serverNonce]);
  const info = Buffer.from(`ch-v2-session|${options.hostId}`, "utf8");
  const derived = Buffer.from(hkdfSync("sha256", ikm, salt, info, AES_KEY_BYTES * 3));
  return {
    keyC2H: Buffer.from(derived.subarray(0, AES_KEY_BYTES)),
    keyH2C: Buffer.from(derived.subarray(AES_KEY_BYTES, AES_KEY_BYTES * 2)),
    resumeKey: Buffer.from(derived.subarray(AES_KEY_BYTES * 2, AES_KEY_BYTES * 3)),
  };
}

export class RelayV2Cipher {
  private readonly sendKey: Buffer;
  private readonly recvKey: Buffer;
  private nextSendSeq: bigint;
  private nextRecvSeq: bigint;

  constructor(options: {
    sendKey: Buffer;
    recvKey: Buffer;
    initialSendSeq?: bigint;
    initialRecvSeq?: bigint;
  }) {
    if (options.sendKey.length !== AES_KEY_BYTES || options.recvKey.length !== AES_KEY_BYTES) {
      throw new RelayV2CryptoError("format", "AES-256-GCM keys must be 32 bytes");
    }
    this.sendKey = Buffer.from(options.sendKey);
    this.recvKey = Buffer.from(options.recvKey);
    this.nextSendSeq = options.initialSendSeq ?? 1n;
    this.nextRecvSeq = options.initialRecvSeq ?? 1n;
  }

  get sendSequence(): bigint {
    return this.nextSendSeq;
  }

  get expectedRecvSequence(): bigint {
    return this.nextRecvSeq;
  }

  encryptWithSeq(plaintext: Buffer): { seq: bigint; packet: Buffer } {
    const seq = this.nextSendSeq;
    if (seq > MAX_UINT64) {
      throw new RelayV2CryptoError("overflow", "Send sequence exhausted");
    }
    const encrypted = encryptAesGcm(this.sendKey, seq, plaintext);
    const out = Buffer.allocUnsafe(1 + SEQ_BYTES + encrypted.length);
    out[0] = PACKET_ENCRYPTED_MUX;
    out.writeBigUInt64BE(seq, 1);
    encrypted.copy(out, 1 + SEQ_BYTES);
    this.nextSendSeq = seq + 1n;
    return { seq, packet: out };
  }

  encrypt(plaintext: Buffer): Buffer {
    return this.encryptWithSeq(plaintext).packet;
  }

  decrypt(frame: Buffer): Buffer {
    if (frame.length < 1 + SEQ_BYTES + GCM_TAG_BYTES) {
      throw new RelayV2CryptoError("format", "EncryptedMux frame too short");
    }
    if (frame[0] !== PACKET_ENCRYPTED_MUX) {
      throw new RelayV2CryptoError("format", `Unexpected packet type 0x${frame[0]!.toString(16)}`);
    }
    const seq = frame.readBigUInt64BE(1);
    if (seq < this.nextRecvSeq) {
      throw new RelayV2CryptoError(
        "replay",
        `Replayed or stale sequence ${seq.toString()} (expected ${this.nextRecvSeq.toString()})`,
      );
    }
    if (seq !== this.nextRecvSeq) {
      throw new RelayV2CryptoError(
        "replay",
        `Out-of-order sequence ${seq.toString()} (expected ${this.nextRecvSeq.toString()})`,
      );
    }
    const plaintext = decryptAesGcm(this.recvKey, seq, frame.subarray(1 + SEQ_BYTES));
    this.nextRecvSeq = seq + 1n;
    return plaintext;
  }

  encryptMuxFrameWithSeq(frame: MuxFrame): { seq: bigint; packet: Buffer } {
    return this.encryptWithSeq(encodeMuxFrame(frame));
  }

  encryptMuxFrame(frame: MuxFrame): Buffer {
    return this.encrypt(encodeMuxFrame(frame));
  }

  decryptMuxFrame(packet: Buffer): MuxFrame {
    return decodeMuxFrame(this.decrypt(packet));
  }
}

export interface ClientHelloState {
  frame: Buffer;
  ecdh: ECDH;
  clientPub: Buffer;
  clientNonce: Buffer;
}

export function createClientHello(options: {
  hostId: string;
  psk: string;
  clientNonce?: Buffer;
}): ClientHelloState {
  const ecdh = createECDH("prime256v1");
  ecdh.generateKeys();
  const clientPub = Buffer.from(ecdh.getPublicKey(undefined, "uncompressed"));
  if (clientPub.length !== P256_UNCOMPRESSED_KEY_BYTES || clientPub[0] !== 0x04) {
    throw new RelayV2CryptoError("format", "Unexpected P-256 public key encoding");
  }
  const clientNonce = options.clientNonce
    ? Buffer.from(options.clientNonce)
    : randomBytes(NONCE_BYTES);
  if (clientNonce.length !== NONCE_BYTES) {
    throw new RelayV2CryptoError("format", "Client nonce must be 16 bytes");
  }
  const pskBytes = Buffer.from(options.psk, "utf8");
  const clientProof = computeClientProof(pskBytes, options.hostId, clientPub, clientNonce);
  const frame = Buffer.concat([
    Buffer.from([PACKET_CLIENT_HELLO]),
    clientPub,
    clientNonce,
    clientProof,
  ]);
  return { frame, ecdh, clientPub, clientNonce };
}

export function parseClientHello(frame: Buffer): {
  clientPub: Buffer;
  clientNonce: Buffer;
  clientProof: Buffer;
} {
  if (frame.length !== CLIENT_HELLO_BYTES) {
    throw new RelayV2CryptoError("format", "Invalid ClientHello length");
  }
  if (frame[0] !== PACKET_CLIENT_HELLO) {
    throw new RelayV2CryptoError("format", "Invalid ClientHello packet type");
  }
  const clientPub = frame.subarray(1, 1 + P256_UNCOMPRESSED_KEY_BYTES);
  if (clientPub[0] !== 0x04) {
    throw new RelayV2CryptoError("format", "ClientHello public key must be uncompressed P-256");
  }
  const clientNonce = frame.subarray(
    1 + P256_UNCOMPRESSED_KEY_BYTES,
    1 + P256_UNCOMPRESSED_KEY_BYTES + NONCE_BYTES,
  );
  const clientProof = frame.subarray(
    1 + P256_UNCOMPRESSED_KEY_BYTES + NONCE_BYTES,
    CLIENT_HELLO_BYTES,
  );
  return {
    clientPub: Buffer.from(clientPub),
    clientNonce: Buffer.from(clientNonce),
    clientProof: Buffer.from(clientProof),
  };
}

export function verifyClientHelloProof(
  hello: { clientPub: Buffer; clientNonce: Buffer; clientProof: Buffer },
  hostId: string,
  pskCandidates: readonly string[],
): string | undefined {
  let matched: string | undefined;
  for (const candidate of pskCandidates) {
    if (!candidate) continue;
    const expected = computeClientProof(
      Buffer.from(candidate, "utf8"),
      hostId,
      hello.clientPub,
      hello.clientNonce,
    );
    if (
      expected.length === hello.clientProof.length &&
      timingSafeEqual(expected, hello.clientProof)
    ) {
      matched ??= candidate;
    }
  }
  return matched;
}

export function completeServerHandshake(options: {
  clientHelloFrame: Buffer;
  hostId: string;
  pskCandidates: readonly string[];
  appVersion: string;
  hostName?: string | undefined;
  platform?: string | undefined;
  peerId?: string | undefined;
  tunnelSessionId?: string | undefined;
  serverNonce?: Buffer;
}): {
  serverHelloFrame: Buffer;
  matchedPsk: string;
  meta: ServerHelloMeta;
  cipher: RelayV2Cipher;
  resumeKey: Buffer;
  tunnelSessionId: string;
} {
  const hello = parseClientHello(options.clientHelloFrame);
  const matchedPsk = verifyClientHelloProof(hello, options.hostId, options.pskCandidates);
  if (matchedPsk === undefined) {
    throw new RelayV2CryptoError("auth", "Invalid ClientHello PSK proof");
  }

  const serverEcdh = createECDH("prime256v1");
  serverEcdh.generateKeys();
  const serverPub = Buffer.from(serverEcdh.getPublicKey(undefined, "uncompressed"));
  let sharedSecret: Buffer;
  try {
    sharedSecret = serverEcdh.computeSecret(hello.clientPub);
  } catch {
    throw new RelayV2CryptoError("format", "Invalid client P-256 public key");
  }

  const serverNonce = options.serverNonce
    ? Buffer.from(options.serverNonce)
    : randomBytes(NONCE_BYTES);
  if (serverNonce.length !== NONCE_BYTES) {
    throw new RelayV2CryptoError("format", "Server nonce must be 16 bytes");
  }

  const { keyC2H, keyH2C, resumeKey } = deriveSessionKeys({
    sharedSecret,
    psk: matchedPsk,
    hostId: options.hostId,
    clientNonce: hello.clientNonce,
    serverNonce,
  });

  const serverProof = computeServerProof(
    Buffer.from(matchedPsk, "utf8"),
    options.hostId,
    hello.clientPub,
    serverPub,
    hello.clientNonce,
    serverNonce,
  );

  const tunnelSessionId = options.tunnelSessionId ?? randomBytes(16).toString("base64url");
  const sanitizedHostName = sanitizeRelayHostName(options.hostName);
  const sanitizedPlatform = sanitizeRelayPlatform(options.platform);
  const meta: ServerHelloMeta = {
    protocol: 2,
    appVersion: options.appVersion,
    hostId: options.hostId,
    tunnelSessionId,
    ...(sanitizedHostName !== undefined ? { hostName: sanitizedHostName } : {}),
    ...(sanitizedPlatform !== undefined ? { platform: sanitizedPlatform } : {}),
    ...(options.peerId !== undefined ? { peerId: options.peerId } : {}),
  };
  const encryptedMeta = encryptAesGcm(keyH2C, 0n, Buffer.from(JSON.stringify(meta), "utf8"));
  if (encryptedMeta.length > 0xffff) {
    throw new RelayV2CryptoError("format", "Encrypted ServerHello metadata exceeds uint16 limit");
  }
  const metaLen = Buffer.allocUnsafe(2);
  metaLen.writeUInt16BE(encryptedMeta.length, 0);

  const serverHelloFrame = Buffer.concat([
    Buffer.from([PACKET_SERVER_HELLO]),
    serverPub,
    serverNonce,
    serverProof,
    metaLen,
    encryptedMeta,
  ]);

  const cipher = new RelayV2Cipher({
    sendKey: keyH2C,
    recvKey: keyC2H,
    initialSendSeq: 1n,
    initialRecvSeq: 1n,
  });

  return { serverHelloFrame, matchedPsk, meta, cipher, resumeKey, tunnelSessionId };
}

export function parseServerHello(frame: Buffer): {
  serverPub: Buffer;
  serverNonce: Buffer;
  serverProof: Buffer;
  encryptedMeta: Buffer;
} {
  if (frame.length < SERVER_HELLO_HEADER_BYTES + GCM_TAG_BYTES) {
    throw new RelayV2CryptoError("format", "ServerHello frame too short");
  }
  if (frame[0] !== PACKET_SERVER_HELLO) {
    throw new RelayV2CryptoError("format", "Invalid ServerHello packet type");
  }
  const serverPub = frame.subarray(1, 1 + P256_UNCOMPRESSED_KEY_BYTES);
  if (serverPub[0] !== 0x04) {
    throw new RelayV2CryptoError("format", "ServerHello public key must be uncompressed P-256");
  }
  const nonceStart = 1 + P256_UNCOMPRESSED_KEY_BYTES;
  const serverNonce = frame.subarray(nonceStart, nonceStart + NONCE_BYTES);
  const proofStart = nonceStart + NONCE_BYTES;
  const serverProof = frame.subarray(proofStart, proofStart + PROOF_BYTES);
  const metaLen = frame.readUInt16BE(proofStart + PROOF_BYTES);
  const encryptedMeta = frame.subarray(SERVER_HELLO_HEADER_BYTES);
  if (encryptedMeta.length !== metaLen) {
    throw new RelayV2CryptoError("format", "ServerHello metadata length mismatch");
  }
  return {
    serverPub: Buffer.from(serverPub),
    serverNonce: Buffer.from(serverNonce),
    serverProof: Buffer.from(serverProof),
    encryptedMeta: Buffer.from(encryptedMeta),
  };
}

export function completeClientHandshake(options: {
  serverHelloFrame: Buffer;
  hostId: string;
  psk: string;
  ecdh: ECDH;
  clientPub: Buffer;
  clientNonce: Buffer;
}): {
  meta: ServerHelloMeta;
  cipher: RelayV2Cipher;
  resumeKey: Buffer;
} {
  const hello = parseServerHello(options.serverHelloFrame);
  const expectedServerProof = computeServerProof(
    Buffer.from(options.psk, "utf8"),
    options.hostId,
    options.clientPub,
    hello.serverPub,
    options.clientNonce,
    hello.serverNonce,
  );
  if (
    expectedServerProof.length !== hello.serverProof.length ||
    !timingSafeEqual(expectedServerProof, hello.serverProof)
  ) {
    throw new RelayV2CryptoError("auth", "Invalid ServerHello PSK proof");
  }

  let sharedSecret: Buffer;
  try {
    sharedSecret = options.ecdh.computeSecret(hello.serverPub);
  } catch {
    throw new RelayV2CryptoError("format", "Invalid server P-256 public key");
  }

  const { keyC2H, keyH2C, resumeKey } = deriveSessionKeys({
    sharedSecret,
    psk: options.psk,
    hostId: options.hostId,
    clientNonce: options.clientNonce,
    serverNonce: hello.serverNonce,
  });

  const metaPlaintext = decryptAesGcm(keyH2C, 0n, hello.encryptedMeta);
  let parsed: unknown;
  try {
    parsed = JSON.parse(metaPlaintext.toString("utf8"));
  } catch {
    throw new RelayV2CryptoError("format", "ServerHello metadata is not valid JSON");
  }
  if (!parsed || typeof parsed !== "object") {
    throw new RelayV2CryptoError("format", "ServerHello metadata must be an object");
  }
  const record = parsed as Record<string, unknown>;
  if (
    record.protocol !== 2 ||
    typeof record.appVersion !== "string" ||
    typeof record.hostId !== "string"
  ) {
    throw new RelayV2CryptoError("format", "ServerHello metadata missing required fields");
  }
  if (record.hostId !== options.hostId) {
    throw new RelayV2CryptoError("auth", "ServerHello hostId mismatch");
  }
  const parsedHostName =
    typeof record.hostName === "string" ? sanitizeRelayHostName(record.hostName) : undefined;
  const parsedPlatform = sanitizeRelayPlatform(record.platform);
  const meta: ServerHelloMeta = {
    protocol: 2,
    appVersion: record.appVersion,
    hostId: record.hostId,
    ...(parsedHostName !== undefined ? { hostName: parsedHostName } : {}),
    ...(parsedPlatform !== undefined ? { platform: parsedPlatform } : {}),
    ...(typeof record.peerId === "string" ? { peerId: record.peerId } : {}),
    ...(typeof record.tunnelSessionId === "string" && record.tunnelSessionId.length > 0
      ? { tunnelSessionId: record.tunnelSessionId }
      : {}),
  };

  const cipher = new RelayV2Cipher({
    sendKey: keyC2H,
    recvKey: keyH2C,
    initialSendSeq: 1n,
    initialRecvSeq: 1n,
  });

  return { meta, cipher, resumeKey };
}

function parseUint64Field(raw: unknown, label: string): bigint {
  if (typeof raw === "number") {
    if (!Number.isInteger(raw) || raw < 0 || !Number.isSafeInteger(raw)) {
      throw new RelayV2CryptoError("format", `Invalid uint64 ${label}`);
    }
    return BigInt(raw);
  }
  if (typeof raw === "string" && /^\d+$/u.test(raw)) {
    const value = BigInt(raw);
    if (value < 0n || value > MAX_UINT64) {
      throw new RelayV2CryptoError("overflow", `uint64 ${label} out of range`);
    }
    return value;
  }
  throw new RelayV2CryptoError("format", `Invalid uint64 ${label}`);
}

function decodeBase64UrlFixed(raw: unknown, expectedBytes: number, label: string): Buffer {
  if (typeof raw !== "string" || raw.length === 0 || !/^[A-Za-z0-9_-]+$/u.test(raw)) {
    throw new RelayV2CryptoError("format", `Invalid base64url ${label}`);
  }
  const buf = Buffer.from(raw, "base64url");
  if (buf.length !== expectedBytes) {
    throw new RelayV2CryptoError("format", `Unexpected ${label} length`);
  }
  return buf;
}

export function computeResumeClientProof(
  resumeKey: Buffer,
  tunnelSessionId: string,
  lastRecvSeq: bigint,
  clientNonce: Buffer,
): Buffer {
  return createHmac("sha256", resumeKey)
    .update(Buffer.from("codexhost-relay-v2-resume-c2h|", "utf8"))
    .update(Buffer.from(tunnelSessionId, "utf8"))
    .update(Buffer.from("|", "utf8"))
    .update(encodeSeqBe(lastRecvSeq))
    .update(Buffer.from("|", "utf8"))
    .update(clientNonce)
    .digest();
}

export function computeResumeServerProof(
  resumeKey: Buffer,
  tunnelSessionId: string,
  clientLastRecvSeq: bigint,
  hostLastRecvSeq: bigint,
  clientNonce: Buffer,
): Buffer {
  return createHmac("sha256", resumeKey)
    .update(Buffer.from("codexhost-relay-v2-resume-h2c|", "utf8"))
    .update(Buffer.from(tunnelSessionId, "utf8"))
    .update(Buffer.from("|", "utf8"))
    .update(encodeSeqBe(clientLastRecvSeq))
    .update(Buffer.from("|", "utf8"))
    .update(encodeSeqBe(hostLastRecvSeq))
    .update(Buffer.from("|", "utf8"))
    .update(clientNonce)
    .digest();
}

export function createResumeHello(options: {
  resumeKey: Buffer;
  tunnelSessionId: string;
  lastRecvSeq: bigint;
  clientNonce?: Buffer;
}): { frame: Buffer; clientNonce: Buffer; proof: Buffer } {
  const clientNonce = options.clientNonce
    ? Buffer.from(options.clientNonce)
    : randomBytes(NONCE_BYTES);
  if (clientNonce.length !== NONCE_BYTES) {
    throw new RelayV2CryptoError("format", "Resume clientNonce must be 16 bytes");
  }
  const proof = computeResumeClientProof(
    options.resumeKey,
    options.tunnelSessionId,
    options.lastRecvSeq,
    clientNonce,
  );
  const payload = Buffer.from(
    JSON.stringify({
      tunnelSessionId: options.tunnelSessionId,
      lastRecvSeq: options.lastRecvSeq.toString(),
      clientNonce: clientNonce.toString("base64url"),
      proof: proof.toString("base64url"),
    }),
    "utf8",
  );
  return {
    frame: Buffer.concat([Buffer.from([PACKET_RESUME_HELLO]), payload]),
    clientNonce,
    proof,
  };
}

export function parseResumeHello(frame: Buffer): {
  tunnelSessionId: string;
  lastRecvSeq: bigint;
  clientNonce: Buffer;
  proof: Buffer;
} {
  if (frame.length < 3 || frame[0] !== PACKET_RESUME_HELLO) {
    throw new RelayV2CryptoError("format", "Invalid ResumeHello packet");
  }
  const obj = parseJsonObject(frame.subarray(1), "ResumeHello");
  if (
    typeof obj.tunnelSessionId !== "string" ||
    obj.tunnelSessionId.length === 0 ||
    obj.tunnelSessionId.length > 64
  ) {
    throw new RelayV2CryptoError("format", "ResumeHello missing valid tunnelSessionId");
  }
  const lastRecvSeq = parseUint64Field(obj.lastRecvSeq, "lastRecvSeq");
  const clientNonce = decodeBase64UrlFixed(obj.clientNonce, NONCE_BYTES, "clientNonce");
  const proof = decodeBase64UrlFixed(obj.proof, PROOF_BYTES, "proof");
  return {
    tunnelSessionId: obj.tunnelSessionId,
    lastRecvSeq,
    clientNonce,
    proof,
  };
}

export function verifyResumeHelloProof(options: {
  resumeKey: Buffer;
  tunnelSessionId: string;
  lastRecvSeq: bigint;
  clientNonce: Buffer;
  proof: Buffer;
}): boolean {
  if (options.proof.length !== PROOF_BYTES || options.clientNonce.length !== NONCE_BYTES) {
    return false;
  }
  const expected = computeResumeClientProof(
    options.resumeKey,
    options.tunnelSessionId,
    options.lastRecvSeq,
    options.clientNonce,
  );
  return expected.length === options.proof.length && timingSafeEqual(expected, options.proof);
}

export function createResumeOk(options: {
  resumeKey: Buffer;
  tunnelSessionId: string;
  clientLastRecvSeq: bigint;
  hostLastRecvSeq: bigint;
  clientNonce: Buffer;
}): Buffer {
  const proof = computeResumeServerProof(
    options.resumeKey,
    options.tunnelSessionId,
    options.clientLastRecvSeq,
    options.hostLastRecvSeq,
    options.clientNonce,
  );
  const payload = Buffer.from(
    JSON.stringify({
      hostLastRecvSeq: options.hostLastRecvSeq.toString(),
      proof: proof.toString("base64url"),
    }),
    "utf8",
  );
  return Buffer.concat([Buffer.from([PACKET_RESUME_OK]), payload]);
}

export function parseAndVerifyResumeOk(options: {
  frame: Buffer;
  resumeKey: Buffer;
  tunnelSessionId: string;
  clientLastRecvSeq: bigint;
  clientNonce: Buffer;
}): { hostLastRecvSeq: bigint } {
  if (options.frame.length < 3 || options.frame[0] !== PACKET_RESUME_OK) {
    throw new RelayV2CryptoError("format", "Invalid ResumeOk packet");
  }
  const obj = parseJsonObject(options.frame.subarray(1), "ResumeOk");
  const hostLastRecvSeq = parseUint64Field(obj.hostLastRecvSeq, "hostLastRecvSeq");
  const proof = decodeBase64UrlFixed(obj.proof, PROOF_BYTES, "proof");
  const expected = computeResumeServerProof(
    options.resumeKey,
    options.tunnelSessionId,
    options.clientLastRecvSeq,
    hostLastRecvSeq,
    options.clientNonce,
  );
  if (expected.length !== proof.length || !timingSafeEqual(expected, proof)) {
    throw new RelayV2CryptoError("auth", "Invalid ResumeOk HMAC proof");
  }
  return { hostLastRecvSeq };
}

export function createResumeReject(reason: ResumeRejectReason): Buffer {
  const payload = Buffer.from(JSON.stringify({ reason }), "utf8");
  return Buffer.concat([Buffer.from([PACKET_RESUME_REJECT]), payload]);
}

export function parseResumeReject(frame: Buffer): { reason: ResumeRejectReason } {
  if (frame.length < 3 || frame[0] !== PACKET_RESUME_REJECT) {
    throw new RelayV2CryptoError("format", "Invalid ResumeReject packet");
  }
  const obj = parseJsonObject(frame.subarray(1), "ResumeReject");
  const raw = obj.reason;
  const reason: ResumeRejectReason =
    raw === "unknown" ||
    raw === "expired" ||
    raw === "overflow" ||
    raw === "auth" ||
    raw === "format"
      ? raw
      : "unknown";
  return { reason };
}

export function encodePingAckPayload(lastRecvSeq: bigint, token: Buffer): Buffer {
  return Buffer.concat([PING_ACK_MAGIC, encodeSeqBe(lastRecvSeq), token]);
}

export function decodePingAckPayload(
  payload: Buffer,
): { lastRecvSeq: bigint; token: Buffer } | undefined {
  if (payload.length < PING_ACK_MAGIC.length + SEQ_BYTES) return undefined;
  if (!payload.subarray(0, PING_ACK_MAGIC.length).equals(PING_ACK_MAGIC)) return undefined;
  const lastRecvSeq = payload.readBigUInt64BE(PING_ACK_MAGIC.length);
  const token = Buffer.from(payload.subarray(PING_ACK_MAGIC.length + SEQ_BYTES));
  return { lastRecvSeq, token };
}

export function encodePongAckPayload(lastRecvSeq: bigint, token: Buffer): Buffer {
  return Buffer.concat([PONG_ACK_MAGIC, encodeSeqBe(lastRecvSeq), token]);
}

export function decodePongAckPayload(
  payload: Buffer,
): { lastRecvSeq: bigint; token: Buffer } | undefined {
  if (payload.length < PONG_ACK_MAGIC.length + SEQ_BYTES) return undefined;
  if (!payload.subarray(0, PONG_ACK_MAGIC.length).equals(PONG_ACK_MAGIC)) return undefined;
  const lastRecvSeq = payload.readBigUInt64BE(PONG_ACK_MAGIC.length);
  const token = Buffer.from(payload.subarray(PONG_ACK_MAGIC.length + SEQ_BYTES));
  return { lastRecvSeq, token };
}

export class RelayV2ReplayRing {
  private readonly maxBytes: number;
  private readonly entries: Array<{ seq: bigint; packet: Buffer }> = [];
  private totalBytes = 0;
  private lastSentSeq = 0n;
  private ackedSeq = 0n;
  private evictedUpToSeq = 0n;

  constructor(maxBytes = RELAY_V2_REPLAY_RING_BYTES) {
    this.maxBytes = Math.max(0, maxBytes);
  }

  get bufferedBytes(): number {
    return this.totalBytes;
  }

  get bufferedCount(): number {
    return this.entries.length;
  }

  get lastSentSequence(): bigint {
    return this.lastSentSeq;
  }

  get ackedSequence(): bigint {
    return this.ackedSeq;
  }

  get evictedUpToSequence(): bigint {
    return this.evictedUpToSeq;
  }

  push(seq: bigint, packet: Buffer): void {
    this.lastSentSeq = seq;
    const len = packet.length;
    if (len > this.maxBytes) {
      this.entries.length = 0;
      this.totalBytes = 0;
      if (seq > this.evictedUpToSeq) this.evictedUpToSeq = seq;
      return;
    }
    this.entries.push({ seq, packet });
    this.totalBytes += len;
    while (this.totalBytes > this.maxBytes && this.entries.length > 0) {
      const evicted = this.entries.shift()!;
      this.totalBytes -= evicted.packet.length;
      if (evicted.seq > this.evictedUpToSeq) {
        this.evictedUpToSeq = evicted.seq;
      }
    }
  }

  ack(peerLastRecvSeq: bigint): void {
    if (peerLastRecvSeq > this.ackedSeq) {
      this.ackedSeq = peerLastRecvSeq;
    }
    while (this.entries.length > 0 && this.entries[0]!.seq <= peerLastRecvSeq) {
      const removed = this.entries.shift()!;
      this.totalBytes -= removed.packet.length;
    }
  }

  getReplayFrames(
    peerLastRecvSeq: bigint,
  ): { ok: true; frames: Buffer[] } | { ok: false; reason: "overflow" } {
    if (peerLastRecvSeq > this.lastSentSeq || peerLastRecvSeq < this.evictedUpToSeq) {
      return { ok: false, reason: "overflow" };
    }
    this.ack(peerLastRecvSeq);
    return {
      ok: true,
      frames: this.entries.map((entry) => entry.packet),
    };
  }

  clear(): void {
    this.entries.length = 0;
    this.totalBytes = 0;
    this.lastSentSeq = 0n;
    this.ackedSeq = 0n;
    this.evictedUpToSeq = 0n;
  }
}

const HTTP_TOKEN_PATTERN = /^[!#$%&'*+\-.^_`|~0-9a-zA-Z]+$/u;
const INVALID_HTTP_HEADER_VALUE_CHAR = /[^\t\x20-\x7e\x80-\xff]/u;

export function isValidHttpToken(value: string): boolean {
  return value.length > 0 && HTTP_TOKEN_PATTERN.test(value);
}

export function sanitizeHttpHeaderValue(value: string | string[]): string | string[] | undefined {
  if (typeof value === "string") {
    return INVALID_HTTP_HEADER_VALUE_CHAR.test(value) ? undefined : value;
  }
  const filtered = value.filter((item) => !INVALID_HTTP_HEADER_VALUE_CHAR.test(item));
  return filtered.length > 0 ? filtered : undefined;
}

export function truncateWsCloseReason(reason: string, maxBytes = 123): string {
  if (Buffer.byteLength(reason, "utf8") <= maxBytes) return reason;
  let out = "";
  let bytes = 0;
  for (const ch of reason) {
    const chBytes = Buffer.byteLength(ch, "utf8");
    if (bytes + chBytes > maxBytes) break;
    out += ch;
    bytes += chBytes;
  }
  return out;
}

function normalizeDecodedHeaders(raw: unknown): MuxHeaders {
  const result: MuxHeaders = {};
  const append = (key: string, value: string): void => {
    const lower = key.toLowerCase();
    const existing = result[lower];
    if (existing === undefined) {
      result[lower] = value;
    } else if (Array.isArray(existing)) {
      existing.push(value);
    } else {
      result[lower] = [existing, value];
    }
  };
  if (Array.isArray(raw)) {
    for (const entry of raw) {
      if (
        Array.isArray(entry) &&
        entry.length === 2 &&
        typeof entry[0] === "string" &&
        typeof entry[1] === "string"
      ) {
        append(entry[0], entry[1]);
      }
    }
    return result;
  }
  if (raw && typeof raw === "object") {
    for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
      if (typeof value === "string") {
        append(key, value);
      } else if (Array.isArray(value)) {
        for (const item of value) {
          if (typeof item === "string") append(key, item);
        }
      }
    }
  }
  return result;
}

function encodeMuxHeader(muxType: number, streamId: number, payload: Buffer): Buffer {
  if (!Number.isInteger(streamId) || streamId < 0 || streamId > 0xffff_ffff) {
    throw new RelayV2CryptoError("format", "Invalid mux streamId");
  }
  const out = Buffer.allocUnsafe(MUX_HEADER_BYTES + payload.length);
  out[0] = muxType;
  out.writeUInt32BE(streamId >>> 0, 1);
  payload.copy(out, MUX_HEADER_BYTES);
  return out;
}

export function encodeMuxFrame(frame: MuxFrame): Buffer {
  switch (frame.type) {
    case MUX_HTTP_REQ_HEAD:
      return encodeMuxHeader(
        frame.type,
        frame.streamId,
        Buffer.from(JSON.stringify(frame.head), "utf8"),
      );
    case MUX_HTTP_REQ_BODY:
      return encodeMuxHeader(frame.type, frame.streamId, frame.chunk);
    case MUX_HTTP_REQ_END:
      return encodeMuxHeader(frame.type, frame.streamId, Buffer.alloc(0));
    case MUX_HTTP_RES_HEAD:
      return encodeMuxHeader(
        frame.type,
        frame.streamId,
        Buffer.from(JSON.stringify(frame.head), "utf8"),
      );
    case MUX_HTTP_RES_BODY:
      return encodeMuxHeader(frame.type, frame.streamId, frame.chunk);
    case MUX_HTTP_RES_END:
      return encodeMuxHeader(frame.type, frame.streamId, Buffer.alloc(0));
    case MUX_STREAM_RST:
      return encodeMuxHeader(
        frame.type,
        frame.streamId,
        Buffer.from(JSON.stringify({ message: frame.message }), "utf8"),
      );
    case MUX_WS_OPEN:
      return encodeMuxHeader(
        frame.type,
        frame.streamId,
        Buffer.from(
          JSON.stringify({
            path: frame.open.path,
            protocols: frame.open.protocols ?? [],
            ...(frame.open.acceptEncoding !== undefined
              ? { acceptEncoding: frame.open.acceptEncoding }
              : {}),
          }),
          "utf8",
        ),
      );
    case MUX_WS_OPEN_OK:
      return encodeMuxHeader(
        frame.type,
        frame.streamId,
        Buffer.from(JSON.stringify({ protocol: frame.protocol }), "utf8"),
      );
    case MUX_WS_TEXT:
    case MUX_WS_TEXT_PART:
      return encodeMuxHeader(frame.type, frame.streamId, Buffer.from(frame.text, "utf8"));
    case MUX_WS_BINARY:
    case MUX_WS_BINARY_PART:
    case MUX_WS_TEXT_GZIP:
    case MUX_WS_TEXT_GZIP_PART:
      return encodeMuxHeader(frame.type, frame.streamId, frame.data);
    case MUX_WS_CLOSE:
      return encodeMuxHeader(
        frame.type,
        frame.streamId,
        Buffer.from(JSON.stringify({ code: frame.code, reason: frame.reason }), "utf8"),
      );
    case MUX_PING:
    case MUX_PONG:
      return encodeMuxHeader(frame.type, frame.streamId, frame.payload);
    case MUX_ACK:
      return encodeMuxHeader(frame.type, frame.streamId, encodeSeqBe(frame.lastRecvSeq));
  }
}

function parseJsonObject(buf: Buffer, label: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(buf.toString("utf8"));
  } catch {
    throw new RelayV2CryptoError("format", `${label} payload is not valid JSON`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new RelayV2CryptoError("format", `${label} payload must be a JSON object`);
  }
  return parsed as Record<string, unknown>;
}

export function decodeMuxFrame(buf: Buffer): MuxFrame {
  if (buf.length < MUX_HEADER_BYTES) {
    throw new RelayV2CryptoError("format", "Mux frame too short");
  }
  const type = buf[0]!;
  const streamId = buf.readUInt32BE(1);
  const payload = buf.subarray(MUX_HEADER_BYTES);

  switch (type) {
    case MUX_HTTP_REQ_HEAD: {
      const obj = parseJsonObject(payload, "HTTP_REQ_HEAD");
      if (typeof obj.method !== "string" || typeof obj.path !== "string") {
        throw new RelayV2CryptoError("format", "HTTP_REQ_HEAD missing method or path");
      }
      return {
        type,
        streamId,
        head: {
          method: obj.method,
          path: obj.path,
          headers: normalizeDecodedHeaders(obj.headers),
          hasBody: Boolean(obj.hasBody),
        },
      };
    }
    case MUX_HTTP_REQ_BODY:
      return { type, streamId, chunk: Buffer.from(payload) };
    case MUX_HTTP_REQ_END:
      return { type, streamId };
    case MUX_HTTP_RES_HEAD: {
      const obj = parseJsonObject(payload, "HTTP_RES_HEAD");
      if (
        typeof obj.status !== "number" ||
        !Number.isInteger(obj.status) ||
        obj.status < 100 ||
        obj.status > 999
      ) {
        throw new RelayV2CryptoError("format", "HTTP_RES_HEAD missing valid HTTP status");
      }
      return {
        type,
        streamId,
        head: {
          status: obj.status,
          headers: normalizeDecodedHeaders(obj.headers),
        },
      };
    }
    case MUX_HTTP_RES_BODY:
      return { type, streamId, chunk: Buffer.from(payload) };
    case MUX_HTTP_RES_END:
      return { type, streamId };
    case MUX_STREAM_RST: {
      const obj = payload.length > 0 ? parseJsonObject(payload, "STREAM_RST") : {};
      return {
        type,
        streamId,
        message: typeof obj.message === "string" ? obj.message : "stream reset",
      };
    }
    case MUX_WS_OPEN: {
      const obj = parseJsonObject(payload, "WS_OPEN");
      if (typeof obj.path !== "string") {
        throw new RelayV2CryptoError("format", "WS_OPEN missing path");
      }
      const protocols = Array.isArray(obj.protocols)
        ? obj.protocols.filter((item): item is string => typeof item === "string")
        : [];
      const acceptEncoding =
        typeof obj.acceptEncoding === "string" && obj.acceptEncoding.length > 0
          ? obj.acceptEncoding
          : undefined;
      return {
        type,
        streamId,
        open: {
          path: obj.path,
          protocols,
          ...(acceptEncoding !== undefined ? { acceptEncoding } : {}),
        },
      };
    }
    case MUX_WS_OPEN_OK: {
      const obj = payload.length > 0 ? parseJsonObject(payload, "WS_OPEN_OK") : {};
      return {
        type,
        streamId,
        protocol: typeof obj.protocol === "string" ? obj.protocol : "",
      };
    }
    case MUX_WS_TEXT:
      return { type, streamId, text: payload.toString("utf8") };
    case MUX_WS_TEXT_PART:
      return { type, streamId, text: payload.toString("utf8") };
    case MUX_WS_BINARY:
      return { type, streamId, data: Buffer.from(payload) };
    case MUX_WS_BINARY_PART:
      return { type, streamId, data: Buffer.from(payload) };
    case MUX_WS_TEXT_GZIP:
      return { type, streamId, data: Buffer.from(payload) };
    case MUX_WS_TEXT_GZIP_PART:
      return { type, streamId, data: Buffer.from(payload) };
    case MUX_WS_CLOSE: {
      const obj = payload.length > 0 ? parseJsonObject(payload, "WS_CLOSE") : {};
      const code = typeof obj.code === "number" && Number.isInteger(obj.code) ? obj.code : 1000;
      const reason = typeof obj.reason === "string" ? obj.reason : "";
      return { type, streamId, code, reason };
    }
    case MUX_PING:
      return { type, streamId, payload: Buffer.from(payload) };
    case MUX_PONG:
      return { type, streamId, payload: Buffer.from(payload) };
    case MUX_ACK:
      if (payload.length !== SEQ_BYTES) {
        throw new RelayV2CryptoError("format", "MUX_ACK payload must be 8 bytes");
      }
      return { type, streamId, lastRecvSeq: payload.readBigUInt64BE(0) };
    default:
      throw new RelayV2CryptoError("format", `Unknown mux frame type 0x${type.toString(16)}`);
  }
}

export type AccountPairPacketType =
  | typeof PACKET_ACCOUNT_PAIR_HELLO
  | typeof PACKET_ACCOUNT_PAIR_OK
  | typeof PACKET_ACCOUNT_PAIR_ERROR;

/** Encode `[packetType (1 byte) | UTF-8 JSON]` for Relay v2 account direct-connect handshakes. */
export function encodeAccountPairPacket(type: AccountPairPacketType, payload: unknown): Buffer {
  const jsonBytes = Buffer.from(JSON.stringify(payload), "utf8");
  if (jsonBytes.length + 1 > MAX_ACCOUNT_PAIR_FRAME_BYTES) {
    throw new RelayV2CryptoError("format", "Account pair frame exceeds maximum allowed size");
  }
  const out = Buffer.allocUnsafe(1 + jsonBytes.length);
  out[0] = type;
  jsonBytes.copy(out, 1);
  return out;
}

/** Decode `[packetType (1 byte) | UTF-8 JSON]` for Relay v2 account direct-connect handshakes. */
export function decodeAccountPairPacket(frame: Buffer): {
  type: AccountPairPacketType;
  payload: unknown;
} {
  if (frame.length < 2 || frame.length > MAX_ACCOUNT_PAIR_FRAME_BYTES) {
    throw new RelayV2CryptoError("format", "Invalid account pair frame length");
  }
  const type = frame[0];
  if (
    type !== PACKET_ACCOUNT_PAIR_HELLO &&
    type !== PACKET_ACCOUNT_PAIR_OK &&
    type !== PACKET_ACCOUNT_PAIR_ERROR
  ) {
    throw new RelayV2CryptoError(
      "format",
      `Unexpected account pair packet type 0x${type!.toString(16)}`,
    );
  }
  try {
    const payload: unknown = JSON.parse(frame.subarray(1).toString("utf8"));
    return { type, payload };
  } catch {
    throw new RelayV2CryptoError("format", "Invalid UTF-8 JSON in account pair frame");
  }
}

export function splitMuxChunks(data: Buffer, maxChunkBytes = MUX_MAX_CHUNK_BYTES): Buffer[] {
  if (data.length === 0) return [];
  if (data.length <= maxChunkBytes) return [data];
  const chunks: Buffer[] = [];
  for (let offset = 0; offset < data.length; offset += maxChunkBytes) {
    chunks.push(data.subarray(offset, Math.min(offset + maxChunkBytes, data.length)));
  }
  return chunks;
}
