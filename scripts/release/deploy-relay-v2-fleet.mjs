#!/usr/bin/env node
/**
 * Performs on-demand Relay v2 official fleet rollouts:
 *   - "none": skips deployment and records a concise summary.
 *   - "web-shell-only": zero-restart --web-dir hot update on the entry node + public verification.
 *   - "binary": graceful rolling upgrade (entry first, then data nodes with optional drain),
 *               failing fast on any node error, followed by mandatory fleet-wide verification.
 */

import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { appendFile, copyFile, mkdtemp, readdir, readFile, rm, stat } from "node:fs/promises";
import { isIP } from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export const VALID_MODES = new Set(["none", "web-shell-only", "binary"]);
export const DEFAULT_DRAIN_WAIT_MS = 5_000;
export const DEFAULT_VERIFY_TIMEOUT_MS = 30_000;
export const DEFAULT_POLL_INTERVAL_MS = 1_500;
export const DEFAULT_HTTP_TIMEOUT_MS = 10_000;
export const DEFAULT_ASSET_VERIFY_ATTEMPTS = 5;
export const DEFAULT_ASSET_VERIFY_DELAY_MS = 2_000;
export const DEFAULT_SSH_TIMEOUT_MS = 120_000;

const NODE_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/u;
const HOSTNAME_PATTERN =
  /^(?=.{1,253}$)(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)*[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/u;
const VERSION_PATTERN = /^[0-9A-Za-z][0-9A-Za-z._+-]{0,127}$/u;
const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/u;

const EXACT_WEB_SHELL_ASSETS = new Set([
  "manifest.webmanifest",
  "favicon.ico",
  "favicon.svg",
  "icon-192.png",
  "icon-512.png",
]);
const APPLE_TOUCH_ICON_PATTERN = /^apple-touch-icon[^/]*\.png$/u;
const COVE_OTTER_WEBP_PATTERN = /^cove-otter-[^/]+\.webp$/u;

export function isValidNodeId(value) {
  return typeof value === "string" && NODE_ID_PATTERN.test(value);
}

export function isValidSshHost(value) {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  if (!trimmed || trimmed !== value || trimmed.startsWith("-")) return false;
  if (isIP(trimmed) !== 0) return true;
  return HOSTNAME_PATTERN.test(trimmed);
}

export function normalizePublicHttpsUrl(rawUrl, fieldName) {
  if (typeof rawUrl !== "string" || rawUrl.trim().length === 0) {
    throw new Error(`${fieldName} must be a valid https URL`);
  }
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`${fieldName} must be a valid https URL`);
  }
  if (parsed.protocol !== "https:") {
    throw new Error(`${fieldName} must use https protocol`);
  }
  if (parsed.username || parsed.password) {
    throw new Error(`${fieldName} must not include embedded credentials`);
  }
  if (parsed.search !== "" || parsed.hash !== "") {
    throw new Error(`${fieldName} must not include query or fragment`);
  }
  return parsed.href.replace(/\/+$/u, "");
}

export function normalizeRelayVersion(rawVersion) {
  if (typeof rawVersion !== "string") {
    throw new Error("--version must be a non-empty version string");
  }
  const normalized = rawVersion.trim().replace(/^v/u, "");
  if (!normalized || !VERSION_PATTERN.test(normalized)) {
    throw new Error(`invalid Relay v2 version "${rawVersion}"`);
  }
  return normalized;
}

export function isMatchingRelayVersion(reportedVersion, expectedVersion) {
  if (typeof reportedVersion !== "string" || typeof expectedVersion !== "string") {
    return false;
  }
  const reported = reportedVersion.trim();
  const expected = expectedVersion.trim().replace(/^v/u, "");
  if (!reported || !expected) return false;
  return reported === expected || reported.startsWith(`${expected}+`);
}

export function hasNoCacheDirective(cacheControlHeader) {
  if (typeof cacheControlHeader !== "string" || cacheControlHeader.trim().length === 0) {
    return false;
  }
  return cacheControlHeader
    .split(",")
    .map((part) => part.trim().toLowerCase())
    .some((directive) => directive === "no-cache" || directive.startsWith("no-cache="));
}

