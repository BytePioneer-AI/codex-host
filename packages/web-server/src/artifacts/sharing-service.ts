/**
 * Web-server exclusive public sharing RPC service for Artifacts V1.
 *
 * Registers all 11 `ARTIFACTS_WEB_SHARE_RPC_METHODS`, enforces Web Server authentication
 * (`context.auth !== undefined`) on every call, executes official (`*.chost.page`) or
 * BYO Cloudflare Workers Static Assets deployments, and persists share records to the
 * owning Host's `artifact_shares` ledger.
 */
import {
  ARTIFACTS_CHANGED_WEB_EVENT,
  ARTIFACTS_SHARES_LIST_METHOD,
  ARTIFACTS_SHARES_REMOVE_METHOD,
  ARTIFACTS_SHARES_UPSERT_METHOD,
  ARTIFACTS_SHARE_LIST_METHOD,
  ARTIFACTS_SHARE_OFFICIAL_PROFILE_METHOD,
  ARTIFACTS_SHARE_PROVIDER_CONFIG_CLEAR_METHOD,
  ARTIFACTS_SHARE_PROVIDER_CONFIG_GET_METHOD,
  ARTIFACTS_SHARE_PROVIDER_CONFIG_SET_METHOD,
  ARTIFACTS_SHARE_PUBLISH_METHOD,
  ARTIFACTS_SHARE_REVOKE_METHOD,
  ARTIFACTS_SHARE_STATUS_METHOD,
  ARTIFACTS_SHARE_SUBDOMAIN_CLAIM_METHOD,
  ARTIFACTS_SHARE_SUBDOMAIN_RELEASE_METHOD,
  ARTIFACTS_SHARE_UPDATE_METHOD,
  ARTIFACT_ERROR_CODES,
  ARTIFACT_SHARE_CUSTOM_SUBDOMAIN_PATTERN,
  artifactShareProviderConfigSetParamsSchema,
  artifactShareProviderSchema,
  artifactSharePublishParamsSchema,
  artifactShareRecordSchema,
  artifactShareRevokeParamsSchema,
  artifactShareStatusParamsSchema,
  artifactShareSubdomainParamsSchema,
  artifactShareUpdateParamsSchema,
  normalizeArtifactShareAccessCode,
  normalizeArtifactShareCustomPath,
  normalizeArtifactShareSubdomain,
  remotePeerHostIdSchema,
  type ArtifactShareOfficialProfile,
  type ArtifactSharePublishResult,
  type ArtifactShareRecord,
  type ArtifactShareStatusResult,
} from "@codexhost/shared-contracts";
import { z } from "zod";
import type { AccountClient } from "../account-client.ts";
import type { DataDir } from "../store.ts";
import { RpcError, type EventHub, type RpcContext, type RpcRegistry } from "../transport.ts";
import { packArtifactForShare } from "./bundle-pack.ts";
import {
  assertCloudflareV1Options,
  deployCloudflareShare,
  revokeCloudflareShare,
} from "./provider-cloudflare.ts";
import {
  claimOfficialSubdomain,
  getOfficialShareProfile,
  publishOfficialShare,
  releaseOfficialSubdomain,
  revokeOfficialShare,
  updateOfficialShare,
  type OfficialShareSubdomainMutationResult,
} from "./provider-official.ts";
import type { ArtifactsHostClient, ArtifactsPeerSource } from "./rpc.ts";
import { SharingCredentialsStore } from "./sharing-credentials.ts";

const OFFICIAL_PROFILE_CACHE_TTL_MS = 5 * 60_000;

const shareListRpcParamsSchema = artifactShareStatusParamsSchema.extend({
  provider: artifactShareProviderSchema.optional(),
});

const hostSharesListResultSchema = z.union([
  z.array(artifactShareRecordSchema),
  z.object({ shares: z.array(artifactShareRecordSchema) }),
]);

