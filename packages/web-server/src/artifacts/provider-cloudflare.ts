/**
 * BYO Cloudflare Workers Static Assets Direct Upload provider.
 *
 * Strictly follows Cloudflare's Static Assets Direct Upload contract:
 * - Manifest path keys MUST begin with `/` (e.g. `/index.html`)
 * - Asset hashes MUST be 32 lowercase hex characters (`sha256(base64 + ext).slice(0, 32)`)
 * - Upload flow: assets-upload-session -> base64 asset bucket upload(s) -> static-assets Worker deploy
 * - V1 supports `accessMode: "public"` only (no access-code gate or TTL expiry)
 */
import { createHash, randomBytes } from "node:crypto";
import { extname } from "node:path";
import {
  ARTIFACT_ERROR_CODES,
  type ArtifactShareAccessMode,
  type ArtifactShareTtlDays,
} from "@codexhost/shared-contracts";
import { z } from "zod";
import { RpcError } from "../transport.ts";
import type { PackedArtifactBundle, PackedShareFile } from "./bundle-pack.ts";
import type { CloudflareCredentials } from "./sharing-credentials.ts";

export const DEFAULT_CLOUDFLARE_API_BASE_URL = "https://api.cloudflare.com/client/v4";
const SCRIPT_ID_ALPHABET = "23456789abcdefghjkmnpqrstuvwxyz";
const SCRIPT_ID_LENGTH = 10;

const cloudflareSubdomainResponseSchema = z.object({
  success: z.boolean(),
  result: z.object({ subdomain: z.string().min(1) }).optional(),
  errors: z.array(z.object({ message: z.string().optional() })).optional(),
});

const cloudflareUploadSessionResponseSchema = z.object({
  success: z.boolean(),
  result: z
    .object({
      jwt: z.string().min(1),
      buckets: z.array(z.array(z.string().min(1))).optional(),
    })
    .optional(),
  errors: z.array(z.object({ message: z.string().optional() })).optional(),
});

const cloudflareAssetUploadResponseSchema = z.object({
  success: z.boolean(),
  result: z
    .object({
      jwt: z.string().min(1).optional(),
    })
    .nullable()
    .optional(),
  errors: z.array(z.object({ message: z.string().optional() })).optional(),
});

const cloudflareSimpleResponseSchema = z.object({
  success: z.boolean(),
  errors: z.array(z.object({ message: z.string().optional() })).optional(),
});

export interface CloudflareManifestEntry {
  readonly hash: string;
  readonly size: number;
}

export interface CloudflareShareCallContext {
  readonly credentials: CloudflareCredentials;
  readonly apiBaseUrl?: string | undefined;
  readonly fetchImpl?: typeof fetch | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly onSubdomainDiscovered?: ((subdomain: string) => void) | undefined;
}

export interface CloudflareShareResult {
  readonly remoteRef: string;
  readonly shareUrl: string;
  readonly subdomain: string;
}

/**
 * Computes Cloudflare's 32-char lowercase hex asset hash (`sha256(base64 + ext).slice(0, 32)`).
 * Cloudflare Direct Upload rejects 64-char SHA-256 digests and requires 2-32 even-length hex.
 */
export function computeCloudflareAssetHash(bytes: Buffer, relPath: string): string {
  const ext = extname(relPath).replace(/^\./u, "").toLowerCase();
  const base64 = bytes.toString("base64");
  return createHash("sha256")
    .update(base64 + ext)
    .digest("hex")
    .slice(0, 32);
}

/** Build a Direct Upload manifest with `/`-prefixed keys and 32-char lowercase hex hashes. */
export function buildCloudflareAssetsManifest(files: readonly PackedShareFile[]): {
  readonly manifest: Record<string, CloudflareManifestEntry>;
  readonly filesByHash: ReadonlyMap<string, PackedShareFile>;
} {
  const manifest: Record<string, CloudflareManifestEntry> = {};
  const filesByHash = new Map<string, PackedShareFile>();
  for (const file of files) {
    const cleanPath = file.path.replace(/^\/+/u, "");
    const manifestKey = `/${cleanPath}`;
    const hash = computeCloudflareAssetHash(file.bytes, cleanPath);
    manifest[manifestKey] = { hash, size: file.bytes.byteLength };
    filesByHash.set(hash, file);
  }
  return { manifest, filesByHash };
}

