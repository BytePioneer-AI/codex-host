import type { HarnessPluginContext } from "@codexhost/harness-adapter/plugin";

import { createHarnessInstaller } from "@codexhost/harness-discovery";
import { DeepSeekHarnessAdapter } from "./deepseek-harness-adapter.js";
import { createDeepSeekInstallation } from "./installation.js";

export const DEEPSEEK_HARNESS_COMMAND_ENV = "CODEXHOST_DEEPSEEK_HARNESS_COMMAND";
export const DEEPSEEK_HARNESS_ENDPOINT_ENV = "CODEXHOST_DEEPSEEK_HARNESS_ENDPOINT";

export function createHarnessAdapter(context: HarnessPluginContext): DeepSeekHarnessAdapter {
  const environment = { ...context.environment };
  const command =
    context.launchCommand?.trim() || environment[DEEPSEEK_HARNESS_COMMAND_ENV]?.trim() || undefined;
  const openLocalUrl = context.openLocalUrl;
  return Object.assign(
    new DeepSeekHarnessAdapter({
      ...(command ? { command } : {}),
      ...(environment[DEEPSEEK_HARNESS_ENDPOINT_ENV]
        ? { endpoint: environment[DEEPSEEK_HARNESS_ENDPOINT_ENV] }
        : {}),
      ...(context.authSlotsDir ? { authSlotsDir: context.authSlotsDir } : {}),
      environment,
      ...(!context.managedRemoteHost && openLocalUrl
        ? { openWebUi: (url: URL) => openLocalUrl(url.href) }
        : {}),
    }),
    {
      install: createHarnessInstaller(environment, { npm: "@deepseek-ai/dsh@latest" }),
      installation: createDeepSeekInstallation(environment, command),
    },
  );
}