export interface WebArtifactsSharingOptions {
  readonly host: ArtifactsHostClient;
  readonly events: Pick<EventHub, "emit">;
  readonly data: DataDir;
  readonly accountClient?: Pick<AccountClient, "status" | "requestShareToken"> | undefined;
  readonly peers?: ArtifactsPeerSource | undefined;
  readonly officialApiUrl?: string | undefined;
  readonly cloudflareApiBaseUrl?: string | undefined;
  readonly reactRuntimeDistDir?: string | undefined;
  readonly reactRuntimeBytes?: Buffer | undefined;
  readonly env?: NodeJS.ProcessEnv | undefined;
  readonly fetchImpl?: typeof fetch | undefined;
  readonly now?: (() => number) | undefined;
}

function normalizeOptionalOfficialAccessCode(raw: string | undefined): string | undefined {
  if (raw === undefined || raw.trim().length === 0) return undefined;
  const normalized = normalizeArtifactShareAccessCode(raw);
  if (!normalized) {
    throw new RpcError(
      ARTIFACT_ERROR_CODES.SHARE_PROVIDER_ERROR,
      "Access code must be 4–16 letters or digits.",
      { reason: "invalid_access_code" },
    );
  }
  return normalized;
}

function assertAuthenticated(context: RpcContext): void {
  if (context.auth === undefined) {
    throw new RpcError(
      ARTIFACT_ERROR_CODES.SHARE_DISABLED,
      "Public artifact sharing requires Web Server authentication.",
    );
  }
}

function normalizeOfficialCustomRoute(
  params: {
    readonly customSubdomain?: string | null | undefined;
    readonly customPath?: string | null | undefined;
  },
  options: { readonly allowPathWithoutSubdomain: boolean },
): {
  readonly customSubdomain?: string | null | undefined;
  readonly customPath?: string | null | undefined;
} {
  let customSubdomain: string | null | undefined;
  if (params.customSubdomain !== undefined) {
    if (params.customSubdomain === null || params.customSubdomain.trim().length === 0) {
      customSubdomain = null;
    } else {
      const normalized = normalizeArtifactShareSubdomain(params.customSubdomain);
      if (!normalized) {
        throw new RpcError(
          ARTIFACT_ERROR_CODES.SHARE_PROVIDER_ERROR,
          "Invalid custom subdomain format or reserved name.",
          { reason: "invalid_subdomain" },
        );
      }
      customSubdomain = normalized;
    }
  }

  let customPath: string | null | undefined;
  if (params.customPath !== undefined) {
    if (params.customPath === null) {
      customPath = "";
    } else {
      const normalized = normalizeArtifactShareCustomPath(params.customPath);
      if (normalized === null) {
        throw new RpcError(
          ARTIFACT_ERROR_CODES.SHARE_PROVIDER_ERROR,
          "Invalid custom path format.",
          { reason: "invalid_custom_path" },
        );
      }
      customPath = normalized;
    }
  }

  const hasNonEmptyPath = typeof customPath === "string" && customPath.length > 0;
  if (
    hasNonEmptyPath &&
    (customSubdomain === null ||
      (!options.allowPathWithoutSubdomain && customSubdomain === undefined))
  ) {
    throw new RpcError(
      ARTIFACT_ERROR_CODES.SHARE_PROVIDER_ERROR,
      "A custom path requires a custom subdomain.",
      { reason: "custom_subdomain_required" },
    );
  }

  return {
    ...(customSubdomain !== undefined ? { customSubdomain } : {}),
    ...(customPath !== undefined ? { customPath } : {}),
  };
}

export class WebArtifactsSharing {
  private readonly credentials: SharingCredentialsStore;
  private readonly now: () => number;
  private officialProfileCache: {
    readonly accountId: string;
    readonly profile: ArtifactShareOfficialProfile;
    readonly fetchedAt: number;
  } | null = null;
  private officialProfileInFlight: {
    readonly accountId: string;
    readonly promise: Promise<ArtifactShareOfficialProfile>;
  } | null = null;
  private officialProfileCacheGen = 0;

  constructor(private readonly options: WebArtifactsSharingOptions) {
    this.now = options.now ?? (() => Date.now());
    this.credentials = new SharingCredentialsStore(options.data, this.now);
  }

  private invalidateOfficialProfileCache(): void {
    this.officialProfileCacheGen += 1;
    this.officialProfileCache = null;
    this.officialProfileInFlight = null;
  }

