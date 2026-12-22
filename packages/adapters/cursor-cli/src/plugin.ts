import { createHarnessInstaller } from "@codexhost/harness-discovery";
import { CURSOR_COMMAND_CATALOG } from "./slash-commands.js";
import { createCursorInstallation } from "./installation.js";
import type { HarnessPluginContext } from "@codexhost/harness-adapter/plugin";
import { CursorAdapter } from "./adapter.js";
import { recoverStoredCursorThinkingOption } from "./models.js";
import { CursorNotInstalledError, resolveCursorExecutable } from "./command.js";
import { BrokeredHarnessAdapter } from "@codexhost/harness-broker";
import type { HarnessAdapter } from "@codexhost/harness-adapter";

export function createHarnessAdapter(context: HarnessPluginContext): HarnessAdapter {
  if (context.platform === "darwin" && context.managedRemoteHost) {
    const environment = { ...context.environment };
    return Object.assign(
      new BrokeredHarnessAdapter({
        sessionImport: true,
        accountCredits: false,
        auth: true,
        harnessId: "cursor-cli",
        forwardDelegationEnvironment: true,
        commandCatalog: CURSOR_COMMAND_CATALOG,
        liveCommandCatalog: true,
        environment,
        isInstalled: () => {
          try {
            resolveCursorExecutable(environment);
            return true;
          } catch (error) {
            return !(error instanceof CursorNotInstalledError);
          }
        },
      }),
      { recoverStoredThinkingOption: recoverStoredCursorThinkingOption },
    );
  }
  const environment = { ...context.environment };
  return Object.assign(
    new CursorAdapter({
      environment,
      ...(context.authSlotsDir ? { authSlotsDir: context.authSlotsDir } : {}),
    }),
    {
      installation: createCursorInstallation(environment),
      install: createHarnessInstaller(environment, {
        posix: "https://cursor.com/install",
        windows: "https://cursor.com/install?win32=true",
      }),
    },
  );
}
