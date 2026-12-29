/**
 * Build the platform-shared JS release artifact once on Ubuntu so all 6 target packagers
 * can assemble installers and npm packages using pure `node:*` without `npm ci`.
 */
import { spawn } from "node:child_process";
import { copyFile, lstat, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

import {
  buildPreinstalledHarnessPlugins,
  relativeModuleSpecifiers as tsRelativeModuleSpecifiers,
  validatePreinstalledHarnessPluginSharedChunks,
} from "./harness-plugins.mjs";
import { validateHostChunks } from "./host-chunks.mjs";
import { writeThirdPartyNotices as writeNpmThirdPartyNotices } from "./prepare-npm.mjs";
import {
  npmReleaseCommand,
  writeThirdPartyNotices as writeInstallerThirdPartyNotices,
} from "./prepare-payload.mjs";
import {
  SHARED_JS_MANIFEST_FILE,
  SHARED_JS_SCHEMA_VERSION,
  stageDesktopShellFromCheckout,
  targetPlatformKey,
} from "./shared-js.mjs";
import { releaseTarget, supportedReleaseTargets } from "./targets.mjs";
import { sharedWebBuildCommand } from "./web-resources.mjs";

const defaultRoot = path.resolve(import.meta.dirname, "../..");

async function runCommand({ label, command, args }, cwd = defaultRoot) {
  await new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, stdio: "inherit", windowsHide: true });
    child.on("error", (error) => reject(new Error(`${label} could not start: ${error.message}`)));
    child.on("exit", (code, signal) => {
      if (code === 0) resolve();
      else
        reject(new Error(`${label} failed with ${signal ? `signal ${signal}` : `status ${code}`}`));
    });
  });
}

async function copyRegularFile(source, destination, label) {
  const metadata = await lstat(source).catch((error) => {
    throw new Error(`${label} is unavailable: ${error.message}`);
  });
  if (!metadata.isFile() || metadata.isSymbolicLink()) {
    throw new Error(`${label} is not a regular file: ${source}`);
  }
  await mkdir(path.dirname(destination), { recursive: true });
  await copyFile(source, destination);
}

async function walkFiles(root, current = root) {
  const entries = await readdir(current, { withFileTypes: true });
  entries.sort((left, right) => left.name.localeCompare(right.name));
  const files = [];
  for (const entry of entries) {
    const absolute = path.join(current, entry.name);
    const relative = path.relative(root, absolute).split(path.sep).join("/");
    const metadata = await lstat(absolute);
    if (metadata.isSymbolicLink()) {
      throw new Error(`shared JS bundle contains a symbolic link: ${relative}`);
    }
    if (metadata.isDirectory()) files.push(...(await walkFiles(root, absolute)));
    else if (metadata.isFile()) files.push({ absolute, relative });
    else throw new Error(`shared JS bundle contains a non-file: ${relative}`);
  }
  return files;
}

async function productVersion(root) {
  const manifest = JSON.parse(await readFile(path.join(root, "package.json"), "utf8"));
  if (typeof manifest.version !== "string" || manifest.version.length === 0) {
    throw new Error("root package.json must define a release version");
  }
  return manifest.version;
}

export function parseBuildSharedJsArguments(arguments_) {
  let output;
  let skipPrereqs = false;
  let targets;
  for (let index = 0; index < arguments_.length; index += 1) {
    const argument = arguments_[index];
    if (argument === "--help" || argument === "-h") return { help: true };
    if (argument === "--skip-prereqs") {
      skipPrereqs = true;
      continue;
    }
    if (argument === "--output") {
      if (output !== undefined) throw new Error("--output may only be provided once");
      output = arguments_[++index];
      if (!output) throw new Error("--output requires a value");
      continue;
    }
    if (argument.startsWith("--output=")) {
      if (output !== undefined) throw new Error("--output may only be provided once");
      output = argument.slice("--output=".length);
      if (!output) throw new Error("--output requires a value");
      continue;
    }
    if (argument === "--targets") {
      if (targets !== undefined) throw new Error("--targets may only be provided once");
      const raw = arguments_[++index];
      if (!raw) throw new Error("--targets requires a value");
      targets = raw
        .split(",")
        .map((value) => value.trim())
        .filter(Boolean);
      continue;
    }
    if (argument.startsWith("--targets=")) {
      if (targets !== undefined) throw new Error("--targets may only be provided once");
      const raw = argument.slice("--targets=".length);
      if (!raw) throw new Error("--targets requires a value");
      targets = raw
        .split(",")
        .map((value) => value.trim())
        .filter(Boolean);
      continue;
    }
    throw new Error(`unknown shared JS build option: ${argument}`);
  }
  if (!output) throw new Error("--output is required");
  const resolvedTargets = (targets ?? supportedReleaseTargets()).map((name) => releaseTarget(name));
  if (resolvedTargets.length === 0) throw new Error("--targets must include at least one target");
  return { help: false, output, skipPrereqs, targets: resolvedTargets };
}

