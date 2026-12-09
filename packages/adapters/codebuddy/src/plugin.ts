import { createHarnessInstaller, resolveHarnessExecutable } from "@codexhost/harness-discovery";
import { codeBuddyDiscoverySpec } from "./command.js";
import { CODEBUDDY_COMMAND_CATALOG } from "./slash-commands.js";
import type { HarnessPluginContext } from "@codexhost/harness-adapter/plugin";
import { CodeBuddyAdapter } from "./codebuddy-adapter.js";
import { createCodeBuddyInstallation } from "./installation.js";
import { BrokeredHarnessAdapter } from "@codexhost/harness-broker";

export function createHarnessAdapter(context: HarnessPluginContext) {
  if (context.platform === "darwin" && context.managedRemoteHost) {
    const environment = { ...context.environment };
    return new BrokeredHarnessAdapter({
      sessionImport: true,
      accountCredits: false,
      auth: true,
      harnessId: "codebuddy",
      forwardDelegationEnvironment: true,
      commandCatalog: CODEBUDDY_COMMAND_CATALOG,
      liveCommandCatalog: true,
      environment,
      isInstalled: () =>
        resolveHarnessExecutable(codeBuddyDiscoverySpec, { environment }) !== undefined,
    });
  }
  const environment = { ...context.environment };
  return Object.assign(
    new CodeBuddyAdapter({
      environment,
      ...(context.authSlotsDir ? { authSlotsDir: context.authSlotsDir } : {}),
    }),
    {
      installation: createCodeBuddyInstallation(environment),
      install: createHarnessInstaller(environment, { npm: "@tencent-ai/codebuddy-code" }),
    },
  );
}
