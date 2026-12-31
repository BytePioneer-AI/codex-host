/**
 * Official CodexHost public sharing channel (`*.chost.page`) backed by `artifacts-share-worker`.
 */
import {
  ARTIFACT_ERROR_CODES,
  artifactShareOfficialProfileSchema,
  type ArtifactShareAccessMode,
  type ArtifactShareOfficialProfile,
  type ArtifactShareTtlDays,
} from "@codexhost/shared-contracts";
import { z } from "zod";
import type { AccountClient } from "../account-client.ts";
import { RpcError } from "../transport.ts";
import type { PackedArtifactBundle } from "./bundle-pack.ts";

export const DEFAULT_ARTIFACTS_SHARE_API_URL = "https://share-api.chost.dev";

const officialShareMutationResponseSchema = z.object({
  ok: z.literal(true).optional(),
  slug: z.string().min(1),
  shareUrl: z.string().min(1),
  customSubdomain: z.string().nullable().optional(),
  customPath: z.string().nullable().optional(),
  revision: z.number().int().positive(),
  accessMode: z.enum(["public", "code"]),
  expiresAt: z.iso.datetime().nullable().optional(),
  accessCode: z.string().min(1).optional(),
});

const officialProfileResponseSchema = artifactShareOfficialProfileSchema.extend({
  ok: z.literal(true).optional(),
});

const officialSubdomainMutationResponseSchema = z.object({
  ok: z.literal(true).optional(),
  subdomain: z.string().min(1),
  subdomains: z.array(z.string()),
});

export interface OfficialShareMutationResult {
  readonly remoteRef: string;
  readonly shareUrl: string;
  readonly customSubdomain?: string | null | undefined;
  readonly customPath?: string | null | undefined;
  readonly revision: number;
  readonly accessMode: ArtifactShareAccessMode;
  readonly expiresAt: string | null;
  readonly accessCode?: string | undefined;
}

export interface OfficialShareSubdomainMutationResult {
  readonly subdomain: string;
  readonly subdomains: readonly string[];
}

export interface OfficialShareCallContext {
  readonly accountClient: Pick<AccountClient, "requestShareToken">;
  readonly apiUrl?: string | undefined;
  readonly env?: NodeJS.ProcessEnv | undefined;
  readonly fetchImpl?: typeof fetch | undefined;
  readonly signal?: AbortSignal | undefined;
}

export function resolveOfficialShareApiUrl(
  override?: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const candidates = [
    override,
    env.CODEXHOST_ARTIFACTS_SHARE_API_URL,
    DEFAULT_ARTIFACTS_SHARE_API_URL,
  ];
  for (const raw of candidates) {
    if (typeof raw !== "string") continue;
    const trimmed = raw.trim();
    if (!trimmed) continue;
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol === "https:" || parsed.protocol === "http:") {
        return parsed.toString().replace(/\/+$/u, "");
      }
    } catch {
      // Fall through to next candidate
    }
  }
  return DEFAULT_ARTIFACTS_SHARE_API_URL;
}

async function acquireShareToken(ctx: OfficialShareCallContext): Promise<string> {
  try {
    const { shareToken } = await ctx.accountClient.requestShareToken(ctx.signal);
    return shareToken;
  } catch (error) {
    if (
      error instanceof RpcError &&
      (error.code === "account/signed-out" || error.code === "account/auth-expired")
    ) {
      throw new RpcError(ARTIFACT_ERROR_CODES.SHARE_AUTH_REQUIRED, error.message, error.details);
    }
    throw new RpcError(
      ARTIFACT_ERROR_CODES.SHARE_PROVIDER_ERROR,
      error instanceof Error ? error.message : "Failed to obtain official share token.",
    );
  }
}

function serializeBundleFiles(bundle: PackedArtifactBundle) {
  return bundle.files.map((file) => ({
    path: file.path,
    mediaType: file.mediaType,
    encoding: "base64" as const,
    content: file.bytes.toString("base64"),
  }));
}

async function parseErrorDetail(response: Response): Promise<string> {
  try {
    const json = (await response.json()) as { error?: unknown; message?: unknown };
    if (typeof json.error === "string" && json.error.length > 0) return json.error;
    if (typeof json.message === "string" && json.message.length > 0) return json.message;
  } catch {
    // Ignore non-JSON error body
  }
  return `HTTP ${String(response.status)}`;
}