export async function validateSharedJsBundle({ outputRoot, targets, root = defaultRoot }) {
  const files = await walkFiles(outputRoot);
  const actual = files.map((file) => file.relative).sort();

  // Run full TypeScript AST verification on host chunks and plugin shared chunks while TS is installed.
  await validateHostChunks(outputRoot, actual, { extractSpecifiers: tsRelativeModuleSpecifiers });
  await validatePreinstalledHarnessPluginSharedChunks({
    rootDirectory: outputRoot,
    actualFiles: actual,
    label: "shared JS bundle",
    root,
  });

  const actualSet = new Set(actual);
  for (const required of [
    "app/host-runtime.mjs",
    "app/desktop-mcp-client.mjs",
    "app/desktop-controller.mjs",
    "app/console-server.mjs",
    "app/extension-cli.mjs",
    "app/renderer-extension.js",
    "app/console-web.js",
    "app/web-server.mjs",
    "app/web/index.html",
    "app/web/asset-integrity.json",
    "app/web/plugins.json",
    "app/web/client-runtime-versions.json",
    "app/web-modules/server.mjs",
    "app/web-modules/subprocess-runner.mjs",
    "app/web-modules/office-engines.json",
    "desktop-shell/main.cjs",
    "desktop-shell/shell-version.json",
    "desktop-shell/preload/main-preload.cjs",
    "desktop-shell/preload/extension-window-preload.cjs",
    "desktop-shell/runtime-installer.mjs",
    "desktop-shell/ui/loading.html",
    "desktop-shell/ui/onboarding.html",
    "notices/installer/THIRD_PARTY_NOTICES.txt",
    "notices/npm/THIRD_PARTY_NOTICES.txt",
  ]) {
    if (!actualSet.has(required)) {
      throw new Error(`shared JS bundle is missing required file: ${required}`);
    }
  }

  for (const target of targets) {
    const platformKey = targetPlatformKey(target);
    const koffiManifest = `platform-deps/${platformKey}/node_modules/@koromix/koffi-${platformKey}/package.json`;
    const ptyBinary = `platform-deps/${platformKey}/node_modules/node-pty/prebuilds/${platformKey}/${target.hostPlatform === "win32" ? "conpty.node" : "pty.node"}`;
    for (const required of [koffiManifest, ptyBinary]) {
      if (!actualSet.has(required)) {
        throw new Error(`shared JS bundle is missing target dependency: ${required}`);
      }
    }
  }

  for (const file of files.filter((entry) => /\.(?:js|md|mjs|txt)$/u.test(entry.relative))) {
    const text = await readFile(file.absolute, "utf8");
    const forbiddenReferences = [root];
    if (
      [
        "app/console-server.mjs",
        "app/console-web.js",
        "app/desktop-controller.mjs",
        "app/desktop-mcp-client.mjs",
        "app/renderer-extension.js",
      ].includes(file.relative)
    ) {
      forbiddenReferences.push("@anthropic-ai/", "@codexhost/adapter-claude-code");
    }
    if (forbiddenReferences.some((reference) => text.includes(reference))) {
      throw new Error(`shared JS bundle file contains a forbidden reference: ${file.relative}`);
    }
  }

  return actual;
}