export function generateCloudflareScriptName(): string {
  const maxUnbiased = Math.floor(256 / SCRIPT_ID_ALPHABET.length) * SCRIPT_ID_ALPHABET.length;
  let suffix = "";
  while (suffix.length < SCRIPT_ID_LENGTH) {
    const bytes = randomBytes(SCRIPT_ID_LENGTH * 2);
    for (let i = 0; i < bytes.length && suffix.length < SCRIPT_ID_LENGTH; i += 1) {
      const b = bytes[i]!;
      if (b < maxUnbiased) {
        suffix += SCRIPT_ID_ALPHABET[b % SCRIPT_ID_ALPHABET.length]!;
      }
    }
  }
  return `chost-art-${suffix}`;
}

export function assertCloudflareV1Options(params: {
  readonly accessMode?: ArtifactShareAccessMode | undefined;
  readonly accessCode?: string | undefined;
  readonly resetAccessCode?: boolean | undefined;
  readonly ttlDays?: ArtifactShareTtlDays | undefined;
  readonly customSubdomain?: string | null | undefined;
  readonly customPath?: string | null | undefined;
}): void {
  if (
    params.accessMode === "code" ||
    params.resetAccessCode === true ||
    (typeof params.accessCode === "string" && params.accessCode.trim().length > 0)
  ) {
    throw new RpcError(
      ARTIFACT_ERROR_CODES.SHARE_UNSUPPORTED_OPTION,
      "Cloudflare BYO sharing only supports public access in V1.",
    );
  }
  if (params.ttlDays !== undefined) {
    throw new RpcError(
      ARTIFACT_ERROR_CODES.SHARE_UNSUPPORTED_OPTION,
      "Cloudflare BYO sharing does not support automatic expiration in V1.",
    );
  }
  if (
    (typeof params.customSubdomain === "string" && params.customSubdomain.trim().length > 0) ||
    (typeof params.customPath === "string" && params.customPath.trim().length > 0)
  ) {
    throw new RpcError(
      ARTIFACT_ERROR_CODES.SHARE_UNSUPPORTED_OPTION,
      "Cloudflare BYO sharing does not support custom subdomains or custom paths.",
    );
  }
}

function resolveApiBase(override?: string): string {
  return (override?.trim() || DEFAULT_CLOUDFLARE_API_BASE_URL).replace(/\/+$/u, "");
}

function formatCfErrors(
  errors: readonly { readonly message?: string | undefined }[] | undefined,
  status: number,
): string {
  const first = errors?.find((e) => typeof e.message === "string" && e.message.length > 0)?.message;
  return first ? `${first} (HTTP ${String(status)})` : `HTTP ${String(status)}`;
}

async function resolveWorkersSubdomain(
  ctx: CloudflareShareCallContext,
  apiBase: string,
  fetchImpl: typeof fetch,
): Promise<string> {
  if (ctx.credentials.subdomain && ctx.credentials.subdomain.trim().length > 0) {
    return ctx.credentials.subdomain.trim();
  }
  const accountId = encodeURIComponent(ctx.credentials.accountId);
  const response = await fetchImpl(`${apiBase}/accounts/${accountId}/workers/subdomain`, {
    method: "GET",
    headers: {
      authorization: `Bearer ${ctx.credentials.apiToken}`,
    },
    ...(ctx.signal ? { signal: ctx.signal } : {}),
  });
  let raw: unknown;
  try {
    raw = await response.json();
  } catch {
    throw new RpcError(
      ARTIFACT_ERROR_CODES.SHARE_PROVIDER_ERROR,
      `Failed to resolve Cloudflare workers.dev subdomain (HTTP ${String(response.status)}).`,
      { status: response.status },
    );
  }
  const parsed = cloudflareSubdomainResponseSchema.safeParse(raw);
  if (!response.ok || !parsed.success || !parsed.data.success || !parsed.data.result?.subdomain) {
    throw new RpcError(
      ARTIFACT_ERROR_CODES.SHARE_PROVIDER_ERROR,
      `Failed to resolve Cloudflare workers.dev subdomain: ${formatCfErrors(parsed.success ? parsed.data.errors : undefined, response.status)}`,
      { status: response.status },
    );
  }
  const subdomain = parsed.data.result.subdomain.trim().toLowerCase();
  ctx.onSubdomainDiscovered?.(subdomain);
  return subdomain;
}

