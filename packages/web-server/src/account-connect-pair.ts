import {
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  sign,
  verify,
  type JsonWebKey as CryptoJsonWebKey,
  type KeyObject,
} from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { dirname } from "node:path";
import type { RemotePeerRelayV2Config } from "@codexhost/shared-contracts";
import { z } from "zod";
import type { LocalShareInfo } from "./account-device-pairing-helpers.ts";
import {
  derivePairSessionKeys,
  encryptPeerShareEnvelope,
  generateEphemeralPairKeyPair,
  type PairPeerSharePayload,
} from "./device-pair-crypto.ts";
import { isOfficialRelayV2Config } from "./peer-host-store.ts";
import type { DataDir } from "./store.ts";

export const ACCOUNT_CONNECT_TICKET_AUD = "codexhost-device-connect";
export const ACCOUNT_CONNECT_PAIR_TRANSCRIPT_PREFIX = "codexhost-account-connect-pair-v1";
export const ACCOUNT_CONNECT_IDENTITY_FILENAME = "account-connect-identity.pem";
export const ACCOUNT_CONNECT_PAIR_HTTP_PATH = "/api/account-connect-pair";

const JTI_REPLAY_TTL_MS = 120_000;
const MAX_JTI_CACHE_ENTRIES = 10_000;
const JWKS_CACHE_TTL_MS = 3_600_000;
const JWKS_REFRESH_COOLDOWN_MS = 5_000;
const JWKS_FETCH_TIMEOUT_MS = 8_000;
const MAX_HTTP_BODY_BYTES = 32 * 1024;
const REQUEST_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/u;
const ED25519_PUBKEY_RE = /^[A-Za-z0-9_-]{43}$/u;
const ED25519_SIG_RE = /^[A-Za-z0-9_-]{86}$/u;

export interface AccountConnectIdentity {
  readonly privateKey: KeyObject;
  readonly publicKey: KeyObject;
  readonly publicKeyBase64Url: string;
}

export interface AccountConnectTranscriptFields {
  readonly requestId: string;
  readonly toDeviceId: string;
  readonly fromDeviceId: string;
  readonly clientPubKey: string;
  readonly serverPubKey: string;
  readonly ciphertext: string;
}

export const accountConnectPairRequestSchema = z.object({
  v: z.literal(1),
  requestId: z.string().regex(REQUEST_ID_RE),
  ticket: z.string().min(16).max(4096),
  fromDeviceId: z
    .string()
    .trim()
    .min(1)
    .max(128)
    .refine((val) => !/[\r\n]/u.test(val), "Invalid fromDeviceId"),
  clientPubKey: z.string().min(40).max(256),
  clientName: z.string().trim().max(120).optional(),
  clientPlatform: z.string().trim().max(64).optional(),
});

export type AccountConnectPairRequest = z.infer<typeof accountConnectPairRequestSchema>;

export interface AccountConnectPairOkResponse {
  readonly v: 1;
  readonly ok: true;
  readonly requestId: string;
  readonly toDeviceId: string;
  readonly serverPubKey: string;
  readonly ciphertext: string;
  readonly hostSignature: string;
}

export interface AccountConnectPairErrorResponse {
  readonly v: 1;
  readonly ok: false;
  readonly requestId: string;
  readonly code: string;
  readonly error: string;
}

export type AccountConnectPairResponse =
  AccountConnectPairOkResponse | AccountConnectPairErrorResponse;

export interface AccountConnectPairOutcome {
  readonly status: number;
  readonly response: AccountConnectPairResponse;
}

export type AccountConnectPairHandler = (rawPayload: unknown) => Promise<AccountConnectPairOutcome>;

/** Load or generate the persistent Ed25519 identity key pair used to sign direct-connect replies. */
export function loadOrCreateAccountConnectIdentity(data: DataDir): AccountConnectIdentity {
  const file = data.path(ACCOUNT_CONNECT_IDENTITY_FILENAME);
  if (!existsSync(file)) {
    mkdirSync(dirname(file), { recursive: true });
    const { privateKey } = generateKeyPairSync("ed25519");
    try {
      writeFileSync(file, privateKey.export({ format: "pem", type: "pkcs8" }), {
        mode: 0o600,
        flag: "wx",
      });
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== "EEXIST") throw error;
    }
  }
  const privateKey = createPrivateKey(readFileSync(file));
  const publicKey = createPublicKey(privateKey);
  const jwk = publicKey.export({ format: "jwk" }) as { x?: unknown };
  if (typeof jwk.x !== "string" || !ED25519_PUBKEY_RE.test(jwk.x)) {
    throw new Error("Invalid Ed25519 account-connect identity key");
  }
  return { privateKey, publicKey, publicKeyBase64Url: jwk.x };
}

