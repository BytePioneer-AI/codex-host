import { readFile, writeFile, copyFile } from "node:fs/promises";
import { build } from "esbuild";

await build({
  absWorkingDir: import.meta.dirname,
  entryPoints: { plugin: "src/plugin.ts", sidecar: "src/sidecar.ts", stop: "src/stop-main.ts" },
  outdir: "bundle",
  outExtension: { ".js": ".mjs" },
  platform: "node",
  target: "node22",
  format: "esm",
  bundle: true,
  banner: {
    js: 'import {createRequire as nodeCreateRequire} from "node:module";const require=nodeCreateRequire(import.meta.url);',
  },
});
const manifest = JSON.parse(await readFile(new URL("./manifest.json", import.meta.url), "utf8"));
manifest.entry = "./plugin.mjs";
await writeFile(
  new URL("./bundle/manifest.json", import.meta.url),
  JSON.stringify(manifest, null, 2) + "\n",
);
for (const file of ["README.md", "CAPABILITIES.md", "config-example.mjs"]) {
  await copyFile(new URL(file, import.meta.url), new URL("./bundle/" + file, import.meta.url));
}
