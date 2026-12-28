import { spawn } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { terminateProcessTree } from "@codexhost/adapter-acp";
import { harnessIdSchema, harnessPermissionModeIdSchema } from "@codexhost/shared-contracts";
import {
  commandInvocation,
  environmentValue,
  harnessCandidates,
  isExecutableFile,
  VERSION_MANAGER_ROOTS,
  withNodeRuntimeOnPath,
  type HarnessDiscoverySpec,
} from "@codexhost/harness-discovery";
import { CommandCodeError } from "./errors.js";

export const COMMAND_CODE_HARNESS_ID = harnessIdSchema.parse("command-code");
export const COMMAND_CODE_PACKAGE = "command-code";
export const COMMAND_CODE_COMMAND_ENV = "CODEXHOST_COMMAND_CODE_COMMAND";
export const COMMAND_CODE_BYPASS_PERMISSIONS = harnessPermissionModeIdSchema.parse("bypass");
export const COMMAND_CODE_AUTH_METHOD_ID = "command-code-cli";
export const COMMAND_CODE_AGENT_NAME = "Command Code";

const INSTALL_ROOTS = {
  posix: [
    "~/.npm-global/bin",
    "${HOME}/.local/bin",
    VERSION_MANAGER_ROOTS,
    "/opt/homebrew/bin",
    "/usr/local/bin",
    "/usr/bin",
  ],
  windows: [
    "${APPDATA}/npm",
    VERSION_MANAGER_ROOTS,
    "${ProgramFiles}/nodejs",
    "${LOCALAPPDATA}/Programs/nodejs",
  ],
};

export interface Invocation {
  executable: string;
  args: string[];
}

export interface CommandCodeCliResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
}

export interface CommandCodeStatus {
  authenticated: boolean;
  version?: string;
  user?: string;
}

export function commandCodeEnvironment(environment: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return withNodeRuntimeOnPath({ ...environment });
}

export function commandCodeHome(environment: NodeJS.ProcessEnv): string {
  return (
    environmentValue(environment, "HOME")?.trim() ||
    environmentValue(environment, "USERPROFILE")?.trim() ||
    os.homedir()
  );
}

function isFile(file: string): boolean {
  try {
    return statSync(file).isFile();
  } catch {
    return false;
  }
}

function isDirectory(file: string): boolean {
  try {
    return statSync(file).isDirectory();
  } catch {
    return false;
  }
}

function containedFile(root: string, entry: string): string | undefined {
  const resolvedRoot = path.resolve(root);
  const resolved = path.resolve(resolvedRoot, entry);
  const relative = path.relative(resolvedRoot, resolved);
  if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) return undefined;
  return isFile(resolved) ? resolved : undefined;
}

function packageDirectoryInvocation(dir: string): Invocation | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path.join(dir, "package.json"), "utf8"));
  } catch {
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined;
  const metadata = parsed as { name?: unknown; bin?: unknown };
  if (metadata.name !== COMMAND_CODE_PACKAGE) return undefined;
  let entry: unknown;
  if (typeof metadata.bin === "string") entry = metadata.bin;
  else if (metadata.bin && typeof metadata.bin === "object" && !Array.isArray(metadata.bin)) {
    const bin = metadata.bin as Record<string, unknown>;
    entry =
      bin["command-code"] ??
      bin.cmd ??
      Object.values(bin).find((value) => typeof value === "string");
  }
  if (typeof entry !== "string") return undefined;
  const file = containedFile(dir, entry);
  if (!file) return undefined;
  return { executable: process.execPath, args: [file] };
}

function invocationForFile(
  file: string,
  platform: NodeJS.Platform = process.platform,
): Invocation | undefined {
  const resolved = path.resolve(file);
  if (!isFile(resolved)) return undefined;
  const extension = path.extname(resolved).toLowerCase();
  if ([".js", ".mjs", ".cjs"].includes(extension)) {
    return { executable: process.execPath, args: [resolved] };
  }
  if (platform === "win32") {
    const name = path.basename(resolved).toLowerCase();
    if (name === "cmd" || name === "cmd.exe" || name === "cmd.com" || name === "cmd.bat") {
      return undefined;
    }
  }
  if (!isExecutableFile(resolved, platform)) return undefined;
  return { executable: resolved, args: [] };
}

