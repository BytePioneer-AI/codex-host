import { build } from "esbuild";
import { appendFile } from "node:fs/promises";
import path from "node:path";

import { buildDesktopSurfaces, loadBuiltinRoleAvatars } from "./build-desktop-surfaces.mjs";
import { tailwindEsbuildPlugin } from "./tailwind-esbuild-plugin.mjs";

const packageRoot = path.resolve(import.meta.dirname, "..");
const builtinRoleAvatars = await loadBuiltinRoleAvatars(packageRoot);
const builtinRoleAvatarsDefine = {
  __CODEXHOST_BUILTIN_ROLE_AVATARS__: JSON.stringify(builtinRoleAvatars),
};
const entries = [
  { entry: "src/index.ts", format: "esm", outfile: "dist/index.js" },
  {
    entry: "src/production-entry.ts",
    format: "iife",
    outfile: "dist/production.js",
    minify: true,
    define: builtinRoleAvatarsDefine,
  },
  {
    entry: "src/probe-entry.ts",
    format: "iife",
    outfile: "dist/renderer-binding-probe.js",
    define: builtinRoleAvatarsDefine,
  },
  { entry: "src/audit-entry.ts", format: "iife", outfile: "dist/contract-audit.js" },
  { entry: "src/console-entry.ts", format: "iife", outfile: "dist/console.js", minify: true },
  {
    entry: "src/web-settings-entry.ts",
    format: "iife",
    outfile: "dist/web-settings.js",
    minify: true,
  },
];

for (const { entry, format, outfile, minify, define } of entries) {
  await build({
    absWorkingDir: packageRoot,
    entryPoints: [entry],
    bundle: true,
    platform: "browser",
    format,
    target: "es2024",
    minify,
    ...(define ? { define } : {}),
    loader: { ".png": "dataurl", ".svg": "dataurl", ".css": "text" },
    plugins: [tailwindEsbuildPlugin()],
    outfile,
  });
}

const desktopSurfacesBundle = await buildDesktopSurfaces(packageRoot, {
  inlineBuiltinAvatars: false,
});
await appendFile(
  path.resolve(packageRoot, "dist/production.js"),
  `\n;\n${desktopSurfacesBundle}\n`,
  "utf8",
);
