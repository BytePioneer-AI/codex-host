import {
  lstat,
  mkdir,
  readdir,
  readFile,
  realpath,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises";
import { isIP } from "node:net";
import path from "node:path";
import {
  DESKTOP_EXTENSION_ASSET_MAX_BYTES,
  DESKTOP_EXTENSION_ICON_MAX_BYTES,
  DESKTOP_EXTENSION_SCREENSHOT_MAX_BYTES,
  HOST_EXTENSION_CATALOG_MIRROR_URL,
  HOST_EXTENSION_CATALOG_URL,
  HOST_EXTENSION_ZIP_MAX_BYTES,
  desktopExtensionHttpUrlSchema,
  desktopExtensionZipUrlSchema,
  hostExtensionCatalogSchema,
  hostExtensionIdSchema,
  hostExtensionInstallSourceSchema,
  hostExtensionProvenanceSchema,
  hostExtensionResourcePathSchema,
  hostExtensionsCatalogResultSchema,
  tryCompareExtensionVersions,
  type HostExtensionInstallSource,
  type HostExtensionProvenance,
  type HostExtensionsCatalogResult,
} from "@codexhost/shared-contracts";
import {
  downloadExtensionBytes,
  ExtensionDownloadError,
  ExtensionHttpError,
} from "./desktop-extension-download.js";
import { readExtensionZip } from "./extension-zip.js";
import { stageHostExtension, type HostExtensionCommitExpectation } from "./host-extension-files.js";
import { privateExtensionDirectory, readHostFile, utf8 } from "./host-extension-io.js";
import { readLocalHostPackage, sha256 } from "./host-extension-package.js";
import { renameWithWindowsRetry } from "./rename-with-windows-retry.js";
import { raceVersionedCatalog } from "./versioned-catalog-race.js";

const TTL = 5 * 60 * 1000;
const STALE_FALLBACK_MAX_AGE_MS = 30 * 60 * 1000;
const DISK_CATALOG_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const CATALOG_TIMEOUT_MS = 12_000;
const CATALOG_RETRIES = 1;
const CATALOG_PRIMARY_GRACE_MS = 2_000;
const GITHUB_RELEASE_TIMEOUT_MS = 15_000;
const GITHUB_RELEASE_RETRIES = 1;
const ZIP_TIMEOUT_MS = 60_000;
const ZIP_IDLE_TIMEOUT_MS = 15_000;
const ZIP_RETRIES = 2;
const ICON_TIMEOUT_MS = 12_000;
const ICON_RETRIES = 1;
const ICON_MEMORY_LIMIT = 200;
const ICON_DISK_LIMIT = 256;
const SCREENSHOT_TIMEOUT_MS = 15_000;
const SCREENSHOT_RETRIES = 1;
const SCREENSHOT_MEMORY_LIMIT = 64;
const SCREENSHOT_DISK_LIMIT = 96;
const IMAGE_FAIL_BACKOFF_MS = 60_000;
const STATS_MAX_BYTES = 256 * 1024;
const STATS_TIMEOUT_MS = 2_000;
const STATS_INLINE_GRACE_MS = 600;
const httpsDownload = (url: URL) => url.protocol === "https:" && !url.username && !url.password;

function isPrivateOrLoopbackIPv4(a: number, b: number): boolean {
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168)
  );
}

function parseIPv6Groups(host: string): number[] | null {
  let normalized = host;
  const lastColon = normalized.lastIndexOf(":");
  if (lastColon !== -1 && normalized.slice(lastColon + 1).includes(".")) {
    const ipv4Parts = normalized
      .slice(lastColon + 1)
      .split(".")
      .map(Number);
    if (ipv4Parts.length !== 4 || ipv4Parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255))
      return null;
    const high = ((ipv4Parts[0]! << 8) | ipv4Parts[1]!).toString(16);
    const low = ((ipv4Parts[2]! << 8) | ipv4Parts[3]!).toString(16);
    normalized = `${normalized.slice(0, lastColon + 1)}${high}:${low}`;
  }
  const parts = normalized.split("::");
  if (parts.length > 2) return null;
  const parseSide = (side: string) =>
    side ? side.split(":").map((segment) => Number.parseInt(segment, 16)) : [];
  const left = parseSide(parts[0]!);
  const right = parts.length === 2 ? parseSide(parts[1]!) : [];
  if ([...left, ...right].some((n) => !Number.isInteger(n) || n < 0 || n > 0xffff)) return null;
  if (parts.length === 1) return left.length === 8 ? left : null;
  const missing = 8 - left.length - right.length;
  if (missing < 1) return null;
  return [...left, ...Array<number>(missing).fill(0), ...right];
}

function isPrivateOrLoopbackHostname(rawHostname: string): boolean {
  const unbracketed =
    rawHostname.startsWith("[") && rawHostname.endsWith("]")
      ? rawHostname.slice(1, -1)
      : rawHostname;
  const host = unbracketed.toLowerCase().replace(/\.+$/u, "");
  if (!host || host === "localhost" || host.endsWith(".localhost")) return true;
  const ipVersion = isIP(host);
  if (ipVersion === 4) {
    const octets = host.split(".").map(Number);
    return octets.length !== 4 || isPrivateOrLoopbackIPv4(octets[0]!, octets[1]!);
  }
  if (ipVersion === 6) {
    const groups = parseIPv6Groups(host);
    if (!groups) return true;
    const isZeroPrefix7 = groups.slice(0, 7).every((g) => g === 0);
    if (isZeroPrefix7 && (groups[7] === 0 || groups[7] === 1)) return true;
    if ((groups[0]! & 0xfe00) === 0xfc00) return true; // fc00::/7
    if ((groups[0]! & 0xffc0) === 0xfe80) return true; // fe80::/10
    if (groups.slice(0, 5).every((g) => g === 0) && groups[5] === 0xffff) {
      return isPrivateOrLoopbackIPv4(groups[6]! >> 8, groups[6]! & 0xff);
    }
  }
  return false;
}

const publicHttpsDownload = (url: URL) =>
  httpsDownload(url) && !isPrivateOrLoopbackHostname(url.hostname);
const githubDownload = (url: URL) =>
  httpsDownload(url) &&
  [
    "https://github.com",
    "https://api.github.com",
    "https://codeload.github.com",
    "https://objects.githubusercontent.com",
    "https://release-assets.githubusercontent.com",
  ].includes(url.origin);
const CATALOG_SCOPE_MEMORY_LIMIT = 32;

