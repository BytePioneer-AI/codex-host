/**
 * Relay v2 End-to-End Encryption & Mux Framing Primitives.
 *
 * Pure ES Module using standard WebCrypto (`globalThis.crypto.subtle`),
 * compatible with modern browsers and Node.js 22+ without any dependencies.
 *
 * Wire specification: openspec/changes/add-relay-v2/design.md §3
 */

export const PACKET_CLIENT_HELLO = 0x01;
export const PACKET_SERVER_HELLO = 0x02;
export const PACKET_ENCRYPTED_MUX = 0x03;
export const PACKET_RESUME_HELLO = 0x04;
export const PACKET_RESUME_OK = 0x05;
export const PACKET_RESUME_REJECT = 0x06;
export const PACKET_ACCOUNT_PAIR_HELLO = 0x07;
export const PACKET_ACCOUNT_PAIR_OK = 0x08;
export const PACKET_ACCOUNT_PAIR_ERROR = 0x09;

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

export const P256_UNCOMPRESSED_KEY_LEN = 65;
export const NONCE_LEN = 16;
export const PROOF_LEN = 32;
export const AES_GCM_NONCE_LEN = 12;
export const AES_GCM_TAG_LEN = 16;
export const MAX_HTTP_BODY_CHUNK = 64 * 1024;
export const MAX_WS_MESSAGE_BYTES = 16 * 1024 * 1024;
export const MUX_WS_MAX_MESSAGE_BYTES = MAX_WS_MESSAGE_BYTES;
export const MAX_REPLAY_RING_BYTES = 256 * 1024;
export const RESUME_GRACE_MS = 60_000;

const PING_ACK_MAGIC = new Uint8Array([0x50, 0x47, 0x41, 0x4b]); // "PGAK"
const PONG_ACK_MAGIC = new Uint8Array([0x50, 0x4f, 0x41, 0x4b]); // "POAK"
const MAX_UINT64_VALUE = 0xffffffffffffffffn;

const CLIENT_HELLO_LEN = 1 + P256_UNCOMPRESSED_KEY_LEN + NONCE_LEN + PROOF_LEN;
const SERVER_HELLO_HEADER_LEN = 1 + P256_UNCOMPRESSED_KEY_LEN + NONCE_LEN + PROOF_LEN + 2;

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

function getCrypto() {
  const c = globalThis.crypto;
  if (!c || !c.subtle) {
    throw new Error("WebCrypto API (crypto.subtle) is unavailable in this environment");
  }
  return c;
}

export function utf8Encode(str) {
  return textEncoder.encode(str);
}

export function utf8Decode(bytes) {
  return textDecoder.decode(bytes);
}

export function concatBytes(...parts) {
  let total = 0;
  for (const part of parts) {
    total += part.byteLength;
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part instanceof Uint8Array ? part : new Uint8Array(part), offset);
    offset += part.byteLength;
  }
  return out;
}

export function constantTimeEqual(a, b) {
  if (a.byteLength !== b.byteLength) return false;
  let diff = 0;
  for (let i = 0; i < a.byteLength; i += 1) {
    diff |= a[i] ^ b[i];
  }
  return diff === 0;
}

export function encodeUint64BE(seq) {
  const n = typeof seq === "bigint" ? seq : BigInt(seq);
  if (n < 0n || n > 0xffffffffffffffffn) {
    throw new RangeError(`Sequence number out of uint64 range: ${String(seq)}`);
  }
  const buf = new Uint8Array(8);
  const view = new DataView(buf.buffer);
  view.setBigUint64(0, n, false);
  return buf;
}

export function decodeUint64BE(bytes, offset = 0) {
  const view = new DataView(bytes.buffer, bytes.byteOffset + offset, 8);
  return view.getBigUint64(0, false);
}

export function buildGcmNonce(seqBytes) {
  const nonce = new Uint8Array(AES_GCM_NONCE_LEN);
  nonce.set(seqBytes, 4);
  return nonce;
}

async function hmacSha256(keyOrBytes, message) {
  const subtle = getCrypto().subtle;
  const hmacKey =
    keyOrBytes instanceof Uint8Array || ArrayBuffer.isView(keyOrBytes)
      ? await subtle.importKey("raw", keyOrBytes, { name: "HMAC", hash: "SHA-256" }, false, [
          "sign",
        ])
      : keyOrBytes;
  const sig = await subtle.sign("HMAC", hmacKey, message);
  return new Uint8Array(sig);
}

export async function computeClientProof(pskBytes, hostId, clientPub, clientNonce) {
  const msg = concatBytes(
    utf8Encode("ch-v2-c2h|"),
    utf8Encode(hostId),
    utf8Encode("|"),
    clientPub,
    utf8Encode("|"),
    clientNonce,
  );
  return hmacSha256(pskBytes, msg);
}

