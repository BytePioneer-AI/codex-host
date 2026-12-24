#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const shellDir = path.resolve(__dirname, "..");
const repoRoot = path.resolve(shellDir, "..", "..");
const require = createRequire(import.meta.url);

function loadEsbuild() {
  const candidates = [
    path.join(shellDir, "node_modules", "esbuild"),
    path.join(repoRoot, "node_modules", "esbuild"),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return require(candidate);
    }
  }
  return require("esbuild");
}

async function buildJs() {
  const esbuild = loadEsbuild();

  const cookieWorkerEntry = path.join(
    shellDir,
    "src",
    "main",
    "native",
    "cookie-import",
    "worker.ts",
  );
  let cookieWorkerCode = "";
  if (fs.existsSync(cookieWorkerEntry)) {
    const workerResult = await esbuild.build({
      entryPoints: [cookieWorkerEntry],
      bundle: true,
      write: false,
      platform: "node",
      format: "cjs",
      target: "node22",
      external: ["electron"],
      sourcemap: false,
      logLevel: "warning",
    });
    cookieWorkerCode = workerResult.outputFiles?.[0]?.text ?? "";
  }

  const mainEntry = path.join(shellDir, "src", "main", "index.ts");
  const entries = [
    {
      entry: path.join(shellDir, "src", "main", "bootstrap.ts"),
      outfile: path.join(shellDir, "dist", "main", "bootstrap.cjs"),
    },
    {
      entry: mainEntry,
      outfile: path.join(shellDir, "dist", "main", "main.cjs"),
      define: {
        __CODEXHOST_COOKIE_IMPORT_WORKER_CODE__: JSON.stringify(cookieWorkerCode),
      },
    },
    {
      entry: path.join(shellDir, "src", "preload", "main-preload.ts"),
      outfile: path.join(shellDir, "dist", "preload", "main-preload.cjs"),
    },
  ];

  const extensionPreload = path.join(shellDir, "src", "preload", "extension-window-preload.ts");
  if (fs.existsSync(extensionPreload)) {
    entries.push({
      entry: extensionPreload,
      outfile: path.join(shellDir, "dist", "preload", "extension-window-preload.cjs"),
    });
  }

  for (const item of entries) {
    fs.mkdirSync(path.dirname(item.outfile), { recursive: true });
    await esbuild.build({
      entryPoints: [item.entry],
      outfile: item.outfile,
      bundle: true,
      platform: "node",
      format: "cjs",
      target: "node22",
      external: ["electron"],
      sourcemap: false,
      logLevel: "info",
      ...(item.define ? { define: item.define } : {}),
    });
  }
}

function buildNativeIfAvailable() {
  if (process.platform !== "darwin") {
    return;
  }
  const nativeScript = path.join(shellDir, "scripts", "build-macos-native.mjs");
  if (!fs.existsSync(nativeScript)) {
    return;
  }
  const result = spawnSync(process.execPath, [nativeScript], {
    cwd: shellDir,
    stdio: "inherit",
  });
  if (result.status !== 0) {
    process.exit(result.status ?? 1);
  }
}

async function main() {
  const args = new Set(process.argv.slice(2));
  const jsOnly = args.has("--js-only");
  await buildJs();
  if (!jsOnly) {
    buildNativeIfAvailable();
  }
}

main().catch((error) => {
  console.error("[desktop-shell build] Failed:", error);
  process.exit(1);
});