interface CatalogScopeState {
  cache?: { result: HostExtensionsCatalogResult; expires: number; staleUntil: number } | undefined;
  pending?: { forceRefresh: boolean; promise: Promise<HostExtensionsCatalogResult> } | undefined;
  catalogGeneration: number;
  cacheWrittenGeneration: number;
  diskCatalogWriteQueue: Promise<void>;
  released?: boolean;
}

const catalogScopes = new Map<string, CatalogScopeState>();

/** After the last user of this directory closes, drain writes before removing it. */
export async function releaseHostExtensionCatalog(dataDir: string): Promise<void> {
  const prefix = `${path.resolve(dataDir)}\0`;
  const writes: Promise<void>[] = [];
  for (const [key, scope] of catalogScopes) {
    if (!key.startsWith(prefix)) continue;
    // A late primary response or stats backfill can outlive the foreground fetch.
    scope.released = true;
    catalogScopes.delete(key);
    writes.push(scope.diskCatalogWriteQueue);
  }
  await Promise.all(writes);
}

function resolveCatalogScope(
  dataDir: string | undefined,
  primaryUrl: string,
  mirrorUrl: string | undefined,
): CatalogScopeState {
  const normalizedDataDir = dataDir ? path.resolve(dataDir) : "";
  const key = `${normalizedDataDir}\0${primaryUrl}\0${mirrorUrl ?? ""}`;
  let state = catalogScopes.get(key);
  if (state) {
    catalogScopes.delete(key);
    catalogScopes.set(key, state);
    return state;
  }
  state = {
    catalogGeneration: 0,
    cacheWrittenGeneration: 0,
    diskCatalogWriteQueue: Promise.resolve(),
  };
  catalogScopes.set(key, state);
  if (catalogScopes.size > CATALOG_SCOPE_MEMORY_LIMIT) {
    for (const [oldestKey, oldestState] of catalogScopes) {
      if (oldestKey !== key && !oldestState.pending) {
        catalogScopes.delete(oldestKey);
        if (catalogScopes.size <= CATALOG_SCOPE_MEMORY_LIMIT) break;
      }
    }
  }
  return state;
}
interface LiveDownloadStats {
  readonly downloads: ReadonlyMap<string, number>;
  readonly downloads7d?: ReadonlyMap<string, number> | undefined;
  readonly likes?: ReadonlyMap<string, number> | undefined;
}
let lastKnownDownloadStats: { url: string; stats: LiveDownloadStats; expires: number } | undefined;

export type CatalogIconMimeType = "image/png" | "image/jpeg" | "image/webp";
export interface CachedCatalogIcon {
  readonly mimeType: CatalogIconMimeType;
  readonly bytes: Buffer;
}
export type CachedCatalogScreenshot = CachedCatalogIcon;

const PNG_SIG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const JPEG_SIG = Buffer.from([0xff, 0xd8, 0xff]);
const RIFF_SIG = Buffer.from("RIFF");
const WEBP_SIG = Buffer.from("WEBP");
const ALLOWED_CATALOG_IMAGE_CONTENT_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
  "application/octet-stream",
]);

function isAllowedCatalogImageContentType(contentType: string | null): boolean {
  if (!contentType) return true;
  const mediaType = contentType.split(";", 1)[0]?.trim().toLowerCase();
  return !mediaType || ALLOWED_CATALOG_IMAGE_CONTENT_TYPES.has(mediaType);
}

function detectRasterMimeType(bytes: Buffer): CatalogIconMimeType | null {
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(PNG_SIG)) return "image/png";
  if (bytes.length >= 3 && bytes.subarray(0, 3).equals(JPEG_SIG)) return "image/jpeg";
  if (
    bytes.length >= 12 &&
    bytes.subarray(0, 4).equals(RIFF_SIG) &&
    bytes.subarray(8, 12).equals(WEBP_SIG)
  ) {
    return "image/webp";
  }
  return null;
}

