import { spawnSync } from "node:child_process";
import {
  chmod,
  copyFile,
  link,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { describe, expect, it } from "vitest";

import {
  DESKTOP_SHELL_ICON_FILES,
  buildDesktopShellRuntimeManifest,
  loadElectronRuntimeConfig,
} from "../../scripts/release/electron-runtime.mjs";
import {
  NPM_MINIMUM_NODE_VERSION,
  NPM_NODE_ENGINE,
  NPM_NODE_REQUIREMENT,
  NPM_PACKAGE_NAME,
  NPM_PLATFORM_PACKAGE_NAMES,
  createNpmBinLauncherSource,
  createNpmReadme,
  createNpmPackageManifest,
  expectedNpmPackagePaths,
  npmPackageCpu,
  npmPackageOs,
  npmPackCommand,
  npmPlatformPackageName,
  prepareNpmPackage,
  resolveRuntimeLicenseSource,
  writeThirdPartyNotices,
  npmReleaseBuildCommands,
  npmTarballFileName,
  minimumNodeVersionFromEngines,
  parseNpmReleaseArguments,
  validateNpmPackage,
} from "../../scripts/release/prepare-npm.mjs";
import {
  createNpmMetaReadme,
  createNpmMetaPackageManifest,
  expectedNpmMetaPackagePaths,
  validateNpmMetaPackage,
} from "../../scripts/release/prepare-npm-meta.mjs";
import {
  hostReleaseTarget,
  hostReleaseTargetId,
  releaseTarget,
} from "../../scripts/release/targets.mjs";

const launcherStdout =
  "Shared Host stopped; interrupted 2 running task(s)\nstartup:" + "x".repeat(1024 * 1024);

async function temporaryDirectory() {
  return mkdtemp(path.join(os.tmpdir(), "codexhost-npm-package-"));
}

async function createNpmPackageFixture(root, target) {
  for (const relative of expectedNpmPackagePaths(target)) {
    const absolute = path.join(root, ...relative.split("/"));
    await mkdir(path.dirname(absolute), { recursive: true });
    if (relative === "package.json") {
      await writeFile(
        absolute,
        `${JSON.stringify(createNpmPackageManifest({ version: "0.1.0", target }), null, 2)}\n`,
      );
      continue;
    }
    if (relative === "app/desktop-shell-runtime.json") {
      await writeFile(
        absolute,
        `${JSON.stringify(
          buildDesktopShellRuntimeManifest(target, { size: 123456, sha256: "a".repeat(64) }),
          null,
          2,
        )}\n`,
      );
      continue;
    }
    if (relative === "app/desktop-shell/shell-version.json") {
      await writeFile(absolute, `${JSON.stringify({ appVersion: "0.1.0" }, null, 2)}\n`);
      continue;
    }
    await writeFile(absolute, `npm-package:${relative}\n`);
  }
}

async function writeExecutable(filePath, contents) {
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, contents);
  await chmod(filePath, 0o755);
}

async function createHomebrewNodeLayout(root) {
  const brewPrefix = path.join(root, "opt", "homebrew");
  const cellarNode = path.join(brewPrefix, "Cellar", "node", "26.7.0", "bin", "node");
  const prefixNpm = path.join(brewPrefix, "lib", "node_modules", "npm", "bin", "npm-cli.js");
  const libexecNpm = path.join(
    brewPrefix,
    "Cellar",
    "node",
    "26.7.0",
    "libexec",
    "lib",
    "node_modules",
    "npm",
    "bin",
    "npm-cli.js",
  );
  await mkdir(path.dirname(cellarNode), { recursive: true });
  try {
    await link(process.execPath, cellarNode);
  } catch {
    await copyFile(process.execPath, cellarNode);
    await chmod(cellarNode, 0o755);
  }
  await writeExecutable(prefixNpm, '#!/usr/bin/env node\nconsole.log("homebrew-prefix-npm");\n');
  await writeExecutable(libexecNpm, '#!/usr/bin/env node\nconsole.log("homebrew-libexec-npm");\n');
  await mkdir(path.join(brewPrefix, "bin"), { recursive: true });
  await symlink(
    path.relative(path.join(brewPrefix, "bin"), cellarNode),
    path.join(brewPrefix, "bin", "node"),
  );
  await symlink(
    path.relative(path.join(brewPrefix, "bin"), prefixNpm),
    path.join(brewPrefix, "bin", "npm"),
  );
  return { brewPrefix, cellarNode, prefixNpm, libexecNpm };
}

async function createGlobalCodexhostInstall(prefix) {
  const platformPackage =
    process.platform === "win32"
      ? `@codexhost/cli-win32-${process.arch}`
      : `@codexhost/cli-darwin-${process.arch}`;
  const packageRoot = path.join(prefix, "lib", "node_modules", platformPackage);
  const launcherPath = path.join(
    prefix,
    "lib",
    "node_modules",
    "@codexhost",
    "cli",
    "bin",
    "codexhost.js",
  );
  const userBin = path.join(prefix, "bin", "codexhost");
  await writeExecutable(launcherPath, createNpmBinLauncherSource({ version: "0.1.5" }));
  await mkdir(path.dirname(userBin), { recursive: true });
  await symlink(path.relative(path.dirname(userBin), launcherPath), userBin);
  await mkdir(packageRoot, { recursive: true });
  await writeFile(
    path.join(packageRoot, "package.json"),
    `${JSON.stringify({ name: platformPackage, version: "0.1.5" })}\n`,
  );
  const executableSuffix = process.platform === "win32" ? ".exe" : "";
  for (const relative of [
    path.join("bin", `codexhost${executableSuffix}`),
    path.join("libexec", `codexhost-shim${executableSuffix}`),
    path.join("app", "host-runtime.mjs"),
    path.join("app", "desktop-controller.mjs"),
    path.join("app", "renderer-extension.js"),
  ]) {
    await writeExecutable(path.join(packageRoot, relative), `fixture:${relative}\n`);
  }
  return { launcherPath, userBin, packageRoot };
}

function spawnCodexhost(nodePath, launcherPath, args, extraEnv = {}) {
  const environment = { ...process.env, ...extraEnv };
  delete environment.npm_execpath;
  delete environment.HOMEBREW_PREFIX;
  if (extraEnv.PATH === undefined) environment.PATH = path.dirname(nodePath);
  return spawnSync(nodePath, [launcherPath, ...args], {
    encoding: "utf8",
    env: environment,
    windowsHide: true,
  });
}

async function createNpmMetaPackageFixture(root) {
  for (const relative of expectedNpmMetaPackagePaths()) {
    const absolute = path.join(root, ...relative.split("/"));
    await mkdir(path.dirname(absolute), { recursive: true });
    if (relative === "package.json") {
      await writeFile(
        absolute,
        `${JSON.stringify(createNpmMetaPackageManifest({ version: "0.1.0" }), null, 2)}\n`,
      );
    } else if (relative === "bin/codexhost.js") {
      await writeFile(absolute, createNpmBinLauncherSource({ version: "0.1.0" }));
    } else {
      await writeFile(absolute, `npm-meta-package:${relative}\n`);
    }
  }
}

async function createLauncherLifecycleFixture(root, platform) {
  const launcherPath = path.join(root, "node_modules", "@codexhost", "cli", "bin", "codexhost.js");
  const platformPackage = `@codexhost/cli-${platform}-x64`;
  const platformRoot = path.join(root, "node_modules", ...platformPackage.split("/"));
  const executableSuffix = platform === "win32" ? ".exe" : "";
  const npmCliPath = path.join(root, "npm-cli.js");
  const preloadPath = path.join(root, "launcher-child-preload.mjs");

  await writeExecutable(launcherPath, createNpmBinLauncherSource({ version: "0.1.0" }));
  await mkdir(platformRoot, { recursive: true });
  await writeFile(
    path.join(platformRoot, "package.json"),
    `${JSON.stringify({ name: platformPackage, version: "0.1.0" })}\n`,
  );
  for (const relative of [
    path.join("bin", `codexhost${executableSuffix}`),
    path.join("libexec", `codexhost-shim${executableSuffix}`),
    path.join("app", "host-runtime.mjs"),
    path.join("app", "desktop-controller.mjs"),
    path.join("app", "renderer-extension.js"),
  ]) {
    await writeExecutable(path.join(platformRoot, relative), `fixture:${relative}\n`);
  }
  await writeFile(npmCliPath, "// fixture npm CLI\n");
  await writeFile(
    preloadPath,
    `import childProcess from "node:child_process";
import { EventEmitter } from "node:events";
import { syncBuiltinESMExports } from "node:module";
import { PassThrough } from "node:stream";

Object.defineProperty(process, "platform", {
  configurable: true,
  value: process.env.CODEXHOST_TEST_PLATFORM,
});
Object.defineProperty(process, "arch", {
  configurable: true,
  value: "x64",
});
if (process.env.CODEXHOST_TEST_TTY === "1") {
  Object.defineProperty(process.stdout, "isTTY", {
    configurable: true,
    value: true,
  });
}

childProcess.spawn = () => {
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  setTimeout(() => child.stdout.write(${JSON.stringify(launcherStdout)} + "rea"), 10);
  setTimeout(() => child.stdout.write("dy\\n"), 20);
  setTimeout(() => child.emit("exit", 7, null), 80);
  return child;
};
syncBuiltinESMExports();
`,
  );

  return { launcherPath, npmCliPath, preloadPath, platformRoot };
}

