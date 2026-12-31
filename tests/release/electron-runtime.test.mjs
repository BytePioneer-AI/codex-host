import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import {
  chmod,
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readlink,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  applyElectronFuses,
  buildElectronRuntime,
  parseBuildElectronRuntimeArguments,
  pruneChromiumLocales,
  resolveElectronHelperModule,
} from "../../scripts/release/build-electron-runtime.mjs";
import {
  buildDesktopShellRuntimeManifest,
  ELECTRON_FUSES_CONFIG,
  formatElectronRuntimeConfigPinSnippet,
  getPinnedElectronRuntimeIntegrity,
  isElectronRuntimeR2Prefix,
  isElectronRuntimeTag,
  loadElectronRuntimeConfig,
  parseElectronShasums256,
  shouldKeepChromiumLocale,
  SUPPORTED_ELECTRON_RUNTIME_TARGETS,
  validateDesktopShellRuntimeManifest,
  verifyBuiltElectronRuntimeArchive,
  verifyElectronRuntimeAgainstPinnedConfig,
  verifyElectronRuntimeArchive,
} from "../../scripts/release/electron-runtime.mjs";

const repositoryRoot = path.resolve(import.meta.dirname, "../..");
const tempDirs = [];

async function makeTempDir(prefix) {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function sha256Hex(buffer) {
  return createHash("sha256").update(buffer).digest("hex");
}

function zipDirectory(sourceDir, outputZipPath) {
  if (process.platform === "darwin") {
    execFileSync("/usr/bin/ditto", ["-c", "-k", sourceDir, outputZipPath], { stdio: "pipe" });
    return;
  }
  if (process.platform === "win32") {
    const tar = path.win32.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe");
    execFileSync(tar, ["-a", "-cf", outputZipPath, "-C", sourceDir, "."], { stdio: "pipe" });
    return;
  }
  execFileSync("zip", ["-r", "-q", outputZipPath, "."], { cwd: sourceDir, stdio: "pipe" });
}

describe("Electron runtime skeleton config and builder", () => {
  it("declares pinned Electron 45.8.2 config for all four desktop targets", () => {
    const config = loadElectronRuntimeConfig();
    expect(config.schemaVersion).toBe(1);
    expect(config.electronVersion).toBe("45.8.2");
    expect(config.runtimeVersion).toBe("45.8.2-1");
    expect(Object.keys(config.targets)).toEqual([...SUPPORTED_ELECTRON_RUNTIME_TARGETS]);
    for (const targetKey of SUPPORTED_ELECTRON_RUNTIME_TARGETS) {
      const manifest = buildDesktopShellRuntimeManifest(targetKey, {
        config,
        size: 123456,
        sha256: "a".repeat(64),
        requireIntegrity: true,
      });
      expect(manifest.target).toBe(targetKey);
      expect(manifest.electronVersion).toBe("45.8.2");
      expect(manifest.mirrors.github).toContain(
        `/releases/download/electron-runtime-v${config.runtimeVersion}/${manifest.assetName}`,
      );
      expect(manifest.mirrors.r2).toContain(
        `/releases/electron-runtime/${config.runtimeVersion}/${manifest.assetName}`,
      );
      expect(manifest.mirrors.cnb).toContain(
        `/-/releases/download/electron-runtime-v${config.runtimeVersion}/${manifest.assetName}`,
      );
      expect(validateDesktopShellRuntimeManifest(manifest, targetKey)).toEqual(manifest);
    }

    expect(() =>
      buildDesktopShellRuntimeManifest("darwin-arm64", {
        config,
        size: 0,
        sha256: "",
        requireIntegrity: true,
      }),
    ).toThrow("Electron runtime integrity");
  });

  it("identifies protected electron-runtime tags and R2 prefixes", () => {
    expect(isElectronRuntimeTag("electron-runtime-v45.8.2-1")).toBe(true);
    expect(isElectronRuntimeTag("ELECTRON-RUNTIME-v46.0.0-1")).toBe(true);
    expect(isElectronRuntimeTag("v0.57.0")).toBe(false);
    expect(isElectronRuntimeR2Prefix("releases/electron-runtime/")).toBe(true);
    expect(isElectronRuntimeR2Prefix("releases/electron-runtime/45.8.2-1/")).toBe(true);
    expect(isElectronRuntimeR2Prefix("releases/electron-runtime-v45.8.2-1/")).toBe(true);
    expect(isElectronRuntimeR2Prefix("releases/v0.57.0/")).toBe(false);
  });

  it("prunes unsupported Chromium locales while preserving English and Chinese variants", () => {
    for (const kept of [
      "en.lproj",
      "en_US.lproj",
      "en-US.pak",
      "en-GB.pak",
      "zh_CN.lproj",
      "zh-CN.pak",
      "zh_TW.lproj",
      "zh-TW.pak",
      "zh-Hans.lproj",
      "zh_Hant.lproj",
      "zh-HK.lproj",
    ]) {
      expect(shouldKeepChromiumLocale(kept), kept).toBe(true);
    }
    for (const pruned of ["fr.lproj", "de.pak", "ja.pak", "ko.lproj", "ru.pak", "ar.pak"]) {
      expect(shouldKeepChromiumLocale(pruned), pruned).toBe(false);
    }
  });

  it("parses official Electron SHASUMS256.txt format", () => {
    const digestA = "a".repeat(64);
    const digestB = "b".repeat(64);
    const parsed = parseElectronShasums256(
      `${digestA} *electron-v45.8.2-darwin-arm64.zip\n${digestB}  electron-v45.8.2-win32-x64.zip\n`,
    );
    expect(parsed.get("electron-v45.8.2-darwin-arm64.zip")).toBe(digestA);
    expect(parsed.get("electron-v45.8.2-win32-x64.zip")).toBe(digestB);
  });

  it("applies locked Electron fuses configuration via @electron/fuses", async () => {
    const flipFuses = vi.fn(async () => {});
    const fakeFuses = {
      flipFuses,
      FuseVersion: { V1: 1 },
      FuseV1Options: {
        RunAsNode: 0,
        EnableNodeOptionsEnvironmentVariable: 4,
        EnableNodeCliInspectArguments: 5,
        OnlyLoadAppFromAsar: 9,
      },
    };
    const result = await applyElectronFuses("/tmp/CodexHost.app", { fusesModule: fakeFuses });
    expect(result.applied).toBe(true);
    expect(flipFuses).toHaveBeenCalledWith("/tmp/CodexHost.app", {
      version: 1,
      resetAdHocDarwinSignature: false,
      0: ELECTRON_FUSES_CONFIG.RunAsNode,
      4: ELECTRON_FUSES_CONFIG.EnableNodeOptionsEnvironmentVariable,
      5: ELECTRON_FUSES_CONFIG.EnableNodeCliInspectArguments,
      9: ELECTRON_FUSES_CONFIG.OnlyLoadAppFromAsar,
    });
  });

  it("parses build-electron-runtime CLI options", () => {
    const parsed = parseBuildElectronRuntimeArguments([
      "--target=darwin-arm64",
      "--output-dir",
      "out/runtime",
      "--electron-zip",
      "/tmp/electron.zip",
      "--require-developer-id",
      "--skip-fuses",
      "--skip-sign",
    ]);
    expect(parsed).toMatchObject({
      help: false,
      targetKey: "darwin-arm64",
      outputDir: "out/runtime",
      electronZipPath: "/tmp/electron.zip",
      requireDeveloperId: true,
      skipFuses: true,
      sign: false,
    });
    expect(() => parseBuildElectronRuntimeArguments([])).toThrow("--target is required");
  });

  it("enforces pinned sha256/size verification and explicit unpinned opt-in semantics", async () => {
    const baseConfig = loadElectronRuntimeConfig();
    const digest = "a".repeat(64);
    const otherDigest = "b".repeat(64);
    const manifest = buildDesktopShellRuntimeManifest("darwin-arm64", {
      config: baseConfig,
      size: 4096,
      sha256: digest,
      requireIntegrity: true,
    });

    // Unpinned config: rejected when requirePinned is true, accepted when allowUnpinned or requirePinned is false.
    const unpinned = structuredClone(baseConfig);
    unpinned.targets["darwin-arm64"].size = 0;
    unpinned.targets["darwin-arm64"].sha256 = "";
    expect(getPinnedElectronRuntimeIntegrity("darwin-arm64", { config: unpinned }).pinned).toBe(
      false,
    );
    expect(() =>
      verifyElectronRuntimeAgainstPinnedConfig(manifest, "darwin-arm64", {
        config: unpinned,
        requirePinned: true,
        allowUnpinned: false,
      }),
    ).toThrow("is not pinned");
    expect(
      verifyElectronRuntimeAgainstPinnedConfig(manifest, "darwin-arm64", {
        config: unpinned,
        requirePinned: true,
        allowUnpinned: true,
      }).manifest.sha256,
    ).toBe(digest);
    expect(
      verifyElectronRuntimeAgainstPinnedConfig(manifest, "darwin-arm64", {
        config: unpinned,
        requirePinned: false,
        allowUnpinned: false,
      }).manifest.sha256,
    ).toBe(digest);

    // Partially pinned config is rejected.
    const partial = structuredClone(baseConfig);
    partial.targets["darwin-arm64"].size = 4096;
    partial.targets["darwin-arm64"].sha256 = "";
    expect(() => getPinnedElectronRuntimeIntegrity("darwin-arm64", { config: partial })).toThrow(
      "malformed or partially pinned",
    );

    // Pinned config: exact match passes; sha256 or size drift fails even when allowUnpinned is true.
    const pinned = structuredClone(baseConfig);
    pinned.targets["darwin-arm64"].size = 4096;
    pinned.targets["darwin-arm64"].sha256 = digest;
    expect(
      verifyElectronRuntimeAgainstPinnedConfig(manifest, "darwin-arm64", {
        config: pinned,
        requirePinned: true,
        allowUnpinned: false,
      }).pinned.sha256,
    ).toBe(digest);

    expect(() =>
      verifyElectronRuntimeAgainstPinnedConfig(
        { ...manifest, sha256: otherDigest },
        "darwin-arm64",
        {
          config: pinned,
          requirePinned: false,
          allowUnpinned: true,
        },
      ),
    ).toThrow("sha256 mismatch");
    expect(() =>
      verifyElectronRuntimeAgainstPinnedConfig({ ...manifest, size: 9999 }, "darwin-arm64", {
        config: pinned,
        requirePinned: false,
        allowUnpinned: true,
      }),
    ).toThrow("size mismatch");

    // End-to-end archive verification checks both archive-vs-manifest and manifest-vs-config.
    const work = await makeTempDir("codexhost-verify-archive-");
    const archivePath = path.join(work, manifest.assetName);
    const archiveBytes = Buffer.from("synthetic-runtime-archive-bytes");
    await writeFile(archivePath, archiveBytes);
    const archiveDigest = sha256Hex(archiveBytes);
    const archiveManifest = buildDesktopShellRuntimeManifest("darwin-arm64", {
      config: baseConfig,
      size: archiveBytes.length,
      sha256: archiveDigest,
      requireIntegrity: true,
    });
    const manifestPath = path.join(work, "desktop-shell-runtime-darwin-arm64.json");
    await writeFile(manifestPath, `${JSON.stringify(archiveManifest, null, 2)}\n`);

    const matchingPinned = structuredClone(baseConfig);
    matchingPinned.targets["darwin-arm64"].size = archiveBytes.length;
    matchingPinned.targets["darwin-arm64"].sha256 = archiveDigest;
    const verified = await verifyElectronRuntimeArchive({
      manifestPath,
      archivePath,
      targetOrKey: "darwin-arm64",
      config: matchingPinned,
      requirePinned: true,
      allowUnpinned: false,
    });
    expect(verified.sha256).toBe(archiveDigest);
    expect(verified.size).toBe(archiveBytes.length);

    const snippet = JSON.parse(
      formatElectronRuntimeConfigPinSnippet([archiveManifest], { config: baseConfig }),
    );
    expect(snippet.targets["darwin-arm64"]).toMatchObject({
      size: archiveBytes.length,
      sha256: archiveDigest,
    });
  });

  it("allows building and self-verifying a new skeleton revision while config pins an older revision", async () => {
    const work = await makeTempDir("codexhost-runtime-rev-upgrade-");
    const fakeWinSrc = path.join(work, "fake-win-electron");
    await mkdir(path.join(fakeWinSrc, "locales"), { recursive: true });
    await mkdir(path.join(fakeWinSrc, "resources"), { recursive: true });
    await writeFile(path.join(fakeWinSrc, "electron.exe"), "fake-pe-binary-v2");
    await writeFile(path.join(fakeWinSrc, "locales", "en-US.pak"), "en");

    const electronZip = path.join(work, "electron-v45.8.2-win32-x64.zip");
    zipDirectory(fakeWinSrc, electronZip);
    const zipSha = sha256Hex(await readFile(electronZip));
    const shasumsPath = path.join(work, "SHASUMS256.txt");
    await writeFile(shasumsPath, `${zipSha} *electron-v45.8.2-win32-x64.zip\n`);

    const bootstrapPath = path.join(work, "bootstrap.cjs");
    await writeFile(bootstrapPath, "module.exports = { rev: 2 };\n");

    const pinnedV1Config = structuredClone(loadElectronRuntimeConfig());
    pinnedV1Config.runtimeVersion = "45.8.2-1";
    pinnedV1Config.targets["win32-x64"].assetName =
      "codexhost-electron-runtime-45.8.2-1-win32-x64.zip";
    pinnedV1Config.targets["win32-x64"].size = 111111;
    pinnedV1Config.targets["win32-x64"].sha256 = "c".repeat(64);

    const built = await buildElectronRuntime({
      targetKey: "win32-x64",
      runtimeVersion: "45.8.2-2",
      outputDir: path.join(work, "out"),
      root: repositoryRoot,
      electronZipPath: electronZip,
      electronShasumsPath: shasumsPath,
      bootstrapPath,
      sign: false,
      skipFuses: true,
      skipRcedit: true,
      config: pinnedV1Config,
    });
    expect(built.manifest.runtimeVersion).toBe("45.8.2-2");
    expect(built.manifest.assetName).toBe("codexhost-electron-runtime-45.8.2-2-win32-x64.zip");

    // Production self-verification passes for 45.8.2-2 even though config pins 45.8.2-1.
    const selfVerified = await verifyBuiltElectronRuntimeArchive({
      manifestPath: built.manifestPath,
      archivePath: built.archivePath,
      targetOrKey: "win32-x64",
      expectedRuntimeVersion: "45.8.2-2",
      expectedElectronVersion: pinnedV1Config.electronVersion,
      config: pinnedV1Config,
    });
    expect(selfVerified.manifest.runtimeVersion).toBe("45.8.2-2");
    expect(selfVerified.sha256).toBe(built.manifest.sha256);

    const unpinnedModeVerified = await verifyElectronRuntimeArchive({
      manifestPath: built.manifestPath,
      archivePath: built.archivePath,
      targetOrKey: "win32-x64",
      checkPinnedConfig: false,
      expectedRuntimeVersion: "45.8.2-2",
      config: pinnedV1Config,
    });
    expect(unpinnedModeVerified.sha256).toBe(built.manifest.sha256);

    // Production self-verification still rejects version drift or tampered archive bytes.
    await expect(
      verifyBuiltElectronRuntimeArchive({
        manifestPath: built.manifestPath,
        archivePath: built.archivePath,
        targetOrKey: "win32-x64",
        expectedRuntimeVersion: "45.8.2-3",
        config: pinnedV1Config,
      }),
    ).rejects.toThrow("version mismatch");

    // Formal app release verification (default checkPinnedConfig: true) still rejects the 45.8.2-2 archive against the 45.8.2-1 lock.
    await expect(
      verifyElectronRuntimeArchive({
        manifestPath: built.manifestPath,
        archivePath: built.archivePath,
        targetOrKey: "win32-x64",
        config: pinnedV1Config,
        requirePinned: true,
        allowUnpinned: false,
      }),
    ).rejects.toThrow("config pins '45.8.2-1', manifest has '45.8.2-2'");
  });

  it("forbids skipping code signing or ad-hoc identity on macOS when requireDeveloperId is enabled", async () => {
    await expect(
      buildElectronRuntime({
        targetKey: "darwin-arm64",
        root: repositoryRoot,
        sign: false,
        requireDeveloperId: true,
      }),
    ).rejects.toThrow("cannot skip code signing");

    await expect(
      buildElectronRuntime({
        targetKey: "darwin-arm64",
        root: repositoryRoot,
        sign: true,
        signIdentity: "-",
        requireDeveloperId: true,
      }),
    ).rejects.toThrow("ad-hoc signing ('-') is not allowed");
  });

  it("prunes locales on disk for both Windows and macOS layouts", async () => {
    const work = await makeTempDir("codexhost-locales-");
    const winDir = path.join(work, "win", "locales");
    await mkdir(winDir, { recursive: true });
    for (const file of ["en-US.pak", "zh-CN.pak", "zh-TW.pak", "fr.pak", "de.pak"]) {
      await writeFile(path.join(winDir, file), "pak");
    }
    const removedWin = await pruneChromiumLocales(path.join(work, "win"), { platform: "win32" });
    expect(removedWin).toEqual(["de.pak", "fr.pak"]);
    expect(existsSync(path.join(winDir, "en-US.pak"))).toBe(true);
    expect(existsSync(path.join(winDir, "zh-CN.pak"))).toBe(true);
    expect(existsSync(path.join(winDir, "fr.pak"))).toBe(false);
  });

  it.runIf(process.platform === "darwin")(
    "builds, prunes, deep-signs, and tar-archives a macOS Electron skeleton from a local zip",
    async () => {
      const work = await makeTempDir("codexhost-electron-mac-build-");
      const fakeElectronSrc = path.join(work, "fake-electron");
      const appDir = path.join(fakeElectronSrc, "Electron.app");
      const contents = path.join(appDir, "Contents");
      const fwVersionA = path.join(
        contents,
        "Frameworks",
        "Electron Framework.framework",
        "Versions",
        "A",
      );
      const helperDir = path.join(
        contents,
        "Frameworks",
        "Electron Helper (Renderer).app",
        "Contents",
      );

      await mkdir(path.join(contents, "MacOS"), { recursive: true });
      await mkdir(path.join(contents, "Resources", "en.lproj"), { recursive: true });
      await mkdir(path.join(contents, "Resources", "fr.lproj"), { recursive: true });
      await mkdir(path.join(fwVersionA, "Resources", "zh_CN.lproj"), { recursive: true });
      await mkdir(path.join(fwVersionA, "Resources", "de.lproj"), { recursive: true });
      await mkdir(path.join(helperDir, "MacOS"), { recursive: true });

      // Use real Mach-O binary (/usr/bin/true) so macOS codesign --verify --deep --strict runs for real.
      await copyFile("/usr/bin/true", path.join(contents, "MacOS", "Electron"));
      await chmod(path.join(contents, "MacOS", "Electron"), 0o755);
      await copyFile("/usr/bin/true", path.join(fwVersionA, "Electron Framework"));
      await chmod(path.join(fwVersionA, "Electron Framework"), 0o755);
      await writeFile(
        path.join(fwVersionA, "Resources", "Info.plist"),
        `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "https://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>CFBundleExecutable</key><string>Electron Framework</string>
  <key>CFBundleIdentifier</key><string>com.github.Electron.framework</string>
  <key>CFBundlePackageType</key><string>FMWK</string>
</dict></plist>\n`,
      );
      const fwRoot = path.join(contents, "Frameworks", "Electron Framework.framework");
      await symlink("A", path.join(fwRoot, "Versions", "Current"));
      await symlink("Versions/Current/Electron Framework", path.join(fwRoot, "Electron Framework"));
      await symlink("Versions/Current/Resources", path.join(fwRoot, "Resources"));

      await copyFile("/usr/bin/true", path.join(helperDir, "MacOS", "Electron Helper (Renderer)"));
      await chmod(path.join(helperDir, "MacOS", "Electron Helper (Renderer)"), 0o755);
      await writeFile(
        path.join(helperDir, "Info.plist"),
        `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "https://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>CFBundleExecutable</key><string>Electron Helper (Renderer)</string>
  <key>CFBundleName</key><string>Electron Helper (Renderer)</string>
  <key>CFBundleDisplayName</key><string>Electron Helper (Renderer)</string>
  <key>CFBundleIdentifier</key><string>com.github.Electron.helper.renderer</string>
  <key>CFBundlePackageType</key><string>APPL</string>
</dict></plist>\n`,
      );
      await writeFile(path.join(contents, "Resources", "default_app.asar"), "dummy-asar");
      await writeFile(path.join(contents, "Resources", "electron.icns"), "dummy-icns");

      const electronZip = path.join(work, "electron-v45.8.2-darwin-arm64.zip");
      zipDirectory(fakeElectronSrc, electronZip);
      const zipSha = sha256Hex(await readFile(electronZip));
      const shasumsPath = path.join(work, "SHASUMS256.txt");
      await writeFile(shasumsPath, `${zipSha} *electron-v45.8.2-darwin-arm64.zip\n`);

      const bootstrapPath = path.join(work, "bootstrap.cjs");
      await writeFile(bootstrapPath, "module.exports = {};\n");
      const outputDir = path.join(work, "out");
      const flipFuses = vi.fn(async () => {});

      const result = await buildElectronRuntime({
        targetKey: "darwin-arm64",
        outputDir,
        root: repositoryRoot,
        electronZipPath: electronZip,
        electronShasumsPath: shasumsPath,
        bootstrapPath,
        skipNativeBridge: true,
        sign: true,
        signIdentity: "-",
        fusesModule: {
          flipFuses,
          FuseVersion: { V1: 1 },
          FuseV1Options: {
            RunAsNode: 0,
            EnableNodeOptionsEnvironmentVariable: 4,
            EnableNodeCliInspectArguments: 5,
            OnlyLoadAppFromAsar: 9,
          },
        },
      });

      expect(flipFuses).toHaveBeenCalledOnce();
      expect(existsSync(result.archivePath)).toBe(true);
      expect(existsSync(result.manifestPath)).toBe(true);
      expect(existsSync(result.shasumsPath)).toBe(true);
      expect(result.manifest.target).toBe("darwin-arm64");
      expect(result.manifest.archiveFormat).toBe("tar.gz");
      expect(result.manifest.executableRelativePath).toBe("CodexHost.app/Contents/MacOS/CodexHost");
      expect(await readFile(result.shasumsPath, "utf8")).toBe(
        `${result.manifest.sha256}  ${result.manifest.assetName}\n`,
      );

      // Extract the produced .tar.gz and verify symlinks, branding, locale pruning, and deep signature.
      const unpacked = path.join(work, "unpacked");
      await mkdir(unpacked, { recursive: true });
      execFileSync("/usr/bin/tar", ["-xzf", result.archivePath, "-C", unpacked], { stdio: "pipe" });
      const unpackedApp = path.join(unpacked, "CodexHost.app");
      const fwCurrentLink = path.join(
        unpackedApp,
        "Contents/Frameworks/Electron Framework.framework/Versions/Current",
      );
      expect((await lstat(fwCurrentLink)).isSymbolicLink()).toBe(true);
      expect(await readlink(fwCurrentLink)).toBe("A");
      expect(existsSync(path.join(unpackedApp, "Contents/Resources/app/bootstrap.cjs"))).toBe(true);
      expect(existsSync(path.join(unpackedApp, "Contents/Resources/default_app.asar"))).toBe(false);
      expect(existsSync(path.join(unpackedApp, "Contents/Resources/fr.lproj"))).toBe(false);
      expect(existsSync(path.join(unpackedApp, "Contents/Resources/en.lproj"))).toBe(true);
      expect(
        existsSync(
          path.join(
            unpackedApp,
            "Contents/Frameworks/CodexHost Helper (Renderer).app/Contents/MacOS/CodexHost Helper (Renderer)",
          ),
        ),
      ).toBe(true);
      const helperPlist = await readFile(
        path.join(
          unpackedApp,
          "Contents/Frameworks/CodexHost Helper (Renderer).app/Contents/Info.plist",
        ),
        "utf8",
      );
      expect(helperPlist).toContain("com.codexhost.shell.helper.renderer");

      // Strict macOS deep codesign verification after tar round-trip!
      execFileSync("/usr/bin/codesign", ["--verify", "--deep", "--strict", unpackedApp], {
        stdio: "pipe",
      });
    },
  );

  it("builds, prunes, and zips a Windows Electron skeleton with rcedit and fuses hooks", async () => {
    const work = await makeTempDir("codexhost-electron-win-build-");
    const fakeWinSrc = path.join(work, "fake-win-electron");
    await mkdir(path.join(fakeWinSrc, "locales"), { recursive: true });
    await mkdir(path.join(fakeWinSrc, "resources"), { recursive: true });
    await writeFile(path.join(fakeWinSrc, "electron.exe"), "fake-pe-binary");
    await writeFile(path.join(fakeWinSrc, "resources", "default_app.asar"), "dummy");
    await writeFile(path.join(fakeWinSrc, "locales", "en-US.pak"), "en");
    await writeFile(path.join(fakeWinSrc, "locales", "zh-CN.pak"), "zh");
    await writeFile(path.join(fakeWinSrc, "locales", "ja.pak"), "ja");

    const electronZip = path.join(work, "electron-v45.8.2-win32-x64.zip");
    zipDirectory(fakeWinSrc, electronZip);
    const zipSha = sha256Hex(await readFile(electronZip));
    const shasumsPath = path.join(work, "SHASUMS256.txt");
    await writeFile(shasumsPath, `${zipSha} *electron-v45.8.2-win32-x64.zip\n`);

    const bootstrapPath = path.join(work, "bootstrap.cjs");
    await writeFile(bootstrapPath, "module.exports = {};\n");
    const rceditImpl = vi.fn(async () => {});
    const flipFuses = vi.fn(async () => {});

    const result = await buildElectronRuntime({
      targetKey: "win32-x64",
      outputDir: path.join(work, "out"),
      root: repositoryRoot,
      electronZipPath: electronZip,
      electronShasumsPath: shasumsPath,
      bootstrapPath,
      sign: false,
      rceditImpl,
      fusesModule: {
        flipFuses,
        FuseVersion: { V1: 1 },
        FuseV1Options: {
          RunAsNode: 0,
          EnableNodeOptionsEnvironmentVariable: 4,
          EnableNodeCliInspectArguments: 5,
          OnlyLoadAppFromAsar: 9,
        },
      },
    });

    expect(rceditImpl).toHaveBeenCalledOnce();
    expect(rceditImpl.mock.calls[0][0]).toMatch(/codexhost-shell\.exe$/u);
    expect(rceditImpl.mock.calls[0][1].icon).toMatch(
      /apps[\\/]desktop-shell[\\/]icons[\\/]icon\.ico$/u,
    );
    expect(flipFuses).toHaveBeenCalledOnce();
    expect(result.manifest.target).toBe("win32-x64");
    expect(result.manifest.archiveFormat).toBe("zip");
    expect(result.manifest.executableRelativePath).toBe("codexhost-shell/codexhost-shell.exe");
    expect(result.manifest.size).toBeGreaterThan(0);
    expect(result.manifest.sha256).toMatch(/^[0-9a-f]{64}$/u);
    const pinSnippet = JSON.parse(result.configPinSnippet);
    expect(pinSnippet.targets["win32-x64"]).toMatchObject({
      size: result.manifest.size,
      sha256: result.manifest.sha256,
    });
  });

  it("resolves ESM-only exports packages (@electron/fuses, rcedit) installed under apps/desktop-shell", async () => {
    const fakeRoot = await makeTempDir("codexhost-electron-esm-helpers-");
    const desktopDir = path.join(fakeRoot, "apps", "desktop-shell");
    await mkdir(path.join(desktopDir, "node_modules", "@electron", "fuses", "dist"), {
      recursive: true,
    });
    await mkdir(path.join(desktopDir, "node_modules", "rcedit", "lib"), { recursive: true });
    await writeFile(
      path.join(fakeRoot, "package.json"),
      JSON.stringify({ name: "fake-root", private: true }),
    );
    await writeFile(
      path.join(desktopDir, "package.json"),
      JSON.stringify({ name: "fake-desktop-shell", private: true }),
    );
    await writeFile(
      path.join(desktopDir, "node_modules", "@electron", "fuses", "package.json"),
      JSON.stringify({
        name: "@electron/fuses",
        type: "module",
        exports: "./dist/index.js",
      }),
    );
    await writeFile(
      path.join(desktopDir, "node_modules", "@electron", "fuses", "dist", "index.js"),
      "export const flipFuses = async () => {}; export const FuseVersion = { V1: 1 }; export const FuseV1Options = {};\n",
    );
    await writeFile(
      path.join(desktopDir, "node_modules", "rcedit", "package.json"),
      JSON.stringify({
        name: "rcedit",
        type: "module",
        exports: "./lib/index.js",
      }),
    );
    await writeFile(
      path.join(desktopDir, "node_modules", "rcedit", "lib", "index.js"),
      "export const rcedit = async () => 'ok';\n",
    );

    const fuses = await resolveElectronHelperModule("@electron/fuses", fakeRoot);
    expect(typeof fuses?.flipFuses).toBe("function");
    const rceditMod = await resolveElectronHelperModule("rcedit", fakeRoot);
    expect(typeof rceditMod?.rcedit).toBe("function");
    expect(await rceditMod.rcedit()).toBe("ok");
  });
});
