#!/usr/bin/env node
// Installs the CodexHost desktop runtime declared by an npm package's
// `app/desktop-shell-runtime.json` into the shared runtime cache.
//
// The codexhost Launcher runs this script without asking the user, holding
// `<cache root>/.runtime-install.lock`, only when the cache has no complete
// runtime for the manifest:
//
//   node runtime-installer.mjs --manifest <file> --cache-dir <version dir> [--force]
//
// Every mirror is probed concurrently and the fastest responder is downloaded
// first; a failing mirror hands over to the next. The archive is verified by
// size and SHA-256 while it streams, extracted with the system archiver into a
// sibling staging directory, checked, marked with `.runtime-ready.json` and
// renamed into place, so a runtime directory is either absent or complete.
// Any failure removes the temporary files and exits non-zero.
//
// Requires Node.js >= 22.19 and nothing else.

import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { rmSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";

const READY_FILE = ".runtime-ready.json";
const MIRROR_ORDER = ["cnb", "r2", "github"];
const PROBE_BYTES = 64 * 1024;
const DEFAULT_PROBE_TIMEOUT_MS = 6_000;
/** After the first mirror answers, slower probes get this long to beat it. */
const PROBE_GRACE_MS = 400;
const DEFAULT_STALL_TIMEOUT_MS = 30_000;
const PATH_TOKEN = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,63}$/u;
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);

const temporaryPaths = new Set();

class UsageError extends Error {}

function parseArguments(argv) {
  const options = {
    manifest: undefined,
    cacheDir: undefined,
    force: false,
    allowLoopbackHttp: false,
    probeTimeoutMs: DEFAULT_PROBE_TIMEOUT_MS,
    stallTimeoutMs: DEFAULT_STALL_TIMEOUT_MS,
  };
  const value = (index, flag) => {
    const next = argv[index + 1];
    if (next === undefined || next.startsWith("--"))
      throw new UsageError(`${flag} requires a value`);
    return next;
  };
  const milliseconds = (text, flag) => {
    const parsed = Number(text);
    if (!Number.isInteger(parsed) || parsed <= 0)
      throw new UsageError(`${flag} must be a positive integer`);
    return parsed;
  };
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    switch (flag) {
      case "--manifest":
        options.manifest = value(index, flag);
        index += 1;
        break;
      case "--cache-dir":
        options.cacheDir = value(index, flag);
        index += 1;
        break;
      case "--force":
        options.force = true;
        break;
      // Test hooks: local mirrors and short timeouts.
      case "--allow-loopback-http":
        options.allowLoopbackHttp = true;
        break;
      case "--probe-timeout-ms":
        options.probeTimeoutMs = milliseconds(value(index, flag), flag);
        index += 1;
        break;
      case "--stall-timeout-ms":
        options.stallTimeoutMs = milliseconds(value(index, flag), flag);
        index += 1;
        break;
      default:
        throw new UsageError(`unknown argument: ${flag}`);
    }
  }
  if (!options.manifest || !options.cacheDir) {
    throw new UsageError(
      "usage: runtime-installer.mjs --manifest <file> --cache-dir <directory> [--force]",
    );
  }
  if (!path.isAbsolute(options.cacheDir))
    throw new UsageError("--cache-dir must be an absolute path");
  return options;
}

function safeRelativePath(value) {
  if (typeof value !== "string" || value.length === 0 || value.includes("\\")) return false;
  if (path.posix.isAbsolute(value) || path.win32.isAbsolute(value)) return false;
  return value.split("/").every((part) => part !== "" && part !== "." && part !== "..");
}

function validateManifest(manifest) {
  const fail = (field) => {
    throw new Error(`the runtime manifest has an invalid ${field}`);
  };
  if (manifest === null || typeof manifest !== "object") fail("document");
  if (manifest.schemaVersion !== 1) fail("schemaVersion");
  for (const field of ["runtimeVersion", "target"]) {
    if (typeof manifest[field] !== "string" || !PATH_TOKEN.test(manifest[field])) fail(field);
  }
  if (typeof manifest.electronVersion !== "string" || manifest.electronVersion === "")
    fail("electronVersion");
  if (manifest.archiveFormat !== "tar.gz" && manifest.archiveFormat !== "zip")
    fail("archiveFormat");
  if (!safeRelativePath(manifest.executableRelativePath)) fail("executableRelativePath");
  if (!Number.isSafeInteger(manifest.size) || manifest.size <= 0) fail("size");
  if (typeof manifest.sha256 !== "string" || !/^[0-9a-fA-F]{64}$/u.test(manifest.sha256))
    fail("sha256");
  if (manifest.mirrors === null || typeof manifest.mirrors !== "object") fail("mirrors");
  if (typeof manifest.mirrors.github !== "string") fail("mirrors.github");
  return { ...manifest, sha256: manifest.sha256.toLowerCase() };
}

