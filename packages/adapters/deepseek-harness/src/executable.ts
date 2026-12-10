import { spawnSync, type ChildProcess } from "node:child_process";
import { readFileSync, readlinkSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import {
  installationVersion,
  isExecutableFile,
  resolveHarnessExecutable,
  VERSION_MANAGER_ROOTS,
  withNodeRuntimeOnPath,
} from "@codexhost/harness-discovery";

const WINDOWS_DESKTOP_UNINSTALL_KEY =
  "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\1bf39983-50d0-5fe0-9ef4-cece76f67c5e";
const WINDOWS_REGISTRY_QUERY_TIMEOUT_MS = 2_000;
const WINDOWS_DESKTOP_CLI_RELATIVE_PATH = [
  "resources",
  "runtime",
  "cli",
  "bin",
  "dsh.cmd",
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

function parseWindowsRegistryStringValue(stdout: string, valueName: string): string | undefined {
  const pattern = new RegExp(String.raw`^\s*${valueName}\s+REG_(?:EXPAND_)?SZ\s+(.+?)\s*$`, "iu");
  for (const line of stdout.split(/\r?\n/u)) {
    const match = pattern.exec(line);
    const raw = match?.[1]?.trim();
    if (!raw) continue;
    const value =
      raw.length >= 2 && raw.startsWith('"') && raw.endsWith('"') ? raw.slice(1, -1).trim() : raw;
    if (value && /^[A-Za-z]:[\\/]/u.test(value)) return value;
  }
  return undefined;
}

function readWindowsDesktopInstallLocation(environment: NodeJS.ProcessEnv): string | undefined {
  const cmdPath = resolveWindowsSystem32Executable(environment, "cmd.exe");
  const chcpPath = resolveWindowsSystem32Executable(environment, "chcp.com");
  const regPath = resolveWindowsSystem32Executable(environment, "reg.exe");
  if (!cmdPath || !chcpPath || !regPath) return undefined;
  // Switch the hidden child console to UTF-8 (CP 65001) before running reg.exe
  // so non-ASCII install paths (e.g. Chinese user directories) decode reliably
  // regardless of the system OEM codepage.
  const commandLine = `${quoteWindowsCmdArgument(chcpPath)} 65001>nul && ${quoteWindowsCmdArgument(regPath)} query ${quoteWindowsCmdArgument(WINDOWS_DESKTOP_UNINSTALL_KEY)} /v InstallLocation`;
  const result = spawnSync(cmdPath, ["/d", "/v:off", "/s", "/c", `"${commandLine}"`], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
    windowsHide: true,
    windowsVerbatimArguments: true,
    timeout: WINDOWS_REGISTRY_QUERY_TIMEOUT_MS,
  });
  if (
    !result ||
    result.error ||
    result.signal ||
    result.status !== 0 ||
    typeof result.stdout !== "string"
  ) {
    return undefined;
  }
  return parseWindowsRegistryStringValue(result.stdout, "InstallLocation");
}

function resolveDeepSeekDesktopCommand(
  environment: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): string | undefined {
  if (platform === "win32") {
    const candidates: string[] = [];
    const installLocation = readWindowsDesktopInstallLocation(environment);
    if (installLocation) {
      candidates.push(path.win32.join(installLocation, ...WINDOWS_DESKTOP_CLI_RELATIVE_PATH));
    }
    const localAppData = environmentValue(environment, "LOCALAPPDATA");
    if (localAppData && /^[A-Za-z]:[\\/]/u.test(localAppData)) {
      const defaultCandidate = path.win32.join(
        localAppData,
        "Programs",
        "DeepSeek Harness",
        ...WINDOWS_DESKTOP_CLI_RELATIVE_PATH,
      );
      if (!candidates.some((entry) => entry.toLowerCase() === defaultCandidate.toLowerCase())) {
        candidates.push(defaultCandidate);
      }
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

export interface DeepSeekCommandInvocation {
  command: string;
  arguments: string[];
  kind: "configured" | "dsh" | "npx";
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
  const dataDirectory =
    environment.CODEXHOST_DATA_DIR ??
    path.join(environment.HOME ?? environment.USERPROFILE ?? homedir(), ".codexhost");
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
  if (configured) {
    const command = resolveHarnessExecutable(
      { id: "deepseek-harness", command: "dsh" },
      { command: configured, environment },
    )?.executable;
    return command ? { command, arguments: [], kind: "configured" } : null;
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
        windows: [VERSION_MANAGER_ROOTS],
      },
    },
    { environment },
  )?.executable;
  if (dsh) return { command: dsh, arguments: [], kind: "dsh" };
  const desktop = resolveDeepSeekDesktopCommand(environment, process.platform);
  if (desktop) return { command: desktop, arguments: [], kind: "dsh" };
  const npx = resolveHarnessExecutable(
    { id: "deepseek-harness", command: process.platform === "win32" ? "npx.cmd" : "npx" },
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
        stdio: "ignore",
        windowsHide: true,
        timeout: timeoutMs,
      },
    );
    if (result.error) throw result.error;
    if (result.signal) {
      throw new Error(`Windows taskkill terminated with signal ${result.signal}`);
    }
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
