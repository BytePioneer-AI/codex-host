import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { z } from "zod";
import { raceVersionedCatalog } from "@codexhost/harness-plugin-files";
import {
  ROLE_AVATAR_FILENAME_PATTERN,
  ROLE_CATALOG_ASSET_BASE_URLS,
  ROLE_CATALOG_MIRROR_URLS,
  ROLE_CATALOG_STATS_URL,
  ROLE_CATALOG_URL,
  ROLE_LIKES_MAX_PER_ROLE,
  materializedCatalogAvatar,
  roleCatalogDocumentSchema,
  roleSlugSchema,
  type CatalogRoleAvatar,
  type CustomRoleAvatar,
  type RoleCatalogDocument,
  type RoleSlug,
  type RolesCatalogResult,
  type RolesLikeResult,
} from "@codexhost/shared-contracts";
import { errorMessage } from "./desktop-rpc.js";

const CACHE_TTL_MS = 5 * 60 * 1_000;
const STALE_FALLBACK_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1_000;
const FETCH_TIMEOUT_MS = 8_000;
const PRIMARY_GRACE_MS = 2_000;
const LIKES_FETCH_TIMEOUT_MS = 4_000;
const LIKES_ATTACH_BUDGET_MS = 4_000;
const LOCAL_LIKES_SCHEMA_VERSION = 2;
const MAX_CATALOG_BYTES = 2 * 1024 * 1024;
const MAX_AVATAR_BYTES = 2 * 1024 * 1024;
const CATALOG_CACHE_FILENAME = ".catalog-cache.json";
const LOCAL_LIKES_FILENAME = ".likes.json";
const CATALOG_AVATARS_DIR = "catalog-avatars";
const CUSTOM_AVATARS_DIR = "role-avatars";

function detectImageExtension(bytes: Buffer): "png" | "jpg" | "webp" | undefined {
  if (
    bytes.length >= 8 &&
    bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
  ) {
    return "png";
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "jpg";
  }
  if (
    bytes.length >= 12 &&
    bytes.toString("latin1", 0, 4) === "RIFF" &&
    bytes.toString("latin1", 8, 12) === "WEBP"
  ) {
    return "webp";
  }
  return undefined;
}

function extensionMatchesDetected(filename: string, detected: "png" | "jpg" | "webp"): boolean {
  const lower = filename.toLowerCase();
  if (detected === "png") return lower.endsWith(".png");
  if (detected === "webp") return lower.endsWith(".webp");
  return lower.endsWith(".jpg") || lower.endsWith(".jpeg");
}

const diskCacheSchema = z.object({
  fetchedAt: z.iso.datetime(),
  document: roleCatalogDocumentSchema,
});

const localLikesRecordSchema = z.record(
  roleSlugSchema,
  z.number().int().min(0).max(ROLE_LIKES_MAX_PER_ROLE),
);

const localLikesFileSchema = z.object({
  version: z.literal(LOCAL_LIKES_SCHEMA_VERSION),
  likes: localLikesRecordSchema,
});

const remoteLikesResponseSchema = z.object({
  likes: z.record(z.string(), z.unknown()),
});

const remoteLikePostResponseSchema = z.object({
  likes: z.number().int().nonnegative(),
});

type CachedCatalog = z.infer<typeof diskCacheSchema>;

export interface RoleCatalogServiceOptions {
  readonly codexhostHome: string;
  readonly primaryUrl?: string;
  readonly mirrorUrls?: readonly string[];
  readonly urls?: readonly string[];
  readonly assetBaseUrls?: readonly string[];
  readonly statsUrl?: string | null;
  readonly fetchImpl?: typeof fetch;
  readonly cacheTtlMs?: number;
  readonly staleMaxAgeMs?: number;
  readonly timeoutMs?: number;
  readonly preferPrimaryGraceMs?: number;
  readonly now?: () => number;
  readonly diagnose?: (message: string) => void;
  readonly onCatalogRefreshed?: ((result: RolesCatalogResult) => void) | undefined;
}

