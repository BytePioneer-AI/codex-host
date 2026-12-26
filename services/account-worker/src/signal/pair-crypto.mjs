/**
 * WebCrypto ECDH P-256 + HKDF-SHA256 + AES-256-GCM pairing envelope helper.
 * Byte-for-byte compatible with packages/web-server/src/device-pair-crypto.ts
 * and services/relay-v2/web-shell/account-pair.js.
 */

import { base64UrlDecodeBytes, base64UrlEncodeBytes } from "../crypto.mjs";

const PAIR_ECDH_RAW_PUBLIC_KEY_BYTES = 65;
const PAIR_AES_GCM_IV_BYTES = 12;
const PAIR_AES_GCM_TAG_BYTES = 16;
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder("utf-8", { fatal: true });

function buildPairEnvelopeAad(ctx) {
  return textEncoder.encode(
    `${ctx.requestId}:${ctx.fromDeviceId}:${ctx.toDeviceId}:${ctx.direction}`,
  );
}

export async function generateEphemeralPairKeyPair() {
  const keyPair = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, false, [
    "deriveBits",
  ]);
  const rawPublic = new Uint8Array(await crypto.subtle.exportKey("raw", keyPair.publicKey));
  if (rawPublic.byteLength !== PAIR_ECDH_RAW_PUBLIC_KEY_BYTES) {
    throw new Error(`Unexpected ECDH P-256 public key length: ${rawPublic.byteLength}`);
  }
  return {
    privateKey: keyPair.privateKey,
    publicKeyBase64Url: base64UrlEncodeBytes(rawPublic),
  };
}

export async function derivePairSessionKeys({
  ownPrivateKey,
  peerPublicKeyBase64Url,
  requestId,
  fromDeviceId,
  toDeviceId,
}) {
  const peerRaw = base64UrlDecodeBytes(peerPublicKeyBase64Url);
  if (peerRaw.byteLength !== PAIR_ECDH_RAW_PUBLIC_KEY_BYTES || peerRaw[0] !== 0x04) {
    throw new Error("Invalid peer ECDH P-256 uncompressed public key");
  }
  const peerPublicKey = await crypto.subtle.importKey(
    "raw",
    peerRaw,
    { name: "ECDH", namedCurve: "P-256" },
    false,
    [],
  );
  const sharedBits = await crypto.subtle.deriveBits(
    { name: "ECDH", public: peerPublicKey },
    ownPrivateKey,
    256,
  );
  let hkdfKey;
  try {
    hkdfKey = await crypto.subtle.importKey("raw", sharedBits, "HKDF", false, [
      "deriveBits",
      "deriveKey",
    ]);
  } finally {
    new Uint8Array(sharedBits).fill(0);
  }

  const salt = textEncoder.encode(requestId);
  const scope = `${fromDeviceId}:${toDeviceId}`;
  const [sasBits, keyBtoA, keyAtoB] = await Promise.all([
    crypto.subtle.deriveBits(
      {
        name: "HKDF",
        hash: "SHA-256",
        salt,
        info: textEncoder.encode(`codexhost-device-pair-sas-v1:${scope}`),
      },
      hkdfKey,
      32,
    ),
    crypto.subtle.deriveKey(
      {
        name: "HKDF",
        hash: "SHA-256",
        salt,
        info: textEncoder.encode(`codexhost-device-pair-b2a-v1:${scope}`),
      },
      hkdfKey,
      { name: "AES-GCM", length: 256 },
      false,
      ["encrypt", "decrypt"],
    ),
    crypto.subtle.deriveKey(
      {
        name: "HKDF",
        hash: "SHA-256",
        salt,
        info: textEncoder.encode(`codexhost-device-pair-a2b-v1:${scope}`),
      },
      hkdfKey,
      { name: "AES-GCM", length: 256 },
      false,
      ["encrypt", "decrypt"],
    ),
  ]);

  const sasNumber = new DataView(sasBits).getUint32(0, false) % 1_000_000;
  const sasPadded = String(sasNumber).padStart(6, "0");
  const sasCode = `${sasPadded.slice(0, 3)}-${sasPadded.slice(3, 6)}`;
  return { sasCode, keyBtoA, keyAtoB };
}

export async function encryptPeerShareEnvelope(key, payload, ctx) {
  const iv = crypto.getRandomValues(new Uint8Array(PAIR_AES_GCM_IV_BYTES));
  const plaintext = textEncoder.encode(JSON.stringify(payload));
  const ciphertext = new Uint8Array(
    await crypto.subtle.encrypt(
      {
        name: "AES-GCM",
        iv,
        additionalData: buildPairEnvelopeAad(ctx),
        tagLength: PAIR_AES_GCM_TAG_BYTES * 8,
      },
      key,
      plaintext,
    ),
  );
  const combined = new Uint8Array(iv.byteLength + ciphertext.byteLength);
  combined.set(iv, 0);
  combined.set(ciphertext, iv.byteLength);
  return base64UrlEncodeBytes(combined);
}

export async function decryptPeerShareEnvelope(key, ciphertextBase64Url, ctx) {
  const raw = base64UrlDecodeBytes(ciphertextBase64Url);
  if (raw.byteLength < PAIR_AES_GCM_IV_BYTES + PAIR_AES_GCM_TAG_BYTES) {
    throw new Error("Encrypted peer share envelope is truncated");
  }
  const iv = raw.subarray(0, PAIR_AES_GCM_IV_BYTES);
  const ciphertext = raw.subarray(PAIR_AES_GCM_IV_BYTES);
  const plaintext = await crypto.subtle.decrypt(
    {
      name: "AES-GCM",
      iv,
      additionalData: buildPairEnvelopeAad(ctx),
      tagLength: PAIR_AES_GCM_TAG_BYTES * 8,
    },
    key,
    ciphertext,
  );
  return JSON.parse(textDecoder.decode(new Uint8Array(plaintext)));
}