  private fetchAndCacheOfficialProfile(
    accountClient: Pick<AccountClient, "status" | "requestShareToken">,
    accountId: string | null,
    options?: {
      readonly signal?: AbortSignal | undefined;
      readonly bypassDedupe?: boolean | undefined;
    },
  ): Promise<ArtifactShareOfficialProfile> {
    if (
      !options?.bypassDedupe &&
      accountId !== null &&
      this.officialProfileInFlight !== null &&
      this.officialProfileInFlight.accountId === accountId
    ) {
      return this.officialProfileInFlight.promise;
    }
    const gen = this.officialProfileCacheGen;
    const promise = getOfficialShareProfile({
      accountClient,
      apiUrl: this.options.officialApiUrl,
      env: this.options.env,
      fetchImpl: this.options.fetchImpl,
      signal: options?.signal,
    }).then(
      (profile) => {
        if (accountId !== null) {
          const currentStatus = this.options.accountClient?.status();
          if (
            this.officialProfileCacheGen === gen &&
            currentStatus?.state === "signed-in" &&
            currentStatus.user?.id === accountId
          ) {
            this.officialProfileCache = {
              accountId,
              profile,
              fetchedAt: this.now(),
            };
          }
        }
        if (this.officialProfileInFlight?.promise === promise) {
          this.officialProfileInFlight = null;
        }
        return profile;
      },
      (error) => {
        if (this.officialProfileInFlight?.promise === promise) {
          this.officialProfileInFlight = null;
        }
        throw error;
      },
    );
    if (accountId !== null) {
      this.officialProfileInFlight = { accountId, promise };
    }
    return promise;
  }

  private async resolveOfficialProfileForStatus(
    accountClient: Pick<AccountClient, "status" | "requestShareToken"> | undefined,
    officialLoggedIn: boolean,
    accountId: string | null,
    signal?: AbortSignal,
  ): Promise<ArtifactShareOfficialProfile | null> {
    if (!officialLoggedIn || !accountClient || accountId === null) {
      if (this.officialProfileCache !== null || this.officialProfileInFlight !== null) {
        this.invalidateOfficialProfileCache();
      }
      return null;
    }
    if (this.officialProfileCache !== null && this.officialProfileCache.accountId !== accountId) {
      this.invalidateOfficialProfileCache();
    }
    const cached = this.officialProfileCache;
    if (cached !== null && cached.accountId === accountId) {
      const ageMs = this.now() - cached.fetchedAt;
      if (ageMs >= 0 && ageMs < OFFICIAL_PROFILE_CACHE_TTL_MS) {
        return cached.profile;
      }
      // Stale-while-revalidate: return cached snapshot immediately and refresh in background
      void this.fetchAndCacheOfficialProfile(accountClient, accountId).catch(() => {});
      return cached.profile;
    }
    try {
      return await this.fetchAndCacheOfficialProfile(accountClient, accountId, { signal });
    } catch {
      return null;
    }
  }

  private resolveTargetHost(rawHostId?: string): {
    readonly host: ArtifactsHostClient;
    readonly targetHostId?: string | undefined;
  } {
    if (!rawHostId) {
      return { host: this.options.host };
    }
    const trimmed = rawHostId.trim();
    if (!trimmed || trimmed === "local") {
      return { host: this.options.host };
    }
    const parsed = remotePeerHostIdSchema.safeParse(trimmed);
    if (!parsed.success) {
      throw new RpcError("remote/host-invalid", "Invalid remote hostId");
    }
    const peerHost = this.options.peers?.peerHost(parsed.data);
    if (!peerHost) {
      throw new RpcError("remote/host-unavailable", `Remote Host ${parsed.data} is unavailable`);
    }
    return { host: peerHost, targetHostId: parsed.data };
  }

  private async listHostShares(
    host: ArtifactsHostClient,
    params: { readonly artifactId?: string | undefined; readonly provider?: string | undefined },
  ): Promise<ArtifactShareRecord[]> {
    const raw = await host.request(ARTIFACTS_SHARES_LIST_METHOD, {
      ...(params.artifactId !== undefined ? { artifactId: params.artifactId } : {}),
      ...(params.provider !== undefined ? { provider: params.provider } : {}),
    });
    const parsed = hostSharesListResultSchema.safeParse(raw);
    if (!parsed.success) {
      throw new RpcError(
        ARTIFACT_ERROR_CODES.SHARE_PROVIDER_ERROR,
        "Host returned an invalid artifact shares list.",
      );
    }
    return Array.isArray(parsed.data) ? parsed.data : parsed.data.shares;
  }

