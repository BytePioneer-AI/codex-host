import type { ReleaseAnnouncement } from "@codexhost/shared-contracts";

import type { ArtifactSource } from "./artifact.js";
import { stripGitHubReleaseSections } from "./release-announcement.js";
import { fetchReleaseAnnouncementFromManifests } from "./release-manifest.js";
import { requireSemanticVersion } from "./status.js";

export const OFFICIAL_GITHUB_REPO = "BytePioneer-AI/codex-host";
export const OFFICIAL_CNB_REPO = "BytePioneer-AI/codex-host";
export const OFFICIAL_R2_MIRROR_ORIGIN = "https://dl.chost.dev";
export const CODEXHOST_LATEST_RELEASE_URL =
  "https://api.github.com/repos/BytePioneer-AI/codex-host/releases/latest";
export const CODEXHOST_CNB_LATEST_MANIFEST_URL =
  "https://cnb.cool/BytePioneer-AI/codex-host/-/releases/latest/download/release-manifest.json";
export const CODEXHOST_R2_LATEST_MANIFEST_URL =
  "https://dl.chost.dev/releases/latest/release-manifest.json";

const REPO_SLUG_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u;
const SHA256_DIGEST_PATTERN = /^sha256:([0-9a-f]{64})$/u;

export function validateRepoSlug(repo: string, label = "repository"): string {
  if (!REPO_SLUG_PATTERN.test(repo) || repo.includes("..")) {
    throw new Error(`Invalid ${label} slug: ${repo}`);
  }
  return repo;
}

export function cnbLatestManifestUrl(cnbRepo: string = OFFICIAL_CNB_REPO): string {
  const repo = validateRepoSlug(cnbRepo, "CNB repository");
  return `https://cnb.cool/${repo}/-/releases/latest/download/release-manifest.json`;
}

export function cnbAssetDownloadUrl(cnbRepo: string, tagName: string, assetName: string): string {
  const repo = validateRepoSlug(cnbRepo, "CNB repository");
  return `https://cnb.cool/${repo}/-/releases/download/${tagName}/${assetName}`;
}

export function r2LatestManifestUrl(): string {
  return CODEXHOST_R2_LATEST_MANIFEST_URL;
}

export function r2AssetDownloadUrl(tagName: string, assetName: string): string {
  if (!tagName.startsWith("v")) {
    throw new Error(`Invalid release tag: ${tagName}`);
  }
  const version = requireSemanticVersion(tagName.slice(1));
  return `${OFFICIAL_R2_MIRROR_ORIGIN}/releases/v${version}/${assetName}`;
}

export function githubAssetDownloadUrl(
  githubRepo: string,
  tagName: string,
  assetName: string,
): string {
  const repo = validateRepoSlug(githubRepo, "GitHub repository");
  return `https://github.com/${repo}/releases/download/${tagName}/${assetName}`;
}

export function githubReleaseNotesUrl(githubRepo: string, tagName: string): string {
  const repo = validateRepoSlug(githubRepo, "GitHub repository");
  return `https://github.com/${repo}/releases/tag/${tagName}`;
}

export type ReleaseTarget =
  "macos-arm64" | "macos-x64" | "windows-x64" | "windows-arm64" | "linux-x64" | "linux-arm64";

export interface CodexhostLatestRelease {
  version: string;
  tagName?: string;
  publishedAt?: string | null;
  releaseNotes: string | null;
  releaseNotesUrl: string | null;
  assets: readonly CodexhostReleaseAsset[];
  /** Discovery source that produced this release when fetched via multi-source racing. */
  discoverySource?: "github" | "cnb" | "r2";
}

export interface CodexhostReleaseAsset {
  name: string;
  size: number;
  digest: string | null;
  downloadUrl: string;
  alternateDownloadUrls?: readonly string[];
}

export interface CodexhostReleaseHistoryEntry {
  readonly version: string;
  readonly tagName: string;
  readonly publishedAt: string | null;
  readonly releaseNotes: string | null;
  readonly releaseNotesUrl: string;
}

export interface GitHubRecentReleasesFetchOptions {
  fetch?: typeof fetch;
  signal?: AbortSignal;
  githubRepo?: string;
  limit?: number;
  etag?: string | null;
  cachedReleases?: readonly CodexhostReleaseHistoryEntry[] | null;
  onEtag?(etag: string | null): void;
}

export interface SelectedReleaseArtifact {
  name: string;
  source: ArtifactSource;
}

export interface GitHubReleaseFetchOptions {
  fetch?: typeof fetch;
  signal?: AbortSignal;
  githubRepo?: string;
  etag?: string | null;
  cachedRelease?: CodexhostLatestRelease | null;
  onEtag?(etag: string | null): void;
}