async function runLauncherLifecycle(
  platform,
  { locale = "en_US.UTF-8", noColor = false, tty = false, platformVersion = "0.1.0" } = {},
) {
  const root = await temporaryDirectory();
  try {
    const { launcherPath, npmCliPath, preloadPath, platformRoot } =
      await createLauncherLifecycleFixture(root, platform);
    await writeFile(
      path.join(platformRoot, "package.json"),
      JSON.stringify({ name: `@codexhost/cli-${platform}-x64`, version: platformVersion }),
    );
    const environment = {
      ...process.env,
      CODEXHOST_STARTUP_TRACE: "1",
      CODEXHOST_TEST_PLATFORM: platform,
      CODEXHOST_TEST_TTY: tty ? "1" : "0",
      LC_ALL: locale,
      npm_execpath: npmCliPath,
    };
    if (tty) environment.TERM = "xterm-256color";
    if (noColor) environment.NO_COLOR = "1";
    else delete environment.NO_COLOR;
    const args = ["--import", pathToFileURL(preloadPath).href, launcherPath];
    return spawnSync(process.execPath, args, {
      encoding: "utf8",
      env: environment,
      maxBuffer: 2 * 1024 * 1024,
      timeout: 2_000,
      windowsHide: true,
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

const managedSshEnvironment = {
  CODEX_INSTALL_DIR: "/remote/codex",
  CODEXHOST_DATA_DIR: "/remote/host-data",
  CODEXHOST_DEFAULT_AGENT: "legacy",
  CODEXHOST_HOST_NODE_PATH: "/remote/node",
  CODEXHOST_HOST_RUNTIME_PATH: "/remote/host-runtime.mjs",
  CODEXHOST_REMOTE_SSH_MANAGED: "1",
  CODEXHOST_STOCK_CODEX_PATH: "/remote/codex/bin/codex",
  CODEXHOST_CLAUDE_COMMAND: "/shared/claude",
};

async function runGeneratedWrapperLifecycle(platform, userArguments, exitCodes, environment = {}) {
  const root = await temporaryDirectory();
  try {
    const { launcherPath, npmCliPath } = await createLauncherLifecycleFixture(root, platform);
    const preloadPath = path.join(root, "remote-broker-preload.mjs");
    const callsPath = path.join(root, "spawn-calls.jsonl");
    await writeFile(
      preloadPath,
      `import childProcess from "node:child_process";
import { appendFileSync } from "node:fs";
import { EventEmitter } from "node:events";
import { syncBuiltinESMExports } from "node:module";
import { PassThrough } from "node:stream";

Object.defineProperty(process, "platform", { configurable: true, value: process.env.CODEXHOST_TEST_PLATFORM });
Object.defineProperty(process, "arch", { configurable: true, value: "x64" });
const exitCodes = JSON.parse(process.env.CODEXHOST_TEST_EXIT_CODES);
let call = 0;
childProcess.spawn = (command, args, options) => {
  appendFileSync(process.env.CODEXHOST_TEST_CALLS, JSON.stringify({
    command,
    args,
    env: Object.fromEntries(
      ${JSON.stringify(Object.keys(environment))}.map((key) => [key, options?.env?.[key]]),
    ),
    npmNodePath: options?.env?.CODEXHOST_NPM_NODE_PATH,
    npmWrapperPath: options?.env?.CODEXHOST_NPM_LAUNCHER_PATH,
    stdoutFd: Array.isArray(options?.stdio) ? options.stdio[1]?.fd : null,
  }) + "\\n");
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  const exitCode = exitCodes[call++] ?? 1;
  setTimeout(() => child.emit("exit", exitCode, null), 5);
  return child;
};
syncBuiltinESMExports();
`,
    );
    const result = spawnSync(
      process.execPath,
      ["--import", pathToFileURL(preloadPath).href, launcherPath, ...userArguments],
      {
        encoding: "utf8",
        env: {
          ...process.env,
          ...environment,
          CODEXHOST_TEST_PLATFORM: platform,
          CODEXHOST_TEST_CALLS: callsPath,
          CODEXHOST_TEST_EXIT_CODES: JSON.stringify(exitCodes),
          npm_execpath: npmCliPath,
        },
        timeout: 2_000,
        windowsHide: true,
      },
    );
    const calls = (
      await readFile(callsPath, "utf8").catch((error) => {
        if (error?.code === "ENOENT") return "";
        throw error;
      })
    )
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    return { result, calls };
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

describe("npm package release", () => {
  it("maps the current host to a release target id", () => {
    expect(hostReleaseTargetId("darwin", "arm64")).toBe("macos-arm64");
    expect(hostReleaseTargetId("darwin", "x64")).toBe("macos-x64");
    expect(hostReleaseTargetId("win32", "x64")).toBe("windows-x64");
    expect(hostReleaseTargetId("win32", "arm64")).toBe("windows-arm64");
    expect(hostReleaseTargetId("linux", "x64")).toBe("linux-x64");
    expect(hostReleaseTargetId("linux", "arm64")).toBe("linux-arm64");
  });

  it("defaults the npm release target to the current host", () => {
    const parsed = parseNpmReleaseArguments([], {
      hostPlatform: "darwin",
      hostArch: "arm64",
    });
    expect(parsed.help).toBe(false);
    expect(parsed.target.id).toBe("macos-arm64");
    expect(parsed.pack).toBe(false);
    expect(parsed.skipBuild).toBe(false);
    expect(parsed.version).toBeUndefined();
  });

  it("parses npm release options", () => {
    const parsed = parseNpmReleaseArguments(
      ["--target", "macos-arm64", "--version", "0.1.0", "--pack", "--skip-build"],
      { hostPlatform: "darwin", hostArch: "arm64" },
    );
    expect(parsed.target.id).toBe("macos-arm64");
    expect(parsed.version).toBe("0.1.0");
    expect(parsed.pack).toBe(true);
    expect(parsed.skipBuild).toBe(true);
  });

  it("rejects cross-operating-system npm targets", () => {
    expect(() =>
      parseNpmReleaseArguments(["--target", "windows-x64"], {
        hostPlatform: "darwin",
        hostArch: "arm64",
      }),
    ).toThrow("requires host platform");
  });

  it("builds the same Rust and TypeScript inputs as the installer channel", () => {
    const commands = npmReleaseBuildCommands(releaseTarget("macos-arm64"));
    expect(commands.map((command) => command.label)).toEqual([
      "TypeScript build",
      "Renderer build",
      "Rust release build",
      "Desktop shell JS build",
    ]);
    const rust = commands.find((command) => command.label === "Rust release build");
    expect(rust.args).toContain("codexhost-launcher");
    expect(rust.args).toContain("codexhost-shim");
    expect(rust.args).toContain("codexhost-updater");
    expect(rust.args).not.toContain("codexhost-screenshot");
    expect(rust.args).not.toContain("codexhost-platform");
    const windowsRust = npmReleaseBuildCommands(
      releaseTarget("windows-x64"),
      "win32",
      { npm_execpath: "C:\\node\\npm-cli.js" },
      "C:\\node\\node.exe",
    ).find((command) => command.label === "Rust release build");
    expect(windowsRust.args).toContain("codexhost-screenshot");
    const shell = commands.find((command) => command.label === "Desktop shell JS build");
    expect(shell.args).toEqual(["apps/desktop-shell/scripts/build.mjs", "--js-only"]);
    const reusedJs = npmReleaseBuildCommands(
      releaseTarget("linux-x64"),
      "linux",
      {},
      "/usr/bin/node",
      { skipJsBuild: true },
    );
    expect(reusedJs.map((command) => command.label)).toEqual(["Rust release build"]);
    const reusedMacJs = npmReleaseBuildCommands(
      releaseTarget("macos-arm64"),
      "darwin",
      {},
      "/usr/bin/node",
      { skipJsBuild: true },
    );
    expect(reusedMacJs.map((command) => command.label)).toEqual(["Rust release build"]);
  });

  it("links Linux native binaries at the glibc baseline instead of the build host's glibc", () => {
    for (const [targetName, rustTarget] of [
      ["linux-x64", "x86_64-unknown-linux-gnu.2.28"],
      ["linux-arm64", "aarch64-unknown-linux-gnu.2.28"],
    ]) {
      const commands = npmReleaseBuildCommands(releaseTarget(targetName));
      expect(commands.map((command) => command.label)).not.toContain("Desktop shell release build");
      const rust = commands.at(-1);
      expect(rust.command).toBe("cargo");
      expect(rust.args[0]).toBe("zigbuild");
      expect(rust.args).toContain(rustTarget);
      expect(rust.args).toContain("codexhost-updater");
    }
    const macos = npmReleaseBuildCommands(releaseTarget("macos-arm64")).find(
      (command) => command.label === "Rust release build",
    );
    expect(macos.args.slice(0, 3)).toEqual(["build", "--target", "aarch64-apple-darwin"]);
  });

  it("runs npm pack through npm_execpath on Windows", () => {
    expect(
      npmPackCommand("win32", { npm_execpath: "C:\\npm\\npm-cli.js" }, "C:\\node.exe"),
    ).toEqual({
      command: "C:\\node.exe",
      args: ["C:\\npm\\npm-cli.js", "pack"],
    });
    expect(npmPackCommand("darwin", {}, "/usr/bin/node")).toEqual({
      command: "npm",
      args: ["pack"],
    });
  });

  it("generates SDK notices from repository license assets", async () => {
    const root = process.cwd();
    const output = await temporaryDirectory();
    try {
      await writeThirdPartyNotices(root, output);
      const notice = await readFile(path.join(output, "THIRD_PARTY_NOTICES.txt"), "utf8");
      const license = await readFile(
        path.join(output, "licenses/OpenCode-SDK-LICENSE.txt"),
        "utf8",
      );
      expect(
        resolveRuntimeLicenseSource(root, {
          packageName: "@opencode-ai/sdk",
          source: "scripts/release/licenses/opencode-ai-sdk-1.18.25-MIT.txt",
        }),
      ).toBe(path.join(root, "scripts/release/licenses/opencode-ai-sdk-1.18.25-MIT.txt"));
      for (const name of ["Qoder", "QoderCN"]) {
        const licensePath = `licenses/${name}-Agent-SDK-LICENSE.txt`;
        expect(notice).toContain(licensePath);
        expect(await readFile(path.join(output, licensePath), "utf8")).toContain(
          "Qoder Product Service Terms",
        );
      }
      expect(notice).toContain("@qoder-ai/qoder-agent-sdk");
      expect(notice).toContain("@qodercn-ai/qodercn-agent-sdk");
      expect(notice).toContain("@opencode-ai/sdk");
      expect(notice).toContain("@opencode/client");
      expect(
        await readFile(path.join(output, "licenses/OpenCode-v2-Client-LICENSE.txt"), "utf8"),
      ).toContain("MIT License");
      expect(notice).toContain("licenses/OpenCode-SDK-LICENSE.txt");
      expect(license).toContain("Copyright (c) 2025 opencode");
      expect(notice).toContain("licenses/DesktopScreenshot-NOTICES.txt");
      const nativeNotices = await readFile(
        path.join(output, "licenses/DesktopScreenshot-NOTICES.txt"),
        "utf8",
      );
      expect(nativeNotices).toContain("xcap 0.9.8");
      expect(nativeNotices).toContain("Apache License");
      expect(notice).toContain("licenses/BotArk-LICENSE.txt");
      expect(await readFile(path.join(output, "licenses/BotArk-LICENSE.txt"), "utf8")).toContain(
        "Copyright (c) 2026 BotHub contributors",
      );
    } finally {
      await rm(output, { recursive: true, force: true });
    }
  });

  it("publishes a scoped platform package with platform constraints", () => {
    const target = releaseTarget("macos-arm64");
    const manifest = createNpmPackageManifest({ version: "0.1.0", target });
    expect(manifest.name).toBe("@codexhost/cli-darwin-arm64");
    expect(npmPlatformPackageName(target)).toBe(manifest.name);
    expect(manifest.private).toBeUndefined();
    expect(manifest.bin).toBeUndefined();
    expect(manifest.os).toEqual(npmPackageOs(target));
    expect(manifest.cpu).toEqual(npmPackageCpu(target));
    expect(manifest.engines.node).toBe(NPM_NODE_ENGINE);
    expect(manifest.publishConfig.access).toBe("public");
    expect(manifest.files).toEqual([
      "bin/**",
      "libexec/**",
      "app/**",
      "licenses/**",
      "README.md",
      "THIRD_PARTY_NOTICES.txt",
    ]);
  });

  it("publishes the repository minimum Node.js version without an upper bound", async () => {
    const rootManifest = JSON.parse(
      await readFile(path.join(import.meta.dirname, "../../package.json"), "utf8"),
    );
    expect(NPM_MINIMUM_NODE_VERSION).toBe(minimumNodeVersionFromEngines(rootManifest.engines.node));
    expect(minimumNodeVersionFromEngines(">=22.19.0 <23.0.0 || >=24.0.0 <25.0.0")).toBe("22.19.0");
    expect(minimumNodeVersionFromEngines(">=24.1.0 || >=22.20.3 <23")).toBe("22.20.3");
    expect(() => minimumNodeVersionFromEngines("^22")).toThrow("no minimum version");
    // No upper bound, but Node.js 23.x lacks node:sqlite APIs that bundled plugins import.
    expect(NPM_NODE_ENGINE).toBe(`>=${NPM_MINIMUM_NODE_VERSION} <23.0.0 || >=24.0.0`);
    expect(NPM_NODE_REQUIREMENT).toBe(`Node.js ${NPM_MINIMUM_NODE_VERSION} or later, except 23.x`);
    expect(createNpmMetaPackageManifest({ version: "0.1.0" }).engines).toEqual({
      node: NPM_NODE_ENGINE,
    });
    for (const id of Object.keys(NPM_PLATFORM_PACKAGE_NAMES)) {
      const target = releaseTarget(id);
      expect(createNpmPackageManifest({ version: "0.1.0", target }).engines).toEqual({
        node: NPM_NODE_ENGINE,
      });
      expect(createNpmReadme({ version: "0.1.0", target })).toContain(NPM_NODE_REQUIREMENT);
    }
    expect(createNpmMetaReadme({ version: "0.1.0" })).toContain(NPM_NODE_REQUIREMENT);
  });

  it.each([
    ["22.0.0", 1],
    ["22.18.9", 1],
    ["20.19.0", 1],
    [NPM_MINIMUM_NODE_VERSION, 0],
    ["23.0.0", 1],
    ["23.3.9", 1],
    ["23.4.0", 1],
    ["23.11.0", 1],
    ["24.0.0", 0],
    ["25.2.1", 0],
  ])("gates the npm wrapper on Node.js %s", async (nodeVersion, status) => {
    const root = await temporaryDirectory();
    const launcherPath = path.join(root, "codexhost.mjs");
    const preloadPath = path.join(root, "node-version-preload.mjs");
    try {
      await writeFile(launcherPath, createNpmBinLauncherSource({ version: "1.2.3" }));
      await writeFile(
        preloadPath,
        `Object.defineProperty(process.versions, "node", { configurable: true, value: ${JSON.stringify(nodeVersion)} });\n`,
      );
      const result = spawnSync(
        process.execPath,
        ["--import", pathToFileURL(preloadPath).href, launcherPath, "--version"],
        { encoding: "utf8", windowsHide: true },
      );
      expect(result.status, result.stderr).toBe(status);
      if (status === 0) {
        expect(result.stdout).toBe("1.2.3\n");
      } else {
        expect(result.stdout).toBe("");
        expect(result.stderr).toBe(
          `codexhost: Node.js ${nodeVersion} is not supported; ${NPM_PACKAGE_NAME} requires ${NPM_NODE_REQUIREMENT}.\n`,
        );
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("publishes one meta package with exact optional platform dependencies", () => {
    const manifest = createNpmMetaPackageManifest({ version: "0.1.0" });
    expect(manifest.name).toBe(NPM_PACKAGE_NAME);
    expect(manifest.bin.codexhost).toBe("bin/codexhost.js");
    expect(manifest.os).toBeUndefined();
    expect(manifest.cpu).toBeUndefined();
    expect(manifest.optionalDependencies).toEqual(
      Object.fromEntries(Object.values(NPM_PLATFORM_PACKAGE_NAMES).map((name) => [name, "0.1.0"])),
    );
  });

  it("prints the star prompt before npm launch setup begins", () => {
    const source = createNpmBinLauncherSource({ version: "0.1.0" });
    const promptCall = source.indexOf("  printStarPrompt();");
    const platformResolution = source.indexOf("const platformPackages =");

    expect(promptCall).toBeGreaterThanOrEqual(0);
    expect(promptCall).toBeLessThan(platformResolution);
    expect(source.match(/\n {2}printStarPrompt\(\);/gu)).toHaveLength(1);
  });

  it("routes bare codexhost to the default launcher chooser and injects resources for explicit launch", () => {
    const source = createNpmBinLauncherSource({ version: "0.1.0" });
    expect(source).toContain('"darwin-arm64": "@codexhost/cli-darwin-arm64"');
    expect(source).toContain('"linux-x64": "@codexhost/cli-linux-x64"');
    expect(source).toContain('"linux-arm64": "@codexhost/cli-linux-arm64"');
    expect(source).toContain("require.resolve");
    expect(source).toContain("--omit=optional");
    expect(source).toContain("launchArguments = []");
    expect(source).toContain('userArguments[0] === "app"');
    expect(source).toContain('userArguments[0] === "launch-prefs"');
    expect(source).toContain('extras.push("--node", process.execPath)');
    expect(source).toContain('extras.push("--shim", shim)');
    expect(source).toContain('extras.push("--host-runtime", hostRuntime)');
    expect(source).toContain('extras.push("--desktop-controller", desktopController)');
    expect(source).toContain('extras.push("--renderer", rendererExtension)');
    expect(source).toContain('if (launchArguments?.[0] === "launch")');
    expect(source).toContain('launchArguments.length === 0 || launchArguments[0] === "launch"');
    expect(source).toContain('userArguments[0] === "remote"');
    expect(source).toContain('userArguments[0] === "broker"');
    expect(source).toContain("brokerArguments = userArguments.slice(1)");
    expect(source).toContain('"--node", process.execPath, "--host-runtime", hostRuntime');
    expect(source).toContain('remoteArguments[0] === "install"');
    expect(source).toContain('remoteArguments[0] === "uninstall"');
    expect(source).toContain('runNativeBroker("install"');
    expect(source).toContain('runNativeBroker("uninstall"');
    expect(source).toContain('userArguments[0] === "delegate"');
    expect(source).toContain('userArguments[0] === "thread"');
    expect(source).toContain('userArguments[0] === "role"');
    expect(source).toContain('userArguments[0] === "client"');
    expect(source).toContain('userArguments[0] === "events"');
    expect(source).toContain("codexhost role list|check ...");
    expect(source).toContain('userArguments[0] === "console"');
    expect(source).toContain('[consoleServer, userArguments[0] === "update" ? "update" : "open"]');
    expect(source).toContain('"--codexhost-delegation-cli"');
    expect(source).toContain("CODEXHOST_CLI_PATH");
    expect(source).toContain('"--codexhost-remote"');
    expect(source).toContain('"--host-runtime", hostRuntime');
    expect(source).toContain('stdio: ["ignore", "pipe", "inherit"]');
    expect(source).toContain('const readyMarker = "ready\\n"');
    expect(source).toContain("path.dirname(path.dirname(path.resolve(process.argv[1])))");
    expect(source).not.toContain("runtime/node");
  });

  it.each(["web", "stop", "status"])("routes %s to the native service command", async (command) => {
    const options = command === "web" ? ["--port", "4501", "--public-url", ""] : [];
    const { result, calls } = await runGeneratedWrapperLifecycle(
      "darwin",
      [command, ...options],
      [0],
    );
    expect(result.status, result.stderr).toBe(0);
    expect(calls).toHaveLength(1);
    expect(calls[0].args).toEqual(
      command === "status"
        ? ["status"]
        : [
            command,
            "--node",
            process.execPath,
            "--host-runtime",
            expect.stringMatching(/host-runtime\.mjs$/u),
            "--web-runtime",
            expect.stringMatching(/web-server\.mjs$/u),
            ...options,
          ],
    );
  });

  it.each(["on", "off", "status"])(
    "routes autostart %s with the npm entrypoint",
    async (action) => {
      const { result, calls } = await runGeneratedWrapperLifecycle(
        "darwin",
        ["autostart", action],
        [0],
      );
      expect(result.status, result.stderr).toBe(0);
      expect(calls).toHaveLength(1);
      expect(calls[0].args).toEqual(["autostart", action]);
      expect(calls[0].npmNodePath).toBe(process.execPath);
      expect(calls[0].npmWrapperPath).toMatch(/bin[/\\\\]codexhost\.js$/u);
    },
  );

  it.each([
    ["host", "info", "--refresh", "true"],
    ["host", "list", "--format", "json"],
    ["host", "--help"],
    ["host", "-h"],
    ["host", "help"],
    ["project", "list", "--query", "bat"],
    ["role", "list", "--format", "json"],
    ["role", "check", "architect"],
    ["thread", "file", "thread-id", "--path", "outputs/result.png"],
    ["group", "post", "room-id", "--to", "@reviewer", "--message", "Review"],
    ["schedule", "create", "--name", "Review", "--prompt", "Review changes", "--in", "10m"],
    ["browser", "tabs", "--format", "json"],
    ["ui", "decide", "--file", "-"],
  ])("routes discovery, file reads and help through the npm CLI: %j", async (...args) => {
    const { result, calls } = await runGeneratedWrapperLifecycle("darwin", args, [0]);
    expect(result.status, result.stderr).toBe(0);
    expect(calls).toHaveLength(1);
    expect(calls[0].args).toEqual([
      expect.stringMatching(/host-runtime\.mjs$/u),
      "--codexhost-delegation-cli",
      ...args,
    ]);
  });

  it("passes the native Windows launcher to npm computer calls", async () => {
    const { result, calls } = await runGeneratedWrapperLifecycle(
      "win32",
      ["computer", "call", "screenshot", "--host", "remote-peer:desktop"],
      [0],
      { CODEXHOST_LAUNCHER_EXECUTABLE: undefined },
    );
    expect(result.status, result.stderr).toBe(0);
    expect(calls[0].env.CODEXHOST_LAUNCHER_EXECUTABLE).toBe(
      path.resolve(path.dirname(calls[0].args[0]), "..", "bin", "codexhost.exe"),
    );
  });

  it("passes background Web through without launching Desktop", async () => {
    const { result, calls } = await runGeneratedWrapperLifecycle(
      "darwin",
      ["web", "--background"],
      [0],
    );
    expect(result.status, result.stderr).toBe(0);
    expect(calls).toHaveLength(1);
    expect(calls[0].args[0]).toBe("web");
    expect(calls[0].args.at(-1)).toBe("--background");
  });

  it.each(["ensure", "stop"])(
    "supplies native resources for independent host %s without launching Desktop",
    async (command) => {
      const data = path.resolve("isolated-host-data");
      const { result, calls } = await runGeneratedWrapperLifecycle(
        "darwin",
        ["host", command, "--data", data],
        [0],
        managedSshEnvironment,
      );
      expect(result.status, result.stderr).toBe(0);
      expect(calls).toHaveLength(1);
      expect(calls[0].args).toEqual([
        "host",
        command,
        "--node",
        process.execPath,
        "--host-runtime",
        expect.stringMatching(/host-runtime\.mjs$/u),
        "--data",
        path.join(os.homedir(), ".codexhost"),
        "--data",
        data,
      ]);
      expect(calls[0].args).not.toContain("launch");
    },
  );

  it.each(["darwin", "linux", "win32"])(
    "keeps automatic Node selection compatible on %s",
    async (platform) => {
      const { result, calls } = await runGeneratedWrapperLifecycle(platform, ["launch"], [0]);
      expect(result.status, result.stderr).toBe(0);
      expect(calls).toHaveLength(1);
      expect(calls[0].npmNodePath).toBe(process.execPath);
      const nodeIndex = calls[0].args.indexOf("--node");
      if (platform === "darwin") expect(nodeIndex).toBe(-1);
      else expect(calls[0].args[nodeIndex + 1]).toBe(process.execPath);
    },
  );

  it("preserves an explicit macOS Node override", async () => {
    const customNode = "/custom/node";
    const { result, calls } = await runGeneratedWrapperLifecycle(
      "darwin",
      ["launch", "--node", customNode],
      [0],
    );
    expect(result.status, result.stderr).toBe(0);
    expect(calls[0].args.filter((argument) => argument === "--node")).toHaveLength(1);
    expect(calls[0].args[calls[0].args.indexOf("--node") + 1]).toBe(customNode);
  });

  const brokerTail = [
    "--node",
    process.execPath,
    "--host-runtime",
    expect.stringMatching(/host-runtime\.mjs$/u),
  ];
  const brokerHarnessArguments = [
    [],
    ["--harness", "antigravity"],
    ["--harness", "codebuddy"],
    ["--harness", "workbuddy"],
    ["--harness", "workbuddy-cn"],
    ["--harness", "cursor-cli"],
  ];

  it.each(["install", "stop", "uninstall"])(
    "manages every Aqua broker after a successful macOS remote %s",
    async (command) => {
      const { result, calls } = await runGeneratedWrapperLifecycle(
        "darwin",
        ["remote", command],
        [0, ...brokerHarnessArguments.map(() => 0)],
      );

      expect(result.status, result.stderr).toBe(0);
      expect(calls.slice(1).map((call) => call.args)).toEqual(
        brokerHarnessArguments.map((harness) => ["broker", command, ...harness, ...brokerTail]),
      );
    },
  );

  it("keeps managing later brokers and reports the first broker failure", async () => {
    const { result, calls } = await runGeneratedWrapperLifecycle(
      "darwin",
      ["remote", "install"],
      [0, 0, 5, 6, 0, 0],
    );

    expect(result.status).toBe(5);
    expect(calls).toHaveLength(1 + brokerHarnessArguments.length);
  });

  it("reports a macOS broker status failure after remote status succeeds", async () => {
    const { result, calls } = await runGeneratedWrapperLifecycle(
      "darwin",
      ["remote", "status"],
      [0, 0, 9, 0, 0, 0],
    );

    expect(result.status).toBe(9);
    expect(calls).toHaveLength(1 + brokerHarnessArguments.length);
    expect(calls.slice(1).map((call) => call.args)).toEqual(
      brokerHarnessArguments.map((harness) => ["broker", "status", ...harness, ...brokerTail]),
    );
    for (const call of calls.slice(1)) {
      expect(call.args.slice(0, 2)).toEqual(["broker", "status"]);
      expect(call.stdoutFd).toBe(2);
    }
  });

  it("does not manage an Aqua broker for Linux remote installs", async () => {
    const { result, calls } = await runGeneratedWrapperLifecycle(
      "linux",
      ["remote", "install"],
      [0],
    );

    expect(result.status, result.stderr).toBe(0);
    expect(calls).toHaveLength(1);
  });

  it.each(["darwin", "linux"])("forwards remote restart on %s", async (platform) => {
    const { result, calls } = await runGeneratedWrapperLifecycle(
      platform,
      ["remote", "restart"],
      [0],
    );
    expect(result.status, result.stderr).toBe(0);
    expect(calls.map((call) => call.args.slice(1, 3))).toEqual([["--codexhost-remote", "restart"]]);
  });

  it.each(["darwin", "linux"])(
    "forwards a bare remote command on %s as usage, not as an injected option",
    async (platform) => {
      const { result, calls } = await runGeneratedWrapperLifecycle(platform, ["remote"], [0]);

      expect(result.status, result.stderr).toBe(0);
      expect(calls).toHaveLength(1);
      expect(calls[0].args).toEqual([
        expect.stringMatching(/host-runtime\.mjs$/u),
        "--codexhost-remote",
        "help",
        "--node",
        process.execPath,
        "--shim",
        expect.stringMatching(/codexhost-shim$/u),
        "--host-runtime",
        expect.stringMatching(/host-runtime\.mjs$/u),
      ]);
    },
  );

  it("does not install the Aqua broker when remote installation fails", async () => {
    const { result, calls } = await runGeneratedWrapperLifecycle(
      "darwin",
      ["remote", "install"],
      [7],
    );

    expect(result.status).toBe(7);
    expect(calls).toHaveLength(1);
  });

  it("injects the npm Node and Host Runtime into direct broker status", async () => {
    const { result, calls } = await runGeneratedWrapperLifecycle(
      "darwin",
      ["broker", "status"],
      [0],
    );

    expect(result.status, result.stderr).toBe(0);
    expect(calls).toHaveLength(1);
    expect(calls[0].args).toEqual([
      "broker",
      "status",
      "--node",
      process.execPath,
      "--host-runtime",
      expect.stringMatching(/host-runtime\.mjs$/u),
    ]);
  });

  it("documents background Web and uninstall commands in both npm READMEs", () => {
    for (const readme of [
      createNpmMetaReadme({ version: "0.1.0" }),
      createNpmReadme({ version: "0.1.0", target: releaseTarget("windows-x64") }),
    ]) {
      for (const command of [
        "codexhost web",
        "codexhost status",
        "codexhost autostart on",
        "codexhost autostart off",
        "codexhost stop",
        `npm uninstall -g ${NPM_PACKAGE_NAME}`,
        "tailscale serve status",
        "tailscale serve --https=443 --set-path=/ off",
      ])
        expect(readme).toContain(command);
      expect(readme).toContain("127.0.0.1:4400");
      expect(readme).toContain("--trusted-proxy");
      expect(readme).toContain("--public-url");
    }
  });

  it("keeps Windows launcher supervision alive after the ready handshake", async () => {
    const result = await runLauncherLifecycle("win32");
    const readme = createNpmMetaReadme({ version: "0.1.0" });

    expect(result.error).toBeUndefined();
    expect(result.status, result.stderr).toBe(7);
    expect(result.stderr).toContain("received Launcher ready");
    expect(result.stderr).toContain("Launcher exited after ready");
    expect(result.stdout).toBe(
      "⭐ If this project helps you, please give us a Star ⭐\n" +
        "https://github.com/BytePioneer-AI/codex-host\n" +
        launcherStdout,
    );
    expect(readme).toContain("On Windows, the command remains attached until Codex Desktop exits");
    expect(readme).toContain("process trees of completed commands");
  });

  it.each(["win32", "darwin", "linux"])(
    "rejects mismatched platform payloads before spawning on %s",
    async (platform) => {
      for (const platformVersion of ["0.0.9", "0.2.0", null]) {
        const result = await runLauncherLifecycle(platform, { platformVersion });
        expect(result.status, result.stderr).toBe(1);
        expect(result.stderr).toContain("platform package version mismatch");
        expect(result.stderr).toContain(`@codexhost/cli-${platform}-x64`);
        expect(result.stderr).toContain("expected 0.1.0");
        expect(result.stderr).toContain(
          `npm install -g @codexhost/cli@0.1.0 @codexhost/cli-${platform}-x64@0.1.0`,
        );
        expect(result.stderr).not.toContain("received Launcher ready");
        expect(result.stdout).not.toContain("startup:");
      }
    },
  );

  it.each(["darwin", "linux"])("returns after the ready handshake on %s", async (platform) => {
    const result = await runLauncherLifecycle(platform);

    expect(result.error).toBeUndefined();
    expect(result.status, result.stderr).toBe(0);
    expect(result.stderr).toContain("received Launcher ready");
    expect(result.stderr).not.toContain("Launcher exited after ready");
    expect(result.stdout).toContain("Shared Host stopped; interrupted 2 running task(s)\n");
    expect(result.stdout).not.toContain("ready\n");
    expect(result.stdout).toBe(
      "⭐ If this project helps you, please give us a Star ⭐\n" +
        "https://github.com/BytePioneer-AI/codex-host\n" +
        launcherStdout,
    );
  });

  it("uses a Chinese star prompt for a Chinese locale", async () => {
    const result = await runLauncherLifecycle("darwin", { locale: "zh_CN.UTF-8" });

    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toBe(
      "⭐ 如果这个项目对你有帮助，请给我们一个 Star ⭐\n" +
        "https://github.com/BytePioneer-AI/codex-host\n" +
        launcherStdout,
    );
  });

  it("colors the star prompt on a TTY and honors NO_COLOR", async () => {
    const colored = await runLauncherLifecycle("darwin", { tty: true });
    const plain = await runLauncherLifecycle("darwin", { noColor: true, tty: true });

    expect(colored.status, colored.stderr).toBe(0);
    expect(colored.stdout).toBe(
      "\u001B[33m⭐ If this project helps you, please give us a Star ⭐\u001B[0m\n" +
        "\u001B[36mhttps://github.com/BytePioneer-AI/codex-host\u001B[0m\n" +
        launcherStdout,
    );
    expect(plain.status, plain.stderr).toBe(0);
    expect(plain.stdout).toBe(
      "⭐ If this project helps you, please give us a Star ⭐\n" +
        "https://github.com/BytePioneer-AI/codex-host\n" +
        launcherStdout,
    );
  });

  const defaultDataDir = path.join(os.homedir(), ".codexhost");
  it.each([
    { args: ["schedule", "list"], dataDir: managedSshEnvironment.CODEXHOST_DATA_DIR },
    { args: ["browser", "tabs"], dataDir: defaultDataDir },
    { args: ["ui", "decide", "--file", "-"], dataDir: defaultDataDir },
    { args: ["host", "list"], dataDir: defaultDataDir },
    { args: ["role", "list"], dataDir: defaultDataDir },
    { args: ["client", "set", "reviewer", "--scope", "read"], dataDir: defaultDataDir },
    { args: ["client", "remove", "reviewer"], dataDir: defaultDataDir },
    { args: ["launch"], dataDir: defaultDataDir },
  ])("isolates managed SSH bootstrap variables for $args", async ({ args, dataDir }) => {
    const { result, calls } = await runGeneratedWrapperLifecycle(
      "darwin",
      args,
      [0],
      managedSshEnvironment,
    );
    expect(result.status, result.stderr).toBe(0);
    expect(calls).toHaveLength(1);
    expect(calls[0].env).toEqual({
      CODEXHOST_DATA_DIR: dataDir,
      CODEXHOST_CLAUDE_COMMAND: managedSshEnvironment.CODEXHOST_CLAUDE_COMMAND,
    });
  });

  it.runIf(process.platform === "darwin")(
    "locates Homebrew npm when Node and npm do not share an official prefix",
    async () => {
      const root = await temporaryDirectory();
      try {
        const { brewPrefix, cellarNode } = await createHomebrewNodeLayout(root);
        const { userBin } = await createGlobalCodexhostInstall(brewPrefix);
        const result = spawnCodexhost(cellarNode, userBin, ["--help"]);
        expect(result.status).toBe(0);
        expect(result.stderr).toBe("");
        expect(result.stdout).toContain("usage:");
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  it.runIf(process.platform === "darwin")(
    "opens the packaged console with the npm update environment and the Launcher",
    async () => {
      const root = await temporaryDirectory();
      try {
        const { brewPrefix, cellarNode } = await createHomebrewNodeLayout(root);
        const { userBin, packageRoot } = await createGlobalCodexhostInstall(brewPrefix);
        const missing = spawnCodexhost(cellarNode, userBin, ["console"]);
        expect(missing.status).toBe(1);
        expect(missing.stderr).toContain("missing console");

        await writeFile(
          path.join(packageRoot, "app", "console-server.mjs"),
          "console.log(JSON.stringify({ args: process.argv.slice(2), launcher: process.env.CODEXHOST_LAUNCHER_EXECUTABLE, packageRoot: process.env.CODEXHOST_NPM_PACKAGE_ROOT }));\n",
        );
        // Recovery must not depend on the resources used to launch Desktop.
        for (const relative of [
          "libexec/codexhost-shim",
          "app/host-runtime.mjs",
          "app/desktop-controller.mjs",
          "app/renderer-extension.js",
        ]) {
          await rm(path.join(packageRoot, relative));
        }
        await writeExecutable(
          path.join(packageRoot, "bin", "codexhost"),
          '#!/bin/sh\necho "early-launcher-reached" >&2\nexit 23\n',
        );
        const launch = spawnCodexhost(cellarNode, userBin, []);
        expect(launch.status).toBe(23);
        expect(launch.stderr).toContain("early-launcher-reached");
        const result = spawnCodexhost(cellarNode, userBin, ["console"]);
        expect(result.status).toBe(0);
        const reported = JSON.parse(result.stdout);
        expect(reported.args).toEqual(["open"]);
        const realPackageRoot = await realpath(packageRoot);
        expect(reported.launcher).toBe(path.join(realPackageRoot, "bin", "codexhost"));
        expect(reported.packageRoot).toBe(realPackageRoot);
        expect(spawnCodexhost(cellarNode, userBin, ["console", "extra"]).status).toBe(1);
        const update = spawnCodexhost(cellarNode, userBin, ["update"]);
        expect(update.status).toBe(0);
        expect(JSON.parse(update.stdout)).toEqual({ ...reported, args: ["update"] });
        expect(spawnCodexhost(cellarNode, userBin, ["update", "extra"]).status).toBe(1);
        await writeFile(path.join(packageRoot, "app", "console-server.mjs"), "process.exit(7);\n");
        expect(spawnCodexhost(cellarNode, userBin, ["update"]).status).toBe(7);
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  it("rejects unknown host subcommands with updated usage", async () => {
    const { result, calls } = await runGeneratedWrapperLifecycle("darwin", ["host", "bogus"], [0]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("host expects info, list, ensure or stop");
    expect(calls).toHaveLength(0);
  });

  it("handles top-level help alias and console/update help flags", async () => {
    const helpOutputs = await Promise.all(
      ["--help", "-h", "help"].map((arg) => runGeneratedWrapperLifecycle("darwin", [arg], [0])),
    );
    for (const { result, calls } of helpOutputs) {
      expect(result.status, result.stderr).toBe(0);
      expect(result.stderr).toBe("");
      expect(result.stdout).toBe(helpOutputs[0].result.stdout);
      expect(calls).toHaveLength(0);
    }
    expect(helpOutputs[0].result.stdout).toContain("codexhost browser ");
    expect(helpOutputs[0].result.stdout).toContain("codexhost ui ");
    expect(helpOutputs[0].result.stdout).toContain("codexhost host list");
    expect(helpOutputs[0].result.stdout).toContain(
      "codexhost launch-prefs get --json | set --surface <native-shell|codex-desktop>",
    );

    for (const command of ["console", "update"]) {
      for (const flag of ["--help", "-h"]) {
        const { result, calls } = await runGeneratedWrapperLifecycle(
          "darwin",
          [command, flag],
          [0],
        );
        expect(result.status, result.stderr).toBe(0);
        expect(result.stdout).toBe(`usage: codexhost ${command}\n`);
        expect(result.stderr).toBe("");
        expect(calls).toHaveLength(0);
      }
    }
  });

  it("keeps the npm wrapper in sync with public delegation and launcher CLI commands", async () => {
    const repoRoot = path.resolve(import.meta.dirname, "../..");
    const delegationSource = await readFile(
      path.join(repoRoot, "packages/host-runtime/src/delegation-cli.ts"),
      "utf8",
    );
    const launcherHelpSource = await readFile(
      path.join(repoRoot, "crates/launcher/src/cli_help.rs"),
      "utf8",
    );

    const delegationGroups = [
      ...new Set(
        [...delegationSource.matchAll(/\bgroup\s*===\s*"([a-z][a-z0-9-]*)"/gu)].map((m) => m[1]),
      ),
    ].sort();
    const hostSubcommands = [
      ...new Set(
        [
          ...delegationSource.matchAll(
            /\bgroup\s*===\s*"host"\s*&&\s*command\s*===\s*"([a-z][a-z0-9-]*)"/gu,
          ),
        ].map((m) => m[1]),
      ),
    ].sort();

    // Commands exposed by crates/launcher/src/cli_help.rs that are internal or Desktop-shell-only.
    const launcherInternalOnly = new Set([
      "stop-for-update", // Internal updater stop hook
      "desktop-screenshot", // Desktop shell native screenshot helper
      "open-file", // Desktop shell file opener helper
      "reveal-file", // Desktop shell reveal-in-finder/explorer helper
      "file-applications", // Desktop shell open-with query helper
      "open-file-with", // Desktop shell open-with helper
      "open-loopback-url", // Internal loopback URL opener
      "proxy-environment", // Internal system proxy probe helper
      "web-service", // Internal background web service supervisor
    ]);
    const launcherPublicCommands = [
      ...new Set(
        [...launcherHelpSource.matchAll(/^\s*"([a-z][a-z0-9-]*)"(?:\s+if\b[^=]*)?\s*=>/gmu)].map(
          (m) => m[1],
        ),
      ),
    ]
      .filter((command) => !launcherInternalOnly.has(command))
      .sort();

    // Guard against parser regressions silently turning this gate into a no-op.
    expect(delegationGroups.length).toBeGreaterThanOrEqual(10);
    expect(hostSubcommands).toEqual(expect.arrayContaining(["info", "list"]));
    expect(launcherPublicCommands.length).toBeGreaterThanOrEqual(10);

    const root = await temporaryDirectory();
    try {
      const { launcherPath, npmCliPath, platformRoot } = await createLauncherLifecycleFixture(
        root,
        "darwin",
      );
      await writeExecutable(path.join(platformRoot, "app", "console-server.mjs"), "// fixture\n");
      const preloadPath = path.join(root, "parity-preload.mjs");
      const callsPath = path.join(root, "parity-calls.jsonl");
      await writeFile(
        preloadPath,
        `import childProcess from "node:child_process";
import { appendFileSync } from "node:fs";
import { EventEmitter } from "node:events";
import { syncBuiltinESMExports } from "node:module";
import { PassThrough } from "node:stream";

Object.defineProperty(process, "platform", { configurable: true, value: "darwin" });
Object.defineProperty(process, "arch", { configurable: true, value: "x64" });
childProcess.spawn = (command, args) => {
  appendFileSync(process.env.CODEXHOST_TEST_CALLS, JSON.stringify({ command, args }) + "\\n");
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  setTimeout(() => child.emit("exit", 0, null), 1);
  return child;
};
syncBuiltinESMExports();
`,
      );
      const env = {
        ...process.env,
        CODEXHOST_TEST_CALLS: callsPath,
        npm_execpath: npmCliPath,
      };
      const runWrapper = async (args) => {
        await writeFile(callsPath, "");
        const result = spawnSync(
          process.execPath,
          ["--import", pathToFileURL(preloadPath).href, launcherPath, ...args],
          { encoding: "utf8", env, timeout: 2_000, windowsHide: true },
        );
        const calls = (await readFile(callsPath, "utf8"))
          .trim()
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line));
        return { result, calls };
      };

      const helpResult = await runWrapper(["--help"]);
      expect(helpResult.result.status, helpResult.result.stderr).toBe(0);
      const helpText = helpResult.result.stdout;

      for (const group of delegationGroups) {
        expect(helpText, `--help missing delegation group '${group}'`).toContain(
          `  codexhost ${group}`,
        );
        const subcommands = group === "host" ? hostSubcommands : ["--help"];
        for (const sub of subcommands) {
          if (group === "host") {
            expect(helpText, `--help missing 'host ${sub}'`).toContain(`  codexhost host ${sub}`);
          }
          const { result, calls } = await runWrapper([group, sub]);
          expect(result.status, `${group} ${sub}: ${result.stderr}`).toBe(0);
          expect(result.stderr).not.toContain("unknown command");
          expect(calls).toHaveLength(1);
          expect(calls[0].args).toEqual([
            expect.stringMatching(/host-runtime\.mjs$/u),
            "--codexhost-delegation-cli",
            group,
            sub,
          ]);
        }
      }

      for (const command of launcherPublicCommands) {
        expect(helpText, `--help missing launcher command '${command}'`).toContain(
          `  codexhost ${command}`,
        );
        const { result, calls } = await runWrapper([command]);
        expect(result.status, `${command}: ${result.stderr}`).toBe(0);
        expect(result.stderr).not.toContain("unknown command");
        expect(calls).toHaveLength(1);
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it.each(["--version", "-v", "-V"])("prints the npm package version for %s", async (option) => {
    const root = await temporaryDirectory();
    const launcherPath = path.join(root, "codexhost.mjs");
    try {
      await writeFile(launcherPath, createNpmBinLauncherSource({ version: "1.2.3" }));
      const result = spawnSync(process.execPath, [launcherPath, option], {
        encoding: "utf8",
        windowsHide: true,
      });
      expect(result.status).toBe(0);
      expect(result.stdout).toBe("1.2.3\n");
      expect(result.stderr).toBe("");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("validates the npm package allowlist without an embedded Node runtime", async () => {
    const root = await temporaryDirectory();
    const target = releaseTarget("macos-arm64");
    try {
      await createNpmPackageFixture(root, target);
      const paths = await validateNpmPackage({
        packageRoot: root,
        target,
        root: "/repo/source",
      });
      expect(paths).toEqual(expectedNpmPackagePaths(target));
      expect(paths).toContain("licenses/OpenCode-SDK-LICENSE.txt");
      expect(paths).not.toContain("runtime/node");
      expect(paths).toContain("bin/codexhost");
      expect(paths).toContain("libexec/codexhost-chrome-host");
      expect(paths).toContain("libexec/codexhost-shim");
      expect(paths).toContain("app/chrome-extension/manifest.json");
      expect(paths).toContain("app/desktop-shell-runtime.json");
      expect(paths).toContain("app/desktop-shell/main.cjs");
      expect(paths).toContain("app/desktop-shell/shell-version.json");
      expect(paths).toContain("app/desktop-shell/preload/main-preload.cjs");
      expect(paths).toContain("app/desktop-shell/preload/extension-window-preload.cjs");
      expect(paths).toContain("app/desktop-shell/runtime-installer.mjs");
      expect(paths).toContain("app/desktop-shell/ui/loading.html");
      expect(paths).toContain("app/desktop-shell/icons/tray-macos.png");
      // Reject shell-version.json when appVersion drifts from package.json version.
      await writeFile(
        path.join(root, "app/desktop-shell/shell-version.json"),
        `${JSON.stringify({ appVersion: "45.8.2-1" }, null, 2)}\n`,
      );
      await expect(
        validateNpmPackage({ packageRoot: root, target, root: "/repo/source" }),
      ).rejects.toThrow("shell-version.json appVersion must match package version");
      await writeFile(
        path.join(root, "app/desktop-shell/shell-version.json"),
        `${JSON.stringify({ appVersion: "0.1.0" }, null, 2)}\n`,
      );
      // npm platform packages must NEVER embed Electron or desktop shell binaries.
      expect(paths.some((p) => p.includes("CodexHost.app"))).toBe(false);
      expect(paths.some((p) => p.includes("codexhost-shell"))).toBe(false);
      expect(paths.some((p) => p.includes("Electron"))).toBe(false);
      const winPaths = expectedNpmPackagePaths(releaseTarget("windows-x64"));
      expect(winPaths).toContain("libexec/codexhost-chrome-host.exe");
      expect(winPaths).toContain("libexec/codexhost-node-repl.exe");
      expect(winPaths).toContain("libexec/codexhost-screenshot.exe");
      expect(winPaths).toContain("app/desktop-shell-runtime.json");
      expect(winPaths).toContain("app/desktop-shell/main.cjs");
      expect(winPaths).toContain("app/desktop-shell/shell-version.json");
      expect(winPaths).toContain("app/desktop-shell/runtime-installer.mjs");
      expect(winPaths.some((p) => p.includes("codexhost-shell"))).toBe(false);
      const linuxPaths = expectedNpmPackagePaths(releaseTarget("linux-x64"));
      expect(linuxPaths).not.toContain("app/desktop-shell-runtime.json");
      expect(linuxPaths.some((p) => p.includes("desktop-shell"))).toBe(false);
      expect(linuxPaths).not.toContain("libexec/codexhost-shell");

      // Explicitly reject desktop shell binaries if accidentally added to an npm package.
      for (const forbidden of [
        "libexec/CodexHost.app/Contents/MacOS/CodexHost",
        "libexec/codexhost-shell/codexhost-shell.exe",
        "app/desktop-shell/default_app.asar",
        "app/desktop-shell/en-US.pak",
        "app/desktop-shell/codexhost_macos_bridge.node",
      ]) {
        const badBinary = path.join(root, ...forbidden.split("/"));
        await mkdir(path.dirname(badBinary), { recursive: true });
        await writeFile(badBinary, "binary");
        await expect(
          validateNpmPackage({ packageRoot: root, target, root: "/repo/source" }),
        ).rejects.toThrow("must not embed desktop shell binaries");
        await rm(badBinary);
      }
      expect(paths).not.toContain("libexec/codexhost-node-repl");
      expect(paths).not.toContain("libexec/codexhost-screenshot");
      expect(paths).toContain("libexec/codexhost-updater");
      expect(paths).toContain("app/codexhost-distribution.json");
      const claudeEntry = path.join(root, "app/plugins/claude-code/plugin.mjs");
      const originalClaudeEntry = await readFile(claudeEntry, "utf8");
      const sharedChunk = path.join(root, "app/plugins/_shared/chunk-ABCD1234.mjs");
      const dynamicChunk = path.join(root, "app/plugins/_shared/chunk-DYN789.mjs");
      await mkdir(path.dirname(sharedChunk), { recursive: true });
      await writeFile(claudeEntry, 'export { shared } from "../_shared/chunk-ABCD1234.mjs";\n');
      await writeFile(sharedChunk, 'export const shared = () => import("./chunk-DYN789.mjs");\n');
      await writeFile(dynamicChunk, "export const dynamic = 2;\n");
      const validatedWithChunks = await validateNpmPackage({
        packageRoot: root,
        target,
        root: "/repo/source",
      });
      expect(validatedWithChunks).toContain("app/plugins/_shared/chunk-ABCD1234.mjs");
      expect(validatedWithChunks).toContain("app/plugins/_shared/chunk-DYN789.mjs");
      await rm(dynamicChunk);
      await expect(
        validateNpmPackage({ packageRoot: root, target, root: "/repo/source" }),
      ).rejects.toThrow(
        "missing referenced shared plugin chunks: app/plugins/_shared/chunk-DYN789.mjs",
      );
      await writeFile(dynamicChunk, "export const dynamic = 2;\n");
      for (const badSpecifier of [
        "../_shared/chunk-ABCD1234.mjs?v=1",
        "..\\_shared\\chunk-ABCD1234.mjs",
      ]) {
        await writeFile(claudeEntry, `import ${JSON.stringify(badSpecifier)};\n`);
        await expect(
          validateNpmPackage({ packageRoot: root, target, root: "/repo/source" }),
        ).rejects.toThrow("invalid relative import");
      }
      await writeFile(claudeEntry, 'export { shared } from "../_shared/chunk-ABCD1234.mjs";\n');
      const orphanChunk = path.join(root, "app/plugins/_shared/orphan-9999.mjs");
      await writeFile(orphanChunk, "export const unused = 0;\n");
      await expect(
        validateNpmPackage({ packageRoot: root, target, root: "/repo/source" }),
      ).rejects.toThrow("unreferenced shared plugin chunks: app/plugins/_shared/orphan-9999.mjs");
      await rm(orphanChunk);
      for (const disallowed of [
        "app/plugins/_shared/chunk-ABCD1234.mjs.map",
        "app/plugins/_shared/manifest.json",
        "app/plugins/_shared/nested/chunk.mjs",
      ]) {
        const badPath = path.join(root, ...disallowed.split("/"));
        await mkdir(path.dirname(badPath), { recursive: true });
        await writeFile(badPath, "unexpected");
        await expect(
          validateNpmPackage({ packageRoot: root, target, root: "/repo/source" }),
        ).rejects.toThrow(`non-allowlist files: ${disallowed}`);
        await rm(badPath);
      }
      await writeFile(
        sharedChunk,
        'export const shared = () => import("./chunk-DYN789.mjs");\nconst leaked = "/repo/source";\n',
      );
      await expect(
        validateNpmPackage({ packageRoot: root, target, root: "/repo/source" }),
      ).rejects.toThrow("forbidden reference: app/plugins/_shared/chunk-ABCD1234.mjs");
      await writeFile(claudeEntry, originalClaudeEntry);
      await rm(path.join(root, "app/plugins/_shared"), { recursive: true });
      await mkdir(path.join(root, "runtime"), { recursive: true });
      await writeFile(path.join(root, "runtime/node"), "unexpected");
      await expect(
        validateNpmPackage({ packageRoot: root, target, root: "/repo/source" }),
      ).rejects.toThrow("non-allowlist files: runtime/node");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("validates the architecture-neutral meta package", async () => {
    const root = await temporaryDirectory();
    try {
      await createNpmMetaPackageFixture(root);
      expect(await validateNpmMetaPackage({ packageRoot: root })).toEqual(
        expectedNpmMetaPackagePaths(),
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it.each([
    "runtime/node",
    "/opt/codexhost/runtime/node",
    "runtime/node.exe",
    String.raw`runtime\node.exe`,
    String.raw`runtime\\node.exe`,
  ])("rejects a private Node runtime reference: %s", async (reference) => {
    const root = await temporaryDirectory();
    const target = releaseTarget("macos-arm64");
    try {
      await createNpmPackageFixture(root, target);
      await writeFile(path.join(root, "README.md"), `uses ${reference} for the private runtime\n`);
      await expect(
        validateNpmPackage({ packageRoot: root, target, root: "/repo/source" }),
      ).rejects.toThrow("must not embed a private Node runtime");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("allows nested Host dependency source labels without confusing node_modules with Node", async () => {
    const root = await temporaryDirectory();
    const target = releaseTarget("linux-x64");
    try {
      await createNpmPackageFixture(root, target);
      await writeFile(
        path.join(root, "app", "host-runtime.mjs"),
        "// packages/host-runtime/node_modules/@deepseek-ai/cordis/lib/index.js\n",
      );
      expect(await validateNpmPackage({ packageRoot: root, target, root: "/repo/source" })).toEqual(
        expectedNpmPackagePaths(target),
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("keeps all published package names under the codexhost npm org", async () => {
    const source = await readFile(
      path.resolve(import.meta.dirname, "../../scripts/release/prepare-npm.mjs"),
      "utf8",
    );
    expect(NPM_PACKAGE_NAME).toBe("@codexhost/cli");
    expect(Object.values(NPM_PLATFORM_PACKAGE_NAMES)).toEqual([
      "@codexhost/cli-darwin-arm64",
      "@codexhost/cli-darwin-x64",
      "@codexhost/cli-win32-x64",
      "@codexhost/cli-win32-arm64",
      "@codexhost/cli-linux-x64",
      "@codexhost/cli-linux-arm64",
    ]);
    expect(source).toContain("publishConfig");
    expect(source).toContain('access: "public"');
  });

  it("names npm tarballs with the release target so four matrix jobs do not collide", () => {
    expect(npmTarballFileName({ version: "0.1.0", target: releaseTarget("macos-arm64") })).toBe(
      "codexhost-cli-0.1.0-macos-arm64.tgz",
    );
    expect(npmTarballFileName({ version: "0.1.0", target: releaseTarget("windows-x64") })).toBe(
      "codexhost-cli-0.1.0-windows-x64.tgz",
    );
    expect(npmTarballFileName({ version: "0.1.0", target: releaseTarget("linux-x64") })).toBe(
      "codexhost-cli-0.1.0-linux-x64.tgz",
    );
    expect(npmTarballFileName({ version: "0.1.0", target: releaseTarget("linux-arm64") })).toBe(
      "codexhost-cli-0.1.0-linux-arm64.tgz",
    );
  });

  it.skipIf(process.platform === "linux")(
    "enforces pinned Electron runtime sha256/size and writes shell-version.json in prepareNpmPackage",
    async () => {
      const work = await temporaryDirectory();
      const target = hostReleaseTarget();
      const targetKey =
        target.hostPlatform === "darwin"
          ? `darwin-${target.installerArchitecture}`
          : `win32-${target.installerArchitecture}`;
      const baseConfig = loadElectronRuntimeConfig();
      const version = "0.57.0";
      try {
        const fakeRepo = path.join(work, "repo");
        const rustDir = path.join(fakeRepo, "target", target.rustTarget, "release");
        await mkdir(rustDir, { recursive: true });
        await writeFile(
          path.join(fakeRepo, "package.json"),
          `${JSON.stringify({ name: "codexhost", version }, null, 2)}\n`,
        );
        for (const bin of [
          `codexhost${target.executableSuffix}`,
          `codexhost-chrome-host${target.executableSuffix}`,
          `codexhost-shim${target.executableSuffix}`,
          `codexhost-updater${target.executableSuffix}`,
          ...(target.hostPlatform === "win32"
            ? ["codexhost-node-repl.exe", "codexhost-screenshot.exe"]
            : []),
        ]) {
          await writeFile(path.join(rustDir, bin), "bin");
        }

        // Minimal reusable payload with app/** and embedded desktop-shell.
        const payloadRoot = path.join(work, "payload");
        const platformKey = `${target.hostPlatform}-${target.installerArchitecture}`;
        const ptyFile = target.hostPlatform === "win32" ? "conpty.node" : "pty.node";
        for (const relative of [
          "app/host-runtime.mjs",
          "app/desktop-mcp-client.mjs",
          "app/desktop-controller.mjs",
          "app/console-server.mjs",
          "app/renderer-extension.js",
          "app/console-web.js",
          "app/chrome-extension/manifest.json",
          "app/web-server.mjs",
          "app/web/index.html",
          "app/web/asset-integrity.json",
          "app/web/plugins.json",
          "app/web/client-runtime-versions.json",
          "app/web-modules/server.mjs",
          "app/web-modules/subprocess-runner.mjs",
          "app/web-modules/office-engines.json",
          "app/web-modules/node_modules/@deepseek-ai/libreoffice-kit/package.json",
          "app/web-modules/node_modules/koffi/package.json",
          "app/web-modules/node_modules/playwright-core/package.json",
          "app/web-modules/node_modules/@xterm/headless/package.json",
          "app/web-modules/node_modules/@xterm/addon-serialize/package.json",
          `app/web-modules/node_modules/@koromix/koffi-${platformKey}/package.json`,
          `app/web-modules/node_modules/node-pty/prebuilds/${platformKey}/${ptyFile}`,
          ...(target.hostPlatform === "darwin"
            ? [
                `app/web-modules/node_modules/node-pty/prebuilds/${platformKey}/spawn-helper`,
                `app/web-modules/node_modules/@koromix/koffi-${platformKey}/koffi.node`,
              ]
            : []),
        ]) {
          const full = path.join(payloadRoot, ...relative.split("/"));
          await mkdir(path.dirname(full), { recursive: true });
          await writeFile(full, `fixture:${relative}\n`);
        }
        for (const relative of expectedNpmPackagePaths(target).filter((item) =>
          item.startsWith("app/plugins/"),
        )) {
          const full = path.join(payloadRoot, ...relative.split("/"));
          await mkdir(path.dirname(full), { recursive: true });
          await writeFile(full, `fixture:${relative}\n`);
        }

        const shellDir =
          target.hostPlatform === "darwin"
            ? path.join(payloadRoot, "libexec/CodexHost.app/Contents/Resources/app/shell")
            : path.join(payloadRoot, "libexec/codexhost-shell/resources/app/shell");
        for (const relative of [
          "main.cjs",
          "preload/main-preload.cjs",
          "preload/extension-window-preload.cjs",
          "ui/loading.html",
          "ui/onboarding.html",
          ...DESKTOP_SHELL_ICON_FILES.map((iconFile) => `icons/${iconFile}`),
        ]) {
          const full = path.join(shellDir, ...relative.split("/"));
          await mkdir(path.dirname(full), { recursive: true });
          await writeFile(full, `shell:${relative}\n`);
        }
        await mkdir(path.join(fakeRepo, "apps/desktop-shell"), { recursive: true });
        await writeFile(
          path.join(fakeRepo, "apps/desktop-shell/runtime-installer.mjs"),
          "// installer\n",
        );
        await symlink(
          path.resolve(import.meta.dirname, "../../node_modules"),
          path.join(fakeRepo, "node_modules"),
        );
        await symlink(
          path.resolve(import.meta.dirname, "../../scripts"),
          path.join(fakeRepo, "scripts"),
        );

        const runtimeManifestPath = path.join(work, "desktop-shell-runtime.json");
        const manifest = buildDesktopShellRuntimeManifest(targetKey, {
          config: baseConfig,
          size: 98765,
          sha256: "c".repeat(64),
          requireIntegrity: true,
        });
        await writeFile(runtimeManifestPath, `${JSON.stringify(manifest, null, 2)}\n`);

        // 1. Pinned sha256 mismatch -> rejected.
        const mismatchConfig = structuredClone(baseConfig);
        mismatchConfig.targets[targetKey].size = 98765;
        mismatchConfig.targets[targetKey].sha256 = "d".repeat(64);
        await expect(
          prepareNpmPackage({
            target,
            version,
            root: fakeRepo,
            skipBuild: true,
            reusePayload: payloadRoot,
            electronRuntimeManifest: runtimeManifestPath,
            requireRuntimeIntegrity: true,
            electronRuntimeConfig: mismatchConfig,
          }),
        ).rejects.toThrow("sha256 mismatch");

        // 2. Unpinned config in formal mode -> rejected.
        const unpinnedConfig = structuredClone(baseConfig);
        unpinnedConfig.targets[targetKey].size = 0;
        unpinnedConfig.targets[targetKey].sha256 = "";
        await expect(
          prepareNpmPackage({
            target,
            version,
            root: fakeRepo,
            skipBuild: true,
            reusePayload: payloadRoot,
            electronRuntimeManifest: runtimeManifestPath,
            requireRuntimeIntegrity: true,
            allowUnpinnedRuntime: false,
            electronRuntimeConfig: unpinnedConfig,
          }),
        ).rejects.toThrow("is not pinned");

        // 3. Explicit allowUnpinnedRuntime opt-in -> succeeds and writes shell-version.json.
        const allowed = await prepareNpmPackage({
          target,
          version,
          root: fakeRepo,
          skipBuild: true,
          reusePayload: payloadRoot,
          electronRuntimeManifest: runtimeManifestPath,
          requireRuntimeIntegrity: true,
          allowUnpinnedRuntime: true,
          electronRuntimeConfig: unpinnedConfig,
        });
        expect(
          JSON.parse(
            await readFile(
              path.join(allowed.packageRoot, "app/desktop-shell/shell-version.json"),
              "utf8",
            ),
          ),
        ).toEqual({ appVersion: version });

        // 4. Pinned config matching manifest -> succeeds.
        const matchingConfig = structuredClone(baseConfig);
        matchingConfig.targets[targetKey].size = 98765;
        matchingConfig.targets[targetKey].sha256 = "c".repeat(64);
        const matched = await prepareNpmPackage({
          target,
          version,
          root: fakeRepo,
          skipBuild: true,
          reusePayload: payloadRoot,
          electronRuntimeManifest: runtimeManifestPath,
          requireRuntimeIntegrity: true,
          allowUnpinnedRuntime: false,
          electronRuntimeConfig: matchingConfig,
        });
        expect(
          JSON.parse(
            await readFile(
              path.join(matched.packageRoot, "app/desktop-shell-runtime.json"),
              "utf8",
            ),
          ).sha256,
        ).toBe("c".repeat(64));
      } finally {
        await rm(work, { recursive: true, force: true });
      }
    },
  );
});