  private emitArtifactsChanged(artifactId: string, targetHostId?: string): void {
    this.options.events.emit(ARTIFACTS_CHANGED_WEB_EVENT, {
      ...(targetHostId !== undefined ? { hostId: targetHostId } : {}),
      artifactId,
    });
  }

  private requireAccountClient(): Pick<AccountClient, "status" | "requestShareToken"> {
    if (!this.options.accountClient) {
      throw new RpcError(
        ARTIFACT_ERROR_CODES.SHARE_AUTH_REQUIRED,
        "Sign in to a CodexHost account to use official public sharing.",
      );
    }
    return this.options.accountClient;
  }

  private requireCloudflareCredentials() {
    const creds = this.credentials.getCloudflareCredentials();
    if (!creds) {
      throw new RpcError(
        ARTIFACT_ERROR_CODES.SHARE_AUTH_REQUIRED,
        "Configure your Cloudflare Account ID and API Token before publishing via Cloudflare BYO.",
      );
    }
    return creds;
  }

  private async handleStatus(
    args: Record<string, unknown>,
    context: RpcContext,
  ): Promise<ArtifactShareStatusResult> {
    assertAuthenticated(context);
    const params = artifactShareStatusParamsSchema.parse(args ?? {});
    const { host } = this.resolveTargetHost(params.hostId);
    const shares = await this.listHostShares(host, { artifactId: params.artifactId });
    const accountStatus = this.options.accountClient?.status();
    const officialLoggedIn = accountStatus?.state === "signed-in";
    const officialAccountEmail = officialLoggedIn ? (accountStatus.user?.email ?? null) : null;
    const officialAccountId = officialLoggedIn ? (accountStatus.user?.id ?? null) : null;
    const officialProfile = await this.resolveOfficialProfileForStatus(
      this.options.accountClient,
      officialLoggedIn,
      officialAccountId,
      context.signal,
    );
    const cloudflareConfig = this.credentials.getCloudflareSummary();

    return {
      authAvailable: true,
      officialLoggedIn,
      officialAccountEmail,
      officialProfile,
      cloudflareConfigured: cloudflareConfig.configured,
      cloudflareConfig,
      shares,
    };
  }

  private async handleOfficialProfile(context: RpcContext): Promise<ArtifactShareOfficialProfile> {
    assertAuthenticated(context);
    const accountClient = this.requireAccountClient();
    const accountStatus = accountClient.status();
    const accountId = accountStatus.state === "signed-in" ? (accountStatus.user?.id ?? null) : null;
    if (accountId === null) {
      this.invalidateOfficialProfileCache();
    } else if (
      this.officialProfileCache !== null &&
      this.officialProfileCache.accountId !== accountId
    ) {
      this.invalidateOfficialProfileCache();
    }
    return this.fetchAndCacheOfficialProfile(accountClient, accountId, {
      signal: context.signal,
      bypassDedupe: true,
    });
  }

  private async handleSubdomainClaim(
    args: Record<string, unknown>,
    context: RpcContext,
  ): Promise<OfficialShareSubdomainMutationResult> {
    assertAuthenticated(context);
    const params = artifactShareSubdomainParamsSchema.parse(args ?? {});
    const normalized = normalizeArtifactShareSubdomain(params.subdomain);
    if (!normalized) {
      throw new RpcError(
        ARTIFACT_ERROR_CODES.SHARE_PROVIDER_ERROR,
        "Invalid subdomain format or reserved name.",
        { reason: "invalid_subdomain" },
      );
    }
    const accountClient = this.requireAccountClient();
    const result = await claimOfficialSubdomain(
      {
        accountClient,
        apiUrl: this.options.officialApiUrl,
        env: this.options.env,
        fetchImpl: this.options.fetchImpl,
        signal: context.signal,
      },
      { subdomain: normalized },
    );
    this.invalidateOfficialProfileCache();
    return result;
  }

