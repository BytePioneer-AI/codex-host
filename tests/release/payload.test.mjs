import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { describe, expect, it } from "vitest";

import {
  DESKTOP_SHELL_ICON_FILES,
  buildDesktopShellRuntimeManifest,
  loadElectronRuntimeConfig,
} from "../../scripts/release/electron-runtime.mjs";
import {
  expectedPayloadPaths,
  npmReleaseCommand,
  numericPackageVersion,
  resolveRuntimeLicenseSource,
  writeThirdPartyNotices,
  prepareReleasePayload,
  releaseBuildCommands,
  validatePayload,
} from "../../scripts/release/prepare-payload.mjs";
import {
  stageDesktopShellAssets,
  stageDesktopShellFromCheckout,
} from "../../scripts/release/shared-js.mjs";
import { linuxGlibcCargoArguments } from "../../scripts/release/linux-glibc.mjs";
import { hostReleaseTarget, releaseTarget } from "../../scripts/release/targets.mjs";

async function temporaryDirectory() {
  return mkdtemp(path.join(os.tmpdir(), "codexhost-payload-"));
}

async function createPayload(root, target) {
  for (const relative of expectedPayloadPaths(target)) {
    const absolute = path.join(root, ...relative.split("/"));
    await mkdir(path.dirname(absolute), { recursive: true });
    await writeFile(absolute, `payload:${relative}\n`);
  }
}