function catalogGeneratedAtMs(document: RoleCatalogDocument): number {
  const parsed = Date.parse(document.generatedAt);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

async function atomicWrite(file: string, content: string | Uint8Array): Promise<void> {
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${randomUUID()}.tmp`;
  try {
    await writeFile(temp, content, { mode: 0o600, flag: "wx" });
    await rename(temp, file);
  } catch (error) {
    await unlink(temp).catch(() => undefined);
    throw error;
  }
}

function normalizeLikesRecord(raw: Record<string, unknown>): Record<string, number> {
  const result: Record<string, number> = {};
  for (const [slug, value] of Object.entries(raw)) {
    if (
      roleSlugSchema.safeParse(slug).success &&
      typeof value === "number" &&
      Number.isSafeInteger(value) &&
      value >= 0
    ) {
      result[slug] = value;
    }
  }
  return result;
}

async function raceUrls<T>(
  urls: readonly string[],
  timeoutMs: number,
  load: (url: string, signal: AbortSignal) => Promise<T>,
): Promise<T> {
  if (urls.length === 0) {
    throw new Error("No catalog URLs configured");
  }
  const controllers = urls.map(() => new AbortController());
  const abortOthers = (winnerIndex?: number) => {
    for (let i = 0; i < controllers.length; i += 1) {
      if (i !== winnerIndex) {
        controllers[i]!.abort();
      }
    }
  };

  const attempts = urls.map((url, index) => {
    const controller = controllers[index]!;
    const timer = setTimeout(() => {
      controller.abort(new DOMException(`Timed out after ${String(timeoutMs)}ms`, "TimeoutError"));
    }, timeoutMs);
    timer.unref?.();
    const promise = (async () => {
      try {
        const value = await load(url, controller.signal);
        return { index, value };
      } catch (error) {
        throw new Error(`${url}: ${errorMessage(error)}`, { cause: error });
      } finally {
        clearTimeout(timer);
      }
    })();
    promise.catch(() => undefined);
    return promise;
  });

  try {
    const winner = await Promise.any(attempts);
    abortOthers(winner.index);
    return winner.value;
  } catch (error) {
    abortOthers();
    if (error instanceof AggregateError) {
      const summary = error.errors.map((entry) => errorMessage(entry)).join("; ");
      throw new Error(summary || "No catalog URLs configured", { cause: error });
    }
    throw error;
  }
}

export class RoleCatalogService {
  readonly #cacheFile: string;
  readonly #likesFile: string;
  readonly #catalogAvatarsDir: string;
  readonly #customAvatarsDir: string;
  readonly #primaryUrl: string | undefined;
  readonly #mirrorUrls: readonly string[];
  readonly #assetBaseUrls: readonly string[];
  readonly #statsUrl: string | undefined;
  readonly #fetch: typeof fetch;
  readonly #cacheTtlMs: number;
  readonly #staleMaxAgeMs: number;
  readonly #timeoutMs: number;
  readonly #preferPrimaryGraceMs: number;
  readonly #now: () => number;
  readonly #diagnose: (message: string) => void;
  readonly #onCatalogRefreshed: ((result: RolesCatalogResult) => void) | undefined;
  #memoryCache: CachedCatalog | undefined;
  #inflight:
    { readonly refresh: boolean; readonly promise: Promise<RolesCatalogResult> } | undefined;
  #catalogGeneration = 0;
  #cacheWrittenGeneration = 0;
  #diskWriteQueue: Promise<void> = Promise.resolve();
  #remoteLikes:
    { readonly likes: Record<string, number>; readonly fetchedAtMs: number } | undefined;
  #likesInflight: Promise<Record<string, number> | undefined> | undefined;
  readonly #knownMinLikes = new Map<string, number>();
  #likeQueue: Promise<unknown> = Promise.resolve();

  constructor(options: RoleCatalogServiceOptions) {
    this.#cacheFile = join(options.codexhostHome, "roles", CATALOG_CACHE_FILENAME);
    this.#likesFile = join(options.codexhostHome, "roles", LOCAL_LIKES_FILENAME);
    this.#catalogAvatarsDir = join(options.codexhostHome, "roles", CATALOG_AVATARS_DIR);
    this.#customAvatarsDir = join(options.codexhostHome, CUSTOM_AVATARS_DIR);
    if (options.primaryUrl !== undefined) {
      this.#primaryUrl = options.primaryUrl;
      this.#mirrorUrls = options.mirrorUrls ?? [];
    } else if (options.urls !== undefined) {
      this.#primaryUrl = options.urls[0];
      this.#mirrorUrls = options.urls.slice(1);
    } else {
      this.#primaryUrl = ROLE_CATALOG_URL;
      this.#mirrorUrls = options.mirrorUrls ?? ROLE_CATALOG_MIRROR_URLS;
    }
    this.#assetBaseUrls = (options.assetBaseUrls ?? ROLE_CATALOG_ASSET_BASE_URLS).map((url) =>
      url.replace(/\/+$/u, ""),
    );
    this.#statsUrl =
      options.statsUrl === null
        ? undefined
        : (options.statsUrl ?? ROLE_CATALOG_STATS_URL).replace(/\/+$/u, "");
    this.#fetch = options.fetchImpl ?? globalThis.fetch;
    this.#cacheTtlMs = options.cacheTtlMs ?? CACHE_TTL_MS;
    this.#staleMaxAgeMs = options.staleMaxAgeMs ?? STALE_FALLBACK_MAX_AGE_MS;
    this.#timeoutMs = options.timeoutMs ?? FETCH_TIMEOUT_MS;
    this.#preferPrimaryGraceMs = options.preferPrimaryGraceMs ?? PRIMARY_GRACE_MS;
    this.#now = options.now ?? Date.now;
    this.#diagnose = options.diagnose ?? (() => undefined);
    this.#onCatalogRefreshed = options.onCatalogRefreshed;
  }

  async getCatalog(options?: {
    readonly refresh?: boolean | undefined;
  }): Promise<RolesCatalogResult> {
    const refresh = options?.refresh === true;
    const nowMs = this.#now();

    const likesPromise = this.#fetchLikes(refresh);
    const myLikesPromise = this.#readLocalLikes();

    const base = await this.#loadCatalogBase(refresh, nowMs);
    const [myLikes, likes] = await Promise.all([
      myLikesPromise,
      this.#awaitLikesBounded(likesPromise),
    ]);

    return {
      ...base,
      likes: this.#mergeKnownLikes(likes, myLikes),
      myLikes,
    };
  }

  likeRole(slug: RoleSlug): Promise<RolesLikeResult> {
    const run = this.#likeQueue.then(() => this.#likeRoleSerialized(slug));
    this.#likeQueue = run.catch(() => undefined);
    return run;
  }

  async #likeRoleSerialized(slug: RoleSlug): Promise<RolesLikeResult> {
    const myLikes = await this.#readLocalLikes();
    const currentMy = myLikes[slug] ?? 0;
    const currentKnown = Math.max(
      this.#remoteLikes?.likes[slug] ?? 0,
      this.#knownMinLikes.get(slug) ?? 0,
      currentMy,
    );

    if (currentMy >= ROLE_LIKES_MAX_PER_ROLE) {
      return {
        slug,
        likes: currentKnown,
        myLikes: ROLE_LIKES_MAX_PER_ROLE,
        maxLikes: ROLE_LIKES_MAX_PER_ROLE,
        limitReached: true,
      };
    }

    const nextMy = currentMy + 1;
    let nextLikes = currentKnown + 1;
    if (this.#statsUrl) {
      let response: Response;
      try {
        response = await this.#fetch(`${this.#statsUrl}/roles/like`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "application/json",
            "user-agent": "codexhost-role-catalog",
          },
          body: JSON.stringify({ slug, delta: 1 }),
          signal: AbortSignal.timeout(LIKES_FETCH_TIMEOUT_MS),
        });
      } catch (error) {
        const message = `Role like report failed for ${slug}: ${errorMessage(error)}`;
        this.#diagnose(message);
        throw new Error(message);
      }
      if (!response.ok) {
        const message = `Role like report failed for ${slug}: HTTP ${response.status}`;
        this.#diagnose(message);
        throw new Error(message);
      }
      const parsed = remoteLikePostResponseSchema.safeParse(await response.json());
      if (!parsed.success) {
        const message = `Role like report returned invalid payload for ${slug}`;
        this.#diagnose(message);
        throw new Error(message);
      }
      nextLikes = Math.max(parsed.data.likes, nextLikes);
    }

    const updatedLocal = { ...myLikes, [slug]: nextMy };
    await this.#writeLocalLikes(updatedLocal);

    this.#knownMinLikes.set(slug, nextLikes);
    if (this.#remoteLikes) {
      this.#remoteLikes = {
        ...this.#remoteLikes,
        likes: { ...this.#remoteLikes.likes, [slug]: nextLikes },
      };
    }

    return {
      slug,
      likes: nextLikes,
      myLikes: nextMy,
      maxLikes: ROLE_LIKES_MAX_PER_ROLE,
    };
  }

  async #loadCatalogBase(refresh: boolean, nowMs: number): Promise<RolesCatalogResult> {
    if (!refresh) {
      if (this.#memoryCache && this.#ageMs(this.#memoryCache, nowMs) < this.#cacheTtlMs) {
        return {
          roles: this.#memoryCache.document.roles,
          fetchedAt: this.#memoryCache.fetchedAt,
        };
      }
      const disk = await this.#readDiskCache();
      if (disk) {
        this.#adoptMemoryCacheIfFresher(disk);
        const current = this.#memoryCache ?? disk;
        if (this.#ageMs(current, nowMs) < this.#cacheTtlMs) {
          return {
            roles: current.document.roles,
            fetchedAt: current.fetchedAt,
          };
        }
      }
    }

    if (this.#inflight && (!refresh || this.#inflight.refresh)) {
      return this.#inflight.promise;
    }

    const run = this.#fetchWithFallback(refresh).finally(() => {
      if (this.#inflight?.promise === run) {
        this.#inflight = undefined;
      }
    });
    this.#inflight = { refresh, promise: run };
    return run;
  }

  async #fetchLikes(refresh: boolean): Promise<Record<string, number> | undefined> {
    if (!this.#statsUrl) return undefined;
    const nowMs = this.#now();
    if (!refresh && this.#remoteLikes && nowMs - this.#remoteLikes.fetchedAtMs < this.#cacheTtlMs) {
      return this.#remoteLikes.likes;
    }
    if (this.#likesInflight) {
      return this.#likesInflight;
    }
    const url = `${this.#statsUrl}/roles/likes.json`;
    const run = (async () => {
      try {
        const response = await this.#fetch(url, {
          method: "GET",
          headers: {
            accept: "application/json",
            "user-agent": "codexhost-role-catalog",
          },
          signal: AbortSignal.timeout(LIKES_FETCH_TIMEOUT_MS),
        });
        if (!response.ok) {
          this.#diagnose(`Role likes fetch failed: HTTP ${response.status}`);
          return this.#remoteLikes?.likes;
        }
        const parsed = remoteLikesResponseSchema.safeParse(await response.json());
        if (!parsed.success) {
          this.#diagnose("Role likes fetch returned invalid payload");
          return this.#remoteLikes?.likes;
        }
        const likes = normalizeLikesRecord(parsed.data.likes);
        this.#remoteLikes = { likes, fetchedAtMs: this.#now() };
        return likes;
      } catch (error) {
        this.#diagnose(`Role likes fetch failed: ${errorMessage(error)}`);
        return this.#remoteLikes?.likes;
      }
    })().finally(() => {
      if (this.#likesInflight === run) {
        this.#likesInflight = undefined;
      }
    });
    this.#likesInflight = run;
    return run;
  }

  async #awaitLikesBounded(
    likesPromise: Promise<Record<string, number> | undefined>,
  ): Promise<Record<string, number>> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const outcome = await Promise.race([
        likesPromise.then((likes) => ({ settled: true as const, likes })),
        new Promise<{ settled: false }>((resolve) => {
          timer = setTimeout(() => resolve({ settled: false }), LIKES_ATTACH_BUDGET_MS);
        }),
      ]);
      if (outcome.settled && outcome.likes) {
        return outcome.likes;
      }
      return this.#remoteLikes?.likes ?? {};
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  #mergeKnownLikes(
    remote: Record<string, number>,
    myLikes: Record<string, number>,
  ): Record<string, number> {
    const merged: Record<string, number> = { ...remote };
    for (const [slug, minCount] of this.#knownMinLikes) {
      merged[slug] = Math.max(merged[slug] ?? 0, minCount);
    }
    for (const [slug, mine] of Object.entries(myLikes)) {
      if (mine > 0) {
        merged[slug] = Math.max(merged[slug] ?? 0, mine);
      }
    }
    return merged;
  }

  #ageMs(entry: CachedCatalog, nowMs: number): number {
    const parsed = Date.parse(entry.fetchedAt);
    if (!Number.isFinite(parsed)) return Number.POSITIVE_INFINITY;
    return Math.max(0, nowMs - parsed);
  }

  #isFallbackEligible(entry: CachedCatalog, nowMs: number): boolean {
    return this.#ageMs(entry, nowMs) <= this.#staleMaxAgeMs;
  }

  #adoptMemoryCacheIfFresher(candidate: CachedCatalog): void {
    const nowMs = this.#now();
    const current =
      this.#memoryCache && this.#isFallbackEligible(this.#memoryCache, nowMs)
        ? this.#memoryCache
        : undefined;
    const currentMs = current ? catalogGeneratedAtMs(current.document) : 0;
    const candidateMs = catalogGeneratedAtMs(candidate.document);
    if (currentMs > 0 && candidateMs < currentMs) {
      return;
    }
    this.#memoryCache = candidate;
  }

  #pickFresherCache(
    first: CachedCatalog | undefined,
    second: CachedCatalog | undefined,
  ): CachedCatalog | undefined {
    if (!first) return second;
    if (!second) return first;
    return catalogGeneratedAtMs(second.document) > catalogGeneratedAtMs(first.document)
      ? second
      : first;
  }

  #notifyCatalogRefreshed(result: RolesCatalogResult): void {
    try {
      this.#onCatalogRefreshed?.(result);
    } catch {
      // Summary refresh is best-effort and never blocks the catalog request.
    }
  }

  async #fetchWithFallback(refresh: boolean): Promise<RolesCatalogResult> {
    const generation = ++this.#catalogGeneration;
    const startNowMs = this.#now();
    const eligibleMemory =
      this.#memoryCache && this.#isFallbackEligible(this.#memoryCache, startNowMs)
        ? this.#memoryCache
        : undefined;
    const diskCache = await this.#readDiskCache();
    const eligibleDisk =
      diskCache && this.#isFallbackEligible(diskCache, startNowMs) ? diskCache : undefined;
    const baselineGeneratedAtMs = Math.max(
      eligibleMemory ? catalogGeneratedAtMs(eligibleMemory.document) : 0,
      eligibleDisk ? catalogGeneratedAtMs(eligibleDisk.document) : 0,
    );
    const knownGeneratedAtMs = () => {
      const currentMemory =
        this.#memoryCache && this.#isFallbackEligible(this.#memoryCache, this.#now())
          ? this.#memoryCache
          : undefined;
      return Math.max(
        baselineGeneratedAtMs,
        currentMemory ? catalogGeneratedAtMs(currentMemory.document) : 0,
      );
    };

    const commitCache = async (
      document: RoleCatalogDocument,
    ): Promise<CachedCatalog | undefined> => {
      const candidateMs = catalogGeneratedAtMs(document);
      const knownMs = knownGeneratedAtMs();
      if (knownMs > 0 && candidateMs < knownMs) {
        return undefined;
      }
      const isStrictlyNewer = candidateMs > knownMs;
      if (generation < this.#cacheWrittenGeneration && !isStrictlyNewer) {
        return undefined;
      }
      this.#cacheWrittenGeneration = Math.max(this.#cacheWrittenGeneration, generation);
      const cached: CachedCatalog = {
        fetchedAt: new Date(this.#now()).toISOString(),
        document,
      };
      this.#memoryCache = cached;
      await this.#enqueueDiskCacheWrite(cached);
      return cached;
    };

    try {
      if (!this.#primaryUrl) {
        throw new Error("No catalog URLs configured");
      }
      const { result: document } = await raceVersionedCatalog({
        primaryUrl: this.#primaryUrl,
        mirrorUrls: this.#mirrorUrls,
        fetcher: (url, signal) => this.#fetchOne(url, signal, refresh),
        getTimestampMs: catalogGeneratedAtMs,
        minTimestampMs: knownGeneratedAtMs,
        preferPrimaryGraceMs: refresh ? this.#preferPrimaryGraceMs : 0,
        timeoutMs: this.#timeoutMs,
        onPrimaryFresher: (fresherDocument) => {
          void commitCache(fresherDocument).then((fresherCached) => {
            if (fresherCached) {
              this.#notifyCatalogRefreshed({
                roles: fresherCached.document.roles,
                fetchedAt: fresherCached.fetchedAt,
              });
            }
          });
        },
      });
      const committed = await commitCache(document);
      if (committed) {
        this.#notifyCatalogRefreshed({
          roles: committed.document.roles,
          fetchedAt: committed.fetchedAt,
        });
      }
      const active = committed ?? this.#memoryCache;
      return active
        ? { roles: active.document.roles, fetchedAt: active.fetchedAt }
        : { roles: document.roles, fetchedAt: new Date(this.#now()).toISOString() };
    } catch (error) {
      const summary = errorMessage(error) || "No catalog URLs configured";
      this.#diagnose(`Role catalog fetch failed: ${summary}`);

      const nowMs = this.#now();
      const latestDisk = await this.#readDiskCache();
      const fallback = this.#pickFresherCache(
        this.#memoryCache && this.#isFallbackEligible(this.#memoryCache, nowMs)
          ? this.#memoryCache
          : undefined,
        latestDisk && this.#isFallbackEligible(latestDisk, nowMs) ? latestDisk : eligibleDisk,
      );
      if (fallback && this.#isFallbackEligible(fallback, nowMs)) {
        this.#adoptMemoryCacheIfFresher(fallback);
        return {
          roles: fallback.document.roles,
          fetchedAt: fallback.fetchedAt,
          stale: true,
          error: summary,
        };
      }

      return {
        roles: [],
        fetchedAt: new Date(nowMs).toISOString(),
        error: summary,
      };
    }
  }

  async #fetchOne(
    url: string,
    signal: AbortSignal,
    refresh: boolean,
  ): Promise<RoleCatalogDocument> {
    const response = await this.#fetch(url, {
      method: "GET",
      headers: {
        accept: "application/json",
        "user-agent": "codexhost-role-catalog",
        ...(refresh ? { "cache-control": "no-cache" } : {}),
      },
      signal,
    });
    if (!response.ok) {
      void response.body?.cancel().catch(() => undefined);
      throw new Error(`HTTP ${String(response.status)}`);
    }
    const contentLength = Number(response.headers.get("content-length") ?? "0");
    if (Number.isFinite(contentLength) && contentLength > MAX_CATALOG_BYTES) {
      void response.body?.cancel().catch(() => undefined);
      throw new Error(`Catalog exceeds ${String(MAX_CATALOG_BYTES)} bytes`);
    }
    const text = await response.text();
    if (Buffer.byteLength(text, "utf8") > MAX_CATALOG_BYTES) {
      throw new Error(`Catalog exceeds ${String(MAX_CATALOG_BYTES)} bytes`);
    }
    return roleCatalogDocumentSchema.parse(JSON.parse(text));
  }

  async #readDiskCache(): Promise<CachedCatalog | undefined> {
    try {
      const text = await readFile(this.#cacheFile, "utf8");
      const parsed = diskCacheSchema.safeParse(JSON.parse(text));
      return parsed.success ? parsed.data : undefined;
    } catch {
      return undefined;
    }
  }

  #enqueueDiskCacheWrite(cached: CachedCatalog): Promise<void> {
    const run = this.#diskWriteQueue.then(() => this.#writeDiskCache(cached));
    this.#diskWriteQueue = run.catch(() => undefined);
    return run;
  }

  async #writeDiskCache(cached: CachedCatalog): Promise<void> {
    const nextMs = catalogGeneratedAtMs(cached.document);
    const existing = await this.#readDiskCache();
    const existingMs =
      existing && this.#isFallbackEligible(existing, this.#now())
        ? catalogGeneratedAtMs(existing.document)
        : 0;
    if (existingMs > 0 && nextMs < existingMs) {
      return;
    }
    try {
      await atomicWrite(this.#cacheFile, `${JSON.stringify(cached, null, 2)}\n`);
    } catch (error) {
      this.#diagnose(`Role catalog cache write failed: ${errorMessage(error)}`);
    }
  }

  async #readLocalLikes(): Promise<Record<string, number>> {
    try {
      const text = await readFile(this.#likesFile, "utf8");
      const parsed = localLikesFileSchema.safeParse(JSON.parse(text));
      return parsed.success ? parsed.data.likes : {};
    } catch {
      return {};
    }
  }

  /** Download (or copy from catalog cache) a curated `catalog:<file>` avatar into the local custom avatars directory. */
  async materializeCatalogAvatar(avatar: CatalogRoleAvatar): Promise<CustomRoleAvatar> {
    const filename = avatar.slice("catalog:".length);
    if (!ROLE_AVATAR_FILENAME_PATTERN.test(filename)) {
      throw new Error(`Invalid catalog avatar filename: ${filename}`);
    }
    const bytes = await this.#loadCatalogAvatarBytes(filename);
    const localRef = materializedCatalogAvatar(avatar);
    const localFilename = localRef.slice("custom:".length);
    await atomicWrite(join(this.#customAvatarsDir, localFilename), bytes);
    return localRef;
  }

  async #loadCatalogAvatarBytes(filename: string): Promise<Buffer> {
    const cachedPath = join(this.#catalogAvatarsDir, filename);
    try {
      const cached = await readFile(cachedPath);
      const detected = detectImageExtension(cached);
      if (
        cached.length > 0 &&
        cached.length <= MAX_AVATAR_BYTES &&
        detected !== undefined &&
        extensionMatchesDetected(filename, detected)
      ) {
        return cached;
      }
    } catch {
      /* cache miss */
    }

    const urls = this.#assetBaseUrls.map((base) => `${base}/${encodeURIComponent(filename)}`);
    try {
      const bytes = await raceUrls(urls, this.#timeoutMs, async (url, signal) => {
        const response = await this.#fetch(url, {
          method: "GET",
          headers: { "user-agent": "codexhost-role-catalog" },
          signal,
        });
        if (!response.ok) {
          void response.body?.cancel().catch(() => undefined);
          throw new Error(`HTTP ${String(response.status)}`);
        }
        const contentLength = Number(response.headers.get("content-length"));
        if (Number.isFinite(contentLength) && contentLength > MAX_AVATAR_BYTES) {
          void response.body?.cancel().catch(() => undefined);
          throw new Error(`Avatar exceeds ${String(MAX_AVATAR_BYTES)} bytes`);
        }
        const candidate = Buffer.from(await response.arrayBuffer());
        if (candidate.length === 0 || candidate.length > MAX_AVATAR_BYTES) {
          throw new Error(`Invalid avatar size (${String(candidate.length)} bytes)`);
        }
        const detected = detectImageExtension(candidate);
        if (detected === undefined || !extensionMatchesDetected(filename, detected)) {
          throw new Error("Invalid avatar image content");
        }
        return candidate;
      });
      await atomicWrite(cachedPath, bytes).catch((error: unknown) => {
        this.#diagnose(`Role catalog avatar cache write failed: ${errorMessage(error)}`);
      });
      return bytes;
    } catch (error) {
      throw new Error(`Failed to fetch catalog avatar ${filename}: ${errorMessage(error)}`, {
        cause: error,
      });
    }
  }

  async #writeLocalLikes(likes: Record<string, number>): Promise<void> {
    try {
      await atomicWrite(
        this.#likesFile,
        `${JSON.stringify({ version: LOCAL_LIKES_SCHEMA_VERSION, likes }, null, 2)}\n`,
      );
    } catch (error) {
      this.#diagnose(`Role likes cache write failed: ${errorMessage(error)}`);
    }
  }
}
