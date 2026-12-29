import { realpath } from "node:fs/promises";
import path from "node:path";
import {
  createInstallationManager,
  DEFAULT_INSTALLATION_UPDATE_TIMEOUT_MS,
  formatManualUpdateCommand,
  installationVersion,
  newerInstallationVersion,
  quoteManualCommandArg,
  resolveHarnessExecutable,
  runInstallationCommand,
  versionFromOutput,
} from "@codexhost/harness-discovery";
import { resolveOmpExecutable } from "./command.js";

export function createOmpInstallation(environment: NodeJS.ProcessEnv, command?: string) {
  let executable: string;
  let env: NodeJS.ProcessEnv;
  return createInstallationManager({
    async check() {
      executable = resolveOmpExecutable({ environment, ...(command ? { command } : {}) });
      const selected = await realpath(executable);
      // omp's updater selects its target from PATH. Keep it on this installation.
      const pathKey =
        Object.keys(environment).find((key) => key.toLowerCase() === "path") ?? "PATH";
      env = {
        ...environment,
        [pathKey]: `${path.dirname(executable)}${path.delimiter}${environment[pathKey] ?? ""}`,
      };
      const target = resolveHarnessExecutable(
        { id: "omp", command: "omp", installRoots: { posix: [], windows: [] } },
        { environment: env },
      );
      const canUpdate =
        !selected.includes("/nix/store/") &&
        !!target &&
        (await realpath(target.executable)) === selected;
      const output = await runInstallationCommand(executable, ["update", "--check"], env);
      const currentVersion = versionFromOutput(output);
      const available = output.match(/New version available:\s*(\S+)/i);
      if (!available && !/already up to date/i.test(output))
        throw new Error("OMP update check returned an unknown response");
      const latestVersion = available ? installationVersion(available[1]) : currentVersion;
      return {
        currentVersion,
        latestVersion,
        updateAvailable: newerInstallationVersion(currentVersion, latestVersion),
        canUpdate,
        ...(!canUpdate
          ? {
              messageCode: "original-installer",
              message: "Update this installation with its original package manager or launcher.",
            }
          : {}),
      };
    },
    manualUpdateCommand: () => {
      if (!executable) return undefined;
      const commandText = formatManualUpdateCommand(executable, ["update"]);
      if (!commandText) return undefined;
      const directory = path.dirname(executable);
      if (/[\r\n]/u.test(directory)) return undefined;
      const withPath =
        process.platform === "win32"
          ? `set "PATH=${directory.replace(/"/gu, '\\"')};%PATH%" && ${commandText}`
          : `PATH=${quoteManualCommandArg(directory)}${path.delimiter}"$PATH" ${commandText}`;
      return withPath.length <= 512 ? withPath : undefined;
    },
    async update() {
      await runInstallationCommand(
        executable,
        ["update"],
        env,
        DEFAULT_INSTALLATION_UPDATE_TIMEOUT_MS,
      );
    },
  });
}
