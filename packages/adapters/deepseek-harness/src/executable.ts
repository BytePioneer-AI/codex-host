import { spawnSync, type ChildProcess } from "node:child_process";
import { readFileSync, readlinkSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import {
  installationVersion,
  isExecutableFile,
  resolveHarnessExecutable,
  VERSION_MANAGER_ROOTS,
  withNodeRuntimeOnPath,
} from "@codexhost/harness-discovery";

const WINDOWS_DESKTOP_UNINSTALL_GUID = "1bf39983-50d0-5fe0-9ef4-cece76f67c5e";
const WINDOWS_REGISTRY_QUERY_TIMEOUT_MS = 2_000;
const WINDOWS_DESKTOP_CLI_RELATIVE_PATH = [
  "resources",
  "runtime",
  "cli",
  "bin",
  "dsh.cmd",
] as const;
const WINDOWS_DESKTOP_REGISTRY_QUERIES = [
  {
    key: "HKCU\\Software\\DeepSeekHarness\\Command",
    header: "HKEY_CURRENT_USER\\Software\\DeepSeekHarness\\Command",
    valueName: "Directory",
    relativePath: ["dsh.cmd"] as readonly string[],
  },
  {
    key: `HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\${WINDOWS_DESKTOP_UNINSTALL_GUID}`,
    header: `HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\${WINDOWS_DESKTOP_UNINSTALL_GUID}`,
    valueName: "InstallLocation",
    relativePath: WINDOWS_DESKTOP_CLI_RELATIVE_PATH,
  },
  {
    key: `HKLM\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\${WINDOWS_DESKTOP_UNINSTALL_GUID}`,
    header: `HKEY_LOCAL_MACHINE\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\${WINDOWS_DESKTOP_UNINSTALL_GUID}`,
    valueName: "InstallLocation",
    relativePath: WINDOWS_DESKTOP_CLI_RELATIVE_PATH,
  },
  {
    key: `HKLM\\Software\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\${WINDOWS_DESKTOP_UNINSTALL_GUID}`,
    header: `HKEY_LOCAL_MACHINE\\Software\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\${WINDOWS_DESKTOP_UNINSTALL_GUID}`,
    valueName: "InstallLocation",
    relativePath: WINDOWS_DESKTOP_CLI_RELATIVE_PATH,
  },
] as const;
const MACOS_DESKTOP_APP_NAME = "DeepSeek Harness.app";
const MACOS_DESKTOP_CLI_RELATIVE_PATH = [
  "Contents",
  "Resources",
  "runtime",
  "cli",
  "bin",
  "dsh",
] as const;
const LINUX_DESKTOP_CLI_RELATIVE_PATH = ["resources", "runtime", "cli", "bin", "dsh"] as const;
const MAX_SYMLINK_HOPS = 16;

function environmentValue(environment: NodeJS.ProcessEnv, name: string): string | undefined {
  return Object.entries(environment).find(([key]) => key.toLowerCase() === name.toLowerCase())?.[1];
}

function quoteWindowsCmdArgument(value: string): string {
  return `"${value.replaceAll('"', '""').replaceAll("%", '"^%"')}"`;
}

// For an argument the shim passes on: its program splits arguments by
// CommandLineToArgvW rules, where backslashes in front of a quote escape it.
function quoteWindowsProgramArgument(value: string): string {
  return `"${value
    .replace(/(\\*)"/gu, '$1$1""')
    .replace(/(\\*)%/gu, '$1$1"^%"')
    .replace(/(\\+)$/u, "$1$1")}"`;
}

function resolveWindowsSystem32Executable(
  environment: NodeJS.ProcessEnv,
  executable: string,
): string | undefined {
  const systemRoot =
    environmentValue(environment, "SystemRoot") ?? environmentValue(environment, "windir");
  if (!systemRoot || !/^[A-Za-z]:[\\/]/u.test(systemRoot) || /[\r\n\0]/u.test(systemRoot)) {
    return undefined;
  }
  return path.win32.join(systemRoot, "System32", executable);
}

function parseWindowsRegistryStringValue(line: string, valueName: string): string | undefined {
  const pattern = new RegExp(String.raw`^\s*${valueName}\s+REG_(?:EXPAND_)?SZ\s+(.+?)\s*$`, "iu");
  const match = pattern.exec(line);
  const raw = match?.[1]?.trim();
  if (!raw) return undefined;
  const value =
    raw.length >= 2 && raw.startsWith('"') && raw.endsWith('"') ? raw.slice(1, -1).trim() : raw;
  return value && /^[A-Za-z]:[\\/]/u.test(value) ? value : undefined;
}

function parseWindowsDesktopRegistryCandidates(stdout: string): string[] {
  const valuesByHeader = new Map<string, string>();
  let currentHeader: string | undefined;
  for (const line of stdout.split(/\r?\n/u)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (/^HKEY_[A-Z_]+\\/iu.test(trimmed)) {
      currentHeader = trimmed.toLowerCase();
      continue;
    }
    if (!currentHeader) continue;
    const query = WINDOWS_DESKTOP_REGISTRY_QUERIES.find(
      (entry) => entry.header.toLowerCase() === currentHeader,
    );
    if (!query || valuesByHeader.has(currentHeader)) continue;
    const parsed = parseWindowsRegistryStringValue(line, query.valueName);
    if (parsed) valuesByHeader.set(currentHeader, parsed);
  }
  const candidates: string[] = [];
  for (const query of WINDOWS_DESKTOP_REGISTRY_QUERIES) {
    const value = valuesByHeader.get(query.header.toLowerCase());
    if (value) {
      candidates.push(path.win32.join(value, ...query.relativePath));
    }
  }
  return candidates;
}

function readWindowsDesktopRegistryCandidates(environment: NodeJS.ProcessEnv): string[] {
  const cmdPath = resolveWindowsSystem32Executable(environment, "cmd.exe");
  const chcpPath = resolveWindowsSystem32Executable(environment, "chcp.com");
  const regPath = resolveWindowsSystem32Executable(environment, "reg.exe");
  if (!cmdPath || !chcpPath || !regPath) return [];
  // Switch the hidden child console to UTF-8 (CP 65001) once and query all
  // desktop registry locations in one bounded command so missing keys never
  // stack timeouts.
  const queries = WINDOWS_DESKTOP_REGISTRY_QUERIES.map(
    (entry) =>
      `${quoteWindowsCmdArgument(regPath)} query ${quoteWindowsCmdArgument(entry.key)} /v ${entry.valueName}`,
  ).join(" & ");
  const commandLine = `${quoteWindowsCmdArgument(chcpPath)} 65001>nul && (${queries})`;
  const result = spawnSync(cmdPath, ["/d", "/v:off", "/s", "/c", `"${commandLine}"`], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
    windowsHide: true,
    windowsVerbatimArguments: true,
    timeout: WINDOWS_REGISTRY_QUERY_TIMEOUT_MS,
  });
  if (!result || result.error || result.signal || typeof result.stdout !== "string") {
    return [];
  }
  return parseWindowsDesktopRegistryCandidates(result.stdout);
}