function createCatalogImageCache({
  cacheSubdir,
  maxBytes,
  memoryLimit,
  diskLimit,
  label,
  timeoutMs,
  retries,
  allowContentType,
}: {
  cacheSubdir: string;
  maxBytes: number;
  memoryLimit: number;
  diskLimit: number;
  label: "icon" | "screenshot";
  timeoutMs: number;
  retries: number;
  allowContentType?: ((contentType: string | null) => boolean) | undefined;
}) {
  const memoryCache = new Map<string, CachedCatalogIcon>();
  const pendingDownloads = new Map<string, Promise<CachedCatalogIcon>>();
  const retryAt = new Map<string, number>();
  const pruneInFlight = new Set<string>();

  const remember = (memKey: string, image: CachedCatalogIcon): CachedCatalogIcon => {
    memoryCache.delete(memKey);
    memoryCache.set(memKey, image);
    if (memoryCache.size > memoryLimit) {
      const oldest = memoryCache.keys().next().value;
      if (oldest !== undefined) memoryCache.delete(oldest);
    }
    return image;
  };

  const pruneDiskCache = (cacheDir: string): void => {
    if (diskLimit <= 0 || pruneInFlight.has(cacheDir)) return;
    pruneInFlight.add(cacheDir);
    void (async () => {
      try {
        const names = await readdir(cacheDir);
        const imgFiles = names.filter((name) => name.endsWith(".img"));
        if (imgFiles.length <= diskLimit) return;
        const stats = await Promise.all(
          imgFiles.map(async (name) => {
            const fullPath = path.join(cacheDir, name);
            const info = await stat(fullPath).catch(() => undefined);
            return info?.isFile() ? { fullPath, mtimeMs: info.mtimeMs } : undefined;
          }),
        );
        const files = stats
          .filter((entry): entry is { fullPath: string; mtimeMs: number } => entry !== undefined)
          .sort((a, b) => a.mtimeMs - b.mtimeMs);
        const excess = files.length - diskLimit;
        for (let i = 0; i < excess; i += 1) {
          await unlink(files[i]!.fullPath).catch(() => undefined);
        }
      } catch {
        // Best-effort bounded disk cache eviction.
      } finally {
        pruneInFlight.delete(cacheDir);
      }
    })();
  };

  async function fetchCachedImage({
    dataDir,
    url,
    id,
    version,
    signal,
  }: {
    dataDir: string;
    url: string;
    id?: string | undefined;
    version?: string | undefined;
    signal?: AbortSignal | undefined;
  }): Promise<CachedCatalogIcon> {
    if (id !== undefined && !hostExtensionIdSchema.safeParse(id).success) {
      throw new ExtensionDownloadError(`Invalid catalog ${label} extension id`);
    }
    const parsedUrl = desktopExtensionHttpUrlSchema.safeParse(url);
    if (!parsedUrl.success) {
      throw new ExtensionDownloadError("Expected a credential-free HTTP(S) URL");
    }
    const targetUrl = new URL(parsedUrl.data);
    if (!httpsDownload(targetUrl)) {
      throw new ExtensionDownloadError(`Catalog ${label} must use HTTPS`);
    }
    if (isPrivateOrLoopbackHostname(targetUrl.hostname)) {
      throw new ExtensionDownloadError("Unsafe download URL");
    }
    const normalizedVersion = version?.trim() ?? "";
    const keyMaterial =
      id !== undefined ? `${id}\0${normalizedVersion}\0${targetUrl.href}` : targetUrl.href;
    const hash = sha256(Buffer.from(keyMaterial, "utf8"));
    const resolvedDataDir = path.resolve(dataDir);
    const memKey = `${resolvedDataDir}\0${hash}`;
    const memoryHit = memoryCache.get(memKey);
    if (memoryHit) {
      return remember(memKey, memoryHit);
    }

    const cacheDir = path.join(resolvedDataDir, "cache", cacheSubdir);
    const diskFile = path.join(cacheDir, `${hash}.img`);
    const diskInfo = await stat(diskFile).catch(() => undefined);
    if (diskInfo?.isFile() && diskInfo.size > 0 && diskInfo.size <= maxBytes) {
      const diskBytes = await readFile(diskFile).catch(() => undefined);
      if (diskBytes && diskBytes.length <= maxBytes) {
        const mimeType = detectRasterMimeType(diskBytes);
        if (mimeType) {
          return remember(memKey, { mimeType, bytes: diskBytes });
        }
      }
    }

    const retryUntil = retryAt.get(memKey);
    if (retryUntil !== undefined && Date.now() < retryUntil) {
      throw new ExtensionDownloadError(`Catalog ${label} temporarily unavailable`);
    }

    let flight = pendingDownloads.get(memKey);
    if (!flight) {
      const created: Promise<CachedCatalogIcon> = (async (): Promise<CachedCatalogIcon> => {
        try {
          const bytes = await downloadExtensionBytes(
            targetUrl.href,
            maxBytes,
            { accept: "image/webp,image/png,image/jpeg,*/*;q=0.5" },
            {
              allowUrl: publicHttpsDownload,
              allowContentType,
              timeoutMs,
              retries,
            },
          );
          const mimeType = detectRasterMimeType(bytes);
          if (!mimeType) {
            throw new ExtensionDownloadError(`Unsupported catalog ${label} image signature`);
          }
          retryAt.delete(memKey);
          const entry = remember(memKey, { mimeType, bytes });
          await atomicWriteFile(diskFile, bytes).catch(() => undefined);
          pruneDiskCache(cacheDir);
          return entry;
        } catch (error) {
          retryAt.set(memKey, Date.now() + IMAGE_FAIL_BACKOFF_MS);
          throw error;
        }
      })().finally(() => {
        if (pendingDownloads.get(memKey) === created) pendingDownloads.delete(memKey);
      });
      created.catch(() => undefined);
      pendingDownloads.set(memKey, created);
      flight = created;
    }

    return raceWithSignal(flight, signal);
  }

  return {
    fetch: fetchCachedImage,
    clearMemory(dataDir?: string): void {
      if (!dataDir) {
        memoryCache.clear();
        retryAt.clear();
        return;
      }
      const prefix = `${path.resolve(dataDir)}\0`;
      for (const key of [...memoryCache.keys()]) {
        if (key.startsWith(prefix)) memoryCache.delete(key);
      }
      for (const key of [...retryAt.keys()]) {
        if (key.startsWith(prefix)) retryAt.delete(key);
      }
    },
  };
}

const catalogIconImageCache = createCatalogImageCache({
  cacheSubdir: "extension-icons",
  maxBytes: DESKTOP_EXTENSION_ICON_MAX_BYTES,
  memoryLimit: ICON_MEMORY_LIMIT,
  diskLimit: ICON_DISK_LIMIT,
  label: "icon",
  timeoutMs: ICON_TIMEOUT_MS,
  retries: ICON_RETRIES,
});

const catalogScreenshotImageCache = createCatalogImageCache({
  cacheSubdir: "extension-screenshots",
  maxBytes: DESKTOP_EXTENSION_SCREENSHOT_MAX_BYTES,
  memoryLimit: SCREENSHOT_MEMORY_LIMIT,
  diskLimit: SCREENSHOT_DISK_LIMIT,
  label: "screenshot",
  timeoutMs: SCREENSHOT_TIMEOUT_MS,
  retries: SCREENSHOT_RETRIES,
  allowContentType: isAllowedCatalogImageContentType,
});

async function atomicWriteFile(filePath: string, data: Buffer | string): Promise<void> {
  const dir = path.dirname(filePath);
  const tempPath = `${filePath}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 10)}`;
  try {
    await mkdir(dir, { recursive: true });
    await writeFile(tempPath, data);
    await renameWithWindowsRetry(tempPath, filePath);
  } catch {
    await unlink(tempPath).catch(() => undefined);
  }
}

function catalogDiskCachePath(dataDir: string): string {
  return path.join(dataDir, "cache", "host-extension-catalog.v2.json");
}

async function readDiskCatalogCache(
  dataDir: string,
  allowedCatalogUrls?: readonly string[],
): Promise<HostExtensionsCatalogResult | undefined> {
  try {
    const raw = await readFile(catalogDiskCachePath(dataDir), "utf8");
    const parsed = hostExtensionsCatalogResultSchema.safeParse(JSON.parse(raw));
    if (!parsed.success) return undefined;
    if (
      allowedCatalogUrls &&
      allowedCatalogUrls.length > 0 &&
      !allowedCatalogUrls.includes(parsed.data.catalogUrl)
    ) {
      return undefined;
    }
    const fetchedAtMs = Date.parse(parsed.data.fetchedAt);
    if (Number.isFinite(fetchedAtMs) && Date.now() - fetchedAtMs > DISK_CATALOG_MAX_AGE_MS) {
      return undefined;
    }
    return parsed.data;
  } catch {
    return undefined;
  }
}

async function writeDiskCatalogCache(
  dataDir: string | undefined,
  result: HostExtensionsCatalogResult,
  allowedCatalogUrls: readonly string[],
): Promise<void> {
  if (!dataDir) return;
  const nextMs = catalogGeneratedAtMs(result);
  const existing = await readDiskCatalogCache(dataDir, allowedCatalogUrls);
  const existingMs = existing ? catalogGeneratedAtMs(existing) : 0;
  if (existingMs > 0 && nextMs < existingMs) return;
  await atomicWriteFile(catalogDiskCachePath(dataDir), JSON.stringify(result));
}

