import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { readdir } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

import {
  NPM_PACKAGE_NAME,
  npmMetaTarballFileName,
  npmPlatformPackageName,
  npmTarballFileName,
} from "./npm-artifacts.mjs";
import { supportedReleaseTargets, releaseTarget } from "./targets.mjs";

const semverPattern = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/u;
const positiveIntegerPattern = /^[1-9]\d*$/u;
const publishConflictPattern =
  /\bEPUBLISHCONFLICT\b|cannot publish over the previously published versions|\b409\s+Conflict\b|\bE409\b/iu;

export const DEFAULT_NPM_REGISTRY = "https://registry.npmjs.org";
export const DEFAULT_NPMMIRROR_REGISTRY = "https://registry-direct.npmmirror.com";
export const DEFAULT_WAIT_TIMEOUT_MS = 180 * 60 * 1000;
export const DEFAULT_POLL_INTERVAL_MS = 15_000;
export const DEFAULT_REQUEST_TIMEOUT_MS = 15_000;
export const MAX_TIMER_MS = 2_147_483_647;

const PACKUMENT_ACCEPT_HEADER =
  "application/vnd.npm.install-v1+json; q=1.0, application/json; q=0.8";

function parsePositiveInteger(option, raw, max = MAX_TIMER_MS) {
  if (!positiveIntegerPattern.test(raw)) {
    throw new Error(`${option} must be a positive integer`);
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value <= 0 || value > max) {
    throw new Error(`${option} must be a positive integer <= ${max}`);
  }
  return value;
}

function normalizeRegistryUrl(registryUrl) {
  return registryUrl.replace(/\/+$/u, "");
}

function packageScope(packageName) {
  if (!packageName.startsWith("@")) return null;
  const slashIndex = packageName.indexOf("/");
  return slashIndex > 1 ? packageName.slice(0, slashIndex) : null;
}