function resolveConfigured(
  configured: string,
  environment: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  homeDirectory: string | undefined,
): Invocation | undefined {
  if (path.isAbsolute(configured) || configured.includes("/") || configured.includes("\\")) {
    const resolved = path.resolve(configured);
    if (isDirectory(resolved)) return resolveDirectory(resolved, platform);
    return invocationForFile(resolved, platform);
  }
  const spec: HarnessDiscoverySpec = { id: COMMAND_CODE_HARNESS_ID, command: COMMAND_CODE_PACKAGE };
  for (const { candidate } of harnessCandidates(spec, {
    environment,
    platform,
    command: configured,
    ...(homeDirectory ? { homeDirectory } : {}),
  })) {
    if (!isExecutableFile(candidate, platform)) continue;
    const invocation = invocationForFile(candidate, platform);
    if (invocation) return invocation;
  }
  return undefined;
}

function resolveDirectory(dir: string, platform: NodeJS.Platform): Invocation | undefined {
  const names =
    platform === "win32"
      ? ["command-code.cmd", "command-code.exe", "command-code", "cmdc.cmd", "cmdc.exe", "cmdc"]
      : ["command-code", "cmdc", "cmd"];
  for (const root of [dir, path.join(dir, "bin")]) {
    for (const name of names) {
      const candidate = path.join(root, name);
      if (!isFile(candidate)) continue;
      const resolved = path.resolve(candidate);
      if (
        platform === "win32" &&
        (path.basename(resolved).toLowerCase() === "cmd.exe" ||
          path.basename(resolved).toLowerCase() === "cmd")
      )
        continue;
      const invocation = invocationForFile(candidate, platform);
      if (invocation) return invocation;
    }
  }
  return packageDirectoryInvocation(dir);
}

export function resolveCommandCode(
  environment: NodeJS.ProcessEnv,
  launchCommand?: string,
  platform: NodeJS.Platform = process.platform,
): Invocation {
  const configured =
    launchCommand?.trim() || environmentValue(environment, COMMAND_CODE_COMMAND_ENV)?.trim();
  if (configured) {
    const resolved = resolveConfigured(configured, environment, platform, undefined);
    if (!resolved) {
      throw new CommandCodeError(
        "notInstalled",
        "Cannot launch the configured Command Code executable",
      );
    }
    return resolved;
  }
  const names = platform === "win32" ? ["command-code", "cmdc"] : ["command-code", "cmdc", "cmd"];
  const home = commandCodeHome(environment);
  for (const name of names) {
    const spec: HarnessDiscoverySpec = {
      id: COMMAND_CODE_HARNESS_ID,
      command: name,
      installRoots: INSTALL_ROOTS,
    };
    for (const { candidate } of harnessCandidates(spec, {
      environment,
      platform,
      homeDirectory: home,
    })) {
      if (!isExecutableFile(candidate, platform)) continue;
      const invocation = invocationForFile(candidate, platform);
      if (invocation) return invocation;
    }
  }
  throw new CommandCodeError(
    "notInstalled",
    `Command Code CLI is not installed; install ${COMMAND_CODE_PACKAGE} or set ${COMMAND_CODE_COMMAND_ENV}`,
  );
}

