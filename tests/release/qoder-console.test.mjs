import { execFileSync } from "node:child_process";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { buildHarnessPlugin } from "../../packages/harness-adapter/scripts/build-plugin.mjs";
import { preinstalledHarnessPlugins } from "../../scripts/release/harness-plugins.mjs";

it("hides background CLI spawns in both bundled Qoder SDKs only", async () => {
  const packages = ["@qoder-ai/qoder-agent-sdk", "@qodercn-ai/qodercn-agent-sdk"];
  const root = await mkdtemp(path.join(await realpath("."), ".codexhost-qoder-console-"));
  const outputRoot = path.join(root, "bundle");
  try {
    await writeFile(
      path.join(root, "manifest.json"),
      JSON.stringify({
        manifestVersion: 1,
        id: "qoder",
        name: "Qoder",
        version: "0.0.0",
        adapterApiVersion: 1,
        entry: "./plugin.js",
      }),
    );
    await writeFile(
      path.join(root, "plugin.js"),
      [
        ...packages.map((name, index) => {
          const entry = fileURLToPath(import.meta.resolve(name)).replaceAll("\\", "/");
          return `export { startDaemon as start${index} } from ${JSON.stringify(entry)};`;
        }),
        'export { spawn as hostSpawn } from "node:child_process";',
      ].join("\n"),
    );
    await buildHarnessPlugin({
      pluginRoot: root,
      outputRoot,
      allowedRuntimePackages: preinstalledHarnessPlugins().allowedRuntimePackages,
    });
    const observed = execFileSync(
      process.execPath,
      [
        "--input-type=module",
        "--eval",
        `
          import cp from "node:child_process";
          import { syncBuiltinESMExports } from "node:module";
          import { pathToFileURL } from "node:url";

          const calls = [];
          cp.spawn = (_command, _args, options) => {
            calls.push({ hidden: options?.windowsHide === true, stdio: options?.stdio });
            throw new Error("observed the OS process launch");
          };
          syncBuiltinESMExports();
          const { start0, start1, hostSpawn } = await import(pathToFileURL(process.argv[1]));
          for (const start of [start0, start1]) {
            await start({ pathToQoderCLIExecutable: process.execPath }).catch(() => {});
          }
          try {
            hostSpawn(process.execPath, [], { stdio: "ignore" });
          } catch {}
          console.log(JSON.stringify(calls));
        `,
        path.join(outputRoot, "plugin.mjs"),
      ],
      { encoding: "utf8", timeout: 5_000, windowsHide: true },
    );
    expect(JSON.parse(observed)).toEqual([
      { hidden: true, stdio: ["pipe", "pipe", "pipe"] },
      { hidden: true, stdio: ["pipe", "pipe", "pipe"] },
      { hidden: false, stdio: "ignore" },
    ]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