export function resolveNpmRegistry(registry) {
  if (registry === undefined) return DEFAULT_NPM_REGISTRY;
  if (typeof registry !== "string" || registry.trim().length === 0 || registry.startsWith("-")) {
    throw new Error(`--registry must be a valid http(s) URL: ${registry}`);
  }
  let parsed;
  try {
    parsed = new URL(registry);
  } catch {
    throw new Error(`--registry must be a valid http(s) URL: ${registry}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`--registry must use http or https protocol: ${registry}`);
  }
  if (parsed.username || parsed.password) {
    throw new Error("--registry must not include embedded credentials");
  }
  if (
    registry.includes("?") ||
    registry.includes("#") ||
    parsed.search !== "" ||
    parsed.hash !== ""
  ) {
    throw new Error(`--registry must not include query or fragment: ${registry}`);
  }
  return normalizeRegistryUrl(parsed.href);
}

export function npmReleasePackageNames() {
  return [
    ...supportedReleaseTargets().map((targetId) => npmPlatformPackageName(releaseTarget(targetId))),
    NPM_PACKAGE_NAME,
  ];
}

export function parseNpmPublishArguments(arguments_) {
  let artifactsRoot;
  let version;
  let tag = "latest";
  let registry;
  let dryRun = false;
  let provenance = false;
  let wait = true;
  let waitTimeoutMs = DEFAULT_WAIT_TIMEOUT_MS;
  let pollIntervalMs = DEFAULT_POLL_INTERVAL_MS;
  let syncNpmmirror = false;
  const publishOptions = [];

  for (let index = 0; index < arguments_.length; index += 1) {
    const argument = arguments_[index];
    const readValue = (option) => {
      const value = arguments_[++index];
      if (!value) throw new Error(`${option} requires a value`);
      return value;
    };
    if (argument === "--artifacts") {
      publishOptions.push("--artifacts");
      artifactsRoot = readValue(argument);
    } else if (argument.startsWith("--artifacts=")) {
      publishOptions.push("--artifacts");
      artifactsRoot = argument.slice(12);
    } else if (argument === "--version") {
      publishOptions.push("--version");
      version = readValue(argument);
    } else if (argument.startsWith("--version=")) {
      publishOptions.push("--version");
      version = argument.slice(10);
    } else if (argument === "--tag") {
      publishOptions.push("--tag");
      tag = readValue(argument);
    } else if (argument.startsWith("--tag=")) {
      publishOptions.push("--tag");
      tag = argument.slice(6);
    } else if (argument === "--registry") {
      publishOptions.push("--registry");
      registry = resolveNpmRegistry(readValue(argument));
    } else if (argument.startsWith("--registry=")) {
      publishOptions.push("--registry");
      registry = resolveNpmRegistry(argument.slice(11));
    } else if (argument === "--wait-timeout-ms") {
      publishOptions.push("--wait-timeout-ms");
      waitTimeoutMs = parsePositiveInteger(argument, readValue(argument));
    } else if (argument.startsWith("--wait-timeout-ms=")) {
      publishOptions.push("--wait-timeout-ms");
      waitTimeoutMs = parsePositiveInteger("--wait-timeout-ms", argument.slice(18));
    } else if (argument === "--poll-interval-ms") {
      publishOptions.push("--poll-interval-ms");
      pollIntervalMs = parsePositiveInteger(argument, readValue(argument));
    } else if (argument.startsWith("--poll-interval-ms=")) {
      publishOptions.push("--poll-interval-ms");
      pollIntervalMs = parsePositiveInteger("--poll-interval-ms", argument.slice(19));
    } else if (argument === "--no-wait") {
      publishOptions.push("--no-wait");
      wait = false;
    } else if (argument === "--dry-run") {
      publishOptions.push("--dry-run");
      dryRun = true;
    } else if (argument === "--provenance") {
      publishOptions.push("--provenance");
      provenance = true;
    } else if (argument === "--sync-npmmirror") {
      syncNpmmirror = true;
    } else if (argument === "--help" || argument === "-h") {
      return { help: true };
    } else {
      throw new Error(`unknown npm publish option: ${argument}`);
    }
  }

  if (syncNpmmirror) {
    if (publishOptions.length > 0) {
      throw new Error(
        `--sync-npmmirror cannot be combined with publish options (${publishOptions.join(", ")})`,
      );
    }
    return { syncNpmmirror: true };
  }

  if (!artifactsRoot) throw new Error("--artifacts is required");
  if (!version || !semverPattern.test(version)) throw new Error("--version must be valid semver");
  if (!/^[0-9A-Za-z][0-9A-Za-z._-]*$/u.test(tag)) throw new Error("--tag is invalid");
  return {
    artifactsRoot,
    dryRun,
    pollIntervalMs,
    provenance,
    registry,
    tag,
    version,
    wait,
    waitTimeoutMs,
  };
}

async function findTarballs(root, current = root) {
  const entries = await readdir(current, { withFileTypes: true });
  const paths = [];
  for (const entry of entries) {
    const absolute = path.join(current, entry.name);
    if (entry.isDirectory()) paths.push(...(await findTarballs(root, absolute)));
    else if (entry.isFile() && entry.name.endsWith(".tgz")) paths.push(absolute);
  }
  return paths;
}

export async function createNpmPublishPlan({ artifactsRoot, version }) {
  const tarballs = await findTarballs(artifactsRoot);
  const locate = (fileName) => {
    const matches = tarballs.filter((tarball) => path.basename(tarball) === fileName);
    if (matches.length === 0) throw new Error(`missing npm release tarball: ${fileName}`);
    if (matches.length > 1) throw new Error(`duplicate npm release tarball: ${fileName}`);
    return matches[0];
  };
  const platforms = supportedReleaseTargets().map((targetId) => {
    const target = releaseTarget(targetId);
    return {
      kind: "platform",
      packageName: npmPlatformPackageName(target),
      tarball: locate(npmTarballFileName({ version, target })),
      version,
    };
  });
  return [
    ...platforms,
    {
      kind: "meta",
      packageName: NPM_PACKAGE_NAME,
      tarball: locate(npmMetaTarballFileName(version)),
      version,
    },
  ];
}

export async function computeTarballIntegrity(tarballPath) {
  const hash = createHash("sha512");
  for await (const chunk of createReadStream(tarballPath)) {
    hash.update(chunk);
  }
  return `sha512-${hash.digest("base64")}`;
}

export function npmPublishCommand(entry, { dryRun, provenance, registry, tag }) {
  const args = ["publish", entry.tarball, "--access", "public", "--tag", tag];
  if (registry) {
    args.push("--registry", registry);
    const scope = packageScope(entry.packageName);
    if (scope) args.push(`--${scope}:registry=${registry}`);
  }
  if (provenance) args.push("--provenance");
  if (dryRun) args.push("--dry-run");
  return { command: "npm", args };
}

function isPublishConflictError(error) {
  if (error && typeof error === "object" && error.code === "EPUBLISHCONFLICT") return true;
  const message = error instanceof Error ? error.message : String(error);
  return publishConflictPattern.test(message);
}

function defaultRunPublish(entry, options) {
  const command = npmPublishCommand(entry, options);
  const spawnOptions = {
    encoding: "utf8",
    stdio: ["inherit", "pipe", "pipe"],
    windowsHide: true,
  };
  if (options.publishTimeoutMs !== undefined) {
    spawnOptions.timeout = Math.max(1, Math.min(options.publishTimeoutMs, MAX_TIMER_MS));
  }
  const result = spawnSync(command.command, command.args, spawnOptions);
  if (result.stdout) process.stdout.write(result.stdout);
  if (result.stderr) process.stderr.write(result.stderr);
  if (result.error) throw result.error;
  if (result.status !== 0) {
    const combinedOutput = `${result.stdout ?? ""}\n${result.stderr ?? ""}`;
    const error = new Error(
      `npm publish failed for ${entry.packageName} with status ${result.status}`,
    );
    if (publishConflictPattern.test(combinedOutput)) {
      error.code = "EPUBLISHCONFLICT";
    }
    throw error;
  }
}

async function withAbortTimeout(timeoutMs, operation) {
  const effectiveMs = Math.max(1, Math.min(timeoutMs, MAX_TIMER_MS));
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(new Error(`request timed out after ${effectiveMs}ms`)),
    effectiveMs,
  );
  try {
    return await operation(controller.signal);
  } finally {
    clearTimeout(timer);
  }
}

async function discardBody(response) {
  try {
    await response.body?.cancel();
  } catch {
    // Ignore cancellation errors on closed or aborted streams.
  }
}

function computeBudgetedTimeout(requestTimeoutMs, deadline, now) {
  if (deadline === undefined) return requestTimeoutMs;
  const remaining = deadline - now();
  if (remaining <= 0) return 0;
  return Math.min(requestTimeoutMs, remaining);
}

async function probeTarballUrl(tarballUrl, { fetchImpl, requestTimeoutMs, deadline, now }) {
  let parsedUrl;
  try {
    parsedUrl = new URL(tarballUrl);
  } catch {
    return { ok: false, reason: `invalid tarball URL: ${tarballUrl}` };
  }
  if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
    return { ok: false, reason: `unsupported tarball URL protocol: ${parsedUrl.protocol}` };
  }

  const headTimeoutMs = computeBudgetedTimeout(requestTimeoutMs, deadline, now);
  if (headTimeoutMs <= 0) {
    return { ok: false, deadlineExceeded: true, reason: "wait deadline exceeded" };
  }

  try {
    const headStatus = await withAbortTimeout(headTimeoutMs, async (signal) => {
      const response = await fetchImpl(tarballUrl, { method: "HEAD", signal });
      await discardBody(response);
      return response.status;
    });
    if (headStatus === 200) return { ok: true };
    if (headStatus !== 405 && headStatus !== 501) {
      return { ok: false, reason: `tarball HTTP ${headStatus}` };
    }
  } catch (error) {
    return {
      ok: false,
      reason: `tarball probe error: ${error instanceof Error ? error.message : String(error)}`,
    };
  }

  const getTimeoutMs = computeBudgetedTimeout(requestTimeoutMs, deadline, now);
  if (getTimeoutMs <= 0) {
    return { ok: false, deadlineExceeded: true, reason: "wait deadline exceeded" };
  }

  try {
    const getStatus = await withAbortTimeout(getTimeoutMs, async (signal) => {
      const response = await fetchImpl(tarballUrl, {
        method: "GET",
        headers: { Range: "bytes=0-0" },
        signal,
      });
      await discardBody(response);
      return response.status;
    });
    if (getStatus === 200 || getStatus === 206) return { ok: true };
    return { ok: false, reason: `tarball GET HTTP ${getStatus}` };
  } catch (error) {
    return {
      ok: false,
      reason: `tarball GET error: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

export async function probePackageVisibility({
  packageName,
  version,
  expectedIntegrity,
  tag,
  registryUrl = DEFAULT_NPM_REGISTRY,
  requestTimeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
  deadline,
  now = () => Date.now(),
  fetch: fetchImpl = globalThis.fetch,
}) {
  const packumentTimeoutMs = computeBudgetedTimeout(requestTimeoutMs, deadline, now);
  if (packumentTimeoutMs <= 0) {
    return { status: "deadline-exceeded", reason: "wait deadline exceeded" };
  }

  const packumentUrl = `${normalizeRegistryUrl(registryUrl)}/${encodeURIComponent(packageName)}`;
  let packument;
  try {
    const outcome = await withAbortTimeout(packumentTimeoutMs, async (signal) => {
      const response = await fetchImpl(packumentUrl, {
        method: "GET",
        headers: { Accept: PACKUMENT_ACCEPT_HEADER },
        signal,
      });
      if (response.status === 404) {
        await discardBody(response);
        return { kind: "not-found", reason: "packument HTTP 404" };
      }
      if (!response.ok) {
        await discardBody(response);
        return { kind: "transient-error", reason: `packument HTTP ${response.status}` };
      }
      return { kind: "ok", data: await response.json() };
    });
    if (outcome.kind !== "ok") {
      return { status: outcome.kind, reason: outcome.reason };
    }
    packument = outcome.data;
  } catch (error) {
    return {
      status: "transient-error",
      reason: `packument fetch error: ${error instanceof Error ? error.message : String(error)}`,
    };
  }

  if (!packument || typeof packument !== "object" || Array.isArray(packument)) {
    return { status: "transient-error", reason: "invalid packument payload" };
  }
  if (Object.hasOwn(packument, "error") && packument.error) {
    return {
      status: "transient-error",
      reason: `packument error payload: ${String(packument.error)}`,
    };
  }
  if (
    !packument.versions ||
    typeof packument.versions !== "object" ||
    Array.isArray(packument.versions)
  ) {
    return {
      status: "transient-error",
      reason: "invalid packument payload: missing versions object",
    };
  }

  if (!Object.hasOwn(packument.versions, version)) {
    return { status: "not-found", reason: `version ${version} not yet in packument` };
  }
  const versionMeta = packument.versions[version];
  if (!versionMeta || typeof versionMeta !== "object" || Array.isArray(versionMeta)) {
    return {
      status: "transient-error",
      reason: `invalid packument metadata for ${packageName}@${version}`,
    };
  }

  const actualIntegrity = versionMeta.dist?.integrity;
  if (!actualIntegrity) {
    return {
      status: "integrity-mismatch",
      actualIntegrity: null,
      reason: `missing dist.integrity for ${packageName}@${version}`,
    };
  }
  if (actualIntegrity !== expectedIntegrity) {
    return {
      status: "integrity-mismatch",
      actualIntegrity,
      reason: `integrity mismatch for ${packageName}@${version}: expected ${expectedIntegrity}, got ${actualIntegrity}`,
    };
  }

  if (tag) {
    const taggedVersion = packument?.["dist-tags"]?.[tag];
    if (taggedVersion !== version) {
      return {
        status: "version-exists-pending",
        reason: `dist-tag '${tag}' is '${taggedVersion ?? "<missing>"}', expected '${version}'`,
      };
    }
  }

  const tarballUrl = versionMeta.dist?.tarball;
  if (typeof tarballUrl !== "string" || tarballUrl.length === 0) {
    return { status: "version-exists-pending", reason: "missing dist.tarball" };
  }

  const tarballProbe = await probeTarballUrl(tarballUrl, {
    fetchImpl,
    requestTimeoutMs,
    deadline,
    now,
  });
  if (!tarballProbe.ok) {
    if (tarballProbe.deadlineExceeded) {
      return { status: "deadline-exceeded", reason: tarballProbe.reason };
    }
    return { status: "version-exists-pending", reason: tarballProbe.reason };
  }

  if (deadline !== undefined && now() >= deadline) {
    return { status: "deadline-exceeded", reason: "wait deadline exceeded" };
  }

  return { status: "ready", tarballUrl };
}

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function formatTimeoutError(label, waitTimeoutMs, pending, lastReasons) {
  const missingDetails = pending
    .map(
      (entry) =>
        `${entry.packageName}@${entry.version} (${lastReasons.get(entry.packageName) ?? "wait deadline exceeded before verification"})`,
    )
    .join(", ");
  return new Error(
    `timed out waiting for npm ${label} to become installable after ${waitTimeoutMs}ms; still unavailable: ${missingDetails}`,
  );
}

async function waitForEntriesVisible(entries, label, ctx) {
  if (entries.length === 0) return;

  let pending = [...entries];
  const lastReasons = new Map();
  let lastLoggedSummary = null;

  while (pending.length > 0) {
    if (ctx.deadline - ctx.now() <= 0) {
      throw formatTimeoutError(label, ctx.waitTimeoutMs, pending, lastReasons);
    }

    const probes = await Promise.all(
      pending.map(async (entry) => ({
        entry,
        probe: await probePackageVisibility({
          packageName: entry.packageName,
          version: entry.version,
          expectedIntegrity: entry.expectedIntegrity,
          tag: ctx.tag,
          registryUrl: ctx.registryUrl,
          requestTimeoutMs: ctx.requestTimeoutMs,
          deadline: ctx.deadline,
          now: ctx.now,
          fetch: ctx.fetchImpl,
        }),
      })),
    );

    const nextPending = [];
    for (const { entry, probe } of probes) {
      if (probe.status === "integrity-mismatch") throw new Error(probe.reason);
      if (probe.status === "ready") {
        ctx.log(`verified ${entry.packageName}@${entry.version} is installable`);
        continue;
      }
      if (probe.status !== "deadline-exceeded" || !lastReasons.has(entry.packageName)) {
        lastReasons.set(entry.packageName, probe.reason);
      }
      nextPending.push(entry);
    }

    pending = nextPending;
    if (pending.length === 0) {
      if (ctx.deadline - ctx.now() <= 0) {
        throw formatTimeoutError(label, ctx.waitTimeoutMs, entries, lastReasons);
      }
      return;
    }

    const remainingMs = ctx.deadline - ctx.now();
    if (remainingMs <= 0) {
      throw formatTimeoutError(label, ctx.waitTimeoutMs, pending, lastReasons);
    }

    const summary = pending
      .map((entry) => `${entry.packageName} (${lastReasons.get(entry.packageName)})`)
      .join(", ");
    if (summary !== lastLoggedSummary) {
      ctx.log(`waiting for ${pending.length} npm ${label}: ${summary}`);
      lastLoggedSummary = summary;
    }

    await ctx.sleep(Math.min(ctx.pollIntervalMs, remainingMs));
  }
}

async function preflightEntry(entry, ctx) {
  let lastReason = "wait deadline exceeded";
  let loggedTransient = false;

  for (;;) {
    const remainingBefore = ctx.deadline - ctx.now();
    if (remainingBefore <= 0) {
      throw new Error(
        `timed out during preflight for ${entry.packageName}@${entry.version} after ${ctx.waitTimeoutMs}ms (${lastReason})`,
      );
    }

    const preflight = await probePackageVisibility({
      packageName: entry.packageName,
      version: entry.version,
      expectedIntegrity: entry.expectedIntegrity,
      tag: ctx.tag,
      registryUrl: ctx.registryUrl,
      requestTimeoutMs: ctx.requestTimeoutMs,
      deadline: ctx.deadline,
      now: ctx.now,
      fetch: ctx.fetchImpl,
    });

    if (preflight.status !== "transient-error" && preflight.status !== "deadline-exceeded") {
      return preflight;
    }

    if (preflight.status === "transient-error") {
      lastReason = preflight.reason;
    }

    const remainingAfter = ctx.deadline - ctx.now();
    if (remainingAfter <= 0) {
      throw new Error(
        `timed out during preflight for ${entry.packageName}@${entry.version} after ${ctx.waitTimeoutMs}ms (${lastReason})`,
      );
    }

    if (!loggedTransient) {
      ctx.log(
        `preflight transient error for ${entry.packageName}@${entry.version} (${lastReason}); retrying`,
      );
      loggedTransient = true;
    }
    await ctx.sleep(Math.min(ctx.pollIntervalMs, remainingAfter));
  }
}

async function publishPhaseEntries(entries, publishOptions, ctx) {
  const published = [];
  const skipped = [];
  const toVerify = [];

  for (const entry of entries) {
    const preflight = await preflightEntry(entry, ctx);

    if (preflight.status === "integrity-mismatch") throw new Error(preflight.reason);

    if (preflight.status === "ready") {
      ctx.log(
        `skipping ${entry.packageName}@${entry.version} (already published with matching integrity and dist-tag '${ctx.tag}')`,
      );
      skipped.push(entry.packageName);
      continue;
    }

    if (preflight.status === "version-exists-pending") {
      ctx.log(
        `skipping publish for ${entry.packageName}@${entry.version} (already registered with matching integrity; waiting for ${preflight.reason})`,
      );
      skipped.push(entry.packageName);
      toVerify.push(entry);
      continue;
    }

    const remainingBeforePublish = ctx.deadline - ctx.now();
    if (ctx.wait && remainingBeforePublish <= 0) {
      throw new Error(
        `timed out before publishing ${entry.packageName}@${entry.version} after ${ctx.waitTimeoutMs}ms`,
      );
    }

    ctx.log(`publishing ${entry.packageName}@${entry.version}`);
    try {
      const entryPublishOptions = ctx.wait
        ? { ...publishOptions, publishTimeoutMs: remainingBeforePublish }
        : publishOptions;
      await ctx.runPublish(entry, entryPublishOptions);
      published.push(entry.packageName);
      toVerify.push(entry);
    } catch (error) {
      if (ctx.wait && isPublishConflictError(error)) {
        ctx.log(
          `publish conflict for ${entry.packageName}@${entry.version} (already submitted to registry); waiting for visibility verification`,
        );
        skipped.push(entry.packageName);
        toVerify.push(entry);
        continue;
      }
      throw error;
    }
  }

  return { published, skipped, toVerify };
}

export async function publishNpmPlan(plan, options) {
  const log = options.log ?? console.log;
  const runPublish = options.runPublish ?? defaultRunPublish;
  const registryUrl = resolveNpmRegistry(options.registry);
  const publishOptions = { ...options, registry: registryUrl };

  const prepared = await Promise.all(
    plan.map(async (entry) => ({
      ...entry,
      expectedIntegrity: await computeTarballIntegrity(entry.tarball),
    })),
  );

  if (options.dryRun) {
    for (const entry of prepared) {
      const command = npmPublishCommand(entry, publishOptions);
      log(
        `dry-run ${entry.packageName}@${entry.version} (${entry.expectedIntegrity}) -> ${command.command} ${command.args.join(" ")}`,
      );
    }
    return {
      published: [],
      skipped: [],
      verified: [],
      planned: prepared.map((entry) => ({
        packageName: entry.packageName,
        version: entry.version,
        integrity: entry.expectedIntegrity,
      })),
    };
  }

  const now = options.now ?? (() => Date.now());
  const waitTimeoutMs = options.waitTimeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS;
  const ctx = {
    tag: options.tag,
    registryUrl,
    wait: options.wait ?? true,
    waitTimeoutMs,
    deadline: now() + waitTimeoutMs,
    pollIntervalMs: options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS,
    requestTimeoutMs: options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
    fetchImpl: options.fetch ?? globalThis.fetch,
    sleep: options.sleep ?? defaultSleep,
    now,
    runPublish,
    log,
  };

  const platformEntries = prepared.filter((entry) => entry.kind !== "meta");
  const metaEntries = prepared.filter((entry) => entry.kind === "meta");

  const platformResult = await publishPhaseEntries(platformEntries, publishOptions, ctx);
  const verified = [];
  if (ctx.wait && platformResult.toVerify.length > 0) {
    await waitForEntriesVisible(platformResult.toVerify, "platform packages", ctx);
    verified.push(...platformResult.toVerify.map((entry) => entry.packageName));
  }
  if (platformEntries.length > 0) {
    log(`all ${platformEntries.length} platform packages are ready; proceeding to meta package`);
  }

  const metaResult = await publishPhaseEntries(metaEntries, publishOptions, ctx);
  if (ctx.wait && metaResult.toVerify.length > 0) {
    await waitForEntriesVisible(metaResult.toVerify, "meta package", ctx);
    verified.push(...metaResult.toVerify.map((entry) => entry.packageName));
  }

  return {
    published: [...platformResult.published, ...metaResult.published],
    skipped: [...platformResult.skipped, ...metaResult.skipped],
    verified,
  };
}

export async function syncNpmmirrorPackages({
  packageNames = npmReleasePackageNames(),
  mirrorUrl = DEFAULT_NPMMIRROR_REGISTRY,
  requestTimeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
  fetch: fetchImpl = globalThis.fetch,
  log = console.log,
  warn = console.warn,
} = {}) {
  const baseUrl = normalizeRegistryUrl(mirrorUrl);
  const results = [];

  for (const packageName of packageNames) {
    const syncUrl = `${baseUrl}/${encodeURIComponent(packageName)}/sync?sync_upstream=true`;
    try {
      const outcome = await withAbortTimeout(requestTimeoutMs, async (signal) => {
        const response = await fetchImpl(syncUrl, {
          method: "PUT",
          headers: { Accept: "application/json" },
          signal,
        });
        await discardBody(response);
        return { ok: response.ok, status: response.status };
      });
      if (outcome.ok) {
        log(`triggered npmmirror sync for ${packageName} (HTTP ${outcome.status})`);
        results.push({ packageName, ok: true, status: outcome.status });
      } else {
        const message = `HTTP ${outcome.status}`;
        warn(`npmmirror sync failed for ${packageName}: ${message}`);
        results.push({ packageName, ok: false, status: outcome.status, error: message });
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      warn(`npmmirror sync error for ${packageName}: ${message}`);
      results.push({ packageName, ok: false, error: message });
    }
  }

  return results;
}

export async function runNpmPublishCli(arguments_) {
  const parsed = parseNpmPublishArguments(arguments_);
  if (parsed.help) {
    console.log(
      [
        "usage: npm run release:npm:publish -- --artifacts <dir> --version <semver> [--tag <tag>] [--dry-run] [--provenance] [--registry <url>] [--wait-timeout-ms <ms>] [--poll-interval-ms <ms>] [--no-wait]",
        "       npm run release:npm:publish -- --sync-npmmirror",
      ].join("\n"),
    );
    return;
  }
  if (parsed.syncNpmmirror) {
    await syncNpmmirrorPackages();
    return;
  }
  const plan = await createNpmPublishPlan(parsed);
  await publishNpmPlan(plan, parsed);
}

const invoked = process.argv[1] ? pathToFileURL(path.resolve(process.argv[1])).href : null;
if (invoked === import.meta.url) {
  runNpmPublishCli(process.argv.slice(2)).catch((error) => {
    console.error(`codexhost npm publish: ${error instanceof Error ? error.message : error}`);
    process.exitCode = 1;
  });
}