function enqueueDiskCatalogWrite(
  scope: CatalogScopeState,
  dataDir: string | undefined,
  result: HostExtensionsCatalogResult,
  allowedCatalogUrls: readonly string[],
): void {
  if (!dataDir || scope.released) return;
  const run = scope.diskCatalogWriteQueue.then(() =>
    writeDiskCatalogCache(dataDir, result, allowedCatalogUrls),
  );
  scope.diskCatalogWriteQueue = run.catch(() => undefined);
}

export async function fetchCachedCatalogIcon({
  dataDir,
  iconUrl,
  id,
  version,
  signal,
}: {
  dataDir: string;
  iconUrl: string;
  id?: string | undefined;
  version?: string | undefined;
  signal?: AbortSignal | undefined;
}): Promise<CachedCatalogIcon> {
  return catalogIconImageCache.fetch({ dataDir, url: iconUrl, id, version, signal });
}

export function clearCatalogIconMemoryCache(dataDir?: string): void {
  catalogIconImageCache.clearMemory(dataDir);
}

export async function fetchCachedCatalogScreenshot({
  dataDir,
  screenshotUrl,
  id,
  version,
  signal,
}: {
  dataDir: string;
  screenshotUrl: string;
  id?: string | undefined;
  version?: string | undefined;
  signal?: AbortSignal | undefined;
}): Promise<CachedCatalogScreenshot> {
  return catalogScreenshotImageCache.fetch({ dataDir, url: screenshotUrl, id, version, signal });
}

function raceWithSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted)
    return Promise.reject(new ExtensionDownloadError("Download aborted", { cause: signal.reason }));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () =>
      reject(new ExtensionDownloadError("Download aborted", { cause: signal.reason }));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

function catalogGeneratedAtMs(result: HostExtensionsCatalogResult): number {
  const parsed = Date.parse(result.generatedAt);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

function meetsMinimumVersion(candidate: string, minVersion: string): boolean {
  const cmp = tryCompareExtensionVersions(candidate, minVersion);
  return cmp !== null ? cmp >= 0 : candidate.trim() === minVersion.trim();
}

function isNewerThanCurrentVersion(candidate: string, currentVersion: string): boolean {
  const cmp = tryCompareExtensionVersions(candidate, currentVersion);
  return cmp !== null ? cmp > 0 : candidate.trim() !== currentVersion.trim();
}

async function fetchCatalogFrom(
  catalogUrl: string,
  signal: AbortSignal,
  forceRefresh: boolean,
): Promise<HostExtensionsCatalogResult> {
  const bytes = await downloadExtensionBytes(
    catalogUrl,
    2 * 1024 * 1024,
    {
      accept: "application/json",
      ...(forceRefresh ? { "cache-control": "no-cache" } : {}),
    },
    {
      signal,
      allowUrl: (url) => url.origin === new URL(catalogUrl).origin && httpsDownload(url),
      timeoutMs: CATALOG_TIMEOUT_MS,
      retries: CATALOG_RETRIES,
    },
  );
  return {
    ...hostExtensionCatalogSchema.parse(JSON.parse(utf8.decode(bytes))),
    catalogUrl,
    fetchedAt: new Date().toISOString(),
    cached: false,
  };
}

function resolveCatalogUrls(environment: NodeJS.ProcessEnv = process.env): {
  primaryUrl: string;
  mirrorUrl: string | undefined;
} {
  const configuredPrimary = environment.CODEXHOST_DESKTOP_EXTENSIONS_CATALOG_URL?.trim();
  if (configuredPrimary) {
    const parsedPrimary = desktopExtensionHttpUrlSchema.safeParse(configuredPrimary);
    if (parsedPrimary.success && httpsDownload(new URL(parsedPrimary.data))) {
      const configuredMirror = environment.CODEXHOST_DESKTOP_EXTENSIONS_CATALOG_MIRROR_URL?.trim();
      const parsedMirror = configuredMirror
        ? desktopExtensionHttpUrlSchema.safeParse(configuredMirror)
        : undefined;
      const mirrorUrl =
        parsedMirror?.success && httpsDownload(new URL(parsedMirror.data))
          ? parsedMirror.data
          : undefined;
      return { primaryUrl: parsedPrimary.data, mirrorUrl };
    }
  }
  return {
    primaryUrl: HOST_EXTENSION_CATALOG_URL,
    mirrorUrl: HOST_EXTENSION_CATALOG_MIRROR_URL,
  };
}

async function raceCatalog(
  urls: { readonly primaryUrl: string; readonly mirrorUrl: string | undefined },
  forceRefresh: boolean,
  minTimestampMs: () => number,
  onPrimaryFresher?: (result: HostExtensionsCatalogResult) => void,
  acceptCandidate?: (result: HostExtensionsCatalogResult) => boolean,
): Promise<{ result: HostExtensionsCatalogResult; fromMirror: boolean }> {
  const { primaryUrl, mirrorUrl } = urls;
  try {
    const { result, fromMirror } = await raceVersionedCatalog({
      primaryUrl,
      mirrorUrls: mirrorUrl ? [mirrorUrl] : [],
      fetcher: (url, signal) => fetchCatalogFrom(url, signal, forceRefresh),
      getTimestampMs: catalogGeneratedAtMs,
      minTimestampMs,
      acceptCandidate,
      preferPrimaryGraceMs: forceRefresh ? CATALOG_PRIMARY_GRACE_MS : 0,
      onPrimaryFresher,
    });
    return { result, fromMirror };
  } catch (cause) {
    throw new Error("Host extension catalog unavailable", { cause });
  }
}

function parseDownloadCountMap(raw: unknown): ReadonlyMap<string, number> | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const counts = new Map<string, number>();
  for (const [id, count] of Object.entries(raw)) {
    if (typeof count === "number" && Number.isSafeInteger(count) && count >= 0) {
      counts.set(id, count);
    }
  }
  return counts;
}

function parseExtensionLikesMap(raw: unknown): ReadonlyMap<string, number> | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const counts = new Map<string, number>();
  for (const [id, count] of Object.entries(raw)) {
    if (
      hostExtensionIdSchema.safeParse(id).success &&
      typeof count === "number" &&
      Number.isSafeInteger(count) &&
      count >= 0
    ) {
      counts.set(id, count);
    }
  }
  return counts;
}