export type ConditionalGitHubReleaseResult =
  | { readonly status: "not-modified"; readonly etag: string | null }
  | {
      readonly status: "modified";
      readonly release: CodexhostLatestRelease;
      readonly etag: string | null;
    };

function record(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`${label} must be an object`);
  }
  return value as Record<string, unknown>;
}

function releaseAsset(value: unknown, downloadUrlPrefix: string): CodexhostReleaseAsset {
  const asset = record(value, "GitHub Release asset");
  if (
    typeof asset.name !== "string" ||
    asset.name.length === 0 ||
    asset.name.length > 160 ||
    !Number.isSafeInteger(asset.size) ||
    (asset.size as number) <= 0 ||
    (asset.size as number) > 2 * 1024 * 1024 * 1024 ||
    (asset.digest != null && typeof asset.digest !== "string") ||
    typeof asset.browser_download_url !== "string" ||
    !asset.browser_download_url.startsWith(downloadUrlPrefix)
  ) {
    throw new Error("GitHub Release asset is invalid");
  }
  const url = new URL(asset.browser_download_url);
  if (url.username || url.password || url.search || url.hash) {
    throw new Error("GitHub Release asset URL is invalid");
  }
  return {
    name: asset.name,
    size: asset.size as number,
    digest: typeof asset.digest === "string" ? asset.digest : null,
    downloadUrl: asset.browser_download_url,
  };
}

export function parseLatestGitHubRelease(
  value: unknown,
  options: { githubRepo?: string } = {},
): CodexhostLatestRelease {
  const githubRepo = validateRepoSlug(
    options.githubRepo ?? OFFICIAL_GITHUB_REPO,
    "GitHub repository",
  );
  const downloadUrlPrefix = `https://github.com/${githubRepo}/releases/download/`;
  const release = record(value, "GitHub latest Release");
  if (
    release.draft !== false ||
    release.prerelease !== false ||
    typeof release.tag_name !== "string" ||
    !release.tag_name.startsWith("v") ||
    typeof release.html_url !== "string" ||
    (release.body != null && typeof release.body !== "string") ||
    (release.published_at != null && typeof release.published_at !== "string") ||
    !Array.isArray(release.assets)
  ) {
    throw new Error("GitHub latest Release is invalid");
  }
  const version = requireSemanticVersion(release.tag_name.slice(1));
  const expectedNotesUrl = githubReleaseNotesUrl(githubRepo, release.tag_name);
  if (release.html_url !== expectedNotesUrl) {
    throw new Error("GitHub Release notes URL does not match its tag");
  }
  const rawNotes = typeof release.body === "string" ? stripGitHubReleaseSections(release.body) : "";
  const releaseNotes = rawNotes.trim().length > 0 ? rawNotes.slice(0, 20_000) : null;
  return Object.freeze({
    version,
    tagName: release.tag_name,
    publishedAt: typeof release.published_at === "string" ? release.published_at : null,
    releaseNotes,
    releaseNotesUrl: release.html_url,
    assets: Object.freeze(release.assets.map((asset) => releaseAsset(asset, downloadUrlPrefix))),
  });
}

export async function fetchLatestGitHubReleaseConditional(
  options: GitHubReleaseFetchOptions = {},
): Promise<ConditionalGitHubReleaseResult> {
  const githubRepo = validateRepoSlug(
    options.githubRepo ?? OFFICIAL_GITHUB_REPO,
    "GitHub repository",
  );
  const latestUrl = `https://api.github.com/repos/${githubRepo}/releases/latest`;
  const response = await requestGitHubRelease(latestUrl, options);
  const etag = response.headers.get("etag") ?? options.etag ?? null;
  if (response.status === 304) {
    options.onEtag?.(etag);
    return { status: "not-modified", etag };
  }
  if (!response.ok)
    throw new Error(`GitHub latest Release request failed with HTTP ${response.status}`);
  const release = parseLatestGitHubRelease(await response.json(), { githubRepo });
  options.onEtag?.(response.headers.get("etag"));
  return { status: "modified", release, etag: response.headers.get("etag") };
}

export async function fetchLatestGitHubRelease(
  options: GitHubReleaseFetchOptions = {},
): Promise<CodexhostLatestRelease> {
  const result = await fetchLatestGitHubReleaseConditional(options);
  if (result.status === "not-modified") {
    if (options.cachedRelease) return options.cachedRelease;
    throw new Error("GitHub latest Release returned HTTP 304 without a cached release");
  }
  return result.release;
}

const DEFAULT_RECENT_RELEASES_LIMIT = 8;
const MAX_RECENT_RELEASES_LIMIT = 20;

