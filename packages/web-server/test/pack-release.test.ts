import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { it } from "node:test";
import {
  officeEngineArtifacts,
  packReleaseWebDependencies,
  resolvePlaywrightCoreSource,
  sanitizeLibreOfficeKitManifest,
  sanitizePlaywrightCoreManifest,
  shouldCopyChromeExtensionFile,
  shouldCopyPlaywrightCoreFile,
} from "../src/pack-release.ts";

const repoRoot = resolve(import.meta.dirname, "../../..");

it("pins every Office engine to its official locked artifact, without downloading", () => {
  const lock = JSON.parse(readFileSync(resolve(repoRoot, "package-lock.json"), "utf8"));
  const engines = officeEngineArtifacts(lock);
  assert.equal(
    engines.length,
    Object.keys(lock.packages["node_modules/@deepseek-ai/libreoffice-kit"].optionalDependencies)
      .length,
  );
  for (const engine of engines) {
    const pkg = lock.packages[`node_modules/${engine.name}`];
    assert.deepEqual(engine, {
      name: engine.name,
      version: pkg.version,
      url: pkg.resolved,
      integrity: pkg.integrity,
    });
    assert.match(engine.url, /^https:\/\/registry\.npmjs\.org\//u);
  }
  const first = engines[0];
  assert.ok(first);
  lock.packages[`node_modules/${first.name}`].resolved = "https://mirror.invalid/engine.tgz";
  assert.throws(() => officeEngineArtifacts(lock), /Invalid locked Office engine/);
});

it("prunes unreachable playwright-core assets while retaining runtime and browser discovery files", () => {
  for (const excluded of [
    "types",
    "types/types.d.ts",
    "index.d.ts",
    "bin",
    "bin/reinstall_chrome_stable_mac.sh",
    "lib/vite",
    "lib/vite/traceViewer/index.html",
    "lib/tools",
    "lib/tools/cli-client/program.js",
    "lib/coreBundle.js.map",
  ]) {
    assert.equal(shouldCopyPlaywrightCoreFile(excluded), false, `expected excluded: ${excluded}`);
  }
  for (const included of [
    "",
    "package.json",
    "LICENSE",
    "NOTICE",
    "browsers.json",
    "index.js",
    "index.mjs",
    "lib/bootstrap.js",
    "lib/coreBundle.js",
    "lib/utilsBundle.js",
    "lib/server/chromium/appIcon.png",
  ]) {
    assert.equal(shouldCopyPlaywrightCoreFile(included), true, `expected included: ${included}`);
  }
});

it("includes Chrome extension runtime assets while excluding docs, dotfiles, maps, and tests", () => {
  for (const excluded of [
    "README.md",
    ".DS_Store",
    "icons/.DS_Store",
    "background.js.map",
    "background.test.js",
    "test/helper.js",
    "__tests__/framing.spec.js",
  ]) {
    assert.equal(shouldCopyChromeExtensionFile(excluded), false, `expected excluded: ${excluded}`);
  }
  for (const included of [
    "",
    "manifest.json",
    "background.js",
    "framing.js",
    "sidepanel.html",
    "sidepanel.css",
    "sidepanel.js",
    "icons/icon-16.png",
    "icons/icon-128.png",
  ]) {
    assert.equal(shouldCopyChromeExtensionFile(included), true, `expected included: ${included}`);
  }
});

it("strips removed CLI exports and bin from vendored LibreOffice Kit and playwright-core manifests", () => {
  const originalKit = JSON.parse(
    readFileSync(join(repoRoot, "node_modules/@deepseek-ai/libreoffice-kit/package.json"), "utf8"),
  ) as Record<string, unknown>;
  const sanitizedKit = sanitizeLibreOfficeKitManifest(originalKit);
  assert.equal("bin" in sanitizedKit, false);
  const kitExports = sanitizedKit.exports as Record<string, unknown>;
  assert.equal("./cli" in kitExports, false);
  assert.ok("." in kitExports);
  assert.ok("./package.json" in kitExports);
  assert.equal((sanitizedKit.files as string[]).includes("lib/cli.js"), false);
  assert.ok("bin" in originalKit);

  const originalPlaywright = JSON.parse(
    readFileSync(join(resolvePlaywrightCoreSource(repoRoot), "package.json"), "utf8"),
  ) as Record<string, unknown>;
  const sanitizedPlaywright = sanitizePlaywrightCoreManifest(originalPlaywright);
  assert.equal(sanitizedPlaywright.version, "1.66.1");
  assert.equal("types" in sanitizedPlaywright, false);
  const pwExports = sanitizedPlaywright.exports as Record<string, unknown>;
  assert.equal("./lib/tools/cli-client/program" in pwExports, false);
  assert.equal("types" in (pwExports["."] as Record<string, unknown>), false);
  assert.ok("./lib/coreBundle" in pwExports);
  assert.ok("types" in originalPlaywright);
});

it("packs and loads pruned playwright-core, koffi, koffi/indirect, and shared-chunk libreoffice-kit from a relocated node_modules", async (t) => {
  const stage = mkdtempSync(join(tmpdir(), "pack-release-runtime-"));
  t.after(() => rmSync(stage, { recursive: true, force: true }));
  const dependencies = join(stage, "node_modules");

  await packReleaseWebDependencies({
    root: repoRoot,
    dependencies,
    platform: process.platform,
    architecture: process.arch,
    fetch: async () => {
      throw new Error("pack-release test must not download koffi over the network");
    },
  });

  // 1. Pruned playwright-core + sanitized manifest + licenses + 1.66+ runtime bundle
  const packedPlaywrightDir = join(dependencies, "playwright-core");
  assert.equal(existsSync(join(packedPlaywrightDir, "types")), false);
  assert.equal(existsSync(join(packedPlaywrightDir, "lib/vite")), false);
  assert.equal(existsSync(join(packedPlaywrightDir, "lib/tools")), false);
  assert.equal(existsSync(join(packedPlaywrightDir, "bin")), false);
  assert.equal(existsSync(join(packedPlaywrightDir, "browsers.json")), true);
  assert.equal(existsSync(join(packedPlaywrightDir, "LICENSE")), true);
  if (existsSync(join(resolvePlaywrightCoreSource(repoRoot), "NOTICE"))) {
    assert.equal(existsSync(join(packedPlaywrightDir, "NOTICE")), true);
  }
  assert.equal(existsSync(join(packedPlaywrightDir, "lib/bootstrap.js")), true);
  assert.equal(existsSync(join(packedPlaywrightDir, "lib/coreBundle.js")), true);
  assert.equal(existsSync(join(packedPlaywrightDir, "lib/utilsBundle.js")), true);
  const packedCoreBundle = readFileSync(join(packedPlaywrightDir, "lib/coreBundle.js"), "utf8");
  for (const symbol of [
    "ariaSnapshotJSON",
    "getByRef",
    "pickLocator",
    "AbortSignal",
    "injectedScriptSource",
  ]) {
    assert.equal(
      packedCoreBundle.includes(symbol),
      true,
      `expected relocated coreBundle.js to contain ${symbol}`,
    );
  }
  const packedPwManifest = JSON.parse(
    readFileSync(join(packedPlaywrightDir, "package.json"), "utf8"),
  ) as { version: string; exports: Record<string, unknown>; types?: unknown };
  assert.equal(packedPwManifest.version, "1.66.1");
  assert.equal("./lib/tools/cli-client/program" in packedPwManifest.exports, false);
  assert.equal(packedPwManifest.types, undefined);

  // 2. Allowlisted koffi + host binding
  const koffiOutput = join(dependencies, "koffi");
  assert.equal(existsSync(join(koffiOutput, "vendor")), false);
  assert.equal(existsSync(join(koffiOutput, "doc")), false);
  assert.equal(existsSync(join(koffiOutput, "lib")), false);
  assert.equal(existsSync(join(koffiOutput, "cnoke.cjs")), false);
  assert.equal(existsSync(join(koffiOutput, "src/koffi/src/ffi.cc")), false);
  assert.equal(existsSync(join(koffiOutput, "src/koffi/src/static.js")), true);

  // 3. Deduplicated + minified @deepseek-ai/libreoffice-kit without cli.js
  const kitOutput = join(dependencies, "@deepseek-ai/libreoffice-kit");
  assert.equal(existsSync(join(kitOutput, "lib/cli.js")), false);
  assert.equal(existsSync(join(kitOutput, "lib/index.js")), true);
  assert.equal(existsSync(join(kitOutput, "lib/worker.js")), true);
  assert.equal(existsSync(join(kitOutput, "lib/font-snapshot-worker.js")), true);
  assert.ok(readdirSync(join(kitOutput, "lib/chunks")).length > 0);

  // Verify real ESM/CJS imports resolve inside the relocated directory without repo node_modules.
  const probePath = join(stage, "probe.mjs");
  writeFileSync(
    probePath,
    `
      import { createRequire } from "node:module";
      import { chromium } from "playwright-core";
      import koffiEsm from "koffi";
      import koffiIndirectEsm from "koffi/indirect";
      import * as kit from "@deepseek-ai/libreoffice-kit";
      const require = createRequire(import.meta.url);
      const pwCoreBundle = require("playwright-core/lib/coreBundle");
      const koffiCjs = require("koffi");
      const koffiIndirectCjs = require("koffi/indirect");
      console.log(JSON.stringify({
        playwrightLaunch: typeof chromium.launchPersistentContext,
        playwrightVersion: pwCoreBundle.getPlaywrightVersion(),
        playwrightServerPage: typeof pwCoreBundle.server?.Page,
        playwrightInProcess: typeof pwCoreBundle.inprocess?.createInProcessPlaywright,
        koffiEsmVersion: koffiEsm.version,
        koffiCjsVersion: koffiCjs.version,
        koffiIndirectEsmVersion: koffiIndirectEsm.version,
        koffiIndirectCjsVersion: koffiIndirectCjs.version,
        kitExports: Object.keys(kit).length,
      }));
    `,
  );
  const output = execFileSync(process.execPath, [probePath], {
    cwd: stage,
    encoding: "utf8",
    env: { PATH: process.env.PATH },
  });
  const parsed = JSON.parse(output) as {
    playwrightLaunch: string;
    playwrightVersion: string;
    playwrightServerPage: string;
    playwrightInProcess: string;
    koffiEsmVersion: string;
    koffiCjsVersion: string;
    koffiIndirectEsmVersion: string;
    koffiIndirectCjsVersion: string;
    kitExports: number;
  };
  assert.equal(parsed.playwrightLaunch, "function");
  assert.equal(parsed.playwrightVersion, "1.66.1");
  assert.equal(parsed.playwrightServerPage, "function");
  assert.equal(parsed.playwrightInProcess, "function");
  assert.match(parsed.koffiEsmVersion, /^\d+\.\d+\.\d+/u);
  assert.equal(parsed.koffiCjsVersion, parsed.koffiEsmVersion);
  assert.equal(parsed.koffiIndirectEsmVersion, parsed.koffiEsmVersion);
  assert.equal(parsed.koffiIndirectCjsVersion, parsed.koffiEsmVersion);
  assert.ok(parsed.kitExports > 0);
});
