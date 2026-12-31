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

// A helper (or the whole tree) may exit between taskkill /T enumerating and
// stopping it. Recover only when our root is accounted for (terminated in
// stdout, or failed with "no running instance" alongside every descendant when
// stdout is empty) and every failed process is confirmed gone.
function latin1FromHex(hex: string): string {
  return Buffer.from(hex, "hex").toString("latin1");
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

const WINDOWS_EN_SUCCESS =
  /^SUCCESS: The process with PID (\d+) \(child process of PID (\d+)\) has been terminated\.$/u;
const WINDOWS_EN_ERROR =
  /^ERROR: The process with PID (\d+) \(child process of PID (\d+)\) could not be terminated\.$/u;
const WINDOWS_ZH_SUCCESS =
  /^成功: 已终止 PID\s+(?:为\s+)?(\d+) \(属于 PID\s+(?:为\s+)?(\d+) 子进程\)的进程。$/u;
const WINDOWS_ZH_ERROR =
  /^错误: 无法终止 PID\s+(?:为\s+)?(\d+) \(属于 PID\s+(?:为\s+)?(\d+) 子进程\)的进程。$/u;
const CP936_PID_FIELD_SOURCE = String.raw`PID\s+(?:${escapeRegExp(latin1FromHex("ceaa"))}\s+)?`; // "PID " or "PID 为 "
const CP936_MIDDLE = ` ${latin1FromHex("28caf4d3da20")}`; // " (属于 "
const CP936_SUFFIX = latin1FromHex("20d7d3bdf8b3cc29b5c4bdf8b3cca1a3"); // " 子进程)的进程。"
const WINDOWS_CP936_SUCCESS = new RegExp(
  `^${escapeRegExp(latin1FromHex("b3c9b9a63a20d2d1d6d5d6b920"))}${CP936_PID_FIELD_SOURCE}(\\d+)${escapeRegExp(CP936_MIDDLE)}${CP936_PID_FIELD_SOURCE}(\\d+)${escapeRegExp(CP936_SUFFIX)}$`,
  "u",
);
const WINDOWS_CP936_ERROR = new RegExp(
  `^${escapeRegExp(latin1FromHex("b4edcef33a20cedeb7a8d6d5d6b920"))}${CP936_PID_FIELD_SOURCE}(\\d+)${escapeRegExp(CP936_MIDDLE)}${CP936_PID_FIELD_SOURCE}(\\d+)${escapeRegExp(CP936_SUFFIX)}$`,
  "u",
);
const WINDOWS_EN_NOT_FOUND = /^ERROR: The process "(\d+)" not found\.$/u;
const WINDOWS_ZH_NOT_FOUND = /^错误: 没有找到进程 "(\d+)"。$/u;
const WINDOWS_CP936_NOT_FOUND = new RegExp(
  `^${escapeRegExp(latin1FromHex("b4edcef33a20c3bbd3d0d5d2b5bdbdf8b3cc2022"))}(\\d+)${escapeRegExp(latin1FromHex("22a1a3"))}$`,
  "u",
);
export const WINDOWS_ROOT_EXITED_PATTERN = /Windows root (?:already exited|exited while waiting)/u;
export const WINDOWS_TASKKILL_ROOT_NOT_FOUND_PATTERN =
  /^Windows taskkill exited with status 128 \(reason=rootNotFound(?:[,)])/u;
const WINDOWS_EN_REASON = /^Reason:\s+\S.*\.$/u;
const WINDOWS_ZH_REASON = /^原因:\s+\S.*。$/u;
const WINDOWS_EN_NO_INSTANCE_REASON = /^Reason: There is no running instance of the task\.$/u;
const WINDOWS_ZH_NO_INSTANCE_REASON = /^原因: 没有此任务的实例在运行。$/u;
const WINDOWS_CP936_NO_INSTANCE_REASON = latin1FromHex(
  "d4add2f23a20c3bbd3d0b4cbc8cecef1b5c4cab5c0fdd4dad4cbd0d0a1a3",
); // "原因: 没有此任务的实例在运行。"
const CP936_REASON_PREFIX = latin1FromHex("d4add2f23a20"); // "原因: "
const CP936_REASON_SUFFIX = latin1FromHex("a1a3"); // "。"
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

type WindowsTaskkillExit128Reason = "rootNotFound" | "emptyOutput" | "unmatchedOutput";

function matchWindowsRootNotFoundPid(stderr: Buffer): number | null {
  const lines = stderr
    .toString("latin1")
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter(Boolean);
  if (lines.length !== 1) return null;
  const match = WINDOWS_EN_NOT_FOUND.exec(lines[0]!) ?? WINDOWS_CP936_NOT_FOUND.exec(lines[0]!);
  if (match) return Number(match[1]);
  try {
    const utf8Line = new TextDecoder("utf-8", { fatal: true }).decode(stderr).trim();
    if (/[\r\n]/u.test(utf8Line)) return null;
    const utf8Match = WINDOWS_ZH_NOT_FOUND.exec(utf8Line);
    return utf8Match ? Number(utf8Match[1]) : null;
  } catch {
    return null;
  }
}

function classifyWindowsTaskkillExit128(
  pid: number,
  stdout: Buffer,
  stderr: Buffer,
): WindowsTaskkillExit128Reason {
  if (stdout.toString("latin1").trim().length === 0) {
    if (stderr.toString("latin1").trim().length === 0) return "emptyOutput";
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

function parseTaskkillLines(buffer: Buffer): { lines: string[]; utf8: boolean } {
  try {
    return {
      lines: new TextDecoder("utf-8", { fatal: true }).decode(buffer).split(/\r?\n/u),
      utf8: true,
    };
  } catch {
    return { lines: buffer.toString("latin1").split(/\r?\n/u), utf8: false };
  }
}

function isCompleteWindowsReason(line: string, utf8: boolean): boolean {
  const reason = line.trim();
  if (!reason || /\d|PID/u.test(reason)) return false;
  if (WINDOWS_EN_REASON.test(reason)) return true;
  if (utf8) return WINDOWS_ZH_REASON.test(reason);
  return (
    reason.startsWith(CP936_REASON_PREFIX) &&
    reason.endsWith(CP936_REASON_SUFFIX) &&
    reason.length > CP936_REASON_PREFIX.length + CP936_REASON_SUFFIX.length
  );
}

function isNoInstanceWindowsReason(line: string, utf8: boolean): boolean {
  const reason = line.trim();
  if (WINDOWS_EN_NO_INSTANCE_REASON.test(reason)) return true;
  return utf8
    ? WINDOWS_ZH_NO_INSTANCE_REASON.test(reason)
    : reason === WINDOWS_CP936_NO_INSTANCE_REASON;
}

function matchWindowsTaskkillLine(
  line: string,
  failed: boolean,
  utf8: boolean,
): RegExpExecArray | null {
  const trimmed = line.trim();
  if (failed) {
    return (
      WINDOWS_EN_ERROR.exec(trimmed) ??
      (utf8 ? WINDOWS_ZH_ERROR.exec(trimmed) : WINDOWS_CP936_ERROR.exec(trimmed))
    );
  }
  return (
    WINDOWS_EN_SUCCESS.exec(trimmed) ??
    (utf8 ? WINDOWS_ZH_SUCCESS.exec(trimmed) : WINDOWS_CP936_SUCCESS.exec(trimmed))
  );
}

function confirmedWindowsTreeExit(root: number, stdout: Buffer, stderr: Buffer): boolean {
  if (!stderr?.length) return false;
  const stdoutParsed = stdout?.length ? parseTaskkillLines(stdout) : { lines: [], utf8: true };
  const stderrParsed = parseTaskkillLines(stderr);
  const stdoutLines = stdoutParsed.lines.filter(Boolean);
  const hasStdout = stdoutLines.length > 0;
  const errors = stderrParsed.lines.filter(Boolean);
  if (!errors.length || errors.length % 2 !== 0) return false;
  const stopped = new Set<number>();
  const record = (line: string, failed: boolean, utf8: boolean): boolean => {
    const pair = matchWindowsTaskkillLine(line, failed, utf8);
    if (!pair) return false;
    const pid = Number(pair[1]);
    const parent = Number(pair[2]);
    if (pid <= 0 || pid > 0x7fffffff || stopped.has(pid)) return false;
    if (pid === root) {
      if ((failed && hasStdout) || parent !== process.pid) return false;
    } else if (!stopped.has(parent)) {
      return false;
    }
    if (failed && isProcessAlive(pid)) return false;
    stopped.add(pid);
    return true;
  };
  // Walk child-first reports backwards so each parent must already be accounted for.
  if (hasStdout && !stdoutLines.reverse().every((line) => record(line, false, stdoutParsed.utf8))) {
    return false;
  }
  while (errors.length) {
    const reason = errors.pop();
    const line = errors.pop();
    if (!line || !reason) return false;
    const reasonConfirmed = hasStdout
      ? isCompleteWindowsReason(reason, stderrParsed.utf8)
      : isNoInstanceWindowsReason(reason, stderrParsed.utf8);
    if (!reasonConfirmed || !record(line, true, stderrParsed.utf8)) return false;
  }
  return stopped.has(root);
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
  if (error.code === 128 || error.code === "128") {
    if (confirmedWindowsTreeExit(pid, result.stdout, result.stderr)) return;
    const reason = classifyWindowsTaskkillExit128(pid, result.stdout, result.stderr);
    throw new Error(`Windows taskkill exited with status 128 (reason=${reason}, ${detail})`);
  }
  if (typeof error.code === "number") {
    throw new Error(`Windows taskkill exited with status ${error.code} (${detail})`);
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