function throwMappedHttpError(status: number, detail: string): never {
  if (status === 400 && detail === "invalid_access_code") {
    throw new RpcError(
      ARTIFACT_ERROR_CODES.SHARE_PROVIDER_ERROR,
      "Access code must be 4–16 letters or digits.",
      { status, reason: detail },
    );
  }
  if (status === 401 || status === 403) {
    throw new RpcError(
      ARTIFACT_ERROR_CODES.SHARE_AUTH_REQUIRED,
      `Official share authorization failed: ${detail}`,
      { status, reason: detail },
    );
  }
  if (status === 413) {
    throw new RpcError(
      ARTIFACT_ERROR_CODES.TOO_LARGE,
      `Official share rejected payload size or quota: ${detail}`,
      { status, reason: detail },
    );
  }
  if (status === 409) {
    const conflictMessages: Record<string, string> = {
      subdomain_taken: "This subdomain is already claimed by another account.",
      custom_path_taken: "This custom path is already in use by another active share.",
      subdomain_in_use: "Cannot release a subdomain that still has active published shares.",
    };
    throw new RpcError(
      ARTIFACT_ERROR_CODES.SHARE_PROVIDER_ERROR,
      conflictMessages[detail] ?? `Official share conflict: ${detail}`,
      { status, reason: detail },
    );
  }
  if (status === 429) {
    const limitMessages: Record<string, string> = {
      too_many_subdomains: "You have reached the maximum number of claimed subdomains.",
      too_many_shares: "You have reached the maximum number of active official shares.",
    };
    throw new RpcError(
      ARTIFACT_ERROR_CODES.SHARE_PROVIDER_ERROR,
      limitMessages[detail] ?? `Official share limit reached: ${detail}`,
      { status, reason: detail },
    );
  }
  if (status === 404 && detail === "subdomain_not_found") {
    throw new RpcError(
      ARTIFACT_ERROR_CODES.NOT_FOUND,
      "The specified subdomain was not found on your account.",
      { status, reason: detail },
    );
  }
  throw new RpcError(
    ARTIFACT_ERROR_CODES.SHARE_PROVIDER_ERROR,
    `Official share API error (${String(status)}): ${detail}`,
    { status, reason: detail },
  );
}

const OFFICIAL_PROFILE_TIMEOUT_MS = 10_000;

function withOfficialTimeout(signal?: AbortSignal): AbortSignal | undefined {
  if (typeof AbortSignal.timeout !== "function") return signal;
  const timeoutSignal = AbortSignal.timeout(OFFICIAL_PROFILE_TIMEOUT_MS);
  if (!signal) return timeoutSignal;
  if (typeof AbortSignal.any === "function") {
    return AbortSignal.any([signal, timeoutSignal]);
  }
  return signal;
}

export async function getOfficialShareProfile(
  ctx: OfficialShareCallContext,
): Promise<ArtifactShareOfficialProfile> {
  const timedSignal = withOfficialTimeout(ctx.signal);
  const shareToken = await acquireShareToken({ ...ctx, signal: timedSignal });
  const baseUrl = resolveOfficialShareApiUrl(ctx.apiUrl, ctx.env);
  const fetchImpl = ctx.fetchImpl ?? globalThis.fetch;

  const response = await fetchImpl(`${baseUrl}/v1/profile`, {
    method: "GET",
    headers: {
      authorization: `Bearer ${shareToken}`,
    },
    ...(timedSignal ? { signal: timedSignal } : {}),
  });

  if (!response.ok) {
    throwMappedHttpError(response.status, await parseErrorDetail(response));
  }

  const parsed = officialProfileResponseSchema.safeParse(await response.json());
  if (!parsed.success) {
    throw new RpcError(
      ARTIFACT_ERROR_CODES.SHARE_PROVIDER_ERROR,
      "Official share API returned an invalid profile response.",
    );
  }

  return {
    subdomains: parsed.data.subdomains,
    maxSubdomains: parsed.data.maxSubdomains,
    activeShares: parsed.data.activeShares,
    maxShares: parsed.data.maxShares,
    usedBytes: parsed.data.usedBytes,
    quotaBytes: parsed.data.quotaBytes,
    baseDomain: parsed.data.baseDomain,
  };
}

