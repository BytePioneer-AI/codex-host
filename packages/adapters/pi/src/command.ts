import fs from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

import {
  resolveHarnessExecutable,
  VERSION_MANAGER_ROOTS,
  withNodeRuntimeOnPath,
  type HarnessDiscoverySpec,
} from "@codexhost/harness-discovery";

export { withNodeRuntimeOnPath };

const PI_PACKAGE_NAME = "@earendil-works/pi-coding-agent";
const PI_PACKAGE_PATH = path.join("node_modules", "@earendil-works", "pi-coding-agent");

export interface PiExecutableDependencies {
  platform: NodeJS.Platform;
  homeDirectory: string;
  isExecutable(filePath: string): boolean;
}

export const piDiscoverySpec: HarnessDiscoverySpec = {
  id: "pi",
  command: "pi",
  commandEnvironmentVariable: "PI_COMMAND",
  installRoots: {
    posix: [
      "~/.npm-global/bin",
      "~/.local/bin",
      VERSION_MANAGER_ROOTS,
      "/opt/homebrew/bin",
      "/usr/local/bin",
      "${PI_CODING_AGENT_DIR}/bin",
      "~/.pi/agent/bin",
    ],
    windows: [
      "${APPDATA}/npm",
      "~/.local/bin",
      VERSION_MANAGER_ROOTS,
      "${PI_CODING_AGENT_DIR}/bin",
      "~/.pi/agent/bin",
    ],
  },
};

export function resolvePiExecutable(
  input: {
    command?: string;
    environment: NodeJS.ProcessEnv;
  },
  dependencies: Partial<PiExecutableDependencies> = {},
): string {
  const resolution = resolveHarnessExecutable(
    piDiscoverySpec,
    {
      ...(input.command ? { command: input.command } : {}),
      environment: input.environment,
      ...(dependencies.platform ? { platform: dependencies.platform } : {}),
      ...(dependencies.homeDirectory ? { homeDirectory: dependencies.homeDirectory } : {}),
    },
    { ...(dependencies.isExecutable ? { isExecutable: dependencies.isExecutable } : {}) },
  );
  if (!resolution) return input.command ?? input.environment.PI_COMMAND ?? "pi";
  const { executable } = resolution;
  const paths = (dependencies.platform ?? process.platform) === "win32" ? path.win32 : path.posix;
  // POSIX resolves symlinks before "..". Keep the launcher's own name for wrapper scripts.
  if (paths === path.posix && executable.split("/").includes("..")) {
    const directory = fs.realpathSync.native(paths.dirname(executable));
    return paths.join(directory, paths.basename(executable));
  }
  return paths.isAbsolute(executable) ? executable : paths.resolve(executable);
}