export async function computeServerProof(
  pskBytes,
  hostId,
  clientPub,
  serverPub,
  clientNonce,
  serverNonce,
) {
  const msg = concatBytes(
    utf8Encode("ch-v2-h2c|"),
    utf8Encode(hostId),
    utf8Encode("|"),
    clientPub,
    utf8Encode("|"),
    serverPub,
    utf8Encode("|"),
    clientNonce,
    utf8Encode("|"),
    serverNonce,
  );
  return hmacSha256(pskBytes, msg);
}

export async function generateEcdhKeyPair() {
  const subtle = getCrypto().subtle;
  const keyPair = await subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, [
    "deriveBits",
  ]);
  const publicKeyRaw = new Uint8Array(await subtle.exportKey("raw", keyPair.publicKey));
  if (publicKeyRaw.byteLength !== P256_UNCOMPRESSED_KEY_LEN || publicKeyRaw[0] !== 0x04) {
    throw new Error("Unexpected P-256 public key format");
  }
  return { privateKey: keyPair.privateKey, publicKeyRaw };
}

export async function deriveSharedSecret(privateKey, peerPublicKeyRaw) {
  if (peerPublicKeyRaw.byteLength !== P256_UNCOMPRESSED_KEY_LEN || peerPublicKeyRaw[0] !== 0x04) {
    throw new Error("Invalid peer P-256 uncompressed public key");
  }
  const subtle = getCrypto().subtle;
  const peerKey = await subtle.importKey(
    "raw",
    peerPublicKeyRaw,
    { name: "ECDH", namedCurve: "P-256" },
    false,
    [],
  );
  const bits = await subtle.deriveBits({ name: "ECDH", public: peerKey }, privateKey, 256);
  return new Uint8Array(bits);
}

export async function deriveSessionKeys(sharedSecret, pskBytes, clientNonce, serverNonce, hostId) {
  const subtle = getCrypto().subtle;
  const ikm = concatBytes(sharedSecret, pskBytes);
  const salt = concatBytes(clientNonce, serverNonce);
  const info = concatBytes(utf8Encode("ch-v2-session|"), utf8Encode(hostId));

  const hkdfKey = await subtle.importKey("raw", ikm, "HKDF", false, ["deriveBits"]);
  const okm = new Uint8Array(
    await subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt, info }, hkdfKey, 96 * 8),
  );
  const keyC2HBytes = okm.subarray(0, 32);
  const keyH2CBytes = okm.subarray(32, 64);
  const resumeKeyBytes = okm.subarray(64, 96);

  const [keyC2H, keyH2C, resumeKey] = await Promise.all([
    subtle.importKey("raw", keyC2HBytes, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]),
    subtle.importKey("raw", keyH2CBytes, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]),
    subtle.importKey("raw", resumeKeyBytes, { name: "HMAC", hash: "SHA-256" }, false, [
      "sign",
      "verify",
    ]),
  ]);
  return { keyC2H, keyH2C, resumeKey };
}

export async function aesGcmEncrypt(aesKey, seq, plaintext) {
  const subtle = getCrypto().subtle;
  const seqBytes = encodeUint64BE(seq);
  const iv = buildGcmNonce(seqBytes);
  const ciphertext = await subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: seqBytes, tagLength: 128 },
    aesKey,
    plaintext,
  );
  return new Uint8Array(ciphertext);
}

export async function aesGcmDecrypt(aesKey, seq, ciphertext) {
  const subtle = getCrypto().subtle;
  const seqBytes = encodeUint64BE(seq);
  const iv = buildGcmNonce(seqBytes);
  const plaintext = await subtle.decrypt(
    { name: "AES-GCM", iv, additionalData: seqBytes, tagLength: 128 },
    aesKey,
    ciphertext,
  );
  return new Uint8Array(plaintext);
}

/**
 * Bidirectional encrypted channel enforcing strictly monotonic sequence numbers.
 */
export class E2eeChannel {
  constructor(sendKey, recvKey, initialSendSeq = 1n, initialLastRecvSeq = 0n) {
    this._sendKey = sendKey;
    this._recvKey = recvKey;
    this._nextSendSeq = initialSendSeq;
    this._lastRecvSeq = initialLastRecvSeq;
    this._lastSeenRecvSeq = initialLastRecvSeq;
  }

  get nextSendSeq() {
    return this._nextSendSeq;
  }

  get lastRecvSeq() {
    return this._lastRecvSeq;
  }

  async encryptFrameWithSeq(plaintext) {
    const seq = this._nextSendSeq;
    this._nextSendSeq = seq + 1n;
    const seqBytes = encodeUint64BE(seq);
    const ciphertext = await aesGcmEncrypt(this._sendKey, seq, plaintext);
    const frame = new Uint8Array(1 + 8 + ciphertext.byteLength);
    frame[0] = PACKET_ENCRYPTED_MUX;
    frame.set(seqBytes, 1);
    frame.set(ciphertext, 9);
    return { seq, frame };
  }