export function isWhitelistedWebShellAsset(filename) {
  if (typeof filename !== "string" || filename.includes("/") || filename.includes("\\")) {
    return false;
  }
  return (
    EXACT_WEB_SHELL_ASSETS.has(filename) ||
    APPLE_TOUCH_ICON_PATTERN.test(filename) ||
    COVE_OTTER_WEBP_PATTERN.test(filename)
  );
}

/**
 * Validates and normalizes `RELAY_V2_DEPLOY_FLEET_JSON`.
 * Never echoes private sshHost values in thrown error messages.
 */
export function parseAndValidateFleetConfig(rawInput) {
  let parsed = rawInput;
  if (typeof rawInput === "string") {
    if (rawInput.trim().length === 0) {
      throw new Error("RELAY_V2_DEPLOY_FLEET_JSON is empty");
    }
    try {
      parsed = JSON.parse(rawInput);
    } catch {
      throw new Error("RELAY_V2_DEPLOY_FLEET_JSON is not valid JSON");
    }
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("RELAY_V2_DEPLOY_FLEET_JSON must be a JSON object");
  }

  const entryUrl = normalizePublicHttpsUrl(parsed.entryUrl, "entryUrl");
  if (!isValidNodeId(parsed.entryNodeId)) {
    throw new Error("entryNodeId must match /^[a-z0-9][a-z0-9_-]{0,63}$/");
  }
  if (!isValidSshHost(parsed.entrySshHost)) {
    throw new Error("entrySshHost must be a valid IP address or hostname");
  }

  if (!Array.isArray(parsed.nodes) || parsed.nodes.length === 0) {
    throw new Error("nodes must be a non-empty array");
  }

  const seenIds = new Set();
  const normalizedNodes = [];
  for (let i = 0; i < parsed.nodes.length; i += 1) {
    const node = parsed.nodes[i];
    if (!node || typeof node !== "object" || Array.isArray(node)) {
      throw new Error(`nodes[${i}] must be an object`);
    }
    if (!isValidNodeId(node.id)) {
      throw new Error(`nodes[${i}].id must match /^[a-z0-9][a-z0-9_-]{0,63}$/`);
    }
    if (seenIds.has(node.id)) {
      throw new Error(`duplicate node id "${node.id}" in fleet config`);
    }
    seenIds.add(node.id);

    if (!isValidSshHost(node.sshHost)) {
      throw new Error(`nodes[${i}] (${node.id}) has an invalid sshHost`);
    }
    const publicUrl = normalizePublicHttpsUrl(node.publicUrl, `nodes[${i}].publicUrl`);
    if (node.role !== "entry" && node.role !== "data") {
      throw new Error(`nodes[${i}].role (${node.id}) must be "entry" or "data"`);
    }
    if (typeof node.drainBeforeRestart !== "boolean") {
      throw new Error(`nodes[${i}].drainBeforeRestart (${node.id}) must be a boolean`);
    }

    normalizedNodes.push({
      id: node.id,
      sshHost: node.sshHost,
      publicUrl,
      role: node.role,
      drainBeforeRestart: node.drainBeforeRestart,
    });
  }

  const entryNode = normalizedNodes.find((node) => node.id === parsed.entryNodeId);
  if (!entryNode) {
    throw new Error(`entryNodeId "${parsed.entryNodeId}" was not found in nodes`);
  }
  if (entryNode.role !== "entry") {
    throw new Error(`entryNodeId "${parsed.entryNodeId}" must have role "entry"`);
  }

  return {
    entryUrl,
    entryNodeId: parsed.entryNodeId,
    entrySshHost: parsed.entrySshHost,
    nodes: normalizedNodes,
  };
}

export function orderNodesForRollout(nodes) {
  const entryNodes = nodes.filter((node) => node.role === "entry");
  const dataNodes = nodes.filter((node) => node.role === "data");
  return [...entryNodes, ...dataNodes];
}

export function redactSecrets(text, secretValues) {
  let out = String(text ?? "");
  for (const secret of secretValues) {
    if (typeof secret === "string" && secret.length > 0) {
      out = out.split(secret).join("<redacted-ssh-host>");
    }
  }
  return out;
}

export function sha256Buffer(buffer) {
  return createHash("sha256").update(buffer).digest("hex");
}

export async function computeFileSha256(filePath) {
  const info = await stat(filePath);
  if (!info.isFile() || info.size <= 0) {
    throw new Error(`expected non-empty file at ${filePath}`);
  }
  return new Promise((resolve, reject) => {
    const hash = createHash("sha256");
    const stream = createReadStream(filePath);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("error", reject);
    stream.on("end", () => resolve({ size: info.size, sha256: hash.digest("hex") }));
  });
}

