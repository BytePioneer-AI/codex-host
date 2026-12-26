import { execFile } from "node:child_process";
import { readFileSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, resolve } from "node:path";
import {
  environmentValue,
  harnessCandidates,
  isExecutableFile,
  LAUNCHER_EXECUTABLE_ENV,
  targetPath,
  runInstallationCommand,
  versionFromOutput,
  newerInstallationVersion,
  npmInstallation,
  VERSION_MANAGER_ROOTS,
  type HarnessDiscoverySpec,
} from "@codexhost/harness-discovery";
import {
  OFFICIAL_CODEX_MINIMUM_VERSION,
  OFFICIAL_CODEX_NPM_PACKAGE,
  type CodexEngineInstallChannel,
  type CodexEngineSource,
  type CodexRejectedCandidate,
} from "@codexhost/shared-contracts";

/**
 * Windows npm installs launch Codex through a `.cmd` shim, which cannot spawn
 * the long-lived app-server directly (Node rejects `.cmd` without a shell).
 * The native binary lives inside the npm package: newer releases ship one
 * platform package per architecture, older ones bundled every binary in `bin`.
 */
const WINDOWS_NPM_CODEX_PACKAGES: ReadonlyArray<readonly [name: string, target: string]> = [
  ["@openai/codex-win32-x64", "x86_64-pc-windows-msvc"],
  ["@openai/codex-win32-arm64", "aarch64-pc-windows-msvc"],
];

function nativeWindowsNpmCodex(
  shimDirectory: string,
  isExecutable: (candidate: string) => boolean,
): string | undefined {
  const pathFlavor = targetPath("win32");
  const modulesDirectory = pathFlavor.join(shimDirectory, "node_modules");
  const dependencyDirectories = [
    pathFlavor.join(modulesDirectory, "@openai", "codex", "node_modules"),
    modulesDirectory,
  ];
  for (const [name, target] of WINDOWS_NPM_CODEX_PACKAGES) {
    for (const directory of dependencyDirectories) {
      const native = pathFlavor.join(
        directory,
        ...name.split("/"),
        "vendor",
        target,
        "bin",
        "codex.exe",
      );
      if (isExecutable(native)) return native;
    }
  }
  for (const [, target] of WINDOWS_NPM_CODEX_PACKAGES) {
    const bundled = pathFlavor.join(
      shimDirectory,
      "node_modules",
      "@openai",
      "codex",
      "bin",
      `codex-${target}.exe`,
    );
    if (isExecutable(bundled)) return bundled;
  }
  return undefined;
}

const CODEX_DISCOVERY_SPEC: HarnessDiscoverySpec = {
  id: "codex",
  command: "codex",
  installRoots: {
    posix: [
      "~/.npm-global/bin",
      "~/.local/bin",
      VERSION_MANAGER_ROOTS,
      "/opt/homebrew/bin",
      "/usr/local/bin",
    ],
    windows: ["${APPDATA}/npm", "~/.local/bin", VERSION_MANAGER_ROOTS],
  },
  // Prefer the npm package's native codex.exe over the .cmd shim beside it:
  // the shim cannot start the app-server without a shell.
  runnableCandidate: (candidate, { platform, isExecutable }) => {
    const pathFlavor = targetPath(platform);
    if (platform !== "win32") return candidate;
    if (!/^codex\.(?:cmd|bat)$/iu.test(pathFlavor.basename(candidate))) return candidate;
    return nativeWindowsNpmCodex(pathFlavor.dirname(candidate), isExecutable);
  },
};

export { CODEX_DISCOVERY_SPEC };