  async encryptFrame(plaintext) {
    const { frame } = await this.encryptFrameWithSeq(plaintext);
    return frame;
  }

  commitRecvSeq(seq) {
    if (seq > this._lastRecvSeq) {
      this._lastRecvSeq = seq;
    }
    if (seq > this._lastSeenRecvSeq) {
      this._lastSeenRecvSeq = seq;
    }
  }

  resetSeenToCommitted() {
    this._lastSeenRecvSeq = this._lastRecvSeq;
  }

  /**
   * Synchronously validate frame header and strictly monotonic sequence number, then
   * dispatch AES-GCM decryption immediately so multiple frames can decrypt concurrently
   * while callers await the returned promises in arrival order.
   */
  beginDecryptFrame(frame, options = {}) {
    const deferCommit = Boolean(options?.deferCommit);
    const bytes = frame instanceof Uint8Array ? frame : new Uint8Array(frame);
    if (bytes.byteLength < 1 + 8 + AES_GCM_TAG_LEN) {
      throw new Error("Encrypted mux frame too short");
    }
    if (bytes[0] !== PACKET_ENCRYPTED_MUX) {
      throw new Error(`Unexpected packet type: 0x${bytes[0].toString(16)}`);
    }
    const seq = decodeUint64BE(bytes, 1);
    const watermark =
      this._lastSeenRecvSeq > this._lastRecvSeq ? this._lastSeenRecvSeq : this._lastRecvSeq;
    const expectedSeq = watermark + 1n;
    if (seq !== expectedSeq) {
      throw new Error(
        `Replay or out-of-order frame rejected (seq=${seq.toString()}, expected=${expectedSeq.toString()})`,
      );
    }
    this._lastSeenRecvSeq = seq;
    const ciphertext = bytes.subarray(9);
    const promise = aesGcmDecrypt(this._recvKey, seq, ciphertext).then((plaintext) => {
      if (!deferCommit && seq > this._lastRecvSeq) {
        this._lastRecvSeq = seq;
      }
      return { seq, plaintext };
    });
    return { seq, promise };
  }

  async decryptFrame(frame) {
    const bytes = frame instanceof Uint8Array ? frame : new Uint8Array(frame);
    if (bytes.byteLength < 1 + 8 + AES_GCM_TAG_LEN) {
      throw new Error("Encrypted mux frame too short");
    }
    if (bytes[0] !== PACKET_ENCRYPTED_MUX) {
      throw new Error(`Unexpected packet type: 0x${bytes[0].toString(16)}`);
    }
    const seq = decodeUint64BE(bytes, 1);
    const watermark =
      this._lastSeenRecvSeq > this._lastRecvSeq ? this._lastSeenRecvSeq : this._lastRecvSeq;
    const expectedSeq = watermark + 1n;
    if (seq !== expectedSeq) {
      throw new Error(
        `Replay or out-of-order frame rejected (seq=${seq.toString()}, expected=${expectedSeq.toString()})`,
      );
    }
    this._lastSeenRecvSeq = seq;
    const ciphertext = bytes.subarray(9);
    let plaintext;
    try {
      plaintext = await aesGcmDecrypt(this._recvKey, seq, ciphertext);
    } catch (err) {
      if (this._lastSeenRecvSeq === seq) {
        this._lastSeenRecvSeq = this._lastRecvSeq;
      }
      throw err;
    }
    // Advance watermark only after AEAD authentication succeeds.
    if (seq > this._lastRecvSeq) {
      this._lastRecvSeq = seq;
    }
    if (seq > this._lastSeenRecvSeq) {
      this._lastSeenRecvSeq = seq;
    }
    return { seq, plaintext };
  }
}

/**
 * Start client-side 1-RTT handshake: produces ClientHello bytes and a `finish(serverHelloBytes)` callback.
 */
