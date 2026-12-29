import { expectedWebPaths, isWebResource, webBuildCommand } from "./web-resources.mjs";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import {
  chmod,
  copyFile,
  lstat,
  mkdir,
  readFile,
  readdir,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { isHostChunk, validateHostChunks } from "./host-chunks.mjs";
import { writeDistributionMetadata } from "./distribution-metadata.mjs";
import {
  buildDesktopShellRuntimeManifest,
  DESKTOP_SHELL_REQUIRED_APP_PATHS,
  DESKTOP_SHELL_VERSION_FILE,
  ELECTRON_RUNTIME_ALLOW_UNPINNED_ENV,
  ELECTRON_RUNTIME_APP_DIR_RELATIVE,
  ELECTRON_RUNTIME_MANIFEST_RELATIVE,
  electronRuntimeTargetKey,
  isDesktopShellAppResource,
  isForbiddenNpmDesktopBinary,
  validateDesktopShellRuntimeManifest,
  verifyElectronRuntimeAgainstPinnedConfig,
  WINDOWS_SHELL_DIR_RELATIVE,
} from "./electron-runtime.mjs";
import {
  isPreinstalledHarnessPluginSharedChunk,
  preinstalledHarnessPluginPaths,
  validatePreinstalledHarnessPluginSharedChunks,
} from "./harness-plugins-metadata.mjs";
import { linuxGlibcCargoArguments, stripLinuxDebugInfo } from "./linux-glibc.mjs";
import { MACOS_APP_ENTITLEMENTS_PATH } from "./macos-shell-bundle.mjs";
import {
  NPM_PACKAGE_NAME,
  NPM_PLATFORM_PACKAGE_NAMES,
  npmPlatformPackageName,
  npmTarballFileName,
} from "./npm-artifacts.mjs";
import {
  stageAppFromPayload,
  stageDesktopShellAssets,
  stageDesktopShellFromCheckout,
  stageSharedJs,
} from "./shared-js.mjs";
import { existsSync } from "node:fs";
import { hostReleaseTarget, npmReleaseUsage, releaseTargetForHost } from "./targets.mjs";

export { NPM_PACKAGE_NAME, NPM_PLATFORM_PACKAGE_NAMES, npmPlatformPackageName, npmTarballFileName };

const repositoryRoot = path.resolve(import.meta.dirname, "../..");

export const NPM_RUNTIME_PLATFORM_PACKAGES = Object.freeze({
  "darwin-arm64": NPM_PLATFORM_PACKAGE_NAMES["macos-arm64"],
  "darwin-x64": NPM_PLATFORM_PACKAGE_NAMES["macos-x64"],
  "win32-x64": NPM_PLATFORM_PACKAGE_NAMES["windows-x64"],
  "win32-arm64": NPM_PLATFORM_PACKAGE_NAMES["windows-arm64"],
  "linux-x64": NPM_PLATFORM_PACKAGE_NAMES["linux-x64"],
  "linux-arm64": NPM_PLATFORM_PACKAGE_NAMES["linux-arm64"],
});
// Published packages keep the repository's minimum Node.js version but no upper
// bound: newer host runtimes are accepted. Bundled plugins import node:sqlite,
// which older Node.js releases do not provide.
export function minimumNodeVersionFromEngines(range) {
  const versions = [...String(range ?? "").matchAll(/>=\s*v?(\d+)\.(\d+)\.(\d+)/gu)].map((match) =>
    match.slice(1, 4).map(Number),
  );
  if (versions.length === 0) throw new Error(`engines.node has no minimum version: ${range}`);
  versions.sort((left, right) => left[0] - right[0] || left[1] - right[1] || left[2] - right[2]);
  return versions[0].join(".");
}

export const NPM_MINIMUM_NODE_VERSION = minimumNodeVersionFromEngines(
  JSON.parse(readFileSync(path.join(repositoryRoot, "package.json"), "utf8")).engines?.node,
);
// Node.js 23.x lacks parts of node:sqlite that bundled plugins import (the module is flagged
// before 23.4.0 and sqlite.backup arrives in 23.8.0); the repository engines skip 23.x too.
export const NPM_NODE_EXCLUDED_RANGE = Object.freeze({ from: "23.0.0", to: "24.0.0" });
function compareNodeVersions(left, right) {
  const a = left.split(".").map(Number);
  const b = right.split(".").map(Number);
  return a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
}
export const NPM_NODE_ENGINE =
  compareNodeVersions(NPM_MINIMUM_NODE_VERSION, NPM_NODE_EXCLUDED_RANGE.from) < 0
    ? `>=${NPM_MINIMUM_NODE_VERSION} <${NPM_NODE_EXCLUDED_RANGE.from} || >=${NPM_NODE_EXCLUDED_RANGE.to}`
    : `>=${compareNodeVersions(NPM_MINIMUM_NODE_VERSION, NPM_NODE_EXCLUDED_RANGE.to) < 0 ? NPM_NODE_EXCLUDED_RANGE.to : NPM_MINIMUM_NODE_VERSION}`;
export const NPM_NODE_REQUIREMENT = `Node.js ${NPM_MINIMUM_NODE_VERSION} or later, except 23.x`;

export const NPM_PACKAGE_DESCRIPTION =
  "Run Pi and Claude Code as first-class external harnesses inside Codex Desktop.";

const runtimeLicenses = [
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

export function npmReleaseBuildCommands(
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
    ...(target.hostPlatform !== "linux" && !skipJsBuild
      ? [
          {
            label: "Desktop shell JS build",
            command: nodePath,
            args: ["apps/desktop-shell/scripts/build.mjs", "--js-only"],
          },
        ]
      : []),
  ];
}

export function npmPackCommand(
  platform = process.platform,
  environment = process.env,
  nodePath = process.execPath,
) {
  return npmReleaseCommand(["pack"], platform, environment, nodePath);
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

export function npmPackageOs(target) {
  if (target.hostPlatform === "darwin") return ["darwin"];
  if (target.hostPlatform === "win32") return ["win32"];
  if (target.hostPlatform === "linux") return ["linux"];
  throw new Error(`unsupported npm package platform: ${target.hostPlatform}`);
}

export function npmPackageCpu(target) {
  const architecture = target.installerArchitecture;
  if (architecture === "arm64") return ["arm64"];
  if (architecture === "x64") return ["x64"];
  throw new Error(`unsupported npm package architecture: ${architecture}`);
}

export function expectedNpmPackagePaths(target) {
  return [
    ...expectedWebPaths(target),
    "package.json",
    "README.md",
    `bin/codexhost${target.executableSuffix}`,
    `libexec/codexhost-shim${target.executableSuffix}`,
    ...(target.hostPlatform === "win32"
      ? ["libexec/codexhost-node-repl.exe", "libexec/codexhost-screenshot.exe"]
      : []),
    ...(target.hostPlatform !== "linux"
      ? [ELECTRON_RUNTIME_MANIFEST_RELATIVE, ...DESKTOP_SHELL_REQUIRED_APP_PATHS]
      : []),
    `libexec/codexhost-updater${target.executableSuffix}`,
    "app/codexhost-distribution.json",
    "app/console-server.mjs",
    "app/console-web.js",
    "app/extension-cli.mjs",
    "app/desktop-controller.mjs",
    "app/desktop-mcp-client.mjs",
    "app/host-runtime.mjs",
    "app/renderer-extension.js",
    ...preinstalledHarnessPluginPaths(),
    "licenses/Anthropic-SDK-LICENSE.txt",
    "licenses/Agent-Client-Protocol-SDK-LICENSE.txt",
    "licenses/Claude-Agent-SDK-LICENSE.md",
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
    "licenses/tailwindcss-LICENSE.txt",
    "licenses/ws-LICENSE.txt",
    "licenses/zod-LICENSE.txt",
    "licenses/DesktopScreenshot-NOTICES.txt",
    "THIRD_PARTY_NOTICES.txt",
  ].sort();
}

export function createNpmPackageManifest({ version, target }) {
  return {
    name: npmPlatformPackageName(target),
    version,
    description: NPM_PACKAGE_DESCRIPTION,
    type: "module",
    files: [
      "bin/**",
      "libexec/**",
      "app/**",
      "licenses/**",
      "README.md",
      "THIRD_PARTY_NOTICES.txt",
    ],
    engines: {
      node: NPM_NODE_ENGINE,
    },
    os: npmPackageOs(target),
    cpu: npmPackageCpu(target),
    keywords: ["codex", "codexhost", "pi", "claude-code", "agent", "harness"],
    repository: {
      type: "git",
      url: "git+https://github.com/BytePioneer-AI/codex-host.git",
    },
    bugs: {
      url: "https://github.com/BytePioneer-AI/codex-host/issues",
    },
    homepage: "https://github.com/BytePioneer-AI/codex-host#readme",
    publishConfig: {
      access: "public",
    },
  };
}

export function createNpmBinLauncherSource({ version }) {
  return `#!/usr/bin/env node
import { spawn } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const version = ${JSON.stringify(version)};
const minimumNodeVersion = ${JSON.stringify(NPM_MINIMUM_NODE_VERSION)};
const excludedNodeRange = ${JSON.stringify(NPM_NODE_EXCLUDED_RANGE)};
const userArguments = process.argv.slice(2);
{
  const compare = (left, right) => {
    const a = left.split(".").map(Number);
    const b = right.split(".").map(Number);
    return a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
  };
  const current = process.versions.node;
  if (
    compare(current, minimumNodeVersion) < 0 ||
    (compare(current, excludedNodeRange.from) >= 0 &&
      compare(current, excludedNodeRange.to) < 0)
  ) {
    console.error(
      \`codexhost: Node.js \${current} is not supported; ${NPM_PACKAGE_NAME} requires ${NPM_NODE_REQUIREMENT}.\`,
    );
    process.exit(1);
  }
}
const repositoryUrl = "https://github.com/BytePioneer-AI/codex-host";
const startupTraceStartedAt = Date.now();
function startupTrace(stage) {
  if (process.env.CODEXHOST_STARTUP_TRACE !== "1") return;
  console.error(
    "[codexhost startup +" + (Date.now() - startupTraceStartedAt) + "ms] npm: " + stage,
  );
}
function printStarPrompt() {
  const locale =
    process.env.LC_ALL ??
    process.env.LC_MESSAGES ??
    process.env.LANG ??
    Intl.DateTimeFormat().resolvedOptions().locale;
  const prompt = /^zh(?:[_-]|$)/iu.test(locale)
    ? "⭐ 如果这个项目对你有帮助，请给我们一个 Star ⭐"
    : "⭐ If this project helps you, please give us a Star ⭐";
  const useColor =
    process.stdout.isTTY && process.env.NO_COLOR === undefined && process.env.TERM !== "dumb";
  if (useColor) {
    console.log(
      "\\u001B[33m" + prompt + "\\u001B[0m\\n\\u001B[36m" + repositoryUrl + "\\u001B[0m",
    );
    return;
  }
  console.log(prompt + "\\n" + repositoryUrl);
}
if (
  userArguments.length === 1 &&
  (userArguments[0] === "--version" || userArguments[0] === "-v" || userArguments[0] === "-V")
) {
  console.log(version);
  process.exit(0);
}
if (userArguments.length === 0 || userArguments[0] === "launch") {
  printStarPrompt();
}
startupTrace("entry");

const platformPackages = ${JSON.stringify(NPM_RUNTIME_PLATFORM_PACKAGES, null, 2)};
const platformKey = \`\${process.platform}-\${process.arch}\`;
const platformPackage = platformPackages[platformKey];
if (!platformPackage) fail(\`unsupported platform '\${platformKey}'\`);

const require = createRequire(import.meta.url);
let packageRoot;
try {
  packageRoot = path.dirname(require.resolve(\`\${platformPackage}/package.json\`));
} catch {
  // Local folder installs symlink packages into the source tree; Node realpaths
  // the entry script, so the sibling platform package drops off the resolution
  // chain. Fall back to the npm global layout derived from the bin symlink.
  packageRoot = null;
  if (process.platform !== "win32" && process.argv[1]) {
    const prefix = path.dirname(path.dirname(path.resolve(process.argv[1])));
    const globalPackage = path.join(
      prefix,
      "lib",
      "node_modules",
      platformPackage,
      "package.json",
    );
    if (existsSync(globalPackage)) packageRoot = path.dirname(globalPackage);
  }
  if (!packageRoot) {
    fail(
      \`missing optional platform package '\${platformPackage}'. Reinstall ${NPM_PACKAGE_NAME} without --omit=optional.\`,
    );
  }
}

let platformVersion;
try {
  platformVersion = JSON.parse(readFileSync(path.join(packageRoot, "package.json"), "utf8"))?.version;
} catch {
  fail(\`cannot read platform package metadata: \${packageRoot}\`);
}
if (platformVersion !== version) {
  fail(
    \`platform package version mismatch: '\${platformPackage}' at '\${packageRoot}' has \${JSON.stringify(platformVersion) ?? "no version"}; expected \${version}. Close Codex Desktop, then run: npm install -g @codexhost/cli@\${version} \${platformPackage}@\${version}\`,
  );
}
startupTrace("platform package resolved");
const executableSuffix = process.platform === "win32" ? ".exe" : "";
const launcher = path.join(packageRoot, "bin", \`codexhost\${executableSuffix}\`);
const shim = path.join(packageRoot, "libexec", \`codexhost-shim\${executableSuffix}\`);
const hostRuntime = path.join(packageRoot, "app", "host-runtime.mjs");
const desktopController = path.join(packageRoot, "app", "desktop-controller.mjs");
const rendererExtension = path.join(packageRoot, "app", "renderer-extension.js");
const consoleServer = path.join(packageRoot, "app", "console-server.mjs");
const extensionCli = path.join(packageRoot, "app", "extension-cli.mjs");

function fail(message) {
  console.error(\`codexhost: \${message}\`);
  process.exit(1);
}

// Desktop resources are validated by the Launcher after it starts the recovery
// console. Do not prevent recovery when one of those resources is missing.
if (!existsSync(launcher)) fail(\`missing launcher: \${launcher}\`);

function existingFile(filePath) {
  return typeof filePath === "string" && filePath.length > 0 && existsSync(filePath)
    ? filePath
    : undefined;
}
function officialNpmCliPath(nodePath) {
  return process.platform === "win32"
    ? path.join(path.dirname(nodePath), "node_modules", "npm", "bin", "npm-cli.js")
    : path.join(
        path.dirname(path.dirname(nodePath)),
        "lib",
        "node_modules",
        "npm",
        "bin",
        "npm-cli.js",
      );
}
function homebrewNpmCliPath(nodePath) {
  if (process.platform === "win32") return undefined;
  const segments = nodePath.split(path.sep);
  const cellarIndex = segments.lastIndexOf("Cellar");
  if (
    cellarIndex >= 1 &&
    segments[cellarIndex + 1] === "node" &&
    segments.at(-2) === "bin" &&
    segments.at(-1) === "node"
  ) {
    const brewPrefix = segments.slice(0, cellarIndex).join(path.sep);
    return (
      existingFile(
        path.join(brewPrefix, "lib", "node_modules", "npm", "bin", "npm-cli.js"),
      ) ??
      existingFile(
        path.join(
          path.dirname(path.dirname(nodePath)),
          "libexec",
          "lib",
          "node_modules",
          "npm",
          "bin",
          "npm-cli.js",
        ),
      )
    );
  }
  const brewPrefix = process.env.HOMEBREW_PREFIX;
  if (typeof brewPrefix === "string" && brewPrefix.length > 0) {
    return existingFile(
      path.join(brewPrefix, "lib", "node_modules", "npm", "bin", "npm-cli.js"),
    );
  }
  return undefined;
}
function pathNpmCliPath() {
  const pathValue = process.env.PATH;
  if (typeof pathValue !== "string" || pathValue.length === 0) return undefined;
  const npmName = process.platform === "win32" ? "npm.cmd" : "npm";
  for (const directory of pathValue.split(path.delimiter)) {
    if (!directory) continue;
    const candidate = path.join(directory, npmName);
    if (!existsSync(candidate)) continue;
    try {
      const resolved = realpathSync(candidate);
      if (path.basename(resolved) === "npm-cli.js") return resolved;
    } catch {
      continue;
    }
  }
  return undefined;
}
const npmCliPath =
  existingFile(process.env.npm_execpath) ??
  existingFile(officialNpmCliPath(process.execPath)) ??
  homebrewNpmCliPath(process.execPath) ??
  pathNpmCliPath();
if (!npmCliPath) fail("could not locate the npm CLI used to update this global installation");
const resolvedLocale =
  process.env.LC_ALL ??
  process.env.LC_MESSAGES ??
  process.env.LANG ??
  Intl.DateTimeFormat().resolvedOptions().locale;
const updateEnvironment = {
  ...process.env,
  CODEXHOST_NPM_NODE_PATH: process.execPath,
  CODEXHOST_NPM_CLI_PATH: path.resolve(npmCliPath),
  CODEXHOST_NPM_LAUNCHER_PATH: fileURLToPath(import.meta.url),
  CODEXHOST_NPM_PACKAGE_ROOT: packageRoot,
  ...(resolvedLocale && !process.env.CODEXHOST_UI_LOCALE
    ? { CODEXHOST_UI_LOCALE: resolvedLocale }
    : {}),
};
// A managed SSH installation deliberately exports these variables from the
// remote login profile so stock Codex can enter the remote Host. When this npm
// command starts the local Desktop on that same machine, replace the remote
// bootstrap with a local data root. CODEXHOST_CLAUDE_COMMAND is intentionally
// shared and therefore preserved.
const remoteSshBootstrapEnvironment = [
  "CODEX_INSTALL_DIR",
  "CODEXHOST_DATA_DIR",
  // Strip retired CODEXHOST_DEFAULT_AGENT from legacy managed SSH login profiles;
  // removable once managed SSH profiles are regenerated without it.
  "CODEXHOST_DEFAULT_AGENT",
  "CODEXHOST_HOST_NODE_PATH",
  "CODEXHOST_HOST_RUNTIME_PATH",
  "CODEXHOST_REMOTE_SSH_MANAGED",
  "CODEXHOST_STOCK_CODEX_PATH",
];
if (updateEnvironment.CODEXHOST_REMOTE_SSH_MANAGED === "1") {
  for (const name of remoteSshBootstrapEnvironment) delete updateEnvironment[name];
  updateEnvironment.CODEXHOST_DATA_DIR = path.join(homedir(), ".codexhost");
}

let launchArguments;
let remoteArguments = null;
let brokerArguments = null;
let delegationArguments = null;
let consoleArguments = null;
let extensionArguments = null;
if (userArguments.length === 0) {
  launchArguments = [];
} else if (userArguments[0] === "launch") {
  launchArguments = userArguments;
} else if (
  (process.platform === "win32" && userArguments.length === 1 && userArguments[0] === "--start-menu") ||
  userArguments[0] === "inspect" ||
  userArguments[0] === "status" ||
  userArguments[0] === "autostart" ||
  userArguments[0] === "shortcut" ||
  userArguments[0] === "app" ||
  userArguments[0] === "launch-prefs"
) {
  launchArguments = userArguments;
} else if (userArguments[0] === "web" || userArguments[0] === "stop") {
  launchArguments = [userArguments[0], "--node", process.execPath, "--host-runtime", hostRuntime,
    "--web-runtime", path.join(packageRoot, "app", "web-server.mjs"), ...userArguments.slice(1)];
} else if (userArguments[0] === "host" && !["info", "list", "--help", "-h", "help"].includes(userArguments[1])) {
  if (userArguments[1] !== "ensure" && userArguments[1] !== "stop") fail("host expects info, list, ensure or stop");
  launchArguments = ["host", userArguments[1], "--node", process.execPath, "--host-runtime", hostRuntime,
    "--data", updateEnvironment.CODEXHOST_DATA_DIR || path.join(homedir(), ".codexhost"), ...userArguments.slice(2)];
} else if (userArguments[0] === "console" || userArguments[0] === "update") {
  launchArguments = null;
  consoleArguments = userArguments.slice(1);
} else if (userArguments[0] === "remote") {
  launchArguments = null;
  // The packaged resources are appended after the subcommand; without one, the
  // first injected option would be read as the subcommand. Show usage instead.
  remoteArguments = userArguments.length > 1 ? userArguments.slice(1) : ["help"];
} else if (userArguments[0] === "broker") {
  launchArguments = null;
  brokerArguments = userArguments.slice(1);
} else if (userArguments[0] === "extension" || userArguments[0] === "plugin") {
  launchArguments = null;
  extensionArguments = userArguments;
} else if (
  userArguments[0] === "harness" ||
  userArguments[0] === "host" ||
  userArguments[0] === "project" ||
  userArguments[0] === "delegate" ||
  userArguments[0] === "thread" ||
  userArguments[0] === "group" ||
  userArguments[0] === "schedule" ||
  userArguments[0] === "browser" ||
  userArguments[0] === "ui" ||
  userArguments[0] === "role" ||
  userArguments[0] === "client" ||
  userArguments[0] === "events"
) {
  launchArguments = null;
  delegationArguments = userArguments;
} else if (userArguments[0] === "--help" || userArguments[0] === "-h" || userArguments[0] === "help") {
  console.log(
    [
      "usage:",
      "  codexhost",
      "  codexhost --help|-h|help",
      "  codexhost --version|-V|-v",
      "  codexhost app [--onboarding | --install-runtime [--force]]",
      "  codexhost launch-prefs get --json | set --surface <native-shell|codex-desktop> [--onboarding-completed true|false]",
      "  codexhost inspect [--json] [--custom-install <dir>]",
      "  codexhost web [--background] [--connect-devices] [--host <address>] [--port <port>] [--public-url <url>] [--trusted-proxy <addresses>] [--relay <control-host>]",
      "  codexhost web pair [--lang <zh|en>] [--relay <control-host> | --lan | --public-url <url> [--trusted-proxy <addresses>]] [--json] [--yes] [--non-interactive]",
      "  codexhost web ssh-handshake [--data <dir>] [--json]",
      "  codexhost stop",
      "  codexhost status",
      "  codexhost autostart on|off|status",
      "  codexhost shortcut install|remove|status [--json] | install|remove --windows-taskbar",
      "  codexhost console",
      "  codexhost update",
      "  codexhost launch [launcher options]",
      "  codexhost remote install|start|stop|restart|status|uninstall",
      "  codexhost broker install|status|stop|uninstall [--harness <id>]",
      "  codexhost host ensure|stop [--data directory]",
      "  codexhost host list",
      "  codexhost host info [--refresh true|false]",
      "  codexhost project list [--query text] [--refresh true|false]",
      "  codexhost delegate --help",
      "  codexhost harness list|inspect|recycle|account ...",
      "  codexhost delegate start ...",
      "  codexhost thread send|cancel|rename|read|export|wait|answer|watch|unwatch|watch-all|unwatch-all|watches|list|file ...",
      "  codexhost group list|create|delete|read|post|member|reset|memory ...",
      "  codexhost schedule list|get|runs|create|update|pause|resume|delete|run|reset-binding ...",
      "  codexhost browser tabs|open|snapshot|run|dialog|console|network|screenshot|run-code|handoff|close|status ...",
      "  codexhost ui decide|render ...",
      "  codexhost role list|check ...",
      "  codexhost client add|list|set|remove ...",
      "  codexhost events [--after <id>] [--limit <n>] [--follow true|false]",
      "  codexhost extension list|search|info|outdated [--json] (alias: plugin)",
      "",
      "This npm package uses the current Node.js runtime and the packaged",
      "Rust launcher/shim. Without Codex Desktop, codexhost opens Web.",
    ].join("\\n"),
  );
  process.exit(0);
} else {
  fail(
    \`unknown command '\${userArguments[0]}'. Run 'codexhost --help' for usage.\`,
  );
}

if (launchArguments?.[0] === "launch") {
  const injected = new Set();
  for (let index = 1; index < launchArguments.length; index += 1) {
    const argument = launchArguments[index];
    if (
      argument === "--node" ||
      argument === "--shim" ||
      argument === "--host-runtime" ||
      argument === "--desktop-controller" ||
      argument === "--renderer"
    ) {
      injected.add(argument);
      index += 1;
    }
  }
  const extras = [];
  if (!injected.has("--node") && process.platform !== "darwin") {
    extras.push("--node", process.execPath);
  }
  if (!injected.has("--shim")) extras.push("--shim", shim);
  if (!injected.has("--host-runtime")) extras.push("--host-runtime", hostRuntime);
  if (!injected.has("--desktop-controller")) {
    extras.push("--desktop-controller", desktopController);
  }
  if (!injected.has("--renderer")) extras.push("--renderer", rendererExtension);
  launchArguments = ["launch", ...extras, ...launchArguments.slice(1)];
}

if (extensionArguments !== null) {
  if (!existsSync(extensionCli)) fail(\`missing extension CLI module: \${extensionCli}\`);
  const child = spawn(process.execPath, [extensionCli, ...extensionArguments], {
    env: {
      ...updateEnvironment,
      // Preserve the SSH data root for managed SSH without redirecting local installs.
      ...(process.env.CODEXHOST_DATA_DIR
        ? { CODEXHOST_DATA_DIR: process.env.CODEXHOST_DATA_DIR }
        : {}),
    },
    stdio: "inherit",
    windowsHide: true,
  });
  child.on("error", (error) => fail(error.message));
  child.on("exit", (code, signal) => {
    if (signal) {
      process.kill(process.pid, signal);
      return;
    }
    process.exit(code ?? 1);
  });
} else if (consoleArguments !== null) {
  if (
    consoleArguments.length > 0 &&
    (consoleArguments[0] === "--help" || consoleArguments[0] === "-h")
  ) {
    console.log(\`usage: codexhost \${userArguments[0]}\`);
    process.exit(0);
  }
  if (consoleArguments.length > 0) fail(userArguments[0] + " accepts no arguments");
  if (!existsSync(consoleServer)) fail(\`missing console: \${consoleServer}\`);
  const child = spawn(process.execPath, [consoleServer, userArguments[0] === "update" ? "update" : "open"], {
    env: { ...updateEnvironment, CODEXHOST_LAUNCHER_EXECUTABLE: launcher },
    stdio: "inherit",
    windowsHide: true,
  });
  child.on("error", (error) => fail(error.message));
  child.on("exit", (code) => process.exit(code ?? 1));
} else if (delegationArguments !== null) {
  const child = spawn(
    process.execPath,
    [hostRuntime, "--codexhost-delegation-cli", ...delegationArguments],
    {
      env: {
        ...updateEnvironment,
        // Preserve the SSH data root for schedule without redirecting the local client registry.
        ...(delegationArguments[0] === "schedule" && process.env.CODEXHOST_DATA_DIR
          ? { CODEXHOST_DATA_DIR: process.env.CODEXHOST_DATA_DIR }
          : {}),
        CODEXHOST_CLI_PATH: fileURLToPath(import.meta.url),
      },
      stdio: "inherit",
      windowsHide: true,
    },
  );
  child.on("error", (error) => fail(error.message));
  child.on("exit", (code, signal) => {
    if (signal) {
      process.kill(process.pid, signal);
      return;
    }
    process.exit(code ?? 1);
  });
} else if (brokerArguments !== null) {
  const child = spawn(
    launcher,
    [
      "broker",
      ...brokerArguments,
      "--node", process.execPath, "--host-runtime", hostRuntime,
    ],
    {
      env: updateEnvironment,
      stdio: "inherit",
      windowsHide: true,
    },
  );
  child.on("error", (error) => fail(error.message));
  child.on("exit", (code, signal) => {
    if (signal) {
      process.kill(process.pid, signal);
      return;
    }
    process.exit(code ?? 1);
  });
} else if (remoteArguments !== null) {
  // Every Harness whose plugin selects a BrokeredHarnessAdapter for a managed
  // macOS remote Host needs its own Aqua LaunchAgent. Keep this list in sync with
  // those plugin factories; Claude Code keeps the legacy unlabelled invocation.
  // Install only registers them: the remote Host starts a broker on demand for an
  // installed Harness and the broker exits when idle.
  const nativeBrokerHarnessIds = [
    "claude-code",
    "antigravity",
    "codebuddy",
    "workbuddy",
    "workbuddy-cn",
    "cursor-cli",
  ];
  const runNativeBroker = (command) => {
    let index = 0;
    let firstFailure = 0;
    // Run every broker even after a failure so one broken service cannot leave
    // the others stale or installed, then report the first failure.
    const next = () => {
      if (index >= nativeBrokerHarnessIds.length) {
        process.exit(firstFailure);
        return;
      }
      const harnessId = nativeBrokerHarnessIds[index++];
      const broker = spawn(
        launcher,
        [
          "broker",
          command,
          ...(harnessId === "claude-code" ? [] : ["--harness", harnessId]),
          "--node", process.execPath, "--host-runtime", hostRuntime,
        ],
        {
          env: updateEnvironment,
          // remote status is a stable JSON stdout surface. Keep the broker's
          // human-readable status beside it on stderr instead of corrupting JSON.
          stdio: command === "status" ? ["inherit", process.stderr, "inherit"] : "inherit",
          windowsHide: true,
        },
      );
      broker.on("error", (error) => fail(error.message));
      broker.on("exit", (code, signal) => {
        if (signal) {
          process.kill(process.pid, signal);
          return;
        }
        if (code !== 0 && firstFailure === 0) firstFailure = code ?? 1;
        next();
      });
    };
    next();
  };
  const child = spawn(
    process.execPath,
    [
      hostRuntime,
      "--codexhost-remote",
      ...remoteArguments,
      "--node",
      process.execPath,
      "--shim",
      shim,
      "--host-runtime",
      hostRuntime,
    ],
    {
      env: updateEnvironment,
      stdio: "inherit",
      windowsHide: true,
    },
  );
  child.on("error", (error) => fail(error.message));
  child.on("exit", (code, signal) => {
    if (signal) {
      process.kill(process.pid, signal);
      return;
    }
    if (code === 0 && process.platform === "darwin") {
      if (remoteArguments[0] === "install") {
        runNativeBroker("install");
        return;
      }
      if (remoteArguments[0] === "status") {
        runNativeBroker("status");
        return;
      }
      if (remoteArguments[0] === "uninstall") {
        runNativeBroker("uninstall");
        return;
      }
      if (remoteArguments[0] === "stop") {
        // Brokers stay registered for on-demand starts by the next remote Host.
        runNativeBroker("stop");
        return;
      }
    }
    process.exit(code ?? 1);
  });
} else if (launchArguments.length === 0 || launchArguments[0] === "launch") {
  // The Launcher prints "ready" once the Desktop, Controller, and Host chain
  // are up, then detaches from the terminal to keep supervising. Windows
  // command hosts may clean up a completed command's process tree, so keep the
  // npm parent alive there until the managed Desktop exits. Other platforms
  // return immediately after startup as before.
  startupTrace("spawning Launcher");
  const keepLauncherForeground = process.platform === "win32";
  const child = spawn(launcher, launchArguments, {
    env: updateEnvironment,
    stdio: ["ignore", "pipe", "inherit"],
    windowsHide: true,
  });
  let finished = false;
  const finish = (code) => {
    if (finished) return;
    finished = true;
    startupTrace("Launcher finished startup with code " + code);
    // Flush queued startup output without waiting for the supervising Launcher.
    process.stdout.end((error) => process.exit(error ? code || 1 : code));
  };
  child.stdout.setEncoding("utf8");
  let ready = false;
  let launcherOutput = "";
  const readyMarker = "ready\\n";
  child.stdout.on("data", (chunk) => {
    if (ready) return;
    const output = launcherOutput + chunk;
    const marker = output.indexOf(readyMarker);
    if (marker !== -1) {
      process.stdout.write(output.slice(0, marker));
      ready = true;
      launcherOutput = "";
      startupTrace("received Launcher ready");
      if (!keepLauncherForeground) finish(0);
      return;
    }
    // Retain only a possible split readiness marker; forward service results unchanged.
    process.stdout.write(output.slice(0, Math.max(0, output.length - readyMarker.length + 1)));
    launcherOutput = output.slice(1 - readyMarker.length);
  });
  child.on("error", (error) => {
    startupTrace("Launcher spawn failed: " + error.message);
    fail(error.message);
  });
  child.on("exit", (code, signal) => {
    startupTrace(ready ? "Launcher exited after ready" : "Launcher exited before ready");
    if (!ready) process.stdout.write(launcherOutput);
    if (signal) {
      process.kill(process.pid, signal);
      return;
    }
    finish(code ?? 1);
  });
} else {
  const child = spawn(launcher, launchArguments, {
    env: updateEnvironment,
    stdio: "inherit",
    windowsHide: true,
  });
  child.on("error", (error) => fail(error.message));
  child.on("exit", (code, signal) => {
    if (signal) {
      process.kill(process.pid, signal);
      return;
    }
    process.exit(code ?? 1);
  });
}
`;
}

export function createNpmReadme({ version, target }) {
  const packageName = npmPlatformPackageName(target);
  return `# ${packageName}

${NPM_PACKAGE_DESCRIPTION}

> Internal platform package for \`${NPM_PACKAGE_NAME}\`, built for \`${target.id}\`.

## Install

\`\`\`bash
npm install -g ${NPM_PACKAGE_NAME}@${version}
\`\`\`

Do not install this package directly. npm selects it through the optional dependencies of \`${NPM_PACKAGE_NAME}\`.

This package is platform-specific (\`os=${npmPackageOs(target).join(",")}\`, \`cpu=${npmPackageCpu(target).join(",")}\`).

## Usage

\`\`\`bash
codexhost
codexhost --version
codexhost inspect
codexhost launch
codexhost web
codexhost status
codexhost autostart on
codexhost autostart status
codexhost stop
codexhost remote install
codexhost remote start
codexhost remote stop
codexhost remote restart
codexhost remote status
codexhost remote uninstall
codexhost broker status
\`\`\`

The \`codexhost\` command launches the packaged Rust launcher with:

- the current Node.js executable for Web; Host may use Desktop's bundled Node for native integration
- packaged \`host-runtime\`, Desktop Controller, Renderer, Shim and Web resources

\`codexhost\` starts background Web alongside Desktop, or opens Web when Desktop is not installed. \`codexhost web\` ensures Host and Web run in the background and opens a browser; over SSH or without a graphical session it only prints a local login link. Closing the terminal or interface does not stop the services. \`CODEXHOST_WEB_SERVICE=0\` disables Web startup alongside \`codexhost\`.

Web initially listens on \`127.0.0.1:4400\`. The local Connect devices page controls LAN access and Tailscale Serve. \`codexhost web --host 0.0.0.0 --port 4500\` enables LAN access on another port; \`--host\`, \`--port\`, \`--public-url\` and \`--trusted-proxy\` are validated and saved for later starts, with an empty value clearing the option. Changes restart only Web, disconnecting Web terminals but preserving Host tasks. Port conflicts fail without killing the listener or choosing another port. LAN HTTP is unencrypted.

Matching services are reused; a version or installation mismatch replaces them, interrupting Host tasks when Host is replaced. \`codexhost status\` reads Host/Web status and versions, a token-free address, the last Web failure and autostart state. \`codexhost stop\` stops managed Desktop, Web, Host, remote services, Broker and Console, without confirmation, and reports interrupted Host tasks. Session data, autostart and Serve configuration remain; independently opened Desktop is not closed. Remote services return when another computer reconnects, but interrupted tasks do not resume automatically.

\`codexhost autostart on|off|status\` manages current-user login startup, off by default. Login starts Host and Web without opening an interface. Linux requires systemd user services; linger is user-managed. Running \`codexhost\` refreshes enabled autostart with the current Node and CLI paths. The computer must remain awake and connected for phone access.

Office preview components download from the npm registry on first use on the Web computer; documents are not uploaded. Download failures do not affect other features and can be retried.

## Uninstall or downgrade

Before removing the package or switching to a version without background Web support:

\`\`\`bash
codexhost stop
codexhost autostart off
npm uninstall -g ${NPM_PACKAGE_NAME}
\`\`\`

Serve configuration is retained. Check \`tailscale serve status\`; if the HTTPS 443 root path still points to this Web, use \`tailscale serve --https=443 --set-path=/ off\` (substitute the actual HTTPS port). Do not remove another service's root path or omit \`--set-path=/\`. The local Connect devices page can also disable Serve while Web is running.

## Requirements

- ${NPM_NODE_REQUIREMENT} (other releases lack parts of the built-in \`node:sqlite\` module)
- Official ChatGPT/Codex Desktop only when using the Desktop interface; Web works without it
- Pi on \`PATH\` when using the Pi agent
- Claude Code installed when using the Claude Code adapter

## Notes

- This npm package does **not** embed a private Node.js runtime.
- On macOS, \`remote install\` manages the current-user Aqua Harness broker; it never asks for a Keychain password or copies Claude credentials.
- Installer packages (DMG/EXE) remain the zero-dependency desktop distribution path.
- Prefer \`npm install -g ${NPM_PACKAGE_NAME}\` over installing the monorepo root.
`;
}

export function resolveRuntimeLicenseSource(root, dependency) {
  return path.resolve(root, dependency.source);
}

export async function writeThirdPartyNotices(root, packageRoot) {
  const licensesDirectory = path.join(packageRoot, "licenses");
  await mkdir(licensesDirectory, { recursive: true });
  const notices = ["codexhost npm package third-party notices", ""];
  for (const dependency of runtimeLicenses) {
    const dependencyRoot = path.join(root, "node_modules", dependency.packageName);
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
    path.join(root, "scripts/release/licenses/desktop-screenshot-NOTICES.txt"),
    path.join(licensesDirectory, "DesktopScreenshot-NOTICES.txt"),
    "desktop screenshot native dependency notices",
  );
  notices.push(
    "Desktop screenshot native dependencies (Windows/macOS)",
    "License and copyright texts: licenses/DesktopScreenshot-NOTICES.txt",
    "",
  );
  await writeFile(
    path.join(packageRoot, "THIRD_PARTY_NOTICES.txt"),
    `${notices.join("\n").trimEnd()}\n`,
    "utf8",
  );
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
      throw new Error(`npm package contains a symbolic link: ${relative}`);
    }
    if (metadata.isDirectory()) files.push(...(await walkFiles(root, absolute)));
    else if (metadata.isFile()) files.push({ absolute, relative });
    else throw new Error(`npm package contains a non-file: ${relative}`);
  }
  return files;
}