export async function collectWebShellFiles(webShellDir) {
  const embeddedIndexPath = path.join(webShellDir, "embedded", "index.html");
  const swPath = path.join(webShellDir, "sw.js");
  const assetsDir = path.join(webShellDir, "assets");

  const entries = [
    { archiveName: "index.html", sourcePath: embeddedIndexPath },
    { archiveName: "sw.js", sourcePath: swPath },
  ];

  for (const required of entries) {
    const info = await stat(required.sourcePath);
    if (!info.isFile() || info.size <= 0) {
      throw new Error(`required web-shell file is missing or empty: ${required.sourcePath}`);
    }
  }

  const assetDirents = await readdir(assetsDir, { withFileTypes: true });
  const assetNames = assetDirents
    .filter((dirent) => dirent.isFile() && isWhitelistedWebShellAsset(dirent.name))
    .map((dirent) => dirent.name)
    .sort();

  for (const name of assetNames) {
    entries.push({
      archiveName: name,
      sourcePath: path.join(assetsDir, name),
    });
  }

  return entries;
}

export async function verifyWebShellEmbeddedSync(webShellDir) {
  const buildScript = path.join(webShellDir, "build-inline.mjs");
  try {
    await execFileAsync(process.execPath, [buildScript, "--check"], {
      cwd: webShellDir,
      maxBuffer: 4 * 1024 * 1024,
    });
  } catch (error) {
    const detail =
      error?.stderr || error?.stdout || (error instanceof Error ? error.message : String(error));
    throw new Error(`web-shell embedded/index.html check failed: ${String(detail).trim()}`, {
      cause: error,
    });
  }
}

export async function createWebShellTarGz(webShellDir) {
  const files = await collectWebShellFiles(webShellDir);
  const stagingDir = await mkdtemp(path.join(os.tmpdir(), "codexhost-relay-webshell-"));
  try {
    const archiveNames = [];
    for (const file of files) {
      await copyFile(file.sourcePath, path.join(stagingDir, file.archiveName));
      archiveNames.push(file.archiveName);
    }
    const { stdout } = await execFileAsync(
      "tar",
      ["-czf", "-", "-C", stagingDir, ...archiveNames],
      {
        encoding: "buffer",
        maxBuffer: 32 * 1024 * 1024,
      },
    );
    return {
      tarball: stdout,
      files: archiveNames,
    };
  } finally {
    await rm(stagingDir, { recursive: true, force: true });
  }
}