export async function createClientHandshake({ hostId, psk }) {
  const c = getCrypto();
  const pskBytes = typeof psk === "string" ? utf8Encode(psk) : new Uint8Array(psk);
  if (pskBytes.byteLength === 0) {
    throw new Error("Access key must not be empty");
  }
  const { privateKey, publicKeyRaw: clientPub } = await generateEcdhKeyPair();
  const clientNonce = new Uint8Array(NONCE_LEN);
  c.getRandomValues(clientNonce);

  const clientProof = await computeClientProof(pskBytes, hostId, clientPub, clientNonce);
  const clientHello = new Uint8Array(CLIENT_HELLO_LEN);
  clientHello[0] = PACKET_CLIENT_HELLO;
  clientHello.set(clientPub, 1);
  clientHello.set(clientNonce, 1 + P256_UNCOMPRESSED_KEY_LEN);
  clientHello.set(clientProof, 1 + P256_UNCOMPRESSED_KEY_LEN + NONCE_LEN);

  async function finish(serverHelloInput) {
    const bytes =
      serverHelloInput instanceof Uint8Array ? serverHelloInput : new Uint8Array(serverHelloInput);
    if (bytes.byteLength < SERVER_HELLO_HEADER_LEN + AES_GCM_TAG_LEN) {
      throw new Error("ServerHello frame too short");
    }
    if (bytes[0] !== PACKET_SERVER_HELLO) {
      throw new Error(`Expected ServerHello (0x02), got 0x${bytes[0].toString(16)}`);
    }

    let offset = 1;
    const serverPub = bytes.subarray(offset, offset + P256_UNCOMPRESSED_KEY_LEN);
    offset += P256_UNCOMPRESSED_KEY_LEN;
    const serverNonce = bytes.subarray(offset, offset + NONCE_LEN);
    offset += NONCE_LEN;
    const serverProof = bytes.subarray(offset, offset + PROOF_LEN);
    offset += PROOF_LEN;

    const metaLen = (bytes[offset] << 8) | bytes[offset + 1];
    offset += 2;
    if (bytes.byteLength !== offset + metaLen) {
      throw new Error("ServerHello length mismatch");
    }
    const encryptedMeta = bytes.subarray(offset);

    const expectedProof = await computeServerProof(
      pskBytes,
      hostId,
      clientPub,
      serverPub,
      clientNonce,
      serverNonce,
    );
    if (!constantTimeEqual(serverProof, expectedProof)) {
      const err = new Error("Server authentication proof mismatch");
      err.code = "AUTH_FAILED";
      throw err;
    }

    const sharedSecret = await deriveSharedSecret(privateKey, serverPub);
    const { keyC2H, keyH2C, resumeKey } = await deriveSessionKeys(
      sharedSecret,
      pskBytes,
      clientNonce,
      serverNonce,
      hostId,
    );
    const metaBytes = await aesGcmDecrypt(keyH2C, 0n, encryptedMeta);
    const meta = JSON.parse(utf8Decode(metaBytes));
    if (
      meta &&
      typeof meta === "object" &&
      "platform" in meta &&
      meta.platform !== "darwin" &&
      meta.platform !== "win32" &&
      meta.platform !== "linux"
    ) {
      delete meta.platform;
    }
    const channel = new E2eeChannel(keyC2H, keyH2C, 1n, 0n);
    return { meta, channel, resumeKey };
  }

  return { clientHello, finish };
}

/**
 * Server-side 1-RTT handshake helper (used for symmetric verification and local testing).
 */
export async function acceptClientHandshake({ hostId, psk, clientHello, meta }) {
  const c = getCrypto();
  const bytes = clientHello instanceof Uint8Array ? clientHello : new Uint8Array(clientHello);
  if (bytes.byteLength !== CLIENT_HELLO_LEN || bytes[0] !== PACKET_CLIENT_HELLO) {
    throw new Error("Invalid ClientHello frame");
  }
  const pskBytes = typeof psk === "string" ? utf8Encode(psk) : new Uint8Array(psk);
  const clientPub = bytes.subarray(1, 1 + P256_UNCOMPRESSED_KEY_LEN);
  const clientNonce = bytes.subarray(
    1 + P256_UNCOMPRESSED_KEY_LEN,
    1 + P256_UNCOMPRESSED_KEY_LEN + NONCE_LEN,
  );
  const clientProof = bytes.subarray(1 + P256_UNCOMPRESSED_KEY_LEN + NONCE_LEN);

  const expectedClientProof = await computeClientProof(pskBytes, hostId, clientPub, clientNonce);
  if (!constantTimeEqual(clientProof, expectedClientProof)) {
    const err = new Error("Client authentication proof mismatch");
    err.code = "AUTH_FAILED";
    throw err;
  }

  const { privateKey, publicKeyRaw: serverPub } = await generateEcdhKeyPair();
  const serverNonce = new Uint8Array(NONCE_LEN);
  c.getRandomValues(serverNonce);

  const sharedSecret = await deriveSharedSecret(privateKey, clientPub);
  const { keyC2H, keyH2C, resumeKey } = await deriveSessionKeys(
    sharedSecret,
    pskBytes,
    clientNonce,
    serverNonce,
    hostId,
  );

  const serverProof = await computeServerProof(
    pskBytes,
    hostId,
    clientPub,
    serverPub,
    clientNonce,
    serverNonce,
  );

  const metaPayload = utf8Encode(JSON.stringify(meta));
  const encryptedMeta = await aesGcmEncrypt(keyH2C, 0n, metaPayload);
  if (encryptedMeta.byteLength > 0xffff) {
    throw new Error("Encrypted ServerHello metadata exceeds uint16 limit");
  }

  const serverHello = new Uint8Array(SERVER_HELLO_HEADER_LEN + encryptedMeta.byteLength);
  let offset = 0;
  serverHello[offset++] = PACKET_SERVER_HELLO;
  serverHello.set(serverPub, offset);
  offset += P256_UNCOMPRESSED_KEY_LEN;
  serverHello.set(serverNonce, offset);
  offset += NONCE_LEN;
  serverHello.set(serverProof, offset);
  offset += PROOF_LEN;
  serverHello[offset++] = (encryptedMeta.byteLength >> 8) & 0xff;
  serverHello[offset++] = encryptedMeta.byteLength & 0xff;
  serverHello.set(encryptedMeta, offset);

  const channel = new E2eeChannel(keyH2C, keyC2H, 1n, 0n);
  return { serverHello, channel, resumeKey };
}

