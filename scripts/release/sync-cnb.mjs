import { createReadStream, existsSync } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { isElectronRuntimeTag } from "./electron-runtime.mjs";
import {
  RELEASE_MANIFEST_FILENAME,
  RELEASE_MANIFEST_SCHEMA_VERSION,
  computeFileIntegrity,
} from "./release-manifest.mjs";

export const DEFAULT_CNB_API_BASE = "https://api.cnb.cool";
// CNB hosts a release-mirror repository with only the initial `main` branch (no mirrored GitHub
// source commits or tags), so newly created CNB releases anchor auto-created tags on `main`.
export const DEFAULT_TARGET_COMMITISH = "main";
export const DEFAULT_KEEP_RELEASES = 15;
export const DEFAULT_RETRY_ATTEMPTS = 3;
export const DEFAULT_RETRY_BASE_DELAY_MS = 1000;
export const DEFAULT_API_TIMEOUT_MS = 30_000;
export const DEFAULT_UPLOAD_TIMEOUT_MS = 10 * 60 * 1000;
export const DEFAULT_PAGE_SIZE = 50;
export const MAX_LIST_PAGES = 40;
export const CNB_API_ACCEPT = "application/vnd.cnb.api+json";

const positiveIntegerPattern = /^[1-9]\d*$/u;
const sha256HexPattern = /^[0-9a-f]{64}$/u;
const semverTagPattern =
  /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z.-]+))?(?:\+([0-9A-Za-z.-]+))?$/u;
const numericIdentifierPattern = /^(?:0|[1-9]\d*)$/u;
const nonEmptyIdentifierPattern = /^[0-9A-Za-z-]+$/u;
const retryableStatusCodes = new Set([408, 429, 500, 502, 503, 504]);
const maxRetryAfterMs = 30_000;

function compareAscii(left, right) {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

function parsePositiveInteger(option, raw) {
  if (typeof raw !== "string" || !positiveIntegerPattern.test(raw)) {
    throw new Error(`${option} must be a positive integer`);
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`${option} must be a positive integer`);
  }
  return value;
}

function parseBooleanFlag(option, raw) {
  if (raw === "true" || raw === "1") return true;
  if (raw === "false" || raw === "0") return false;
  throw new Error(`${option} must be "true" or "false": ${raw}`);
}