function usableMirrors(mirrors, allowLoopbackHttp) {
  const names = [
    ...MIRROR_ORDER,
    ...Object.keys(mirrors).filter((name) => !MIRROR_ORDER.includes(name)),
  ];
  const usable = [];
  for (const name of names) {
    const value = mirrors[name];
    if (typeof value !== "string") continue;
    let url;
    try {
      url = new URL(value);
    } catch {
      log(`Ignoring mirror ${name}: invalid URL`);
      continue;
    }
    const loopback =
      url.protocol === "http:" && allowLoopbackHttp && LOOPBACK_HOSTS.has(url.hostname);
    if (url.protocol !== "https:" && !loopback) {
      log(`Ignoring mirror ${name}: only https:// downloads are allowed`);
      continue;
    }
    if (url.username || url.password) {
      log(`Ignoring mirror ${name}: credentials are not allowed in mirror URLs`);
      continue;
    }
    usable.push({ name, url: url.href });
  }
  if (usable.length === 0) throw new Error("the runtime manifest lists no usable download mirror");
  return usable;
}

function log(message) {
  process.stderr.write(`${message}\n`);
}

async function probeMirror(mirror, signal) {
  const started = performance.now();
  try {
    const response = await fetch(mirror.url, {
      headers: { Range: `bytes=0-${PROBE_BYTES - 1}` },
      redirect: "follow",
      signal,
    });
    if (response.status !== 200 && response.status !== 206) {
      await response.body?.cancel().catch(() => {});
      return { ...mirror, ok: false, reason: `HTTP ${response.status}` };
    }
    // Time to a first window of data, not just headers: a mirror that answers
    // quickly but streams slowly should lose.
    let received = 0;
    const reader = response.body.getReader();
    while (received < PROBE_BYTES) {
      const { done, value } = await reader.read();
      if (done) break;
      received += value.byteLength;
    }
    await reader.cancel().catch(() => {});
    return { ...mirror, ok: true, elapsedMs: performance.now() - started };
  } catch (error) {
    return { ...mirror, ok: false, reason: describe(error) };
  }
}

/**
 * Probes all mirrors at once. Ranking finishes when every probe settled or a
 * short grace period after the first success. Responsive mirrors are ordered
 * fastest first; the rest follow in manifest order as fallbacks.
 */
async function rankMirrors(mirrors, timeoutMs) {
  const stop = new AbortController();
  const signal = AbortSignal.any([stop.signal, AbortSignal.timeout(timeoutMs)]);
  const results = await new Promise((resolve) => {
    const settled = [];
    let grace;
    const finish = () => {
      clearTimeout(grace);
      resolve([...settled]);
    };
    for (const mirror of mirrors) {
      void probeMirror(mirror, signal).then((result) => {
        settled.push(result);
        if (settled.length === mirrors.length) finish();
        else if (result.ok && grace === undefined) grace = setTimeout(finish, PROBE_GRACE_MS);
      });
    }
  });
  stop.abort();
  const responsive = results
    .filter((result) => result.ok)
    .sort((a, b) => a.elapsedMs - b.elapsedMs);
  for (const result of results.filter((result) => !result.ok)) {
    log(`Mirror ${result.name} did not respond to the probe: ${result.reason}`);
  }
  const ranked = responsive.map(({ name, url }) => ({ name, url }));
  for (const mirror of mirrors) {
    if (!ranked.some((candidate) => candidate.name === mirror.name)) ranked.push(mirror);
  }
  return ranked;
}

function formatMiB(bytes) {
  return (bytes / (1024 * 1024)).toFixed(1);
}

class Progress {
  constructor(total, label) {
    this.total = total;
    this.label = label;
    this.tty = Boolean(process.stderr.isTTY);
    this.started = performance.now();
    this.lastRender = 0;
    this.lastQuarter = 0;
    this.active = false;
  }

  begin(mirror) {
    this.started = performance.now();
    this.lastQuarter = 0;
    if (!this.tty) log(`Downloading ${this.label} (${formatMiB(this.total)} MiB) from ${mirror}`);
    this.mirror = mirror;
  }

