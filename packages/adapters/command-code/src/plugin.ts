import { createHarnessInstaller } from "@codexhost/harness-discovery";
import type { HarnessPluginContext } from "@codexhost/harness-adapter/plugin";
import { CommandCodeAdapter } from "./command-code-adapter.js";
import { COMMAND_CODE_PACKAGE } from "./command.js";
import { createCommandCodeInstallation } from "./installation.js";

export function createHarnessAdapter(context: HarnessPluginContext) {
  const environment = { ...context.environment };
  return Object.assign(
    new CommandCodeAdapter({
      environment,
      ...(context.launchCommand ? { launchCommand: context.launchCommand } : {}),
      ...(context.authSlotsDir ? { authSlotsDir: context.authSlotsDir } : {}),
    }),
    {
      installation: createCommandCodeInstallation(environment, context.launchCommand),
      install: createHarnessInstaller(environment, { npm: COMMAND_CODE_PACKAGE }),
    },
  );
}