export function normalizeApiBaseUrl(rawUrl) {
  const candidate = rawUrl === undefined || rawUrl === "" ? DEFAULT_CNB_API_BASE : rawUrl;
  if (typeof candidate !== "string" || candidate.trim().length === 0) {
    throw new Error(`--api-base must be a valid http(s) URL: ${candidate}`);
  }
  let parsed;
  try {
    parsed = new URL(candidate);
  } catch {
    throw new Error(`--api-base must be a valid http(s) URL: ${candidate}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`--api-base must use http or https protocol: ${candidate}`);
  }
  if (parsed.username || parsed.password) {
    throw new Error("--api-base must not include embedded credentials");
  }
  if (parsed.search !== "" || parsed.hash !== "") {
    throw new Error("--api-base must not include query or fragment");
  }
  return parsed.href.replace(/\/+$/u, "");
}

export function normalizeRepoSlug(rawSlug) {
  if (typeof rawSlug !== "string") return "";
  const trimmed = rawSlug
    .trim()
    .replace(/^\/+/u, "")
    .replace(/\/+$/u, "")
    .replace(/\.git$/iu, "");
  if (!trimmed) return "";

  const segments = trimmed.split("/");
  if (
    segments.length < 2 ||
    segments.some(
      (segment) =>
        segment.length === 0 ||
        segment === "." ||
        segment === ".." ||
        /[\s?#\\]/u.test(segment) ||
        segment.includes(":"),
    )
  ) {
    throw new Error(`invalid CNB repo slug "${trimmed}": expected "<org>/<repo>"`);
  }
  return segments.join("/");
}

function encodeRepoPath(repoSlug) {
  return repoSlug
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
}

export function sanitizeUrlForLog(rawUrl) {
  if (typeof rawUrl !== "string") return String(rawUrl);
  try {
    const parsed = new URL(rawUrl);
    const hadQuery = parsed.search.length > 0;
    const hadHash = parsed.hash.length > 0;
    parsed.username = "";
    parsed.password = "";
    parsed.search = "";
    parsed.hash = "";
    const base = parsed.href;
    if (hadQuery) return `${base}?[redacted]`;
    if (hadHash) return `${base}#[redacted]`;
    return base;
  } catch {
    return rawUrl.replace(/[?#].*$/u, "?[redacted]");
  }
}

export function sanitizeForLog(text, { token } = {}) {
  let result = String(text ?? "");
  if (typeof token === "string" && token.length > 0) {
    result = result.replaceAll(token, "[REDACTED]");
  }
  result = result.replace(/Bearer\s+[^\s"',;]+/giu, "Bearer [REDACTED]");
  result = result.replace(/https?:\/\/[^\s"'<>)]+/giu, (match) => sanitizeUrlForLog(match));
  return result;
}

export function parseSemverTag(tagName) {
  if (typeof tagName !== "string") return null;
  const trimmed = tagName.trim();
  const match = semverTagPattern.exec(trimmed);
  if (!match) return null;

  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  if (
    !Number.isSafeInteger(major) ||
    !Number.isSafeInteger(minor) ||
    !Number.isSafeInteger(patch)
  ) {
    return null;
  }

  let prerelease = [];
  if (match[4] !== undefined) {
    const parts = match[4].split(".");
    for (const part of parts) {
      if (!nonEmptyIdentifierPattern.test(part)) return null;
      if (/^\d+$/u.test(part)) {
        if (!numericIdentifierPattern.test(part)) return null;
        const numeric = Number(part);
        if (!Number.isSafeInteger(numeric)) return null;
        prerelease.push(numeric);
      } else {
        prerelease.push(part);
      }
    }
  }

  return { major, minor, patch, prerelease };
}

function compareSemverAscending(left, right) {
  if (left.major !== right.major) return left.major - right.major;
  if (left.minor !== right.minor) return left.minor - right.minor;
  if (left.patch !== right.patch) return left.patch - right.patch;

  const leftHasPre = left.prerelease.length > 0;
  const rightHasPre = right.prerelease.length > 0;
  if (!leftHasPre && !rightHasPre) return 0;
  if (!leftHasPre) return 1;
  if (!rightHasPre) return -1;

  const limit = Math.min(left.prerelease.length, right.prerelease.length);
  for (let index = 0; index < limit; index += 1) {
    const leftPart = left.prerelease[index];
    const rightPart = right.prerelease[index];
    if (leftPart === rightPart) continue;
    const leftNum = typeof leftPart === "number";
    const rightNum = typeof rightPart === "number";
    if (leftNum && rightNum) return leftPart - rightPart;
    if (leftNum) return -1;
    if (rightNum) return 1;
    return compareAscii(leftPart, rightPart);
  }
  return left.prerelease.length - right.prerelease.length;
}

function releaseTimestampMs(release) {
  for (const field of [release?.published_at, release?.created_at, release?.updated_at]) {
    if (typeof field !== "string" || field.trim().length === 0) continue;
    const parsed = Date.parse(field);
    if (Number.isFinite(parsed)) return parsed;
  }
  return Number.NEGATIVE_INFINITY;
}

/**
 * Strict weak ordering (newest first) for CNB releases:
 * 1. Valid semver tags rank ahead of non-semver tags and sort by SemVer descending.
 * 2. Non-semver / malformed tags never throw and sort by publish/create timestamp descending.
 * 3. Equal ranks tie-break by timestamp descending, then tag_name / id descending.
 */
export function compareReleasesNewestFirst(left, right) {
  const leftSemver = parseSemverTag(left?.tag_name);
  const rightSemver = parseSemverTag(right?.tag_name);

  if (leftSemver && rightSemver) {
    const semverDiff = compareSemverAscending(rightSemver, leftSemver);
    if (semverDiff !== 0) return semverDiff;
  } else if (leftSemver) {
    return -1;
  } else if (rightSemver) {
    return 1;
  }

  const leftTime = releaseTimestampMs(left);
  const rightTime = releaseTimestampMs(right);
  if (leftTime !== rightTime) {
    return rightTime - leftTime;
  }

  const tagDiff = compareAscii(String(right?.tag_name ?? ""), String(left?.tag_name ?? ""));
  if (tagDiff !== 0) return tagDiff;

  return compareAscii(String(right?.id ?? ""), String(left?.id ?? ""));
}

export function selectReleasesToPrune(releases, { keep = DEFAULT_KEEP_RELEASES, currentTag } = {}) {
  if (!Array.isArray(releases) || releases.length === 0) return [];
  const formalReleases = releases
    .filter(
      (release) =>
        release &&
        !release.draft &&
        !release.prerelease &&
        release.id &&
        !isElectronRuntimeTag(release.tag_name),
    )
    .sort(compareReleasesNewestFirst);

  if (formalReleases.length <= keep) return [];

  return formalReleases
    .slice(keep)
    .filter(
      (release) =>
        (!currentTag || release.tag_name !== currentTag) && !isElectronRuntimeTag(release.tag_name),
    );
}

export function resolveMakeLatest(existingReleases, { tag, prerelease = false, publishedAt } = {}) {
  if (prerelease || isElectronRuntimeTag(tag)) return "false";
  if (!Array.isArray(existingReleases) || existingReleases.length === 0) return "true";

  const formalReleases = existingReleases
    .filter(
      (release) =>
        release && !release.draft && !release.prerelease && !isElectronRuntimeTag(release.tag_name),
    )
    .sort(compareReleasesNewestFirst);

  if (formalReleases.length === 0) return "true";

  const newestExisting = formalReleases[0];
  if (newestExisting.tag_name === tag) return "true";

  const candidate = {
    tag_name: tag,
    published_at: publishedAt || new Date().toISOString(),
  };
  return compareReleasesNewestFirst(candidate, newestExisting) <= 0 ? "true" : "false";
}

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function parseRetryAfterMs(headerValue, nowMs = Date.now()) {
  if (typeof headerValue !== "string" || headerValue.trim().length === 0) return null;
  const trimmed = headerValue.trim();
  if (/^\d+$/u.test(trimmed)) {
    return Math.min(Number(trimmed) * 1000, maxRetryAfterMs);
  }
  const targetMs = Date.parse(trimmed);
  if (Number.isFinite(targetMs)) {
    return Math.min(Math.max(0, targetMs - nowMs), maxRetryAfterMs);
  }
  return null;
}

class HttpRequestError extends Error {
  constructor(message, { status, retryable, retryAfterMs = null }) {
    super(message);
    this.name = "HttpRequestError";
    this.status = status;
    this.retryable = retryable;
    this.retryAfterMs = retryAfterMs;
  }
}

async function readErrorSnippet(response, token) {
  try {
    const raw = await response.text();
    const compact = raw.replace(/\s+/gu, " ").trim().slice(0, 200);
    return compact ? sanitizeForLog(compact, { token }) : "";
  } catch {
    return "";
  }
}

async function withTimeout(timeoutMs, operation) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  try {
    return await operation(controller.signal);
  } finally {
    clearTimeout(timer);
  }
}

async function withRetries(
  label,
  operation,
  {
    retryAttempts = DEFAULT_RETRY_ATTEMPTS,
    retryBaseDelayMs = DEFAULT_RETRY_BASE_DELAY_MS,
    sleep = defaultSleep,
    token,
    warn = console.warn,
  } = {},
) {
  const maxAttempts = Math.max(1, retryAttempts + 1);
  let lastError;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      return await operation(attempt);
    } catch (error) {
      lastError = error;
      const isRetryable = error instanceof HttpRequestError ? error.retryable : true;

      if (!isRetryable || attempt >= maxAttempts) {
        if (error instanceof Error) {
          error.message = sanitizeForLog(error.message, { token });
        }
        throw error;
      }

      const backoffMs =
        error instanceof HttpRequestError && error.retryAfterMs !== null
          ? error.retryAfterMs
          : Math.min(retryBaseDelayMs * 2 ** (attempt - 1), maxRetryAfterMs);

      const safeReason = sanitizeForLog(error instanceof Error ? error.message : String(error), {
        token,
      });
      warn(
        `CNB ${label} failed (attempt ${attempt}/${maxAttempts}): ${safeReason}; retrying in ${backoffMs}ms`,
      );
      await sleep(backoffMs);
    }
  }

  throw lastError;
}

async function walkFilesRecursive(directory) {
  const entries = await readdir(directory, { withFileTypes: true });
  const results = [];
  for (const entry of entries) {
    const fullPath = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      results.push(...(await walkFilesRecursive(fullPath)));
    } else if (entry.isFile()) {
      results.push(fullPath);
    }
  }
  return results;
}

async function readAndValidateManifest(manifestPath) {
  const raw = await readFile(manifestPath, "utf8");
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(
      `invalid JSON in release manifest ${manifestPath}: ${error instanceof Error ? error.message : error}`,
      { cause: error },
    );
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`release manifest must be a JSON object: ${manifestPath}`);
  }
  if (parsed.schemaVersion !== RELEASE_MANIFEST_SCHEMA_VERSION) {
    throw new Error(
      `unsupported release manifest schemaVersion (${parsed.schemaVersion}) in ${manifestPath}`,
    );
  }
  if (typeof parsed.tagName !== "string" || parsed.tagName.trim().length === 0) {
    throw new Error(`release manifest missing valid tagName: ${manifestPath}`);
  }
  if (!Array.isArray(parsed.assets) || parsed.assets.length === 0) {
    throw new Error(`release manifest missing non-empty assets list: ${manifestPath}`);
  }
  for (const asset of parsed.assets) {
    if (
      !asset ||
      typeof asset !== "object" ||
      typeof asset.name !== "string" ||
      asset.name.trim().length === 0 ||
      !Number.isSafeInteger(asset.size) ||
      asset.size <= 0 ||
      typeof asset.sha256 !== "string" ||
      !sha256HexPattern.test(asset.sha256)
    ) {
      throw new Error(`release manifest contains an invalid asset entry: ${manifestPath}`);
    }
  }
  return parsed;
}

export async function resolveUploadPlan({
  dir,
  manifestPath,
  tag,
  name,
  body,
  notesFile,
  prerelease,
}) {
  if (typeof dir !== "string" || dir.trim().length === 0) {
    throw new Error("--dir is required");
  }
  const resolvedDir = path.resolve(dir);

  let effectiveManifestPath = manifestPath ? path.resolve(manifestPath) : undefined;
  if (!effectiveManifestPath) {
    const candidate = path.join(resolvedDir, RELEASE_MANIFEST_FILENAME);
    if (existsSync(candidate)) {
      effectiveManifestPath = candidate;
    }
  }

  let manifest = null;
  if (effectiveManifestPath) {
    manifest = await readAndValidateManifest(effectiveManifestPath);
  }

  const resolvedTag = tag?.trim() || manifest?.tagName?.trim();
  if (!resolvedTag) {
    throw new Error("--tag is required when no release-manifest.json is provided");
  }
  if (tag && manifest && tag.trim() !== manifest.tagName.trim()) {
    throw new Error(
      `--tag (${tag.trim()}) does not match manifest tagName (${manifest.tagName.trim()})`,
    );
  }

  const resolvedName =
    name !== undefined && name.trim().length > 0
      ? name.trim()
      : manifest?.name?.trim() || resolvedTag;

  let resolvedBody;
  if (body !== undefined) {
    resolvedBody = String(body);
  } else if (notesFile !== undefined) {
    resolvedBody = await readFile(notesFile, "utf8");
  } else if (typeof manifest?.body === "string") {
    resolvedBody = manifest.body;
  } else {
    resolvedBody = "";
  }

  const resolvedPrerelease =
    prerelease !== undefined ? Boolean(prerelease) : Boolean(manifest?.prerelease);

  const binaryAssets = [];

  if (manifest) {
    const allFiles = await walkFilesRecursive(resolvedDir);
    const byName = new Map();
    for (const filePath of allFiles) {
      const fileName = path.basename(filePath);
      const list = byName.get(fileName) ?? [];
      list.push(filePath);
      byName.set(fileName, list);
    }

    const sortedAssets = [...manifest.assets]
      .filter((asset) => asset.name !== RELEASE_MANIFEST_FILENAME)
      .sort((left, right) => compareAscii(left.name, right.name));

    for (const asset of sortedAssets) {
      const matches = byName.get(asset.name) ?? [];
      if (matches.length !== 1) {
        throw new Error(
          `expected exactly one file named "${asset.name}" under ${resolvedDir}, found ${matches.length}`,
        );
      }
      const filePath = matches[0];
      const { size, sha256 } = await computeFileIntegrity(filePath);
      if (size !== asset.size) {
        throw new Error(
          `asset size mismatch for "${asset.name}": manifest expects ${asset.size} bytes, found ${size} bytes`,
        );
      }
      if (sha256 !== asset.sha256) {
        throw new Error(
          `asset sha256 mismatch for "${asset.name}": manifest expects ${asset.sha256}, found ${sha256}`,
        );
      }
      binaryAssets.push({ name: asset.name, path: filePath, size });
    }
  } else {
    const entries = await readdir(resolvedDir, { withFileTypes: true });
    const fileNames = entries
      .filter((entry) => entry.isFile() && entry.name !== RELEASE_MANIFEST_FILENAME)
      .map((entry) => entry.name)
      .sort(compareAscii);

    for (const fileName of fileNames) {
      const filePath = path.join(resolvedDir, fileName);
      const info = await stat(filePath);
      if (info.size <= 0) {
        throw new Error(`release asset is empty: ${filePath}`);
      }
      binaryAssets.push({ name: fileName, path: filePath, size: info.size });
    }
  }

  if (binaryAssets.length === 0) {
    throw new Error(`no binary release assets found under ${resolvedDir}`);
  }

  const uploadOrder = [...binaryAssets];
  if (effectiveManifestPath) {
    const manifestStat = await stat(effectiveManifestPath);
    if (!manifestStat.isFile() || manifestStat.size <= 0) {
      throw new Error(`release manifest file is missing or empty: ${effectiveManifestPath}`);
    }
    uploadOrder.push({
      name: RELEASE_MANIFEST_FILENAME,
      path: effectiveManifestPath,
      size: manifestStat.size,
      isManifest: true,
    });
  }

  return {
    tag: resolvedTag,
    name: resolvedName,
    body: resolvedBody,
    prerelease: resolvedPrerelease,
    publishedAt: typeof manifest?.publishedAt === "string" ? manifest.publishedAt : null,
    manifestPath: effectiveManifestPath ?? null,
    assets: uploadOrder,
  };
}

function buildVerifyUrl(verifyUrl, apiBaseUrl) {
  const resolved = new URL(verifyUrl, `${apiBaseUrl}/`);
  if (!resolved.searchParams.has("ttl")) {
    resolved.searchParams.set("ttl", "0");
  }
  return resolved.href;
}

export async function syncCnbRelease({
  dir,
  manifestPath,
  tag,
  name,
  body,
  notesFile,
  prerelease,
  targetCommitish,
  makeLatest,
  repo,
  token,
  keep = DEFAULT_KEEP_RELEASES,
  dryRun = false,
  apiBaseUrl = DEFAULT_CNB_API_BASE,
  retryAttempts = DEFAULT_RETRY_ATTEMPTS,
  retryBaseDelayMs = DEFAULT_RETRY_BASE_DELAY_MS,
  apiTimeoutMs = DEFAULT_API_TIMEOUT_MS,
  uploadTimeoutMs = DEFAULT_UPLOAD_TIMEOUT_MS,
  pageSize = DEFAULT_PAGE_SIZE,
  fetch: fetchImpl = globalThis.fetch,
  sleep = defaultSleep,
  log = console.log,
  warn = console.warn,
} = {}) {
  const safeToken = typeof token === "string" ? token.trim() : "";
  const normalizedRepo = normalizeRepoSlug(repo ?? "");

  if (!safeToken || !normalizedRepo) {
    const missing = [];
    if (!safeToken) missing.push("CNB_TOKEN");
    if (!normalizedRepo) missing.push("CNB_REPO_SLUG/--repo");
    const reason = `missing ${missing.join(" and ")}`;
    log(`Skipping CNB release sync (${reason}).`);
    return { skipped: true, reason };
  }

  const baseUrl = normalizeApiBaseUrl(apiBaseUrl);
  const encodedRepo = encodeRepoPath(normalizedRepo);
  const plan = await resolveUploadPlan({
    dir,
    manifestPath,
    tag,
    name,
    body,
    notesFile,
    prerelease,
  });

  const effectiveTargetCommitish =
    typeof targetCommitish === "string" && targetCommitish.trim().length > 0
      ? targetCommitish.trim()
      : DEFAULT_TARGET_COMMITISH;

  const retryOptions = {
    retryAttempts,
    retryBaseDelayMs,
    sleep,
    token: safeToken,
    warn: (message) => warn(sanitizeForLog(message, { token: safeToken })),
  };

  const cnbHeaders = (hasJsonBody = false) => ({
    Authorization: `Bearer ${safeToken}`,
    Accept: CNB_API_ACCEPT,
    ...(hasJsonBody ? { "Content-Type": "application/json" } : {}),
  });

  async function requestCnbApi(method, url, { bodyJson, allowStatuses = [] } = {}) {
    const safeUrl = sanitizeUrlForLog(url);
    return withRetries(
      `${method} ${safeUrl}`,
      async () =>
        withTimeout(apiTimeoutMs, async (signal) => {
          const response = await fetchImpl(url, {
            method,
            headers: cnbHeaders(bodyJson !== undefined),
            body: bodyJson !== undefined ? JSON.stringify(bodyJson) : undefined,
            signal,
          });
          if (response.ok || allowStatuses.includes(response.status)) {
            const text = await response.text();
            let json = null;
            if (text.trim().length > 0) {
              try {
                json = JSON.parse(text);
              } catch {
                json = null;
              }
            }
            return { status: response.status, ok: response.ok, json };
          }
          const snippet = await readErrorSnippet(response, safeToken);
          throw new HttpRequestError(
            `${method} ${safeUrl} returned HTTP ${response.status}${snippet ? `: ${snippet}` : ""}`,
            {
              status: response.status,
              retryable: retryableStatusCodes.has(response.status),
              retryAfterMs: parseRetryAfterMs(response.headers.get("retry-after")),
            },
          );
        }),
      retryOptions,
    );
  }

  async function getReleaseByTag(tagName) {
    const url = `${baseUrl}/${encodedRepo}/-/releases/tags/${encodeURIComponent(tagName)}`;
    const result = await requestCnbApi("GET", url, { allowStatuses: [404] });
    if (result.status === 404) return null;
    if (!result.json || typeof result.json.id !== "string" || result.json.id.length === 0) {
      throw new Error(`CNB release lookup for ${tagName} returned no release id`);
    }
    return result.json;
  }

  async function prepareRelease() {
    const existing = await getReleaseByTag(plan.tag);
    if (existing) {
      const wasDraft = Boolean(existing.draft);
      if (dryRun) {
        log(`[dry-run] would reuse CNB release ${plan.tag} (id=${existing.id}, draft=${wasDraft})`);
        return { id: existing.id, action: "update", wasDraft };
      }
      log(`Found existing CNB release ${plan.tag} (id=${existing.id}, draft=${wasDraft}).`);
      return { id: existing.id, action: "update", wasDraft };
    }

    if (dryRun) {
      log(`[dry-run] would create draft CNB release ${plan.tag} in ${normalizedRepo}`);
      return { id: "dry-run", action: "create", wasDraft: true };
    }

    const createUrl = `${baseUrl}/${encodedRepo}/-/releases`;
    const createResult = await requestCnbApi("POST", createUrl, {
      allowStatuses: [409],
      bodyJson: {
        tag_name: plan.tag,
        target_commitish: effectiveTargetCommitish,
        name: plan.name,
        body: plan.body,
        draft: true,
        prerelease: plan.prerelease,
        make_latest: "false",
      },
    });

    if (createResult.status === 409) {
      const raced = await getReleaseByTag(plan.tag);
      if (!raced) {
        throw new Error(`CNB release create returned 409 for ${plan.tag}, but tag lookup failed`);
      }
      const wasDraft = Boolean(raced.draft);
      log(
        `Reusing CNB release ${plan.tag} after 409 conflict (id=${raced.id}, draft=${wasDraft}).`,
      );
      return { id: raced.id, action: "update", wasDraft };
    }

    const createdId = createResult.json?.id;
    if (typeof createdId !== "string" || createdId.length === 0) {
      throw new Error(`CNB release create for ${plan.tag} returned no release id`);
    }
    log(`Created draft CNB release ${plan.tag} (id=${createdId}).`);
    return { id: createdId, action: "create", wasDraft: true };
  }

  async function finalizeRelease(releaseResult, effectiveMakeLatest) {
    if (dryRun) {
      log(
        `[dry-run] would publish CNB release ${plan.tag} (id=${releaseResult.id}, draft=false, make_latest=${effectiveMakeLatest})`,
      );
      return;
    }

    const patchUrl = `${baseUrl}/${encodedRepo}/-/releases/${encodeURIComponent(releaseResult.id)}`;
    await requestCnbApi("PATCH", patchUrl, {
      bodyJson: {
        name: plan.name,
        body: plan.body,
        draft: false,
        prerelease: plan.prerelease,
        make_latest: effectiveMakeLatest,
      },
    });
    const verb = releaseResult.wasDraft ? "Published" : "Updated";
    log(
      `${verb} CNB release ${plan.tag} (id=${releaseResult.id}, make_latest=${effectiveMakeLatest}).`,
    );
  }

  async function uploadSingleAsset(releaseId, asset) {
    if (dryRun) {
      log(`[dry-run] would upload ${asset.name} (${asset.size} bytes)`);
      return;
    }

    const uploadUrlEndpoint = `${baseUrl}/${encodedRepo}/-/releases/${encodeURIComponent(releaseId)}/asset-upload-url`;

    await withRetries(
      `upload ${asset.name}`,
      async () => {
        // 1. Request pre-signed upload URL and confirmation URL.
        const initResponse = await withTimeout(apiTimeoutMs, async (signal) => {
          const response = await fetchImpl(uploadUrlEndpoint, {
            method: "POST",
            headers: cnbHeaders(true),
            body: JSON.stringify({
              asset_name: asset.name,
              size: asset.size,
              overwrite: true,
              ttl: 0,
            }),
            signal,
          });
          if (!response.ok) {
            const snippet = await readErrorSnippet(response, safeToken);
            throw new HttpRequestError(
              `POST ${sanitizeUrlForLog(uploadUrlEndpoint)} returned HTTP ${response.status}${snippet ? `: ${snippet}` : ""}`,
              {
                status: response.status,
                retryable: retryableStatusCodes.has(response.status),
                retryAfterMs: parseRetryAfterMs(response.headers.get("retry-after")),
              },
            );
          }
          return response.json();
        });

        const uploadUrl = initResponse?.upload_url;
        const verifyUrl = initResponse?.verify_url;
        if (typeof uploadUrl !== "string" || uploadUrl.length === 0) {
          throw new Error(`CNB asset-upload-url response for ${asset.name} missing upload_url`);
        }
        if (typeof verifyUrl !== "string" || verifyUrl.length === 0) {
          throw new Error(`CNB asset-upload-url response for ${asset.name} missing verify_url`);
        }

        // 2. PUT file bytes to pre-signed URL without CNB Authorization header.
        const safeUploadUrl = sanitizeUrlForLog(uploadUrl);
        await withTimeout(uploadTimeoutMs, async (signal) => {
          const fileStream = createReadStream(asset.path);
          try {
            const response = await fetchImpl(uploadUrl, {
              method: "PUT",
              headers: {
                "Content-Length": String(asset.size),
              },
              body: fileStream,
              duplex: "half",
              signal,
            });
            if (!response.ok) {
              const snippet = await readErrorSnippet(response, safeToken);
              throw new HttpRequestError(
                `PUT ${safeUploadUrl} returned HTTP ${response.status}${snippet ? `: ${snippet}` : ""}`,
                {
                  status: response.status,
                  retryable: retryableStatusCodes.has(response.status),
                  retryAfterMs: parseRetryAfterMs(response.headers.get("retry-after")),
                },
              );
            }
            await response.arrayBuffer();
          } finally {
            fileStream.destroy();
          }
        });

        // 3. Confirm uploaded asset with Bearer token and ttl=0 (permanent).
        const resolvedVerifyUrl = buildVerifyUrl(verifyUrl, baseUrl);
        const safeVerifyUrl = sanitizeUrlForLog(resolvedVerifyUrl);
        await withTimeout(apiTimeoutMs, async (signal) => {
          const response = await fetchImpl(resolvedVerifyUrl, {
            method: "POST",
            headers: cnbHeaders(false),
            signal,
          });
          if (!response.ok) {
            const snippet = await readErrorSnippet(response, safeToken);
            throw new HttpRequestError(
              `POST ${safeVerifyUrl} returned HTTP ${response.status}${snippet ? `: ${snippet}` : ""}`,
              {
                status: response.status,
                retryable: retryableStatusCodes.has(response.status),
                retryAfterMs: parseRetryAfterMs(response.headers.get("retry-after")),
              },
            );
          }
          await response.arrayBuffer();
        });
      },
      retryOptions,
    );

    log(`Uploaded ${asset.name} (${asset.size} bytes) to CNB release ${plan.tag}.`);
  }

  async function listAllReleases() {
    const releases = [];
    const seenIds = new Set();

    for (let page = 1; page <= MAX_LIST_PAGES; page += 1) {
      const listUrl = `${baseUrl}/${encodedRepo}/-/releases?page=${page}&page_size=${pageSize}`;
      const result = await requestCnbApi("GET", listUrl);
      if (!Array.isArray(result.json)) {
        throw new Error(
          `CNB list releases (${sanitizeUrlForLog(listUrl)}) returned non-array JSON payload`,
        );
      }
      const items = result.json;
      if (items.length === 0) break;

      let addedOnPage = 0;
      for (const item of items) {
        const key = item?.id ? String(item.id) : `${item?.tag_name ?? ""}:${page}:${addedOnPage}`;
        if (seenIds.has(key)) continue;
        seenIds.add(key);
        releases.push(item);
        addedOnPage += 1;
      }

      if (addedOnPage === 0) break;
    }

    return releases;
  }

  let prefetchedReleases = null;
  let effectiveMakeLatest;
  if (makeLatest !== undefined) {
    effectiveMakeLatest = makeLatest;
  } else if (plan.prerelease) {
    effectiveMakeLatest = "false";
  } else {
    try {
      prefetchedReleases = await listAllReleases();
      effectiveMakeLatest = resolveMakeLatest(prefetchedReleases, {
        tag: plan.tag,
        prerelease: plan.prerelease,
        publishedAt: plan.publishedAt,
      });
    } catch (error) {
      const message = sanitizeForLog(
        `failed to list CNB releases before release upsert; keeping make_latest="false" to avoid downgrading latest: ${error instanceof Error ? error.message : error}`,
        { token: safeToken },
      );
      warn(message);
      effectiveMakeLatest = "false";
    }
  }

  const releaseResult = await prepareRelease();

  const uploadedAssets = [];
  for (const asset of plan.assets) {
    await uploadSingleAsset(releaseResult.id, asset);
    uploadedAssets.push(asset.name);
  }

  await finalizeRelease(releaseResult, effectiveMakeLatest);

  // Prune old formal releases only after every asset and final publication succeeded.
  const prunedTags = [];
  const pruneWarnings = [];
  try {
    const baseReleases = prefetchedReleases !== null ? prefetchedReleases : await listAllReleases();
    const syncedEntry = {
      id: releaseResult.id,
      tag_name: plan.tag,
      name: plan.name,
      draft: false,
      prerelease: plan.prerelease,
      published_at: plan.publishedAt || new Date().toISOString(),
    };
    const allReleases = [
      syncedEntry,
      ...baseReleases.filter(
        (release) => release && release.id !== releaseResult.id && release.tag_name !== plan.tag,
      ),
    ];
    const toDelete = selectReleasesToPrune(allReleases, {
      keep,
      currentTag: plan.tag,
    });
    for (const stale of toDelete) {
      if (dryRun) {
        log(`[dry-run] would delete old CNB release ${stale.tag_name} (id=${stale.id})`);
        prunedTags.push(stale.tag_name);
        continue;
      }
      try {
        const deleteUrl = `${baseUrl}/${encodedRepo}/-/releases/${encodeURIComponent(stale.id)}`;
        await requestCnbApi("DELETE", deleteUrl);
        log(`Pruned old CNB release ${stale.tag_name} (id=${stale.id}).`);
        prunedTags.push(stale.tag_name);
      } catch (error) {
        const message = sanitizeForLog(
          `failed to delete old CNB release ${stale.tag_name}: ${error instanceof Error ? error.message : error}`,
          { token: safeToken },
        );
        warn(message);
        pruneWarnings.push(message);
      }
    }
  } catch (error) {
    const message = sanitizeForLog(
      `failed to list CNB releases for pruning: ${error instanceof Error ? error.message : error}`,
      { token: safeToken },
    );
    warn(message);
    pruneWarnings.push(message);
  }

  return {
    skipped: false,
    dryRun,
    repo: normalizedRepo,
    tag: plan.tag,
    releaseId: releaseResult.id,
    action: releaseResult.action,
    uploadedAssets,
    prunedTags,
    pruneWarnings,
  };
}

export function parseSyncCnbArguments(arguments_, env = process.env) {
  let tag;
  let dir;
  let manifestPath;
  let repo = env.CNB_REPO_SLUG;
  let keep = DEFAULT_KEEP_RELEASES;
  let name;
  let body;
  let notesFile;
  let prerelease;
  let targetCommitish;
  let makeLatest;
  let apiBaseUrl = env.CNB_API_BASE || DEFAULT_CNB_API_BASE;
  let dryRun = false;

  for (let index = 0; index < arguments_.length; index += 1) {
    const argument = arguments_[index];
    const readValue = (option) => {
      const value = arguments_[++index];
      if (value === undefined) throw new Error(`${option} requires a value`);
      return value;
    };

    if (argument === "--tag") {
      tag = readValue(argument);
    } else if (argument.startsWith("--tag=")) {
      tag = argument.slice(6);
    } else if (argument === "--dir") {
      dir = readValue(argument);
    } else if (argument.startsWith("--dir=")) {
      dir = argument.slice(6);
    } else if (argument === "--manifest") {
      manifestPath = readValue(argument);
    } else if (argument.startsWith("--manifest=")) {
      manifestPath = argument.slice(11);
    } else if (argument === "--repo") {
      repo = readValue(argument);
    } else if (argument.startsWith("--repo=")) {
      repo = argument.slice(7);
    } else if (argument === "--keep") {
      keep = parsePositiveInteger(argument, readValue(argument));
    } else if (argument.startsWith("--keep=")) {
      keep = parsePositiveInteger("--keep", argument.slice(7));
    } else if (argument === "--name") {
      name = readValue(argument);
    } else if (argument.startsWith("--name=")) {
      name = argument.slice(7);
    } else if (argument === "--body") {
      body = readValue(argument);
    } else if (argument.startsWith("--body=")) {
      body = argument.slice(7);
    } else if (argument === "--notes-file") {
      notesFile = readValue(argument);
    } else if (argument.startsWith("--notes-file=")) {
      notesFile = argument.slice(13);
    } else if (argument === "--prerelease") {
      const next = arguments_[index + 1];
      if (next === "true" || next === "false" || next === "1" || next === "0") {
        prerelease = parseBooleanFlag(argument, next);
        index += 1;
      } else {
        prerelease = true;
      }
    } else if (argument.startsWith("--prerelease=")) {
      prerelease = parseBooleanFlag("--prerelease", argument.slice(13));
    } else if (argument === "--target-commitish") {
      targetCommitish = readValue(argument);
    } else if (argument.startsWith("--target-commitish=")) {
      targetCommitish = argument.slice(19);
    } else if (argument === "--make-latest") {
      makeLatest = readValue(argument);
    } else if (argument.startsWith("--make-latest=")) {
      makeLatest = argument.slice(14);
    } else if (argument === "--api-base") {
      apiBaseUrl = readValue(argument);
    } else if (argument.startsWith("--api-base=")) {
      apiBaseUrl = argument.slice(11);
    } else if (argument === "--dry-run") {
      dryRun = true;
    } else if (argument === "--help" || argument === "-h") {
      return { help: true };
    } else {
      throw new Error(`unknown CNB sync option: ${argument}`);
    }
  }

  if (body !== undefined && notesFile !== undefined) {
    throw new Error("--body and --notes-file cannot be combined");
  }
  if (
    makeLatest !== undefined &&
    makeLatest !== "true" &&
    makeLatest !== "false" &&
    makeLatest !== "legacy"
  ) {
    throw new Error(`--make-latest must be "true", "false", or "legacy": ${makeLatest}`);
  }

  return {
    help: false,
    tag,
    dir,
    manifestPath,
    repo,
    token: env.CNB_TOKEN,
    keep,
    name,
    body,
    notesFile,
    prerelease,
    targetCommitish,
    makeLatest,
    apiBaseUrl,
    dryRun,
  };
}

export async function runSyncCnbCli(arguments_, env = process.env) {
  const parsed = parseSyncCnbArguments(arguments_, env);
  if (parsed.help) {
    console.log(
      [
        "usage: node scripts/release/sync-cnb.mjs --dir <dir> [--manifest <path>] [--tag <tag>]",
        "         [--repo <org/repo>] [--keep <n>] [--name <title>] [--notes-file <path> | --body <text>]",
        "         [--prerelease[=true|false]] [--target-commitish <ref>] [--make-latest <true|false|legacy>]",
        "         [--api-base <url>] [--dry-run]",
        "",
        "notes:",
        "  --make-latest overrides automatic CNB version comparison; omit it to only mark latest when >= existing CNB formal releases.",
        "",
        "environment:",
        "  CNB_TOKEN      CNB personal/repo access token with repo-release:rw",
        "  CNB_REPO_SLUG  CNB repository slug (<org>/<repo>), used if --repo is omitted",
      ].join("\n"),
    );
    return { skipped: false, help: true };
  }
  return syncCnbRelease(parsed);
}

const invoked = process.argv[1] ? pathToFileURL(path.resolve(process.argv[1])).href : null;
if (invoked === import.meta.url) {
  runSyncCnbCli(process.argv.slice(2)).catch((error) => {
    const message = sanitizeForLog(error instanceof Error ? error.message : String(error), {
      token: process.env.CNB_TOKEN,
    });
    console.error(`codexhost cnb sync: ${message}`);
    process.exitCode = 1;
  });
}
