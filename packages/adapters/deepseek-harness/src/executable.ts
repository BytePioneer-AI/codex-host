import { execFile, spawnSync, type ChildProcess } from "node:child_process";
import { readFileSync, readlinkSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { sanitizeDiagnosticTail } from "@codexhost/harness-adapter";
import {
  installationVersion,
  isExecutableFile,
  resolveHarnessExecutable,
  VERSION_MANAGER_ROOTS,
  withNodeRuntimeOnPath,
} from "@codexhost/harness-discovery";

/** Windows taskkill enumerates WMI and is slower during cold start; matches other Harnesses. */
export const DEFAULT_WINDOWS_CLOSE_TIMEOUT_MS = 45_000;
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
// only when the decoded taskkill output confirms our root and every missing
// descendant, and live process checks confirm the whole tree is gone.
const WINDOWS_EN_SUCCESS =
  /^SUCCESS:\s*The process with PID (\d+) \(child process of PID (\d+)\) has been terminated\.$/u;
const WINDOWS_EN_ERROR =
  /^ERROR:\s*The process with PID (\d+) \(child process of PID (\d+)\) could not be terminated\.$/u;
const WINDOWS_ZH_SUCCESS =
  /^成功\s*[:：]\s*已终止\s+PID\s+(?:为\s+)?(\d+)\s*\(\s*属于\s+PID\s+(?:为\s+)?(\d+)\s+子进程\s*\)的进程。$/u;
const WINDOWS_ZH_ERROR =
  /^错误\s*[:：]\s*无法终止\s+PID\s+(?:为\s+)?(\d+)\s*\(\s*属于\s+PID\s+(?:为\s+)?(\d+)\s+子进程\s*\)的进程。$/u;
const WINDOWS_EN_NOT_FOUND = /^ERROR:\s*The process "(\d+)" not found\.$/u;
const WINDOWS_ZH_NOT_FOUND = /^错误\s*[:：]\s*没有找到进程 "(\d+)"。$/u;
export const WINDOWS_ROOT_EXITED_PATTERN = /Windows root (?:already exited|exited while waiting)/u;
export const WINDOWS_TASKKILL_ROOT_NOT_FOUND_PATTERN =
  /^Windows taskkill exited with status (?:128|255) \(reason=rootNotFound(?:[,)])/u;
const WINDOWS_REASON_EN = /^Reason:\s+(.+)$/u;
const WINDOWS_REASON_ZH = /^原因\s*[:：]\s*(.+)$/u;
const MAX_TASKKILL_DIAGNOSTIC_LENGTH = 400;
let windowsTaskkillQueue: Promise<void> = Promise.resolve();

function windowsRootExited(child: ChildProcess): boolean {
  return child.exitCode !== null || child.signalCode !== null;
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code !== "ESRCH";
  }
}

type WindowsTaskkillFailureReason = "rootNotFound" | "emptyOutput" | "unmatchedOutput";

function matchWindowsRootNotFoundPid(stderr: Buffer): number | null {
  const lines = decodeWindowsOutput(stderr)
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter(Boolean);
  if (lines.length !== 1) return null;
  const line = lines[0]!;
  const match = WINDOWS_EN_NOT_FOUND.exec(line) ?? WINDOWS_ZH_NOT_FOUND.exec(line);
  return match ? Number(match[1]) : null;
}

function classifyWindowsTaskkillFailure(
  pid: number,
  stdout: Buffer,
  stderr: Buffer,
): WindowsTaskkillFailureReason {
  if (decodeWindowsOutput(stdout).trim().length === 0) {
    if (decodeWindowsOutput(stderr).trim().length === 0) return "emptyOutput";
    if (matchWindowsRootNotFoundPid(stderr) === pid) return "rootNotFound";
  }
  return "unmatchedOutput";
}

function compactTaskkillDiagnostic(value: string): string {
  const sanitized = sanitizeDiagnosticTail(value).replace(/\s+/gu, " ").trim();
  return sanitized.length <= MAX_TASKKILL_DIAGNOSTIC_LENGTH
    ? sanitized
    : `${sanitized.slice(0, MAX_TASKKILL_DIAGNOSTIC_LENGTH - 3)}...`;
}

type ExecFileFailure = Error & {
  code?: string | number | null;
  signal?: NodeJS.Signals | null;
  killed?: boolean;
  stderr?: unknown;
};

function decodeWindowsOutput(value: Buffer): string {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(value);
  } catch {
    try {
      return new TextDecoder("gb18030").decode(value);
    } catch {
      return value.toString("latin1");
    }
  }
}