function canonical(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

function normalizedPosixPath(value: string): string {
  return value.replaceAll("\\", "/").toLowerCase();
}

/** True when the executable resides inside a Codex Desktop / ChatGPT app bundle or cache. */
export function isCodexDesktopPath(command: string): boolean {
  if (!command) return false;
  for (const candidate of [command, canonical(command)]) {
    const normalized = normalizedPosixPath(candidate);
    if (
      /\.app\/contents\/(?:resources|macos)\//u.test(normalized) ||
      /\/windowsapps\/openai\.codex/u.test(normalized) ||
      /\/openai\/codex\/bin\//u.test(normalized) ||
      /\/codex\/resources\/codex\.exe$/u.test(normalized)
    ) {
      return true;
    }
  }
  return false;
}

/** True when the executable belongs to a Homebrew formula or cask (excluding Homebrew-managed npm). */
export function isHomebrewCodexPath(command: string): boolean {
  if (!command) return false;
  for (const candidate of [command, canonical(command)]) {
    const normalized = normalizedPosixPath(candidate);
    if (
      /\/(?:caskroom|cellar)\/codex(?:[-@/]|\/|$)/u.test(normalized) ||
      /\/homebrew\/(?:caskroom|cellar)\//u.test(normalized) ||
      /\/\.?linuxbrew\/(?:caskroom|cellar)\//u.test(normalized) ||
      normalized === "/opt/homebrew/bin/codex"
    ) {
      return true;
    }
  }
  return false;
}

export type NpmCodexInstallation = Awaited<ReturnType<typeof npmInstallation>>;

/**
 * Resolve the npm package metadata owning a Codex CLI executable.
 * On Windows, the runnable native `.exe` lives inside `@openai/codex`, while
 * `npmInstallation` verifies the prefix-level `codex.cmd` shim.
 */
export async function inspectNpmCodexInstallation(
  executablePath: string,
  environment: NodeJS.ProcessEnv,
  rawCandidatePath?: string | null,
): Promise<NpmCodexInstallation> {
  const targets = [
    ...(rawCandidatePath && rawCandidatePath !== executablePath ? [rawCandidatePath] : []),
    executablePath,
  ];
  if (process.platform === "win32") {
    const normalized = executablePath.replaceAll("\\", "/");
    const marker = "/node_modules/@openai/codex/";
    const index = normalized.toLowerCase().indexOf(marker);
    if (index > 0) {
      const prefix = executablePath.slice(0, index);
      const shim = targetPath("win32").join(prefix, "codex.cmd");
      if (!targets.includes(shim)) targets.unshift(shim);
    }
  }
  for (const target of targets) {
    try {
      const found = await npmInstallation(target, [OFFICIAL_CODEX_NPM_PACKAGE], environment);
      if (found) return found;
    } catch {
      continue;
    }
  }
  return null;
}

function isDesktopProxy(command: string, environment: NodeJS.ProcessEnv): boolean {
  const canonicalCommand = canonical(command);
  const proxyName = /codexhost|(?:^|[-_.])shim(?:[-_.]|$)/iu;
  if ([command, canonicalCommand].some((path) => proxyName.test(basename(path)))) return true;
  const routed = environment.CODEX_CLI_PATH;
  if (typeof routed === "string" && routed !== "" && canonical(routed) === canonicalCommand)
    return true;
  for (const candidate of [command, canonicalCommand]) {
    if (basename(candidate) !== "codex" || basename(dirname(candidate)) !== "bin") continue;
    try {
      const manifest = JSON.parse(
        readFileSync(resolve(dirname(candidate), "..", "manifest.json"), "utf8"),
      ) as { format?: unknown; wrapperPath?: unknown } | null;
      if (
        manifest?.format === 1 &&
        typeof manifest.wrapperPath === "string" &&
        canonical(manifest.wrapperPath) === canonicalCommand
      )
        return true;
    } catch {
      continue;
    }
  }
  return false;
}

export interface OfficialCodexDiscovery {
  readonly executablePath: string | null;
  readonly rawCandidatePath: string | null;
  readonly version: string | null;
  readonly source: CodexEngineSource;
  readonly installChannel: CodexEngineInstallChannel;
  readonly rejectedCandidate: CodexRejectedCandidate | null;
  readonly canUpdateNpm: boolean;
}

export interface DiscoverOfficialCodexOptions {
  readonly fromDesktop?: boolean;
  /** Verify an explicitly supplied executable exists before trusting it (for status/refresh). */
  readonly verifyExplicitExecutable?: boolean;
  /** Rediscover Codex Desktop's bundled CLI via the native launcher when needed. */
  readonly discoverDesktop?: (environment: NodeJS.ProcessEnv) => Promise<string | null>;
  readonly readVersion?: (
    command: string,
    environment: NodeJS.ProcessEnv,
  ) => Promise<string | null>;
  readonly inspectNpm?: typeof inspectNpmCodexInstallation;
}

const LAUNCHER_INSPECT_TIMEOUT_MS = 10_000;
const LAUNCHER_INSPECT_MAX_BUFFER_BYTES = 1024 * 1024;

export interface DesktopInspectExecutable {
  readonly executablePath: string;
  readonly authoritative: boolean;
}

export function parseDesktopCodexExecutableFromInspect(
  stdout: string,
  platform: NodeJS.Platform = process.platform,
): DesktopInspectExecutable | null {
  try {
    const parsed = JSON.parse(stdout) as {
      schemaVersion?: unknown;
      desktop?: {
        platform?: unknown;
        installRoot?: unknown;
        executableCodexCli?: unknown;
      } | null;
    } | null;
    if (parsed?.schemaVersion !== 1 || !parsed.desktop || typeof parsed.desktop !== "object") {
      return null;
    }
    const pathFlavor = targetPath(platform);
    if (typeof parsed.desktop.executableCodexCli === "string") {
      const candidate = parsed.desktop.executableCodexCli.trim();
      if (candidate && pathFlavor.isAbsolute(candidate)) {
        return { executablePath: candidate, authoritative: true };
      }
      return null;
    }
    // Compatibility fallback for older launchers that emit installRoot without executableCodexCli.
    if (typeof parsed.desktop.installRoot !== "string") return null;
    const installRoot = parsed.desktop.installRoot.trim();
    if (!installRoot || !pathFlavor.isAbsolute(installRoot)) return null;
    if (parsed.desktop.platform === "windows" && platform === "win32") {
      return {
        executablePath: pathFlavor.join(installRoot, "app", "resources", "codex.exe"),
        authoritative: false,
      };
    }
    if (parsed.desktop.platform === "macos" && platform === "darwin") {
      return {
        executablePath: pathFlavor.join(installRoot, "Contents", "Resources", "codex"),
        authoritative: false,
      };
    }
    return null;
  } catch {
    return null;
  }
}

async function defaultDiscoverDesktopCodexExecutable(
  environment: NodeJS.ProcessEnv,
): Promise<DesktopInspectExecutable | null> {
  const platform = process.platform;
  const launcher = environmentValue(environment, LAUNCHER_EXECUTABLE_ENV)?.trim();
  if (!launcher || !isAbsolute(launcher) || !isExecutableFile(launcher, platform)) {
    return null;
  }
  return new Promise((resolveResult) => {
    execFile(
      launcher,
      ["inspect", "--json"],
      {
        env: environment,
        timeout: LAUNCHER_INSPECT_TIMEOUT_MS,
        windowsHide: true,
        maxBuffer: LAUNCHER_INSPECT_MAX_BUFFER_BYTES,
      },
      (error, stdout) => {
        if (error) {
          resolveResult(null);
          return;
        }
        resolveResult(parseDesktopCodexExecutableFromInspect(stdout, platform));
      },
    );
  });
}

async function defaultReadCodexVersion(
  command: string,
  environment: NodeJS.ProcessEnv,
): Promise<string | null> {
  try {
    const output = await runInstallationCommand(command, ["--version"], environment);
    return versionFromOutput(output);
  } catch {
    return null;
  }
}

async function classifyCodexInstallation(
  command: string,
  environment: NodeJS.ProcessEnv,
  options: {
    fromDesktop?: boolean;
    rawCandidatePath?: string | null;
    inspectNpm: typeof inspectNpmCodexInstallation;
  },
): Promise<{
  source: CodexEngineSource;
  installChannel: CodexEngineInstallChannel;
  canUpdateNpm: boolean;
}> {
  if (isCodexDesktopPath(command) || options.fromDesktop === true) {
    return { source: "desktop", installChannel: "desktop", canUpdateNpm: false };
  }
  const npmInfo = await options.inspectNpm(command, environment, options.rawCandidatePath);
  if (npmInfo) {
    return { source: "cli", installChannel: "npm", canUpdateNpm: npmInfo.canUpdate };
  }
  if (isHomebrewCodexPath(command)) {
    return { source: "cli", installChannel: "homebrew", canUpdateNpm: false };
  }
  return { source: "cli", installChannel: "other", canUpdateNpm: false };
}

/**
 * Structured discovery for official Codex: distinguishes Desktop-bundled binaries
 * from standalone CLI installations, identifies install channel (`npm` / `homebrew` / `other`),
 * and records candidates rejected for being older than {@link OFFICIAL_CODEX_MINIMUM_VERSION}.
 */
export async function discoverOfficialCodexExecutable(
  stockCodexPath: string,
  environment: NodeJS.ProcessEnv,
  options: DiscoverOfficialCodexOptions = {},
): Promise<OfficialCodexDiscovery> {
  const platform = process.platform;
  const isExecutable = (candidate: string) => isExecutableFile(candidate, platform);
  const readVersion = options.readVersion ?? defaultReadCodexVersion;
  const inspectNpm = options.inspectNpm ?? inspectNpmCodexInstallation;
  let rejected:
    | {
        candidate: CodexRejectedCandidate;
        installChannel: CodexEngineInstallChannel;
        canUpdateNpm: boolean;
        rawCandidatePath: string | null;
      }
    | undefined;

  if (stockCodexPath && !isDesktopProxy(stockCodexPath, environment)) {
    const exists = isExecutable(stockCodexPath);
    if (!options.verifyExplicitExecutable || exists) {
      const desktopBinary = isCodexDesktopPath(stockCodexPath) || options.fromDesktop === true;
      const version = exists ? await readVersion(stockCodexPath, environment) : null;
      const classified = await classifyCodexInstallation(stockCodexPath, environment, {
        fromDesktop: desktopBinary,
        inspectNpm,
      });
      if (
        !desktopBinary &&
        version !== null &&
        newerInstallationVersion(version, OFFICIAL_CODEX_MINIMUM_VERSION)
      ) {
        rejected = {
          candidate: { executablePath: stockCodexPath, version, reason: "outdated" },
          installChannel: classified.installChannel,
          canUpdateNpm: classified.canUpdateNpm,
          rawCandidatePath: null,
        };
      } else {
        return {
          executablePath: stockCodexPath,
          rawCandidatePath: null,
          version,
          source: classified.source,
          installChannel: classified.installChannel,
          rejectedCandidate: null,
          canUpdateNpm: classified.canUpdateNpm,
        };
      }
    }
  }

  const desktopDiscovered = options.discoverDesktop
    ? await options
        .discoverDesktop(environment)
        .then((candidate) =>
          candidate ? { executablePath: candidate, authoritative: true } : null,
        )
    : await defaultDiscoverDesktopCodexExecutable(environment);
  if (
    desktopDiscovered &&
    !isDesktopProxy(desktopDiscovered.executablePath, environment) &&
    isExecutable(desktopDiscovered.executablePath)
  ) {
    const version = await readVersion(desktopDiscovered.executablePath, environment);
    if (desktopDiscovered.authoritative || version !== null) {
      return {
        executablePath: desktopDiscovered.executablePath,
        rawCandidatePath: null,
        version,
        source: "desktop",
        installChannel: "desktop",
        rejectedCandidate: rejected?.candidate ?? null,
        canUpdateNpm: false,
      };
    }
  }

  const runnable = CODEX_DISCOVERY_SPEC.runnableCandidate ?? ((candidate: string) => candidate);
  const seen = new Set<string>();
  for (const { candidate } of harnessCandidates(CODEX_DISCOVERY_SPEC, { environment })) {
    const executable = runnable(candidate, { platform, isExecutable });
    if (executable === undefined) continue;
    const command = resolve(executable);
    if (seen.has(command)) continue;
    seen.add(command);
    if (!isExecutable(command) || isDesktopProxy(command, environment)) continue;
    const version = await readVersion(command, environment);
    if (version === null) continue;
    const classified = await classifyCodexInstallation(command, environment, {
      rawCandidatePath: candidate,
      inspectNpm,
    });
    if (newerInstallationVersion(version, OFFICIAL_CODEX_MINIMUM_VERSION)) {
      rejected ??= {
        candidate: { executablePath: command, version, reason: "outdated" },
        installChannel: classified.installChannel,
        canUpdateNpm: classified.canUpdateNpm,
        rawCandidatePath: candidate,
      };
      continue;
    }
    return {
      executablePath: command,
      rawCandidatePath: candidate,
      version,
      source: classified.source,
      installChannel: classified.installChannel,
      rejectedCandidate: rejected?.candidate ?? null,
      canUpdateNpm: classified.canUpdateNpm,
    };
  }

  if (rejected) {
    return {
      executablePath: null,
      rawCandidatePath: rejected.rawCandidatePath,
      version: rejected.candidate.version ?? null,
      source: "cli",
      installChannel: rejected.installChannel,
      rejectedCandidate: rejected.candidate,
      canUpdateNpm: rejected.canUpdateNpm,
    };
  }

  return {
    executablePath: null,
    rawCandidatePath: null,
    version: null,
    source: "none",
    installChannel: "none",
    rejectedCandidate: null,
    canUpdateNpm: false,
  };
}

/** Prefer an explicit Desktop path, then rediscover Codex Desktop via the native launcher before falling back to PATH. */
export async function resolveOfficialCodexExecutable(
  stockCodexPath: string,
  environment: NodeJS.ProcessEnv,
): Promise<string | undefined> {
  if (stockCodexPath)
    return isDesktopProxy(stockCodexPath, environment) ? undefined : stockCodexPath;
  const discovery = await discoverOfficialCodexExecutable("", environment);
  return discovery.executablePath ?? undefined;
}