/* ==================== 60s E2EE Session Continuity Primitives ==================== */

export function bytesToBase64Url(bytes) {
  return bytesToBase64(bytes).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

export function base64UrlToBytes(b64u) {
  if (typeof b64u !== "string" || b64u.length === 0 || !/^[A-Za-z0-9_-]+$/.test(b64u)) {
    throw new Error("Invalid base64url string");
  }
  const padLen = (4 - (b64u.length % 4)) % 4;
  const b64 = b64u.replaceAll("-", "+").replaceAll("_", "/") + "=".repeat(padLen);
  return base64ToBytes(b64);
}

function parseResumeUint64(raw, label) {
  if (typeof raw === "number") {
    if (!Number.isInteger(raw) || raw < 0 || !Number.isSafeInteger(raw)) {
      throw new Error(`Invalid uint64 ${label}`);
    }
    return BigInt(raw);
  }
  if (typeof raw === "string" && /^\d+$/.test(raw)) {
    const value = BigInt(raw);
    if (value < 0n || value > MAX_UINT64_VALUE) {
      throw new RangeError(`uint64 ${label} out of range`);
    }
    return value;
  }
  throw new Error(`Invalid uint64 ${label}`);
}

export async function computeResumeClientProof(
  resumeKey,
  tunnelSessionId,
  lastRecvSeq,
  clientNonce,
) {
  const msg = concatBytes(
    utf8Encode("codexhost-relay-v2-resume-c2h|"),
    utf8Encode(tunnelSessionId),
    utf8Encode("|"),
    encodeUint64BE(lastRecvSeq),
    utf8Encode("|"),
    clientNonce,
  );
  return hmacSha256(resumeKey, msg);
}

export async function computeResumeServerProof(
  resumeKey,
  tunnelSessionId,
  clientLastRecvSeq,
  hostLastRecvSeq,
  clientNonce,
) {
  const msg = concatBytes(
    utf8Encode("codexhost-relay-v2-resume-h2c|"),
    utf8Encode(tunnelSessionId),
    utf8Encode("|"),
    encodeUint64BE(clientLastRecvSeq),
    utf8Encode("|"),
    encodeUint64BE(hostLastRecvSeq),
    utf8Encode("|"),
    clientNonce,
  );
  return hmacSha256(resumeKey, msg);
}

export async function createResumeHello({
  resumeKey,
  tunnelSessionId,
  lastRecvSeq,
  clientNonce = null,
}) {
  const c = getCrypto();
  const nonce = clientNonce ? new Uint8Array(clientNonce) : new Uint8Array(NONCE_LEN);
  if (!clientNonce) {
    c.getRandomValues(nonce);
  }
  if (nonce.byteLength !== NONCE_LEN) {
    throw new Error("Resume clientNonce must be 16 bytes");
  }
  const seq = typeof lastRecvSeq === "bigint" ? lastRecvSeq : BigInt(lastRecvSeq);
  const proof = await computeResumeClientProof(resumeKey, tunnelSessionId, seq, nonce);
  const payload = utf8Encode(
    JSON.stringify({
      tunnelSessionId,
      lastRecvSeq: seq.toString(),
      clientNonce: bytesToBase64Url(nonce),
      proof: bytesToBase64Url(proof),
    }),
  );
  const frame = new Uint8Array(1 + payload.byteLength);
  frame[0] = PACKET_RESUME_HELLO;
  frame.set(payload, 1);
  return { frame, clientNonce: nonce, proof };
}

export function parseResumeHello(input) {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  if (bytes.byteLength < 3 || bytes[0] !== PACKET_RESUME_HELLO) {
    throw new Error("Invalid ResumeHello packet");
  }
  const obj = JSON.parse(utf8Decode(bytes.subarray(1)));
  if (
    !obj ||
    typeof obj !== "object" ||
    typeof obj.tunnelSessionId !== "string" ||
    obj.tunnelSessionId.length === 0 ||
    obj.tunnelSessionId.length > 64
  ) {
    throw new Error("ResumeHello missing valid tunnelSessionId");
  }
  const lastRecvSeq = parseResumeUint64(obj.lastRecvSeq, "lastRecvSeq");
  const clientNonce = base64UrlToBytes(obj.clientNonce);
  if (clientNonce.byteLength !== NONCE_LEN) {
    throw new Error("ResumeHello invalid clientNonce length");
  }
  const proof = base64UrlToBytes(obj.proof);
  if (proof.byteLength !== PROOF_LEN) {
    throw new Error("ResumeHello invalid proof length");
  }
  return {
    tunnelSessionId: obj.tunnelSessionId,
    lastRecvSeq,
    clientNonce,
    proof,
  };
}

export async function verifyResumeHelloProof({
  resumeKey,
  tunnelSessionId,
  lastRecvSeq,
  clientNonce,
  proof,
}) {
  if (proof.byteLength !== PROOF_LEN || clientNonce.byteLength !== NONCE_LEN) {
    return false;
  }
  const expected = await computeResumeClientProof(
    resumeKey,
    tunnelSessionId,
    lastRecvSeq,
    clientNonce,
  );
  return constantTimeEqual(expected, proof);
}

export async function createResumeOk({
  resumeKey,
  tunnelSessionId,
  clientLastRecvSeq,
  hostLastRecvSeq,
  clientNonce,
}) {
  const hostSeq = typeof hostLastRecvSeq === "bigint" ? hostLastRecvSeq : BigInt(hostLastRecvSeq);
  const proof = await computeResumeServerProof(
    resumeKey,
    tunnelSessionId,
    clientLastRecvSeq,
    hostSeq,
    clientNonce,
  );
  const payload = utf8Encode(
    JSON.stringify({
      hostLastRecvSeq: hostSeq.toString(),
      proof: bytesToBase64Url(proof),
    }),
  );
  const frame = new Uint8Array(1 + payload.byteLength);
  frame[0] = PACKET_RESUME_OK;
  frame.set(payload, 1);
  return frame;
}

export async function parseAndVerifyResumeOk({
  frame,
  resumeKey,
  tunnelSessionId,
  clientLastRecvSeq,
  clientNonce,
}) {
  const bytes = frame instanceof Uint8Array ? frame : new Uint8Array(frame);
  if (bytes.byteLength < 3 || bytes[0] !== PACKET_RESUME_OK) {
    throw new Error("Invalid ResumeOk packet");
  }
  const obj = JSON.parse(utf8Decode(bytes.subarray(1)));
  if (!obj || typeof obj !== "object") {
    throw new Error("ResumeOk payload must be an object");
  }
  const hostLastRecvSeq = parseResumeUint64(obj.hostLastRecvSeq, "hostLastRecvSeq");
  const proof = base64UrlToBytes(obj.proof);
  if (proof.byteLength !== PROOF_LEN) {
    throw new Error("ResumeOk invalid proof length");
  }
  const expected = await computeResumeServerProof(
    resumeKey,
    tunnelSessionId,
    clientLastRecvSeq,
    hostLastRecvSeq,
    clientNonce,
  );
  if (!constantTimeEqual(expected, proof)) {
    const err = new Error("ResumeOk HMAC proof mismatch");
    err.code = "AUTH_FAILED";
    throw err;
  }
  return { hostLastRecvSeq };
}

export function createResumeReject(reason = "unknown") {
  const payload = utf8Encode(JSON.stringify({ reason }));
  const frame = new Uint8Array(1 + payload.byteLength);
  frame[0] = PACKET_RESUME_REJECT;
  frame.set(payload, 1);
  return frame;
}

export function parseResumeReject(input) {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  if (bytes.byteLength < 3 || bytes[0] !== PACKET_RESUME_REJECT) {
    throw new Error("Invalid ResumeReject packet");
  }
  try {
    const obj = JSON.parse(utf8Decode(bytes.subarray(1)));
    const reason = typeof obj?.reason === "string" ? obj.reason : "unknown";
    return { reason };
  } catch {
    return { reason: "unknown" };
  }
}

export function encodeAckPayload(lastRecvSeq) {
  return encodeUint64BE(lastRecvSeq);
}

export function decodeAckPayload(payload) {
  const arr = payload instanceof Uint8Array ? payload : new Uint8Array(payload);
  if (arr.byteLength !== 8) {
    throw new Error("MUX_ACK payload must be 8 bytes");
  }
  return decodeUint64BE(arr, 0);
}

function hasMagicPrefix(bytes, magic) {
  if (bytes.byteLength < magic.byteLength + 8) return false;
  for (let i = 0; i < magic.byteLength; i += 1) {
    if (bytes[i] !== magic[i]) return false;
  }
  return true;
}

export function encodePingAckPayload(lastRecvSeq, token) {
  const tokenBytes = token instanceof Uint8Array ? token : new Uint8Array(token);
  return concatBytes(PING_ACK_MAGIC, encodeUint64BE(lastRecvSeq), tokenBytes);
}

export function decodePingAckPayload(payload) {
  const arr = payload instanceof Uint8Array ? payload : new Uint8Array(payload);
  if (!hasMagicPrefix(arr, PING_ACK_MAGIC)) return null;
  return {
    lastRecvSeq: decodeUint64BE(arr, 4),
    token: arr.slice(12),
  };
}

export function encodePongAckPayload(lastRecvSeq, token) {
  const tokenBytes = token instanceof Uint8Array ? token : new Uint8Array(token);
  return concatBytes(PONG_ACK_MAGIC, encodeUint64BE(lastRecvSeq), tokenBytes);
}

export function decodePongAckPayload(payload) {
  const arr = payload instanceof Uint8Array ? payload : new Uint8Array(payload);
  if (!hasMagicPrefix(arr, PONG_ACK_MAGIC)) return null;
  return {
    lastRecvSeq: decodeUint64BE(arr, 4),
    token: arr.slice(12),
  };
}

export class ReplayRingBuffer {
  constructor(maxBytes = MAX_REPLAY_RING_BYTES) {
    this._maxBytes = Math.max(0, maxBytes);
    this._entries = [];
    this._totalBytes = 0;
    this._lastSentSeq = 0n;
    this._ackedSeq = 0n;
    this._evictedUpToSeq = 0n;
  }

  get bufferedBytes() {
    return this._totalBytes;
  }

  get bufferedCount() {
    return this._entries.length;
  }

  get lastSentSeq() {
    return this._lastSentSeq;
  }

  get ackedSeq() {
    return this._ackedSeq;
  }

  get evictedUpToSeq() {
    return this._evictedUpToSeq;
  }

  push(seq, packet) {
    const bytes = packet instanceof Uint8Array ? packet : new Uint8Array(packet);
    this._lastSentSeq = seq;
    if (bytes.byteLength > this._maxBytes) {
      this._entries.length = 0;
      this._totalBytes = 0;
      if (seq > this._evictedUpToSeq) this._evictedUpToSeq = seq;
      return;
    }
    this._entries.push({ seq, packet: bytes });
    this._totalBytes += bytes.byteLength;
    while (this._totalBytes > this._maxBytes && this._entries.length > 0) {
      const evicted = this._entries.shift();
      this._totalBytes -= evicted.packet.byteLength;
      if (evicted.seq > this._evictedUpToSeq) {
        this._evictedUpToSeq = evicted.seq;
      }
    }
  }

  ack(peerLastRecvSeq) {
    if (peerLastRecvSeq > this._ackedSeq) {
      this._ackedSeq = peerLastRecvSeq;
    }
    while (this._entries.length > 0 && this._entries[0].seq <= peerLastRecvSeq) {
      const removed = this._entries.shift();
      this._totalBytes -= removed.packet.byteLength;
    }
  }

  getReplayFrames(peerLastRecvSeq) {
    if (peerLastRecvSeq > this._lastSentSeq || peerLastRecvSeq < this._evictedUpToSeq) {
      return { ok: false, reason: "overflow" };
    }
    this.ack(peerLastRecvSeq);
    return {
      ok: true,
      frames: this._entries.map((entry) => entry.packet),
    };
  }

  clear() {
    this._entries.length = 0;
    this._totalBytes = 0;
    this._lastSentSeq = 0n;
    this._ackedSeq = 0n;
    this._evictedUpToSeq = 0n;
  }
}

/**
 * Plaintext Mux frame codec: [muxType (1B)][streamId uint32 BE (4B)][payload]
 */
export function encodeMuxFrame(type, streamId, payload = null) {
  let payloadBytes;
  if (payload == null) {
    payloadBytes = new Uint8Array(0);
  } else if (payload instanceof Uint8Array) {
    payloadBytes = payload;
  } else if (typeof payload === "string") {
    payloadBytes = utf8Encode(payload);
  } else if (payload instanceof ArrayBuffer) {
    payloadBytes = new Uint8Array(payload);
  } else {
    payloadBytes = utf8Encode(JSON.stringify(payload));
  }

  const out = new Uint8Array(5 + payloadBytes.byteLength);
  out[0] = type & 0xff;
  const view = new DataView(out.buffer);
  view.setUint32(1, streamId >>> 0, false);
  if (payloadBytes.byteLength > 0) {
    out.set(payloadBytes, 5);
  }
  return out;
}

export function decodeMuxFrame(bytes) {
  const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  if (arr.byteLength < 5) {
    throw new Error("Mux frame shorter than 5-byte header");
  }
  const type = arr[0];
  const view = new DataView(arr.buffer, arr.byteOffset, arr.byteLength);
  const streamId = view.getUint32(1, false);
  const payload = arr.subarray(5);
  return { type, streamId, payload };
}

/* =========================== SHA-256 SRI Helpers =========================== */

function bytesToBase64(bytes) {
  let binary = "";
  for (let i = 0; i < bytes.byteLength; i += 1) {
    binary += String.fromCharCode(bytes[i]);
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

/**
 * Extract and validate a `sha256-<base64>` token from a Subresource Integrity string.
 * Returns the canonical `sha256-<base64>` string or `null` if none is valid.
 */
export function parseSha256Sri(integrity) {
  if (typeof integrity !== "string") return null;
  for (const token of integrity.trim().split(/\s+/)) {
    if (!token.startsWith("sha256-")) continue;
    const raw = token.slice(7);
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(raw)) continue;
    try {
      const decoded = base64ToBytes(raw);
      if (decoded.byteLength === 32) {
        return `sha256-${bytesToBase64(decoded)}`;
      }
    } catch {
      // Ignore malformed base64 tokens.
    }
  }
  return null;
}

/**
 * Compute a `sha256-<base64>` Subresource Integrity digest for the given bytes.
 */
export async function computeSha256Sri(input) {
  const bytes =
    input instanceof Uint8Array
      ? input
      : input instanceof ArrayBuffer
        ? new Uint8Array(input)
        : new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  const digest = await getCrypto().subtle.digest("SHA-256", bytes);
  return `sha256-${bytesToBase64(new Uint8Array(digest))}`;
}

/**
 * Strictly verify bytes against an expected `sha256-<base64>` SRI digest.
 */
export async function verifySha256Sri(input, expectedSri) {
  const normalized = parseSha256Sri(expectedSri);
  if (!normalized) return false;
  const expectedBytes = base64ToBytes(normalized.slice(7));
  const bytes =
    input instanceof Uint8Array
      ? input
      : input instanceof ArrayBuffer
        ? new Uint8Array(input)
        : new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  const actualDigest = new Uint8Array(await getCrypto().subtle.digest("SHA-256", bytes));
  return constantTimeEqual(actualDigest, expectedBytes);
}

/**
 * Normalize an asset reference (`./assets/x.js`, `/assets/x.js`) to its canonical pathname.
 * Returns `null` for external origins or unsupported schemes.
 */
export function normalizeAssetPath(rawPath) {
  if (typeof rawPath !== "string") return null;
  const trimmed = rawPath.trim();
  if (!trimmed || /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed, "https://local.invalid/");
    if (parsed.origin !== "https://local.invalid") return null;
    return parsed.pathname;
  } catch {
    return null;
  }
}

/**
 * Parse `<script integrity="sha256-...">` and `<link integrity="sha256-...">` tags
 * from a tunneled HTML document into a `{ [pathname]: "sha256-..." }` map.
 */
export function extractHtmlIntegrityMap(html) {
  const map = {};
  if (typeof html !== "string" || !html) return map;
  const tagRegex = /<(script|link)\b([^>]*?)>/gi;
  const attrRegex = /([a-zA-Z_:][-a-zA-Z0-9_:.]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>\x60]+))/g;
  let tagMatch;
  while ((tagMatch = tagRegex.exec(html)) !== null) {
    const tagName = tagMatch[1].toLowerCase();
    const attrsRaw = tagMatch[2];
    const attrs = {};
    let attrMatch;
    attrRegex.lastIndex = 0;
    while ((attrMatch = attrRegex.exec(attrsRaw)) !== null) {
      const name = attrMatch[1].toLowerCase();
      attrs[name] = attrMatch[2] ?? attrMatch[3] ?? attrMatch[4] ?? "";
    }
    const targetRef = tagName === "script" ? attrs.src : attrs.href;
    const sri = parseSha256Sri(attrs.integrity);
    const normalizedPath = normalizeAssetPath(targetRef);
    if (normalizedPath && sri) {
      map[normalizedPath] = sri;
    }
  }
  return map;
}