function appendUniqueWindowsCandidate(candidates: string[], candidate: string): void {
  if (!candidates.some((entry) => entry.toLowerCase() === candidate.toLowerCase())) {
    candidates.push(candidate);
  }
}

function resolveDeepSeekDesktopCommand(
  environment: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): string | undefined {
  if (platform === "win32") {
    const candidates: string[] = [];
    for (const candidate of readWindowsDesktopRegistryCandidates(environment)) {
      appendUniqueWindowsCandidate(candidates, candidate);
    }
    const localAppData = environmentValue(environment, "LOCALAPPDATA");
    if (localAppData && /^[A-Za-z]:[\\/]/u.test(localAppData)) {
      appendUniqueWindowsCandidate(
        candidates,
        path.win32.join(
          localAppData,
          "Programs",
          "DeepSeek Harness",
          ...WINDOWS_DESKTOP_CLI_RELATIVE_PATH,
        ),
      );
    }
    const programFiles = environmentValue(environment, "ProgramFiles");
    if (programFiles && /^[A-Za-z]:[\\/]/u.test(programFiles)) {
      appendUniqueWindowsCandidate(
        candidates,
        path.win32.join(programFiles, "DeepSeek Harness", ...WINDOWS_DESKTOP_CLI_RELATIVE_PATH),
      );
    }
    return candidates.find((candidate) => isExecutableFile(candidate, "win32"));
  }
  if (platform === "darwin") {
    const candidates = [
      path.posix.join("/Applications", MACOS_DESKTOP_APP_NAME, ...MACOS_DESKTOP_CLI_RELATIVE_PATH),
    ];
    const home = environmentValue(environment, "HOME") ?? homedir();
    if (home && path.posix.isAbsolute(home)) {
      const userCandidate = path.posix.join(
        home,
        "Applications",
        MACOS_DESKTOP_APP_NAME,
        ...MACOS_DESKTOP_CLI_RELATIVE_PATH,
      );
      if (!candidates.includes(userCandidate)) candidates.push(userCandidate);
    }
    return candidates.find((candidate) => isExecutableFile(candidate, "darwin"));
  }
  return undefined;
}

