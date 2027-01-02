import { expectedWebPaths, isWebResource, webBuildCommand } from "./web-resources.mjs";
import { spawn } from "node:child_process";
import {
  chmod,
  copyFile,
  lstat,
  mkdir,
  readFile,
  readdir,
  readlink,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { isHostChunk, validateHostChunks } from "./host-chunks.mjs";
import { writeDistributionMetadata } from "./distribution-metadata.mjs";
import {
  DESKTOP_SHELL_VERSION_FILE,
  ELECTRON_RUNTIME_ALLOW_UNPINNED_ENV,
  electronRuntimeTargetKey,
  getPinnedElectronRuntimeIntegrity,
  isInstallerDesktopShellPath,
  verifyElectronRuntimeAgainstPinnedConfig,
  WINDOWS_SHELL_DIR_RELATIVE,
  WINDOWS_SHELL_EXECUTABLE_RELATIVE,
} from "./electron-runtime.mjs";
import {
  isPreinstalledHarnessPluginSharedChunk,
  preinstalledHarnessPluginPaths,
  validatePreinstalledHarnessPluginSharedChunks,
} from "./harness-plugins-metadata.mjs";
import {
  linuxGlibcCargoArguments,
  stripLinuxDebugInfo,
  verifyLinuxGlibcBaseline,
} from "./linux-glibc.mjs";
import {
  copyMacosAppBundle,
  createMacosShellInfoPlist,
  MACOS_SHELL_APP_RELATIVE,
  MACOS_SHELL_BUNDLE_PATHS,
  signMacosShellBundle,
  syncMacosLiveActivityExtensionVersion,
} from "./macos-shell-bundle.mjs";
import { ensureNodeArchive, extractNodeRuntime } from "./node-runtime.mjs";
import {
  stageDesktopShellAssets,
  stageDesktopShellFromCheckout,
  stageSharedJs,
} from "./shared-js.mjs";
import { parseReleaseArguments, releaseUsage } from "./targets.mjs";

const repositoryRoot = path.resolve(import.meta.dirname, "../..");
const runtimeLicenses = [
  {
    packageName: "@microsoft/copilot-sdk",
    license: "MIT",
    source: "scripts/release/licenses/copilot-sdk-2.0.11-MIT.txt",
    output: "Copilot-SDK-LICENSE.txt",
  },
  { packageName: "koffi", license: "MIT", source: "LICENSE.txt", output: "Koffi-LICENSE.txt" },
  {
    packageName: "lossless-json",
    license: "MIT",
    source: "LICENSE.md",
    output: "lossless-json-LICENSE.md",
  },
  {
    packageName: "vscode-jsonrpc",
    parentPackageName: "@microsoft/copilot-sdk",
    license: "MIT",
    source: "License.txt",
    output: "VSCode-JSONRPC-LICENSE.txt",
  },
  {
    packageName: "@deepseek-ai/cordis",
    license: "MIT",
    source: "LICENSE",
    output: "Cordis-LICENSE.txt",
  },
  {
    packageName: "@deepseek-ai/cosmokit",
    license: "MIT",
    source: "LICENSE",
    output: "Cosmokit-LICENSE.txt",
  },
  {
    packageName: "@agentclientprotocol/sdk",
    license: "Apache-2.0",
    source: "LICENSE",
    output: "Agent-Client-Protocol-SDK-LICENSE.txt",
  },
  {
    packageName: "@anthropic-ai/claude-agent-sdk",
    license: "SEE LICENSE IN README.md",
    source: "LICENSE.md",
    output: "Claude-Agent-SDK-LICENSE.md",
  },
  {
    packageName: "@anthropic-ai/sdk",
    license: "MIT",
    source: "LICENSE",
    output: "Anthropic-SDK-LICENSE.txt",
  },
  {
    packageName: "@modelcontextprotocol/sdk",
    license: "MIT",
    source: "LICENSE",
    output: "MCP-SDK-LICENSE.txt",
  },
  {
    packageName: "@opencode/client",
    license: "MIT",
    source: "scripts/release/licenses/opencode-client-2.0.16-MIT.txt",
    output: "OpenCode-v2-Client-LICENSE.txt",
  },
  {
    packageName: "@opencode-ai/sdk",
    license: "MIT",
    source: "scripts/release/licenses/opencode-ai-sdk-1.18.25-MIT.txt",
    output: "OpenCode-SDK-LICENSE.txt",
  },
  {
    packageName: "@qoder-ai/qoder-agent-sdk",
    license: "SEE LICENSE IN LICENSE",
    source: "LICENSE",
    output: "Qoder-Agent-SDK-LICENSE.txt",
  },
  {
    packageName: "@qodercn-ai/qodercn-agent-sdk",
    license: "SEE LICENSE IN LICENSE",
    source: "LICENSE",
    output: "QoderCN-Agent-SDK-LICENSE.txt",
  },
  {
    packageName: "@qwen-code/sdk",
    license: "Apache-2.0",
    source: "scripts/release/licenses/qwen-code-sdk-0.1.26-Apache-2.0.txt",
    output: "Qwen-Code-SDK-LICENSE.txt",
  },
  { packageName: "diff", license: "BSD-3-Clause", source: "LICENSE", output: "diff-LICENSE.txt" },
  {
    packageName: "entities",
    license: "BSD-2-Clause",
    source: "LICENSE",
    output: "entities-LICENSE.txt",
  },
  { packageName: "lucide", license: "ISC", source: "LICENSE", output: "lucide-LICENSE.txt" },
  { packageName: "parse5", license: "MIT", source: "LICENSE", output: "parse5-LICENSE.txt" },
  { packageName: "sucrase", license: "MIT", source: "LICENSE", output: "sucrase-LICENSE.txt" },
  {
    packageName: "tailwindcss",
    license: "MIT",
    source: "LICENSE",
    output: "tailwindcss-LICENSE.txt",
  },
  { packageName: "ws", license: "MIT", source: "LICENSE", output: "ws-LICENSE.txt" },
  { packageName: "zod", license: "MIT", source: "LICENSE", output: "zod-LICENSE.txt" },
];

export function npmReleaseCommand(
  args,
  platform = process.platform,
  environment = process.env,
  nodePath = process.execPath,
) {
  if (platform !== "win32") return { command: "npm", args };
  const npmExecPath = environment.npm_execpath;
  if (!npmExecPath) {
    throw new Error("Windows release builds must be started through npm so npm_execpath is set");
  }
  return { command: nodePath, args: [npmExecPath, ...args] };
}

export function releaseBuildCommands(
  target,
  platform = process.platform,
  environment = process.env,
  nodePath = process.execPath,
  { skipJsBuild = false } = {},
) {
  return [
    ...(skipJsBuild
      ? []
      : [
          {
            label: "TypeScript build",
            ...npmReleaseCommand(["run", "build:typescript"], platform, environment, nodePath),
          },
          {
            label: "Renderer build",
            ...npmReleaseCommand(["run", "build:renderer"], platform, environment, nodePath),
          },
        ]),
    {
      label: "Rust release build",
      command: "cargo",
      args: [
        ...(target.hostPlatform === "linux"
          ? linuxGlibcCargoArguments(target.rustTarget)
          : ["build", "--target", target.rustTarget]),
        "--release",
        "--locked",
        "--package",
        "codexhost-launcher",
        "--package",
        "codexhost-shim",
        "--package",
        "codexhost-updater",
        ...(target.hostPlatform === "win32" ? ["--package", "codexhost-screenshot"] : []),
      ],
    },
    // Linux releases have no native Desktop shell; Web and Codex Desktop remain the interfaces.
    ...(target.hostPlatform === "linux" || skipJsBuild
      ? []
      : [
          {
            label: "Desktop shell JS build",
            command: nodePath,
            args: ["apps/desktop-shell/scripts/build.mjs", "--js-only"],
          },
        ]),
  ];
}

async function runCommand({ label, command, args }, cwd = repositoryRoot) {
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

async function requireRegularFile(filePath, label) {
  const metadata = await lstat(filePath).catch((error) => {
    throw new Error(`${label} is unavailable: ${error.message}`);
  });
  if (!metadata.isFile() || metadata.isSymbolicLink()) {
    throw new Error(`${label} is not a regular file: ${filePath}`);
  }
  return metadata;
}

async function copyReleaseFile(source, destination, label, executable = false) {
  await requireRegularFile(source, label);
  await mkdir(path.dirname(destination), { recursive: true });
  await copyFile(source, destination);
  if (executable && process.platform !== "win32") await chmod(destination, 0o755);
}

async function productVersion(root) {
  const manifest = JSON.parse(await readFile(path.join(root, "package.json"), "utf8"));
  if (typeof manifest.version !== "string" || manifest.version.length === 0) {
    throw new Error("root package.json must define a release version");
  }
  return manifest.version;
}

export function numericPackageVersion(version) {
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/u.exec(version);
  if (!match) throw new Error(`release version '${version}' must start with major.minor.patch`);
  const numbers = match.slice(1).map(Number);
  if (numbers[0] > 255 || numbers[1] > 255 || numbers[2] > 65_535) {
    throw new Error(`release version '${version}' exceeds installer version limits`);
  }
  return numbers.join(".");
}

function packageManifest(value, packageName) {
  if (
    typeof value !== "object" ||
    value === null ||
    typeof value.license !== "string" ||
    typeof value.version !== "string"
  ) {
    throw new Error(`runtime package '${packageName}' has invalid license metadata`);
  }
  return value;
}

export function resolveRuntimeLicenseSource(root, dependency) {
  return path.resolve(root, dependency.source);
}

function resolveRuntimeDependencyRoot(root, dependency) {
  const hoisted = path.join(root, "node_modules", dependency.packageName);
  if (existsSync(path.join(hoisted, "package.json"))) return hoisted;
  if (dependency.parentPackageName) {
    const nested = path.join(
      root,
      "node_modules",
      dependency.parentPackageName,
      "node_modules",
      dependency.packageName,
    );
    if (existsSync(path.join(nested, "package.json"))) return nested;
  }
  return hoisted;
}

export async function writeThirdPartyNotices(root, payloadRoot) {
  const licensesDirectory = path.join(payloadRoot, "licenses");
  await mkdir(licensesDirectory, { recursive: true });
  const notices = [
    "codexhost third-party notices",
    "",
    "Node.js 24.24.0",
    "License: see licenses/Node.js-LICENSE.txt",
    "",
  ];
  for (const dependency of runtimeLicenses) {
    const dependencyRoot = resolveRuntimeDependencyRoot(root, dependency);
    const manifest = packageManifest(
      JSON.parse(await readFile(path.join(dependencyRoot, "package.json"), "utf8")),
      dependency.packageName,
    );
    if (manifest.license !== dependency.license) {
      throw new Error(
        `unexpected license metadata for runtime package '${dependency.packageName}'`,
      );
    }
    await copyReleaseFile(
      dependency.source.startsWith("scripts/release/licenses/")
        ? resolveRuntimeLicenseSource(root, dependency)
        : path.join(dependencyRoot, dependency.source),
      path.join(licensesDirectory, dependency.output),
      `${dependency.packageName} license`,
    );
    notices.push(
      `${dependency.packageName} ${manifest.version}`,
      `License: ${dependency.license}`,
      `License text: licenses/${dependency.output}`,
      "",
    );
  }
  await copyReleaseFile(
    path.join(root, "scripts", "release", "macos", "assets", "LICENSE-create-dmg-background.txt"),
    path.join(licensesDirectory, "create-dmg-background-LICENSE.txt"),
    "create-dmg background license",
  );
  notices.push(
    "create-dmg example installer background",
    "License: MIT",
    "License text: licenses/create-dmg-background-LICENSE.txt",
    "",
  );
  await copyReleaseFile(
    path.join(root, "scripts/release/licenses/desktop-screenshot-NOTICES.txt"),
    path.join(licensesDirectory, "DesktopScreenshot-NOTICES.txt"),
    "desktop screenshot native dependency notices",
  );
  notices.push(
    "Desktop screenshot native dependencies (Windows/macOS)",
    "License and copyright texts: licenses/DesktopScreenshot-NOTICES.txt",
    "",
  );
  await copyReleaseFile(
    path.join(root, "scripts/release/licenses/botark-MIT.txt"),
    path.join(licensesDirectory, "BotArk-LICENSE.txt"),
    "BotArk MIT license",
  );
  notices.push(
    "BotArk (qybaihe/botark) protocol references",
    "License: MIT",
    "License text: licenses/BotArk-LICENSE.txt",
    "",
  );
  await writeFile(
    path.join(payloadRoot, "THIRD_PARTY_NOTICES.txt"),
    `${notices.join("\n").trimEnd()}\n`,
    "utf8",
  );
}

export function expectedPayloadPaths(target) {
  const paths = [
    ...expectedWebPaths(target),
    `bin/codexhost${target.executableSuffix}`,
    `libexec/codexhost-chrome-host${target.executableSuffix}`,
    `libexec/codexhost-shim${target.executableSuffix}`,
    ...(target.hostPlatform === "win32"
      ? ["libexec/codexhost-node-repl.exe", "libexec/codexhost-screenshot.exe"]
      : []),
    ...(target.hostPlatform === "darwin"
      ? MACOS_SHELL_BUNDLE_PATHS
      : target.hostPlatform === "linux"
        ? []
        : [
            WINDOWS_SHELL_EXECUTABLE_RELATIVE,
            `${WINDOWS_SHELL_DIR_RELATIVE}/resources/app/bootstrap.cjs`,
            `${WINDOWS_SHELL_DIR_RELATIVE}/resources/app/shell/main.cjs`,
            `${WINDOWS_SHELL_DIR_RELATIVE}/resources/app/shell/${DESKTOP_SHELL_VERSION_FILE}`,
            `${WINDOWS_SHELL_DIR_RELATIVE}/resources/app/shell/preload/main-preload.cjs`,
            `${WINDOWS_SHELL_DIR_RELATIVE}/resources/app/shell/preload/extension-window-preload.cjs`,
          ]),
    `libexec/codexhost-updater${target.executableSuffix}`,
    `runtime/node${target.executableSuffix}`,
    "app/codexhost-distribution.json",
    "app/console-server.mjs",
    "app/console-web.js",
    "app/desktop-controller.mjs",
    "app/desktop-mcp-client.mjs",
    "app/host-runtime.mjs",
    "app/renderer-extension.js",
    ...preinstalledHarnessPluginPaths(),
    "licenses/Node.js-LICENSE.txt",
    "licenses/Copilot-SDK-LICENSE.txt",
    "licenses/Koffi-LICENSE.txt",
    "licenses/lossless-json-LICENSE.md",
    "licenses/VSCode-JSONRPC-LICENSE.txt",
    "licenses/Agent-Client-Protocol-SDK-LICENSE.txt",
    "licenses/Anthropic-SDK-LICENSE.txt",
    "licenses/Claude-Agent-SDK-LICENSE.md",
    "licenses/create-dmg-background-LICENSE.txt",
    "licenses/MCP-SDK-LICENSE.txt",
    "licenses/OpenCode-SDK-LICENSE.txt",
    "licenses/OpenCode-v2-Client-LICENSE.txt",
    "licenses/Qoder-Agent-SDK-LICENSE.txt",
    "licenses/QoderCN-Agent-SDK-LICENSE.txt",
    "licenses/Qwen-Code-SDK-LICENSE.txt",
    "licenses/Cordis-LICENSE.txt",
    "licenses/Cosmokit-LICENSE.txt",
    "licenses/diff-LICENSE.txt",
    "licenses/entities-LICENSE.txt",
    "licenses/lucide-LICENSE.txt",
    "licenses/parse5-LICENSE.txt",
    "licenses/sucrase-LICENSE.txt",
    "licenses/tailwindcss-LICENSE.txt",
    "licenses/ws-LICENSE.txt",
    "licenses/zod-LICENSE.txt",
    "licenses/DesktopScreenshot-NOTICES.txt",
    "licenses/BotArk-LICENSE.txt",
    "THIRD_PARTY_NOTICES.txt",
  ];
  if (target.hostPlatform === "win32") {
    paths.push(`bin/codexhost-start${target.executableSuffix}`);
  }
  return paths.sort();
}

function isPathInside(rootDir, candidatePath) {
  const relative = path.relative(rootDir, candidatePath);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

async function validateMacosShellSymlink(payloadRoot, absoluteLinkPath, relativeLinkPath) {
  const linkTarget = await readlink(absoluteLinkPath);
  if (path.isAbsolute(linkTarget)) {
    throw new Error(`release Payload contains an absolute symbolic link: ${relativeLinkPath}`);
  }
  const bundleRoot = path.resolve(payloadRoot, ...MACOS_SHELL_APP_RELATIVE.split("/"));
  const resolvedLexical = path.resolve(path.dirname(absoluteLinkPath), linkTarget);
  if (!isPathInside(bundleRoot, resolvedLexical)) {
    throw new Error(
      `release Payload symbolic link escapes ${MACOS_SHELL_APP_RELATIVE}: ${relativeLinkPath}`,
    );
  }
  let realBundleRoot;
  let realTarget;
  try {
    realBundleRoot = await realpath(bundleRoot);
    realTarget = await realpath(absoluteLinkPath);
  } catch {
    throw new Error(`release Payload contains a broken symbolic link: ${relativeLinkPath}`);
  }
  if (!isPathInside(realBundleRoot, realTarget)) {
    throw new Error(
      `release Payload symbolic link escapes ${MACOS_SHELL_APP_RELATIVE}: ${relativeLinkPath}`,
    );
  }
}

async function walkFiles(root, target, current = root) {
  const entries = await readdir(current, { withFileTypes: true });
  entries.sort((left, right) => left.name.localeCompare(right.name));
  const files = [];
  for (const entry of entries) {
    const absolute = path.join(current, entry.name);
    const relative = path.relative(root, absolute).split(path.sep).join("/");
    const metadata = await lstat(absolute);
    if (metadata.isSymbolicLink()) {
      if (
        target?.hostPlatform === "darwin" &&
        relative.startsWith(`${MACOS_SHELL_APP_RELATIVE}/`)
      ) {
        await validateMacosShellSymlink(root, absolute, relative);
        continue;
      }
      throw new Error(`release Payload contains a symbolic link: ${relative}`);
    }
    if (metadata.isDirectory()) files.push(...(await walkFiles(root, target, absolute)));
    else if (metadata.isFile()) files.push({ absolute, relative });
    else throw new Error(`release Payload contains a non-file: ${relative}`);
  }
  return files;
}

export async function validatePayload({ payloadRoot, target, root }) {
  const expected = expectedPayloadPaths(target);
  const files = await walkFiles(payloadRoot, target);
  const actual = files.map((file) => file.relative).sort();
  const missing = expected.filter((relative) => !actual.includes(relative));
  const extra = actual.filter(
    (relative) =>
      !expected.includes(relative) &&
      !isWebResource(relative, target) &&
      !isHostChunk(relative) &&
      !isPreinstalledHarnessPluginSharedChunk(relative) &&
      !isInstallerDesktopShellPath(relative, target),
  );
  if (missing.length > 0)
    throw new Error(`release Payload is missing files: ${missing.join(", ")}`);
  if (extra.length > 0) {
    throw new Error(`release Payload contains non-allowlist files: ${extra.join(", ")}`);
  }
  await validateHostChunks(payloadRoot, actual);
  await validatePreinstalledHarnessPluginSharedChunks({
    rootDirectory: payloadRoot,
    actualFiles: actual,
    label: "release Payload",
  });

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
      throw new Error(`release Payload file contains a forbidden reference: ${file.relative}`);
    }
  }
  return actual;
}

async function copyDirectoryTreeNoSymlinks(sourceDir, destinationDir, label) {
  const stats = await lstat(sourceDir).catch((error) => {
    throw new Error(`${label} is unavailable: ${error.message}`);
  });
  if (stats.isSymbolicLink() || !stats.isDirectory()) {
    throw new Error(`${label} must be a regular directory: ${sourceDir}`);
  }
  await mkdir(destinationDir, { recursive: true });
  const entries = await readdir(sourceDir, { withFileTypes: true });
  entries.sort((left, right) => left.name.localeCompare(right.name));
  for (const entry of entries) {
    const src = path.join(sourceDir, entry.name);
    const dst = path.join(destinationDir, entry.name);
    const meta = await lstat(src);
    if (meta.isSymbolicLink()) {
      throw new Error(`${label} contains a symbolic link: ${entry.name}`);
    }
    if (meta.isDirectory()) {
      await copyDirectoryTreeNoSymlinks(src, dst, label);
    } else if (meta.isFile()) {
      await copyFile(src, dst);
      if (process.platform !== "win32" && (meta.mode & 0o111) !== 0) {
        await chmod(dst, meta.mode & 0o777);
      }
    }
  }
}

async function stageEmbeddedShellCode({ root, reuseSharedJs, destinationDir, appVersion }) {
  const sharedDesktopShell = reuseSharedJs
    ? path.join(path.resolve(root, reuseSharedJs), "desktop-shell")
    : null;
  if (sharedDesktopShell && existsSync(sharedDesktopShell)) {
    await stageDesktopShellAssets({
      sourceDir: sharedDesktopShell,
      destinationDir,
      includeRuntimeInstaller: false,
      appVersion,
    });
    return;
  }
  await stageDesktopShellFromCheckout({
    repositoryRoot: root,
    destinationDir,
    includeRuntimeInstaller: false,
    appVersion,
  });
}

async function verifyStagedElectronRuntimeManifest({
  runtimeDir,
  target,
  electronRuntimeManifest,
  requireRuntimeIntegrity,
  allowUnpinnedRuntime,
  electronRuntimeConfig,
}) {
  const targetKey = electronRuntimeTargetKey(target);
  const candidates = [];
  if (electronRuntimeManifest) {
    candidates.push(path.resolve(electronRuntimeManifest));
  } else if (runtimeDir) {
    const resolvedDir = path.resolve(runtimeDir);
    candidates.push(
      path.join(resolvedDir, "desktop-shell-runtime.json"),
      path.join(resolvedDir, `desktop-shell-runtime-${targetKey}.json`),
    );
  }
  const manifestPath = candidates.find((candidate) => existsSync(candidate));
  if (manifestPath) {
    const raw = JSON.parse(await readFile(manifestPath, "utf8"));
    verifyElectronRuntimeAgainstPinnedConfig(raw, targetKey, {
      config: electronRuntimeConfig,
      requirePinned: requireRuntimeIntegrity,
      allowUnpinned: allowUnpinnedRuntime,
    });
    return;
  }
  if (requireRuntimeIntegrity) {
    const pinned = getPinnedElectronRuntimeIntegrity(targetKey, { config: electronRuntimeConfig });
    if (!pinned.pinned && !allowUnpinnedRuntime) {
      throw new Error(
        `Electron runtime integrity for '${targetKey}' is not pinned in scripts/release/electron-runtime-config.json (sha256 is empty). ` +
          `Publish the skeleton with build-electron-runtime.yml and lock sha256/size in electron-runtime-config.json, ` +
          `or set ${ELECTRON_RUNTIME_ALLOW_UNPINNED_ENV}=1 for bootstrap/local testing.`,
      );
    }
  }
}

function resolveElectronRuntimeBundleSource(runtimeDir, target) {
  if (!runtimeDir) {
    throw new Error(
      `Electron runtime skeleton directory is required for '${target.id}'; ` +
        "pass --electron-runtime-dir <dir> or set CODEXHOST_ELECTRON_RUNTIME_DIR",
    );
  }
  const resolved = path.resolve(runtimeDir);
  if (target.hostPlatform === "darwin") {
    if (path.basename(resolved) === "CodexHost.app" && existsSync(resolved)) {
      return resolved;
    }
    const nested = path.join(resolved, "CodexHost.app");
    if (existsSync(nested)) return nested;
    throw new Error(`CodexHost.app skeleton not found under ${resolved}`);
  }
  const nestedWin = path.join(resolved, "codexhost-shell");
  if (existsSync(path.join(nestedWin, "codexhost-shell.exe"))) {
    return nestedWin;
  }
  if (existsSync(path.join(resolved, "codexhost-shell.exe"))) {
    return resolved;
  }
  throw new Error(`codexhost-shell.exe skeleton not found under ${resolved}`);
}

export async function prepareReleasePayload({
  target,
  root = repositoryRoot,
  skipBuild = false,
  reuseSharedJs,
  electronRuntimeDir = process.env.CODEXHOST_ELECTRON_RUNTIME_DIR,
  electronRuntimeManifest = process.env.CODEXHOST_ELECTRON_RUNTIME_MANIFEST,
  requireRuntimeIntegrity = process.env.CODEXHOST_REQUIRE_ELECTRON_RUNTIME_INTEGRITY === "1",
  allowUnpinnedRuntime = process.env[ELECTRON_RUNTIME_ALLOW_UNPINNED_ENV] === "1",
  electronRuntimeConfig,
}) {
  if (target.hostPlatform !== process.platform) {
    throw new Error(
      `release target '${target.id}' requires host platform '${target.hostPlatform}', current host is '${process.platform}'`,
    );
  }
  if (!skipBuild) {
    for (const command of releaseBuildCommands(target, undefined, undefined, undefined, {
      skipJsBuild: Boolean(reuseSharedJs),
    }))
      await runCommand(command, root);
  }

  const version = await productVersion(root);
  const installerVersion = numericPackageVersion(version);
  const outputRoot = path.join(root, "build", "release", version, target.id);
  const payloadRoot = path.join(outputRoot, "payload");
  await rm(payloadRoot, { recursive: true, force: true });
  await mkdir(payloadRoot, { recursive: true });

  const rustOutput = path.join(root, "target", target.rustTarget, "release");
  await copyReleaseFile(
    path.join(rustOutput, `codexhost${target.executableSuffix}`),
    path.join(payloadRoot, "bin", `codexhost${target.executableSuffix}`),
    "release Launcher",
    true,
  );
  if (target.hostPlatform === "win32") {
    await copyReleaseFile(
      path.join(rustOutput, `codexhost-start${target.executableSuffix}`),
      path.join(payloadRoot, "bin", `codexhost-start${target.executableSuffix}`),
      "release Start Menu Launcher",
      true,
    );
  }
  await copyReleaseFile(
    path.join(rustOutput, `codexhost-shim${target.executableSuffix}`),
    path.join(payloadRoot, "libexec", `codexhost-shim${target.executableSuffix}`),
    "release Shim",
    true,
  );
  if (target.hostPlatform === "win32") {
    await copyReleaseFile(
      path.join(rustOutput, "codexhost-node-repl.exe"),
      path.join(payloadRoot, "libexec", "codexhost-node-repl.exe"),
      "release Desktop tool proxy",
      true,
    );
    await copyReleaseFile(
      path.join(rustOutput, "codexhost-screenshot.exe"),
      path.join(payloadRoot, "libexec", "codexhost-screenshot.exe"),
      "release Desktop screenshot helper",
      true,
    );
  }
  await copyReleaseFile(
    path.join(rustOutput, `codexhost-updater${target.executableSuffix}`),
    path.join(payloadRoot, "libexec", `codexhost-updater${target.executableSuffix}`),
    "release Updater",
    true,
  );
  await copyReleaseFile(
    path.join(rustOutput, `codexhost-chrome-host${target.executableSuffix}`),
    path.join(payloadRoot, "libexec", `codexhost-chrome-host${target.executableSuffix}`),
    "release Chrome Native Messaging host",
    true,
  );
  if (target.hostPlatform === "darwin") {
    await verifyStagedElectronRuntimeManifest({
      runtimeDir: electronRuntimeDir,
      target,
      electronRuntimeManifest,
      requireRuntimeIntegrity,
      allowUnpinnedRuntime,
      electronRuntimeConfig,
    });
    const skeletonApp = resolveElectronRuntimeBundleSource(electronRuntimeDir, target);
    const destinationApp = path.join(payloadRoot, ...MACOS_SHELL_APP_RELATIVE.split("/"));
    await copyMacosAppBundle(skeletonApp, destinationApp);
    await stageEmbeddedShellCode({
      root,
      reuseSharedJs,
      destinationDir: path.join(destinationApp, "Contents", "Resources", "app", "shell"),
      appVersion: version,
    });
    await writeFile(
      path.join(destinationApp, "Contents", "Info.plist"),
      createMacosShellInfoPlist(version),
      "utf8",
    );
    await syncMacosLiveActivityExtensionVersion(destinationApp, version);
    signMacosShellBundle(destinationApp);
  } else if (target.hostPlatform === "linux") {
    stripLinuxDebugInfo({ packageRoot: payloadRoot });
    verifyLinuxGlibcBaseline({ packageRoot: payloadRoot });
  } else {
    await verifyStagedElectronRuntimeManifest({
      runtimeDir: electronRuntimeDir,
      target,
      electronRuntimeManifest,
      requireRuntimeIntegrity,
      allowUnpinnedRuntime,
      electronRuntimeConfig,
    });
    const skeletonDir = resolveElectronRuntimeBundleSource(electronRuntimeDir, target);
    const destinationShellDir = path.join(payloadRoot, ...WINDOWS_SHELL_DIR_RELATIVE.split("/"));
    await copyDirectoryTreeNoSymlinks(
      skeletonDir,
      destinationShellDir,
      "Windows Electron runtime skeleton",
    );
    await stageEmbeddedShellCode({
      root,
      reuseSharedJs,
      destinationDir: path.join(destinationShellDir, "resources", "app", "shell"),
      appVersion: version,
    });
  }

  if (reuseSharedJs) {
    await stageSharedJs({
      sharedJsRoot: path.resolve(root, reuseSharedJs),
      destinationRoot: payloadRoot,
      target,
      distribution: "installer",
      version,
    });
  } else {
    const { buildPreinstalledHarnessPlugins } = await import("./harness-plugins.mjs");
    await runCommand(
      {
        label: "production Host Bundle build",
        command: process.execPath,
        args: [
          "packages/host-runtime/scripts/build-release.mjs",
          "--output",
          path.join(payloadRoot, "app", "host-runtime.mjs"),
        ],
      },
      root,
    );
    await buildPreinstalledHarnessPlugins({
      repositoryRoot: root,
      outputDirectory: path.join(payloadRoot, "app", "plugins"),
    });
    await runCommand(
      {
        label: "Desktop Controller Bundle build",
        command: process.execPath,
        args: [
          "packages/desktop-control/scripts/build-release.mjs",
          "--output",
          path.join(payloadRoot, "app", "desktop-controller.mjs"),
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
          path.join(payloadRoot, "app", "console-server.mjs"),
        ],
      },
      root,
    );
    await copyReleaseFile(
      path.join(root, "packages", "renderer-extension", "dist", "production.js"),
      path.join(payloadRoot, "app", "renderer-extension.js"),
      "production Renderer Bundle",
    );
    await copyReleaseFile(
      path.join(root, "packages", "renderer-extension", "dist", "console.js"),
      path.join(payloadRoot, "app", "console-web.js"),
      "console page Bundle",
    );
    await writeDistributionMetadata(path.join(payloadRoot, "app", "codexhost-distribution.json"), {
      version,
      distribution: "installer",
      target: target.id,
    });
  }

  const archivePath = await ensureNodeArchive({
    target,
    cacheDirectory: path.join(root, ".codexhost", "release-cache", "node"),
  });
  await extractNodeRuntime({ target, archivePath, payloadRoot });
  if (!reuseSharedJs) {
    await runCommand(webBuildCommand(path.join(payloadRoot, "app"), target), root);
    await writeThirdPartyNotices(root, payloadRoot);
  }
  await validatePayload({ payloadRoot, target, root });
  return { version, installerVersion, outputRoot, payloadRoot };
}

async function requireNonEmptyArtifact(artifactPath) {
  const metadata = await requireRegularFile(artifactPath, "release artifact");
  if (metadata.size === 0) throw new Error(`release artifact is empty: ${artifactPath}`);
}

export function releaseArtifactExtension(target) {
  if (target.hostPlatform === "darwin") return ".dmg";
  if (target.hostPlatform === "win32") return ".exe";
  return ".tar.gz";
}

// The archive holds one versioned top-level directory, so extraction never spills into the
// destination; the Updater relies on that single root when it stages an update.
export function linuxArchiveCommand({ payloadRoot, artifactPath, rootName }) {
  return {
    label: "Linux archive packaging",
    command: "tar",
    args: [
      "--create",
      "--gzip",
      "--file",
      artifactPath,
      "--sort=name",
      "--owner=0",
      "--group=0",
      "--numeric-owner",
      "--directory",
      path.dirname(payloadRoot),
      `--transform=s,^${path.basename(payloadRoot)},${rootName},`,
      path.basename(payloadRoot),
    ],
  };
}

export async function packageReleaseTarget({
  target,
  root = repositoryRoot,
  skipBuild = false,
  reuseSharedJs,
  electronRuntimeDir = process.env.CODEXHOST_ELECTRON_RUNTIME_DIR,
}) {
  const prepared = await prepareReleasePayload({
    target,
    root,
    skipBuild,
    reuseSharedJs,
    electronRuntimeDir,
  });
  const artifactName = `codexhost-${prepared.version}-${target.id}`;
  const artifactBase = path.join(prepared.outputRoot, artifactName);
  const artifactPath = `${artifactBase}${releaseArtifactExtension(target)}`;
  const priorExtensions =
    target.hostPlatform === "darwin"
      ? [".app.zip", ".dmg"]
      : target.hostPlatform === "win32"
        ? [".msi", ".exe"]
        : [".tar.gz"];
  await Promise.all(
    priorExtensions.map((suffix) => rm(`${artifactBase}${suffix}`, { force: true })),
  );

  if (target.hostPlatform === "linux") {
    await runCommand(
      linuxArchiveCommand({
        payloadRoot: prepared.payloadRoot,
        artifactPath,
        rootName: artifactName,
      }),
      root,
    );
  } else if (target.hostPlatform === "darwin") {
    await runCommand(
      {
        label: "macOS DMG packaging",
        command: "bash",
        args: [
          path.join(root, "scripts", "release", "macos", "package.sh"),
          prepared.payloadRoot,
          path.join(prepared.outputRoot, "codexhost.app"),
          artifactPath,
          prepared.installerVersion,
        ],
      },
      root,
    );
  } else {
    await runCommand(
      {
        label: "Windows installer packaging",
        command: "pwsh",
        args: [
          "-NoProfile",
          "-File",
          path.join(root, "scripts", "release", "windows", "package.ps1"),
          "-PayloadRoot",
          prepared.payloadRoot,
          "-OutputPath",
          artifactPath,
          "-Version",
          prepared.installerVersion,
          "-Architecture",
          target.installerArchitecture,
        ],
      },
      root,
    );
  }

  await requireNonEmptyArtifact(artifactPath);
  return { ...prepared, artifactPath };
}

export async function runReleaseCli(arguments_) {
  const parsed = parseReleaseArguments(arguments_);
  if (parsed.help) {
    console.log(releaseUsage());
    return;
  }
  const result = await packageReleaseTarget({
    target: parsed.target,
    skipBuild: parsed.skipBuild,
    reuseSharedJs: parsed.reuseSharedJs,
    electronRuntimeDir: parsed.electronRuntimeDir,
  });
  console.log(`payload=${result.payloadRoot}`);
  console.log(`artifact=${result.artifactPath}`);
}

const invoked = process.argv[1] ? pathToFileURL(path.resolve(process.argv[1])).href : null;
if (invoked === import.meta.url) {
  runReleaseCli(process.argv.slice(2)).catch((error) => {
    console.error(`codexhost release: ${error instanceof Error ? error.message : error}`);
    process.exitCode = 1;
  });
}