function isExecutableFile(filePath: string, platform: NodeJS.Platform): boolean {
  try {
    fs.accessSync(filePath, platform === "win32" ? fs.constants.F_OK : fs.constants.X_OK);
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function appendDirectoryToPath(
  environment: NodeJS.ProcessEnv,
  directory: string,
  platform: NodeJS.Platform,
): NodeJS.ProcessEnv {
  const pathKey = Object.keys(environment).find((name) => name.toLowerCase() === "path") ?? "PATH";
  const delimiter = platform === "win32" ? ";" : ":";
  const directories = (environment[pathKey] ?? "").split(delimiter).filter(Boolean);
  const equal =
    platform === "win32" ? (value: string) => value.toLowerCase() : (value: string) => value;
  if (!directories.some((existing) => equal(existing) === equal(directory))) {
    directories.push(directory);
  }
  return { ...environment, [pathKey]: directories.join(delimiter) };
}

/**
 * Keeps user PATH entries first, then prefers a sibling `node` beside the
 * resolved Pi executable before falling back to the Host Node runtime (which
 * on macOS may be Codex Desktop's library-validated `cua_node`).
 */
export function withPiNodeRuntimeOnPath(
  environment: NodeJS.ProcessEnv,
  options: {
    command?: string;
    runtimeExecutable?: string;
    platform?: NodeJS.Platform;
    homeDirectory?: string;
    isExecutable?: (filePath: string) => boolean;
  } = {},
): NodeJS.ProcessEnv {
  const platform = options.platform ?? process.platform;
  const pathFlavor = platform === "win32" ? path.win32 : path.posix;
  const isExecutable =
    options.isExecutable ?? ((candidate: string) => isExecutableFile(candidate, platform));
  const resolved = resolvePiExecutable(
    {
      ...(options.command ? { command: options.command } : {}),
      environment,
    },
    {
      platform,
      ...(options.homeDirectory ? { homeDirectory: options.homeDirectory } : {}),
      isExecutable,
    },
  );
  let next = environment;
  if (pathFlavor.isAbsolute(resolved)) {
    const siblingDirectory = pathFlavor.dirname(resolved);
    const siblingNode = pathFlavor.join(
      siblingDirectory,
      platform === "win32" ? "node.exe" : "node",
    );
    if (isExecutable(siblingNode)) {
      next = appendDirectoryToPath(next, siblingDirectory, platform);
    }
  }
  return withNodeRuntimeOnPath(next, options.runtimeExecutable, platform);
}

export function readManagedPiEntrypoint(
  installRoot: string,
  allowSymlink = false,
): string | undefined {
  const marker = JSON.parse(
    fs.readFileSync(path.join(installRoot, "managed-install.json"), "utf8").trim(),
  ) as {
    kind?: unknown;
    schemaVersion?: unknown;
    layout?: unknown;
    entrypoint?: { type?: unknown; path?: unknown };
  };
  if (
    marker.kind === "pi-managed-install" &&
    marker.schemaVersion === 1 &&
    marker.layout === "releases-v1" &&
    (marker.entrypoint?.type === "script" ||
      (allowSymlink && marker.entrypoint?.type === "symlink")) &&
    typeof marker.entrypoint.path === "string" &&
    path.isAbsolute(marker.entrypoint.path)
  ) {
    const entry = path.resolve(marker.entrypoint.path);
    if (allowSymlink) {
      if (fs.lstatSync(entry).isSymbolicLink() !== (marker.entrypoint.type === "symlink"))
        return undefined;
      return fs.realpathSync(entry);
    }
    return entry;
  }
  return undefined;
}

function piManifest(directory: string): { bin?: unknown } | undefined {
  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(directory, "package.json"), "utf8")) as {
      name?: unknown;
      bin?: unknown;
    };
    return manifest.name === PI_PACKAGE_NAME ? manifest : undefined;
  } catch {
    return undefined;
  }
}

// Recognize a managed shell script even if the installation lost its marker.
function isManagedShellLauncher(executable: string): boolean {
  if (path.basename(executable) !== "pi" || fs.statSync(executable).size > 64 * 1024) return false;
  const source = fs.readFileSync(executable, "utf8");
  return (
    source.startsWith("#!/bin/sh") &&
    source.includes("pi_current_file=$pi_agent_dir/install/current-version") &&
    source.includes("pi_release_dir=$pi_agent_dir/install/releases/$pi_current_version") &&
    source.includes("pi_release_bin=$pi_release_dir/node_modules/.bin/pi") &&
    source.includes('exec "$pi_release_bin" "$@"')
  );
}

function managedPiPackage(
  executable: string,
  installRoot: string,
  shell: boolean,
): string | undefined {
  try {
    const bin = path.dirname(executable);
    const entry = readManagedPiEntrypoint(installRoot, shell);
    if (!entry) return undefined;
    if (shell) {
      if (path.relative(entry, executable) !== "") return undefined;
    } else {
      // On Windows the installer records pi.cmd for all three sibling wrappers.
      if (
        (path.relative(entry, executable) !== "" &&
          path.relative(entry, path.join(bin, "pi.cmd")) !== "") ||
        !fs.statSync(path.join(bin, "pi-launcher.js")).isFile() ||
        !fs.readFileSync(executable, "utf8").includes("pi-launcher.js")
      ) {
        return undefined;
      }
    }

    const current = fs.readFileSync(path.join(installRoot, "current-version"), "utf8");
    const version = shell ? current.replace(/\n$/u, "") : current.trim();
    if (version === "." || version === ".." || !/^[0-9A-Za-z._+-]+$/u.test(version)) {
      return undefined;
    }
    const pkg = path.join(installRoot, "releases", version, PI_PACKAGE_PATH);
    if (path.relative(pkg, fs.realpathSync(pkg)) !== "" || !findPiCliEntry(pkg)) return undefined;
    return pkg;
  } catch {
    return undefined;
  }
}

