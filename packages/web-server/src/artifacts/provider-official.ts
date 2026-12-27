/**
 * Official CodexHost public sharing channel (`*.chost.page`) backed by `artifacts-share-worker`.
 */
import {
  ARTIFACT_ERROR_CODES,
  type ArtifactShareAccessMode,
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
  revision: z.number().int().positive(),
  accessMode: z.enum(["public", "code"]),
  expiresAt: z.iso.datetime().nullable().optional(),
  accessCode: z.string().min(1).optional(),
});

export interface OfficialShareMutationResult {
  readonly remoteRef: string;
  readonly shareUrl: string;
  readonly revision: number;
  readonly accessMode: ArtifactShareAccessMode;
  readonly expiresAt: string | null;
  readonly accessCode?: string | undefined;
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
  if (status === 401 || status === 403) {
    throw new RpcError(
      ARTIFACT_ERROR_CODES.SHARE_AUTH_REQUIRED,
      `Official share authorization failed: ${detail}`,
      { status },
    );
  }
  if (status === 413) {
    throw new RpcError(
      ARTIFACT_ERROR_CODES.TOO_LARGE,
      `Official share rejected payload size or quota: ${detail}`,
      { status },
    );
  }
  throw new RpcError(
    ARTIFACT_ERROR_CODES.SHARE_PROVIDER_ERROR,
    `Official share API error (${String(status)}): ${detail}`,
    { status },
  );
}

export async function publishOfficialShare(
  ctx: OfficialShareCallContext,
  params: {
    readonly bundle: PackedArtifactBundle;
    readonly accessMode: ArtifactShareAccessMode;
    readonly ttlDays?: ArtifactShareTtlDays | undefined;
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
      ...(params.ttlDays !== undefined ? { ttlDays: params.ttlDays } : {}),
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
    readonly bundle: PackedArtifactBundle;
    readonly accessMode?: ArtifactShareAccessMode | undefined;
    readonly resetAccessCode?: boolean | undefined;
    readonly ttlDays?: ArtifactShareTtlDays | undefined;
  },
): Promise<OfficialShareMutationResult> {
  const shareToken = await acquireShareToken(ctx);
  const baseUrl = resolveOfficialShareApiUrl(ctx.apiUrl, ctx.env);
  const fetchImpl = ctx.fetchImpl ?? globalThis.fetch;

  const response = await fetchImpl(`${baseUrl}/v1/shares/${encodeURIComponent(params.remoteRef)}`, {
    method: "PUT",
    headers: {
      authorization: `Bearer ${shareToken}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      title: params.bundle.title,
      ...(params.accessMode !== undefined ? { accessMode: params.accessMode } : {}),
      ...(params.resetAccessCode !== undefined ? { resetAccessCode: params.resetAccessCode } : {}),
      ...(params.ttlDays !== undefined ? { ttlDays: params.ttlDays } : {}),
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
      "Official share API returned an invalid update response.",
    );
  }

  return {
    remoteRef: parsed.data.slug,
    shareUrl: parsed.data.shareUrl,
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
