import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import path from "node:path";

import type { CodexhostLatestRelease } from "./github-release.js";
import { requireSemanticVersion } from "./status.js";

const CLI_PACKAGE = "@codexhost/cli";
const VIEW_TIMEOUT_MS = 30_000;
const PREFETCH_TIMEOUT_MS = 10 * 60_000;
/** A registry that lacks a version is asked again after this long; mirrors sync within hours. */
const NOT_YET_AVAILABLE_TTL_MS = 5 * 60_000;

/** The npm installation that an update replaces, run with the same npm and configuration. */
export interface NpmReleaseTarget {
  nodePath: string;
  npmCliPath: string;
  /** The platform package this installation runs. */
  packageRoot: string;
  version: string;
  configuration?: NodeJS.ProcessEnv;
}

export interface NpmCommandResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

export interface NpmDownloadProgress {
  completed: number;
  total: number;
}

export type NpmCommandRunner = (
  target: NpmReleaseTarget,
  arguments_: readonly string[],
  timeoutMs: number,
) => Promise<NpmCommandResult>;

/** The packages an npm update installs: the CLI and the platform package this installation runs. */
export function npmReleasePackages(packageRoot: string, version: string): string[] {
  const name = path.basename(packageRoot);
  if (path.basename(path.dirname(packageRoot)) !== "@codexhost" || !/^cli-[a-z0-9-]+$/u.test(name))
    throw new Error(`Unknown platform package path: ${packageRoot}`);
  return [`${CLI_PACKAGE}@${version}`, `@codexhost/${name}@${version}`];
}

export const runNpmCommand: NpmCommandRunner = (target, arguments_, timeoutMs) =>
  new Promise((resolve) => {
    const overrides = {
      ...target.configuration,
      npm_config_update_notifier: "false",
      npm_config_fund: "false",
    };
    const inherited = Object.fromEntries(
      Object.entries(process.env).filter(([key]) => !Object.hasOwn(overrides, key.toLowerCase())),
    );
    execFile(
      target.nodePath,
      [target.npmCliPath, "--global", ...arguments_],
      {
        cwd: path.dirname(target.npmCliPath),
        timeout: timeoutMs,
        maxBuffer: 4 * 1024 * 1024,
        windowsHide: true,
        env: { ...inherited, ...overrides },
      },
      (error, stdout, stderr) => {
        const code = error ? (typeof error.code === "number" ? error.code : null) : 0;
        resolve({ code, stdout: String(stdout), stderr: String(stderr) });
      },
    );
  });

const npmConfigurationKeys = ["registry", "cache", "prefix", "@codexhost:registry"] as const;

export interface NpmConfiguration {
  digest: string;
  cacheDirectory: string;
  environment: NodeJS.ProcessEnv;
}

export async function resolveNpmConfiguration(
  target: NpmReleaseTarget,
  run: NpmCommandRunner = runNpmCommand,
): Promise<NpmConfiguration> {
  const result = await run(target, ["config", "get", ...npmConfigurationKeys], VIEW_TIMEOUT_MS);
  const configuration = result.stdout.trim().replaceAll("\r\n", "\n");
  const lines = configuration.split("\n");
  const values = npmConfigurationKeys.map((key) => {
    const line = lines.find((item) => item.startsWith(key + "="));
    return line?.slice(key.length + 1);
  });
  const [registry, cache, prefix, scopedRegistry] = values;
  if (result.code !== 0 || !registry || !cache || !prefix || !scopedRegistry) {
    throw new Error("Could not resolve the global npm registry, cache and prefix");
  }
  return {
    digest: createHash("sha256").update(configuration).digest("hex"),
    cacheDirectory: cache,
    environment: {
      npm_config_registry: registry,
      npm_config_cache: cache,
      npm_config_prefix: prefix,
      "npm_config_@codexhost:registry": scopedRegistry === "undefined" ? registry : scopedRegistry,
    },
  };
}

/**
 * Resolves the relative `_cacache/content-v2/...` paths for the npm release
 * tarballs from each package's published SRI integrity digest.
 */
export async function resolveNpmPackageCacheFiles(
  target: NpmReleaseTarget,
  run: NpmCommandRunner = runNpmCommand,
): Promise<string[]> {
  const specs = npmReleasePackages(target.packageRoot, target.version);
  const files: string[] = [];
  for (const spec of specs) {
    const result = await run(target, ["view", spec, "dist.integrity"], VIEW_TIMEOUT_MS);
    if (result.code !== 0) return [];
    const integrity = result.stdout.trim();
    const match = /^(sha512|sha256|sha1)-([A-Za-z0-9+/=]+)$/u.exec(integrity);
    if (!match) return [];
    const [, algorithm, encoded] = match;
    if (!algorithm || !encoded) return [];
    const hex = Buffer.from(encoded, "base64").toString("hex");
    if (hex.length < 8) return [];
    files.push(`content-v2/${algorithm}/${hex.slice(0, 2)}/${hex.slice(2, 4)}/${hex.slice(4)}`);
  }
  return files;
}