export function parseRecentGitHubReleases(
  value: unknown,
  options: { githubRepo?: string; limit?: number } = {},
): readonly CodexhostReleaseHistoryEntry[] {
  const githubRepo = validateRepoSlug(
    options.githubRepo ?? OFFICIAL_GITHUB_REPO,
    "GitHub repository",
  );
  if (!Array.isArray(value)) {
    throw new Error("GitHub Releases list must be an array");
  }
  const limit = Math.max(
    1,
    Math.min(MAX_RECENT_RELEASES_LIMIT, Math.floor(options.limit ?? DEFAULT_RECENT_RELEASES_LIMIT)),
  );
  const seenVersions = new Set<string>();
  const entries: CodexhostReleaseHistoryEntry[] = [];
  for (const item of value) {
    if (typeof item !== "object" || item === null || Array.isArray(item)) continue;
    const release = item as Record<string, unknown>;
    if (release.draft !== false || release.prerelease !== false) continue;
    if (typeof release.tag_name !== "string" || !release.tag_name.startsWith("v")) continue;
    let version: string;
    try {
      version = requireSemanticVersion(release.tag_name.slice(1));
    } catch {
      // Ignore non-semver tags safely without failing the entire list.
      continue;
    }
    if (seenVersions.has(version)) continue;
    const expectedNotesUrl = githubReleaseNotesUrl(githubRepo, release.tag_name);
    const htmlUrl =
      typeof release.html_url === "string" && release.html_url === expectedNotesUrl
        ? release.html_url
        : expectedNotesUrl;
    const rawNotes =
      typeof release.body === "string" ? stripGitHubReleaseSections(release.body) : "";
    const releaseNotes = rawNotes.trim().length > 0 ? rawNotes.slice(0, 20_000) : null;
    seenVersions.add(version);
    entries.push(
      Object.freeze({
        version,
        tagName: release.tag_name,
        publishedAt: typeof release.published_at === "string" ? release.published_at : null,
        releaseNotes,
        releaseNotesUrl: htmlUrl,
      }),
    );
  }
  entries.sort((left, right) => compareSemanticVersions(right.version, left.version));
  return Object.freeze(entries.slice(0, limit));
}

export async function fetchRecentGitHubReleases(
  options: GitHubRecentReleasesFetchOptions = {},
): Promise<readonly CodexhostReleaseHistoryEntry[]> {
  const githubRepo = validateRepoSlug(
    options.githubRepo ?? OFFICIAL_GITHUB_REPO,
    "GitHub repository",
  );
  const limit = Math.max(
    1,
    Math.min(MAX_RECENT_RELEASES_LIMIT, Math.floor(options.limit ?? DEFAULT_RECENT_RELEASES_LIMIT)),
  );
  // Request extra items so filtering drafts or prereleases still returns a full stable window.
  const perPage = Math.min(30, Math.max(limit * 2, limit));
  const listUrl = `https://api.github.com/repos/${githubRepo}/releases?per_page=${perPage}`;
  const response = await requestGitHubRelease(listUrl, options);
  const etag = response.headers.get("etag") ?? options.etag ?? null;
  if (response.status === 304) {
    options.onEtag?.(etag);
    if (options.cachedReleases) return options.cachedReleases.slice(0, limit);
    throw new Error("GitHub Releases list returned HTTP 304 without cached releases");
  }
  if (!response.ok) {
    throw new Error(`GitHub Releases list request failed with HTTP ${response.status}`);
  }
  const releases = parseRecentGitHubReleases(await response.json(), { githubRepo, limit });
  options.onEtag?.(response.headers.get("etag"));
  return releases;
}

function requestGitHubRelease(url: string, options: GitHubReleaseFetchOptions): Promise<Response> {
  const fetchImpl = options.fetch ?? fetch;
  const headers: Record<string, string> = {
    accept: "application/vnd.github+json",
    "user-agent": "codexhost-updater",
    "x-github-api-version": "2022-11-28",
  };
  if (options.etag) {
    headers["if-none-match"] = options.etag;
  }
  return fetchImpl(url, {
    headers,
    redirect: "error",
    ...(options.signal ? { signal: options.signal } : {}),
  });
}