export async function validateNpmPackage({ packageRoot, target, root }) {
  const expected = expectedNpmPackagePaths(target);
  const files = await walkFiles(packageRoot);
  const actual = files.map((file) => file.relative).sort();
  const forbiddenBinaries = actual.filter((relative) => isForbiddenNpmDesktopBinary(relative));
  if (forbiddenBinaries.length > 0) {
    throw new Error(
      `npm package must not embed desktop shell binaries: ${forbiddenBinaries.join(", ")}`,
    );
  }
  const missing = expected.filter((relative) => !actual.includes(relative));
  const extra = actual.filter(
    (relative) =>
      !expected.includes(relative) &&
      !isWebResource(relative, target) &&
      !isHostChunk(relative) &&
      !isPreinstalledHarnessPluginSharedChunk(relative) &&
      !isDesktopShellAppResource(relative, target),
  );
  if (missing.length > 0) {
    throw new Error(`npm package is missing files: ${missing.join(", ")}`);
  }
  if (extra.length > 0) {
    throw new Error(`npm package contains non-allowlist files: ${extra.join(", ")}`);
  }
  if (target.hostPlatform !== "linux") {
    const runtimeManifestPath = path.join(
      packageRoot,
      ...ELECTRON_RUNTIME_MANIFEST_RELATIVE.split("/"),
    );
    const runtimeManifest = JSON.parse(await readFile(runtimeManifestPath, "utf8"));
    validateDesktopShellRuntimeManifest(runtimeManifest, electronRuntimeTargetKey(target));
  }
  await validateHostChunks(packageRoot, actual);
  await validatePreinstalledHarnessPluginSharedChunks({
    rootDirectory: packageRoot,
    actualFiles: actual,
    label: "npm package",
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
    // Match the executable path, not an esbuild source label such as
    // packages/host-runtime/node_modules/@deepseek-ai/cordis/lib/index.js.
    if (
      file.relative !== "package.json" &&
      /(?:^|[^\w.-])runtime[/\\]+node(?:\.exe)?(?![\w.-])/u.test(text)
    ) {
      throw new Error(`npm package must not embed a private Node runtime: ${file.relative}`);
    }
    if (forbiddenReferences.some((reference) => text.includes(reference))) {
      throw new Error(`npm package file contains a forbidden reference: ${file.relative}`);
    }
  }

  const manifest = JSON.parse(await readFile(path.join(packageRoot, "package.json"), "utf8"));
  const expectedName = npmPlatformPackageName(target);
  if (manifest.name !== expectedName) {
    throw new Error(`npm package name must be ${expectedName}`);
  }
  if (manifest.bin !== undefined) {
    throw new Error("npm platform package must not expose a bin entry");
  }
  if (manifest.private === true) {
    throw new Error("npm package must not be private");
  }
  if (target.hostPlatform !== "linux") {
    const shellVersionPath = path.join(
      packageRoot,
      ...ELECTRON_RUNTIME_APP_DIR_RELATIVE.split("/"),
      DESKTOP_SHELL_VERSION_FILE,
    );
    const shellVersion = JSON.parse(await readFile(shellVersionPath, "utf8"));
    if (
      !shellVersion ||
      typeof shellVersion !== "object" ||
      typeof shellVersion.appVersion !== "string" ||
      shellVersion.appVersion !== manifest.version
    ) {
      throw new Error(
        `npm package ${ELECTRON_RUNTIME_APP_DIR_RELATIVE}/${DESKTOP_SHELL_VERSION_FILE} appVersion must match package version '${manifest.version}'`,
      );
    }
  }
  return actual;
}

export function parseNpmReleaseArguments(
  arguments_,
  { hostPlatform = process.platform, hostArch = process.arch } = {},
) {
  let targetName;
  let version;
  let pack = false;
  let skipBuild = false;
  let reuseSharedJs;
  let reusePayload;
  let electronRuntimeManifest;
  for (let index = 0; index < arguments_.length; index += 1) {
    const argument = arguments_[index];
    if (argument === "--help" || argument === "-h") return { help: true };
    if (argument === "--pack") {
      pack = true;
      continue;
    }
    if (argument === "--skip-build") {
      skipBuild = true;
      continue;
    }
    if (argument === "--target") {
      if (targetName !== undefined) throw new Error("--target may only be provided once");
      targetName = arguments_[index + 1];
      if (!targetName) throw new Error("--target requires a value");
      index += 1;
      continue;
    }
    if (argument.startsWith("--target=")) {
      if (targetName !== undefined) throw new Error("--target may only be provided once");
      targetName = argument.slice("--target=".length);
      if (!targetName) throw new Error("--target requires a value");
      continue;
    }
    if (argument === "--version") {
      if (version !== undefined) throw new Error("--version may only be provided once");
      version = arguments_[index + 1];
      if (!version) throw new Error("--version requires a value");
      index += 1;
      continue;
    }
    if (argument.startsWith("--version=")) {
      if (version !== undefined) throw new Error("--version may only be provided once");
      version = argument.slice("--version=".length);
      if (!version) throw new Error("--version requires a value");
      continue;
    }
    if (argument === "--reuse-shared-js") {
      if (reuseSharedJs !== undefined) {
        throw new Error("--reuse-shared-js may only be provided once");
      }
      reuseSharedJs = arguments_[index + 1];
      if (!reuseSharedJs) throw new Error("--reuse-shared-js requires a value");
      index += 1;
      continue;
    }
    if (argument.startsWith("--reuse-shared-js=")) {
      if (reuseSharedJs !== undefined) {
        throw new Error("--reuse-shared-js may only be provided once");
      }
      reuseSharedJs = argument.slice("--reuse-shared-js=".length);
      if (!reuseSharedJs) throw new Error("--reuse-shared-js requires a value");
      continue;
    }
    if (argument === "--reuse-payload") {
      if (reusePayload !== undefined) {
        throw new Error("--reuse-payload may only be provided once");
      }
      reusePayload = arguments_[index + 1];
      if (!reusePayload) throw new Error("--reuse-payload requires a value");
      index += 1;
      continue;
    }
    if (argument.startsWith("--reuse-payload=")) {
      if (reusePayload !== undefined) {
        throw new Error("--reuse-payload may only be provided once");
      }
      reusePayload = argument.slice("--reuse-payload=".length);
      if (!reusePayload) throw new Error("--reuse-payload requires a value");
      continue;
    }
    if (argument === "--electron-runtime-manifest") {
      if (electronRuntimeManifest !== undefined) {
        throw new Error("--electron-runtime-manifest may only be provided once");
      }
      electronRuntimeManifest = arguments_[index + 1];
      if (!electronRuntimeManifest) throw new Error("--electron-runtime-manifest requires a value");
      index += 1;
      continue;
    }
    if (argument.startsWith("--electron-runtime-manifest=")) {
      if (electronRuntimeManifest !== undefined) {
        throw new Error("--electron-runtime-manifest may only be provided once");
      }
      electronRuntimeManifest = argument.slice("--electron-runtime-manifest=".length);
      if (!electronRuntimeManifest) throw new Error("--electron-runtime-manifest requires a value");
      continue;
    }
    throw new Error(`unknown npm release option: ${argument}`);
  }

  if (reuseSharedJs !== undefined && reusePayload !== undefined) {
    throw new Error("--reuse-shared-js and --reuse-payload cannot be combined");
  }

  const target =
    targetName === undefined
      ? hostReleaseTarget(hostPlatform, hostArch)
      : releaseTargetForHost(targetName, hostPlatform);
  return {
    help: false,
    target,
    version,
    pack,
    skipBuild,
    reuseSharedJs,
    reusePayload,
    electronRuntimeManifest,
  };
}

export async function resolveNpmPackageVersion(root, explicitVersion) {
  if (explicitVersion) {
    if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/u.test(explicitVersion)) {
      throw new Error(`npm package version '${explicitVersion}' is not valid semver`);
    }
    return explicitVersion;
  }
  const manifest = JSON.parse(await readFile(path.join(root, "package.json"), "utf8"));
  if (typeof manifest.version !== "string" || manifest.version.length === 0) {
    throw new Error("root package.json must define a release version");
  }
  if (manifest.version === "0.0.0") {
    throw new Error(
      "root package.json is still 0.0.0; pass --version <semver> for the npm package channel",
    );
  }
  return manifest.version;
}

