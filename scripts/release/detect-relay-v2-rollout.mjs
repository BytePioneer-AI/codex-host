#!/usr/bin/env node
/**
 * Detects whether a Relay v2 release requires a full binary rolling upgrade,
 * a zero-restart web-shell hot update, or no rollout at all.
 */

import { execFile } from "node:child_process";
import { appendFile, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export const VALID_OVERRIDES = new Set(["auto", "binary", "web-shell", "skip"]);
export const RELAY_V2_PREFIX = "services/relay-v2/";
export const RELAY_V2_WEB_SHELL_PREFIX = "services/relay-v2/web-shell/";
export const RELAY_V2_INSTALL_SH = "services/relay-v2/install.sh";

const STABLE_SEMVER_TAG_PATTERN = /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/u;
const FULL_SEMVER_TAG_PATTERN =
  /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z.-]+))?(?:\+([0-9A-Za-z.-]+))?$/u;
const NUMERIC_IDENTIFIER_PATTERN = /^(?:0|[1-9]\d*)$/u;

export function parseSemverTag(tag) {
  if (typeof tag !== "string") return null;
  const trimmed = tag.trim();
  const match = FULL_SEMVER_TAG_PATTERN.exec(trimmed);
  if (!match) return null;
  const prerelease = match[4] ? match[4].split(".") : null;
  if (prerelease && prerelease.some((id) => id.length === 0)) {
    return null;
  }
  return {
    raw: trimmed,
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease,
    build: match[5] ?? null,
    isStable: prerelease === null && !match[5],
  };
}

export function isStableSemverTag(tag) {
  return typeof tag === "string" && STABLE_SEMVER_TAG_PATTERN.test(tag.trim());
}

export function compareSemverAscending(left, right) {
  if (left.major !== right.major) return left.major - right.major;
  if (left.minor !== right.minor) return left.minor - right.minor;
  if (left.patch !== right.patch) return left.patch - right.patch;

  const leftPre = left.prerelease;
  const rightPre = right.prerelease;
  if (!leftPre && !rightPre) return 0;
  if (!leftPre) return 1;
  if (!rightPre) return -1;

  const minLen = Math.min(leftPre.length, rightPre.length);
  for (let i = 0; i < minLen; i += 1) {
    const a = leftPre[i];
    const b = rightPre[i];
    if (a === b) continue;
    const aNum = NUMERIC_IDENTIFIER_PATTERN.test(a);
    const bNum = NUMERIC_IDENTIFIER_PATTERN.test(b);
    if (aNum && bNum) return Number(a) - Number(b);
    if (aNum) return -1;
    if (bNum) return 1;
    return a < b ? -1 : 1;
  }
  return leftPre.length - rightPre.length;
}

/**
 * Extracts stable semver tags from GitHub Release records that are published
 * (non-draft, non-prerelease, and published_at present when included).
 */
export function extractPublishedStableReleaseTags(releases) {
  if (!Array.isArray(releases)) {
    throw new Error("published releases data must be a JSON array");
  }
  const stableTags = new Set();
  for (const release of releases) {
    if (!release || typeof release !== "object" || Array.isArray(release)) continue;
    if (release.draft !== false || release.prerelease !== false) continue;
    if (release.published_at !== undefined && !release.published_at) continue;
    if (typeof release.tag_name !== "string") continue;
    const tag = release.tag_name.trim();
    if (isStableSemverTag(tag)) {
      stableTags.add(tag);
    }
  }
  return stableTags;
}

/**
 * Selects the newest stable release tag (`vX.Y.Z`, excluding prereleases and
 * `currentTag` itself) strictly older than `currentTag` when `currentTag` is valid semver.
 * When `publishedReleases` is provided, restricts candidates to published non-draft,
 * non-prerelease GitHub Releases.
 */
export function selectPreviousStableTag(tags, currentTag = "", { publishedReleases = null } = {}) {
  if (!Array.isArray(tags) || tags.length === 0) return null;
  const publishedStableTags =
    publishedReleases === null ? null : extractPublishedStableReleaseTags(publishedReleases);
  if (publishedStableTags && publishedStableTags.size === 0) return null;

  const normalizedCurrent = typeof currentTag === "string" ? currentTag.trim() : "";
  const currentParsed = parseSemverTag(normalizedCurrent);

  const candidates = [];
  for (const rawTag of tags) {
    if (typeof rawTag !== "string") continue;
    const tag = rawTag.trim();
    if (!tag || tag === normalizedCurrent) continue;
    if (!isStableSemverTag(tag)) continue;
    if (publishedStableTags && !publishedStableTags.has(tag)) continue;
    const parsed = parseSemverTag(tag);
    if (!parsed) continue;
    if (currentParsed && compareSemverAscending(parsed, currentParsed) >= 0) {
      continue;
    }
    candidates.push(parsed);
  }

  if (candidates.length === 0) return null;
  candidates.sort((a, b) => compareSemverAscending(b, a));
  return candidates[0].raw;
}