/** Exact UTF-8 transcript bytes signed by the desktop's persistent Ed25519 key. */
export function buildAccountConnectTranscript(fields: AccountConnectTranscriptFields): Buffer {
  return Buffer.from(
    [
      ACCOUNT_CONNECT_PAIR_TRANSCRIPT_PREFIX,
      fields.requestId,
      fields.toDeviceId,
      fields.fromDeviceId,
      fields.clientPubKey,
      fields.serverPubKey,
      fields.ciphertext,
    ].join("\n"),
    "utf8",
  );
}

/** Sign the account-connect transcript with the desktop's persistent Ed25519 private key. */
export function signAccountConnectTranscript(
  privateKey: KeyObject,
  fields: AccountConnectTranscriptFields,
): string {
  return sign(null, buildAccountConnectTranscript(fields), privateKey).toString("base64url");
}

/** Verify `hostSignature` against the directory's raw 32-byte base64url Ed25519 `hostPublicKey`. */
export function verifyAccountConnectTranscript(
  hostPublicKeyBase64Url: string,
  signatureBase64Url: string,
  fields: AccountConnectTranscriptFields,
): boolean {
  if (!ED25519_PUBKEY_RE.test(hostPublicKeyBase64Url) || !ED25519_SIG_RE.test(signatureBase64Url)) {
    return false;
  }
  try {
    const publicKey = createPublicKey({
      key: { kty: "OKP", crv: "Ed25519", x: hostPublicKeyBase64Url },
      format: "jwk",
    });
    const sigBytes = Buffer.from(signatureBase64Url, "base64url");
    if (sigBytes.byteLength !== 64) return false;
    return verify(null, buildAccountConnectTranscript(fields), publicKey, sigBytes);
  } catch {
    return false;
  }
}

interface VerifiedConnectTicketClaims {
  readonly iss: string;
  readonly aud: string;
  readonly sub: string;
  readonly sid?: string | undefined;
  readonly fromDid: string;
  readonly toDid: string;
  readonly jti: string;
  readonly iat: number;
  readonly exp: number;
}