  update(received) {
    if (this.tty) {
      const now = performance.now();
      if (now - this.lastRender < 100 && received < this.total) return;
      this.lastRender = now;
      const ratio = Math.min(1, received / this.total);
      const width = 24;
      const filled = Math.round(ratio * width);
      const seconds = Math.max((now - this.started) / 1000, 0.001);
      const line =
        `${this.label} [${"#".repeat(filled)}${"-".repeat(width - filled)}] ` +
        `${String(Math.floor(ratio * 100)).padStart(3)}% ` +
        `${formatMiB(received)}/${formatMiB(this.total)} MiB ` +
        `${formatMiB(received / seconds)} MiB/s (${this.mirror})`;
      process.stderr.write(`\r${line}\u001b[K`);
      this.active = true;
      return;
    }
    const quarter = Math.floor((received / this.total) * 4);
    if (quarter > this.lastQuarter && quarter < 4) {
      this.lastQuarter = quarter;
      log(`  ${quarter * 25}% (${formatMiB(received)}/${formatMiB(this.total)} MiB)`);
    }
  }

  end() {
    if (this.tty && this.active) process.stderr.write("\n");
    this.active = false;
  }
}

function siblingPath(target, kind) {
  const name = `.${path.basename(target)}.${kind}-${process.pid}-${randomBytes(4).toString("hex")}`;
  const sibling = path.join(path.dirname(target), name);
  temporaryPaths.add(sibling);
  return sibling;
}

async function removeTemporary(target) {
  await fs.rm(target, { recursive: true, force: true }).catch(() => {});
  temporaryPaths.delete(target);
}

/** Leftovers of an interrupted install of the same runtime directory. */
async function removeStaleSiblings(target) {
  const prefix = `.${path.basename(target)}.`;
  const entries = await fs.readdir(path.dirname(target)).catch(() => []);
  await Promise.all(
    entries
      .filter((entry) => entry.startsWith(prefix))
      .map((entry) =>
        fs.rm(path.join(path.dirname(target), entry), { recursive: true, force: true }),
      ),
  );
}

async function downloadFrom(mirror, manifest, destination, progress, stallTimeoutMs) {
  const controller = new AbortController();
  let stall;
  const armStallTimer = () => {
    clearTimeout(stall);
    stall = setTimeout(
      () =>
        controller.abort(new Error(`no data received for ${Math.round(stallTimeoutMs / 1000)}s`)),
      stallTimeoutMs,
    );
  };
  armStallTimer();
  progress.begin(mirror.name);
  const file = await fs.open(destination, "w", 0o600);
  try {
    const response = await fetch(mirror.url, { redirect: "follow", signal: controller.signal });
    if (response.status !== 200) {
      await response.body?.cancel().catch(() => {});
      throw new Error(`HTTP ${response.status}`);
    }
    const declared = response.headers.get("content-length");
    if (declared !== null && Number(declared) !== manifest.size) {
      await response.body.cancel().catch(() => {});
      throw new Error(`the server reports ${declared} bytes, the manifest ${manifest.size}`);
    }
    const hash = createHash("sha256");
    let received = 0;
    for await (const chunk of response.body) {
      armStallTimer();
      received += chunk.byteLength;
      if (received > manifest.size)
        throw new Error(`the download exceeds the declared ${manifest.size} bytes`);
      hash.update(chunk);
      for (let offset = 0; offset < chunk.byteLength;) {
        const { bytesWritten } = await file.write(chunk, offset, chunk.byteLength - offset);
        offset += bytesWritten;
      }
      progress.update(received);
    }
    if (received !== manifest.size) {
      throw new Error(`received ${received} of ${manifest.size} bytes`);
    }
    const digest = hash.digest("hex");
    if (digest !== manifest.sha256) {
      throw new Error(`SHA-256 mismatch: expected ${manifest.sha256}, received ${digest}`);
    }
  } catch (error) {
    throw controller.signal.aborted && controller.signal.reason instanceof Error
      ? controller.signal.reason
      : error;
  } finally {
    clearTimeout(stall);
    progress.end();
    await file.close();
  }
}

function run(command, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ["ignore", "ignore", "pipe"], windowsHide: true });
    let stderr = "";
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => {
      stderr = (stderr + chunk).slice(-2_000);
    });
    child.on("error", (error) => reject(new Error(`could not run ${command}: ${error.message}`)));
    child.on("close", (code, signal) => {
      if (code === 0) resolve();
      else
        reject(
          new Error(`${path.basename(command)} exited with ${signal ?? code}: ${stderr.trim()}`),
        );
    });
  });
}