export async function buildSharedJsBundle({
  outputDirectory,
  root = defaultRoot,
  skipPrereqs = false,
  targets = supportedReleaseTargets().map((name) => releaseTarget(name)),
}) {
  if (!skipPrereqs) {
    await runCommand(
      { label: "TypeScript build", ...npmReleaseCommand(["run", "build:typescript"]) },
      root,
    );
    await runCommand(
      { label: "Renderer build", ...npmReleaseCommand(["run", "build:renderer"]) },
      root,
    );
    await runCommand(
      {
        label: "Desktop shell JS build",
        command: process.execPath,
        args: ["apps/desktop-shell/scripts/build.mjs", "--js-only"],
      },
      root,
    );
  }

  const version = await productVersion(root);
  const outputRoot = path.resolve(root, outputDirectory);
  const appRoot = path.join(outputRoot, "app");
  const platformDepsRoot = path.join(outputRoot, "platform-deps");
  const installerNoticesRoot = path.join(outputRoot, "notices", "installer");
  const npmNoticesRoot = path.join(outputRoot, "notices", "npm");

  await rm(outputRoot, { recursive: true, force: true });
  await mkdir(appRoot, { recursive: true });

  await runCommand(
    {
      label: "production Host Bundle build",
      command: process.execPath,
      args: [
        "packages/host-runtime/scripts/build-release.mjs",
        "--output",
        path.join(appRoot, "host-runtime.mjs"),
      ],
    },
    root,
  );
  await buildPreinstalledHarnessPlugins({
    repositoryRoot: root,
    outputDirectory: path.join(appRoot, "plugins"),
  });
  await runCommand(
    {
      label: "Desktop Controller Bundle build",
      command: process.execPath,
      args: [
        "packages/desktop-control/scripts/build-release.mjs",
        "--output",
        path.join(appRoot, "desktop-controller.mjs"),
      ],
    },
    root,
  );
  await runCommand(
    {
      label: "Console Server Bundle build",
      command: process.execPath,
      args: [
        "packages/console-server/scripts/build-release.mjs",
        "--output",
        path.join(appRoot, "console-server.mjs"),
      ],
    },
    root,
  );
  await runCommand(
    {
      label: "Extension CLI Bundle build",
      command: process.execPath,
      args: [
        "packages/extension-cli/scripts/build-release.mjs",
        "--output",
        path.join(appRoot, "extension-cli.mjs"),
      ],
    },
    root,
  );
  await copyRegularFile(
    path.join(root, "packages", "renderer-extension", "dist", "production.js"),
    path.join(appRoot, "renderer-extension.js"),
    "production Renderer Bundle",
  );
  await copyRegularFile(
    path.join(root, "packages", "renderer-extension", "dist", "console.js"),
    path.join(appRoot, "console-web.js"),
    "console page Bundle",
  );

  await runCommand(
    sharedWebBuildCommand({
      app: appRoot,
      platformDepsOutput: platformDepsRoot,
      targets,
    }),
    root,
  );

  await stageDesktopShellFromCheckout({
    repositoryRoot: root,
    destinationDir: path.join(outputRoot, "desktop-shell"),
    includeRuntimeInstaller: true,
    appVersion: version,
  });

  await writeInstallerThirdPartyNotices(root, installerNoticesRoot);
  await writeNpmThirdPartyNotices(root, npmNoticesRoot);

  await validateSharedJsBundle({ outputRoot, targets, root });

  const manifest = {
    schemaVersion: SHARED_JS_SCHEMA_VERSION,
    version,
    targets: targets.map((target) => target.id),
  };
  await writeFile(
    path.join(outputRoot, SHARED_JS_MANIFEST_FILE),
    `${JSON.stringify(manifest, null, 2)}\n`,
    "utf8",
  );

  return { outputRoot, version, targets: manifest.targets };
}

export async function runBuildSharedJsCli(arguments_) {
  const parsed = parseBuildSharedJsArguments(arguments_);
  if (parsed.help) {
    console.log(
      "usage: node scripts/release/build-shared-js.mjs --output <directory> [--skip-prereqs] [--targets <target,...>]",
    );
    return;
  }
  const result = await buildSharedJsBundle({
    outputDirectory: parsed.output,
    skipPrereqs: parsed.skipPrereqs,
    targets: parsed.targets,
  });
  console.log(`shared_js=${result.outputRoot}`);
  console.log(`version=${result.version}`);
  console.log(`targets=${result.targets.join(",")}`);
}

const invoked = process.argv[1] ? pathToFileURL(path.resolve(process.argv[1])).href : null;
if (invoked === import.meta.url) {
  runBuildSharedJsCli(process.argv.slice(2)).catch((error) => {
    console.error(`codexhost shared JS build: ${error instanceof Error ? error.message : error}`);
    process.exitCode = 1;
  });
}