export async function signMacosNpmPackage({
  packageRoot,
  signIdentity = process.env.CODEXHOST_MACOS_SIGN_IDENTITY || "-",
  execFile = execFileSync,
}) {
  const identity = String(signIdentity || "-").trim();
  if (!identity || identity === "-") return { signed: false };

  const webModulesRoot = path.join(packageRoot, "app", "web-modules");
  const webModuleFiles = await walkFiles(webModulesRoot);
  const nativeLibraries = webModuleFiles.filter((file) =>
    /\.(?:node|dylib|so)$/u.test(file.relative),
  );
  const spawnHelpers = webModuleFiles.filter(
    (file) => path.basename(file.relative) === "spawn-helper",
  );

  const hasPtyNode = nativeLibraries.some((file) => path.basename(file.relative) === "pty.node");
  const hasKoffiNode = nativeLibraries.some(
    (file) => path.basename(file.relative) === "koffi.node",
  );
  if (!hasPtyNode) {
    throw new Error(`missing native module pty.node under ${webModulesRoot}`);
  }
  if (spawnHelpers.length === 0) {
    throw new Error(`missing native helper spawn-helper under ${webModulesRoot}`);
  }
  if (!hasKoffiNode) {
    throw new Error(`missing native module koffi.node under ${webModulesRoot}`);
  }

  for (const file of nativeLibraries) {
    execFile("/usr/bin/codesign", ["--force", "--timestamp", "--sign", identity, file.absolute], {
      stdio: "pipe",
    });
  }
  for (const file of spawnHelpers) {
    await chmod(file.absolute, 0o755);
    execFile(
      "/usr/bin/codesign",
      ["--force", "--options", "runtime", "--timestamp", "--sign", identity, file.absolute],
      { stdio: "pipe" },
    );
  }
  for (const relativeExecutable of ["libexec/codexhost-shim", "libexec/codexhost-updater"]) {
    execFile(
      "/usr/bin/codesign",
      [
        "--force",
        "--options",
        "runtime",
        "--timestamp",
        "--sign",
        identity,
        path.join(packageRoot, relativeExecutable),
      ],
      { stdio: "pipe" },
    );
  }
  execFile(
    "/usr/bin/codesign",
    [
      "--force",
      "--options",
      "runtime",
      "--timestamp",
      "--entitlements",
      MACOS_APP_ENTITLEMENTS_PATH,
      "--sign",
      identity,
      path.join(packageRoot, "bin", "codexhost"),
    ],
    { stdio: "pipe" },
  );
  return { signed: true };
}

