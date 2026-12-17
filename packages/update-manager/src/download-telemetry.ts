/**
 * Zero-ID, non-blocking release installer download counter
 * (`POST https://ext-stats.chost.dev/v1/downloads/ping`).
 *
 * Strictly shares the opt-out controls of product telemetry (`CODEXHOST_TELEMETRY=0`,
 * `DO_NOT_TRACK=1`, `CODEXHOST_TELEMETRY_URL=off`, CI auto-disable, official packaged
 * builds only, and `$CODEXHOST_DATA_DIR/telemetry-v1.json` `"enabled": false`).
 * Sends only strict allowlisted fields with zero device/user identifiers.
 */
import { readFile, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { DEFAULT_PRODUCT_TELEMETRY_URL } from "@codexhost/shared-contracts";

import { artifactCandidateUrls, type ArtifactSource } from "./artifact.js";
import {
  OFFICIAL_CNB_REPO,
  OFFICIAL_GITHUB_REPO,
  OFFICIAL_R2_MIRROR_ORIGIN,
} from "./github-release.js";
import { isAllowedCnbHost, isAllowedGitHubHost, isAllowedR2Host } from "./safe-fetch.js";

const TELEMETRY_STATE_FILE = "telemetry-v1.json";
const MAX_STATE_FILE_BYTES = 64 * 1024;
const DEFAULT_PING_TIMEOUT_MS = 3_000;

const DISABLED_ENV_VALUES = /^(?:0|false|off|no|none)$/iu;
const ENABLED_ENV_VALUES = /^(?:1|true|yes|on)$/iu;
const VERSION_PATTERN = /^v?[0-9A-Za-z._+-]{1,40}$/u;
const ASSET_PATTERN =
  /^codexhost-[0-9A-Za-z._-]{1,100}(?:\.(?:dmg|exe|msi|apk|zip|tar\.gz|tgz|AppImage|deb|rpm|sha256)|-linux-(?:amd64|arm64))$/u;
const ASSET_TARGET_PATTERN =
  /-(macos-arm64|macos-x64|windows-x64|windows-arm64|linux-x64|linux-arm64)\./u;

const OFFICIAL_GITHUB_ASSET_PREFIX = `https://github.com/${OFFICIAL_GITHUB_REPO}/releases/download/`;
const OFFICIAL_CNB_ASSET_PREFIX = `https://cnb.cool/${OFFICIAL_CNB_REPO}/-/releases/download/`;
const OFFICIAL_R2_ASSET_PREFIX = `${OFFICIAL_R2_MIRROR_ORIGIN}/releases/`;

const CI_ENV_VARS = [
  "CI",
  "GITHUB_ACTIONS",
  "GITLAB_CI",
  "BUILDKITE",
  "CIRCLECI",
  "JENKINS_URL",
  "TRAVIS",
  "TF_BUILD",
  "BITBUCKET_BUILD_NUMBER",
  "CODEBUILD_BUILD_ID",
] as const;

export const DOWNLOAD_PING_PLATFORMS = [
  "macos-arm64",
  "macos-x64",
  "windows-x64",
  "windows-arm64",
  "linux-x64",
  "linux-arm64",
  "android",
  "macos",
  "windows",
  "linux",
  "relay-linux-amd64",
  "relay-linux-arm64",
  "other",
] as const;

export type DownloadPingPlatform = (typeof DOWNLOAD_PING_PLATFORMS)[number];
export type ReleaseDownloadSource = "github" | "cnb" | "r2";

const ALLOWED_PLATFORMS: ReadonlySet<string> = new Set(DOWNLOAD_PING_PLATFORMS);

export interface ReleaseDownloadPingPayload {
  version: string;
  source: ReleaseDownloadSource;
  asset?: string;
  platform?: DownloadPingPlatform;
  channel: "app";
}

export interface ReportReleaseDownloadOptions {
  version: string;
  source: ArtifactSource;
  finalUrl: string;
  assetName?: string;
  platform?: DownloadPingPlatform;
  distribution?: "development" | "npm" | "installer";
  dataDirectory?: string;
  environment?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  debugLog?: (line: string) => void;
  timeoutMs?: number;
}

export type ReleaseDownloadReporter = (options: ReportReleaseDownloadOptions) => Promise<boolean>;

function isCiEnvironment(environment: NodeJS.ProcessEnv): boolean {
  for (const key of CI_ENV_VARS) {
    const raw = environment[key]?.trim();
    if (raw && !DISABLED_ENV_VALUES.test(raw)) return true;
  }
  return false;
}

function isAutomatedTestEnvironment(environment: NodeJS.ProcessEnv): boolean {
  return Boolean(
    environment.VITEST ||
    environment.NODE_ENV === "test" ||
    environment.CODEXHOST_TELEMETRY_TEST_DISABLED === "1",
  );
}

function isTelemetryDisabledByEnvironment(environment: NodeJS.ProcessEnv): boolean {
  const explicit = environment.CODEXHOST_TELEMETRY;
  if (explicit !== undefined && DISABLED_ENV_VALUES.test(explicit.trim())) return true;
  const dnt = environment.DO_NOT_TRACK;
  if (dnt !== undefined && ENABLED_ENV_VALUES.test(dnt.trim())) return true;
  const url = environment.CODEXHOST_TELEMETRY_URL;
  if (url !== undefined && (url.trim() === "" || DISABLED_ENV_VALUES.test(url.trim()))) {
    return true;
  }
  return false;
}

function isTelemetryDebugEnabled(environment: NodeJS.ProcessEnv): boolean {
  const raw = environment.CODEXHOST_TELEMETRY_DEBUG;
  return raw !== undefined && ENABLED_ENV_VALUES.test(raw.trim());
}

export function resolveDownloadPingUrl(
  environment: NodeJS.ProcessEnv = process.env,
): string | undefined {
  if (isTelemetryDisabledByEnvironment(environment)) return undefined;
  const configured = environment.CODEXHOST_TELEMETRY_URL?.trim();
  const base = configured || DEFAULT_PRODUCT_TELEMETRY_URL;
  try {
    const parsed = new URL(base);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return undefined;
    parsed.pathname = `${parsed.pathname.replace(/\/+$/u, "")}/v1/downloads/ping`;
    parsed.search = "";
    parsed.hash = "";
    return parsed.toString();
  } catch {
    return undefined;
  }
}

export function inferReleaseDownloadSource(rawUrl: string): ReleaseDownloadSource | null {
  try {
    const url = new URL(rawUrl);
    if (url.protocol !== "https:") return null;
    if (isAllowedR2Host(url.hostname)) return "r2";
    if (isAllowedCnbHost(url.hostname)) return "cnb";
    if (isAllowedGitHubHost(url.hostname)) return "github";
    return null;
  } catch {
    return null;
  }
}

function isOfficialReleaseAssetUrl(rawUrl: string): boolean {
  try {
    const url = new URL(rawUrl);
    if (url.protocol !== "https:" || url.username || url.password || url.port !== "") {
      return false;
    }
    const href = url.toString();
    return (
      href.startsWith(OFFICIAL_GITHUB_ASSET_PREFIX) ||
      href.startsWith(OFFICIAL_CNB_ASSET_PREFIX) ||
      href.startsWith(OFFICIAL_R2_ASSET_PREFIX)
    );
  } catch {
    return false;
  }
}

function isOfficialArtifactSource(source: ArtifactSource): boolean {
  const urls = artifactCandidateUrls(source);
  return urls.length > 0 && urls.every(isOfficialReleaseAssetUrl);
}

function extractAssetName(source: ArtifactSource, explicitAssetName?: string): string | undefined {
  if (explicitAssetName) return explicitAssetName;
  try {
    const url = new URL(source.url);
    const segment = url.pathname.split("/").at(-1);
    return segment ? decodeURIComponent(segment) : undefined;
  } catch {
    return undefined;
  }
}

function inferPlatform(
  explicitPlatform: DownloadPingPlatform | undefined,
  assetName: string | undefined,
): DownloadPingPlatform | undefined {
  if (assetName) {
    const matched = ASSET_TARGET_PATTERN.exec(assetName)?.[1];
    if (matched && ALLOWED_PLATFORMS.has(matched)) {
      return matched as DownloadPingPlatform;
    }
  }
  if (explicitPlatform && ALLOWED_PLATFORMS.has(explicitPlatform)) {
    return explicitPlatform;
  }
  return undefined;
}

export function buildReleaseDownloadPingPayload(options: {
  version: string;
  source: ArtifactSource;
  finalUrl: string;
  assetName?: string;
  platform?: DownloadPingPlatform;
}): ReleaseDownloadPingPayload | null {
  if (!isOfficialArtifactSource(options.source)) return null;
  const downloadSource = inferReleaseDownloadSource(options.finalUrl);
  if (!downloadSource) return null;

  const version = options.version.trim();
  if (!VERSION_PATTERN.test(version)) return null;

  const rawAsset = extractAssetName(options.source, options.assetName);
  const asset = rawAsset && ASSET_PATTERN.test(rawAsset) ? rawAsset : undefined;
  const platform = inferPlatform(options.platform, rawAsset);
  if (!asset && !platform) return null;

  return {
    version,
    source: downloadSource,
    ...(asset ? { asset } : {}),
    ...(platform ? { platform } : {}),
    channel: "app",
  };
}

function defaultDataDirectory(environment: NodeJS.ProcessEnv): string {
  if (environment.CODEXHOST_DATA_DIR?.trim()) {
    return path.resolve(environment.CODEXHOST_DATA_DIR.trim());
  }
  return path.join(os.homedir(), ".codexhost");
}

async function isTelemetryDisabledByLocalFile(dataDirectory: string): Promise<boolean> {
  const filePath = path.join(dataDirectory, TELEMETRY_STATE_FILE);
  try {
    const meta = await stat(filePath);
    if (!meta.isFile() || meta.size > MAX_STATE_FILE_BYTES) return false;
    const parsed = JSON.parse(await readFile(filePath, "utf8")) as unknown;
    return (
      typeof parsed === "object" &&
      parsed !== null &&
      "enabled" in parsed &&
      (parsed as { enabled?: unknown }).enabled === false
    );
  } catch {
    return false;
  }
}

/**
 * Reports one verified official release installer download to `/v1/downloads/ping`.
 * Never throws, never blocks callers beyond its 3-second timeout, and sends zero
 * requests when disabled by environment, CI, development builds, non-official repos,
 * or `$CODEXHOST_DATA_DIR/telemetry-v1.json`.
 */
export async function reportReleaseDownload(
  options: ReportReleaseDownloadOptions,
): Promise<boolean> {
  const environment = options.environment ?? process.env;
  if (options.distribution === "development") return false;
  if (isCiEnvironment(environment)) return false;

  const explicitTransport = Boolean(
    options.fetchImpl || environment.CODEXHOST_TELEMETRY_URL?.trim(),
  );
  if (!explicitTransport && isAutomatedTestEnvironment(environment)) return false;

  const endpoint = resolveDownloadPingUrl(environment);
  if (!endpoint) return false;

  const payload = buildReleaseDownloadPingPayload({
    version: options.version,
    source: options.source,
    finalUrl: options.finalUrl,
    ...(options.assetName ? { assetName: options.assetName } : {}),
    ...(options.platform ? { platform: options.platform } : {}),
  });
  if (!payload) return false;

  const dataDirectory = options.dataDirectory ?? defaultDataDirectory(environment);
  if (await isTelemetryDisabledByLocalFile(dataDirectory)) return false;

  const serialized = JSON.stringify(payload);
  if (isTelemetryDebugEnabled(environment)) {
    const debugLog = options.debugLog ?? ((line: string) => process.stderr.write(`${line}\n`));
    debugLog(`[codexhost:telemetry] POST ${endpoint} ${serialized}`);
  }

  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const timeoutMs = Math.max(1, options.timeoutMs ?? DEFAULT_PING_TIMEOUT_MS);
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort();
  }, timeoutMs);
  timer.unref?.();

  try {
    const response = await fetchImpl(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: serialized,
      credentials: "omit",
      redirect: "error",
      signal: controller.signal,
    });
    await response.body?.cancel().catch(() => undefined);
    return response.ok;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}