function decodeJwtPart(segment: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(Buffer.from(segment, "base64url").toString("utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

export class AccountConnectJwksCache {
  private readonly keysByKid = new Map<string, KeyObject>();
  private fetchedAtMs = 0;
  private lastAttemptAtMs = 0;
  private inflight: Promise<void> | undefined;

  constructor(
    private readonly jwksUrl: string,
    private readonly fetchImpl: typeof fetch = globalThis.fetch,
    private readonly now: () => number = () => Date.now(),
  ) {}

  async getPublicKey(kid: string): Promise<KeyObject | null> {
    const nowMs = this.now();
    const expired = this.fetchedAtMs === 0 || nowMs - this.fetchedAtMs >= JWKS_CACHE_TTL_MS;
    if (!expired) {
      const cached = this.keysByKid.get(kid);
      if (cached) return cached;
    }

    const canRefresh =
      this.fetchedAtMs === 0 || nowMs - this.lastAttemptAtMs >= JWKS_REFRESH_COOLDOWN_MS;
    if (canRefresh || expired) {
      await this.refresh();
    }
    return this.keysByKid.get(kid) ?? null;
  }

  private async refresh(): Promise<void> {
    if (this.inflight) return this.inflight;
    const run = (async () => {
      this.lastAttemptAtMs = this.now();
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), JWKS_FETCH_TIMEOUT_MS);
      timer.unref();
      try {
        const res = await this.fetchImpl(this.jwksUrl, {
          method: "GET",
          signal: controller.signal,
        });
        if (!res.ok) return;
        const body = (await res.json()) as { keys?: unknown };
        if (!Array.isArray(body?.keys)) return;
        const next = new Map<string, KeyObject>();
        for (const rawJwk of body.keys) {
          if (!rawJwk || typeof rawJwk !== "object") continue;
          const jwk = rawJwk as CryptoJsonWebKey & { kid?: unknown; crv?: unknown; x?: unknown };
          if (
            jwk.kty !== "OKP" ||
            jwk.crv !== "Ed25519" ||
            typeof jwk.kid !== "string" ||
            !jwk.kid ||
            typeof jwk.x !== "string"
          ) {
            continue;
          }
          try {
            const key = createPublicKey({
              key: { kty: "OKP", crv: "Ed25519", x: jwk.x },
              format: "jwk",
            });
            next.set(jwk.kid, key);
          } catch {
            // Skip malformed JWK entry.
          }
        }
        if (next.size > 0) {
          this.keysByKid.clear();
          for (const [k, v] of next) this.keysByKid.set(k, v);
          this.fetchedAtMs = this.now();
        }
      } catch {
        // Retain existing cache if JWKS refresh fails transiently.
      } finally {
        clearTimeout(timer);
      }
    })().finally(() => {
      if (this.inflight === run) this.inflight = undefined;
    });
    this.inflight = run;
    return run;
  }
}

export interface AccountConnectPairHandlerOptions {
  readonly accountServiceUrl: string;
  readonly localDeviceId: string;
  readonly identity: AccountConnectIdentity;
  readonly getLocalAccountUserId: () => string | undefined;
  readonly isAutoPairEnabled?: (() => boolean) | undefined;
  readonly resolveSelfShare: () => Promise<LocalShareInfo>;
  readonly fetchImpl?: typeof fetch | undefined;
  readonly now?: (() => number) | undefined;
}

function normalizeShareRelayV2(
  relayV2: RemotePeerRelayV2Config | undefined,
): RemotePeerRelayV2Config | undefined {
  if (!relayV2) return undefined;
  const trustDomain: "official" | "self-hosted" =
    relayV2.trustDomain === "self-hosted"
      ? "self-hosted"
      : isOfficialRelayV2Config(relayV2)
        ? "official"
        : "self-hosted";
  return {
    relayUrl: relayV2.relayUrl,
    hostId: relayV2.hostId,
    ...(relayV2.pin !== undefined ? { pin: relayV2.pin } : {}),
    trustDomain,
  };
}

function makeErrorOutcome(
  status: number,
  requestId: string,
  code: string,
  error: string,
): AccountConnectPairOutcome {
  return {
    status,
    response: { v: 1, ok: false, requestId, code, error },
  };
}

/**
 * Unified same-account direct-connect verifier shared by Relay v2 (`0x07`/`0x08`/`0x09`)
 * and LAN/Tailscale HTTP (`POST /api/account-connect-pair`).
 */
export function createAccountConnectPairHandler(
  options: AccountConnectPairHandlerOptions,
): AccountConnectPairHandler {
  const issuer = options.accountServiceUrl.replace(/\/+$/u, "");
  const now = options.now ?? (() => Date.now());
  const jwksCache = new AccountConnectJwksCache(
    `${issuer}/.well-known/jwks.json`,
    options.fetchImpl ?? globalThis.fetch,
    now,
  );
  const usedJtis = new Map<string, number>();

  const pruneUsedJtis = (nowMs: number): void => {
    for (const [jti, expMs] of usedJtis) {
      if (nowMs >= expMs) usedJtis.delete(jti);
    }
    if (usedJtis.size > MAX_JTI_CACHE_ENTRIES) {
      const overflow = usedJtis.size - MAX_JTI_CACHE_ENTRIES;
      let removed = 0;
      for (const jti of usedJtis.keys()) {
        usedJtis.delete(jti);
        removed += 1;
        if (removed >= overflow) break;
      }
    }
  };

  const verifyTicket = async (
    ticket: string,
    nowMs: number,
  ): Promise<VerifiedConnectTicketClaims | null> => {
    const parts = ticket.split(".");
    if (parts.length !== 3) return null;
    const [headerB64, payloadB64, sigB64] = parts;
    if (!headerB64 || !payloadB64 || !sigB64) return null;

    const header = decodeJwtPart(headerB64);
    const claims = decodeJwtPart(payloadB64);
    if (!header || !claims) return null;
    if (header.alg !== "EdDSA" || typeof header.kid !== "string" || !header.kid) {
      return null;
    }

    const publicKey = await jwksCache.getPublicKey(header.kid);
    if (!publicKey) return null;

    let sigBytes: Buffer;
    try {
      sigBytes = Buffer.from(sigB64, "base64url");
    } catch {
      return null;
    }
    if (sigBytes.byteLength !== 64) return null;

    const verified = verify(
      null,
      Buffer.from(`${headerB64}.${payloadB64}`, "utf8"),
      publicKey,
      sigBytes,
    );
    if (!verified) return null;

    const nowSec = Math.floor(nowMs / 1000);
    if (typeof claims.exp !== "number" || !Number.isFinite(claims.exp) || nowSec >= claims.exp) {
      return null;
    }
    if (typeof claims.nbf === "number" && nowSec < claims.nbf) return null;
    if (typeof claims.iat !== "number" || !Number.isFinite(claims.iat)) return null;
    if (claims.iss !== issuer) return null;
    if (claims.aud !== ACCOUNT_CONNECT_TICKET_AUD) return null;
    if (
      typeof claims.sub !== "string" ||
      !claims.sub ||
      typeof claims.fromDid !== "string" ||
      !claims.fromDid ||
      typeof claims.toDid !== "string" ||
      !claims.toDid ||
      typeof claims.jti !== "string" ||
      claims.jti.length < 8 ||
      claims.jti.length > 128
    ) {
      return null;
    }

    return {
      iss: claims.iss,
      aud: claims.aud,
      sub: claims.sub,
      ...(typeof claims.sid === "string" ? { sid: claims.sid } : {}),
      fromDid: claims.fromDid,
      toDid: claims.toDid,
      jti: claims.jti,
      iat: claims.iat,
      exp: claims.exp,
    };
  };

  return async function handleAccountConnectPair(
    rawPayload: unknown,
  ): Promise<AccountConnectPairOutcome> {
    const rawRequestId =
      rawPayload &&
      typeof rawPayload === "object" &&
      typeof (rawPayload as { requestId?: unknown }).requestId === "string"
        ? (rawPayload as { requestId: string }).requestId.slice(0, 128)
        : "";

    const parsed = accountConnectPairRequestSchema.safeParse(rawPayload);
    if (!parsed.success) {
      return makeErrorOutcome(400, rawRequestId, "invalid_request", "Invalid pair request payload");
    }
    const req = parsed.data;

    const localUserId = options.getLocalAccountUserId()?.trim();
    if (!localUserId) {
      return makeErrorOutcome(
        403,
        req.requestId,
        "signed_out",
        "Host is not signed into an account",
      );
    }
    if (options.isAutoPairEnabled && !options.isAutoPairEnabled()) {
      return makeErrorOutcome(
        403,
        req.requestId,
        "rejected",
        "Same-account auto-connect is disabled on this computer",
      );
    }

    const nowMs = now();
    const claims = await verifyTicket(req.ticket, nowMs);
    if (!claims) {
      return makeErrorOutcome(
        401,
        req.requestId,
        "invalid_ticket",
        "Connect ticket is invalid or expired",
      );
    }
    if (claims.sub !== localUserId) {
      return makeErrorOutcome(
        403,
        req.requestId,
        "account_mismatch",
        "Connect ticket belongs to a different account",
      );
    }
    if (claims.toDid !== options.localDeviceId || claims.fromDid !== req.fromDeviceId) {
      return makeErrorOutcome(
        403,
        req.requestId,
        "device_mismatch",
        "Connect ticket device binding mismatch",
      );
    }

    pruneUsedJtis(nowMs);
    if (usedJtis.has(claims.jti)) {
      return makeErrorOutcome(409, req.requestId, "replay", "Connect ticket has already been used");
    }
    usedJtis.set(claims.jti, Math.max(nowMs + JTI_REPLAY_TTL_MS, claims.exp * 1000 + 60_000));

    let selfShare: LocalShareInfo;
    try {
      selfShare = await options.resolveSelfShare();
    } catch (error) {
      return makeErrorOutcome(
        503,
        req.requestId,
        "share_unavailable",
        error instanceof Error ? error.message : "Share unavailable",
      );
    }
    if ("error" in selfShare) {
      return makeErrorOutcome(503, req.requestId, "share_unavailable", selfShare.error);
    }

    const normalizedRelayV2 = normalizeShareRelayV2(selfShare.relayV2);
    const payload: PairPeerSharePayload = {
      v: 1,
      origin: selfShare.origin,
      token: selfShare.token,
      name: selfShare.name,
      ...(normalizedRelayV2 !== undefined ? { relayV2: normalizedRelayV2 } : {}),
    };

    try {
      const { privateKey, publicKeyBase64Url: serverPubKey } = await generateEphemeralPairKeyPair();
      const { keyBtoA } = await derivePairSessionKeys({
        ownPrivateKey: privateKey,
        peerPublicKeyBase64Url: req.clientPubKey,
        requestId: req.requestId,
        fromDeviceId: req.fromDeviceId,
        toDeviceId: options.localDeviceId,
      });
      const ciphertext = await encryptPeerShareEnvelope(keyBtoA, payload, {
        requestId: req.requestId,
        fromDeviceId: req.fromDeviceId,
        toDeviceId: options.localDeviceId,
        direction: "b2a",
      });
      const hostSignature = signAccountConnectTranscript(options.identity.privateKey, {
        requestId: req.requestId,
        toDeviceId: options.localDeviceId,
        fromDeviceId: req.fromDeviceId,
        clientPubKey: req.clientPubKey,
        serverPubKey,
        ciphertext,
      });
      return {
        status: 200,
        response: {
          v: 1,
          ok: true,
          requestId: req.requestId,
          toDeviceId: options.localDeviceId,
          serverPubKey,
          ciphertext,
          hostSignature,
        },
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : "Failed to encrypt share payload";
      const isBadKey = message.includes("ECDH") || message.includes("public key");
      return makeErrorOutcome(
        isBadKey ? 400 : 500,
        req.requestId,
        isBadKey ? "invalid_request" : "internal_error",
        message,
      );
    }
  };
}

function buildCorsHeaders(request: IncomingMessage): Record<string, string> {
  const origin = typeof request.headers.origin === "string" ? request.headers.origin.trim() : "";
  const headers: Record<string, string> = {
    "access-control-allow-origin": origin || "*",
    vary: "Origin",
  };
  if (request.headers["access-control-request-private-network"] === "true") {
    headers["access-control-allow-private-network"] = "true";
  }
  return headers;
}

/** HTTP handler for `POST /api/account-connect-pair` (LAN / Tailscale direct connect). */
export async function serveAccountConnectPairHttp(
  request: IncomingMessage,
  response: ServerResponse,
  handler: AccountConnectPairHandler,
): Promise<void> {
  const cors = buildCorsHeaders(request);

  if (request.method === "OPTIONS") {
    response
      .writeHead(204, {
        ...cors,
        "access-control-allow-methods": "POST, OPTIONS",
        "access-control-allow-headers": "Content-Type",
        "access-control-max-age": "600",
        "cache-control": "no-store",
      })
      .end();
    return;
  }

  const sendJson = (status: number, body: AccountConnectPairResponse): void => {
    if (response.destroyed || response.writableEnded || response.headersSent) return;
    response
      .writeHead(status, {
        ...cors,
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
      })
      .end(JSON.stringify(body));
  };

  if (request.method !== "POST") {
    sendJson(405, {
      v: 1,
      ok: false,
      requestId: "",
      code: "method_not_allowed",
      error: "Method not allowed",
    });
    return;
  }

  if (Number(request.headers["content-length"]) > MAX_HTTP_BODY_BYTES) {
    sendJson(413, {
      v: 1,
      ok: false,
      requestId: "",
      code: "payload_too_large",
      error: "Request body too large",
    });
    request.resume();
    return;
  }

  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    const buf = chunk as Buffer;
    size += buf.length;
    if (size > MAX_HTTP_BODY_BYTES) {
      sendJson(413, {
        v: 1,
        ok: false,
        requestId: "",
        code: "payload_too_large",
        error: "Request body too large",
      });
      request.resume();
      return;
    }
    chunks.push(buf);
  }

  let parsedBody: unknown;
  try {
    parsedBody = JSON.parse(Buffer.concat(chunks, size).toString("utf8"));
  } catch {
    sendJson(400, {
      v: 1,
      ok: false,
      requestId: "",
      code: "invalid_request",
      error: "Invalid JSON request body",
    });
    return;
  }

  const outcome = await handler(parsedBody);
  sendJson(outcome.status, outcome.response);
}
