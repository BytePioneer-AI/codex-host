import { execFile } from "node:child_process";
import path from "node:path";

import {
  commandInvocation,
  resolveHarnessExecutable,
  targetPath,
  type HarnessDiscoverySpec,
} from "@codexhost/harness-discovery";
import { resolveAntigravityProcessCwd } from "./antigravity-process-cwd.js";

export const antigravityDiscoverySpec: HarnessDiscoverySpec = {
  id: "antigravity",
  command: "agy",
  commandEnvironmentVariable: "CODEXHOST_ANTIGRAVITY_COMMAND",
  installRoots: {
    posix: ["~/.local/bin", "/opt/homebrew/bin", "/usr/local/bin"],
    windows: ["${LOCALAPPDATA}/agy/bin", "~/.local/bin"],
  },
};

export function resolveAntigravityExecutable(
  input: {
    command?: string;
    environment?: NodeJS.ProcessEnv;
    homeDirectory?: string;
    platform?: NodeJS.Platform;
  } = {},
): string | undefined {
  const platform = input.platform ?? process.platform;
  const resolution = resolveHarnessExecutable(antigravityDiscoverySpec, {
    ...(input.command ? { command: input.command } : {}),
    environment: input.environment ?? process.env,
    ...(input.homeDirectory ? { homeDirectory: input.homeDirectory } : {}),
    platform,
  });
  if (!resolution) return undefined;
  return targetPath(platform).isAbsolute(resolution.executable)
    ? resolution.executable
    : path.resolve(resolution.executable);
}

export function runCli(
  executable: string,
  args: readonly string[],
  cwd: string,
  environment: NodeJS.ProcessEnv,
  timeout: number,
  signal: AbortSignal,
): Promise<string> {
  const invocation = commandInvocation(executable, [...args], environment);
  return new Promise((resolve, reject) => {
    execFile(
      invocation.command,
      invocation.arguments,
      {
        cwd: resolveAntigravityProcessCwd(cwd, environment),
        env: environment,
        timeout,
        signal,
        killSignal: "SIGKILL",
        windowsHide: true,
        windowsVerbatimArguments: invocation.windowsVerbatimArguments,
        maxBuffer: 4 * 1024 * 1024,
      },
      (error, stdout) => (error ? reject(error) : resolve(stdout)),
    );
  });
}

export async function waitWithAbort(delayMs: number, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return false;
  if (delayMs <= 0) return true;
  return new Promise<boolean>((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve(!signal.aborted);
    }, delayMs);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}