/** Find the package backing the executable selected by the Pi Harness resolver. */
export function findPiPackageDirectory(executable: string): string | undefined {
  // An unresolved bare command must never become a package lookup in the Host's cwd.
  if (!path.isAbsolute(executable)) return undefined;
  try {
    executable = fs.realpathSync(executable);
    if (!fs.statSync(executable).isFile()) return undefined;
  } catch {
    return undefined;
  }
  let directory = path.dirname(executable);
  if (
    path.basename(directory) === "bin" &&
    /^pi(?:\.cmd|\.ps1)?$/iu.test(path.basename(executable))
  ) {
    const installRoot = path.join(path.dirname(directory), "install");
    let shell: boolean;
    try {
      shell = isManagedShellLauncher(executable);
    } catch {
      return undefined;
    }
    if (
      shell ||
      fs.existsSync(path.join(directory, "pi-launcher.js")) ||
      fs.existsSync(path.join(installRoot, "managed-install.json"))
    ) {
      // A broken managed installation must not fall back to an unrelated ancestor package.
      return managedPiPackage(executable, installRoot, shell);
    }
  }
  while (true) {
    for (const candidate of [directory, path.join(directory, PI_PACKAGE_PATH)]) {
      if (piManifest(candidate)) return candidate;
    }
    const parent = path.dirname(directory);
    if (parent === directory) return undefined;
    directory = parent;
  }
}

/** Resolve Pi's declared JavaScript CLI entry instead of trying to execute a Windows .cmd shim via Node. */
export function findPiCliEntry(packageDirectory: string): string | undefined {
  try {
    const bin = piManifest(packageDirectory)?.bin;
    const entry =
      typeof bin === "string"
        ? bin
        : typeof bin === "object" && bin !== null && "pi" in bin
          ? bin.pi
          : undefined;
    if (typeof entry !== "string" || !entry.trim()) return undefined;
    const resolved = path.resolve(packageDirectory, entry);
    const relative = path.relative(packageDirectory, resolved);
    if (
      relative === ".." ||
      relative.startsWith(`..${path.sep}`) ||
      path.isAbsolute(relative) ||
      !fs.statSync(resolved).isFile()
    ) {
      return undefined;
    }
    return resolved;
  } catch {
    return undefined;
  }
}

function isFilesystemRoot(cwd: string): boolean {
  const resolved = path.resolve(cwd);
  return resolved === path.parse(resolved).root;
}

export type PiInspectDirectoryStats = Pick<fs.Stats, "isDirectory" | "isSymbolicLink"> & {
  readonly uid: number;
  readonly mode: number;
};

export interface PiInspectTrustOptions {
  platform?: NodeJS.Platform;
  currentUid?: number;
  lstatSync?: (directory: string) => PiInspectDirectoryStats;
  realpathSync?: (directory: string) => string;
}

function trustCurrentUid(
  platform: NodeJS.Platform,
  options?: PiInspectTrustOptions,
): number | undefined {
  if (platform === "win32") return undefined;
  if (options?.currentUid !== undefined) return options.currentUid;
  return typeof process.getuid === "function" ? process.getuid() : undefined;
}

function trustLstat(
  options?: PiInspectTrustOptions,
): (directory: string) => PiInspectDirectoryStats {
  return options?.lstatSync ?? ((directory) => fs.lstatSync(directory));
}

function trustRealpath(options?: PiInspectTrustOptions): (directory: string) => string {
  return options?.realpathSync ?? ((directory) => fs.realpathSync(directory));
}

export function isTrustedPiInspectAncestor(
  stats: Pick<PiInspectDirectoryStats, "isDirectory" | "isSymbolicLink" | "uid" | "mode">,
  currentUid: number | undefined,
): boolean {
  if (!stats.isDirectory() || stats.isSymbolicLink()) return false;
  if (currentUid !== undefined) {
    if ((stats.mode & 0o022) !== 0 && (stats.mode & 0o1000) === 0) return false;
    if (stats.uid !== currentUid && stats.uid !== 0) return false;
  }
  return true;
}

