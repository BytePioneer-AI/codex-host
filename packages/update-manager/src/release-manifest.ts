import {
  RELEASE_ANNOUNCEMENT_MAX_VISUAL_SVG_LENGTH,
  releaseAnnouncementSchema,
  updateSemanticVersionSchema,
  type ReleaseAnnouncement,
  type ReleaseAnnouncementContent,
} from "@codexhost/shared-contracts";

import {
  OFFICIAL_CNB_REPO,
  OFFICIAL_GITHUB_REPO,
  OFFICIAL_R2_MIRROR_ORIGIN,
  cnbAssetDownloadUrl,
  githubAssetDownloadUrl,
  githubReleaseNotesUrl,
  r2AssetDownloadUrl,
  validateRepoSlug,
  type CodexhostLatestRelease,
  type CodexhostReleaseAsset,
} from "./github-release.js";
import {
  parseReleaseAnnouncementMarkdown,
  stripGitHubReleaseSections,
} from "./release-announcement.js";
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
  primarySource: "github" | "cnb" | "r2";
  githubRepo?: string;
  cnbRepo?: string | null;
  r2Mirror?: boolean;
  expectedTagName?: string;
}

export interface GitHubStaticManifestFetchOptions {
  fetch?: typeof fetch;
  signal?: AbortSignal;
  githubRepo?: string;
  cnbRepo?: string | null;
  r2Mirror?: boolean;
  manifestUrl?: string;
}

export interface ReleaseAnnouncementFetchOptions {
  fetch?: typeof fetch;
  signal?: AbortSignal;
  githubRepo?: string;
  cnbRepo?: string | null;
  r2Mirror?: boolean;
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

export function r2TagManifestUrl(tagName: string): string {
  const normalizedTag = requireReleaseTag(tagName);
  return `${OFFICIAL_R2_MIRROR_ORIGIN}/releases/${normalizedTag}/${RELEASE_MANIFEST_FILENAME}`;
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
  const r2Enabled = githubRepo === OFFICIAL_GITHUB_REPO && options.r2Mirror !== false;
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
    const r2Url = r2Enabled ? r2AssetDownloadUrl(tagName, entry.name) : null;
    const downloadUrl =
      options.primarySource === "r2" && r2Url
        ? r2Url
        : options.primarySource === "cnb" && cnbUrl
          ? cnbUrl
          : ghUrl;
    const alternates = [r2Url, cnbUrl, ghUrl].filter(
      (candidate): candidate is string => candidate !== null && candidate !== downloadUrl,
    );
    return Object.freeze({
      name: entry.name,
      size: entry.size,
      digest: `sha256:${entry.sha256}`,
      downloadUrl,
      ...(alternates.length > 0 ? { alternateDownloadUrls: Object.freeze(alternates) } : {}),
    });
  });

  const rawNotes = typeof value.body === "string" ? stripGitHubReleaseSections(value.body) : "";
  const releaseNotes = rawNotes.trim().length > 0 ? rawNotes.slice(0, 20_000) : null;

  return Object.freeze({
    version,
    tagName,
    publishedAt: typeof value.publishedAt === "string" ? value.publishedAt : null,
    releaseNotes,
    releaseNotesUrl: githubReleaseNotesUrl(githubRepo, tagName),
    assets: Object.freeze(assets),
  });
}

function attachAnnouncementVisuals(
  content: ReleaseAnnouncementContent | null,
  rawVisuals: unknown,
): ReleaseAnnouncementContent | null {
  if (!content || !Array.isArray(rawVisuals)) return content;
  return {
    ...content,
    themes: content.themes.map((theme, index) => {
      const candidate = rawVisuals[index];
      if (
        typeof candidate !== "string" ||
        candidate.length === 0 ||
        candidate.length > RELEASE_ANNOUNCEMENT_MAX_VISUAL_SVG_LENGTH ||
        candidate.trim().length === 0
      ) {
        return theme;
      }
      return { ...theme, visualSvg: candidate };
    }),
  };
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
  const parsedMarkdown = parseReleaseAnnouncementMarkdown(value.body);
  const visualsRecord = isPlainRecord(value.announcementVisuals) ? value.announcementVisuals : null;
  const parsed = releaseAnnouncementSchema.safeParse({
    version: expectedVersion,
    url: githubReleaseNotesUrl(githubRepo, tag),
    publishedAt: value.publishedAt,
    zh: attachAnnouncementVisuals(parsedMarkdown.zh, visualsRecord?.zh),
    en: attachAnnouncementVisuals(parsedMarkdown.en, visualsRecord?.en),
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
      ...(options.r2Mirror !== undefined ? { r2Mirror: options.r2Mirror } : {}),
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
          ...(options.r2Mirror !== undefined ? { r2Mirror: options.r2Mirror } : {}),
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
  const r2Enabled = githubRepo === OFFICIAL_GITHUB_REPO && options.r2Mirror !== false;
  const tag = `v${version}`;
  const timeout = AbortSignal.timeout(ANNOUNCEMENT_TIMEOUT_MS);
  const baseSignal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;

  const ghController = new AbortController();
  const cnbController = cnbRepo ? new AbortController() : null;
  const r2Controller = r2Enabled ? new AbortController() : null;
  const onBaseAbort = () => {
    ghController.abort(baseSignal.reason);
    cnbController?.abort(baseSignal.reason);
    r2Controller?.abort(baseSignal.reason);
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
    const tasks: Array<
      Promise<{ source: "github" | "cnb" | "r2"; announcement: ReleaseAnnouncement }>
    > = [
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
    if (r2Enabled && r2Controller) {
      tasks.push(
        trySource(r2TagManifestUrl(tag), "r2", r2Controller.signal).then((announcement) => ({
          source: "r2" as const,
          announcement,
        })),
      );
    }
    const winner = await Promise.any(tasks);
    if (winner.source !== "github") ghController.abort();
    if (winner.source !== "cnb") cnbController?.abort();
    if (winner.source !== "r2") r2Controller?.abort();
    return winner.announcement;
  } catch {
    return null;
  } finally {
    baseSignal.removeEventListener("abort", onBaseAbort);
  }
}