function windowsTar() {
  // The system bsdtar, not a GNU tar from Git or MSYS that may precede it on PATH.
  return path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe");
}

async function extractArchive(archive, destination, format) {
  if (format === "zip") {
    if (process.platform === "darwin")
      return run("/usr/bin/ditto", ["-x", "-k", archive, destination]);
    if (process.platform === "win32") return run(windowsTar(), ["-xf", archive, "-C", destination]);
    return run("unzip", ["-q", archive, "-d", destination]);
  }
  // bsdtar keeps the relative symbolic links inside macOS `.framework` bundles.
  const tar =
    process.platform === "win32"
      ? windowsTar()
      : process.platform === "darwin"
        ? "/usr/bin/tar"
        : "tar";
  return run(tar, ["-xzf", archive, "-C", destination]);
}

function isInside(root, candidate) {
  const relative = path.relative(root, candidate);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

/** Rejects symbolic links that are absolute or resolve outside the runtime. */
async function verifyTree(root) {
  const pending = [root];
  while (pending.length > 0) {
    const directory = pending.pop();
    for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
      const entryPath = path.join(directory, entry.name);
      if (entry.isSymbolicLink()) {
        const link = await fs.readlink(entryPath);
        if (path.isAbsolute(link) || !isInside(root, path.resolve(directory, link))) {
          throw new Error(
            `the runtime archive contains a link outside the runtime: ${path.relative(root, entryPath)}`,
          );
        }
      } else if (entry.isDirectory()) {
        pending.push(entryPath);
      }
    }
  }
}

async function verifyExecutable(root, relativePath) {
  const realRoot = await fs.realpath(root);
  const executable = await fs
    .realpath(path.join(root, ...relativePath.split("/")))
    .catch(() => undefined);
  if (executable === undefined || !isInside(realRoot, executable)) {
    throw new Error(`the runtime archive does not contain ${relativePath}`);
  }
  const stats = await fs.stat(executable);
  if (!stats.isFile()) throw new Error(`${relativePath} in the runtime archive is not a file`);
  if (process.platform !== "win32" && (stats.mode & 0o111) === 0) {
    throw new Error(`${relativePath} in the runtime archive is not executable`);
  }
}

function requiredRuntimeFiles(executableRelativePath) {
  const parts = executableRelativePath.split("/");
  if (
    parts.length >= 4 &&
    parts[parts.length - 2] === "MacOS" &&
    parts[parts.length - 3] === "Contents" &&
    parts[parts.length - 4].endsWith(".app")
  ) {
    const contents = parts.slice(0, -2).join("/");
    return [
      `${contents}/Resources/app/bootstrap.cjs`,
      `${contents}/Resources/app/package.json`,
      `${contents}/Frameworks/Electron Framework.framework/Electron Framework`,
    ];
  }
  const bundleDir = parts.slice(0, -1).join("/");
  const prefix = bundleDir ? `${bundleDir}/` : "";
  return [
    `${prefix}resources/app/bootstrap.cjs`,
    `${prefix}resources/app/package.json`,
    `${prefix}resources.pak`,
    `${prefix}icudtl.dat`,
  ];
}

async function verifyRuntimeFiles(root, executableRelativePath) {
  const realRoot = await fs.realpath(root);
  for (const relativePath of requiredRuntimeFiles(executableRelativePath)) {
    const resolved = await fs
      .realpath(path.join(root, ...relativePath.split("/")))
      .catch(() => undefined);
    if (resolved === undefined || !isInside(realRoot, resolved)) {
      throw new Error(`the runtime archive is missing required file ${relativePath}`);
    }
    const stats = await fs.stat(resolved);
    if (!stats.isFile()) {
      throw new Error(`${relativePath} in the runtime archive is not a file`);
    }
  }
}

async function readyRuntime(target, manifest) {
  try {
    const record = JSON.parse(await fs.readFile(path.join(target, READY_FILE), "utf8"));
    if (
      record.schemaVersion !== 1 ||
      record.runtimeVersion !== manifest.runtimeVersion ||
      String(record.sha256).toLowerCase() !== manifest.sha256 ||
      !safeRelativePath(record.executableRelativePath)
    ) {
      return false;
    }
    await verifyExecutable(target, record.executableRelativePath);
    await verifyRuntimeFiles(target, record.executableRelativePath);
    return true;
  } catch {
    return false;
  }
}

