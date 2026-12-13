import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { buildHarnessPlugin } from "../../../harness-adapter/scripts/build-plugin.mjs";

const output = process.argv[2];
if (!output) throw new Error("Usage: build-user-plugin.mjs <output-directory>");
const result = await buildHarnessPlugin({
  pluginRoot: fileURLToPath(new URL("../", import.meta.url)),
  outputRoot: resolve(output),
  allowedRuntimePackages: new Set(["@agentclientprotocol/sdk", "diff", "zod"]),
});
console.log(`${result.id}: ${result.runtimePackages.join(", ")}`);