/** Read the formal Release announcement for this exact version from static GitHub/CNB manifests. */
export async function fetchGitHubReleaseAnnouncement(
  version: string,
  options: GitHubReleaseFetchOptions = {},
): Promise<ReleaseAnnouncement | null> {
  return fetchReleaseAnnouncementFromManifests(version, {
    ...(options.fetch ? { fetch: options.fetch } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
    ...(options.githubRepo ? { githubRepo: options.githubRepo } : {}),
  });
}

function numericIdentifiers(value: string): [number, number, number] {
  const core = value.split(/[+-]/u, 1)[0] ?? "";
  const parts = core.split(".").map(Number);
  return [parts[0] ?? 0, parts[1] ?? 0, parts[2] ?? 0];
}

// Build metadata starts at the first "+" and the prerelease at the first "-" before it; both may
// hold more hyphens, as in 1.2.3-rc-1+sha-abc.
function prereleaseOf(version: string): string | undefined {
  const withoutBuild = version.split("+", 1)[0] ?? "";
  const dash = withoutBuild.indexOf("-");
  return dash < 0 ? undefined : withoutBuild.slice(dash + 1);
}

export function compareSemanticVersions(leftValue: string, rightValue: string): number {
  const left = requireSemanticVersion(leftValue);
  const right = requireSemanticVersion(rightValue);
  const leftNumbers = numericIdentifiers(left);
  const rightNumbers = numericIdentifiers(right);
  for (let index = 0; index < 3; index += 1) {
    const difference = (leftNumbers[index] ?? 0) - (rightNumbers[index] ?? 0);
    if (difference !== 0) return difference < 0 ? -1 : 1;
  }
  const leftPrerelease = prereleaseOf(left);
  const rightPrerelease = prereleaseOf(right);
  if (leftPrerelease === rightPrerelease) return 0;
  if (leftPrerelease === undefined) return 1;
  if (rightPrerelease === undefined) return -1;
  const leftParts = leftPrerelease.split(".");
  const rightParts = rightPrerelease.split(".");
  for (let index = 0; index < Math.max(leftParts.length, rightParts.length); index += 1) {
    const leftPart = leftParts[index];
    const rightPart = rightParts[index];
    if (leftPart === rightPart) continue;
    if (leftPart === undefined) return -1;
    if (rightPart === undefined) return 1;
    const leftNumeric = /^\d+$/u.test(leftPart);
    const rightNumeric = /^\d+$/u.test(rightPart);
    if (leftNumeric && rightNumeric) return Number(leftPart) < Number(rightPart) ? -1 : 1;
    if (leftNumeric !== rightNumeric) return leftNumeric ? -1 : 1;
    return leftPart < rightPart ? -1 : 1;
  }
  return 0;
}

export function expectedInstallerAssetName(version: string, target: ReleaseTarget): string {
  requireSemanticVersion(version);
  const extension = target.startsWith("macos-")
    ? "dmg"
    : target.startsWith("windows-")
      ? "exe"
      : "tar.gz";
  return `codexhost-${version}-${target}.${extension}`;
}

export function selectInstallerReleaseArtifact(
  release: CodexhostLatestRelease,
  target: ReleaseTarget,
  options: { githubRepo?: string; cnbRepo?: string | null; r2Mirror?: boolean } = {},
): SelectedReleaseArtifact {
  const githubRepo = validateRepoSlug(
    options.githubRepo ?? OFFICIAL_GITHUB_REPO,
    "GitHub repository",
  );
  const cnbRepo =
    options.cnbRepo === null
      ? null
      : options.cnbRepo !== undefined
        ? validateRepoSlug(options.cnbRepo, "CNB repository")
        : githubRepo === OFFICIAL_GITHUB_REPO
          ? OFFICIAL_CNB_REPO
          : null;
  const r2Enabled = githubRepo === OFFICIAL_GITHUB_REPO && options.r2Mirror !== false;
  const name = expectedInstallerAssetName(release.version, target);
  const matches = release.assets.filter((asset) => asset.name === name);
  if (matches.length !== 1) throw new Error(`GitHub Release must contain exactly one ${name}`);
  const asset = matches[0];
  if (!asset) throw new Error(`GitHub Release must contain exactly one ${name}`);
  const digest = asset.digest === null ? null : SHA256_DIGEST_PATTERN.exec(asset.digest);
  const sha256 = digest?.[1];
  if (!sha256) throw new Error(`GitHub Release asset ${name} has no valid SHA-256 digest`);
  const tagName = `v${release.version}`;
  const allowedUrls = new Set<string>([githubAssetDownloadUrl(githubRepo, tagName, name)]);
  if (cnbRepo !== null) {
    allowedUrls.add(cnbAssetDownloadUrl(cnbRepo, tagName, name));
  }
  if (r2Enabled) {
    allowedUrls.add(r2AssetDownloadUrl(tagName, name));
  }
  if (!allowedUrls.has(asset.downloadUrl)) {
    throw new Error(`GitHub Release asset ${name} has an unexpected download URL`);
  }
  const alternateUrls: string[] = [];
  for (const alternate of asset.alternateDownloadUrls ?? []) {
    if (!allowedUrls.has(alternate)) {
      throw new Error(`GitHub Release asset ${name} has an unexpected alternate download URL`);
    }
    if (alternate !== asset.downloadUrl && !alternateUrls.includes(alternate)) {
      alternateUrls.push(alternate);
    }
  }
  return Object.freeze({
    name,
    source: Object.freeze({
      url: asset.downloadUrl,
      ...(alternateUrls.length > 0 ? { alternateUrls: Object.freeze(alternateUrls) } : {}),
      sha256,
      size: asset.size,
    }),
  });
}