function firstErrorLine(result: NpmCommandResult): string {
  const line = result.stderr
    .split(/\r?\n/u)
    .map((value) => value.trim())
    .find((value) => /^npm (error|ERR!)/u.test(value) && !/A complete log/u.test(value));
  return (line ?? result.stderr.trim().split(/\r?\n/u).at(-1) ?? "").slice(0, 200);
}

function missingFromRegistry(result: NpmCommandResult): boolean {
  return /\b(E404|ETARGET)\b/u.test(result.stderr);
}

/**
 * Whether the registry this npm uses can install the release now. A mirror may lag the
 * GitHub Release, and it syncs the CLI and each platform package separately.
 * Rejects when the registry cannot be asked.
 */
async function releaseInstallable(
  target: NpmReleaseTarget,
  run: NpmCommandRunner,
): Promise<boolean> {
  const results = await Promise.all(
    npmReleasePackages(target.packageRoot, target.version).map((spec) =>
      run(target, ["view", spec, "version"], VIEW_TIMEOUT_MS),
    ),
  );
  for (const result of results) {
    if (result.code === 0) {
      if (result.stdout.trim() !== target.version) return false;
    } else if (missingFromRegistry(result)) {
      return false;
    } else {
      throw new Error(`Could not query the npm registry: ${firstErrorLine(result)}`);
    }
  }
  return true;
}

/**
 * Downloads and verifies the release into the npm cache, so installing it after the services
 * stop does not depend on the registry. Fails without side effects on the installation.
 */
export async function prefetchNpmRelease(
  target: NpmReleaseTarget,
  run: NpmCommandRunner = runNpmCommand,
  onProgress?: (progress: NpmDownloadProgress) => void | Promise<void>,
): Promise<void> {
  const specs = npmReleasePackages(target.packageRoot, target.version);
  const deadline = Date.now() + PREFETCH_TIMEOUT_MS;
  await onProgress?.({ completed: 0, total: specs.length });
  for (const [index, spec] of specs.entries()) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error("npm update download timed out");
    const result = await run(target, ["cache", "add", spec], remaining);
    if (missingFromRegistry(result) && result.code !== 0)
      throw new Error(`npm registry does not have codexhost ${target.version} yet; retry later`);
    if (result.code !== 0)
      throw new Error(`npm could not download the update: ${firstErrorLine(result)}`);
    await onProgress?.({ completed: index + 1, total: specs.length });
  }
}

/**
 * The stable version this npm registry advertises, for npm installations whose GitHub
 * Release version discovery failed (e.g. anonymous API rate limiting). Null when the
 * registry cannot be asked or advertises nothing usable. Release notes and verified
 * assets stay GitHub-only: npm installations never download from them.
 */
export async function fetchLatestNpmRelease(
  nodePath: string,
  npmCliPath: string,
  run: NpmCommandRunner = runNpmCommand,
  timeoutMs: number = VIEW_TIMEOUT_MS,
): Promise<CodexhostLatestRelease | null> {
  if (timeoutMs <= 0) return null;
  const result = await run(
    { nodePath, npmCliPath, packageRoot: "", version: "" },
    ["view", CLI_PACKAGE, "dist-tags.latest"],
    timeoutMs,
  );
  if (result.code !== 0) return null;
  try {
    const version = requireSemanticVersion(result.stdout.trim());
    return Object.freeze({
      version,
      releaseNotes: null,
      releaseNotesUrl: null,
      assets: Object.freeze([]),
    });
  } catch {
    return null;
  }
}

export interface NpmReleaseAvailability {
  installable(target: NpmReleaseTarget): Promise<boolean>;
}

/** Shares one registry query between concurrent checks and remembers its answer. */
export function createNpmReleaseAvailability(
  run: NpmCommandRunner = runNpmCommand,
  now: () => number = Date.now,
): NpmReleaseAvailability {
  const answers = new Map<string, { result: Promise<boolean>; settledAt?: number }>();
  return Object.freeze({
    installable(target: NpmReleaseTarget): Promise<boolean> {
      const key = `${target.npmCliPath}\0${target.packageRoot}\0${target.version}`;
      const cached = answers.get(key);
      if (
        cached &&
        (cached.settledAt === undefined || now() - cached.settledAt < NOT_YET_AVAILABLE_TTL_MS)
      )
        return cached.result;
      const entry: { result: Promise<boolean>; settledAt?: number } = {
        result: releaseInstallable(target, run),
      };
      answers.set(key, entry);
      entry.result.then(
        (installable) => {
          // A published version stays published; only a missing one is asked again.
          if (!installable) entry.settledAt = now();
        },
        () => {
          if (answers.get(key) === entry) answers.delete(key);
        },
      );
      return entry.result;
    },
  });
}