export async function claimOfficialSubdomain(
  ctx: OfficialShareCallContext,
  params: { readonly subdomain: string },
): Promise<OfficialShareSubdomainMutationResult> {
  const shareToken = await acquireShareToken(ctx);
  const baseUrl = resolveOfficialShareApiUrl(ctx.apiUrl, ctx.env);
  const fetchImpl = ctx.fetchImpl ?? globalThis.fetch;

  const response = await fetchImpl(`${baseUrl}/v1/subdomains`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${shareToken}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ subdomain: params.subdomain }),
    ...(ctx.signal ? { signal: ctx.signal } : {}),
  });

  if (!response.ok) {
    throwMappedHttpError(response.status, await parseErrorDetail(response));
  }

  const parsed = officialSubdomainMutationResponseSchema.safeParse(await response.json());
  if (!parsed.success) {
    throw new RpcError(
      ARTIFACT_ERROR_CODES.SHARE_PROVIDER_ERROR,
      "Official share API returned an invalid subdomain claim response.",
    );
  }

  return {
    subdomain: parsed.data.subdomain,
    subdomains: parsed.data.subdomains,
  };
}

export async function releaseOfficialSubdomain(
  ctx: OfficialShareCallContext,
  params: { readonly subdomain: string },
): Promise<OfficialShareSubdomainMutationResult> {
  const shareToken = await acquireShareToken(ctx);
  const baseUrl = resolveOfficialShareApiUrl(ctx.apiUrl, ctx.env);
  const fetchImpl = ctx.fetchImpl ?? globalThis.fetch;

  const response = await fetchImpl(
    `${baseUrl}/v1/subdomains/${encodeURIComponent(params.subdomain)}`,
    {
      method: "DELETE",
      headers: {
        authorization: `Bearer ${shareToken}`,
      },
      ...(ctx.signal ? { signal: ctx.signal } : {}),
    },
  );

  if (!response.ok) {
    throwMappedHttpError(response.status, await parseErrorDetail(response));
  }

  const parsed = officialSubdomainMutationResponseSchema.safeParse(await response.json());
  if (!parsed.success) {
    throw new RpcError(
      ARTIFACT_ERROR_CODES.SHARE_PROVIDER_ERROR,
      "Official share API returned an invalid subdomain release response.",
    );
  }

  return {
    subdomain: parsed.data.subdomain,
    subdomains: parsed.data.subdomains,
  };
}

export async function publishOfficialShare(
  ctx: OfficialShareCallContext,
  params: {
    readonly bundle: PackedArtifactBundle;
    readonly accessMode: ArtifactShareAccessMode;
    readonly accessCode?: string | undefined;
    readonly ttlDays?: ArtifactShareTtlDays | undefined;
    readonly customSubdomain?: string | null | undefined;
    readonly customPath?: string | null | undefined;
  },
): Promise<OfficialShareMutationResult> {
  const shareToken = await acquireShareToken(ctx);
  const baseUrl = resolveOfficialShareApiUrl(ctx.apiUrl, ctx.env);
  const fetchImpl = ctx.fetchImpl ?? globalThis.fetch;

  const response = await fetchImpl(`${baseUrl}/v1/shares`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${shareToken}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      title: params.bundle.title,
      accessMode: params.accessMode,
      ...(params.accessCode !== undefined ? { accessCode: params.accessCode } : {}),
      ...(params.ttlDays !== undefined ? { ttlDays: params.ttlDays } : {}),
      ...(params.customSubdomain !== undefined ? { customSubdomain: params.customSubdomain } : {}),
      ...(params.customPath !== undefined ? { customPath: params.customPath } : {}),
      files: serializeBundleFiles(params.bundle),
    }),
    ...(ctx.signal ? { signal: ctx.signal } : {}),
  });

  if (!response.ok) {
    throwMappedHttpError(response.status, await parseErrorDetail(response));
  }

  const parsed = officialShareMutationResponseSchema.safeParse(await response.json());
  if (!parsed.success) {
    throw new RpcError(
      ARTIFACT_ERROR_CODES.SHARE_PROVIDER_ERROR,
      "Official share API returned an invalid publish response.",
    );
  }

  return {
    remoteRef: parsed.data.slug,
    shareUrl: parsed.data.shareUrl,
    ...(parsed.data.customSubdomain !== undefined
      ? { customSubdomain: parsed.data.customSubdomain }
      : {}),
    ...(parsed.data.customPath !== undefined ? { customPath: parsed.data.customPath } : {}),
    revision: parsed.data.revision,
    accessMode: parsed.data.accessMode,
    expiresAt: parsed.data.expiresAt ?? null,
    ...(parsed.data.accessCode !== undefined ? { accessCode: parsed.data.accessCode } : {}),
  };
}