  private async handleSubdomainRelease(
    args: Record<string, unknown>,
    context: RpcContext,
  ): Promise<OfficialShareSubdomainMutationResult> {
    assertAuthenticated(context);
    const params = artifactShareSubdomainParamsSchema.parse(args ?? {});
    const normalized = params.subdomain.trim().toLowerCase();
    if (!ARTIFACT_SHARE_CUSTOM_SUBDOMAIN_PATTERN.test(normalized)) {
      throw new RpcError(ARTIFACT_ERROR_CODES.SHARE_PROVIDER_ERROR, "Invalid subdomain format.", {
        reason: "invalid_subdomain",
      });
    }
    const accountClient = this.requireAccountClient();
    const result = await releaseOfficialSubdomain(
      {
        accountClient,
        apiUrl: this.options.officialApiUrl,
        env: this.options.env,
        fetchImpl: this.options.fetchImpl,
        signal: context.signal,
      },
      { subdomain: normalized },
    );
    this.invalidateOfficialProfileCache();
    return result;
  }

  private async handleList(
    args: Record<string, unknown>,
    context: RpcContext,
  ): Promise<{ readonly shares: readonly ArtifactShareRecord[] }> {
    assertAuthenticated(context);
    const params = shareListRpcParamsSchema.parse(args ?? {});
    const { host } = this.resolveTargetHost(params.hostId);
    const shares = await this.listHostShares(host, {
      artifactId: params.artifactId,
      provider: params.provider,
    });
    return { shares };
  }

