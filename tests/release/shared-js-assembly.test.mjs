import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import {
  chmod,
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { describe, expect, it } from "vitest";

import {
  parseBuildSharedJsArguments,
  validateSharedJsBundle,
} from "../../scripts/release/build-shared-js.mjs";
import { DESKTOP_SHELL_ICON_FILES } from "../../scripts/release/electron-runtime.mjs";
import { relativeModuleSpecifiers as tsRelativeModuleSpecifiers } from "../../scripts/release/harness-plugins.mjs";
import {
  preinstalledHarnessPluginPaths,
  readPreinstalledHarnessPluginManifests,
  relativeModuleSpecifiers as pureRelativeModuleSpecifiers,
} from "../../scripts/release/harness-plugins-metadata.mjs";
import {
  expectedNpmPackagePaths,
  parseNpmReleaseArguments,
  prepareNpmPackage,
  validateNpmPackage,
} from "../../scripts/release/prepare-npm.mjs";
import {
  expectedPayloadPaths,
  releaseBuildCommands,
  validatePayload,
} from "../../scripts/release/prepare-payload.mjs";
import {
  SHARED_JS_MANIFEST_FILE,
  SHARED_JS_SCHEMA_VERSION,
  stageSharedJs,
  targetPlatformKey,
} from "../../scripts/release/shared-js.mjs";
import { hostReleaseTarget, releaseTarget } from "../../scripts/release/targets.mjs";

const repositoryRoot = path.resolve(import.meta.dirname, "../..");

async function writeRelativeFile(root, relativePath, contents = `fixture:${relativePath}\n`) {
  const absolute = path.join(root, ...relativePath.split("/"));
  await mkdir(path.dirname(absolute), { recursive: true });
  await writeFile(absolute, contents);
  return absolute;
}

async function createSyntheticSharedJsBundle(sharedJsRoot, targets, version = "0.99.0") {
  const appFiles = [
    "app/host-runtime.mjs",
    "app/host-chunk-ABCD1234.mjs",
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
    "app/web-modules/image-thumbnail-worker.mjs",
    "app/web-modules/office-engines.json",
    "app/web-modules/node_modules/@deepseek-ai/libreoffice-kit/package.json",
    "app/web-modules/node_modules/koffi/package.json",
    "app/web-modules/node_modules/playwright-core/package.json",
    "app/web-modules/node_modules/@xterm/headless/package.json",
    "app/web-modules/node_modules/@xterm/addon-serialize/package.json",
    ...preinstalledHarnessPluginPaths(),
    "app/plugins/_shared/chunk-12345678.mjs",
    "desktop-shell/main.cjs",
    "desktop-shell/shell-version.json",
    "desktop-shell/preload/main-preload.cjs",
    "desktop-shell/preload/extension-window-preload.cjs",
    "desktop-shell/runtime-installer.mjs",
    "desktop-shell/ui/loading.html",
    "desktop-shell/ui/onboarding.html",
    ...DESKTOP_SHELL_ICON_FILES.map((iconFile) => `desktop-shell/icons/${iconFile}`),
  ];
  for (const relative of appFiles) {
    if (relative === "app/host-runtime.mjs") {
      await writeRelativeFile(
        sharedJsRoot,
        relative,
        'await import("./host-chunk-ABCD1234.mjs");\n',
      );
    } else if (relative === "app/plugins/claude-code/plugin.mjs") {
      await writeRelativeFile(
        sharedJsRoot,
        relative,
        'export { shared } from "../_shared/chunk-12345678.mjs";\n',
      );
    } else if (relative === "desktop-shell/shell-version.json") {
      await writeRelativeFile(
        sharedJsRoot,
        relative,
        `${JSON.stringify({ appVersion: version }, null, 2)}\n`,
      );
    } else {
      await writeRelativeFile(sharedJsRoot, relative);
    }
  }

  for (const target of targets) {
    const platformKey = targetPlatformKey(target);
    const prefix = `platform-deps/${platformKey}/node_modules`;
    await writeRelativeFile(sharedJsRoot, `${prefix}/@koromix/koffi-${platformKey}/package.json`);
    const ptyFile = target.hostPlatform === "win32" ? "conpty.node" : "pty.node";
    await writeRelativeFile(sharedJsRoot, `${prefix}/node-pty/prebuilds/${platformKey}/${ptyFile}`);
    if (target.hostPlatform === "darwin") {
      // Simulate upload-artifact/download-artifact dropping the execute bit.
      const helper = await writeRelativeFile(
        sharedJsRoot,
        `${prefix}/node-pty/prebuilds/${platformKey}/spawn-helper`,
        "#!/bin/sh\n",
      );
      if (process.platform !== "win32") await chmod(helper, 0o644);
    }
  }

  const installerLicenseFiles = expectedPayloadPaths(targets[0]).filter(
    (relative) =>
      (relative.startsWith("licenses/") && relative !== "licenses/Node.js-LICENSE.txt") ||
      relative === "THIRD_PARTY_NOTICES.txt",
  );
  for (const relative of installerLicenseFiles) {
    await writeRelativeFile(sharedJsRoot, `notices/installer/${relative}`);
  }

  const npmLicenseFiles = expectedNpmPackagePaths(targets[0]).filter(
    (relative) => relative.startsWith("licenses/") || relative === "THIRD_PARTY_NOTICES.txt",
  );
  for (const relative of npmLicenseFiles) {
    await writeRelativeFile(sharedJsRoot, `notices/npm/${relative}`);
  }

  await writeFile(
    path.join(sharedJsRoot, SHARED_JS_MANIFEST_FILE),
    `${JSON.stringify(
      {
        schemaVersion: SHARED_JS_SCHEMA_VERSION,
        version,
        targets: targets.map((target) => target.id),
      },
      null,
      2,
    )}\n`,
    "utf8",
  );
}

async function populateFakeRustOutputs(root, target) {
  const rustDir = path.join(root, "target", target.rustTarget, "release");
  await mkdir(rustDir, { recursive: true });
  const binaries = [
    `codexhost${target.executableSuffix}`,
    `codexhost-chrome-host${target.executableSuffix}`,
    `codexhost-shim${target.executableSuffix}`,
    `codexhost-updater${target.executableSuffix}`,
    ...(target.hostPlatform === "win32"
      ? ["codexhost-start.exe", "codexhost-node-repl.exe", "codexhost-screenshot.exe"]
      : []),
  ];
  const linuxStubBinary =
    target.hostPlatform === "linux"
      ? (["/usr/bin/true", "/bin/true"].find((candidate) => existsSync(candidate)) ??
        process.execPath)
      : null;
  for (const name of binaries) {
    const filePath = path.join(rustDir, name);
    if (linuxStubBinary) {
      await copyFile(linuxStubBinary, filePath);
    } else {
      await writeFile(filePath, `binary:${name}\n`);
    }
    if (process.platform !== "win32") await chmod(filePath, 0o755);
  }
}

describe("shared JS prebuild and pure-node release assembly", () => {
  it("matches TypeScript AST relative module specifier extraction across ESM edge cases", () => {
    const sample = `#!/usr/bin/env node
// import "./line-comment.mjs";
/* export * from "./block-comment.mjs"; */
const fake1 = 'import "./single-quote.mjs"';
const fake2 = "import(\\"./double-quote.mjs\\")";
const fake3 = /import\\("\\.\\/regex\\.mjs"\\)/g;
const obj = { import: "./obj-key.mjs", export: "./obj-export.mjs" };
obj.import("./method-call.mjs");
const meta = import.meta.url;
const div = (10 + 2) / 2;
if (div > 0) /import\\("\\.\\/control-regex\\.mjs"\\)/.test("x");
import "./side-effect.mjs";
import def, { a as from, b } from "./named.mjs";
import * as ns from "./namespace.mjs";
export { x, y as z } from "./reexport-named.mjs";
export * from "./reexport-all.mjs";
export * as star from "./reexport-star.mjs";
export const load = () => import("./dynamic.mjs");
export const loadOpts = () => import("./dynamic-opts.mjs", { with: { type: "json" } });
export const loadTpl = () => import(\`./template-literal.mjs\`);
export const inTpl = async () => \`prefix \${await import("./inside-template.mjs")} suffix\`;
import "..\\\\_shared\\\\escaped-backslash.mjs";
import "node:fs";
import "bare-package";
`;
    expect(pureRelativeModuleSpecifiers(sample)).toEqual(
      tsRelativeModuleSpecifiers(sample, "sample.mjs"),
    );
    expect(pureRelativeModuleSpecifiers(sample)).toEqual([
      "./side-effect.mjs",
      "./named.mjs",
      "./namespace.mjs",
      "./reexport-named.mjs",
      "./reexport-all.mjs",
      "./reexport-star.mjs",
      "./dynamic.mjs",
      "./dynamic-opts.mjs",
      "./template-literal.mjs",
      "./inside-template.mjs",
      "..\\_shared\\escaped-backslash.mjs",
    ]);
  });

  it("parses build-shared-js and npm reuse CLI options and omits JS builds when skipJsBuild is set", () => {
    expect(
      parseBuildSharedJsArguments([
        "--output",
        "build/shared-js",
        "--skip-prereqs",
        "--targets=macos-arm64,linux-x64",
      ]),
    ).toMatchObject({
      help: false,
      output: "build/shared-js",
      skipPrereqs: true,
      targets: [releaseTarget("macos-arm64"), releaseTarget("linux-x64")],
    });
    expect(() => parseBuildSharedJsArguments([])).toThrow("--output is required");
    expect(() => parseBuildSharedJsArguments(["--output", "a", "--output=b"])).toThrow(
      "--output may only be provided once",
    );

    const parsedShared = parseNpmReleaseArguments(
      ["--target", "macos-arm64", "--reuse-shared-js", "build/shared-js", "--skip-build"],
      { hostPlatform: "darwin", hostArch: "arm64" },
    );
    expect(parsedShared.reuseSharedJs).toBe("build/shared-js");
    expect(parsedShared.reusePayload).toBeUndefined();

    const parsedPayload = parseNpmReleaseArguments(
      ["--target", "macos-arm64", "--reuse-payload=build/release/0.1.0/macos-arm64/payload"],
      { hostPlatform: "darwin", hostArch: "arm64" },
    );
    expect(parsedPayload.reusePayload).toBe("build/release/0.1.0/macos-arm64/payload");

    expect(() =>
      parseNpmReleaseArguments(["--reuse-shared-js", "a", "--reuse-payload", "b"], {
        hostPlatform: "darwin",
        hostArch: "arm64",
      }),
    ).toThrow("--reuse-shared-js and --reuse-payload cannot be combined");

    const rustOnlyCommands = releaseBuildCommands(
      releaseTarget("macos-arm64"),
      "darwin",
      {},
      process.execPath,
      { skipJsBuild: true },
    );
    expect(rustOnlyCommands.map((command) => command.label)).toEqual(["Rust release build"]);
  });

  it("validates shared JS bundles and catches missing target dependencies or symlinks", async () => {
    const tempRoot = await mkdtemp(path.join(os.tmpdir(), "codexhost-shared-js-validate-"));
    try {
      const targets = [releaseTarget("macos-arm64"), releaseTarget("windows-x64")];
      await createSyntheticSharedJsBundle(tempRoot, targets);
      await expect(
        validateSharedJsBundle({ outputRoot: tempRoot, targets, root: repositoryRoot }),
      ).resolves.toContain("app/plugins/_shared/chunk-12345678.mjs");

      const koffiPath = path.join(
        tempRoot,
        "platform-deps/win32-x64/node_modules/@koromix/koffi-win32-x64/package.json",
      );
      await rm(koffiPath);
      await expect(
        validateSharedJsBundle({ outputRoot: tempRoot, targets, root: repositoryRoot }),
      ).rejects.toThrow("missing target dependency");
      await writeFile(koffiPath, "{}\n");

      await symlink(
        path.join(tempRoot, "app/host-runtime.mjs"),
        path.join(tempRoot, "app/linked.mjs"),
      );
      await expect(
        validateSharedJsBundle({ outputRoot: tempRoot, targets, root: repositoryRoot }),
      ).rejects.toThrow("symbolic link");
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("assembles installer payload, npm platform package, and npm meta package with ZERO node_modules", async () => {
    const sandbox = await mkdtemp(path.join(os.tmpdir(), "codexhost-no-node-modules-"));
    const target = hostReleaseTarget();
    const version = "0.99.0";
    try {
      // Copy ONLY scripts/release/* and plugin manifests into an isolated repo without node_modules.
      const releaseDir = path.join(sandbox, "scripts", "release");
      await mkdir(releaseDir, { recursive: true });
      for (const entry of await readdir(path.join(repositoryRoot, "scripts", "release"), {
        withFileTypes: true,
      })) {
        if (
          entry.isFile() &&
          (entry.name.endsWith(".mjs") ||
            entry.name === "harness-plugins.json" ||
            entry.name === "electron-runtime-config.json")
        ) {
          await copyFile(
            path.join(repositoryRoot, "scripts", "release", entry.name),
            path.join(releaseDir, entry.name),
          );
        }
      }
      const { plugins } = readPreinstalledHarnessPluginManifests(repositoryRoot);
      for (const { pluginRoot } of plugins) {
        const relativeDir = path.relative(repositoryRoot, pluginRoot);
        await mkdir(path.join(sandbox, relativeDir), { recursive: true });
        await copyFile(
          path.join(pluginRoot, "manifest.json"),
          path.join(sandbox, relativeDir, "manifest.json"),
        );
      }
      await writeFile(
        path.join(sandbox, "package.json"),
        `${JSON.stringify(
          {
            name: "codexhost",
            version,
            type: "module",
            engines: { node: ">=22.19.0 <23.0.0 || >=24.0.0 <25.0.0" },
          },
          null,
          2,
        )}\n`,
      );
      await populateFakeRustOutputs(sandbox, target);

      const sharedJsRoot = path.join(sandbox, "shared-js");
      await createSyntheticSharedJsBundle(sharedJsRoot, [target], version);

      // Run assembly inside a fresh Node subprocess rooted in the zero-node_modules sandbox.
      const probeScript = path.join(sandbox, "verify-zero-node-modules.mjs");
      await writeFile(
        probeScript,
        `
        import { existsSync } from "node:fs";
        import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
        import path from "node:path";
        import { stageSharedJs } from "./scripts/release/shared-js.mjs";
        import { expectedPayloadPaths, validatePayload } from "./scripts/release/prepare-payload.mjs";
        import { prepareNpmPackage } from "./scripts/release/prepare-npm.mjs";
        import { prepareNpmMetaPackage } from "./scripts/release/prepare-npm-meta.mjs";
        import { releaseTarget } from "./scripts/release/targets.mjs";

        const root = process.cwd();
        if (existsSync(path.join(root, "node_modules"))) {
          throw new Error("sandbox unexpectedly has node_modules");
        }
        const target = releaseTarget(${JSON.stringify(target.id)});
        const version = ${JSON.stringify(version)};

        // 1. Stage installer payload from shared JS and validate.
        const installerRoot = path.join(root, "out-installer");
        for (const relative of expectedPayloadPaths(target)) {
          if (relative.startsWith("app/") || relative.startsWith("licenses/") || relative === "THIRD_PARTY_NOTICES.txt") {
            continue;
          }
          const absolute = path.join(installerRoot, ...relative.split("/"));
          await mkdir(path.dirname(absolute), { recursive: true });
          await writeFile(absolute, "binary-or-runtime");
        }
        await mkdir(path.join(installerRoot, "licenses"), { recursive: true });
        await writeFile(path.join(installerRoot, "licenses", "Node.js-LICENSE.txt"), "node-license");
        await stageSharedJs({
          sharedJsRoot: path.join(root, "shared-js"),
          destinationRoot: installerRoot,
          target,
          distribution: "installer",
          version,
        });
        const installerFiles = await validatePayload({ payloadRoot: installerRoot, target, root });
        const installerDist = JSON.parse(
          await readFile(path.join(installerRoot, "app", "codexhost-distribution.json"), "utf8"),
        );

        // 2. Assemble npm platform package with skipBuild + reuseSharedJs (no node_modules!).
        const npmResult = await prepareNpmPackage({
          target,
          version,
          root,
          skipBuild: true,
          reuseSharedJs: "shared-js",
        });
        const npmDist = JSON.parse(
          await readFile(path.join(npmResult.packageRoot, "app", "codexhost-distribution.json"), "utf8"),
        );
        let npmShellAppVersion = null;
        if (target.hostPlatform !== "linux") {
          npmShellAppVersion = JSON.parse(
            await readFile(
              path.join(npmResult.packageRoot, "app", "desktop-shell", "shell-version.json"),
              "utf8",
            ),
          ).appVersion;
        }

        let darwinSpawnHelperExecutable = null;
        if (target.hostPlatform === "darwin") {
          const helperPath = path.join(
            npmResult.packageRoot,
            "app/web-modules/node_modules/node-pty/prebuilds",
            "darwin-" + target.installerArchitecture,
            "spawn-helper",
          );
          darwinSpawnHelperExecutable = ((await stat(helperPath)).mode & 0o111) !== 0;
        }

        // 3. Assemble npm meta package (no node_modules!).
        const metaResult = await prepareNpmMetaPackage({ version, root });

        console.log(JSON.stringify({
          installerCount: installerFiles.length,
          installerDistribution: installerDist.distribution,
          npmDistribution: npmDist.distribution,
          npmShellAppVersion,
          darwinSpawnHelperExecutable,
          metaVersion: metaResult.version,
        }));
      `,
      );

      const run = spawnSync(process.execPath, [probeScript], {
        cwd: sandbox,
        encoding: "utf8",
        env: { PATH: process.env.PATH, HOME: sandbox },
        windowsHide: true,
      });
      expect(run.stderr).toBe("");
      expect(run.status).toBe(0);
      const summary = JSON.parse(run.stdout);
      expect(summary.installerCount).toBeGreaterThan(0);
      expect(summary.installerDistribution).toBe("installer");
      expect(summary.npmDistribution).toBe("npm");
      if (target.hostPlatform !== "linux") {
        expect(summary.npmShellAppVersion).toBe(version);
      }
      expect(summary.metaVersion).toBe(version);
      if (target.hostPlatform === "darwin") {
        expect(summary.darwinSpawnHelperExecutable).toBe(true);
      }
    } finally {
      await rm(sandbox, { recursive: true, force: true });
    }
  });

  it("reuses an existing installer payload for npm packaging while rewriting distribution metadata", async () => {
    const tempRoot = await mkdtemp(path.join(os.tmpdir(), "codexhost-reuse-payload-"));
    const target = hostReleaseTarget();
    const version = "0.99.0";
    try {
      const payloadRoot = path.join(tempRoot, "existing-payload");
      const sharedJsRoot = path.join(tempRoot, "shared-js");
      await createSyntheticSharedJsBundle(sharedJsRoot, [target], version);
      await stageSharedJs({
        sharedJsRoot,
        destinationRoot: payloadRoot,
        target,
        distribution: "installer",
        version,
      });

      // Stage desktop-shell embedded files inside the synthetic installer payload and runtime-installer in checkout.
      if (target.hostPlatform !== "linux") {
        const embeddedShell =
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
          await writeRelativeFile(embeddedShell, relative);
        }
      }

      // Stage fake Rust outputs + symlink repo node_modules/scripts so writeThirdPartyNotices resolves locally.
      const fakeRepo = path.join(tempRoot, "repo");
      await mkdir(fakeRepo, { recursive: true });
      await writeFile(
        path.join(fakeRepo, "package.json"),
        `${JSON.stringify({ name: "codexhost", version }, null, 2)}\n`,
      );
      await symlink(path.join(repositoryRoot, "node_modules"), path.join(fakeRepo, "node_modules"));
      await symlink(path.join(repositoryRoot, "scripts"), path.join(fakeRepo, "scripts"));
      if (target.hostPlatform !== "linux") {
        await writeRelativeFile(
          fakeRepo,
          "apps/desktop-shell/runtime-installer.mjs",
          "// installer\n",
        );
      }
      await populateFakeRustOutputs(fakeRepo, target);

      const npmResult = await prepareNpmPackage({
        target,
        version,
        root: fakeRepo,
        skipBuild: true,
        reusePayload: payloadRoot,
      });

      const distribution = JSON.parse(
        await readFile(path.join(npmResult.packageRoot, "app/codexhost-distribution.json"), "utf8"),
      );
      expect(distribution).toEqual({
        schemaVersion: 1,
        version,
        distribution: "npm",
        target: target.id,
      });

      // Installer payload metadata remains untouched.
      const originalDistribution = JSON.parse(
        await readFile(path.join(payloadRoot, "app/codexhost-distribution.json"), "utf8"),
      );
      expect(originalDistribution.distribution).toBe("installer");

      const validated = await validateNpmPackage({
        packageRoot: npmResult.packageRoot,
        target,
        root: fakeRepo,
      });
      expect(validated).toContain("app/plugins/_shared/chunk-12345678.mjs");
      expect(validated).toContain("app/host-chunk-ABCD1234.mjs");
      expect(validated).not.toContain("licenses/Node.js-LICENSE.txt");
      if (target.hostPlatform !== "linux") {
        expect(validated).toContain("app/desktop-shell/shell-version.json");
        const shellVersion = JSON.parse(
          await readFile(
            path.join(npmResult.packageRoot, "app/desktop-shell/shell-version.json"),
            "utf8",
          ),
        );
        expect(shellVersion).toEqual({ appVersion: version });
      }
      if (target.hostPlatform === "darwin") {
        const helperStat = await stat(
          path.join(
            npmResult.packageRoot,
            `app/web-modules/node_modules/node-pty/prebuilds/darwin-${target.installerArchitecture}/spawn-helper`,
          ),
        );
        expect((helperStat.mode & 0o111) !== 0).toBe(true);
      }
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });
});
