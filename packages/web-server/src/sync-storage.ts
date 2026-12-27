import type { SyncUsage } from "@codexhost/shared-contracts";

export interface SyncObjectMeta {
  key: string;
  etag: string;
  sizeBytes: number;
  updatedAt: number | string;
}

export interface SyncListResult {
  objects: SyncObjectMeta[];
  usedBytes: number;
  quotaBytes: number;
}

export type SyncGetResult =
  | { status: "not_found" }
  | { status: "not_modified"; etag: string }
  | { status: "ok"; body: Uint8Array; contentType: string; etag: string };

export interface SyncStorageBackend {
  list(signal?: AbortSignal): Promise<SyncListResult>;
  get(key: string, ifNoneMatch?: string, signal?: AbortSignal): Promise<SyncGetResult>;
  put(
    key: string,
    body: Uint8Array,
    contentType: string,
    ifMatch?: string,
    signal?: AbortSignal,
  ): Promise<SyncObjectMeta>;
  delete(key: string, signal?: AbortSignal): Promise<void>;
}

export class SyncStorageError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = "SyncStorageError";
  }
}

export class SyncPreconditionFailedError extends SyncStorageError {
  constructor(message = "Sync object changed remotely (HTTP 412)") {
    super(message, 412);
    this.name = "SyncPreconditionFailedError";
  }
}

export function isPreconditionFailedError(error: unknown): boolean {
  return (
    error instanceof SyncPreconditionFailedError ||
    (error instanceof SyncStorageError && error.status === 412)
  );
}

const SYNC_AVATAR_KEY_PATTERN = /^v1\/avatars\/[0-9a-f]{64}\.(?:png|jpg|jpeg|webp)$/u;
const ALLOWED_STATIC_SYNC_KEYS = new Set([
  "v1/roles.json",
  "v1/preferences.json",
  "v1/skills.json",
]);

export function assertValidSyncObjectKey(key: string): void {
  if (ALLOWED_STATIC_SYNC_KEYS.has(key) || SYNC_AVATAR_KEY_PATTERN.test(key)) {
    return;
  }
  throw new SyncStorageError(`Disallowed sync object key: ${key}`, 400);
}

export interface OfficialCloudSyncStorageClient {
  fetchAuthorized(path: string, init?: RequestInit): Promise<Response>;
}

export class OfficialCloudSyncStorage implements SyncStorageBackend {
  constructor(private readonly client: OfficialCloudSyncStorageClient) {}

  async list(signal?: AbortSignal): Promise<SyncListResult> {
    const response = await this.client.fetchAuthorized("/v1/sync/list", {
      method: "GET",
      ...(signal ? { signal } : {}),
    });
    if (!response.ok) {
      throw new SyncStorageError(
        `Sync list failed (HTTP ${String(response.status)})`,
        response.status,
      );
    }
    const payload = (await response.json()) as {
      objects?: SyncObjectMeta[];
      usedBytes?: number;
      quotaBytes?: number;
    };
    const objects = Array.isArray(payload.objects) ? payload.objects : [];
    const usedBytes = typeof payload.usedBytes === "number" ? payload.usedBytes : 0;
    const quotaBytes = typeof payload.quotaBytes === "number" ? payload.quotaBytes : 0;
    return { objects, usedBytes, quotaBytes };
  }

  async get(key: string, ifNoneMatch?: string, signal?: AbortSignal): Promise<SyncGetResult> {
    assertValidSyncObjectKey(key);
    const headers: Record<string, string> = {};
    if (ifNoneMatch) headers["if-none-match"] = ifNoneMatch;

    const response = await this.client.fetchAuthorized(
      `/v1/sync/object?key=${encodeURIComponent(key)}`,
      {
        method: "GET",
        headers,
        ...(signal ? { signal } : {}),
      },
    );

    if (response.status === 404) {
      void response.body?.cancel().catch(() => undefined);
      return { status: "not_found" };
    }
    if (response.status === 304) {
      void response.body?.cancel().catch(() => undefined);
      return {
        status: "not_modified",
        etag: response.headers.get("etag") ?? ifNoneMatch ?? "",
      };
    }
    if (!response.ok) {
      void response.body?.cancel().catch(() => undefined);
      throw new SyncStorageError(
        `Sync get '${key}' failed (HTTP ${String(response.status)})`,
        response.status,
      );
    }
    const body = new Uint8Array(await response.arrayBuffer());
    return {
      status: "ok",
      body,
      contentType: response.headers.get("content-type") ?? "application/octet-stream",
      etag: response.headers.get("etag") ?? "",
    };
  }

  async put(
    key: string,
    body: Uint8Array,
    contentType: string,
    ifMatch?: string,
    signal?: AbortSignal,
  ): Promise<SyncObjectMeta> {
    assertValidSyncObjectKey(key);
    const headers: Record<string, string> = {
      "content-type": contentType,
    };
    if (ifMatch !== undefined) {
      headers["if-match"] = ifMatch;
    }

    const response = await this.client.fetchAuthorized(
      `/v1/sync/object?key=${encodeURIComponent(key)}`,
      {
        method: "PUT",
        headers,
        body: Buffer.from(body),
        ...(signal ? { signal } : {}),
      },
    );

    if (response.status === 412) {
      void response.body?.cancel().catch(() => undefined);
      throw new SyncPreconditionFailedError(`Conflict updating '${key}' (HTTP 412)`);
    }
    if (!response.ok) {
      const detail = await response.text().catch(() => "");
      throw new SyncStorageError(
        `Sync put '${key}' failed (HTTP ${String(response.status)})${detail ? `: ${detail.slice(0, 200)}` : ""}`,
        response.status,
      );
    }
    return (await response.json()) as SyncObjectMeta;
  }

  async delete(key: string, signal?: AbortSignal): Promise<void> {
    assertValidSyncObjectKey(key);
    const response = await this.client.fetchAuthorized(
      `/v1/sync/object?key=${encodeURIComponent(key)}`,
      {
        method: "DELETE",
        ...(signal ? { signal } : {}),
      },
    );
    if (response.status === 404) {
      void response.body?.cancel().catch(() => undefined);
      return;
    }
    if (!response.ok) {
      void response.body?.cancel().catch(() => undefined);
      throw new SyncStorageError(
        `Sync delete '${key}' failed (HTTP ${String(response.status)})`,
        response.status,
      );
    }
  }
}

export function extractSyncUsage(list: SyncListResult): SyncUsage {
  return {
    usedBytes: Math.max(0, Math.floor(list.usedBytes)),
    quotaBytes: Math.max(0, Math.floor(list.quotaBytes)),
  };
}