export function runCommandCode(
  invocation: Invocation,
  args: readonly string[],
  environment: NodeJS.ProcessEnv,
  options: { cwd?: string; timeoutMs?: number; cleanupTimeoutMs?: number } = {},
): Promise<CommandCodeCliResult> {
  const env = commandCodeEnvironment(environment);
  const command = commandInvocation(
    invocation.executable,
    [...invocation.args, "--no-auto-update", ...args],
    env,
  );
  const detached = process.platform !== "win32";
  const cleanupTimeoutMs = options.cleanupTimeoutMs ?? 5_000;
  const OUTPUT_LIMIT = 4 * 1024 * 1024;
  return new Promise((resolve, reject) => {
    const child = spawn(command.command, command.arguments, {
      cwd: options.cwd,
      env,
      detached,
      windowsHide: true,
      windowsVerbatimArguments: command.windowsVerbatimArguments,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const exited = new Promise<void>((done) => child.once("exit", () => done()));
    const decoders = { stdout: new StringDecoder("utf8"), stderr: new StringDecoder("utf8") };
    const text = { stdout: "", stderr: "" };
    let failure: CommandCodeError | undefined;
    let settled = false;
    let cleanupTimer: ReturnType<typeof setTimeout> | undefined;
    const finish = (settle: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(cleanupTimer);
      settle();
    };
    const fail = (error: CommandCodeError) => {
      if (failure || settled) return;
      failure = error;
      clearTimeout(timer);
      const terminate = terminateProcessTree(child, exited, { detached }).catch(() => undefined);
      cleanupTimer = setTimeout(() => {
        child.stdout.destroy();
        child.stderr.destroy();
        finish(() => reject(error));
      }, cleanupTimeoutMs);
      void terminate.finally(() => {
        if (settled) return;
        child.stdout.destroy();
        child.stderr.destroy();
        finish(() => reject(error));
      });
    };
    for (const stream of ["stdout", "stderr"] as const) {
      child[stream].on("data", (bytes: Buffer) => {
        if (failure) return;
        const next = decoders[stream].write(bytes);
        if (text[stream].length + next.length > OUTPUT_LIMIT) {
          fail(new CommandCodeError("protocolError", "Command Code CLI output exceeded its limit"));
          return;
        }
        text[stream] += next;
      });
    }
    const timer = setTimeout(
      () => fail(new CommandCodeError("unavailable", "Command Code CLI command timed out", true)),
      options.timeoutMs ?? 30_000,
    );
    child.once("error", () => {
      finish(() =>
        reject(new CommandCodeError("unavailable", "Command Code CLI could not be started", true)),
      );
    });
    child.once("close", (exitCode) => {
      if (failure) {
        finish(() => reject(failure));
        return;
      }
      const stdout = text.stdout + decoders.stdout.end();
      const stderr = text.stderr + decoders.stderr.end();
      if (stdout.length > OUTPUT_LIMIT || stderr.length > OUTPUT_LIMIT) {
        finish(() =>
          reject(
            new CommandCodeError("protocolError", "Command Code CLI output exceeded its limit"),
          ),
        );
        return;
      }
      finish(() => resolve({ exitCode, stdout, stderr }));
    });
  });
}

const SEMVER =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/u;

export function isCommandCodeVersion(value: string): boolean {
  return SEMVER.test(value);
}

export async function cliVersion(
  invocation: Invocation,
  environment: NodeJS.ProcessEnv,
  cwd?: string,
): Promise<string> {
  const result = await runCommandCode(invocation, ["--version"], environment, {
    ...(cwd ? { cwd } : {}),
  });
  if (result.exitCode !== 0) {
    throw new CommandCodeError("unavailable", "Command Code CLI version check failed");
  }
  const match = /(?<![0-9A-Za-z.+-])v?(\d+\.\d+\.\d+[0-9A-Za-z.+-]*)(?![0-9A-Za-z.+-])/u.exec(
    result.stdout,
  );
  if (!match?.[1] || !isCommandCodeVersion(match[1])) {
    throw new CommandCodeError("protocolError", "Command Code did not report a CLI version");
  }
  return match[1];
}

export async function readCommandCodeStatus(
  invocation: Invocation,
  environment: NodeJS.ProcessEnv,
  cwd?: string,
): Promise<CommandCodeStatus> {
  const result = await runCommandCode(invocation, ["status", "--json"], environment, {
    ...(cwd ? { cwd } : {}),
  });
  let value: unknown;
  try {
    value = JSON.parse(result.stdout.trim());
  } catch {
    throw new CommandCodeError("unavailable", "Command Code status check failed");
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new CommandCodeError("unavailable", "Command Code status check failed");
  }
  const status = value as Record<string, unknown>;
  if (typeof status.authenticated !== "boolean") {
    throw new CommandCodeError("protocolError", "Command Code status output was unexpected");
  }
  return {
    authenticated: status.authenticated,
    ...(typeof status.version === "string" && status.version.trim()
      ? { version: status.version.trim() }
      : {}),
    ...(typeof status.user === "string" && status.user.trim() ? { user: status.user.trim() } : {}),
  };
}