export async function defaultSshExecutor({
  sshHost,
  remoteCommand,
  sshKeyPath,
  knownHostsPath,
  stdinBuffer = null,
  stdinFilePath = null,
  timeoutMs = DEFAULT_SSH_TIMEOUT_MS,
  redactValues = [],
}) {
  if (!sshKeyPath || !knownHostsPath) {
    throw new Error("--ssh-key and --known-hosts are required for SSH deployment");
  }
  const args = [
    "-i",
    sshKeyPath,
    "-o",
    "BatchMode=yes",
    "-o",
    "IdentitiesOnly=yes",
    "-o",
    "StrictHostKeyChecking=yes",
    "-o",
    `UserKnownHostsFile=${knownHostsPath}`,
    "-o",
    "ConnectTimeout=15",
    "-o",
    "ServerAliveInterval=15",
    "-o",
    "ServerAliveCountMax=3",
    "--",
    `relay-deploy@${sshHost}`,
    remoteCommand,
  ];

  return new Promise((resolve, reject) => {
    const child = spawn("ssh", args, { stdio: ["pipe", "pipe", "pipe"] });
    const stdoutChunks = [];
    const stderrChunks = [];
    let settled = false;

    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        child.kill("SIGKILL");
        reject(new Error(`SSH command "${remoteCommand}" timed out after ${timeoutMs}ms`));
      }
    }, timeoutMs);

    child.stdout.on("data", (chunk) => stdoutChunks.push(chunk));
    child.stderr.on("data", (chunk) => stderrChunks.push(chunk));

    child.on("error", (error) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(
          new Error(
            `SSH command "${remoteCommand}" failed to spawn: ${redactSecrets(error.message, redactValues)}`,
            { cause: error },
          ),
        );
      }
    });

    child.on("close", (code, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const stdout = redactSecrets(
        Buffer.concat(stdoutChunks).toString("utf8").trim(),
        redactValues,
      );
      const stderr = redactSecrets(
        Buffer.concat(stderrChunks).toString("utf8").trim(),
        redactValues,
      );
      if (code === 0) {
        resolve({ stdout, stderr });
      } else {
        const detail =
          stderr || stdout || `exit code ${code ?? "null"} (signal ${signal ?? "none"})`;
        reject(new Error(`SSH command "${remoteCommand}" failed: ${detail}`));
      }
    });

    child.stdin.on("error", (error) => {
      // Ignore EPIPE when the remote ForceCommand exits early; close handler reports stderr.
      if (error?.code !== "EPIPE" && !settled) {
        settled = true;
        clearTimeout(timer);
        child.kill("SIGKILL");
        reject(
          new Error(
            `SSH stdin error for "${remoteCommand}": ${redactSecrets(error.message, redactValues)}`,
            { cause: error },
          ),
        );
      }
    });

    if (stdinFilePath) {
      const fileStream = createReadStream(stdinFilePath);
      fileStream.on("error", (error) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          child.kill("SIGKILL");
          reject(error);
        }
      });
      fileStream.pipe(child.stdin);
    } else if (stdinBuffer) {
      child.stdin.end(stdinBuffer);
    } else {
      child.stdin.end();
    }
  });
}

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function fetchWithTimeout(
  url,
  options,
  fetchImpl,
  timeoutMs = DEFAULT_HTTP_TIMEOUT_MS,
  consumeResponse = async (response) => response,
) {
  const controller = new AbortController();
  let timer;
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const error = new Error(`request to ${url} timed out after ${timeoutMs}ms`);
      controller.abort(error);
      reject(error);
    }, timeoutMs);
  });
  const work = (async () => {
    const response = await fetchImpl(url, {
      ...options,
      signal: controller.signal,
    });
    return await consumeResponse(response);
  })();
  // Avoid unhandled rejections if timeoutPromise wins while fetch or body reading rejects later.
  work.catch(() => {});
  try {
    return await Promise.race([work, timeoutPromise]);
  } finally {
    clearTimeout(timer);
  }
}

export async function fetchRelayInfo(
  publicUrl,
  { fetchImpl = fetch, timeoutMs = DEFAULT_HTTP_TIMEOUT_MS } = {},
) {
  const url = `${publicUrl}/v2/info`;
  return await fetchWithTimeout(
    url,
    { method: "GET", headers: { Accept: "application/json" } },
    fetchImpl,
    timeoutMs,
    async (response) => {
      if (response.status !== 200) {
        throw new Error(`GET ${url} returned HTTP ${response.status}`);
      }
      const data = await response.json();
      if (!data || typeof data !== "object" || typeof data.version !== "string") {
        throw new Error(`GET ${url} returned invalid JSON payload without string version`);
      }
      return data;
    },
  );
}

export async function fetchRelayHealthz(
  publicUrl,
  { fetchImpl = fetch, timeoutMs = DEFAULT_HTTP_TIMEOUT_MS } = {},
) {
  const url = `${publicUrl}/healthz?format=json`;
  return await fetchWithTimeout(
    url,
    { method: "GET", headers: { Accept: "application/json" } },
    fetchImpl,
    timeoutMs,
    async (response) => {
      if (response.status !== 200) {
        throw new Error(`GET ${url} returned HTTP ${response.status}`);
      }
      const data = await response.json();
      if (!data || typeof data !== "object") {
        throw new Error(`GET ${url} returned invalid JSON payload`);
      }
      return data;
    },
  );
}