export function normalizeRepoPath(rawPath) {
  if (typeof rawPath !== "string") return "";
  return rawPath.trim().replace(/\\/gu, "/").replace(/^\.\//u, "").replace(/^\/+/u, "");
}

export function isIgnoredRelayV2Path(repoPath) {
  const file = normalizeRepoPath(repoPath);
  if (!file.startsWith(RELAY_V2_PREFIX)) return true;
  if (/\.md$/iu.test(file)) return true;
  if (file.endsWith("_test.go")) return true;
  if (file.startsWith(`${RELAY_V2_WEB_SHELL_PREFIX}test/`)) return true;
  if (file.startsWith(RELAY_V2_WEB_SHELL_PREFIX) && file.endsWith(".test.mjs")) return true;
  return false;
}

function isWebShellOrInstallPath(file) {
  if (file === RELAY_V2_INSTALL_SH) return true;
  if (!file.startsWith(RELAY_V2_WEB_SHELL_PREFIX)) return false;
  if (file.endsWith(".go") || file.endsWith("/go.mod") || file.endsWith("/go.sum")) {
    return false;
  }
  return true;
}

export function classifyRelayV2Changes(changedFiles, { override = "auto", prevTag = null } = {}) {
  const normalizedOverride = typeof override === "string" ? override.trim() : "auto";
  if (!VALID_OVERRIDES.has(normalizedOverride)) {
    throw new Error(
      `invalid --override value "${override}": expected one of auto, binary, web-shell, skip`,
    );
  }

  const normalizedFiles = Array.isArray(changedFiles)
    ? [
        ...new Set(
          changedFiles.map(normalizeRepoPath).filter((f) => f.startsWith(RELAY_V2_PREFIX)),
        ),
      ].sort()
    : [];
  const relevantFiles = normalizedFiles.filter((file) => !isIgnoredRelayV2Path(file));
  const syncInstallSh = relevantFiles.includes(RELAY_V2_INSTALL_SH);

  if (normalizedOverride === "skip") {
    return {
      mode: "none",
      prevTag: prevTag ?? null,
      changedFiles: normalizedFiles,
      relevantFiles,
      syncInstallSh: false,
      reason: "override:skip",
    };
  }

  if (normalizedOverride === "web-shell") {
    return {
      mode: "web-shell-only",
      prevTag: prevTag ?? null,
      changedFiles: normalizedFiles,
      relevantFiles,
      syncInstallSh,
      reason: "override:web-shell",
    };
  }

  if (normalizedOverride === "binary") {
    return {
      mode: "binary",
      prevTag: prevTag ?? null,
      changedFiles: normalizedFiles,
      relevantFiles,
      syncInstallSh,
      reason: "override:binary",
    };
  }

  if (!prevTag) {
    return {
      mode: "none",
      prevTag: null,
      changedFiles: [],
      relevantFiles: [],
      syncInstallSh: false,
      reason: "no previous stable tag found",
    };
  }

  if (relevantFiles.length === 0) {
    return {
      mode: "none",
      prevTag,
      changedFiles: normalizedFiles,
      relevantFiles: [],
      syncInstallSh: false,
      reason:
        normalizedFiles.length === 0
          ? "no changes under services/relay-v2/"
          : "only non-runtime docs or test files changed under services/relay-v2/",
    };
  }

  if (relevantFiles.every(isWebShellOrInstallPath)) {
    const onlyInstallSh = relevantFiles.length === 1 && relevantFiles[0] === RELAY_V2_INSTALL_SH;
    return {
      mode: "web-shell-only",
      prevTag,
      changedFiles: normalizedFiles,
      relevantFiles,
      syncInstallSh,
      reason: onlyInstallSh
        ? "only services/relay-v2/install.sh changed"
        : "only web-shell or install.sh assets changed",
    };
  }

  return {
    mode: "binary",
    prevTag,
    changedFiles: normalizedFiles,
    relevantFiles,
    syncInstallSh,
    reason: "Go runtime or non-web-shell source files changed under services/relay-v2/",
  };
}

async function runGit(args, cwd) {
  const { stdout } = await execFileAsync("git", args, {
    cwd,
    maxBuffer: 16 * 1024 * 1024,
  });
  return stdout;
}

export async function detectRelayV2Rollout({
  commit = "HEAD",
  tag = "",
  override = "auto",
  publishedReleases = null,
  cwd = process.cwd(),
  gitRunner = runGit,
} = {}) {
  const normalizedOverride = typeof override === "string" ? override.trim() : "auto";
  if (!VALID_OVERRIDES.has(normalizedOverride)) {
    throw new Error(
      `invalid --override value "${override}": expected one of auto, binary, web-shell, skip`,
    );
  }
  if (normalizedOverride === "skip") {
    return classifyRelayV2Changes([], { override: "skip", prevTag: null });
  }
  const normalizedCommit = typeof commit === "string" ? commit.trim() : "";
  if (!normalizedCommit) {
    throw new Error("--commit must be a non-empty git revision");
  }

  const mergedTagStdout = await gitRunner(
    ["tag", "--merged", normalizedCommit, "--list", "v*"],
    cwd,
  );
  const mergedTags = mergedTagStdout
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter(Boolean);
  const prevTag = selectPreviousStableTag(mergedTags, tag, { publishedReleases });

  let changedFiles = [];
  if (prevTag) {
    const diffStdout = await gitRunner(
      ["diff", "--name-only", "-z", `${prevTag}..${normalizedCommit}`, "--", "services/relay-v2/"],
      cwd,
    );
    changedFiles = diffStdout
      .split("\0")
      .map((entry) => entry.trim())
      .filter(Boolean);
  }

  return classifyRelayV2Changes(changedFiles, {
    override: normalizedOverride,
    prevTag,
  });
}

function sanitizeOutputLine(value) {
  return String(value ?? "").replace(/[\r\n]+/gu, " ");
}

export async function writeGithubOutput(githubOutputPath, result) {
  const lines = [
    `mode=${sanitizeOutputLine(result.mode)}`,
    `prev_tag=${sanitizeOutputLine(result.prevTag ?? "")}`,
    `sync_install_sh=${result.syncInstallSh ? "true" : "false"}`,
    `changed_count=${result.changedFiles.length}`,
    `relevant_count=${result.relevantFiles.length}`,
    `reason=${sanitizeOutputLine(result.reason)}`,
  ];
  await appendFile(githubOutputPath, `${lines.join("\n")}\n`, "utf8");
}

export function parseDetectArguments(argv) {
  const options = {
    commit: "HEAD",
    tag: "",
    override: "auto",
    publishedReleasesJson: "",
    githubOutput: "",
    outputJson: "",
    cwd: process.cwd(),
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) {
        throw new Error(`missing value for ${arg}`);
      }
      i += 1;
      return argv[i];
    };
    switch (arg) {
      case "--commit":
        options.commit = next();
        break;
      case "--tag":
        options.tag = next();
        break;
      case "--override":
        options.override = next();
        break;
      case "--published-releases-json":
        options.publishedReleasesJson = path.resolve(next());
        break;
      case "--github-output":
        options.githubOutput = next();
        break;
      case "--output-json":
        options.outputJson = next();
        break;
      case "--cwd":
        options.cwd = path.resolve(next());
        break;
      default:
        throw new Error(`unknown argument: ${arg}`);
    }
  }

  if (!VALID_OVERRIDES.has(options.override)) {
    throw new Error(
      `invalid --override value "${options.override}": expected one of auto, binary, web-shell, skip`,
    );
  }
  return options;
}

async function loadPublishedReleasesJson(filePath) {
  const raw = await readFile(filePath, "utf8");
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(`--published-releases-json is not valid JSON: ${filePath}`, { cause: error });
  }
  if (!Array.isArray(parsed)) {
    throw new Error(`--published-releases-json must contain a JSON array: ${filePath}`);
  }
  return parsed;
}

async function main(argv) {
  const options = parseDetectArguments(argv);
  const publishedReleases =
    options.override !== "skip" && options.publishedReleasesJson
      ? await loadPublishedReleasesJson(options.publishedReleasesJson)
      : null;
  const result = await detectRelayV2Rollout({
    commit: options.commit,
    tag: options.tag,
    override: options.override,
    publishedReleases,
    cwd: options.cwd,
  });

  if (options.githubOutput) {
    await writeGithubOutput(options.githubOutput, result);
  }
  if (options.outputJson) {
    await writeFile(options.outputJson, `${JSON.stringify(result, null, 2)}\n`, "utf8");
  }

  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}
