import { createHarnessInstaller } from "@codexhost/harness-discovery";
import type { HarnessAdapter } from "@codexhost/harness-adapter";
import type { HarnessPluginContext } from "@codexhost/harness-adapter/plugin";
import { DOUBAO_NPM_PACKAGE } from "./command.js";
import { DoubaoAdapter } from "./doubao-adapter.js";
import { createDoubaoInstallation } from "./installation.js";

export function createHarnessAdapter(context: HarnessPluginContext): HarnessAdapter {
  const environment = { ...context.environment };
  return Object.assign(new DoubaoAdapter({ environment }), {
    installation: createDoubaoInstallation(environment),
    install: createHarnessInstaller(environment, {
      npm: DOUBAO_NPM_PACKAGE,
      allowScripts: DOUBAO_NPM_PACKAGE,
    }),
  });
}