async function fetchLiveDownloadStats(
  statsUrl: string | undefined,
  forceRefresh: boolean,
): Promise<LiveDownloadStats | undefined> {
  try {
    const parsed = desktopExtensionHttpUrlSchema.safeParse(statsUrl);
    if (!parsed.success) return undefined;
    const target = new URL(parsed.data);
    target.pathname = `${target.pathname.replace(/\/+$/u, "")}/stats.json`;
    target.search = "";
    target.hash = "";
    const bytes = await downloadExtensionBytes(
      target.href,
      STATS_MAX_BYTES,
      {
        accept: "application/json",
        ...(forceRefresh ? { "cache-control": "no-cache" } : {}),
      },
      {
        signal: AbortSignal.timeout(STATS_TIMEOUT_MS),
        allowUrl: (url) => url.href === target.href,
      },
    );
    const payload: unknown = JSON.parse(utf8.decode(bytes));
    if (!payload || typeof payload !== "object" || !("downloads" in payload)) return undefined;
    const downloads = parseDownloadCountMap(payload.downloads);
    if (!downloads) return undefined;
    const downloads7d =
      "downloads7d" in payload ? parseDownloadCountMap(payload.downloads7d) : undefined;
    const likes = "likes" in payload ? parseExtensionLikesMap(payload.likes) : undefined;
    return {
      downloads,
      ...(downloads7d ? { downloads7d } : {}),
      ...(likes ? { likes } : {}),
    };
  } catch {
    return undefined;
  }
}

function mergeLiveDownloadStats(
  catalog: HostExtensionsCatalogResult,
  liveStats: LiveDownloadStats | undefined,
): HostExtensionsCatalogResult {
  const hasLiveDownloads7d = (liveStats?.downloads7d?.size ?? 0) > 0;
  const hasLiveLikes = liveStats?.likes !== undefined;
  if (!liveStats || (liveStats.downloads.size === 0 && !hasLiveDownloads7d && !hasLiveLikes))
    return catalog;
  const likesRecord = hasLiveLikes ? Object.fromEntries(liveStats.likes!) : undefined;
  return {
    ...catalog,
    ...(likesRecord !== undefined ? { likes: likesRecord } : {}),
    extensions: catalog.extensions.map((entry) => {
      const liveDownloads = liveStats.downloads.get(entry.id);
      const liveDownloads7d = hasLiveDownloads7d
        ? (liveStats.downloads7d!.get(entry.id) ?? 0)
        : undefined;
      const liveLikes = liveStats.likes?.get(entry.id);
      if (liveDownloads === undefined && liveDownloads7d === undefined && liveLikes === undefined)
        return entry;
      return {
        ...entry,
        ...(liveDownloads !== undefined ? { downloads: liveDownloads } : {}),
        ...(liveDownloads7d !== undefined ? { downloads7d: liveDownloads7d } : {}),
        ...(liveLikes !== undefined ? { likes: liveLikes } : {}),
      };
    }),
  };
}

function startCatalogFetch(
  scope: CatalogScopeState,
  urls: { readonly primaryUrl: string; readonly mirrorUrl: string | undefined },
  allowedCatalogUrls: readonly string[],
  forceRefresh: boolean,
  dataDir: string | undefined,
  acceptCandidate?: (result: HostExtensionsCatalogResult) => boolean,
): Promise<HostExtensionsCatalogResult> {
  if (!acceptCandidate && scope.pending && (!forceRefresh || scope.pending.forceRefresh)) {
    return scope.pending.promise;
  }
  const generation = ++scope.catalogGeneration;
  const statsUrl = resolveHostExtensionStatsUrl();
  const statsPromise = fetchLiveDownloadStats(statsUrl, forceRefresh);
  const created = (async () => {
    const activeMemoryCache = () =>
      scope.cache && Date.now() <= scope.cache.staleUntil ? scope.cache : undefined;
    const initialCache = activeMemoryCache();
    const diskBaseline =
      !initialCache && dataDir
        ? await readDiskCatalogCache(dataDir, allowedCatalogUrls)
        : undefined;
    const baselineGeneratedAtMs = Math.max(
      initialCache ? catalogGeneratedAtMs(initialCache.result) : 0,
      diskBaseline ? catalogGeneratedAtMs(diskBaseline) : 0,
    );
    const knownGeneratedAtMs = () => {
      const currentCache = activeMemoryCache();
      return Math.max(
        baselineGeneratedAtMs,
        currentCache ? catalogGeneratedAtMs(currentCache.result) : 0,
      );
    };
    const commitCache = (merged: HostExtensionsCatalogResult): boolean => {
      const mergedMs = catalogGeneratedAtMs(merged);
      const knownMs = knownGeneratedAtMs();
      if (knownMs > 0 && mergedMs < knownMs) {
        return false;
      }
      const isStrictlyNewer = mergedMs > knownMs;
      if (generation < scope.cacheWrittenGeneration && !isStrictlyNewer) {
        return false;
      }
      scope.cacheWrittenGeneration = Math.max(scope.cacheWrittenGeneration, generation);
      const now = Date.now();
      scope.cache = {
        result: merged,
        expires: now + TTL,
        staleUntil: now + STALE_FALLBACK_MAX_AGE_MS,
      };
      enqueueDiskCatalogWrite(scope, dataDir, merged, allowedCatalogUrls);
      return true;
    };
    const { result: catalog } = await raceCatalog(
      urls,
      forceRefresh,
      knownGeneratedAtMs,
      (fresherPrimary) => {
        const knownStats =
          statsUrl && lastKnownDownloadStats?.url === statsUrl
            ? lastKnownDownloadStats.stats
            : undefined;
        commitCache(mergeLiveDownloadStats(fresherPrimary, knownStats));
      },
      acceptCandidate,
    );
    // Wait briefly for stats if already nearly ready; never block the catalog on a slow stats host.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const statsOutcome = await Promise.race([
      statsPromise.then((stats) => ({ settled: true as const, stats })),
      new Promise<{ settled: false }>((resolve) => {
        timer = setTimeout(() => resolve({ settled: false }), STATS_INLINE_GRACE_MS);
      }),
    ]).finally(() => {
      if (timer !== undefined) clearTimeout(timer);
    });

    let initialStats: LiveDownloadStats | undefined;
    if (statsOutcome.settled) {
      if (statsOutcome.stats && statsUrl) {
        lastKnownDownloadStats = {
          url: statsUrl,
          stats: statsOutcome.stats,
          expires: Date.now() + TTL,
        };
      }
      initialStats = statsOutcome.stats;
    } else {
      // Use previously known stats if fresh & not forceRefresh, and backfill once stats resolves.
      if (
        !forceRefresh &&
        statsUrl &&
        lastKnownDownloadStats?.url === statsUrl &&
        Date.now() < lastKnownDownloadStats.expires
      ) {
        initialStats = lastKnownDownloadStats.stats;
      }
      void statsPromise.then((lateStats) => {
        if (!lateStats || !statsUrl) return;
        lastKnownDownloadStats = {
          url: statsUrl,
          stats: lateStats,
          expires: Date.now() + TTL,
        };
        if (scope.cache && generation >= scope.cacheWrittenGeneration) {
          const updated = mergeLiveDownloadStats(scope.cache.result, lateStats);
          scope.cache = { ...scope.cache, result: updated };
          enqueueDiskCatalogWrite(scope, dataDir, updated, allowedCatalogUrls);
        }
      });
    }

    const merged = mergeLiveDownloadStats(catalog, initialStats);
    const committed = commitCache(merged);
    if (!committed && scope.cache && (!acceptCandidate || acceptCandidate(scope.cache.result))) {
      return scope.cache.result;
    }
    return merged;
  })().finally(() => {
    if (scope.pending?.promise === created) scope.pending = undefined;
  });
  // Prevent unhandled rejections if every waiter aborts before the shared fetch settles.
  created.catch(() => undefined);
  if (!acceptCandidate) {
    scope.pending = { forceRefresh, promise: created };
  }
  return created;
}

