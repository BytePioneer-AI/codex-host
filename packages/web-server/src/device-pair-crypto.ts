import { webcrypto } from "node:crypto";
import { remotePeerRelayV2ConfigSchema } from "@codexhost/shared-contracts";
import { z } from "zod";

const subtle = webcrypto.subtle;
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

const ECDH_P256_RAW_PUBLIC_KEY_BYTES = 65;
const AES_GCM_IV_BYTES = 12;
const AES_GCM_TAG_BYTES = 16;

export const pairPeerSharePayloadSchema = z.object({
  v: z.literal(1),
  origin: z.string().min(1).max(2048),
  token: z.string().min(1).max(2048),
  name: z.string().min(1).max(120),
  relayV2: remotePeerRelayV2ConfigSchema.optional(),
});
export type PairPeerSharePayload = z.infer<typeof pairPeerSharePayloadSchema>;

export interface EphemeralPairKeyPair {
  readonly privateKey: webcrypto.CryptoKey;
  readonly publicKeyBase64Url: string;
}

export interface DerivedPairSessionKeys {
  readonly sasCode: string;
  readonly keyBtoA: webcrypto.CryptoKey;
  readonly keyAtoB: webcrypto.CryptoKey;
}

export interface PairEnvelopeContext {
  readonly requestId: string;
  readonly fromDeviceId: string;
  readonly toDeviceId: string;
  readonly direction: "b2a" | "a2b";
}

function buildEnvelopeAad(ctx: PairEnvelopeContext): Uint8Array {
  return textEncoder.encode(
    `${ctx.requestId}:${ctx.fromDeviceId}:${ctx.toDeviceId}:${ctx.direction}`,
  );
}

/** Generate an ephemeral non-extractable ECDH P-256 key pair for one device pairing session. */
export async function generateEphemeralPairKeyPair(): Promise<EphemeralPairKeyPair> {
  const keyPair = await subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, false, [
    "deriveBits",
  ]);
  const rawPublic = await subtle.exportKey("raw", keyPair.publicKey);
  if (rawPublic.byteLength !== ECDH_P256_RAW_PUBLIC_KEY_BYTES) {
    throw new Error(`Unexpected ECDH P-256 raw public key length: ${rawPublic.byteLength}`);
  }
  return {
    privateKey: keyPair.privateKey,
    publicKeyBase64Url: Buffer.from(rawPublic).toString("base64url"),
  };
}

/** Derive the 6-digit SAS verification code and directional AES-256-GCM keys via ECDH + HKDF-SHA256. */
export async function derivePairSessionKeys(params: {
  ownPrivateKey: webcrypto.CryptoKey;
  peerPublicKeyBase64Url: string;
  requestId: string;
  fromDeviceId: string;
  toDeviceId: string;
}): Promise<DerivedPairSessionKeys> {
  const peerRaw = Buffer.from(params.peerPublicKeyBase64Url, "base64url");
  if (peerRaw.byteLength !== ECDH_P256_RAW_PUBLIC_KEY_BYTES || peerRaw[0] !== 0x04) {
    throw new Error("Invalid peer ECDH P-256 uncompressed public key");
  }

  const peerPublicKey = await subtle.importKey(
    "raw",
    peerRaw,
    { name: "ECDH", namedCurve: "P-256" },
    false,
    [],
  );

  const sharedBits = await subtle.deriveBits(
    { name: "ECDH", public: peerPublicKey },
    params.ownPrivateKey,
    256,
  );

  let hkdfKey: webcrypto.CryptoKey;
  try {
    hkdfKey = await subtle.importKey("raw", sharedBits, "HKDF", false, ["deriveBits", "deriveKey"]);
  } finally {
    new Uint8Array(sharedBits).fill(0);
  }

  const salt = textEncoder.encode(params.requestId);
  const scope = `${params.fromDeviceId}:${params.toDeviceId}`;

  const [sasBits, keyBtoA, keyAtoB] = await Promise.all([
    subtle.deriveBits(
      {
        name: "HKDF",
        hash: "SHA-256",
        salt,
        info: textEncoder.encode(`codexhost-device-pair-sas-v1:${scope}`),
      },
      hkdfKey,
      32,
    ),
    subtle.deriveKey(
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
    subtle.deriveKey(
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

/** Encrypt a `PeerShare` payload into `base64url(iv12 || ciphertextAndTag)` bound to session AAD. */
export async function encryptPeerShareEnvelope(
  key: webcrypto.CryptoKey,
  payload: PairPeerSharePayload,
  ctx: PairEnvelopeContext,
): Promise<string> {
  const validated = pairPeerSharePayloadSchema.parse(payload);
  const iv = webcrypto.getRandomValues(new Uint8Array(AES_GCM_IV_BYTES));
  const plaintext = textEncoder.encode(JSON.stringify(validated));
  const ciphertext = await subtle.encrypt(
    {
      name: "AES-GCM",
      iv,
      additionalData: buildEnvelopeAad(ctx),
      tagLength: AES_GCM_TAG_BYTES * 8,
    },
    key,
    plaintext,
  );
  return Buffer.concat([Buffer.from(iv), Buffer.from(ciphertext)]).toString("base64url");
}

/** Decrypt and validate a `PeerShare` envelope with strict AAD and schema verification. */
export async function decryptPeerShareEnvelope(
  key: webcrypto.CryptoKey,
  ciphertextBase64Url: string,
  ctx: PairEnvelopeContext,
): Promise<PairPeerSharePayload> {
  const raw = Buffer.from(ciphertextBase64Url, "base64url");
  if (raw.byteLength < AES_GCM_IV_BYTES + AES_GCM_TAG_BYTES) {
    throw new Error("Encrypted peer share envelope is truncated");
  }
  const iv = raw.subarray(0, AES_GCM_IV_BYTES);
  const ciphertext = raw.subarray(AES_GCM_IV_BYTES);
  const plaintext = await subtle.decrypt(
    {
      name: "AES-GCM",
      iv,
      additionalData: buildEnvelopeAad(ctx),
      tagLength: AES_GCM_TAG_BYTES * 8,
    },
    key,
    ciphertext,
  );
  return pairPeerSharePayloadSchema.parse(JSON.parse(textDecoder.decode(plaintext)));
}
