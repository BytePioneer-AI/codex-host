/**
 * Install the Fake Smoke Harness plugin into an isolated `<dataDir>/plugins/` directory.
 *
 * Reusable both programmatically by `tools/web-gui-smoke/run.mjs` and from the CLI during
 * local `codexhost-isolated-testing`:
 *   node tools/fake-harness/install.mjs --data /tmp/codexhost-try
 */

import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const PLUGIN_SOURCE_DIR = dirname(fileURLToPath(import.meta.url));
const PLUGIN_FILES = ["manifest.json", "plugin.mjs", "icon.svg"];
export const FAKE_HARNESS_ID = "fake-smoke";

export function installFakeHarnessPlugin(dataDirectory, options = {}) {
  const pluginsRoot = join(resolve(dataDirectory), "plugins");
  const pluginDir = join(pluginsRoot, FAKE_HARNESS_ID);
  mkdirSync(pluginDir, { recursive: true });

  for (const file of PLUGIN_FILES) {
    copyFileSync(join(PLUGIN_SOURCE_DIR, file), join(pluginDir, file));
  }

  const enabledPath = join(pluginsRoot, "enabled.json");
  let existingEnabled = [];
  if (existsSync(enabledPath) && options.replaceEnabled !== true) {
    try {
      const parsed = JSON.parse(readFileSync(enabledPath, "utf8"));
      if (Array.isArray(parsed?.enabled)) {
        existingEnabled = parsed.enabled.filter((id) => typeof id === "string");
      }
    } catch {
      existingEnabled = [];
    }
  }
  const enabled = [...new Set([...existingEnabled, FAKE_HARNESS_ID])];
  writeFileSync(enabledPath, `${JSON.stringify({ version: 1, enabled }, null, 2)}\n`, "utf8");

  return { pluginsRoot, pluginDir, enabledPath, pluginId: FAKE_HARNESS_ID };
}

const executedFile =
  process.argv[1] && existsSync(process.argv[1]) ? realpathSync(process.argv[1]) : undefined;
if (executedFile === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({
    options: {
      data: { type: "string" },
    },
  });
  if (!values.data) {
    console.error("Usage: node tools/fake-harness/install.mjs --data <isolated-data-dir>");
    process.exit(1);
  }
  const result = installFakeHarnessPlugin(values.data);
  console.log(`Installed ${result.pluginId} into ${result.pluginDir}`);
}