  private async handlePublish(
    args: Record<string, unknown>,
    context: RpcContext,
  ): Promise<ArtifactSharePublishResult> {
    assertAuthenticated(context);
    const params = artifactSharePublishParamsSchema.parse(args ?? {});
    if (params.provider === "cloudflare_byo") {
      assertCloudflareV1Options({
        accessMode: params.accessMode,
        accessCode: params.accessCode,
        ttlDays: params.ttlDays,
        customSubdomain: params.customSubdomain,
        customPath: params.customPath,
      });
    }

    const normalizedAccessCode =
      params.provider === "official"
        ? normalizeOptionalOfficialAccessCode(params.accessCode)
        : undefined;

    const { host, targetHostId } = this.resolveTargetHost(params.hostId);
    const existingList = await this.listHostShares(host, {
      artifactId: params.artifactId,
      provider: params.provider,
    });
    const existing = existingList[0];
    const officialRoute =
      params.provider === "official"
        ? normalizeOfficialCustomRoute(
            { customSubdomain: params.customSubdomain, customPath: params.customPath },
            { allowPathWithoutSubdomain: Boolean(existing) },
          )
        : {};
    const bundle = await packArtifactForShare(host, {
      artifactId: params.artifactId,
      version: params.version,
      reactRuntimeDistDir: this.options.reactRuntimeDistDir,
      reactRuntimeBytes: this.options.reactRuntimeBytes,
      renderedSvg: params.renderedSvg,
    });

    const nowIso = new Date(this.now()).toISOString();
    let shareRecord: ArtifactShareRecord;
    let accessCode: string | undefined;

    if (params.provider === "official") {
      const accountClient = this.requireAccountClient();
      const officialCtx = {
        accountClient,
        apiUrl: this.options.officialApiUrl,
        env: this.options.env,
        fetchImpl: this.options.fetchImpl,
        signal: context.signal,
      };
      const effectiveAccessMode = params.accessMode ?? existing?.accessMode ?? "public";
      const accessCodeParam =
        effectiveAccessMode === "code" && normalizedAccessCode !== undefined
          ? { accessCode: normalizedAccessCode }
          : {};
      const result = existing
        ? await updateOfficialShare(officialCtx, {
            remoteRef: existing.remoteRef,
            bundle,
            accessMode: effectiveAccessMode,
            ...accessCodeParam,
            ttlDays: params.ttlDays,
            ...officialRoute,
          })
        : await publishOfficialShare(officialCtx, {
            bundle,
            accessMode: effectiveAccessMode,
            ...accessCodeParam,
            ttlDays: params.ttlDays,
            ...officialRoute,
          });
      accessCode = result.accessCode;
      shareRecord = artifactShareRecordSchema.parse({
        artifactId: bundle.artifactId,
        provider: "official",
        remoteRef: result.remoteRef,
        shareUrl: result.shareUrl,
        accountId: accountClient.status().user?.id ?? null,
        titleSnapshot: bundle.title,
        publishedVersion: bundle.version,
        revision: result.revision,
        accessMode: result.accessMode,
        expiresAt: result.expiresAt,
        publishedAt: existing?.publishedAt ?? nowIso,
        updatedAt: nowIso,
      });
    } else {
      const credentials = this.requireCloudflareCredentials();
      const result = await deployCloudflareShare(
        {
          credentials,
          apiBaseUrl: this.options.cloudflareApiBaseUrl,
          fetchImpl: this.options.fetchImpl,
          signal: context.signal,
          onSubdomainDiscovered: (subdomain) => {
            this.credentials.updateCloudflareSubdomain(subdomain);
          },
        },
        {
          bundle,
          existingRemoteRef: existing?.remoteRef,
          accessMode: params.accessMode,
          ttlDays: params.ttlDays,
        },
      );
      shareRecord = artifactShareRecordSchema.parse({
        artifactId: bundle.artifactId,
        provider: "cloudflare_byo",
        remoteRef: result.remoteRef,
        shareUrl: result.shareUrl,
        accountId: credentials.accountId,
        titleSnapshot: bundle.title,
        publishedVersion: bundle.version,
        revision: existing ? existing.revision + 1 : 1,
        accessMode: "public",
        expiresAt: null,
        publishedAt: existing?.publishedAt ?? nowIso,
        updatedAt: nowIso,
      });
    }

    try {
      await host.request(ARTIFACTS_SHARES_UPSERT_METHOD, { share: shareRecord });
    } catch (upsertErr) {
      if (!existing) {
        if (params.provider === "official") {
          const accountClient = this.requireAccountClient();
          await revokeOfficialShare(
            {
              accountClient,
              apiUrl: this.options.officialApiUrl,
              env: this.options.env,
              fetchImpl: this.options.fetchImpl,
            },
            { remoteRef: shareRecord.remoteRef },
          ).catch(() => {});
        } else {
          const credentials = this.requireCloudflareCredentials();
          await revokeCloudflareShare(
            {
              credentials,
              apiBaseUrl: this.options.cloudflareApiBaseUrl,
              fetchImpl: this.options.fetchImpl,
            },
            { remoteRef: shareRecord.remoteRef },
          ).catch(() => {});
        }
      }
      throw upsertErr;
    }
    if (params.provider === "official") {
      this.invalidateOfficialProfileCache();
    }
    this.emitArtifactsChanged(bundle.artifactId, targetHostId);

    return {
      share: shareRecord,
      ...(accessCode !== undefined ? { accessCode } : {}),
    };
  }