export async function verifyPublicAsset({
  url,
  expectedSha256,
  requireNoCache = true,
  fetchImpl = fetch,
  timeoutMs = DEFAULT_HTTP_TIMEOUT_MS,
  maxAttempts = DEFAULT_ASSET_VERIFY_ATTEMPTS,
  retryDelayMs = DEFAULT_ASSET_VERIFY_DELAY_MS,
  sleep = defaultSleep,
}) {
  if (!SHA256_HEX_PATTERN.test(expectedSha256)) {
    throw new Error(`expectedSha256 must be a 64-char hex digest for ${url}`);
  }
  let lastError = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      const { status, cacheControl, bodyBytes } = await fetchWithTimeout(
        url,
        { method: "GET" },
        fetchImpl,
        timeoutMs,
        async (response) => {
          if (response.status !== 200) {
            throw new Error(`expected HTTP 200 for ${url}, got ${response.status}`);
          }
          const headerValue = response.headers.get("cache-control") ?? "";
          if (requireNoCache && !hasNoCacheDirective(headerValue)) {
            throw new Error(
              `expected Cache-Control containing no-cache for ${url}, got "${headerValue}"`,
            );
          }
          return {
            status: response.status,
            cacheControl: headerValue,
            bodyBytes: Buffer.from(await response.arrayBuffer()),
          };
        },
      );
      const actualSha256 = sha256Buffer(bodyBytes);
      if (actualSha256 !== expectedSha256) {
        throw new Error(
          `SHA-256 mismatch for ${url}: expected ${expectedSha256}, got ${actualSha256}`,
        );
      }
      return {
        url,
        status,
        cacheControl,
        sha256: actualSha256,
        bytes: bodyBytes.byteLength,
      };
    } catch (error) {
      lastError = error;
      if (attempt < maxAttempts) {
        await sleep(retryDelayMs);
      }
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

export async function pollNodeReady({
  node,
  expectedVersion,
  fetchImpl = fetch,
  timeoutMs = DEFAULT_VERIFY_TIMEOUT_MS,
  pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
  httpTimeoutMs = DEFAULT_HTTP_TIMEOUT_MS,
  sleep = defaultSleep,
  now = Date.now,
}) {
  const startedAt = now();
  const deadline = startedAt + timeoutMs;

  while (true) {
    let lastError;
    try {
      const info = await fetchRelayInfo(node.publicUrl, { fetchImpl, timeoutMs: httpTimeoutMs });
      if (!isMatchingRelayVersion(info.version, expectedVersion)) {
        throw new Error(
          `node ${node.id} reported version "${info.version}", expected "${expectedVersion}"`,
        );
      }
      const healthz = await fetchRelayHealthz(node.publicUrl, {
        fetchImpl,
        timeoutMs: httpTimeoutMs,
      });
      if (healthz.ok !== true) {
        throw new Error(`node ${node.id} /healthz returned ok=${String(healthz.ok)}`);
      }
      return {
        version: info.version,
        ok: true,
        elapsedMs: Math.max(0, now() - startedAt),
      };
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
    }

    if (now() >= deadline) {
      throw new Error(
        `node ${node.id} (${node.publicUrl}) failed readiness check within ${timeoutMs}ms: ${lastError}`,
      );
    }
    await sleep(pollIntervalMs);
  }
}

export async function deployRelayV2Fleet({
  mode,
  version,
  fleetConfig = null,
  binaryPath = "",
  webShellDir = path.resolve("services/relay-v2/web-shell"),
  installShPath = path.resolve("services/relay-v2/install.sh"),
  syncInstallSh = false,
  sshKeyPath = "",
  knownHostsPath = "",
  plan = null,
  drainWaitMs = DEFAULT_DRAIN_WAIT_MS,
  verifyTimeoutMs = DEFAULT_VERIFY_TIMEOUT_MS,
  pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
  assetVerifyAttempts = DEFAULT_ASSET_VERIFY_ATTEMPTS,
  assetVerifyDelayMs = DEFAULT_ASSET_VERIFY_DELAY_MS,
  sshExecutor = defaultSshExecutor,
  fetchImpl = fetch,
  sleep = defaultSleep,
  now = Date.now,
  verifyEmbedded = verifyWebShellEmbeddedSync,
  log = (line) => console.log(line),
}) {
  if (!VALID_MODES.has(mode)) {
    throw new Error(`invalid --mode "${mode}": expected none, web-shell-only, or binary`);
  }

  const normalizedVersion = version ? normalizeRelayVersion(version) : "";
  const report = {
    mode,
    version: normalizedVersion,
    prevTag: plan?.prevTag ?? null,
    reason: plan?.reason ?? "",
    changedFiles: Array.isArray(plan?.changedFiles) ? plan.changedFiles : [],
    syncInstallSh: Boolean(syncInstallSh),
    installShSynced: false,
    nodeResults: [],
    finalInfoChecks: [],
    assetChecks: [],
  };

  if (mode === "none") {
    log(
      `[relay-v2-rollout] mode=none (prevTag=${report.prevTag ?? "none"}; reason=${report.reason || "no rollout required"}). Skipping deployment.`,
    );
    return report;
  }

  if (!normalizedVersion) {
    throw new Error("--version is required when mode is not none");
  }

  const fleet = parseAndValidateFleetConfig(fleetConfig);
  const secretHosts = [fleet.entrySshHost, ...fleet.nodes.map((node) => node.sshHost)];

  const execSsh = (sshHost, remoteCommand, extra = {}) =>
    sshExecutor({
      sshHost,
      remoteCommand,
      sshKeyPath,
      knownHostsPath,
      redactValues: secretHosts,
      ...extra,
    });

  const embeddedIndexPath = path.join(webShellDir, "embedded", "index.html");
  const swPath = path.join(webShellDir, "sw.js");

  const syncWebShellToEntry = async (tarball, files) => {
    log(
      `[relay-v2-rollout] pushing whitelisted web-shell archive (${files.length} files: ${files.join(", ")}) to entry node ${fleet.entryNodeId}`,
    );
    await execSsh(fleet.entrySshHost, `sync-web-shell ${normalizedVersion}`, {
      stdinBuffer: tarball,
    });
  };

  if (mode === "web-shell-only") {
    log(`[relay-v2-rollout] mode=web-shell-only version=${normalizedVersion}`);
    await verifyEmbedded(webShellDir);
    const [{ sha256: expectedIndexSha }, { sha256: expectedSwSha }] = await Promise.all([
      computeFileSha256(embeddedIndexPath),
      computeFileSha256(swPath),
    ]);

    const { tarball, files } = await createWebShellTarGz(webShellDir);
    await syncWebShellToEntry(tarball, files);

    if (syncInstallSh) {
      const installShBytes = await readFile(installShPath);
      if (installShBytes.byteLength === 0) {
        throw new Error(`install.sh is empty: ${installShPath}`);
      }
      log(
        `[relay-v2-rollout] syncing services/relay-v2/install.sh to entry node ${fleet.entryNodeId}`,
      );
      await execSsh(fleet.entrySshHost, "sync-install-sh", {
        stdinBuffer: installShBytes,
      });
      report.installShSynced = true;
    }

    const indexCheck = await verifyPublicAsset({
      url: `${fleet.entryUrl}/`,
      expectedSha256: expectedIndexSha,
      requireNoCache: true,
      fetchImpl,
      maxAttempts: assetVerifyAttempts,
      retryDelayMs: assetVerifyDelayMs,
      sleep,
    });
    const swCheck = await verifyPublicAsset({
      url: `${fleet.entryUrl}/sw.js`,
      expectedSha256: expectedSwSha,
      requireNoCache: true,
      fetchImpl,
      maxAttempts: assetVerifyAttempts,
      retryDelayMs: assetVerifyDelayMs,
      sleep,
    });
    report.assetChecks.push(indexCheck, swCheck);
    log(
      `[relay-v2-rollout] verified ${fleet.entryUrl}/ and /sw.js (HTTP 200, no-cache, SHA-256 match)`,
    );
    return report;
  }

  // mode === "binary"
  if (!binaryPath) {
    throw new Error("--binary is required for mode=binary");
  }
  await verifyEmbedded(webShellDir);
  const { size: binarySize, sha256: binarySha256 } = await computeFileSha256(binaryPath);
  const [{ sha256: expectedIndexSha }, { sha256: expectedSwSha }] = await Promise.all([
    computeFileSha256(embeddedIndexPath),
    computeFileSha256(swPath),
  ]);
  const { tarball: webShellTarball, files: webShellFiles } = await createWebShellTarGz(webShellDir);
  log(
    `[relay-v2-rollout] mode=binary version=${normalizedVersion} binarySize=${binarySize} sha256=${binarySha256}`,
  );

  const orderedNodes = orderNodesForRollout(fleet.nodes);
  for (const node of orderedNodes) {
    const nodeStartedAt = now();
    const shouldDrain = node.role === "data" && node.drainBeforeRestart === true;

    if (shouldDrain) {
      log(
        `[relay-v2-rollout] draining data node ${node.id} via entry ${fleet.entryNodeId} (wait ${drainWaitMs}ms)`,
      );
      await execSsh(fleet.entrySshHost, `set-node-healthy ${node.id} false`);
      if (drainWaitMs > 0) {
        await sleep(drainWaitMs);
      }
    }

    log(
      `[relay-v2-rollout] deploying binary ${normalizedVersion} to node ${node.id} (${node.role})`,
    );
    await execSsh(node.sshHost, `deploy-binary ${normalizedVersion} ${binarySha256}`, {
      stdinFilePath: binaryPath,
    });

    const ready = await pollNodeReady({
      node,
      expectedVersion: normalizedVersion,
      fetchImpl,
      timeoutMs: verifyTimeoutMs,
      pollIntervalMs,
      sleep,
      now,
    });

    if (node.id === fleet.entryNodeId) {
      await syncWebShellToEntry(webShellTarball, webShellFiles);
    }

    if (shouldDrain) {
      log(`[relay-v2-rollout] restoring node ${node.id} to healthy via entry ${fleet.entryNodeId}`);
      await execSsh(fleet.entrySshHost, `set-node-healthy ${node.id} true`);
    }

    const durationMs = Math.max(0, now() - nodeStartedAt);
    report.nodeResults.push({
      id: node.id,
      role: node.role,
      publicUrl: node.publicUrl,
      drained: shouldDrain,
      verifiedVersion: ready.version,
      durationMs,
    });
    log(
      `[relay-v2-rollout] node ${node.id} verified at version=${ready.version} in ${durationMs}ms`,
    );
  }

  if (syncInstallSh) {
    const installShBytes = await readFile(installShPath);
    if (installShBytes.byteLength === 0) {
      throw new Error(`install.sh is empty: ${installShPath}`);
    }
    log(
      `[relay-v2-rollout] syncing services/relay-v2/install.sh to entry node ${fleet.entryNodeId}`,
    );
    await execSsh(fleet.entrySshHost, "sync-install-sh", {
      stdinBuffer: installShBytes,
    });
    report.installShSynced = true;
  }

  // Mandatory fleet-wide final verification gate.
  const infoTargets = [
    { label: `entry (${fleet.entryNodeId})`, publicUrl: fleet.entryUrl },
    ...fleet.nodes.map((node) => ({ label: node.id, publicUrl: node.publicUrl })),
  ];
  for (const target of infoTargets) {
    const info = await fetchRelayInfo(target.publicUrl, { fetchImpl });
    if (!isMatchingRelayVersion(info.version, normalizedVersion)) {
      throw new Error(
        `final verification failed for ${target.publicUrl}/v2/info: reported "${info.version}", expected "${normalizedVersion}"`,
      );
    }
    report.finalInfoChecks.push({
      label: target.label,
      publicUrl: target.publicUrl,
      version: info.version,
    });
  }

  const indexCheck = await verifyPublicAsset({
    url: `${fleet.entryUrl}/`,
    expectedSha256: expectedIndexSha,
    requireNoCache: true,
    fetchImpl,
    maxAttempts: assetVerifyAttempts,
    retryDelayMs: assetVerifyDelayMs,
    sleep,
  });
  const swCheck = await verifyPublicAsset({
    url: `${fleet.entryUrl}/sw.js`,
    expectedSha256: expectedSwSha,
    requireNoCache: true,
    fetchImpl,
    maxAttempts: assetVerifyAttempts,
    retryDelayMs: assetVerifyDelayMs,
    sleep,
  });
  report.assetChecks.push(indexCheck, swCheck);
  log(
    `[relay-v2-rollout] fleet-wide verification passed (${report.finalInfoChecks.length} /v2/info endpoints + entry web-shell)`,
  );
  return report;
}

export function renderStepSummary(report) {
  const lines = [
    "### Relay v2 Fleet Rollout",
    "",
    `- **Mode**: \`${report.mode}\``,
    `- **Target version**: \`${report.version || "n/a"}\``,
    `- **Previous stable tag**: \`${report.prevTag ?? "none"}\``,
    `- **Sync install.sh**: \`${report.syncInstallSh ? (report.installShSynced ? "synced" : "requested") : "no"}\``,
  ];
  if (report.reason) {
    lines.push(`- **Reason**: ${report.reason}`);
  }

  if (Array.isArray(report.changedFiles) && report.changedFiles.length > 0) {
    lines.push("", "#### Changed files under `services/relay-v2/`", "");
    const maxListed = 30;
    for (const file of report.changedFiles.slice(0, maxListed)) {
      lines.push(`- \`${file}\``);
    }
    if (report.changedFiles.length > maxListed) {
      lines.push(`- _... and ${report.changedFiles.length - maxListed} more_`);
    }
  }

  if (Array.isArray(report.nodeResults) && report.nodeResults.length > 0) {
    lines.push(
      "",
      "#### Rolling Upgrade Results",
      "",
      "| Node | Role | Public URL | Drained | Verified Version | Duration |",
      "| --- | --- | --- | --- | --- | --- |",
    );
    for (const node of report.nodeResults) {
      const durationSec = `${(node.durationMs / 1000).toFixed(1)}s`;
      lines.push(
        `| \`${node.id}\` | \`${node.role}\` | ${node.publicUrl} | ${node.drained ? "yes" : "no"} | \`${node.verifiedVersion}\` | ${durationSec} |`,
      );
    }
  }

  if (Array.isArray(report.finalInfoChecks) && report.finalInfoChecks.length > 0) {
    lines.push(
      "",
      "#### Final `/v2/info` Verification",
      "",
      "| Target | Endpoint | Reported Version |",
      "| --- | --- | --- |",
    );
    for (const item of report.finalInfoChecks) {
      lines.push(`| \`${item.label}\` | ${item.publicUrl}/v2/info | \`${item.version}\` |`);
    }
  }

  if (Array.isArray(report.assetChecks) && report.assetChecks.length > 0) {
    lines.push(
      "",
      "#### Entry Web Shell Verification",
      "",
      "| URL | HTTP | Cache-Control | SHA-256 (prefix) |",
      "| --- | --- | --- | --- |",
    );
    for (const asset of report.assetChecks) {
      lines.push(
        `| ${asset.url} | ${asset.status} | \`${asset.cacheControl}\` | \`${asset.sha256.slice(0, 12)}\` |`,
      );
    }
  }

  return `${lines.join("\n")}\n`;
}

export function parseDeployArguments(argv) {
  const options = {
    mode: "",
    version: "",
    binary: "",
    webShellDir: path.resolve("services/relay-v2/web-shell"),
    installSh: path.resolve("services/relay-v2/install.sh"),
    syncInstallSh: false,
    sshKey: "",
    knownHosts: "",
    planJson: "",
    summaryFile: "",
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
      case "--mode":
        options.mode = next();
        break;
      case "--version":
        options.version = next();
        break;
      case "--binary":
        options.binary = path.resolve(next());
        break;
      case "--web-shell-dir":
        options.webShellDir = path.resolve(next());
        break;
      case "--install-sh":
        options.installSh = path.resolve(next());
        break;
      case "--sync-install-sh": {
        const raw = next();
        if (raw !== "true" && raw !== "false") {
          throw new Error(`--sync-install-sh must be "true" or "false", got "${raw}"`);
        }
        options.syncInstallSh = raw === "true";
        break;
      }
      case "--ssh-key":
        options.sshKey = path.resolve(next());
        break;
      case "--known-hosts":
        options.knownHosts = path.resolve(next());
        break;
      case "--plan-json":
        options.planJson = path.resolve(next());
        break;
      case "--summary-file":
        options.summaryFile = path.resolve(next());
        break;
      default:
        throw new Error(`unknown argument: ${arg}`);
    }
  }

  if (!VALID_MODES.has(options.mode)) {
    throw new Error(`--mode must be one of none, web-shell-only, binary (got "${options.mode}")`);
  }
  return options;
}

async function main(argv) {
  const options = parseDeployArguments(argv);
  let plan = null;
  if (options.planJson) {
    plan = JSON.parse(await readFile(options.planJson, "utf8"));
  }

  const report = await deployRelayV2Fleet({
    mode: options.mode,
    version: options.version,
    fleetConfig: options.mode === "none" ? null : (process.env.RELAY_V2_DEPLOY_FLEET_JSON ?? ""),
    binaryPath: options.binary,
    webShellDir: options.webShellDir,
    installShPath: options.installSh,
    syncInstallSh: options.syncInstallSh,
    sshKeyPath: options.sshKey,
    knownHostsPath: options.knownHosts,
    plan,
  });

  if (options.summaryFile) {
    await appendFile(options.summaryFile, `${renderStepSummary(report)}\n`, "utf8");
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}
