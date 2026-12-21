import type { HarnessPluginContext } from "@codexhost/harness-adapter/plugin";

import { MUSE_COMMAND_ENV } from "./command.js";
import { createMuseInstallation } from "./installation.js";
import { MuseAdapter } from "./muse-adapter.js";

export { MUSE_COMMAND_ENV };

export function createHarnessAdapter(context: HarnessPluginContext): MuseAdapter {
  const environment = { ...context.environment };
  return Object.assign(
    new MuseAdapter({
      ...(environment[MUSE_COMMAND_ENV] ? { command: environment[MUSE_COMMAND_ENV] } : {}),
      environment,
    }),
    {
      installation: createMuseInstallation(environment, environment[MUSE_COMMAND_ENV]),
    },
  );
}
