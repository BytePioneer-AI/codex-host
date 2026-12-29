import {
  ACCOUNT_RPC,
  ARTIFACTS_CREATE_USER_METHOD,
  ARTIFACTS_GET_METHOD,
  ARTIFACTS_SHARE_PUBLISH_METHOD,
  ARTIFACTS_SHARE_REVOKE_METHOD,
  ARTIFACTS_SHARE_STATUS_METHOD,
  ARTIFACTS_SHARE_SUBDOMAIN_CLAIM_METHOD,
  ARTIFACTS_SHARE_UPDATE_METHOD,
  ARTIFACTS_UPDATE_USER_EDIT_METHOD,
  REMOTE_PEERS_METHODS,
  REMOTE_PEER_USAGE_FORWARDED_METHODS,
  peerIdFromRemoteHostId,
  type ArtifactDetail,
  type ArtifactShareOfficialProfile,
  type ArtifactSharePublishResult,
  type ArtifactShareStatusResult,
} from "@codexhost/shared-contracts";

import type {
  RendererUsageStatisticsHost,
  RendererUsageStatisticsHostsProvider,
} from "./console/usage/usage-hosts.js";
import type { RendererUsageStatisticsRequest } from "./console/pages/usage-statistics.js";
import type { AnnualReportShareTransport } from "./console/annual-report/share-dialog.js";

/** Calls one Web server RPC (`api/<method>`), as the Web UI's own client does. */
export type WebServerCall = (
  method: string,
  args: Record<string, unknown>,
  signal?: AbortSignal,
) => Promise<unknown>;

export const webServerCall: WebServerCall = async (method, args, signal) => {
  const response = await fetch(`api/${method}`, {
    method: "POST",
    credentials: "same-origin",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      type: "client-request",
      rpcId: Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) =>
        byte.toString(16).padStart(2, "0"),
      ).join(""),
      method,
      payload: { args },
    }),
    ...(signal ? { signal } : {}),
  });
  if (!response.ok) throw new Error(`HTTP ${String(response.status)}`);
  const envelope = (await response.json()) as {
    result?:
      { ok: true; value: unknown } | { ok: false; error: { code?: string; message: string } };
  };
  if (!envelope.result) throw new Error(`Invalid response to ${method}`);
  if (!envelope.result.ok) {
    const err = new Error(envelope.result.error.message) as Error & { code?: string };
    if (typeof envelope.result.error.code === "string") err.code = envelope.result.error.code;
    throw err;
  }
  return envelope.result.value;
};

const FORWARDED: ReadonlySet<string> = new Set(REMOTE_PEER_USAGE_FORWARDED_METHODS);

/**
 * Usage statistics transport for the Web settings page: the local Host through its client
 * channel, and each paired computer (Peer) through the Web server, which forwards only the usage
 * page's own methods to that computer's Host. Each Host still aggregates only its own machine.
 */
export function createWebUsageStatisticsSource(options: {
  local: RendererUsageStatisticsRequest;
  call: WebServerCall;
}): { request: RendererUsageStatisticsRequest; hosts: RendererUsageStatisticsHostsProvider } {
  return {
    async request(method, params, hostId, signal) {
      const peerId = peerIdFromRemoteHostId(hostId);
      if (peerId === undefined) return options.local(method, params, hostId, signal);
      if (!FORWARDED.has(method)) throw new Error(`${method} is not available for ${hostId}`);
      return options.call(
        REMOTE_PEERS_METHODS.usage,
        {
          peerId,
          method,
          params: params ?? {},
        },
        signal,
      );
    },
    async hosts(signal) {
      const value = await options.call(REMOTE_PEERS_METHODS.list, {}, signal);
      const peers =
        value !== null && typeof value === "object" && "peers" in value
          ? (value as { peers?: unknown }).peers
          : undefined;
      if (!Array.isArray(peers)) return [];
      const hosts: RendererUsageStatisticsHost[] = [];
      for (const peer of peers as unknown[]) {
        if (peer === null || typeof peer !== "object") continue;
        const { hostId, name, enabled } = peer as Record<string, unknown>;
        // A disabled pairing is not a machine the user expects in the sum.
        if (typeof hostId !== "string" || enabled === false) continue;
        if (peerIdFromRemoteHostId(hostId) === undefined) continue;
        hosts.push(
          typeof name === "string" && name.length > 0 ? { hostId, label: name } : { hostId },
        );
      }
      return hosts;
    },
  };
}

function unwrapOfficialProfile(raw: unknown): ArtifactShareOfficialProfile | null {
  const candidate =
    typeof raw === "object" && raw !== null && "profile" in raw
      ? (raw as { profile?: unknown }).profile
      : raw;
  if (typeof candidate !== "object" || candidate === null) return null;
  const record = candidate as Record<string, unknown>;
  if (!Array.isArray(record.subdomains) || typeof record.baseDomain !== "string") return null;
  return candidate as ArtifactShareOfficialProfile;
}

/**
 * Web-server Artifact & public sharing transport for the Annual Journal Share Modal.
 * Registers the interactive HTML journal as a persistent `web` Artifact and publishes via
 * `*.chost.page` (or configured Cloudflare BYO).
 */