function isDirectoryPath(candidate: string): boolean {
  try {
    return statSync(candidate).isDirectory();
  } catch {
    return false;
  }
}

function resolveConfiguredDesktopDirectory(
  directory: string,
  platform: NodeJS.Platform,
): string | null {
  const candidate =
    platform === "darwin"
      ? path.posix.join(directory, ...MACOS_DESKTOP_CLI_RELATIVE_PATH)
      : platform === "win32"
        ? path.win32.join(directory, ...WINDOWS_DESKTOP_CLI_RELATIVE_PATH)
        : path.posix.join(directory, ...LINUX_DESKTOP_CLI_RELATIVE_PATH);
  return isExecutableFile(candidate, platform) ? candidate : null;
}

function resolveSymlinkTarget(command: string, platform: NodeJS.Platform): string {
  if (platform === "win32") return command;
  let current = command;
  for (let depth = 0; depth < MAX_SYMLINK_HOPS; depth += 1) {
    let target: string;
    try {
      target = readlinkSync(current);
    } catch {
      break;
    }
    current = path.posix.resolve(path.posix.dirname(current), target);
  }
  return current;
}

function isDeepSeekDesktopCliPath(command: string, platform: NodeJS.Platform): boolean {
  const resolved = resolveSymlinkTarget(command, platform);
  if (platform === "win32") {
    return /(?:^|\/)resources\/runtime\/cli\/bin\/dsh\.cmd$/iu.test(resolved.replaceAll("\\", "/"));
  }
  if (platform === "darwin") {
    return /(?:^|\/)Contents\/Resources\/runtime\/cli\/bin\/dsh$/iu.test(resolved);
  }
  return /(?:^|\/)resources\/runtime\/cli\/bin\/dsh$/u.test(resolved);
}

export interface DeepSeekCommandInvocation {
  command: string;
  arguments: string[];
  kind: "configured" | "dsh" | "npx";
  desktopBundle?: true;
}

function linkedNodeDirectory(command: string, platform: NodeJS.Platform): string | undefined {
  if (platform === "win32" || !path.posix.isAbsolute(command)) return undefined;
  try {
    const target = path.posix.resolve(path.posix.dirname(command), readlinkSync(command));
    const directory = path.posix.dirname(target);
    if (isExecutableFile(path.posix.join(directory, "node"), platform)) return directory;
  } catch {
    // Regular executables have no link target.
  }
  return undefined;
}