/** Latest in-memory catalog for the given dataDir and current catalog sources, if present. */
export function peekHostExtensionCatalogMemory(
  dataDir: string,
): HostExtensionsCatalogResult | undefined {
  const urls = resolveCatalogUrls();
  const key = `${path.resolve(dataDir)}\0${urls.primaryUrl}\0${urls.mirrorUrl ?? ""}`;
  return catalogScopes.get(key)?.cache?.result;
}

/** Read the on-disk catalog cache only when it matches the currently configured catalog sources. */
export async function readHostExtensionCatalogDiskCache(
  dataDir: string,
): Promise<HostExtensionsCatalogResult | undefined> {
  const urls = resolveCatalogUrls();
  const allowed = urls.mirrorUrl ? [urls.primaryUrl, urls.mirrorUrl] : [urls.primaryUrl];
  return readDiskCatalogCache(dataDir, allowed);
}

export async function fetchHostExtensionCatalog({
  dataDir,
  forceRefresh = false,
  fallbackToCache = false,
  staleWhileRevalidate = false,
  acceptMirror,
  onCatalogRefreshed,
  signal,
}: {
  dataDir?: string | undefined;
  forceRefresh?: boolean | undefined;
  fallbackToCache?: boolean | undefined;
  staleWhileRevalidate?: boolean | undefined;
  acceptMirror?: ((result: HostExtensionsCatalogResult) => boolean) | undefined;
  onCatalogRefreshed?: ((result: HostExtensionsCatalogResult) => void) | undefined;
  signal?: AbortSignal | undefined;
} = {}): Promise<HostExtensionsCatalogResult> {
  const urls = resolveCatalogUrls();
  const allowedCatalogUrls = urls.mirrorUrl ? [urls.primaryUrl, urls.mirrorUrl] : [urls.primaryUrl];
  const scope = resolveCatalogScope(dataDir, urls.primaryUrl, urls.mirrorUrl);

  if (!forceRefresh && scope.cache && Date.now() < scope.cache.expires)
    return { ...structuredClone(scope.cache.result), cached: true };
  if (signal?.aborted)
    throw new ExtensionDownloadError("Download aborted", { cause: signal.reason });

  if (!forceRefresh && staleWhileRevalidate) {
    const staleEntry =
      scope.cache && Date.now() <= scope.cache.staleUntil
        ? scope.cache.result
        : dataDir
          ? await readDiskCatalogCache(dataDir, allowedCatalogUrls)
          : undefined;
    if (staleEntry) {
      const now = Date.now();
      if (!scope.cache) {
        scope.cache = {
          result: staleEntry,
          expires: now,
          staleUntil: now + STALE_FALLBACK_MAX_AGE_MS,
        };
      }
      const background = startCatalogFetch(scope, urls, allowedCatalogUrls, false, dataDir);
      if (onCatalogRefreshed) {
        void background.then((fresh) => onCatalogRefreshed(fresh)).catch(() => undefined);
      }
      return { ...structuredClone(staleEntry), cached: true, stale: true };
    }
  }

  const request = startCatalogFetch(
    scope,
    urls,
    allowedCatalogUrls,
    forceRefresh,
    dataDir,
    acceptMirror,
  );
  try {
    const result = await raceWithSignal(request, signal);
    return structuredClone(result);
  } catch (error) {
    if (fallbackToCache && !signal?.aborted) {
      if (scope.cache && Date.now() <= scope.cache.staleUntil) {
        return { ...structuredClone(scope.cache.result), cached: true };
      }
      if (dataDir) {
        const diskFallback = await readDiskCatalogCache(dataDir, allowedCatalogUrls);
        if (diskFallback) return { ...structuredClone(diskFallback), cached: true };
      }
    }
    throw error;
  }
}

const LEGACY_GITHUB_API_ZIPBALL = /^\/repos\/([\w-]+)\/([\w.-]+)\/zipball\/([^/]+)\/?$/u;

function encodeGitHubRefPath(ref: string): string {
  return ref
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
}

/**
 * Rewrites legacy `api.github.com/repos/<owner>/<repo>/zipball/<ref>` URLs to the byte-identical
 * `codeload.github.com/<owner>/<repo>/legacy.zip/<ref>` static endpoint so pinned/catalog installs
 * preserve their existing SHA-256 digests without consuming anonymous GitHub REST API quota.
 */
export function rewriteLegacyGitHubZipballUrl(rawUrl: string): string {
  const parsed = new URL(rawUrl);
  if (parsed.origin !== "https://api.github.com" || parsed.search || parsed.hash) {
    return rawUrl;
  }
  const match = LEGACY_GITHUB_API_ZIPBALL.exec(parsed.pathname);
  if (!match) return rawUrl;
  const [, owner, repo, ref] = match;
  if (!owner || !repo || !ref || repo === "." || repo === ".." || ref === "." || ref === "..") {
    return rawUrl;
  }
  return `https://codeload.github.com/${owner}/${repo}/legacy.zip/${ref}`;
}

