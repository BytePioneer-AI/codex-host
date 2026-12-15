import {
  releaseAnnouncementSchema,
  updateSemanticVersionSchema,
  type ReleaseAnnouncement,
} from "@codexhost/shared-contracts";

import {
  OFFICIAL_CNB_REPO,
  OFFICIAL_GITHUB_REPO,
  cnbAssetDownloadUrl,
  githubAssetDownloadUrl,
  githubReleaseNotesUrl,
  validateRepoSlug,
  type CodexhostLatestRelease,
  type CodexhostReleaseAsset,
} from "./github-release.js";
import { parseReleaseAnnouncementMarkdown } from "./release-announcement.js";
import {
  fetchWithAllowedRedirects,
  validateAllowedHttpsUrl,
  type RedirectHostPolicy,
} from "./safe-fetch.js";
import { requireSemanticVersion } from "./status.js";

export const CODEXHOST_GITHUB_LATEST_MANIFEST_URL =
  "https://github.com/BytePioneer-AI/codex-host/releases/latest/download/release-manifest.json";

const RELEASE_MANIFEST_FILENAME = "release-manifest.json";
const MAX_MANIFEST_BYTES = 512 * 1024;
const MAX_ARTIFACT_BYTES = 2 * 1024 * 1024 * 1024;
const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/u;
const REDIRECT_STATUS_CODES = new Set([301, 302, 303, 307, 308]);
const ANNOUNCEMENT_TIMEOUT_MS = 15_000;

export interface ReleaseManifestParseOptions {
  primarySource: "github" | "cnb";
  githubRepo?: string;
  cnbRepo?: string | null;
  expectedTagName?: string;
}

export interface GitHubStaticManifestFetchOptions {
  fetch?: typeof fetch;
  signal?: AbortSignal;
  githubRepo?: string;
  cnbRepo?: string | null;
  manifestUrl?: string;
}