export function deepSeekEnvironment(
  command: string,
  environment: NodeJS.ProcessEnv,
  platform = process.platform,
): NodeJS.ProcessEnv {
  const pathFlavor = platform === "win32" ? path.win32 : path.posix;
  const key = Object.keys(environment).find((name) => name.toLowerCase() === "path") ?? "PATH";
  const directory = pathFlavor.dirname(command);
  const linkedDirectory = linkedNodeDirectory(command, platform);
  const directories = (environment[key] ?? "")
    .split(pathFlavor.delimiter)
    .filter((entry) => entry && entry !== linkedDirectory);
  const equal =
    platform === "win32" ? (value: string) => value.toLowerCase() : (value: string) => value;
  if (
    pathFlavor.isAbsolute(command) &&
    !directories.some((entry) => equal(entry) === equal(directory))
  ) {
    directories.unshift(directory);
  }
  if (linkedDirectory && linkedDirectory !== directory) directories.unshift(linkedDirectory);
  return withNodeRuntimeOnPath(
    { ...environment, [key]: directories.join(pathFlavor.delimiter) },
    process.execPath,
    platform,
  );
}

export function deepSeekNpxVersionFile(environment: NodeJS.ProcessEnv): string {
  const explicitDataDir = environment.CODEXHOST_DATA_DIR?.trim();
  const homeDirectory = environment.HOME?.trim() || environment.USERPROFILE?.trim() || homedir();
  const dataDirectory = explicitDataDir || path.join(homeDirectory, ".codexhost");
  return path.join(dataDirectory, "deepseek-npx-version");
}

function deepSeekNpxSpecifier(environment: NodeJS.ProcessEnv): string {
  try {
    const version = installationVersion(readFileSync(deepSeekNpxVersionFile(environment), "utf8"));
    return `@deepseek-ai/dsh@${version}`;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return "@deepseek-ai/dsh";
  }
}

export function resolveDeepSeekCommand(
  configured: string | undefined,
  environment: NodeJS.ProcessEnv,
): DeepSeekCommandInvocation | null {
  const platform = process.platform;
  const explicit = configured?.trim();
  if (explicit) {
    if (isDirectoryPath(explicit)) {
      const bundled = resolveConfiguredDesktopDirectory(explicit, platform);
      return bundled
        ? { command: bundled, arguments: [], kind: "configured", desktopBundle: true }
        : null;
    }
    const command = resolveHarnessExecutable(
      { id: "deepseek-harness", command: "dsh" },
      { command: explicit, environment },
    )?.executable;
    if (!command) return null;
    return {
      command,
      arguments: [],
      kind: "configured",
      ...(isDeepSeekDesktopCliPath(command, platform) ? { desktopBundle: true as const } : {}),
    };
  }
  const dsh = resolveHarnessExecutable(
    {
      id: "deepseek-harness",
      command: "dsh",
      installRoots: {
        posix: [
          VERSION_MANAGER_ROOTS,
          "~/.local/bin",
          "~/.npm-global/bin",
          "/opt/homebrew/bin",
          "/usr/local/bin",
        ],
        windows: [VERSION_MANAGER_ROOTS, "${APPDATA}/npm"],
      },
    },
    { environment },
  )?.executable;
  if (dsh) {
    return {
      command: dsh,
      arguments: [],
      kind: "dsh",
      ...(isDeepSeekDesktopCliPath(dsh, platform) ? { desktopBundle: true as const } : {}),
    };
  }
  const desktop = resolveDeepSeekDesktopCommand(environment, platform);
  if (desktop) return { command: desktop, arguments: [], kind: "dsh", desktopBundle: true };
  const npx = resolveHarnessExecutable(
    { id: "deepseek-harness", command: platform === "win32" ? "npx.cmd" : "npx" },
    { environment },
  )?.executable;
  return npx
    ? {
        command: npx,
        arguments: ["--offline", "--no-install", deepSeekNpxSpecifier(environment)],
        kind: "npx",
      }
    : null;
}

