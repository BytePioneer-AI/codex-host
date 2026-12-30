// SPDX-License-Identifier: MIT
// Pure Node.js `node:crypto` implementation of Noise_XX_25519_AESGCM_SHA256.

import type { KeyObject } from "node:crypto";
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  createPrivateKey,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";

import { PbWriter, pbDecode, pbGet } from "./protobuf.js";

const PROTOCOL_NAME = "Noise_XX_25519_AESGCM_SHA256";
const EMPTY = new Uint8Array(0);
const X25519_PKCS8_PREFIX = Buffer.from("302e020100300506032b656e04220420", "hex");

export const CIPHER_NONCE_HARD_CEILING = 2 ** 32;
export const DEFAULT_NONCE_REHANDSHAKE_AT = CIPHER_NONCE_HARD_CEILING - 2 ** 16;

export interface CipherStateOptions {
  rehandshakeAt?: number;
  hardLimit?: number;
}

export interface NoiseStaticKeyPair {
  privateKey: Uint8Array | KeyObject;
  publicKey: Uint8Array | KeyObject;
}

export interface NoiseXXOptions {
  staticKey?: NoiseStaticKeyPair;
  prologue?: Uint8Array;
}

interface X25519Pair {
  priv: KeyObject;
  privRaw: Uint8Array;
  pub: Uint8Array;
}

function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function hmacSha256(key: Uint8Array, data: Uint8Array): Uint8Array {
  return new Uint8Array(createHmac("sha256", key).update(data).digest());
}

function hkdf2(ck: Uint8Array, ikm: Uint8Array): [Uint8Array, Uint8Array] {
  const temp = hmacSha256(ck, ikm);
  try {
    const out1 = hmacSha256(temp, Uint8Array.of(1));
    const out2 = hmacSha256(temp, concat(out1, Uint8Array.of(2)));
    return [out1, out2];
  } finally {
    temp.fill(0);
  }
}

function genX25519(): X25519Pair {
  const { privateKey, publicKey } = generateKeyPairSync("x25519");
  const privJwk = privateKey.export({ format: "jwk" });
  const pubJwk = publicKey.export({ format: "jwk" });
  if (typeof privJwk.d !== "string" || typeof pubJwk.x !== "string") {
    throw new Error("NoiseXX: X25519 key generation failed");
  }
  return {
    priv: privateKey,
    privRaw: new Uint8Array(Buffer.from(privJwk.d, "base64url")),
    pub: new Uint8Array(Buffer.from(pubJwk.x, "base64url")),
  };
}

function dh(priv: KeyObject, remotePub: Uint8Array): Uint8Array {
  const pub = createPublicKey({
    key: { kty: "OKP", crv: "X25519", x: Buffer.from(remotePub).toString("base64url") },
    format: "jwk",
  });
  const shared = diffieHellman({ privateKey: priv, publicKey: pub });
  const copy = new Uint8Array(shared);
  shared.fill(0);
  return copy;
}

function importStaticKey(material: NoiseStaticKeyPair): X25519Pair {
  const unwrapPrivate = (value: Uint8Array | KeyObject): Uint8Array => {
    if (value instanceof Uint8Array) {
      if (value.byteLength !== 32) throw new Error("NoiseXX: static private key must be 32 bytes");
      return new Uint8Array(value);
    }
    const jwk = value.export({ format: "jwk" });
    if (typeof jwk.d !== "string") {
      throw new Error("NoiseXX: static private key must be an X25519 KeyObject");
    }
    return new Uint8Array(Buffer.from(jwk.d, "base64url"));
  };
  const unwrapPublic = (value: Uint8Array | KeyObject): Uint8Array => {
    if (value instanceof Uint8Array) {
      if (value.byteLength !== 32) throw new Error("NoiseXX: static public key must be 32 bytes");
      return new Uint8Array(value);
    }
    const jwk = value.export({ format: "jwk" });
    if (typeof jwk.x !== "string") {
      throw new Error("NoiseXX: static public key must be an X25519 KeyObject");
    }
    return new Uint8Array(Buffer.from(jwk.x, "base64url"));
  };

  const privRaw = unwrapPrivate(material.privateKey);
  try {
    const pubRaw = unwrapPublic(material.publicKey);
    const pkcs8 = Buffer.concat([X25519_PKCS8_PREFIX, Buffer.from(privRaw)]);
    try {
      const priv = createPrivateKey({ key: pkcs8, format: "der", type: "pkcs8" });
      const derived = Buffer.from(priv.export({ format: "jwk" }).x ?? "", "base64url");
      if (derived.byteLength !== 32 || !timingSafeEqual(derived, pubRaw)) {
        throw new Error("NoiseXX: static public key does not match private key");
      }
      return { priv, privRaw, pub: pubRaw };
    } finally {
      pkcs8.fill(0);
    }
  } catch (error) {
    privRaw.fill(0);
    throw error;
  }
}

