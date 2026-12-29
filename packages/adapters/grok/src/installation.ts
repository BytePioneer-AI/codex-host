import {
  createInstallationManager,
  DEFAULT_INSTALLATION_UPDATE_TIMEOUT_MS,
  formatManualUpdateCommand,
  installationVersion,
  runInstallationCommand,
} from "@codexhost/harness-discovery";
import { resolveGrokExecutable } from "./command.js";

const GROK_NPM_PACKAGE = "@xai-official/grok";

export function createGrokInstallation(environment: NodeJS.ProcessEnv, command?: string) {
  const resolveExec = () => resolveGrokExecutable({ environment, ...(command ? { command } : {}) });
  let selectedExecutable: string | undefined;
  const run = (executable: string, args: string[], timeout?: number, extra?: NodeJS.ProcessEnv) =>
    runInstallationCommand(
      executable,
      args,
      extra ? { ...environment, ...extra } : environment,
      timeout,
    );
  const allowedScripts = () => {
    const existing = environment.npm_config_allow_scripts?.trim();
    const entries = existing
      ? existing
          .split(",")
          .map((entry) => entry.trim())
          .filter(Boolean)
      : [];
    if (!entries.includes(GROK_NPM_PACKAGE)) entries.push(GROK_NPM_PACKAGE);
    return entries.join(",");
  };
  let installer = "";
  return createInstallationManager({
    async check() {
      const executable = resolveExec();
      selectedExecutable = executable;
      const state = JSON.parse(await run(executable, ["update", "--check", "--json"])) as Record<
        string,
        unknown
      >;
      if (state.error || typeof state.updateAvailable !== "boolean")
        throw new Error("Grok update check failed");
      installer = typeof state.installer === "string" ? state.installer : "";
      return {
        currentVersion: installationVersion(state.currentVersion),
        latestVersion: installationVersion(state.latestVersion),
        updateAvailable: state.updateAvailable,
        canUpdate: true,
      };
    },
    manualUpdateCommand: () => {
      const executable = selectedExecutable ?? resolveExec();
      return installer === "npm"
        ? formatManualUpdateCommand(executable, ["update", "--force-reinstall"], {
            npm_config_allow_scripts: allowedScripts(),
          })
        : formatManualUpdateCommand(executable, ["update"]);
    },
    async update() {
      const executable = selectedExecutable ?? resolveExec();
      // npm 12 skips this package's postinstall unless it is allow-listed.
      // That script is what replaces ~/.grok/bin/grok.
      if (installer !== "npm") {
        await run(executable, ["update"], DEFAULT_INSTALLATION_UPDATE_TIMEOUT_MS);
        return;
      }
      await run(
        executable,
        ["update", "--force-reinstall"],
        DEFAULT_INSTALLATION_UPDATE_TIMEOUT_MS,
        {
          npm_config_allow_scripts: allowedScripts(),
        },
      );
    },
  });
}