export function deepSeekProcessInvocation(
  command: string,
  arguments_: string[],
  environment: NodeJS.ProcessEnv,
  platform = process.platform,
): {
  command: string;
  arguments: string[];
  windowsVerbatimArguments: boolean;
} {
  const extension = path.win32.extname(command).toLowerCase();
  if (platform !== "win32" || ![".cmd", ".bat"].includes(extension)) {
    return { command, arguments: arguments_, windowsVerbatimArguments: false };
  }
  const commandLine = [
    quoteWindowsCmdArgument(command),
    ...arguments_.map(quoteWindowsProgramArgument),
  ].join(" ");
  return {
    command: environmentValue(environment, "ComSpec") ?? "cmd.exe",
    arguments: ["/d", "/v:off", "/s", "/c", `"${commandLine}"`],
    windowsVerbatimArguments: true,
  };
}

export function resolveWindowsTaskkillPath(environment: NodeJS.ProcessEnv): string {
  const taskkillPath = resolveWindowsSystem32Executable(environment, "taskkill.exe");
  if (!taskkillPath) {
    throw new Error("Windows SystemRoot is unavailable or invalid");
  }
  return taskkillPath;
}

// A helper may exit between taskkill /T enumerating and stopping it. Recover
// only when stdout confirms our root and every failed descendant is gone.
function confirmedWindowsTreeExit(root: number, stdout: Buffer, stderr: Buffer): boolean {
  if (!stdout?.length || !stderr?.length) return false;
  const stopped = new Set<number>();
  const record = (line: string, failed: boolean): boolean => {
    const pair = /^\D*?\bPID +(\d+)\b\D*?\bPID +(\d+)\b\D*$/u.exec(line);
    if (!pair) return false;
    const pid = Number(pair[1]);
    const parent = Number(pair[2]);
    if (pid <= 0 || pid > 0x7fffffff || stopped.has(pid)) return false;
    if (pid === root) {
      if (failed || parent !== process.pid) return false;
    } else if (!stopped.has(parent)) {
      return false;
    }
    if (failed) {
      try {
        process.kill(pid, 0);
        return false;
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code !== "ESRCH") return false;
      }
    }
    stopped.add(pid);
    return true;
  };
  // Read ASCII PID fields independent of the OEM code page. Walk child-first
  // reports backwards so each parent must already be accounted for.
  const successes = stdout.toString("latin1").trim().split(/\r?\n/u);
  if (!successes.reverse().every((line) => record(line, false))) return false;
  const errors = stderr.toString("latin1").split(/\r?\n/u).filter(Boolean);
  if (!errors.length || errors.length % 2 !== 0) return false;
  while (errors.length) {
    const reason = errors.pop();
    const line = errors.pop();
    if (!reason?.trim() || /\d|PID/u.test(reason) || !line || !record(line, true)) return false;
  }
  return stopped.has(root);
}

export function killDeepSeekProcessTree(
  child: ChildProcess,
  platform: NodeJS.Platform,
  timeoutMs: number,
): void {
  if (!child.pid) {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    return;
  }
  if (platform === "win32") {
    const result = spawnSync(
      resolveWindowsTaskkillPath(process.env),
      ["/pid", String(child.pid), "/t", "/f"],
      {
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
        timeout: timeoutMs,
      },
    );
    if (result.error) throw result.error;
    if (result.signal) {
      throw new Error(`Windows taskkill terminated with signal ${result.signal}`);
    }
    if (
      result.status === 128 &&
      child.exitCode === null &&
      child.signalCode === null &&
      confirmedWindowsTreeExit(child.pid, result.stdout, result.stderr)
    )
      return;
    if (result.status !== 0) {
      throw new Error(`Windows taskkill exited with status ${String(result.status)}`);
    }
    return;
  }
  try {
    process.kill(-child.pid, "SIGKILL");
  } catch (error) {
    if (typeof error !== "object" || error === null || Reflect.get(error, "code") !== "ESRCH") {
      throw error;
    }
  }
}