describe("release Payload", () => {
  it("accepts the ACP license actually written by third-party notice generation", async () => {
    const root = await temporaryDirectory(),
      target = releaseTarget("macos-arm64");
    try {
      await createPayload(root, target);
      await rm(path.join(root, "licenses/Agent-Client-Protocol-SDK-LICENSE.txt"));
      await writeThirdPartyNotices(process.cwd(), root);
      expect(
        await readFile(path.join(root, "licenses/Agent-Client-Protocol-SDK-LICENSE.txt"), "utf8"),
      ).toContain("Apache License");
      await expect(
        validatePayload({ payloadRoot: root, target, root: "/repo/source" }),
      ).resolves.toContain("licenses/Agent-Client-Protocol-SDK-LICENSE.txt");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
  it("runs nested npm builds through Node on Windows", () => {
    const commands = releaseBuildCommands(
      releaseTarget("windows-arm64"),
      "win32",
      { npm_execpath: "C:\\node\\npm-cli.js" },
      "C:\\node\\node.exe",
    );
    expect(commands.map((command) => command.command)).toEqual([
      "C:\\node\\node.exe",
      "C:\\node\\node.exe",
      "cargo",
      "C:\\node\\node.exe",
    ]);
    expect(commands[0].args).toEqual(["C:\\node\\npm-cli.js", "run", "build:typescript"]);
    expect(commands[2].args).toContain("aarch64-pc-windows-msvc");
    expect(commands[2].args).toContain("codexhost-launcher");
    expect(commands[2].args).toContain("codexhost-shim");
    expect(commands[2].args).toContain("codexhost-updater");
    expect(commands[2].args).toContain("codexhost-screenshot");
    expect(commands[3].label).toBe("Desktop shell JS build");
    expect(commands[3].args).toEqual(["apps/desktop-shell/scripts/build.mjs", "--js-only"]);
    expect(() => npmReleaseCommand(["--version"], "win32", {})).toThrow("npm_execpath");

    const linux = releaseBuildCommands(releaseTarget("linux-x64"), "linux");
    expect(linux.map((command) => command.command)).toEqual(["npm", "npm", "cargo"]);
    expect(linux[2].args.slice(0, 5)).toEqual(linuxGlibcCargoArguments("x86_64-unknown-linux-gnu"));
    expect(linux[2].args).not.toContain("codexhost-screenshot");
  });

  it.runIf(process.platform === "win32")("starts the current npm CLI without a batch file", () => {
    const command = npmReleaseCommand(["--version"]);
    const result = spawnSync(command.command, command.args, {
      encoding: "utf8",
      windowsHide: true,
    });
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(0);
    expect(result.stdout.trim()).toMatch(/^\d+\.\d+\.\d+$/u);
  });

  it("defensively rejects direct cross-operating-system calls", async () => {
    const target =
      process.platform === "win32" ? releaseTarget("macos-arm64") : releaseTarget("windows-x64");
    await expect(prepareReleasePayload({ target })).rejects.toThrow("requires host platform");
  });

  it("rejects a Windows ARM64 payload missing its target Koffi binding", async () => {
    const root = await temporaryDirectory();
    const target = releaseTarget("windows-arm64");
    const binding = "app/web-modules/node_modules/@koromix/koffi-win32-arm64/package.json";
    try {
      expect(expectedPayloadPaths(target)).toContain(binding);
      await createPayload(root, target);
      await rm(path.join(root, binding));
      await expect(
        validatePayload({ payloadRoot: root, target, root: "/repo/source" }),
      ).rejects.toThrow(binding);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("validates the platform allowlists including preinstalled plugin resources", async () => {
    const root = await temporaryDirectory();
    const target = releaseTarget("macos-arm64");
    try {
      await createPayload(root, target);
      const paths = await validatePayload({ payloadRoot: root, target, root: "/repo/source" });
      expect(paths).toEqual(expectedPayloadPaths(target));
      expect(paths).toContain("licenses/tailwindcss-LICENSE.txt");
      expect(paths).toContain("app/plugins/enabled.json");
      expect(paths).toContain("app/console-server.mjs");
      expect(paths).toContain("app/console-web.js");
      expect(paths).toContain("app/desktop-mcp-client.mjs");
      expect(paths).toContain("app/plugins/claude-code/plugin.mjs");
      expect(paths).toContain("app/plugins/codex-usage/plugin.mjs");
      expect(paths).toContain("app/plugins/codex-usage/manifest.json");
      expect(expectedPayloadPaths(releaseTarget("windows-x64"))).toContain(
        "libexec/codexhost-node-repl.exe",
      );
      expect(expectedPayloadPaths(releaseTarget("windows-x64"))).toContain(
        "libexec/codexhost-screenshot.exe",
      );
      expect(paths).not.toContain("libexec/codexhost-node-repl");
      expect(paths).not.toContain("libexec/codexhost-screenshot");
      expect(expectedPayloadPaths(releaseTarget("windows-x64"))).toContain(
        "bin/codexhost-start.exe",
      );
      expect(paths).toContain("libexec/CodexHost.app/Contents/Info.plist");
      expect(paths).toContain("libexec/CodexHost.app/Contents/MacOS/CodexHost");
      expect(paths).toContain("libexec/CodexHost.app/Contents/Resources/AppIcon.icns");
      expect(paths).toContain("libexec/CodexHost.app/Contents/Resources/app/bootstrap.cjs");
      expect(paths).toContain("libexec/CodexHost.app/Contents/Resources/app/shell/main.cjs");
      expect(paths).toContain(
        "libexec/CodexHost.app/Contents/Resources/app/shell/shell-version.json",
      );
      expect(paths).toContain("libexec/CodexHost.app/Contents/_CodeSignature/CodeResources");
      expect(paths).not.toContain("libexec/codexhost-shell");
      expect(expectedPayloadPaths(releaseTarget("windows-x64"))).toContain(
        "libexec/codexhost-shell/codexhost-shell.exe",
      );
      expect(expectedPayloadPaths(releaseTarget("windows-x64"))).toContain(
        "libexec/codexhost-shell/resources/app/bootstrap.cjs",
      );
      expect(expectedPayloadPaths(releaseTarget("windows-x64"))).toContain(
        "libexec/codexhost-shell/resources/app/shell/main.cjs",
      );
      expect(expectedPayloadPaths(releaseTarget("windows-x64"))).toContain(
        "libexec/codexhost-shell/resources/app/shell/shell-version.json",
      );
      const linuxPaths = expectedPayloadPaths(releaseTarget("linux-arm64"));
      expect(linuxPaths).toContain("runtime/node");
      expect(linuxPaths).toContain(
        "app/web-modules/node_modules/node-pty/prebuilds/linux-arm64/pty.node",
      );
      expect(linuxPaths.filter((relative) => relative.includes("codexhost-shell"))).toEqual([]);
      expect(paths).toContain("libexec/codexhost-chrome-host");
      expect(paths).toContain("libexec/codexhost-updater");
      expect(paths).toContain("app/chrome-extension/manifest.json");
      expect(expectedPayloadPaths(releaseTarget("windows-x64"))).toContain(
        "libexec/codexhost-chrome-host.exe",
      );
      expect(linuxPaths).toContain("libexec/codexhost-chrome-host");
      expect(paths).toContain("app/codexhost-distribution.json");
      expect(paths).not.toContain("release-manifest.json");
      expect(paths).not.toContain("SHA256SUMS.txt");
      expect(paths).toContain("app/web-server.mjs");
      expect(paths).toContain("app/web-modules/office-engines.json");
      const wrongPty = path.join(
        root,
        "app/web-modules/node_modules/node-pty/prebuilds/linux-x64/pty.node",
      );
      await mkdir(path.dirname(wrongPty), { recursive: true });
      await writeFile(wrongPty, "wrong platform");
      await expect(
        validatePayload({ payloadRoot: root, target, root: "/repo/source" }),
      ).rejects.toThrow("non-allowlist");
      await rm(wrongPty);
      const hostEntry = path.join(root, "app/host-runtime.mjs");
      const hostChunk = "app/host-chunk-ABCD1234.mjs";
      await writeFile(hostEntry, 'await import("./host-chunk-ABCD1234.mjs");');
      await expect(
        validatePayload({ payloadRoot: root, target, root: "/repo/source" }),
      ).rejects.toThrow("Missing Host chunk");
      await writeFile(path.join(root, hostChunk), "export {};");
      expect(await validatePayload({ payloadRoot: root, target, root: "/repo/source" })).toContain(
        hostChunk,
      );
      await writeFile(hostEntry, "export {};");
      await expect(
        validatePayload({ payloadRoot: root, target, root: "/repo/source" }),
      ).rejects.toThrow("Unreferenced Host chunks");
      await rm(path.join(root, hostChunk));
      const claudeEntry = path.join(root, "app/plugins/claude-code/plugin.mjs");
      const originalClaudeEntry = await readFile(claudeEntry, "utf8");
      const sharedChunk = path.join(root, "app/plugins/_shared/chunk-ABCD1234.mjs");
      const nestedChunk = path.join(root, "app/plugins/_shared/chunk-NESTED56.mjs");
      await mkdir(path.dirname(sharedChunk), { recursive: true });
      await writeFile(claudeEntry, 'import "../_shared/chunk-ABCD1234.mjs";\n');
      await writeFile(sharedChunk, 'import "./chunk-NESTED56.mjs";\nexport const shared = 1;\n');
      await writeFile(nestedChunk, "export const nested = 2;\n");
      const validatedWithChunks = await validatePayload({
        payloadRoot: root,
        target,
        root: "/repo/source",
      });
      expect(validatedWithChunks).toContain("app/plugins/_shared/chunk-ABCD1234.mjs");
      expect(validatedWithChunks).toContain("app/plugins/_shared/chunk-NESTED56.mjs");
      await rm(nestedChunk);
      await expect(
        validatePayload({ payloadRoot: root, target, root: "/repo/source" }),
      ).rejects.toThrow(
        "missing referenced shared plugin chunks: app/plugins/_shared/chunk-NESTED56.mjs",
      );
      await writeFile(nestedChunk, "export const nested = 2;\n");
      const orphanChunk = path.join(root, "app/plugins/_shared/orphan-9999.mjs");
      await writeFile(orphanChunk, "export const unused = 0;\n");
      await expect(
        validatePayload({ payloadRoot: root, target, root: "/repo/source" }),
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
          validatePayload({ payloadRoot: root, target, root: "/repo/source" }),
        ).rejects.toThrow(`non-allowlist files: ${disallowed}`);
        await rm(badPath);
      }
      await writeFile(claudeEntry, originalClaudeEntry);
      await rm(path.join(root, "app/plugins/_shared"), { recursive: true });
      await writeFile(path.join(root, "app/host-runtime.js.map"), "unexpected");
      await expect(
        validatePayload({ payloadRoot: root, target, root: "/repo/source" }),
      ).rejects.toThrow("non-allowlist files: app/host-runtime.js.map");
      await rm(path.join(root, "app/host-runtime.js.map"));
      const extRuntimeFile = path.join(root, "app/chrome-extension/background.js");
      await writeFile(extRuntimeFile, "export {};\n");
      expect(await validatePayload({ payloadRoot: root, target, root: "/repo/source" })).toContain(
        "app/chrome-extension/background.js",
      );
      const extReadme = path.join(root, "app/chrome-extension/README.md");
      await writeFile(extReadme, "# readme\n");
      await expect(
        validatePayload({ payloadRoot: root, target, root: "/repo/source" }),
      ).rejects.toThrow("non-allowlist files: app/chrome-extension/README.md");
      await rm(extReadme);
      await rm(extRuntimeFile);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("allows valid relative symlinks inside macOS CodexHost.app while rejecting escapes, absolute links, and symlinks elsewhere", async () => {
    const root = await temporaryDirectory();
    const target = releaseTarget("macos-arm64");
    try {
      await createPayload(root, target);

      // Valid internal relative symlink inside libexec/CodexHost.app/** (Electron .framework layout)
      const fwDir = path.join(
        root,
        "libexec/CodexHost.app/Contents/Frameworks/Electron Framework.framework",
      );
      await mkdir(path.join(fwDir, "Versions", "A"), { recursive: true });
      await writeFile(path.join(fwDir, "Versions", "A", "Electron Framework"), "fw");
      await symlink("A", path.join(fwDir, "Versions", "Current"));
      await symlink("Versions/Current/Electron Framework", path.join(fwDir, "Electron Framework"));
      await expect(
        validatePayload({ payloadRoot: root, target, root: "/repo/source" }),
      ).resolves.toContain("libexec/CodexHost.app/Contents/MacOS/CodexHost");

      // Absolute symlink inside CodexHost.app -> MUST fail
      const absLink = path.join(fwDir, "abs-link");
      await symlink(path.join(fwDir, "Versions", "A", "Electron Framework"), absLink);
      await expect(
        validatePayload({ payloadRoot: root, target, root: "/repo/source" }),
      ).rejects.toThrow("absolute symbolic link");
      await rm(absLink);

      // Escaping relative symlink inside CodexHost.app -> MUST fail
      const escapeLink = path.join(fwDir, "escape-link");
      await symlink("../../../../../app/host-runtime.mjs", escapeLink);
      await expect(
        validatePayload({ payloadRoot: root, target, root: "/repo/source" }),
      ).rejects.toThrow("escapes libexec/CodexHost.app");
      await rm(escapeLink);

      // Broken relative symlink inside CodexHost.app -> MUST fail
      const brokenLink = path.join(fwDir, "broken-link");
      await symlink("Versions/A/DoesNotExist", brokenLink);
      await expect(
        validatePayload({ payloadRoot: root, target, root: "/repo/source" }),
      ).rejects.toThrow("broken symbolic link");
      await rm(brokenLink);

      // Symlink anywhere outside CodexHost.app -> MUST fail
      await rm(path.join(root, "app/renderer-extension.js"));
      await symlink(
        path.join(root, "app/host-runtime.mjs"),
        path.join(root, "app/renderer-extension.js"),
      );
      await expect(
        validatePayload({ payloadRoot: root, target, root: "/repo/source" }),
      ).rejects.toThrow("symbolic link");

      await rm(path.join(root, "app/renderer-extension.js"));
      await writeFile(path.join(root, "app/renderer-extension.js"), "source=/repo/source");
      await expect(
        validatePayload({ payloadRoot: root, target, root: "/repo/source" }),
      ).rejects.toThrow("forbidden reference: app/renderer-extension.js");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("normalizes semantic versions for Apple and Windows installer metadata", () => {
    expect(numericPackageVersion("1.2.3")).toBe("1.2.3");
    expect(numericPackageVersion("1.2.3-preview.4")).toBe("1.2.3");
    expect(() => numericPackageVersion("preview")).toThrow("major.minor.patch");
    expect(() => numericPackageVersion("1.2.3/../../outside")).toThrow("major.minor.patch");
    expect(() => numericPackageVersion("256.0.0")).toThrow("version limits");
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
      for (const name of ["parse5", "entities"]) {
        const licensePath = `licenses/${name}-LICENSE.txt`;
        expect(notice).toContain(licensePath);
        expect(await readFile(path.join(output, licensePath), "utf8")).toBe(
          await readFile(path.join(root, "node_modules", name, "LICENSE"), "utf8"),
        );
      }
      expect(notice).toContain("@microsoft/copilot-sdk");
      expect(notice).toContain("licenses/Copilot-SDK-LICENSE.txt");
      expect(notice).toContain("licenses/lossless-json-LICENSE.md");
      expect(notice).toContain("licenses/VSCode-JSONRPC-LICENSE.txt");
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

  it("keeps the third-party notice paths relative to the Payload", async () => {
    const root = await temporaryDirectory();
    const target = releaseTarget("windows-x64");
    try {
      await createPayload(root, target);
      const notice = await readFile(path.join(root, "THIRD_PARTY_NOTICES.txt"), "utf8");
      expect(expectedPayloadPaths(target)).toContain("licenses/OpenCode-SDK-LICENSE.txt");
      expect(expectedPayloadPaths(target)).toContain("licenses/lucide-LICENSE.txt");
      expect(expectedPayloadPaths(target)).toContain("licenses/ws-LICENSE.txt");
      expect(notice).not.toContain(process.cwd());
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("writes shell-version.json alongside main.cjs without mutating skeleton package.json", async () => {
    const work = await temporaryDirectory();
    try {
      const fakeRepo = path.join(work, "repo");
      for (const relative of [
        "apps/desktop-shell/dist/main/main.cjs",
        "apps/desktop-shell/dist/preload/main-preload.cjs",
        "apps/desktop-shell/dist/preload/extension-window-preload.cjs",
        "apps/desktop-shell/ui/loading.html",
        "apps/desktop-shell/ui/onboarding.html",
        ...DESKTOP_SHELL_ICON_FILES.map((iconFile) => `apps/desktop-shell/icons/${iconFile}`),
      ]) {
        const absolute = path.join(fakeRepo, ...relative.split("/"));
        await mkdir(path.dirname(absolute), { recursive: true });
        await writeFile(absolute, `fixture:${relative}\n`);
      }

      // Simulate both macOS and Windows skeleton layouts keeping skeleton version 45.8.2-1 in package.json.
      for (const appRoot of [
        path.join(work, "mac", "libexec/CodexHost.app/Contents/Resources/app"),
        path.join(work, "win", "libexec/codexhost-shell/resources/app"),
      ]) {
        await mkdir(appRoot, { recursive: true });
        await writeFile(
          path.join(appRoot, "package.json"),
          `${JSON.stringify({ name: "codexhost-desktop-shell", version: "45.8.2-1" }, null, 2)}\n`,
        );
        const shellDir = path.join(appRoot, "shell");
        await stageDesktopShellFromCheckout({
          repositoryRoot: fakeRepo,
          destinationDir: shellDir,
          includeRuntimeInstaller: false,
          appVersion: "0.57.0",
        });
        expect(
          JSON.parse(await readFile(path.join(shellDir, "shell-version.json"), "utf8")),
        ).toEqual({
          appVersion: "0.57.0",
        });
        expect(JSON.parse(await readFile(path.join(appRoot, "package.json"), "utf8")).version).toBe(
          "45.8.2-1",
        );
      }

      // Re-staging via stageDesktopShellAssets with a new appVersion updates shell-version.json cleanly.
      const restagedDir = path.join(work, "restaged");
      await stageDesktopShellAssets({
        sourceDir: path.join(work, "mac", "libexec/CodexHost.app/Contents/Resources/app/shell"),
        destinationDir: restagedDir,
        appVersion: "0.58.1",
      });
      expect(
        JSON.parse(await readFile(path.join(restagedDir, "shell-version.json"), "utf8")),
      ).toEqual({ appVersion: "0.58.1" });
    } finally {
      await rm(work, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === "linux")(
    "enforces pinned Electron runtime manifest integrity during payload preparation",
    async () => {
      const work = await temporaryDirectory();
      const target = hostReleaseTarget();
      const baseConfig = loadElectronRuntimeConfig();
      const targetKey =
        target.hostPlatform === "darwin"
          ? `darwin-${target.installerArchitecture}`
          : `win32-${target.installerArchitecture}`;
      try {
        const fakeRepo = path.join(work, "repo");
        await mkdir(path.join(fakeRepo, "target", target.rustTarget, "release"), {
          recursive: true,
        });
        await writeFile(
          path.join(fakeRepo, "package.json"),
          `${JSON.stringify({ name: "codexhost", version: "0.57.0" }, null, 2)}\n`,
        );
        for (const bin of [
          `codexhost${target.executableSuffix}`,
          `codexhost-chrome-host${target.executableSuffix}`,
          `codexhost-shim${target.executableSuffix}`,
          `codexhost-updater${target.executableSuffix}`,
          ...(target.hostPlatform === "win32"
            ? ["codexhost-start.exe", "codexhost-node-repl.exe", "codexhost-screenshot.exe"]
            : []),
        ]) {
          await writeFile(path.join(fakeRepo, "target", target.rustTarget, "release", bin), "bin");
        }

        const runtimeDir = path.join(work, "runtime");
        await mkdir(runtimeDir, { recursive: true });
        const downloadedManifest = buildDesktopShellRuntimeManifest(targetKey, {
          config: baseConfig,
          size: 54321,
          sha256: "b".repeat(64),
          requireIntegrity: true,
        });
        await writeFile(
          path.join(runtimeDir, "desktop-shell-runtime.json"),
          `${JSON.stringify(downloadedManifest, null, 2)}\n`,
        );

        const pinnedConfig = structuredClone(baseConfig);
        pinnedConfig.targets[targetKey].size = 54321;
        pinnedConfig.targets[targetKey].sha256 = "a".repeat(64);
        await expect(
          prepareReleasePayload({
            target,
            root: fakeRepo,
            skipBuild: true,
            electronRuntimeDir: runtimeDir,
            requireRuntimeIntegrity: true,
            electronRuntimeConfig: pinnedConfig,
          }),
        ).rejects.toThrow("sha256 mismatch");

        const unpinnedConfig = structuredClone(baseConfig);
        unpinnedConfig.targets[targetKey].size = 0;
        unpinnedConfig.targets[targetKey].sha256 = "";
        await expect(
          prepareReleasePayload({
            target,
            root: fakeRepo,
            skipBuild: true,
            electronRuntimeDir: runtimeDir,
            requireRuntimeIntegrity: true,
            allowUnpinnedRuntime: false,
            electronRuntimeConfig: unpinnedConfig,
          }),
        ).rejects.toThrow("is not pinned");
      } finally {
        await rm(work, { recursive: true, force: true });
      }
    },
  );
});