export interface ReleaseAnnouncementFetchOptions {
  fetch?: typeof fetch;
  signal?: AbortSignal;
  githubRepo?: string;
  cnbRepo?: string | null;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isSafeAssetName(name: string): boolean {
  return (
    name.length > 0 &&
    name.length <= 160 &&
    name !== "." &&
    name !== ".." &&
    !name.includes("/") &&
    !name.includes("\\") &&
    !name.includes("\0") &&
    !/[\s?#%]/u.test(name)
  );
}

function requireReleaseTag(tagName: string): string {
  if (!tagName.startsWith("v")) {
    throw new Error(`Invalid release tag: ${tagName}`);
  }
  const version = requireSemanticVersion(tagName.slice(1));
  return `v${version}`;
}

export function githubLatestManifestUrl(githubRepo: string = OFFICIAL_GITHUB_REPO): string {
  const repo = validateRepoSlug(githubRepo, "GitHub repository");
  return `https://github.com/${repo}/releases/latest/download/${RELEASE_MANIFEST_FILENAME}`;
}

export function githubTagManifestUrl(githubRepo: string, tagName: string): string {
  const repo = validateRepoSlug(githubRepo, "GitHub repository");
  const normalizedTag = requireReleaseTag(tagName);
  return `https://github.com/${repo}/releases/download/${normalizedTag}/${RELEASE_MANIFEST_FILENAME}`;
}

export function cnbTagManifestUrl(cnbRepo: string, tagName: string): string {
  const repo = validateRepoSlug(cnbRepo, "CNB repository");
  const normalizedTag = requireReleaseTag(tagName);
  return `https://cnb.cool/${repo}/-/releases/download/${normalizedTag}/${RELEASE_MANIFEST_FILENAME}`;
}

export async function readBoundedResponseText(
  response: Response,
  maxBytes: number = MAX_MANIFEST_BYTES,
): Promise<string> {
  const contentLengthHeader = response.headers.get("content-length");
  if (contentLengthHeader !== null) {
    const declared = Number(contentLengthHeader);
    if (Number.isFinite(declared) && declared > maxBytes) {
      await response.body?.cancel().catch(() => undefined);
      throw new Error(`Release manifest exceeded maximum size (${maxBytes} bytes)`);
    }
  }
  if (!response.body) {
    const buffer = new Uint8Array(await response.arrayBuffer());
    if (buffer.byteLength > maxBytes) {
      throw new Error(`Release manifest exceeded maximum size (${maxBytes} bytes)`);
    }
    return new TextDecoder("utf-8").decode(buffer);
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new Error(`Release manifest exceeded maximum size (${maxBytes} bytes)`);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const combined = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder("utf-8").decode(combined);
}

export function parseReleaseManifest(
  value: unknown,
  options: ReleaseManifestParseOptions,
): CodexhostLatestRelease {
  if (!isPlainRecord(value)) {
    throw new Error("Release manifest must be an object");
  }
  if (
    value.schemaVersion !== 1 ||
    value.prerelease !== false ||
    typeof value.tagName !== "string" ||
    !value.tagName.startsWith("v") ||
    typeof value.version !== "string" ||
    (value.body != null && typeof value.body !== "string") ||
    (value.publishedAt != null && typeof value.publishedAt !== "string") ||
    !Array.isArray(value.assets)
  ) {
    throw new Error("Release manifest is invalid");
  }
  const tagVersion = requireSemanticVersion(value.tagName.slice(1));
  const version = requireSemanticVersion(value.version);
  if (tagVersion !== version) {
    throw new Error("Release manifest tagName and version do not match");
  }
  if (options.expectedTagName && value.tagName !== options.expectedTagName) {
    throw new Error("Release manifest tagName does not match expected tag");
  }

  const githubRepo = validateRepoSlug(
    options.githubRepo ?? OFFICIAL_GITHUB_REPO,
    "GitHub repository",
  );
  const resolvedCnbRepo =
    options.cnbRepo === undefined
      ? githubRepo === OFFICIAL_GITHUB_REPO
        ? OFFICIAL_CNB_REPO
        : null
      : options.cnbRepo;
  const cnbRepo =
    resolvedCnbRepo === null ? null : validateRepoSlug(resolvedCnbRepo, "CNB repository");
  const tagName = value.tagName;

  const assets: CodexhostReleaseAsset[] = value.assets.map((entry) => {
    if (!isPlainRecord(entry)) {
      throw new Error("Release manifest asset must be an object");
    }
    if (
      typeof entry.name !== "string" ||
      !isSafeAssetName(entry.name) ||
      typeof entry.size !== "number" ||
      !Number.isSafeInteger(entry.size) ||
      entry.size <= 0 ||
      entry.size > MAX_ARTIFACT_BYTES ||
      typeof entry.sha256 !== "string" ||
      !SHA256_HEX_PATTERN.test(entry.sha256)
    ) {
      throw new Error("Release manifest asset is invalid");
    }
    const ghUrl = githubAssetDownloadUrl(githubRepo, tagName, entry.name);
    const cnbUrl = cnbRepo ? cnbAssetDownloadUrl(cnbRepo, tagName, entry.name) : null;
    const downloadUrl = options.primarySource === "cnb" && cnbUrl ? cnbUrl : ghUrl;
    const alternate = options.primarySource === "cnb" ? ghUrl : cnbUrl;
    return Object.freeze({
      name: entry.name,
      size: entry.size,
      digest: `sha256:${entry.sha256}`,
      downloadUrl,
      ...(alternate && alternate !== downloadUrl
        ? { alternateDownloadUrls: Object.freeze([alternate]) }
        : {}),
    });
  });

  const releaseNotes =
    typeof value.body === "string" && value.body.trim().length > 0
      ? value.body.slice(0, 20_000)
      : null;

  return Object.freeze({
    version,
    tagName,
    publishedAt: typeof value.publishedAt === "string" ? value.publishedAt : null,
    releaseNotes,
    releaseNotesUrl: githubReleaseNotesUrl(githubRepo, tagName),
    assets: Object.freeze(assets),
  });
}

export function parseReleaseManifestAnnouncement(
  value: unknown,
  expectedVersion: string,
  options: { githubRepo?: string } = {},
): ReleaseAnnouncement | null {
  if (!updateSemanticVersionSchema.safeParse(expectedVersion).success) return null;
  if (!isPlainRecord(value)) return null;
  const tag = `v${expectedVersion}`;
  if (
    value.schemaVersion !== 1 ||
    value.prerelease !== false ||
    value.tagName !== tag ||
    value.version !== expectedVersion ||
    typeof value.body !== "string"
  ) {
    return null;
  }
  const githubRepo = validateRepoSlug(
    options.githubRepo ?? OFFICIAL_GITHUB_REPO,
    "GitHub repository",
  );
  const parsed = releaseAnnouncementSchema.safeParse({
    version: expectedVersion,
    url: githubReleaseNotesUrl(githubRepo, tag),
    publishedAt: value.publishedAt,
    ...parseReleaseAnnouncementMarkdown(value.body),
  });
  return parsed.success ? parsed.data : null;
}

export async function fetchManifestJson(
  manifestUrl: string,
  options: {
    fetch?: typeof fetch;
    signal?: AbortSignal;
    policy: RedirectHostPolicy;
    label: string;
  },
): Promise<{ status: number; payload: unknown }> {
  validateAllowedHttpsUrl(manifestUrl, options.policy);
  const { response } = await fetchWithAllowedRedirects(manifestUrl, {
    ...(options.fetch ? { fetch: options.fetch } : {}),
    policy: options.policy,
    headers: {
      accept: "application/json",
      "user-agent": "codexhost-updater",
    },
    ...(options.signal ? { signal: options.signal } : {}),
  });
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    return { status: response.status, payload: null };
  }
  const text = await readBoundedResponseText(response, MAX_MANIFEST_BYTES);
  return { status: response.status, payload: JSON.parse(text) as unknown };
}

export async function resolveLatestGitHubTagViaHead(options: {
  fetch?: typeof fetch;
  signal?: AbortSignal;
  githubRepo?: string;
}): Promise<string | null> {
  const githubRepo = validateRepoSlug(
    options.githubRepo ?? OFFICIAL_GITHUB_REPO,
    "GitHub repository",
  );
  const latestPageUrl = `https://github.com/${githubRepo}/releases/latest`;
  const fetchImpl = options.fetch ?? fetch;
  const response = await fetchImpl(latestPageUrl, {
    method: "HEAD",
    headers: { "user-agent": "codexhost-updater" },
    redirect: "manual",
    ...(options.signal ? { signal: options.signal } : {}),
  });
  await response.body?.cancel().catch(() => undefined);
  if (!REDIRECT_STATUS_CODES.has(response.status)) return null;
  const location = response.headers.get("location");
  if (!location) return null;
  const target = new URL(location, latestPageUrl);
  if (
    target.protocol !== "https:" ||
    target.hostname.toLowerCase() !== "github.com" ||
    target.port !== "" ||
    target.username ||
    target.password
  ) {
    return null;
  }
  const expectedPrefix = `/${githubRepo.toLowerCase()}/releases/tag/`;
  if (!target.pathname.toLowerCase().startsWith(expectedPrefix)) {
    return null;
  }
  const rawTag = target.pathname.slice(expectedPrefix.length);
  if (!rawTag || rawTag.includes("/") || !rawTag.startsWith("v")) {
    return null;
  }
  try {
    const version = requireSemanticVersion(rawTag.slice(1));
    return `v${version}`;
  } catch {
    return null;
  }
}

export async function fetchLatestGitHubManifestRelease(
  options: GitHubStaticManifestFetchOptions = {},
): Promise<CodexhostLatestRelease> {
  const githubRepo = validateRepoSlug(
    options.githubRepo ?? OFFICIAL_GITHUB_REPO,
    "GitHub repository",
  );
  const cnbRepo =
    options.cnbRepo === undefined
      ? githubRepo === OFFICIAL_GITHUB_REPO
        ? OFFICIAL_CNB_REPO
        : null
      : options.cnbRepo;
  const manifestUrl = options.manifestUrl ?? githubLatestManifestUrl(githubRepo);
  const initial = await fetchManifestJson(manifestUrl, {
    ...(options.fetch ? { fetch: options.fetch } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
    policy: "github-static",
    label: "GitHub latest release manifest",
  });
  if (initial.status >= 200 && initial.status < 300) {
    return parseReleaseManifest(initial.payload, {
      primarySource: "github",
      githubRepo,
      cnbRepo,
    });
  }
  if (initial.status === 404 && !options.manifestUrl) {
    const resolvedTag = await resolveLatestGitHubTagViaHead({
      ...(options.fetch ? { fetch: options.fetch } : {}),
      ...(options.signal ? { signal: options.signal } : {}),
      githubRepo,
    }).catch(() => null);
    if (resolvedTag) {
      const tagged = await fetchManifestJson(githubTagManifestUrl(githubRepo, resolvedTag), {
        ...(options.fetch ? { fetch: options.fetch } : {}),
        ...(options.signal ? { signal: options.signal } : {}),
        policy: "github-static",
        label: "GitHub tagged release manifest",
      });
      if (tagged.status >= 200 && tagged.status < 300) {
        return parseReleaseManifest(tagged.payload, {
          primarySource: "github",
          githubRepo,
          cnbRepo,
          expectedTagName: resolvedTag,
        });
      }
      throw new Error(`GitHub tagged release manifest request failed with HTTP ${tagged.status}`);
    }
  }
  throw new Error(`GitHub latest release manifest request failed with HTTP ${initial.status}`);
}

export async function fetchReleaseAnnouncementFromManifests(
  version: string,
  options: ReleaseAnnouncementFetchOptions = {},
): Promise<ReleaseAnnouncement | null> {
  if (!updateSemanticVersionSchema.safeParse(version).success) return null;
  const githubRepo = validateRepoSlug(
    options.githubRepo ?? OFFICIAL_GITHUB_REPO,
    "GitHub repository",
  );
  const cnbRepo =
    options.cnbRepo === undefined
      ? githubRepo === OFFICIAL_GITHUB_REPO
        ? OFFICIAL_CNB_REPO
        : null
      : options.cnbRepo;
  const tag = `v${version}`;
  const timeout = AbortSignal.timeout(ANNOUNCEMENT_TIMEOUT_MS);
  const baseSignal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;

  const ghController = new AbortController();
  const cnbController = cnbRepo ? new AbortController() : null;
  const onBaseAbort = () => {
    ghController.abort(baseSignal.reason);
    cnbController?.abort(baseSignal.reason);
  };
  if (baseSignal.aborted) {
    return null;
  }
  baseSignal.addEventListener("abort", onBaseAbort, { once: true });

  const trySource = async (
    url: string,
    policy: RedirectHostPolicy,
    signal: AbortSignal,
  ): Promise<ReleaseAnnouncement> => {
    const result = await fetchManifestJson(url, {
      ...(options.fetch ? { fetch: options.fetch } : {}),
      signal,
      policy,
      label: "Release announcement manifest",
    });
    if (result.status < 200 || result.status >= 300) {
      throw new Error(`HTTP ${result.status}`);
    }
    const announcement = parseReleaseManifestAnnouncement(result.payload, version, { githubRepo });
    if (!announcement) {
      throw new Error("Invalid release announcement manifest");
    }
    return announcement;
  };

  try {
    const tasks: Array<Promise<{ source: "github" | "cnb"; announcement: ReleaseAnnouncement }>> = [
      trySource(githubTagManifestUrl(githubRepo, tag), "github-static", ghController.signal).then(
        (announcement) => ({ source: "github" as const, announcement }),
      ),
    ];
    if (cnbRepo && cnbController) {
      tasks.push(
        trySource(cnbTagManifestUrl(cnbRepo, tag), "cnb", cnbController.signal).then(
          (announcement) => ({ source: "cnb" as const, announcement }),
        ),
      );
    }
    const winner = await Promise.any(tasks);
    if (winner.source === "github") {
      cnbController?.abort();
    } else {
      ghController.abort();
    }
    return winner.announcement;
  } catch {
    return null;
  } finally {
    baseSignal.removeEventListener("abort", onBaseAbort);
  }
}
