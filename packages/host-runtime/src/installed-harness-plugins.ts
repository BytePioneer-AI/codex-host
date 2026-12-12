import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createLocalPageOpener } from "@codexhost/desktop-control";

import type { HarnessPluginContext } from "@codexhost/harness-adapter/plugin";

import { createLauncherUrlOpener } from "./launcher-url-opener.js";

export const HARNESS_PLUGIN_DIRECTORY_ENV = "CODEXHOST_PLUGIN_DIRECTORY";

/** The distribution owns the sibling plugins directory; never search a project cwd. */
export function installedHarnessPluginOptions(
  environment: NodeJS.ProcessEnv,
  managedRemoteHost = false,
  hostRuntimeUrl: string = import.meta.url,
): {
  pluginRoots: readonly string[];
  sharedPluginRoots: readonly string[];
  pluginContext: HarnessPluginContext;
} {
  const opener = managedRemoteHost ? undefined : createLauncherUrlOpener(environment);
  const openLocalPage = managedRemoteHost ? undefined : createLocalPageOpener(environment);
  const dataDirectory = environment.CODEXHOST_DATA_DIR
    ? path.resolve(environment.CODEXHOST_DATA_DIR)
    : path.join(os.homedir(), ".codexhost");
  const preinstalledRoot = path.join(path.dirname(fileURLToPath(hostRuntimeUrl)), "plugins");
  return {
    pluginRoots: [
      preinstalledRoot,
      environment[HARNESS_PLUGIN_DIRECTORY_ENV] ?? path.join(dataDirectory, "plugins"),
    ],
    sharedPluginRoots: [preinstalledRoot],
    pluginContext: {
      environment,
      platform: process.platform,
      managedRemoteHost,
      authSlotsDir: path.join(dataDirectory, "auth-slots"),
      ...(opener ? { openLocalUrl: (url: string) => opener(new URL(url)) } : {}),
      ...(openLocalPage ? { openLocalPage } : {}),
    },
  };
}
