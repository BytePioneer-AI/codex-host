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

export const MUX_PING = 0x30;
export const MUX_PONG = 0x31;

export const P256_UNCOMPRESSED_KEY_LEN = 65;
export const NONCE_LEN = 16;
export const PROOF_LEN = 32;
export const AES_GCM_NONCE_LEN = 12;
export const AES_GCM_TAG_LEN = 16;
export const MAX_HTTP_BODY_CHUNK = 64 * 1024;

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

async function hmacSha256(keyBytes, message) {
  const subtle = getCrypto().subtle;
  const hmacKey = await subtle.importKey(
    "raw",
    keyBytes,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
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
    await subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt, info }, hkdfKey, 64 * 8),
  );
  const keyC2HBytes = okm.subarray(0, 32);
  const keyH2CBytes = okm.subarray(32, 64);

  const [keyC2H, keyH2C] = await Promise.all([
    subtle.importKey("raw", keyC2HBytes, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]),
    subtle.importKey("raw", keyH2CBytes, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]),
  ]);
  return { keyC2H, keyH2C };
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
  }

  get nextSendSeq() {
    return this._nextSendSeq;
  }

  get lastRecvSeq() {
    return this._lastRecvSeq;
  }

  async encryptFrame(plaintext) {
    const seq = this._nextSendSeq;
    this._nextSendSeq = seq + 1n;
    const seqBytes = encodeUint64BE(seq);
    const ciphertext = await aesGcmEncrypt(this._sendKey, seq, plaintext);
    const frame = new Uint8Array(1 + 8 + ciphertext.byteLength);
    frame[0] = PACKET_ENCRYPTED_MUX;
    frame.set(seqBytes, 1);
    frame.set(ciphertext, 9);
    return frame;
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
    if (seq <= this._lastRecvSeq) {
      throw new Error(
        `Replay or out-of-order frame rejected (seq=${seq.toString()}, last=${this._lastRecvSeq.toString()})`,
      );
    }
    const ciphertext = bytes.subarray(9);
    const plaintext = await aesGcmDecrypt(this._recvKey, seq, ciphertext);
    // Advance watermark only after AEAD authentication succeeds.
    this._lastRecvSeq = seq;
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
    const { keyC2H, keyH2C } = await deriveSessionKeys(
      sharedSecret,
      pskBytes,
      clientNonce,
      serverNonce,
      hostId,
    );
    const metaBytes = await aesGcmDecrypt(keyH2C, 0n, encryptedMeta);
    const meta = JSON.parse(utf8Decode(metaBytes));
    const channel = new E2eeChannel(keyC2H, keyH2C, 1n, 0n);
    return { meta, channel };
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
  const { keyC2H, keyH2C } = await deriveSessionKeys(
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
  return { serverHello, channel };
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