async function exists(target) {
  return fs.lstat(target).then(
    () => true,
    () => false,
  );
}

/** Moves the staged runtime into place; a replaced runtime is restored on failure. */
async function replaceDirectory(staged, target) {
  if (!(await exists(target))) {
    await fs.rename(staged, target);
    temporaryPaths.delete(staged);
    return;
  }
  const previous = siblingPath(target, "previous");
  await fs.rename(target, previous);
  try {
    await fs.rename(staged, target);
    temporaryPaths.delete(staged);
  } catch (error) {
    await fs.rename(previous, target).catch(() => {});
    temporaryPaths.delete(previous);
    throw error;
  }
  await removeTemporary(previous);
}

function describe(error) {
  if (error instanceof Error) {
    const cause = error.cause instanceof Error ? `: ${error.cause.message}` : "";
    return `${error.message}${cause}`;
  }
  return String(error);
}

async function install(options) {
  const manifest = validateManifest(JSON.parse(await fs.readFile(options.manifest, "utf8")));
  const target = path.resolve(options.cacheDir);
  const expectedName = `electron-${manifest.runtimeVersion}-${manifest.target}`;
  if (path.basename(target) !== expectedName) {
    throw new UsageError(`--cache-dir must name the ${expectedName} directory`);
  }
  if (!options.force && (await readyRuntime(target, manifest))) {
    log(`Desktop runtime ${manifest.runtimeVersion} is already installed`);
    return;
  }
  await fs.mkdir(path.dirname(target), { recursive: true });
  await removeStaleSiblings(target);

  const mirrors = usableMirrors(manifest.mirrors, options.allowLoopbackHttp);
  const ranked = await rankMirrors(mirrors, options.probeTimeoutMs);
  const progress = new Progress(manifest.size, `Desktop runtime ${manifest.runtimeVersion}`);
  const archive = siblingPath(target, "download");
  const failures = [];
  let downloaded = false;
  for (const mirror of ranked) {
    try {
      await downloadFrom(mirror, manifest, archive, progress, options.stallTimeoutMs);
      downloaded = true;
      log(`Downloaded desktop runtime ${manifest.runtimeVersion} from ${mirror.name}`);
      break;
    } catch (error) {
      failures.push(`${mirror.name}: ${describe(error)}`);
      log(`Mirror ${mirror.name} failed: ${describe(error)}`);
      await fs.rm(archive, { force: true });
    }
  }
  if (!downloaded)
    throw new Error(`no mirror delivered a verified runtime (${failures.join("; ")})`);

  const staging = siblingPath(target, "staging");
  await fs.mkdir(staging, { mode: 0o755 });
  await extractArchive(archive, staging, manifest.archiveFormat);
  await removeTemporary(archive);
  await verifyTree(staging);
  await verifyExecutable(staging, manifest.executableRelativePath);
  await verifyRuntimeFiles(staging, manifest.executableRelativePath);
  const record = {
    schemaVersion: 1,
    runtimeVersion: manifest.runtimeVersion,
    electronVersion: manifest.electronVersion,
    target: manifest.target,
    sha256: manifest.sha256,
    executableRelativePath: manifest.executableRelativePath,
    installedAt: new Date().toISOString().replace(/\.\d{3}Z$/u, "Z"),
  };
  await fs.writeFile(path.join(staging, READY_FILE), `${JSON.stringify(record, null, 2)}\n`, {
    mode: 0o644,
  });
  await replaceDirectory(staging, target);
  log(`Desktop runtime ${manifest.runtimeVersion} is ready`);
}

function removeTemporaryPathsSync() {
  for (const temporary of temporaryPaths) {
    try {
      rmSync(temporary, { recursive: true, force: true });
    } catch {
      // Best effort: the next install removes stale siblings.
    }
  }
  temporaryPaths.clear();
}

for (const [signal, code] of [
  ["SIGINT", 130],
  ["SIGTERM", 143],
]) {
  process.on(signal, () => {
    removeTemporaryPathsSync();
    process.exit(code);
  });
}

try {
  await install(parseArguments(process.argv.slice(2)));
} catch (error) {
  await Promise.all([...temporaryPaths].map(removeTemporary));
  log(`codexhost runtime installer: ${describe(error)}`);
  process.exitCode = error instanceof UsageError ? 2 : 1;
}
