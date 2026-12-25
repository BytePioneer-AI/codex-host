import path from "node:path";

import { environmentValue } from "./environment.js";

export const LAUNCHER_EXECUTABLE_ENV = "CODEXHOST_LAUNCHER_EXECUTABLE";
export const LAUNCHER_EXEC_DISCLAIMED_ENV = "CODEXHOST_LAUNCHER_EXEC_DISCLAIMED";

export interface CommandInvocation {
  readonly command: string;
  readonly arguments: string[];
  readonly windowsVerbatimArguments: boolean;
}

function isExternalMacosAppExecutable(command: string): boolean {
  if (!path.posix.isAbsolute(command) || command.endsWith("/")) return false;
  const normalized = path.posix.normalize(command);
  if (!normalized.startsWith("/") || normalized.endsWith("/")) return false;
  const segments = normalized.split("/");
  if (segments.some((segment) => segment.toLowerCase() === "codexhost.app")) return false;
  let lastAppIndex = -1;
  for (let index = 1; index < segments.length; index += 1) {
    const segment = segments[index];
    if (segment && segment.length > 4 && segment.toLowerCase().endsWith(".app")) {
      lastAppIndex = index;
    }
  }
  if (lastAppIndex < 1) return false;
  return (
    segments[lastAppIndex + 1] === "Contents" &&
    segments[lastAppIndex + 2] === "MacOS" &&
    lastAppIndex + 3 < segments.length &&
    Boolean(segments.at(-1))
  );
}

/**
 * On macOS, wraps an external `.app` bundle executable with the local launcher's
 * `internal exec-disclaimed --` helper so TCC attributes privacy prompts to that
 * external app instead of `codexhost`. Only inspects the explicit `environment`
 * argument (never global `process.env`).
 */
export function disclaimedMacosAppInvocation(
  command: string,
  arguments_: readonly string[],
  environment: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): CommandInvocation {
  const launcherPath = environment[LAUNCHER_EXECUTABLE_ENV];
  if (
    platform === "darwin" &&
    environment[LAUNCHER_EXEC_DISCLAIMED_ENV] === "1" &&
    typeof launcherPath === "string" &&
    launcherPath.length > 0 &&
    path.posix.isAbsolute(launcherPath) &&
    isExternalMacosAppExecutable(command) &&
    path.posix.normalize(launcherPath) !== path.posix.normalize(command)
  ) {
    return {
      command: launcherPath,
      arguments: ["internal", "exec-disclaimed", "--", command, ...arguments_],
      windowsVerbatimArguments: false,
    };
  }
  return { command, arguments: [...arguments_], windowsVerbatimArguments: false };
}

/**
 * Windows cannot execute a `.cmd`/`.bat` shim directly, so it is wrapped in
 * `cmd.exe` with verbatim arguments and manual quoting. On a `cmd /c` line `%%`
 * is not an escape (only a batch file reads it as one) and quotes do not stop
 * `%NAME%` expansion, so each `%` is taken out of the quotes and caret-escaped.
 * The shim's program splits its arguments by `CommandLineToArgvW` rules, where
 * backslashes in front of a quote escape it, so in the arguments the backslashes
 * in front of every quote written here are doubled. The command is read by
 * `cmd.exe` itself, which keeps backslashes as they are.
 */
export function commandInvocation(
  command: string,
  arguments_: readonly string[],
  environment: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): CommandInvocation {
  const extension = path.win32.extname(command).toLowerCase();
  if (platform !== "win32" || ![".cmd", ".bat"].includes(extension)) {
    return { command, arguments: [...arguments_], windowsVerbatimArguments: false };
  }
  const quoteCommand = (value: string): string =>
    `"${value.replaceAll('"', '""').replaceAll("%", '"^%"')}"`;
  const quoteArgument = (value: string): string =>
    `"${value
      .replace(/(\\*)"/gu, '$1$1""')
      .replace(/(\\*)%/gu, '$1$1"^%"')
      .replace(/(\\+)$/u, "$1$1")}"`;
  const commandLine = [quoteCommand(command), ...arguments_.map(quoteArgument)].join(" ");
  return {
    command: environmentValue(environment, "ComSpec") ?? "cmd.exe",
    arguments: ["/d", "/v:off", "/s", "/c", `"${commandLine}"`],
    windowsVerbatimArguments: true,
  };
}