export class CipherState {
  #key: Uint8Array | null = null;
  #nonce = 0;
  #poisoned = false;
  #destroyed = false;
  readonly rehandshakeAt: number;
  readonly hardLimit: number;

  constructor(key?: Uint8Array, options?: CipherStateOptions) {
    const hardLimit = options?.hardLimit ?? CIPHER_NONCE_HARD_CEILING;
    const rehandshakeAt =
      options?.rehandshakeAt ?? Math.min(DEFAULT_NONCE_REHANDSHAKE_AT, hardLimit - 1);
    this.hardLimit = hardLimit;
    this.rehandshakeAt = rehandshakeAt;
    if (key === undefined) return;
    if (key.byteLength !== 32) throw new Error("CipherState: key must be 32 bytes");
    this.#key = new Uint8Array(key);
  }

  get nonce(): number {
    return this.#nonce;
  }

  get needsRehandshake(): boolean {
    return this.#nonce >= this.rehandshakeAt;
  }

  #assertOperable(): void {
    if (this.#destroyed) throw new Error("CipherState: destroyed");
    if (this.#nonce >= this.hardLimit) {
      this.#poisoned = true;
      throw new Error("CipherState: nonce exhausted");
    }
    if (this.#poisoned) throw new Error("CipherState: poisoned");
  }

  #nextIv(): Buffer {
    const iv = Buffer.alloc(12);
    iv.writeBigUInt64BE(BigInt(this.#nonce), 4);
    this.#nonce += 1;
    return iv;
  }

  encryptWithAd(ad: Uint8Array, plaintext: Uint8Array): Uint8Array {
    this.#assertOperable();
    if (!this.#key) return plaintext;
    try {
      const cipher = createCipheriv("aes-256-gcm", this.#key, this.#nextIv());
      cipher.setAAD(ad);
      return new Uint8Array(
        Buffer.concat([cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]),
      );
    } catch (error) {
      this.#poisoned = true;
      throw error;
    }
  }

  decryptWithAd(ad: Uint8Array, ciphertext: Uint8Array): Uint8Array {
    this.#assertOperable();
    if (!this.#key) return ciphertext;
    try {
      if (ciphertext.length < 16) throw new Error("CipherState: ciphertext too short");
      const decipher = createDecipheriv("aes-256-gcm", this.#key, this.#nextIv());
      decipher.setAAD(ad);
      decipher.setAuthTag(ciphertext.subarray(ciphertext.length - 16));
      return new Uint8Array(
        Buffer.concat([
          decipher.update(ciphertext.subarray(0, ciphertext.length - 16)),
          decipher.final(),
        ]),
      );
    } catch (error) {
      this.#poisoned = true;
      throw error;
    }
  }

  destroy(): void {
    if (this.#destroyed) return;
    this.#destroyed = true;
    this.#poisoned = true;
    if (this.#key) {
      this.#key.fill(0);
      this.#key = null;
    }
  }
}

class SymmetricState {
  #h: Uint8Array;
  #ck: Uint8Array;
  #cs = new CipherState();
  #destroyed = false;

  constructor(prologue: Uint8Array = EMPTY) {
    const name = new TextEncoder().encode(PROTOCOL_NAME);
    const padded = new Uint8Array(32);
    padded.set(name);
    this.#h = padded;
    this.#ck = new Uint8Array(padded);
    this.mixHash(prologue);
  }

  #assertLive(): void {
    if (this.#destroyed) throw new Error("NoiseXX: destroyed");
  }

  mixHash(data: Uint8Array): void {
    this.#assertLive();
    const digest = createHash("sha256").update(concat(this.#h, data)).digest();
    const next = new Uint8Array(digest);
    digest.fill(0);
    this.#h.fill(0);
    this.#h = next;
  }

  mixKey(ikm: Uint8Array): void {
    this.#assertLive();
    const [ck, k] = hkdf2(this.#ck, ikm);
    this.#ck.fill(0);
    this.#ck = ck;
    try {
      this.#cs.destroy();
      this.#cs = new CipherState(k);
    } finally {
      k.fill(0);
    }
  }

  encryptAndHash(plaintext: Uint8Array): Uint8Array {
    this.#assertLive();
    const ciphertext = this.#cs.encryptWithAd(this.#h, plaintext);
    this.mixHash(ciphertext);
    return ciphertext;
  }

  decryptAndHash(ciphertext: Uint8Array): Uint8Array {
    this.#assertLive();
    const plaintext = this.#cs.decryptWithAd(this.#h, ciphertext);
    this.mixHash(ciphertext);
    return plaintext;
  }

  split(options?: CipherStateOptions): [CipherState, CipherState] {
    this.#assertLive();
    const [k1, k2] = hkdf2(this.#ck, EMPTY);
    try {
      return [new CipherState(k1, options), new CipherState(k2, options)];
    } finally {
      k1.fill(0);
      k2.fill(0);
    }
  }

  destroy(): void {
    if (this.#destroyed) return;
    this.#destroyed = true;
    this.#ck.fill(0);
    this.#h.fill(0);
    this.#cs.destroy();
  }
}

function mixKeyDh(ss: SymmetricState, priv: KeyObject, remotePub: Uint8Array): void {
  const shared = dh(priv, remotePub);
  try {
    ss.mixKey(shared);
  } finally {
    shared.fill(0);
  }
}

/** Noise_XX initiator: -> e ; <- e, ee, s, es ; -> s, se. `split()` returns [send, recv]. */
export class NoiseXXInitiator {
  #ss: SymmetricState;
  #e: X25519Pair | null = null;
  #s: X25519Pair | null = null;
  #re: Uint8Array | null = null;
  #rs: Uint8Array | null = null;
  #phase = 1;
  #destroyed = false;

  constructor(options?: NoiseXXOptions) {
    this.#ss = new SymmetricState(options?.prologue ?? EMPTY);
    if (options?.staticKey) {
      this.#s = importStaticKey(options.staticKey);
    }
  }

  writeMessage1(payload: Uint8Array): Uint8Array {
    if (this.#destroyed || this.#phase !== 1) throw new Error("NoiseXX: writeMessage1 wrong phase");
    this.#e = genX25519();
    this.#ss.mixHash(this.#e.pub);
    const encPayload = this.#ss.encryptAndHash(payload);
    this.#phase = 2;
    return concat(this.#e.pub, encPayload);
  }

  readMessage2(message: Uint8Array): Uint8Array {
    if (this.#destroyed || this.#phase !== 2 || !this.#e) {
      throw new Error("NoiseXX: readMessage2 wrong phase");
    }
    if (message.length < 96) throw new Error(`NoiseXX: message 2 too short (${message.length})`);
    this.#re = message.slice(0, 32);
    this.#ss.mixHash(this.#re);
    mixKeyDh(this.#ss, this.#e.priv, this.#re);
    this.#rs = this.#ss.decryptAndHash(message.subarray(32, 80));
    mixKeyDh(this.#ss, this.#e.priv, this.#rs);
    const payload = this.#ss.decryptAndHash(message.subarray(80));
    this.#phase = 3;
    return payload;
  }

  writeMessage3(payload: Uint8Array): Uint8Array {
    if (this.#destroyed || this.#phase !== 3 || !this.#re) {
      throw new Error("NoiseXX: writeMessage3 wrong phase");
    }
    this.#s ??= genX25519();
    const encS = this.#ss.encryptAndHash(this.#s.pub);
    mixKeyDh(this.#ss, this.#s.priv, this.#re);
    const encPayload = this.#ss.encryptAndHash(payload);
    this.#phase = 4;
    return concat(encS, encPayload);
  }

  split(options?: CipherStateOptions): [CipherState, CipherState] {
    if (this.#destroyed || this.#phase !== 4) throw new Error("NoiseXX: split wrong phase");
    this.#phase = 5;
    return this.#ss.split(options);
  }

  destroy(): void {
    if (this.#destroyed) return;
    this.#destroyed = true;
    this.#e?.privRaw.fill(0);
    this.#s?.privRaw.fill(0);
    this.#e = null;
    this.#s = null;
    this.#re = null;
    this.#rs = null;
    this.#ss.destroy();
  }
}

/** Noise_XX responder: -> e ; <- e, ee, s, es ; -> s, se. `split()` returns [send, recv]. */
export class NoiseXXResponder {
  #ss: SymmetricState;
  #e: X25519Pair | null = null;
  #s: X25519Pair | null = null;
  #re: Uint8Array | null = null;
  #rs: Uint8Array | null = null;
  #phase = 1;
  #destroyed = false;

  constructor(options?: NoiseXXOptions) {
    this.#ss = new SymmetricState(options?.prologue ?? EMPTY);
    if (options?.staticKey) {
      this.#s = importStaticKey(options.staticKey);
    }
  }

  readMessage1(message: Uint8Array): Uint8Array {
    if (this.#destroyed || this.#phase !== 1) throw new Error("NoiseXX: readMessage1 wrong phase");
    if (message.length < 32) throw new Error(`NoiseXX: message 1 too short (${message.length})`);
    this.#re = message.slice(0, 32);
    this.#ss.mixHash(this.#re);
    const payload = this.#ss.decryptAndHash(message.subarray(32));
    this.#phase = 2;
    return payload;
  }

  writeMessage2(payload: Uint8Array): Uint8Array {
    if (this.#destroyed || this.#phase !== 2 || !this.#re) {
      throw new Error("NoiseXX: writeMessage2 wrong phase");
    }
    this.#e = genX25519();
    this.#ss.mixHash(this.#e.pub);
    mixKeyDh(this.#ss, this.#e.priv, this.#re);
    this.#s ??= genX25519();
    const encS = this.#ss.encryptAndHash(this.#s.pub);
    mixKeyDh(this.#ss, this.#s.priv, this.#re);
    const encPayload = this.#ss.encryptAndHash(payload);
    this.#phase = 3;
    return concat(this.#e.pub, encS, encPayload);
  }

  readMessage3(message: Uint8Array): Uint8Array {
    if (this.#destroyed || this.#phase !== 3 || !this.#e) {
      throw new Error("NoiseXX: readMessage3 wrong phase");
    }
    if (message.length < 64) throw new Error(`NoiseXX: message 3 too short (${message.length})`);
    this.#rs = this.#ss.decryptAndHash(message.subarray(0, 48));
    mixKeyDh(this.#ss, this.#e.priv, this.#rs);
    const payload = this.#ss.decryptAndHash(message.subarray(48));
    this.#phase = 4;
    return payload;
  }

  split(options?: CipherStateOptions): [CipherState, CipherState] {
    if (this.#destroyed || this.#phase !== 4) throw new Error("NoiseXX: split wrong phase");
    this.#phase = 5;
    const [initSend, respSend] = this.#ss.split(options);
    return [respSend, initSend];
  }

  destroy(): void {
    if (this.#destroyed) return;
    this.#destroyed = true;
    this.#e?.privRaw.fill(0);
    this.#s?.privRaw.fill(0);
    this.#e = null;
    this.#s = null;
    this.#re = null;
    this.#rs = null;
    this.#ss.destroy();
  }
}

/** Encodes the Muse Msg1 protobuf payload with a 32-byte freshness nonce in field 1. */
export function buildMuseHandshakeMsg1Payload(nonce?: Uint8Array): Uint8Array {
  const bytes = nonce ?? new Uint8Array(randomBytes(32));
  if (bytes.byteLength !== 32) {
    throw new Error("NoiseXX: Msg1 freshness nonce must be 32 bytes");
  }
  return new PbWriter().bytes(1, bytes).finish();
}

/**
 * Detects a Confidential VM (CVM) OwnerRvChallenge in Noise Msg2 payload:
 * field 1 = attestation bytes, field 2 = varint (1 or 2), field 3 = 32-byte nonce.
 */
export function isOwnerRvChallenge(payload: Uint8Array): boolean {
  try {
    const fields = pbDecode(payload);
    const attestation = pbGet(fields, 1);
    const state = pbGet(fields, 2);
    const nonce = pbGet(fields, 3);
    return (
      attestation?.wire === 2 &&
      state?.wire === 0 &&
      (state.int === 1n || state.int === 2n) &&
      nonce?.wire === 2 &&
      nonce.bytes?.length === 32
    );
  } catch {
    return false;
  }
}