  private async handleUpdate(
    args: Record<string, unknown>,
    context: RpcContext,
  ): Promise<ArtifactSharePublishResult> {
    assertAuthenticated(context);
    const params = artifactShareUpdateParamsSchema.parse(args ?? {});
    if (params.provider === "cloudflare_byo") {
      assertCloudflareV1Options({
        accessMode: params.accessMode,
        accessCode: params.accessCode,
        resetAccessCode: params.resetAccessCode,
        ttlDays: params.ttlDays,
        customSubdomain: params.customSubdomain,
        customPath: params.customPath,
      });
    }

    const normalizedAccessCode =
      params.provider === "official"
        ? normalizeOptionalOfficialAccessCode(params.accessCode)
        : undefined;

    const officialRoute =
      params.provider === "official"
        ? normalizeOfficialCustomRoute(
            { customSubdomain: params.customSubdomain, customPath: params.customPath },
            { allowPathWithoutSubdomain: true },
          )
        : {};

    const { host, targetHostId } = this.resolveTargetHost(params.hostId);
    const existingList = await this.listHostShares(host, {
      artifactId: params.artifactId,
      provider: params.provider,
    });
    const existing = existingList[0];
    if (!existing) {
      throw new RpcError(
        ARTIFACT_ERROR_CODES.NOT_FOUND,
        "No published share exists for this artifact and provider.",
      );
    }

    const isOfficialMetadataOnly =
      params.provider === "official" &&
      params.version !== undefined &&
      params.version === existing.publishedVersion &&
      params.renderedSvg === undefined;
    const bundle = isOfficialMetadataOnly
      ? undefined
      : await packArtifactForShare(host, {
          artifactId: params.artifactId,
          version: params.version,
          reactRuntimeDistDir: this.options.reactRuntimeDistDir,
          reactRuntimeBytes: this.options.reactRuntimeBytes,
          renderedSvg: params.renderedSvg,
        });
    const nowIso = new Date(this.now()).toISOString();
    let shareRecord: ArtifactShareRecord;
    let accessCode: string | undefined;

    if (params.provider === "official") {
      const accountClient = this.requireAccountClient();
      const effectiveAccessMode = params.accessMode ?? existing.accessMode;
      const result = await updateOfficialShare(
        {
          accountClient,
          apiUrl: this.options.officialApiUrl,
          env: this.options.env,
          fetchImpl: this.options.fetchImpl,
          signal: context.signal,
        },
        {
          remoteRef: existing.remoteRef,
          ...(bundle !== undefined ? { bundle } : { title: existing.titleSnapshot }),
          accessMode: params.accessMode,
          ...(effectiveAccessMode === "code" && normalizedAccessCode !== undefined
            ? { accessCode: normalizedAccessCode }
            : {}),
          resetAccessCode: params.resetAccessCode,
          ttlDays: params.ttlDays,
          ...officialRoute,
        },
      );
      accessCode = result.accessCode;
      shareRecord = artifactShareRecordSchema.parse({
        artifactId: bundle?.artifactId ?? existing.artifactId,
        provider: "official",
        remoteRef: result.remoteRef,
        shareUrl: result.shareUrl,
        accountId: accountClient.status().user?.id ?? existing.accountId,
        titleSnapshot: bundle?.title ?? existing.titleSnapshot,
        publishedVersion: bundle?.version ?? existing.publishedVersion,
        revision: result.revision,
        accessMode: result.accessMode,
        expiresAt: result.expiresAt,
        publishedAt: existing.publishedAt,
        updatedAt: nowIso,
      });
    } else {
      const credentials = this.requireCloudflareCredentials();
      const result = await deployCloudflareShare(
        {
          credentials,
          apiBaseUrl: this.options.cloudflareApiBaseUrl,
          fetchImpl: this.options.fetchImpl,
          signal: context.signal,
          onSubdomainDiscovered: (subdomain) => {
            this.credentials.updateCloudflareSubdomain(subdomain);
          },
        },
        {
          bundle: bundle!,
          existingRemoteRef: existing.remoteRef,
          accessMode: params.accessMode,
          resetAccessCode: params.resetAccessCode,
          ttlDays: params.ttlDays,
        },
      );
      shareRecord = artifactShareRecordSchema.parse({
        artifactId: bundle!.artifactId,
        provider: "cloudflare_byo",
        remoteRef: result.remoteRef,
        shareUrl: result.shareUrl,
        accountId: credentials.accountId,
        titleSnapshot: bundle!.title,
        publishedVersion: bundle!.version,
        revision: existing.revision + 1,
        accessMode: "public",
        expiresAt: null,
        publishedAt: existing.publishedAt,
        updatedAt: nowIso,
      });
    }

    await host.request(ARTIFACTS_SHARES_UPSERT_METHOD, { share: shareRecord });
    if (params.provider === "official") {
      this.invalidateOfficialProfileCache();
    }
    this.emitArtifactsChanged(shareRecord.artifactId, targetHostId);

    return {
      share: shareRecord,
      ...(accessCode !== undefined ? { accessCode } : {}),
    };
  }

