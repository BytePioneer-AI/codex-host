import { createHash, type Hash } from "node:crypto";
import {
  cp,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  stat,
} from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const HOST_BUILDS_RETAIN_COUNT = 3;

export interface SnapshotPackagedHostOptions {
  /** Number of recent snapshots to retain after publishing (defaults to 3). */
  readonly retainCount?: number | undefined;
  /** Additional build directories currently referenced by running processes. */
  readonly activeBuildDirs?: readonly string[] | undefined;
}

async function hashDirectory(root: string, hash: Hash, relativePath = ""): Promise<void> {
  for (const name of (await readdir(join(root, relativePath))).sort()) {
    const file = join(relativePath, name);
    const metadata = await stat(join(root, file));
    hash.update(JSON.stringify([file, metadata.mode & 0o777, metadata.isDirectory()]));
    if (metadata.isDirectory()) await hashDirectory(root, hash, file);
    else {
      hash.update(String(metadata.size) + ":");
      hash.update(await readFile(join(root, file)));
    }
  }
}

function normalizeKey(target: string): string {
  const resolved = resolve(target);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

async function resolveProtectedBuildKeys(
  buildsDir: string,
  destination: string,
  extraActiveDirs?: readonly string[],
): Promise<Set<string>> {
  const protectedKeys = new Set<string>([
    normalizeKey(destination),
    normalizeKey(await realpath(destination).catch(() => destination)),
  ]);
  const buildsReal = await realpath(buildsDir).catch(() => resolve(buildsDir));
  const buildsKey = normalizeKey(buildsReal);
  const prefix = buildsKey.endsWith(sep) ? buildsKey : `${buildsKey}${sep}`;

  const protectFromPath = async (candidate: string | undefined): Promise<void> => {
    if (!candidate || !isAbsolute(candidate)) return;
    const real = await realpath(candidate).catch(() => resolve(candidate));
    const realKey = normalizeKey(real);
    if (!realKey.startsWith(prefix)) return;
    const first = relative(buildsReal, real).split(sep)[0];
    if (first) {
      protectedKeys.add(normalizeKey(join(buildsReal, first)));
    }
  };

  await protectFromPath(process.argv[1]);
  try {
    await protectFromPath(fileURLToPath(import.meta.url));
  } catch {
    // Ignore non-file module URLs.
  }
  for (const dir of extraActiveDirs ?? []) {
    await protectFromPath(dir);
  }
  return protectedKeys;
}

async function gcHostBuilds(
  buildsDir: string,
  destination: string,
  options?: SnapshotPackagedHostOptions,
): Promise<void> {
  const retainCount = Math.max(1, options?.retainCount ?? HOST_BUILDS_RETAIN_COUNT);
  const entries = await readdir(buildsDir, { withFileTypes: true }).catch(() => []);
  const protectedKeys = await resolveProtectedBuildKeys(
    buildsDir,
    destination,
    options?.activeBuildDirs,
  );
  const snapshots: Array<{ path: string; key: string; mtimeMs: number }> = [];

  for (const entry of entries) {
    if (!entry.isDirectory() || entry.isSymbolicLink() || entry.name.startsWith(".preparing-")) {
      continue;
    }
    const fullPath = join(buildsDir, entry.name);
    const info = await stat(fullPath).catch(() => undefined);
    if (!info?.isDirectory()) continue;
    const real = await realpath(fullPath).catch(() => fullPath);
    snapshots.push({ path: real, key: normalizeKey(real), mtimeMs: info.mtimeMs });
  }

  snapshots.sort((a, b) => b.mtimeMs - a.mtimeMs || b.path.localeCompare(a.path));
  let keptRecent = 0;
  const toRemove: string[] = [];
  for (const snap of snapshots) {
    if (keptRecent < retainCount) {
      keptRecent += 1;
      continue;
    }
    if (protectedKeys.has(snap.key)) continue;
    toRemove.push(snap.path);
  }

  await Promise.all(
    toRemove.map((dir) => rm(dir, { recursive: true, force: true }).catch(() => undefined)),
  );
}

/** Read the running shared Host's runtime path from `shared-host-ready.json`, verifying PID liveness. */
export async function readRunningHostRuntime(
  data: string,
  alive: (pid: number) => void = (pid) => {
    process.kill(pid, 0);
  },
): Promise<string | null> {
  let record: unknown;
  try {
    record = JSON.parse(await readFile(join(data, "shared-host-ready.json"), "utf8"));
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || error instanceof SyntaxError) return null;
    throw error;
  }
  if (!record || typeof record !== "object" || Array.isArray(record)) return null;
  const { pid, runtime } = record as { pid?: unknown; runtime?: unknown };
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) return null;
  if (typeof runtime !== "string" || runtime.length === 0) return null;
  try {
    alive(pid);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EPERM") return null;
  }
  return runtime;
}

/** Retain the Host's complete bundled payload independently of mutable Web build output. */
export async function snapshotPackagedHost(
  distribution: string,
  data: string,
  options?: SnapshotPackagedHostOptions,
): Promise<string> {
  const builds = join(data, "host-builds");
  await mkdir(builds, { recursive: true, mode: 0o700 });
  const staging = await mkdtemp(join(builds, ".preparing-"));
  try {
    await mkdir(join(staging, "app"));
    await cp(join(distribution, "app/host-runtime.mjs"), join(staging, "app/host-runtime.mjs"));
    for (const name of await readdir(join(distribution, "app"))) {
      if (/^host-chunk-[A-Z0-9]{8}\.mjs$/u.test(name))
        await cp(join(distribution, "app", name), join(staging, "app", name));
    }
    const clientHelper = join(distribution, "app/desktop-mcp-client.mjs");
    if ((await stat(clientHelper).catch(() => null))?.isFile()) {
      await cp(clientHelper, join(staging, "app/desktop-mcp-client.mjs"));
    }
    for (const directory of ["native", "adapters"]) {
      await cp(join(distribution, directory), join(staging, directory), {
        recursive: true,
        dereference: true,
      });
    }
    const hash = createHash("sha256");
    await hashDirectory(staging, hash);
    const destination = join(builds, hash.digest("hex"));
    // Concurrent Web starts may publish identical payloads. Only complete directories
    // are visible, and existing builds are never overwritten in place.
    try {
      await rename(staging, destination);
    } catch (error) {
      if (!(await stat(destination).catch(() => null))?.isDirectory()) throw error;
    }
    const runningRuntime = await readRunningHostRuntime(data).catch(() => null);
    const activeBuildDirs = [
      ...(options?.activeBuildDirs ?? []),
      ...(runningRuntime ? [runningRuntime] : []),
    ];
    await gcHostBuilds(builds, destination, {
      ...options,
      ...(activeBuildDirs.length > 0 ? { activeBuildDirs } : {}),
    }).catch(() => undefined);
    return destination;
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}