async function writeNpmDesktopShellRuntimeManifest({
  packageRoot,
  target,
  electronRuntimeManifest,
  requireIntegrity,
  allowUnpinnedRuntime,
  electronRuntimeConfig,
}) {
  const targetKey = electronRuntimeTargetKey(target);
  let manifest;
  if (electronRuntimeManifest) {
    const raw = JSON.parse(await readFile(path.resolve(electronRuntimeManifest), "utf8"));
    ({ manifest } = verifyElectronRuntimeAgainstPinnedConfig(raw, targetKey, {
      config: electronRuntimeConfig,
      requirePinned: requireIntegrity,
      allowUnpinned: allowUnpinnedRuntime,
    }));
  } else {
    manifest = buildDesktopShellRuntimeManifest(target, {
      config: electronRuntimeConfig,
      requireIntegrity: requireIntegrity && !allowUnpinnedRuntime,
    });
  }
  const destination = path.join(packageRoot, ...ELECTRON_RUNTIME_MANIFEST_RELATIVE.split("/"));
  await mkdir(path.dirname(destination), { recursive: true });
  await writeFile(destination, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
}

export async function prepareNpmPackage({
  target,
  version,
  root = repositoryRoot,
  skipBuild = false,
  skipJsBuild = false,
  reuseSharedJs,
  reusePayload,
  electronRuntimeManifest = process.env.CODEXHOST_ELECTRON_RUNTIME_MANIFEST,
  requireRuntimeIntegrity = process.env.CODEXHOST_REQUIRE_ELECTRON_RUNTIME_INTEGRITY === "1",
  allowUnpinnedRuntime = process.env[ELECTRON_RUNTIME_ALLOW_UNPINNED_ENV] === "1",
  electronRuntimeConfig,
}) {
  if (target.hostPlatform !== process.platform) {
    throw new Error(
      `npm release target '${target.id}' requires host platform '${target.hostPlatform}', current host is '${process.platform}'`,
    );
  }
  if (reuseSharedJs && reusePayload) {
    throw new Error("--reuse-shared-js and --reuse-payload cannot be combined");
  }

  const effectiveSkipJsBuild = skipJsBuild || Boolean(reuseSharedJs) || Boolean(reusePayload);
  if (!skipBuild) {
    for (const command of npmReleaseBuildCommands(target, undefined, undefined, undefined, {
      skipJsBuild: effectiveSkipJsBuild,
    }))
      await runCommand(command, root);
  }

  const packageVersion = await resolveNpmPackageVersion(root, version);
  const outputRoot = path.join(root, "build", "npm", packageVersion, target.id);
  const packageRoot = path.join(outputRoot, "package");
  await rm(packageRoot, { recursive: true, force: true });
  await mkdir(packageRoot, { recursive: true });

  const rustOutput = path.join(root, "target", target.rustTarget, "release");
  await copyReleaseFile(
    path.join(rustOutput, `codexhost${target.executableSuffix}`),
    path.join(packageRoot, "bin", `codexhost${target.executableSuffix}`),
    "npm Launcher",
    true,
  );
  await copyReleaseFile(
    path.join(rustOutput, `codexhost-shim${target.executableSuffix}`),
    path.join(packageRoot, "libexec", `codexhost-shim${target.executableSuffix}`),
    "npm Shim",
    true,
  );
  if (target.hostPlatform === "win32") {
    await copyReleaseFile(
      path.join(rustOutput, "codexhost-node-repl.exe"),
      path.join(packageRoot, "libexec", "codexhost-node-repl.exe"),
      "npm Desktop tool proxy",
      true,
    );
    await copyReleaseFile(
      path.join(rustOutput, "codexhost-screenshot.exe"),
      path.join(packageRoot, "libexec", "codexhost-screenshot.exe"),
      "npm Desktop screenshot helper",
      true,
    );
  }
  await copyReleaseFile(
    path.join(rustOutput, `codexhost-updater${target.executableSuffix}`),
    path.join(packageRoot, "libexec", `codexhost-updater${target.executableSuffix}`),
    "npm Updater",
    true,
  );
  if (target.hostPlatform === "linux") stripLinuxDebugInfo({ packageRoot });

  if (reuseSharedJs) {
    await stageSharedJs({
      sharedJsRoot: path.resolve(root, reuseSharedJs),
      destinationRoot: packageRoot,
      target,
      distribution: "npm",
      version: packageVersion,
    });
  } else if (reusePayload) {
    await stageAppFromPayload({
      payloadRoot: path.resolve(root, reusePayload),
      destinationRoot: packageRoot,
      target,
      distribution: "npm",
      version: packageVersion,
    });
    await writeThirdPartyNotices(root, packageRoot);
  } else {
    const { buildPreinstalledHarnessPlugins } = await import("./harness-plugins.mjs");
    await runCommand(
      {
        label: "production Host Bundle build",
        command: process.execPath,
        args: [
          "packages/host-runtime/scripts/build-release.mjs",
          "--output",
          path.join(packageRoot, "app", "host-runtime.mjs"),
        ],
      },
      root,
    );
    await buildPreinstalledHarnessPlugins({
      repositoryRoot: root,
      outputDirectory: path.join(packageRoot, "app", "plugins"),
    });
    await runCommand(
      {
        label: "Desktop Controller Bundle build",
        command: process.execPath,
        args: [
          "packages/desktop-control/scripts/build-release.mjs",
          "--output",
          path.join(packageRoot, "app", "desktop-controller.mjs"),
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
          path.join(packageRoot, "app", "console-server.mjs"),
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
          path.join(packageRoot, "app", "extension-cli.mjs"),
        ],
      },
      root,
    );
    await copyReleaseFile(
      path.join(root, "packages", "renderer-extension", "dist", "production.js"),
      path.join(packageRoot, "app", "renderer-extension.js"),
      "production Renderer Bundle",
    );
    await copyReleaseFile(
      path.join(root, "packages", "renderer-extension", "dist", "console.js"),
      path.join(packageRoot, "app", "console-web.js"),
      "console page Bundle",
    );
    await writeDistributionMetadata(path.join(packageRoot, "app", "codexhost-distribution.json"), {
      version: packageVersion,
      distribution: "npm",
      target: target.id,
    });
    await runCommand(webBuildCommand(path.join(packageRoot, "app"), target), root);
    await writeThirdPartyNotices(root, packageRoot);
  }

  // Lightweight desktop-shell JS assets + runtime manifest (never Electron binaries).
  if (target.hostPlatform !== "linux") {
    const npmDesktopShellDir = path.join(
      packageRoot,
      ...ELECTRON_RUNTIME_APP_DIR_RELATIVE.split("/"),
    );
    if (!existsSync(path.join(npmDesktopShellDir, "main.cjs"))) {
      let stagedFromPayload = false;
      if (reusePayload) {
        const resolvedPayload = path.resolve(root, reusePayload);
        const payloadShellCandidates = [
          path.join(
            resolvedPayload,
            "libexec",
            "CodexHost.app",
            "Contents",
            "Resources",
            "app",
            "shell",
          ),
          path.join(
            resolvedPayload,
            ...WINDOWS_SHELL_DIR_RELATIVE.split("/"),
            "resources",
            "app",
            "shell",
          ),
        ];
        const payloadShellDir = payloadShellCandidates.find((dir) =>
          existsSync(path.join(dir, "main.cjs")),
        );
        if (payloadShellDir) {
          await stageDesktopShellAssets({
            sourceDir: payloadShellDir,
            destinationDir: npmDesktopShellDir,
            includeRuntimeInstaller: false,
            appVersion: packageVersion,
          });
          await copyReleaseFile(
            path.join(root, "apps", "desktop-shell", "runtime-installer.mjs"),
            path.join(npmDesktopShellDir, "runtime-installer.mjs"),
            "desktop-shell runtime-installer.mjs",
          );
          stagedFromPayload = true;
        }
      }
      if (!stagedFromPayload) {
        await stageDesktopShellFromCheckout({
          repositoryRoot: root,
          destinationDir: npmDesktopShellDir,
          includeRuntimeInstaller: true,
          appVersion: packageVersion,
        });
      }
    }
    await writeNpmDesktopShellRuntimeManifest({
      packageRoot,
      target,
      electronRuntimeManifest,
      requireIntegrity: requireRuntimeIntegrity,
      allowUnpinnedRuntime,
      electronRuntimeConfig,
    });
  }

  await writeFile(
    path.join(packageRoot, "package.json"),
    `${JSON.stringify(createNpmPackageManifest({ version: packageVersion, target }), null, 2)}\n`,
    "utf8",
  );
  await writeFile(
    path.join(packageRoot, "README.md"),
    createNpmReadme({ version: packageVersion, target }),
    "utf8",
  );
  if (target.hostPlatform === "darwin") {
    await signMacosNpmPackage({ packageRoot });
  }
  await validateNpmPackage({ packageRoot, target, root });

  return { version: packageVersion, outputRoot, packageRoot, target };
}

export async function packNpmPackage({ packageRoot, outputRoot, version, target }) {
  const packCommand = npmPackCommand();
  const result = spawnSync(
    packCommand.command,
    [...packCommand.args, "--pack-destination", outputRoot],
    {
      cwd: packageRoot,
      encoding: "utf8",
      windowsHide: true,
    },
  );
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(
      `npm pack failed with status ${result.status}: ${(result.stderr || result.stdout).trim()}`,
    );
  }
  const packedName = result.stdout.trim().split(/\r?\n/u).filter(Boolean).at(-1);
  if (!packedName) throw new Error("npm pack did not report an output tarball");
  const packedPath = path.join(outputRoot, packedName);
  if (version === undefined || target === undefined) return packedPath;

  const renamedPath = path.join(outputRoot, npmTarballFileName({ version, target }));
  if (path.resolve(packedPath) !== path.resolve(renamedPath)) {
    await rm(renamedPath, { force: true });
    await rename(packedPath, renamedPath);
  }
  return renamedPath;
}