async function resolveGitHubSource(
  source: Extract<HostExtensionInstallSource, { type: "github" }>,
  signal?: AbortSignal,
) {
  const { repository, ref, tag, asset } = source;
  const archiveUrl = (targetRef?: string) =>
    `https://github.com/${repository}/archive/${targetRef ? encodeGitHubRefPath(targetRef) : "HEAD"}.zip`;
  if (ref) return archiveUrl(ref);
  if (asset) {
    return tag
      ? `https://github.com/${repository}/releases/download/${encodeURIComponent(tag)}/${encodeURIComponent(asset)}`
      : `https://github.com/${repository}/releases/latest/download/${encodeURIComponent(asset)}`;
  }
  const api = `https://api.github.com/repos/${repository}`;
  const releaseUrl = tag
    ? `${api}/releases/tags/${encodeURIComponent(tag)}`
    : `${api}/releases/latest`;
  let release: unknown;
  try {
    release = JSON.parse(
      utf8.decode(
        await downloadExtensionBytes(
          releaseUrl,
          1024 * 1024,
          { accept: "application/vnd.github+json" },
          {
            signal,
            allowUrl: githubDownload,
            timeoutMs: GITHUB_RELEASE_TIMEOUT_MS,
            retries: GITHUB_RELEASE_RETRIES,
          },
        ),
      ),
    );
  } catch (error) {
    if (error instanceof ExtensionHttpError && error.status === 404) return archiveUrl(tag);
    throw error;
  }
  if (
    release &&
    typeof release === "object" &&
    "assets" in release &&
    Array.isArray(release.assets)
  ) {
    for (const row of release.assets) {
      if (
        !row ||
        typeof row.name !== "string" ||
        !/\.zip$/iu.test(row.name) ||
        typeof row.browser_download_url !== "string"
      )
        continue;
      const url = new URL(row.browser_download_url);
      if (
        url.origin === "https://github.com" &&
        httpsDownload(url) &&
        url.pathname.toLowerCase().startsWith(`/${repository.toLowerCase()}/releases/download/`) &&
        /\.zip$/iu.test(url.pathname)
      )
        return url.href;
    }
  }
  return archiveUrl(tag);
}

function assertAbsoluteLocalPath(file: string) {
  if (
    !path.isAbsolute(file) ||
    file.split(/[/\\]/u).some((component) => component === "." || component === "..")
  )
    throw new Error("Expected an absolute local path without dot segments");
}

async function checkedLocalDirectory(file: string) {
  assertAbsoluteLocalPath(file);
  const { root } = path.parse(file);
  let current = root;
  for (const segment of file.slice(root.length).split(path.sep).filter(Boolean)) {
    current = path.join(current, segment);
    // macOS exposes its system temporary paths through these root-level aliases.
    if (
      process.platform === "darwin" &&
      ["/tmp", "/var"].includes(current) &&
      (await realpath(current)) === `/private${current}`
    ) {
      current = `/private${current}`;
    } else if (!(await lstat(current)).isDirectory())
      throw new Error("Local package path must not traverse symlinks or special files");
  }
  return current;
}

export interface HostExtensionPrepareOptions {
  dataDir: string;
  source:
    | HostExtensionInstallSource
    | { type: "zip"; zipBuffer: Buffer }
    | { type: "pinnedUrl"; url: string; provenance: HostExtensionProvenance };
  /** Required for localZipPath. Set by the Host, never from RPC params. */
  localZipRoot?: string | undefined;
  expected?:
    | {
        id: string;
        version?: string | undefined;
        minVersion?: string | undefined;
        sha256?: string | undefined;
      }
    | undefined;
  /** Currently installed version during updates, used to detect stale catalog mirrors. */
  currentVersion?: string | undefined;
  forceRefreshCatalog?: boolean | undefined;
  fallbackToCacheOnCatalogError?: boolean | undefined;
  signal?: AbortSignal | undefined;
}