function isTrustedPrivateDirectoryStats(
  stats: PiInspectDirectoryStats,
  currentUid: number | undefined,
): boolean {
  if (stats.isSymbolicLink() || !stats.isDirectory()) return false;
  if (currentUid !== undefined) {
    if (stats.uid !== currentUid) return false;
    if ((stats.mode & 0o077) !== 0) return false;
  }
  return true;
}

function trustedParentChain(
  parentInput: string,
  options?: PiInspectTrustOptions,
): string | undefined {
  const platform = options?.platform ?? process.platform;
  const currentUid = trustCurrentUid(platform, options);
  const lstat = trustLstat(options);
  const realpath = trustRealpath(options);
  const parent = path.resolve(parentInput);
  try {
    const stats = lstat(parent);
    if (stats.isSymbolicLink() || !stats.isDirectory()) return undefined;
    if (currentUid !== undefined) {
      if (stats.uid !== currentUid) return undefined;
      if ((stats.mode & 0o022) !== 0) return undefined;
    }
    const real = realpath(parent);
    let current = real;
    while (true) {
      const ancestor = lstat(current);
      if (!isTrustedPiInspectAncestor(ancestor, currentUid)) return undefined;
      const next = path.dirname(current);
      if (next === current) break;
      current = next;
    }
    return real;
  } catch {
    return undefined;
  }
}

export function isTrustedPiInspectDirectory(
  directory: string,
  options?: PiInspectTrustOptions,
): boolean {
  const platform = options?.platform ?? process.platform;
  const currentUid = trustCurrentUid(platform, options);
  const lstat = trustLstat(options);
  try {
    const resolved = path.resolve(directory);
    if (!isTrustedPrivateDirectoryStats(lstat(resolved), currentUid)) return false;
    return trustedParentChain(path.dirname(resolved), options) !== undefined;
  } catch {
    return false;
  }
}

const PI_INSPECT_HOST_DIRECTORY = "pi-inspect-cwd";

function hostDataDirectories(environment: NodeJS.ProcessEnv): string[] {
  const explicit = environment.CODEXHOST_DATA_DIR?.trim();
  const home = environment.USERPROFILE || environment.HOME || homedir();
  const candidates = [
    explicit ? path.resolve(explicit) : undefined,
    path.resolve(home, ".codexhost"),
  ];
  return [
    ...new Set(candidates.filter((candidate): candidate is string => candidate !== undefined)),
  ];
}

function trustedParentDirectory(candidate: string): string | undefined {
  const parent = path.resolve(candidate);
  try {
    try {
      fs.lstatSync(parent);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") return undefined;
      fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
    }
    return trustedParentChain(parent);
  } catch {
    return undefined;
  }
}

function verifiedPrivateDirectory(directory: string): string | undefined {
  try {
    const currentUid = trustCurrentUid(process.platform);
    return isTrustedPrivateDirectoryStats(fs.lstatSync(directory), currentUid)
      ? directory
      : undefined;
  } catch {
    return undefined;
  }
}

function createPrivateSubdirectory(parent: string): string | undefined {
  const stable = path.join(parent, PI_INSPECT_HOST_DIRECTORY);
  try {
    try {
      fs.lstatSync(stable);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") return undefined;
      fs.mkdirSync(stable, { mode: 0o700 });
    }
    const verified = verifiedPrivateDirectory(stable);
    if (verified) return verified;
    const fresh = fs.mkdtempSync(path.join(parent, "pi-inspect-"));
    if (process.platform !== "win32") fs.chmodSync(fresh, 0o700);
    return verifiedPrivateDirectory(fresh);
  } catch {
    return undefined;
  }
}

function privateInspectDirectory(environment: NodeJS.ProcessEnv): string {
  for (const candidate of hostDataDirectories(environment)) {
    const parent = trustedParentDirectory(candidate);
    if (parent === undefined) continue;
    const directory = createPrivateSubdirectory(parent);
    if (directory !== undefined) return directory;
  }
  throw new Error("Pi Host private inspect directory is unavailable");
}

export function resolvePiInspectCwd(
  inputCwd: string | undefined,
  environment: NodeJS.ProcessEnv = process.env,
): string {
  if (typeof inputCwd === "string" && inputCwd.length > 0 && !isFilesystemRoot(inputCwd)) {
    return path.resolve(inputCwd);
  }
  return privateInspectDirectory(environment);
}