/**
 * Merge and sanitize one or more `{ [path]: "sha256-..." }` SRI maps.
 */
export function mergeIntegrityMaps(...maps) {
  const merged = {};
  for (const source of maps) {
    if (!source || typeof source !== "object") continue;
    for (const [rawPath, rawSri] of Object.entries(source)) {
      const normalizedPath = normalizeAssetPath(rawPath);
      const sri = parseSha256Sri(rawSri);
      if (normalizedPath && sri) {
        merged[normalizedPath] = sri;
      }
    }
  }
  return merged;
}

/**
 * Fetch an asset directly over HTTPS and verify its SHA-256 SRI digest strictly.
 * On any mismatch, non-OK HTTP status, or error, discards the direct response and
 * transparently falls back to `fallbackFetch`.
 */
export async function fetchWithSriFallback({
  directUrl,
  expectedSri,
  directFetch,
  fallbackFetch,
  onMismatch = () => {},
}) {
  const normalizedSri = parseSha256Sri(expectedSri);
  if (directUrl && normalizedSri && typeof directFetch === "function") {
    try {
      const directRes = await directFetch(directUrl);
      if (directRes && directRes.ok) {
        const buf = await directRes.arrayBuffer();
        const verified = await verifySha256Sri(buf, normalizedSri);
        if (verified) {
          return { source: "direct", verified: true, response: directRes, body: buf };
        }
        onMismatch({ directUrl, expectedSri: normalizedSri });
      }
    } catch {
      // Network/CORS failure falls through transparently to E2EE tunnel fallback.
    }
  }
  const fallbackRes = await fallbackFetch();
  return { source: "tunnel", verified: false, response: fallbackRes, body: null };
}