export function createWebAnnualReportShareTransport(
  call: WebServerCall,
): AnnualReportShareTransport {
  return {
    async getShareStatus(artifactId, signal) {
      const raw = await call(
        ARTIFACTS_SHARE_STATUS_METHOD,
        artifactId ? { artifactId } : {},
        signal,
      );
      return raw as ArtifactShareStatusResult;
    },
    async claimSubdomain(subdomain, signal) {
      const raw = await call(
        ARTIFACTS_SHARE_SUBDOMAIN_CLAIM_METHOD,
        { subdomain: subdomain.trim().toLowerCase() },
        signal,
      );
      const profile = unwrapOfficialProfile(raw);
      if (profile) return profile;
      // The claim RPC returns { subdomain, subdomains } without baseDomain; refresh status for full profile.
      try {
        const refreshed = (await call(ARTIFACTS_SHARE_STATUS_METHOD, {}, signal)) as
          ArtifactShareStatusResult | undefined;
        if (refreshed?.officialProfile) return refreshed.officialProfile;
      } catch {
        // Fall through to null so the caller can preserve the claimed subdomain locally.
      }
      return null;
    },
    async createWebArtifact(params, signal) {
      const raw = await call(
        ARTIFACTS_CREATE_USER_METHOD,
        {
          kind: "web",
          title: params.title,
          entryPath: "index.html",
          content: params.content,
          ...(params.note ? { note: params.note } : {}),
        },
        signal,
      );
      return raw as ArtifactDetail;
    },
    async updateWebArtifact(params, signal) {
      const raw = await call(
        ARTIFACTS_UPDATE_USER_EDIT_METHOD,
        {
          artifactId: params.artifactId,
          baseVersion: params.baseVersion,
          content: params.content,
          ...(params.note ? { note: params.note } : {}),
        },
        signal,
      );
      return raw as ArtifactDetail;
    },
    async getArtifact(artifactId, signal) {
      const raw = await call(ARTIFACTS_GET_METHOD, { artifactId }, signal);
      return (raw as ArtifactDetail | null) ?? null;
    },
    async publishShare(params, signal) {
      const raw = await call(
        ARTIFACTS_SHARE_PUBLISH_METHOD,
        {
          artifactId: params.artifactId,
          version: params.version,
          provider: params.provider,
          accessMode: params.accessMode,
          ...(params.ttlDays !== undefined ? { ttlDays: params.ttlDays } : {}),
          ...(params.customSubdomain !== undefined
            ? { customSubdomain: params.customSubdomain }
            : {}),
          ...(params.customPath !== undefined ? { customPath: params.customPath } : {}),
        },
        signal,
      );
      return raw as ArtifactSharePublishResult;
    },
    async updateShare(params, signal) {
      const raw = await call(
        ARTIFACTS_SHARE_UPDATE_METHOD,
        {
          artifactId: params.artifactId,
          version: params.version,
          provider: params.provider,
          remoteRef: params.remoteRef,
          ...(params.accessMode !== undefined ? { accessMode: params.accessMode } : {}),
          ...(params.ttlDays !== undefined ? { ttlDays: params.ttlDays } : {}),
          ...(params.resetAccessCode !== undefined
            ? { resetAccessCode: params.resetAccessCode }
            : {}),
          ...(params.customSubdomain !== undefined
            ? { customSubdomain: params.customSubdomain }
            : {}),
          ...(params.customPath !== undefined ? { customPath: params.customPath } : {}),
        },
        signal,
      );
      return raw as ArtifactSharePublishResult;
    },
    async revokeShare(params, signal) {
      const raw = await call(
        ARTIFACTS_SHARE_REVOKE_METHOD,
        {
          artifactId: params.artifactId,
          provider: params.provider,
          remoteRef: params.remoteRef,
        },
        signal,
      );
      return raw as { readonly revoked: boolean };
    },
    async startAccountLogin(signal) {
      const raw = await call(ACCOUNT_RPC.loginStart, {}, signal);
      const record = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : null;
      const candidate =
        record && typeof record.pendingDeviceCode === "object" && record.pendingDeviceCode !== null
          ? (record.pendingDeviceCode as Record<string, unknown>)
          : record;
      if (
        !candidate ||
        typeof candidate.userCode !== "string" ||
        typeof candidate.verificationUriComplete !== "string"
      ) {
        throw new Error("Invalid login response");
      }
      return {
        userCode: candidate.userCode,
        verificationUri:
          typeof candidate.verificationUri === "string"
            ? candidate.verificationUri
            : candidate.verificationUriComplete,
        verificationUriComplete: candidate.verificationUriComplete,
        expiresAt: typeof candidate.expiresAt === "string" ? candidate.expiresAt : "",
      };
    },
    async cancelAccountLogin(signal) {
      await call(ACCOUNT_RPC.loginCancel, {}, signal);
    },
    async getAccountStatus(signal) {
      const raw = await call(ACCOUNT_RPC.status, {}, signal);
      const record = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : null;
      const state =
        record?.state === "signed-in" || record?.state === "signing-in"
          ? record.state
          : "signed-out";
      const pendingRaw =
        record && typeof record.pendingDeviceCode === "object" && record.pendingDeviceCode !== null
          ? (record.pendingDeviceCode as Record<string, unknown>)
          : null;
      const pendingDeviceCode =
        pendingRaw &&
        typeof pendingRaw.userCode === "string" &&
        typeof pendingRaw.verificationUriComplete === "string"
          ? {
              userCode: pendingRaw.userCode,
              verificationUri:
                typeof pendingRaw.verificationUri === "string"
                  ? pendingRaw.verificationUri
                  : pendingRaw.verificationUriComplete,
              verificationUriComplete: pendingRaw.verificationUriComplete,
              expiresAt: typeof pendingRaw.expiresAt === "string" ? pendingRaw.expiresAt : "",
            }
          : null;
      return {
        state,
        pendingDeviceCode,
        lastError: typeof record?.lastError === "string" ? record.lastError : null,
      };
    },
  };
}