export async function deployCloudflareShare(
  ctx: CloudflareShareCallContext,
  params: {
    readonly bundle: PackedArtifactBundle;
    readonly existingRemoteRef?: string | undefined;
    readonly accessMode?: ArtifactShareAccessMode | undefined;
    readonly resetAccessCode?: boolean | undefined;
    readonly ttlDays?: ArtifactShareTtlDays | undefined;
  },
): Promise<CloudflareShareResult> {
  assertCloudflareV1Options({
    accessMode: params.accessMode,
    resetAccessCode: params.resetAccessCode,
    ttlDays: params.ttlDays,
  });

  const apiBase = resolveApiBase(ctx.apiBaseUrl);
  const fetchImpl = ctx.fetchImpl ?? globalThis.fetch;
  const accountId = encodeURIComponent(ctx.credentials.accountId);
  const scriptName = params.existingRemoteRef?.trim() || generateCloudflareScriptName();
  const encodedScript = encodeURIComponent(scriptName);

  const subdomain = await resolveWorkersSubdomain(ctx, apiBase, fetchImpl);
  const { manifest, filesByHash } = buildCloudflareAssetsManifest(params.bundle.files);

  // 1. Create Direct Upload session
  const sessionRes = await fetchImpl(
    `${apiBase}/accounts/${accountId}/workers/scripts/${encodedScript}/assets-upload-session`,
    {
      method: "POST",
      headers: {
        authorization: `Bearer ${ctx.credentials.apiToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ manifest }),
      ...(ctx.signal ? { signal: ctx.signal } : {}),
    },
  );

  const sessionParsed = cloudflareUploadSessionResponseSchema.safeParse(
    await sessionRes.json().catch(() => null),
  );
  if (
    !sessionRes.ok ||
    !sessionParsed.success ||
    !sessionParsed.data.success ||
    !sessionParsed.data.result
  ) {
    throw new RpcError(
      ARTIFACT_ERROR_CODES.SHARE_PROVIDER_ERROR,
      `Cloudflare assets upload session failed: ${formatCfErrors(sessionParsed.success ? sessionParsed.data.errors : undefined, sessionRes.status)}`,
      { status: sessionRes.status },
    );
  }

  let completionJwt = sessionParsed.data.result.jwt;
  const uploadJwt = sessionParsed.data.result.jwt;
  const buckets = sessionParsed.data.result.buckets ?? [];

  // 2. Upload missing asset buckets in base64 multipart form-data
  for (const bucketHashes of buckets) {
    if (bucketHashes.length === 0) continue;
    const formData = new FormData();
    for (const hash of bucketHashes) {
      const file = filesByHash.get(hash);
      if (!file) {
        throw new RpcError(
          ARTIFACT_ERROR_CODES.SHARE_PROVIDER_ERROR,
          `Cloudflare requested unknown asset hash ${hash}.`,
        );
      }
      const partBlob = new Blob([file.bytes.toString("base64")], {
        type: file.mediaType || "application/octet-stream",
      });
      formData.append(hash, partBlob, hash);
    }

    const uploadRes = await fetchImpl(
      `${apiBase}/accounts/${accountId}/workers/assets/upload?base64=true`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${uploadJwt}`,
        },
        body: formData,
        ...(ctx.signal ? { signal: ctx.signal } : {}),
      },
    );

    const uploadParsed = cloudflareAssetUploadResponseSchema.safeParse(
      await uploadRes.json().catch(() => null),
    );
    if (!uploadRes.ok || !uploadParsed.success || !uploadParsed.data.success) {
      throw new RpcError(
        ARTIFACT_ERROR_CODES.SHARE_PROVIDER_ERROR,
        `Cloudflare asset bucket upload failed: ${formatCfErrors(uploadParsed.success ? uploadParsed.data.errors : undefined, uploadRes.status)}`,
        { status: uploadRes.status },
      );
    }
    if (uploadParsed.data.result?.jwt) {
      completionJwt = uploadParsed.data.result.jwt;
    }
  }

  // 3. Deploy/update static-assets Worker script using completion JWT
  const deployForm = new FormData();
  const metadata = {
    compatibility_date: "2026-01-01",
    assets: {
      jwt: completionJwt,
      config: {
        html_handling: "auto-trailing-slash",
        not_found_handling: "none",
      },
    },
  };
  deployForm.append(
    "metadata",
    new Blob([JSON.stringify(metadata)], { type: "application/json" }),
    "metadata.json",
  );

  const deployRes = await fetchImpl(
    `${apiBase}/accounts/${accountId}/workers/scripts/${encodedScript}`,
    {
      method: "PUT",
      headers: {
        authorization: `Bearer ${ctx.credentials.apiToken}`,
      },
      body: deployForm,
      ...(ctx.signal ? { signal: ctx.signal } : {}),
    },
  );
  const deployParsed = cloudflareSimpleResponseSchema.safeParse(
    await deployRes.json().catch(() => null),
  );
  if (!deployRes.ok || !deployParsed.success || !deployParsed.data.success) {
    throw new RpcError(
      ARTIFACT_ERROR_CODES.SHARE_PROVIDER_ERROR,
      `Cloudflare Worker deployment failed: ${formatCfErrors(deployParsed.success ? deployParsed.data.errors : undefined, deployRes.status)}`,
      { status: deployRes.status },
    );
  }

  // 4. Enable workers.dev subdomain route for the script
  const enableRes = await fetchImpl(
    `${apiBase}/accounts/${accountId}/workers/scripts/${encodedScript}/subdomain`,
    {
      method: "POST",
      headers: {
        authorization: `Bearer ${ctx.credentials.apiToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ enabled: true }),
      ...(ctx.signal ? { signal: ctx.signal } : {}),
    },
  );
  if (!enableRes.ok) {
    const enableParsed = cloudflareSimpleResponseSchema.safeParse(
      await enableRes.json().catch(() => null),
    );
    throw new RpcError(
      ARTIFACT_ERROR_CODES.SHARE_PROVIDER_ERROR,
      `Cloudflare workers.dev route enablement failed: ${formatCfErrors(enableParsed.success ? enableParsed.data.errors : undefined, enableRes.status)}`,
      { status: enableRes.status },
    );
  }

  return {
    remoteRef: scriptName,
    shareUrl: `https://${scriptName}.${subdomain}.workers.dev/`,
    subdomain,
  };
}

export async function revokeCloudflareShare(
  ctx: CloudflareShareCallContext,
  params: { readonly remoteRef: string },
): Promise<void> {
  const apiBase = resolveApiBase(ctx.apiBaseUrl);
  const fetchImpl = ctx.fetchImpl ?? globalThis.fetch;
  const accountId = encodeURIComponent(ctx.credentials.accountId);
  const encodedScript = encodeURIComponent(params.remoteRef);

  const response = await fetchImpl(
    `${apiBase}/accounts/${accountId}/workers/scripts/${encodedScript}`,
    {
      method: "DELETE",
      headers: {
        authorization: `Bearer ${ctx.credentials.apiToken}`,
      },
      ...(ctx.signal ? { signal: ctx.signal } : {}),
    },
  );

  if (response.status === 404) {
    return;
  }
  if (!response.ok) {
    const parsed = cloudflareSimpleResponseSchema.safeParse(
      await response.json().catch(() => null),
    );
    throw new RpcError(
      ARTIFACT_ERROR_CODES.SHARE_PROVIDER_ERROR,
      `Cloudflare Worker deletion failed: ${formatCfErrors(parsed.success ? parsed.data.errors : undefined, response.status)}`,
      { status: response.status },
    );
  }
}