export async function runNpmReleaseCli(arguments_) {
  const parsed = parseNpmReleaseArguments(arguments_);
  if (parsed.help) {
    console.log(npmReleaseUsage());
    return;
  }
  const prepared = await prepareNpmPackage({
    target: parsed.target,
    version: parsed.version,
    skipBuild: parsed.skipBuild,
    reuseSharedJs: parsed.reuseSharedJs,
    reusePayload: parsed.reusePayload,
    electronRuntimeManifest: parsed.electronRuntimeManifest,
  });
  console.log(`package=${prepared.packageRoot}`);
  console.log(`version=${prepared.version}`);
  console.log(`target=${prepared.target.id}`);
  if (parsed.pack) {
    const tarball = await packNpmPackage({
      packageRoot: prepared.packageRoot,
      outputRoot: prepared.outputRoot,
      version: prepared.version,
      target: prepared.target,
    });
    console.log(`tarball=${tarball}`);
  } else {
    console.log(
      [
        "next:",
        `  npm run release:npm -- --version ${prepared.version} --pack`,
        "or:",
        "  build every platform plus the meta package, then run release:npm:publish",
      ].join("\n"),
    );
  }
}

const invoked = process.argv[1] ? pathToFileURL(path.resolve(process.argv[1])).href : null;
if (invoked === import.meta.url) {
  runNpmReleaseCli(process.argv.slice(2)).catch((error) => {
    console.error(`codexhost npm release: ${error instanceof Error ? error.message : error}`);
    process.exitCode = 1;
  });
}
