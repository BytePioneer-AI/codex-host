import path from "node:path";

import { resolveHarnessExecutable, type HarnessDiscoverySpec } from "@codexhost/harness-discovery";

export const MUSE_COMMAND_ENV = "CODEXHOST_MUSE_COMMAND";

export const museDiscoverySpec: HarnessDiscoverySpec = {
  id: "muse",
  command: "muse",
  commandEnvironmentVariable: MUSE_COMMAND_ENV,
  installRoots: {
    posix: ["${MUSE_INSTALL_DIR}", "~/.local/bin", "/opt/homebrew/bin", "/usr/local/bin"],
    windows: ["${MUSE_INSTALL_DIR}", "${LOCALAPPDATA}/Programs/muse", "~/.local/bin"],
  },
};

export interface MuseExecutableDependencies {
  platform?: NodeJS.Platform;
  homeDirectory?: string;
  isExecutable?: (filePath: string) => boolean;
}

export function resolveMuseExecutable(
  input: {
    command?: string;
    environment: NodeJS.ProcessEnv;
  },
  dependencies: MuseExecutableDependencies = {},
): string {
  const resolution = resolveHarnessExecutable(
    museDiscoverySpec,
    {
      ...(input.command ? { command: input.command } : {}),
      environment: input.environment,
      ...(dependencies.platform ? { platform: dependencies.platform } : {}),
      ...(dependencies.homeDirectory ? { homeDirectory: dependencies.homeDirectory } : {}),
    },
    { ...(dependencies.isExecutable ? { isExecutable: dependencies.isExecutable } : {}) },
  );
  return resolution?.executable ?? input.command ?? input.environment[MUSE_COMMAND_ENV] ?? "muse";
}

export function isWindowsCmdShim(
  executable: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (platform !== "win32") return false;
  const ext = path.win32.extname(executable).toLowerCase();
  return ext === ".cmd" || ext === ".bat";
}