export async function prepareHostExtension({
  dataDir,
  source: input,
  expected,
  currentVersion,
  localZipRoot,
  forceRefreshCatalog,
  fallbackToCacheOnCatalogError,
  signal,
}: HostExtensionPrepareOptions) {
  if (signal?.aborted)
    throw new ExtensionDownloadError("Download aborted", { cause: signal.reason });
  let zip: Buffer;
  let subpath: string | undefined;
  let source: HostExtensionProvenance;
  let catalogUrl: string | undefined;
  if (input.type === "zip" && "zipBuffer" in input) {
    if (input.zipBuffer.length > HOST_EXTENSION_ZIP_MAX_BYTES)
      throw new Error("Extension ZIP exceeds 64 MiB");
    zip = Buffer.from(input.zipBuffer);
    source = { type: "zip" };
  } else if (input.type === "pinnedUrl") {
    if (!expected?.sha256)
      throw new Error("Pinned extension URL requires an expected SHA-256 digest");
    const parsedUrl = desktopExtensionZipUrlSchema.parse(input.url);
    const downloadUrl = rewriteLegacyGitHubZipballUrl(parsedUrl);
    if (!httpsDownload(new URL(downloadUrl)))
      throw new Error("Pinned extension URL must use HTTPS");
    source = hostExtensionProvenanceSchema.parse(input.provenance);
    zip = await downloadExtensionBytes(downloadUrl, HOST_EXTENSION_ZIP_MAX_BYTES, undefined, {
      signal,
      allowUrl: httpsDownload,
      timeoutMs: ZIP_TIMEOUT_MS,
      idleTimeoutMs: ZIP_IDLE_TIMEOUT_MS,
      retries: ZIP_RETRIES,
    });
  } else {
    const checked = hostExtensionInstallSourceSchema.parse(input);
    switch (checked.type) {
      case "localDir": {
        if (expected?.sha256)
          throw new Error("An archive SHA-256 cannot be checked against a local directory");
        const directory = await checkedLocalDirectory(checked.localDir);
        return stageHostExtension({
          dataDir,
          expected,
          files: await readLocalHostPackage(directory),
          source: { type: "localDir" },
          signal,
        });
      }
      case "zip": {
        source = { type: "zip" };
        if ("base64" in checked) {
          zip = Buffer.from(checked.base64, "base64");
          break;
        }
        if (!localZipRoot) throw new Error("A controlled local ZIP root is required");
        assertAbsoluteLocalPath(checked.localZipPath);
        const lexicalRoot = path.resolve(localZipRoot);
        const relative = path.relative(lexicalRoot, checked.localZipPath).split(path.sep).join("/");
        hostExtensionResourcePathSchema.parse(relative);
        if (!/\.zip$/iu.test(relative)) throw new Error("Expected a local .zip file");
        zip = await readHostFile(
          await privateExtensionDirectory(lexicalRoot),
          relative,
          HOST_EXTENSION_ZIP_MAX_BYTES,
        );
        break;
      }
      case "github": {
        source = checked;
        zip = await downloadExtensionBytes(
          await resolveGitHubSource(checked, signal),
          HOST_EXTENSION_ZIP_MAX_BYTES,
          undefined,
          {
            signal,
            allowUrl: githubDownload,
            timeoutMs: ZIP_TIMEOUT_MS,
            idleTimeoutMs: ZIP_IDLE_TIMEOUT_MS,
            retries: ZIP_RETRIES,
          },
        );
        subpath = checked.subpath;
        break;
      }
      case "catalog": {
        source = checked;
        const satisfiesCatalog = (candidate: HostExtensionsCatalogResult): boolean => {
          const item = candidate.extensions.find(({ id }) => id === checked.id);
          if (!item) return false;
          if (expected?.version !== undefined && item.version !== expected.version) return false;
          if (
            expected?.minVersion !== undefined &&
            !meetsMinimumVersion(item.version, expected.minVersion)
          ) {
            return false;
          }
          if (
            expected?.minVersion === undefined &&
            currentVersion !== undefined &&
            !isNewerThanCurrentVersion(item.version, currentVersion)
          ) {
            return false;
          }
          return true;
        };
        const acceptMirror =
          forceRefreshCatalog || expected?.minVersion !== undefined || currentVersion !== undefined
            ? satisfiesCatalog
            : undefined;
        let catalog = await fetchHostExtensionCatalog({
          dataDir,
          forceRefresh: forceRefreshCatalog,
          fallbackToCache: fallbackToCacheOnCatalogError,
          acceptMirror,
          signal,
        });
        let entry = catalog.extensions.find(({ id }) => id === checked.id);
        if (!entry && catalog.cached && !forceRefreshCatalog) {
          catalog = await fetchHostExtensionCatalog({
            dataDir,
            forceRefresh: true,
            acceptMirror,
            signal,
          });
          entry = catalog.extensions.find(({ id }) => id === checked.id);
        }
        if (
          entry &&
          ((expected?.minVersion !== undefined &&
            !meetsMinimumVersion(entry.version, expected.minVersion)) ||
            (expected?.minVersion === undefined &&
              currentVersion !== undefined &&
              !isNewerThanCurrentVersion(entry.version, currentVersion)))
        ) {
          // If the live fetch returned a stale version, check whether our local
          // memory/disk cache already holds a fresher catalog entry.
          const urls = resolveCatalogUrls();
          const allowedCatalogUrls = urls.mirrorUrl
            ? [urls.primaryUrl, urls.mirrorUrl]
            : [urls.primaryUrl];
          const scope = resolveCatalogScope(dataDir, urls.primaryUrl, urls.mirrorUrl);
          const cachedCandidate =
            (scope.cache &&
            Date.now() <= scope.cache.staleUntil &&
            satisfiesCatalog(scope.cache.result)
              ? scope.cache.result
              : undefined) ??
            (await readDiskCatalogCache(dataDir, allowedCatalogUrls).then((disk) =>
              disk && satisfiesCatalog(disk) ? disk : undefined,
            ));
          if (cachedCandidate) {
            catalog = cachedCandidate;
            entry = cachedCandidate.extensions.find(({ id }) => id === checked.id);
          }
        }
        if (!entry) throw new Error("Extension is not in the catalog");
        if (
          expected?.minVersion !== undefined &&
          !meetsMinimumVersion(entry.version, expected.minVersion)
        ) {
          throw new Error(
            "Requested extension version is not yet available from the registry; please try again",
          );
        }
        if (
          expected?.minVersion === undefined &&
          currentVersion !== undefined &&
          !isNewerThanCurrentVersion(entry.version, currentVersion)
        ) {
          throw new Error(
            "Requested extension version is not yet available from the registry; please try again",
          );
        }
        if (
          expected &&
          (expected.id !== entry.id ||
            (expected.version !== undefined && expected.version !== entry.version) ||
            (expected.sha256 !== undefined && expected.sha256 !== entry.sha256))
        )
          throw new Error("Requested package does not match the catalog entry");
        catalogUrl = catalog.catalogUrl;
        expected = entry;
        zip = await downloadExtensionBytes(
          rewriteLegacyGitHubZipballUrl(entry.downloadUrl),
          HOST_EXTENSION_ZIP_MAX_BYTES,
          undefined,
          {
            signal,
            allowUrl: httpsDownload,
            timeoutMs: ZIP_TIMEOUT_MS,
            idleTimeoutMs: ZIP_IDLE_TIMEOUT_MS,
            retries: ZIP_RETRIES,
          },
        );
        break;
      }
    }
  }
  if (signal?.aborted)
    throw new ExtensionDownloadError("Download aborted", { cause: signal.reason });
  if (expected?.sha256 && sha256(zip) !== expected.sha256)
    throw new Error("Extension ZIP SHA-256 mismatch");
  const staged = await stageHostExtension({
    dataDir,
    expected,
    source,
    files: await readExtensionZip(zip, subpath, DESKTOP_EXTENSION_ASSET_MAX_BYTES),
    signal,
  });
  return catalogUrl ? { ...staged, catalogUrl } : staged;
}

export const DEFAULT_HOST_EXTENSION_STATS_URL = "https://ext-stats.chost.dev";

export function resolveHostExtensionStatsUrl(
  environment: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const configured = environment.CODEXHOST_DESKTOP_EXTENSIONS_STATS_URL;
  if (configured !== undefined) {
    const trimmed = configured.trim();
    if (!trimmed || /^(?:off|none|false|0)$/iu.test(trimmed)) return undefined;
    return trimmed;
  }
  if (environment.CODEXHOST_DESKTOP_EXTENSIONS_CATALOG_URL?.trim()) return undefined;
  return DEFAULT_HOST_EXTENSION_STATS_URL;
}

export async function reportHostExtensionInstall(
  id: string,
  statsUrl: string | undefined,
): Promise<void> {
  try {
    if (!hostExtensionIdSchema.safeParse(id).success) return;
    const { data } = desktopExtensionHttpUrlSchema.safeParse(statsUrl);
    if (data === undefined) return;
    const url = new URL(data);
    url.pathname = `${url.pathname.replace(/\/+$/u, "")}/install/${encodeURIComponent(id)}`;
    url.search = "";
    url.hash = "";
    const response = await fetch(url, {
      method: "POST",
      credentials: "omit",
      redirect: "error",
      signal: AbortSignal.timeout(2_000),
    });
    await response.body?.cancel();
  } catch {
    // Best effort only: the install or update has already succeeded.
  }
}

/** Convenience wrapper. For backend updates, prepare first and stop the old runtime before commit. */
export async function installHostExtension(
  options: HostExtensionPrepareOptions & Partial<HostExtensionCommitExpectation>,
) {
  const prepared = await prepareHostExtension(options);
  return prepared.commit({
    expectedDigest: options.expectedDigest ?? null,
    expectedActivationId: options.expectedActivationId,
  });
}