export async function updateOfficialShare(
  ctx: OfficialShareCallContext,
  params: {
    readonly remoteRef: string;
    readonly bundle?: PackedArtifactBundle | undefined;
    readonly title?: string | undefined;
    readonly accessMode?: ArtifactShareAccessMode | undefined;
    readonly accessCode?: string | undefined;
    readonly resetAccessCode?: boolean | undefined;
    readonly ttlDays?: ArtifactShareTtlDays | undefined;
    readonly customSubdomain?: string | null | undefined;
    readonly customPath?: string | null | undefined;
  },
): Promise<OfficialShareMutationResult> {
  const shareToken = await acquireShareToken(ctx);
  const baseUrl = resolveOfficialShareApiUrl(ctx.apiUrl, ctx.env);
  const fetchImpl = ctx.fetchImpl ?? globalThis.fetch;
  const title = params.bundle?.title ?? params.title;

  const response = await fetchImpl(`${baseUrl}/v1/shares/${encodeURIComponent(params.remoteRef)}`, {
    method: "PUT",
    headers: {
      authorization: `Bearer ${shareToken}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      ...(title !== undefined ? { title } : {}),
      ...(params.accessMode !== undefined ? { accessMode: params.accessMode } : {}),
      ...(params.accessCode !== undefined ? { accessCode: params.accessCode } : {}),
      ...(params.resetAccessCode !== undefined ? { resetAccessCode: params.resetAccessCode } : {}),
      ...(params.ttlDays !== undefined ? { ttlDays: params.ttlDays } : {}),
      ...(params.customSubdomain !== undefined ? { customSubdomain: params.customSubdomain } : {}),
      ...(params.customPath !== undefined ? { customPath: params.customPath } : {}),
      ...(params.bundle !== undefined ? { files: serializeBundleFiles(params.bundle) } : {}),
    }),
    ...(ctx.signal ? { signal: ctx.signal } : {}),
  });

  if (!response.ok) {
    throwMappedHttpError(response.status, await parseErrorDetail(response));
  }

  const parsed = officialShareMutationResponseSchema.safeParse(await response.json());
  if (!parsed.success) {
    throw new RpcError(
      ARTIFACT_ERROR_CODES.SHARE_PROVIDER_ERROR,
      "Official share API returned an invalid update response.",
    );
  }

  return {
    remoteRef: parsed.data.slug,
    shareUrl: parsed.data.shareUrl,
    ...(parsed.data.customSubdomain !== undefined
      ? { customSubdomain: parsed.data.customSubdomain }
      : {}),
    ...(parsed.data.customPath !== undefined ? { customPath: parsed.data.customPath } : {}),
    revision: parsed.data.revision,
    accessMode: parsed.data.accessMode,
    expiresAt: parsed.data.expiresAt ?? null,
    ...(parsed.data.accessCode !== undefined ? { accessCode: parsed.data.accessCode } : {}),
  };
}

export async function revokeOfficialShare(
  ctx: OfficialShareCallContext,
  params: { readonly remoteRef: string },
): Promise<void> {
  const shareToken = await acquireShareToken(ctx);
  const baseUrl = resolveOfficialShareApiUrl(ctx.apiUrl, ctx.env);
  const fetchImpl = ctx.fetchImpl ?? globalThis.fetch;

  const response = await fetchImpl(`${baseUrl}/v1/shares/${encodeURIComponent(params.remoteRef)}`, {
    method: "DELETE",
    headers: {
      authorization: `Bearer ${shareToken}`,
    },
    ...(ctx.signal ? { signal: ctx.signal } : {}),
  });

  if (response.status === 404) {
    return;
  }
  if (!response.ok) {
    throwMappedHttpError(response.status, await parseErrorDetail(response));
  }
}