function formatTaskkillFailure(error: ExecFileFailure, stderr: Buffer): string {
  const info = error;
  const parts = [
    ...(info.code != null ? [`code=${String(info.code)}`] : []),
    ...(info.signal ? [`signal=${info.signal}`] : []),
    `killed=${Boolean(info.killed)}`,
  ];
  const detail = compactTaskkillDiagnostic(
    stderr.length > 0
      ? decodeWindowsOutput(stderr)
      : typeof info.stderr === "string"
        ? info.stderr
        : "",
  );
  if (detail) {
    parts.push(`stderr=${detail}`);
  } else {
    const message = compactTaskkillDiagnostic(
      error instanceof Error ? error.message : String(error),
    );
    if (message) parts.push(`error=${message}`);
  }
  return parts.join(", ");
}

function matchWindowsReason(line: string): string | null {
  const match = WINDOWS_REASON_EN.exec(line) ?? WINDOWS_REASON_ZH.exec(line);
  const reason = match?.[1]?.trim();
  if (!reason || !/[.。]$/u.test(reason)) return null;
  return reason;
}

function isAbsentProcessReason(reason: string, pid: number): boolean {
  if (/^There is no running instance of the task\.$/u.test(reason)) return true;
  if (/^没有此任务的实例在运行。$/u.test(reason)) return true;
  const english = /^The process "(\d+)" not found\.$/u.exec(reason);
  if (english) return Number(english[1]) === pid;
  const chinese = /^没有找到进程\s*"(\d+)"。$/u.exec(reason);
  return chinese !== null && Number(chinese[1]) === pid;
}

interface WindowsProcessReport {
  readonly pid: number;
  readonly parent: number;
  readonly failed: boolean;
}

function parseWindowsProcessReports(stdout: Buffer, stderr: Buffer): WindowsProcessReport[] | null {
  const stdoutLines = decodeWindowsOutput(stdout)
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter(Boolean);
  const stderrLines = decodeWindowsOutput(stderr)
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter(Boolean);
  if (stderrLines.length === 0 || stderrLines.length % 2 !== 0) return null;
  const reports = new Map<number, WindowsProcessReport>();
  const addReport = (report: WindowsProcessReport): boolean => {
    if (report.pid <= 0 || report.pid > 0x7fffffff || reports.has(report.pid)) return false;
    reports.set(report.pid, report);
    return true;
  };
  for (const line of stdoutLines) {
    const match = WINDOWS_EN_SUCCESS.exec(line) ?? WINDOWS_ZH_SUCCESS.exec(line);
    if (!match) return null;
    if (
      !addReport({
        pid: Number(match[1]),
        parent: Number(match[2]),
        failed: false,
      })
    )
      return null;
  }
  for (let index = 0; index < stderrLines.length; index += 2) {
    const line = stderrLines[index]!;
    const reason = matchWindowsReason(stderrLines[index + 1]!);
    const match = WINDOWS_EN_ERROR.exec(line) ?? WINDOWS_ZH_ERROR.exec(line);
    if (!match || !reason) return null;
    const pid = Number(match[1]);
    if (!isAbsentProcessReason(reason, pid)) return null;
    if (!addReport({ pid, parent: Number(match[2]), failed: true })) return null;
  }
  return reports.size === 0 ? null : [...reports.values()];
}

function windowsReportsAllExited(
  child: ChildProcess,
  root: number,
  reports: readonly WindowsProcessReport[],
): boolean {
  for (const report of reports) {
    if (report.pid === root) {
      if (!windowsRootExited(child) && isProcessAlive(root)) return false;
    } else if (isProcessAlive(report.pid)) {
      return false;
    }
  }
  return true;
}

function waitForWindowsTreeExit(
  child: ChildProcess,
  root: number,
  reports: readonly WindowsProcessReport[],
  deadline: number,
): Promise<boolean> {
  const check = (): boolean => windowsReportsAllExited(child, root, reports);
  if (check()) return Promise.resolve(true);
  const remainingMs = deadline - Date.now();
  if (remainingMs <= 0) return Promise.resolve(false);
  return new Promise<boolean>((resolve) => {
    let settled = false;
    const finish = (exited: boolean): void => {
      if (settled) return;
      settled = true;
      clearInterval(pollTimer);
      clearTimeout(deadlineTimer);
      if (typeof child.off === "function") child.off("exit", onExit);
      resolve(exited);
    };
    const checkAndFinish = (): void => {
      if (check()) finish(true);
    };
    const onExit = (): void => checkAndFinish();
    const pollTimer = setInterval(checkAndFinish, Math.min(10, Math.max(1, remainingMs)));
    pollTimer.unref?.();
    const deadlineTimer = setTimeout(() => {
      checkAndFinish();
      finish(false);
    }, remainingMs);
    deadlineTimer.unref?.();
    if (typeof child.once === "function") child.once("exit", onExit);
    checkAndFinish();
  });
}

