import path from "node:path";

import { environmentValue } from "./environment.js";

export interface CommandInvocation {
  readonly command: string;
  readonly arguments: string[];
  readonly windowsVerbatimArguments: boolean;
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