  private async handleRevoke(
    args: Record<string, unknown>,
    context: RpcContext,
  ): Promise<{ readonly revoked: true; readonly artifactId: string; readonly provider: string }> {
    assertAuthenticated(context);
    const params = artifactShareRevokeParamsSchema.parse(args ?? {});
    const { host, targetHostId } = this.resolveTargetHost(params.hostId);
    const existingList = await this.listHostShares(host, {
      artifactId: params.artifactId,
      provider: params.provider,
    });
    const existing = existingList[0];

    if (existing) {
      if (params.provider === "official") {
        const accountClient = this.requireAccountClient();
        const currentUserId = accountClient.status().user?.id ?? null;
        if (existing.accountId && currentUserId !== existing.accountId) {
          throw new RpcError(
            ARTIFACT_ERROR_CODES.SHARE_AUTH_REQUIRED,
            "This share was published under a different CodexHost account. Sign in to the owning account before revoking.",
            { expectedAccountId: existing.accountId, currentAccountId: currentUserId },
          );
        }
        await revokeOfficialShare(
          {
            accountClient,
            apiUrl: this.options.officialApiUrl,
            env: this.options.env,
            fetchImpl: this.options.fetchImpl,
            signal: context.signal,
          },
          { remoteRef: existing.remoteRef },
        );
      } else {
        const credentials = this.requireCloudflareCredentials();
        if (existing.accountId && credentials.accountId !== existing.accountId) {
          throw new RpcError(
            ARTIFACT_ERROR_CODES.SHARE_AUTH_REQUIRED,
            "This share was published under a different Cloudflare account. Switch to the owning account before revoking.",
            { expectedAccountId: existing.accountId, currentAccountId: credentials.accountId },
          );
        }
        await revokeCloudflareShare(
          {
            credentials,
            apiBaseUrl: this.options.cloudflareApiBaseUrl,
            fetchImpl: this.options.fetchImpl,
            signal: context.signal,
          },
          { remoteRef: existing.remoteRef },
        );
      }
    }

    await host.request(ARTIFACTS_SHARES_REMOVE_METHOD, {
      artifactId: params.artifactId,
      provider: params.provider,
    });
    if (params.provider === "official") {
      this.invalidateOfficialProfileCache();
    }
    this.emitArtifactsChanged(params.artifactId, targetHostId);

    return {
      revoked: true,
      artifactId: params.artifactId,
      provider: params.provider,
    };
  }

  register(rpc: RpcRegistry): void {
    rpc.register(ARTIFACTS_SHARE_STATUS_METHOD, (args, context) =>
      this.handleStatus(args, context),
    );
    rpc.register(ARTIFACTS_SHARE_LIST_METHOD, (args, context) => this.handleList(args, context));
    rpc.register(ARTIFACTS_SHARE_PUBLISH_METHOD, (args, context) =>
      this.handlePublish(args, context),
    );
    rpc.register(ARTIFACTS_SHARE_UPDATE_METHOD, (args, context) =>
      this.handleUpdate(args, context),
    );
    rpc.register(ARTIFACTS_SHARE_REVOKE_METHOD, (args, context) =>
      this.handleRevoke(args, context),
    );
    rpc.register(ARTIFACTS_SHARE_OFFICIAL_PROFILE_METHOD, (_args, context) =>
      this.handleOfficialProfile(context),
    );
    rpc.register(ARTIFACTS_SHARE_SUBDOMAIN_CLAIM_METHOD, (args, context) =>
      this.handleSubdomainClaim(args, context),
    );
    rpc.register(ARTIFACTS_SHARE_SUBDOMAIN_RELEASE_METHOD, (args, context) =>
      this.handleSubdomainRelease(args, context),
    );
    rpc.register(ARTIFACTS_SHARE_PROVIDER_CONFIG_GET_METHOD, (_args, context) => {
      assertAuthenticated(context);
      return this.credentials.getCloudflareSummary();
    });
    rpc.register(ARTIFACTS_SHARE_PROVIDER_CONFIG_SET_METHOD, (args, context) => {
      assertAuthenticated(context);
      const params = artifactShareProviderConfigSetParamsSchema.parse(args ?? {});
      return this.credentials.setCloudflareCredentials({
        accountId: params.accountId,
        apiToken: params.apiToken,
        subdomain: params.subdomain,
      });
    });
    rpc.register(ARTIFACTS_SHARE_PROVIDER_CONFIG_CLEAR_METHOD, (_args, context) => {
      assertAuthenticated(context);
      return this.credentials.clearCloudflareCredentials();
    });
  }
}

export function createWebArtifactsSharing(
  options: WebArtifactsSharingOptions,
): WebArtifactsSharing {
  return new WebArtifactsSharing(options);
}