async function confirmedWindowsTreeExit(
  child: ChildProcess,
  root: number,
  stdout: Buffer,
  stderr: Buffer,
  deadline: number,
): Promise<boolean> {
  const reports = parseWindowsProcessReports(stdout, stderr);
  if (!reports) return false;
  const byPid = new Map(reports.map((report) => [report.pid, report]));
  const rootReport = byPid.get(root);
  if (!rootReport || rootReport.parent !== process.pid) return false;
  for (const report of reports) {
    const visited = new Set<number>();
    let current = report;
    while (current.pid !== root) {
      if (visited.has(current.pid)) return false;
      visited.add(current.pid);
      const parent = byPid.get(current.parent);
      if (!parent) return false;
      current = parent;
    }
  }
  for (const report of reports) {
    if (report.failed && report.pid !== root && isProcessAlive(report.pid)) return false;
  }
  if (!(await waitForWindowsTreeExit(child, root, reports, deadline))) return false;
  return windowsReportsAllExited(child, root, reports);
}

async function taskkillWindowsProcessTree(
  child: ChildProcess,
  pid: number,
  timeoutMs: number,
): Promise<void> {
  if (windowsRootExited(child)) {
    throw new Error(
      "DeepSeek Harness process tree exit could not be confirmed: Windows root already exited",
    );
  }
  const taskkillPath = resolveWindowsTaskkillPath(process.env);
  const deadline = Date.now() + timeoutMs;
  const previous = windowsTaskkillQueue;
  const slot = Promise.withResolvers<void>();
  windowsTaskkillQueue = previous.then(() => slot.promise);
  let released = false;
  const releaseSlot = (): void => {
    if (released) return;
    released = true;
    slot.resolve();
  };
  let queueTimer: ReturnType<typeof setTimeout> | undefined;
  const queueStatus = await Promise.race([
    previous.then(() => "ready" as const),
    new Promise<"timeout">((resolve) => {
      queueTimer = setTimeout(() => resolve("timeout"), Math.max(0, deadline - Date.now()));
    }),
  ]).finally(() => {
    if (queueTimer) clearTimeout(queueTimer);
  });
  if (queueStatus === "timeout") {
    releaseSlot();
    throw new Error(
      `DeepSeek Harness process tree did not stop: Windows taskkill timed out waiting in the termination queue after ${timeoutMs}ms (stage=queue)`,
    );
  }
  if (windowsRootExited(child)) {
    releaseSlot();
    throw new Error(
      "DeepSeek Harness process tree exit could not be confirmed: Windows root exited while waiting in the termination queue",
    );
  }
  const remainingMs = deadline - Date.now();
  if (remainingMs <= 0) {
    releaseSlot();
    throw new Error(
      `DeepSeek Harness process tree did not stop: Windows taskkill timed out waiting in the termination queue after ${timeoutMs}ms (stage=queue)`,
    );
  }
  const result = await new Promise<{
    error: ExecFileFailure | null;
    stdout: Buffer;
    stderr: Buffer;
  }>((resolve) => {
    let settled = false;
    const finish = (
      error: ExecFileFailure | null,
      stdout?: string | Buffer,
      stderr?: string | Buffer,
    ): void => {
      if (settled) return;
      settled = true;
      releaseSlot();
      resolve({
        error,
        stdout: Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout ?? ""),
        stderr: Buffer.isBuffer(stderr) ? stderr : Buffer.from(stderr ?? ""),
      });
    };
    try {
      execFile(
        taskkillPath,
        ["/PID", String(pid), "/T", "/F"],
        {
          windowsHide: true,
          timeout: Math.max(1, remainingMs),
          encoding: "buffer",
        },
        (error, stdout, stderr) => finish(error as ExecFileFailure | null, stdout, stderr),
      );
    } catch (error) {
      finish(error as ExecFileFailure);
    }
  });
  if (!result.error) return;
  const error = result.error;
  const detail = formatTaskkillFailure(error, result.stderr);
  const numericCode =
    typeof error.code === "number"
      ? error.code
      : typeof error.code === "string" && /^\d+$/u.test(error.code)
        ? Number(error.code)
        : undefined;
  if (numericCode === 128 || numericCode === 255) {
    if (await confirmedWindowsTreeExit(child, pid, result.stdout, result.stderr, deadline)) {
      return;
    }
    const reason = classifyWindowsTaskkillFailure(pid, result.stdout, result.stderr);
    throw new Error(
      `Windows taskkill exited with status ${numericCode} (reason=${reason}, ${detail})`,
    );
  }
  if (numericCode !== undefined) {
    throw new Error(`Windows taskkill exited with status ${numericCode} (${detail})`);
  }
  if (error.signal) {
    if (error.killed) {
      throw new Error(
        `Windows taskkill timed out after ${timeoutMs}ms (stage=taskkill, ${detail})`,
      );
    }
    throw new Error(`Windows taskkill terminated with signal ${error.signal} (${detail})`);
  }
  throw error;
}

export async function killDeepSeekProcessTree(
  child: ChildProcess,
  platform: NodeJS.Platform,
  timeoutMs: number,
): Promise<void> {
  if (!child.pid) {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    return;
  }
  if (platform === "win32") {
    await taskkillWindowsProcessTree(child, child.pid, timeoutMs);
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
