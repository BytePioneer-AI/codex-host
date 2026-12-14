import type { HarnessPluginContext } from "@codexhost/harness-adapter/plugin";
import { createHarnessInstaller } from "@codexhost/harness-discovery";
import { CopilotAdapter } from "./adapter.js";
import { createCopilotInstallation } from "./installation.js";

export function createHarnessAdapter(context: HarnessPluginContext): CopilotAdapter {
  const environment = { ...context.environment };
  return Object.assign(
    new CopilotAdapter(environment, {
      ...(context.authSlotsDir ? { authSlotsDir: context.authSlotsDir } : {}),
    }),
    {
      installation: createCopilotInstallation(environment),
      install: createHarnessInstaller(environment, { npm: "@github/copilot" }),
    },
  );
}
