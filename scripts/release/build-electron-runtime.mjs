#!/usr/bin/env node
/**
 * Builds a branded, hardened, locale-pruned, and signed CodexHost Electron runtime skeleton
 * for one target platform (`darwin-arm64`, `darwin-x64`, `win32-x64`, `win32-arm64`).
 *
 * Usage:
 *   node scripts/release/build-electron-runtime.mjs --target <target> [options]
 */
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream, existsSync } from "node:fs";
import {
  chmod,
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { pathToFileURL } from "node:url";

import {
  buildDesktopShellRuntimeManifest,
  ELECTRON_FUSES_CONFIG,
  formatElectronRuntimeConfigPinSnippet,
  loadElectronRuntimeConfig,
  parseElectronShasums256,
  requireElectronRuntimeTarget,
  shouldKeepChromiumLocale,
  verifyBuiltElectronRuntimeArchive,
} from "./electron-runtime.mjs";
import {
  copyMacosAppBundle,
  createMacosShellInfoPlist,
  signMacosShellBundle,
} from "./macos-shell-bundle.mjs";

const repositoryRoot = path.resolve(import.meta.dirname, "../..");
const require = createRequire(import.meta.url);

export const ELECTRON_RELEASE_BASE_URL = "https://github.com/electron/electron/releases/download";

export async function sha256File(filePath) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(filePath)) hash.update(chunk);
  return hash.digest("hex");
}

function windowsTarExecutable(env = process.env) {
  const systemRoot = env.SystemRoot ?? env.WINDIR ?? "C:\\Windows";
  return path.win32.join(systemRoot, "System32", "tar.exe");
}

export function extractZip(
  zipPath,
  destinationDir,
  { platform = process.platform, execFile = execFileSync } = {},
) {
  if (platform === "darwin") {
    execFile("/usr/bin/ditto", ["-x", "-k", zipPath, destinationDir], { stdio: "pipe" });
    return;
  }
  if (platform === "win32") {
    execFile(windowsTarExecutable(), ["-xf", zipPath, "-C", destinationDir], { stdio: "pipe" });
    return;
  }
  execFile("unzip", ["-q", zipPath, "-d", destinationDir], { stdio: "pipe" });
}

export function archiveRuntimeSkeleton({
  stageDir,
  bundleRoot,
  archiveFormat,
  outputPath,
  platform = process.platform,
  execFile = execFileSync,
}) {
  if (archiveFormat === "tar.gz") {
    const tarBinary = platform === "darwin" ? "/usr/bin/tar" : "tar";
    execFile(tarBinary, ["-czf", outputPath, "-C", stageDir, bundleRoot], {
      stdio: "pipe",
      env: { ...process.env, COPYFILE_DISABLE: "1" },
    });
    return;
  }
  if (archiveFormat === "zip") {
    if (platform === "win32") {
      execFile(windowsTarExecutable(), ["-a", "-cf", outputPath, "-C", stageDir, bundleRoot], {
        stdio: "pipe",
      });
      return;
    }
    if (platform === "darwin") {
      execFile(
        "/usr/bin/ditto",
        ["-c", "-k", "--keepParent", path.join(stageDir, bundleRoot), outputPath],
        {
          stdio: "pipe",
        },
      );
      return;
    }
    execFile("zip", ["-r", "-q", outputPath, bundleRoot], { cwd: stageDir, stdio: "pipe" });
    return;
  }
  throw new Error(`unsupported runtime archive format: ${archiveFormat}`);
}

export async function downloadAndVerifyElectronZip({
  electronVersion,
  electronZipName,
  cacheDir,
  localZipPath,
  localShasumsPath,
  skipShasums = false,
  fetchImpl = fetch,
  baseUrl = ELECTRON_RELEASE_BASE_URL,
}) {
  let expectedSha256 = null;
  if (!skipShasums) {
    let shasumsText;
    if (localShasumsPath) {
      shasumsText = await readFile(localShasumsPath, "utf8");
    } else {
      const shasumsUrl = `${baseUrl}/v${electronVersion}/SHASUMS256.txt`;
      const response = await fetchImpl(shasumsUrl);
      if (!response.ok) {
        throw new Error(
          `failed to fetch Electron SHASUMS256.txt (HTTP ${response.status}): ${shasumsUrl}`,
        );
      }
      shasumsText = await response.text();
    }
    const checksums = parseElectronShasums256(shasumsText);
    expectedSha256 = checksums.get(electronZipName) ?? null;
    if (!expectedSha256) {
      throw new Error(`Electron SHASUMS256.txt does not list '${electronZipName}'`);
    }
  }

  if (localZipPath) {
    const resolved = path.resolve(localZipPath);
    if (expectedSha256) {
      const actual = await sha256File(resolved);
      if (actual !== expectedSha256) {
        throw new Error(
          `Electron zip SHA-256 mismatch for '${electronZipName}': expected ${expectedSha256}, got ${actual}`,
        );
      }
    }
    return resolved;
  }

  await mkdir(cacheDir, { recursive: true });
  const destination = path.join(cacheDir, electronZipName);
  if (existsSync(destination)) {
    if (expectedSha256) {
      const actual = await sha256File(destination);
      if (actual === expectedSha256) return destination;
      await rm(destination, { force: true });
    } else {
      return destination;
    }
  }

  const downloadUrl = `${baseUrl}/v${electronVersion}/${electronZipName}`;
  const temporaryPath = `${destination}.download-${process.pid}-${Date.now()}`;
  try {
    const response = await fetchImpl(downloadUrl);
    if (!response.ok || response.body === null) {
      throw new Error(`failed to download Electron zip (HTTP ${response.status}): ${downloadUrl}`);
    }
    await pipeline(Readable.from(response.body), createWriteStream(temporaryPath, { flags: "wx" }));
    if (expectedSha256) {
      const actual = await sha256File(temporaryPath);
      if (actual !== expectedSha256) {
        throw new Error(
          `Electron zip SHA-256 mismatch for '${electronZipName}': expected ${expectedSha256}, got ${actual}`,
        );
      }
    }
    await rename(temporaryPath, destination);
    return destination;
  } catch (error) {
    await rm(temporaryPath, { force: true });
    throw error;
  }
}

/** Prunes non-essential Chromium locale `.pak` files and macOS `.lproj` directories. */
export async function pruneChromiumLocales(bundlePath, { platform }) {
  const removed = [];
  const candidateDirs =
    platform === "darwin"
      ? [
          path.join(bundlePath, "Contents", "Resources"),
          path.join(
            bundlePath,
            "Contents",
            "Frameworks",
            "Electron Framework.framework",
            "Versions",
            "A",
            "Resources",
          ),
          path.join(
            bundlePath,
            "Contents",
            "Frameworks",
            "Electron Framework.framework",
            "Resources",
          ),
        ]
      : [path.join(bundlePath, "locales")];

  const visited = new Set();
  for (const directory of candidateDirs) {
    if (!existsSync(directory)) continue;
    const stats = await lstat(directory).catch(() => null);
    if (!stats || stats.isSymbolicLink() || !stats.isDirectory()) continue;
    const normalized = path.resolve(directory);
    if (visited.has(normalized)) continue;
    visited.add(normalized);

    const entries = await readdir(directory, { withFileTypes: true });
    for (const entry of entries) {
      if (platform === "darwin" && entry.name.endsWith(".lproj")) {
        if (!shouldKeepChromiumLocale(entry.name)) {
          await rm(path.join(directory, entry.name), { recursive: true, force: true });
          removed.push(entry.name);
        }
      } else if (entry.name.endsWith(".pak") && directory.endsWith("locales")) {
        if (!shouldKeepChromiumLocale(entry.name)) {
          await rm(path.join(directory, entry.name), { force: true });
          removed.push(entry.name);
        }
      }
    }
  }
  return removed.sort();
}

function replacePlistValue(plist, key, value) {
  const pattern = new RegExp(`(<key>${key}</key>\\s*<string>)([^<]*)(</string>)`, "u");
  if (!pattern.test(plist)) return plist;
  return plist.replace(pattern, `$1${value}$3`);
}

function helperBundleIdentifierSuffix(helperName) {
  const match = /\(([^)]+)\)/u.exec(helperName);
  if (!match) return "";
  return `.${match[1].toLowerCase().replace(/[^a-z0-9]+/gu, "-")}`;
}

export async function customizeMacosElectronBundle({
  extractedDir,
  stageDir,
  runtimeVersion,
  bootstrapPath,
  iconPath,
  nativeBridgePath,
  liveActivityExtensionPath,
}) {
  const sourceApp = path.join(extractedDir, "Electron.app");
  if (!existsSync(sourceApp)) {
    throw new Error(`Electron.app not found in extracted archive: ${extractedDir}`);
  }

  const targetApp = path.join(stageDir, "CodexHost.app");
  await rm(targetApp, { recursive: true, force: true });
  await rename(sourceApp, targetApp);

  const contentsDir = path.join(targetApp, "Contents");
  const macosDir = path.join(contentsDir, "MacOS");
  const resourcesDir = path.join(contentsDir, "Resources");

  const oldExecutable = path.join(macosDir, "Electron");
  const newExecutable = path.join(macosDir, "CodexHost");
  if (existsSync(oldExecutable)) {
    await rename(oldExecutable, newExecutable);
    await chmod(newExecutable, 0o755);
  }

  await rm(path.join(resourcesDir, "electron.icns"), { force: true });
  await rm(path.join(resourcesDir, "default_app.asar"), { force: true });
  await copyFile(iconPath, path.join(resourcesDir, "AppIcon.icns"));
  await writeFile(path.join(contentsDir, "PkgInfo"), "APPL????", "utf8");
  await writeFile(
    path.join(contentsDir, "Info.plist"),
    createMacosShellInfoPlist(runtimeVersion),
    "utf8",
  );

  // Rename Electron Helper*.app -> CodexHost Helper*.app and update helper plists.
  const frameworksDir = path.join(contentsDir, "Frameworks");
  if (existsSync(frameworksDir)) {
    const entries = await readdir(frameworksDir, { withFileTypes: true });
    for (const entry of entries) {
      if (
        !entry.isDirectory() ||
        !entry.name.startsWith("Electron Helper") ||
        !entry.name.endsWith(".app")
      ) {
        continue;
      }
      const oldHelperName = entry.name.slice(0, -".app".length);
      const newHelperName = oldHelperName.replace(/^Electron Helper/u, "CodexHost Helper");
      const oldHelperApp = path.join(frameworksDir, entry.name);
      const newHelperApp = path.join(frameworksDir, `${newHelperName}.app`);
      await rename(oldHelperApp, newHelperApp);

      const oldHelperBin = path.join(newHelperApp, "Contents", "MacOS", oldHelperName);
      const newHelperBin = path.join(newHelperApp, "Contents", "MacOS", newHelperName);
      if (existsSync(oldHelperBin)) {
        await rename(oldHelperBin, newHelperBin);
        await chmod(newHelperBin, 0o755);
      }

      const helperPlistPath = path.join(newHelperApp, "Contents", "Info.plist");
      if (existsSync(helperPlistPath)) {
        let plist = await readFile(helperPlistPath, "utf8");
        const suffix = helperBundleIdentifierSuffix(newHelperName);
        plist = replacePlistValue(plist, "CFBundleExecutable", newHelperName);
        plist = replacePlistValue(plist, "CFBundleName", newHelperName);
        plist = replacePlistValue(plist, "CFBundleDisplayName", newHelperName);
        plist = replacePlistValue(
          plist,
          "CFBundleIdentifier",
          `com.codexhost.shell.helper${suffix}`,
        );
        await writeFile(helperPlistPath, plist, "utf8");
      }
    }
  }

  // Embed bootstrap.cjs + minimal package.json + macOS native bridge.
  const appDir = path.join(resourcesDir, "app");
  await mkdir(appDir, { recursive: true });
  await writeFile(
    path.join(appDir, "package.json"),
    `${JSON.stringify(
      {
        name: "codexhost-desktop-shell",
        version: runtimeVersion,
        private: true,
        main: "bootstrap.cjs",
      },
      null,
      2,
    )}\n`,
    "utf8",
  );
  await copyFile(bootstrapPath, path.join(appDir, "bootstrap.cjs"));

  if (nativeBridgePath) {
    const nativeDir = path.join(appDir, "native");
    await mkdir(nativeDir, { recursive: true });
    await copyFile(nativeBridgePath, path.join(nativeDir, "codexhost_macos_bridge.node"));
  }

  if (liveActivityExtensionPath && existsSync(liveActivityExtensionPath)) {
    const pluginsDir = path.join(contentsDir, "PlugIns");
    await mkdir(pluginsDir, { recursive: true });
    await copyMacosAppBundle(
      liveActivityExtensionPath,
      path.join(pluginsDir, path.basename(liveActivityExtensionPath)),
    );
  }

  await pruneChromiumLocales(targetApp, { platform: "darwin" });
  return targetApp;
}

export async function customizeWindowsElectronBundle({
  extractedDir,
  stageDir,
  runtimeVersion,
  bootstrapPath,
  iconPath,
  applyRcedit = true,
  rceditImpl,
  root = repositoryRoot,
}) {
  const targetDir = path.join(stageDir, "codexhost-shell");
  await rm(targetDir, { recursive: true, force: true });
  await rename(extractedDir, targetDir);

  const oldExecutable = path.join(targetDir, "electron.exe");
  const newExecutable = path.join(targetDir, "codexhost-shell.exe");
  if (!existsSync(oldExecutable) && !existsSync(newExecutable)) {
    throw new Error(`electron.exe not found in extracted archive: ${targetDir}`);
  }
  if (existsSync(oldExecutable)) {
    await rename(oldExecutable, newExecutable);
  }

  const resourcesDir = path.join(targetDir, "resources");
  await rm(path.join(resourcesDir, "default_app.asar"), { force: true });

  const appDir = path.join(resourcesDir, "app");
  await mkdir(appDir, { recursive: true });
  await writeFile(
    path.join(appDir, "package.json"),
    `${JSON.stringify(
      {
        name: "codexhost-desktop-shell",
        version: runtimeVersion,
        private: true,
        main: "bootstrap.cjs",
      },
      null,
      2,
    )}\n`,
    "utf8",
  );
  await copyFile(bootstrapPath, path.join(appDir, "bootstrap.cjs"));

  await pruneChromiumLocales(targetDir, { platform: "win32" });

  if (applyRcedit) {
    const runner = rceditImpl ?? (await resolveOptionalRcedit(root));
    if (runner) {
      const numericVersion = runtimeVersion.split("-")[0];
      await runner(newExecutable, {
        icon: iconPath,
        "file-version": numericVersion,
        "product-version": numericVersion,
        "version-string": {
          CompanyName: "CodexHost",
          FileDescription: "CodexHost Desktop",
          InternalName: "codexhost-shell",
          OriginalFilename: "codexhost-shell.exe",
          ProductName: "CodexHost",
        },
      });
    }
  }

  return targetDir;
}

export async function resolveElectronHelperModule(specifier, root = repositoryRoot) {
  const resolvers = [
    createRequire(path.join(root, "apps", "desktop-shell", "package.json")),
    createRequire(path.join(root, "package.json")),
    require,
  ];
  for (const resolver of resolvers) {
    try {
      const resolved = resolver.resolve(specifier);
      return await import(pathToFileURL(resolved).href);
    } catch {
      continue;
    }
  }
  try {
    return await import(specifier);
  } catch {
    return null;
  }
}

async function resolveOptionalRcedit(root = repositoryRoot) {
  const mod = await resolveElectronHelperModule("rcedit", root);
  return mod?.rcedit ?? mod?.default ?? null;
}

async function resolveElectronFusesModule(root = repositoryRoot) {
  const mod = await resolveElectronHelperModule("@electron/fuses", root);
  if (!mod) return null;
  return typeof mod.flipFuses === "function" ? mod : (mod.default ?? mod);
}

export async function applyElectronFuses(
  targetBinaryOrApp,
  { fusesModule, skipIfMissing = false, root = repositoryRoot } = {},
) {
  const mod = fusesModule ?? (await resolveElectronFusesModule(root));
  if (!mod) {
    if (skipIfMissing) return { applied: false };
    throw new Error(
      "@electron/fuses is not installed; install @electron/fuses@2.1.3 or pass --skip-fuses for offline unit tests",
    );
  }
  const { flipFuses, FuseV1Options, FuseVersion } = mod;
  await flipFuses(targetBinaryOrApp, {
    version: FuseVersion.V1,
    resetAdHocDarwinSignature: false,
    [FuseV1Options.RunAsNode]: ELECTRON_FUSES_CONFIG.RunAsNode,
    [FuseV1Options.EnableNodeOptionsEnvironmentVariable]:
      ELECTRON_FUSES_CONFIG.EnableNodeOptionsEnvironmentVariable,
    [FuseV1Options.EnableNodeCliInspectArguments]:
      ELECTRON_FUSES_CONFIG.EnableNodeCliInspectArguments,
    [FuseV1Options.OnlyLoadAppFromAsar]: ELECTRON_FUSES_CONFIG.OnlyLoadAppFromAsar,
  });
  return { applied: true };
}

function ensureBootstrapBuilt(root) {
  const bootstrapPath = path.join(root, "apps", "desktop-shell", "dist", "main", "bootstrap.cjs");
  if (existsSync(bootstrapPath)) return bootstrapPath;
  const result = spawnSync(
    process.execPath,
    [path.join(root, "apps", "desktop-shell", "scripts", "build.mjs"), "--js-only"],
    { cwd: root, stdio: "inherit", windowsHide: true },
  );
  if (result.status !== 0) {
    throw new Error(`desktop-shell bootstrap build failed with status ${result.status}`);
  }
  return bootstrapPath;
}

function buildMacosNativeBridge(root, arch, outputPath) {
  const scriptPath = path.join(root, "apps", "desktop-shell", "scripts", "build-macos-native.mjs");
  const result = spawnSync(process.execPath, [scriptPath, "--arch", arch, "--output", outputPath], {
    cwd: root,
    stdio: "inherit",
    windowsHide: true,
  });
  if (result.status !== 0) {
    throw new Error(`build-macos-native failed for arch '${arch}' with status ${result.status}`);
  }
  return outputPath;
}

function buildMacosLiveActivityExtensionIfSupported(root, arch, version, outputPath) {
  const scriptPath = path.join(
    root,
    "apps",
    "desktop-shell",
    "scripts",
    "build-macos-live-activity-extension.mjs",
  );
  if (!existsSync(scriptPath)) return null;
  const result = spawnSync(
    process.execPath,
    [scriptPath, "--arch", arch, "--version", version, "--output", outputPath, "--optional"],
    {
      cwd: root,
      stdio: "inherit",
      windowsHide: true,
    },
  );
  if (result.status !== 0) {
    throw new Error(
      `build-macos-live-activity-extension failed for arch '${arch}' with status ${result.status}`,
    );
  }
  return existsSync(outputPath) ? outputPath : null;
}

export async function buildElectronRuntime({
  targetKey,
  outputDir,
  root = repositoryRoot,
  runtimeVersion,
  electronVersion,
  electronZipPath,
  electronShasumsPath,
  skipShasums = false,
  bootstrapPath,
  nativeBridgePath,
  skipNativeBridge = false,
  liveActivityExtensionPath,
  skipLiveActivityExtension = false,
  sign = process.platform === "darwin",
  signIdentity,
  requireDeveloperId = process.env.CODEXHOST_REQUIRE_MACOS_DEVELOPER_ID === "1",
  skipFuses = false,
  skipRcedit = false,
  fusesModule,
  rceditImpl,
  fetchImpl = fetch,
  execFile = execFileSync,
  config = loadElectronRuntimeConfig(),
}) {
  const target = requireElectronRuntimeTarget(targetKey, config);
  const resolvedRuntimeVersion = runtimeVersion || config.runtimeVersion;
  const resolvedElectronVersion = electronVersion || config.electronVersion;
  const isDarwin = target.key.startsWith("darwin-");
  const arch = target.key.endsWith("-arm64") ? "arm64" : "x64";

  if (isDarwin && requireDeveloperId) {
    if (!sign) {
      throw new Error(
        "formal macOS Electron runtime builds cannot skip code signing (--skip-sign is forbidden when --require-developer-id is set)",
      );
    }
    const effectiveIdentity = String(
      signIdentity ?? process.env.CODEXHOST_MACOS_SIGN_IDENTITY ?? "",
    ).trim();
    if (!effectiveIdentity || effectiveIdentity === "-") {
      throw new Error(
        "formal macOS Electron runtime builds require a Developer ID signing identity; ad-hoc signing ('-') is not allowed",
      );
    }
  }

  const resolvedOutputDir = path.resolve(
    outputDir || path.join(root, "build", "electron-runtime", resolvedRuntimeVersion, target.key),
  );
  await mkdir(resolvedOutputDir, { recursive: true });

  const resolvedBootstrap = bootstrapPath
    ? path.resolve(bootstrapPath)
    : ensureBootstrapBuilt(root);

  const cacheDir = path.join(
    root,
    ".codexhost",
    "release-cache",
    "electron",
    resolvedElectronVersion,
  );
  const zipPath = await downloadAndVerifyElectronZip({
    electronVersion: resolvedElectronVersion,
    electronZipName:
      resolvedElectronVersion === config.electronVersion
        ? target.electronZip
        : `electron-v${resolvedElectronVersion}-${target.key}.zip`,
    cacheDir,
    localZipPath: electronZipPath,
    localShasumsPath: electronShasumsPath,
    skipShasums,
    fetchImpl,
  });

  const workDir = await mkdtemp(
    path.join(os.tmpdir(), `codexhost-electron-runtime-${target.key}-`),
  );
  try {
    const extractedDir = path.join(workDir, "extracted");
    const stageDir = path.join(workDir, "stage");
    await mkdir(extractedDir, { recursive: true });
    await mkdir(stageDir, { recursive: true });

    extractZip(zipPath, extractedDir, { execFile });

    let bundlePath;
    if (isDarwin) {
      let bridgeFile = nativeBridgePath ? path.resolve(nativeBridgePath) : null;
      if (!bridgeFile && !skipNativeBridge && process.platform === "darwin") {
        bridgeFile = buildMacosNativeBridge(
          root,
          arch,
          path.join(workDir, "codexhost_macos_bridge.node"),
        );
      }
      let extensionBundle = liveActivityExtensionPath
        ? path.resolve(liveActivityExtensionPath)
        : null;
      if (!extensionBundle && !skipLiveActivityExtension && process.platform === "darwin") {
        extensionBundle = buildMacosLiveActivityExtensionIfSupported(
          root,
          arch,
          resolvedRuntimeVersion,
          path.join(workDir, "CodexHostLiveActivity.appex"),
        );
      }
      bundlePath = await customizeMacosElectronBundle({
        extractedDir,
        stageDir,
        runtimeVersion: resolvedRuntimeVersion,
        bootstrapPath: resolvedBootstrap,
        iconPath: path.join(root, "apps", "desktop-shell", "icons", "AppIcon.icns"),
        nativeBridgePath: bridgeFile,
        liveActivityExtensionPath: extensionBundle,
      });
      if (!skipFuses) {
        await applyElectronFuses(bundlePath, { fusesModule, root });
      }
      if (sign) {
        signMacosShellBundle(bundlePath, { signIdentity, execFile });
      }
    } else {
      bundlePath = await customizeWindowsElectronBundle({
        extractedDir,
        stageDir,
        runtimeVersion: resolvedRuntimeVersion,
        bootstrapPath: resolvedBootstrap,
        iconPath: path.join(root, "apps", "desktop-shell", "icons", "icon.ico"),
        applyRcedit: !skipRcedit,
        rceditImpl,
        root,
      });
      if (!skipFuses) {
        await applyElectronFuses(path.join(bundlePath, "codexhost-shell.exe"), {
          fusesModule,
          root,
        });
      }
    }

    const assetName =
      resolvedRuntimeVersion === config.runtimeVersion
        ? target.assetName
        : `codexhost-electron-runtime-${resolvedRuntimeVersion}-${target.key}.${target.archiveFormat}`;
    const archivePath = path.join(resolvedOutputDir, assetName);
    await rm(archivePath, { force: true });
    archiveRuntimeSkeleton({
      stageDir,
      bundleRoot: target.bundleRoot,
      archiveFormat: target.archiveFormat,
      outputPath: archivePath,
      execFile,
    });

    const archiveStats = await stat(archivePath);
    const archiveSha256 = await sha256File(archivePath);
    const manifest = buildDesktopShellRuntimeManifest(target.key, {
      config,
      runtimeVersion: resolvedRuntimeVersion,
      electronVersion: resolvedElectronVersion,
      assetName,
      size: archiveStats.size,
      sha256: archiveSha256,
      requireIntegrity: true,
    });

    const manifestPath = path.join(resolvedOutputDir, `desktop-shell-runtime-${target.key}.json`);
    const shasumsPath = path.join(resolvedOutputDir, "SHA256SUMS");
    const configPinSnippet = formatElectronRuntimeConfigPinSnippet(manifest, { config });
    await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
    await writeFile(shasumsPath, `${archiveSha256}  ${assetName}\n`, "utf8");
    await verifyBuiltElectronRuntimeArchive({
      manifestPath,
      archivePath,
      targetOrKey: target.key,
      expectedRuntimeVersion: resolvedRuntimeVersion,
      expectedElectronVersion: resolvedElectronVersion,
      config,
    });

    return {
      target: target.key,
      archivePath,
      manifestPath,
      shasumsPath,
      manifest,
      configPinSnippet,
    };
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
}

export function parseBuildElectronRuntimeArguments(argv) {
  const options = {
    help: false,
    targetKey: undefined,
    outputDir: undefined,
    runtimeVersion: undefined,
    electronVersion: undefined,
    electronZipPath: undefined,
    electronShasumsPath: undefined,
    skipShasums: false,
    bootstrapPath: undefined,
    nativeBridgePath: undefined,
    skipNativeBridge: false,
    sign: process.platform === "darwin",
    signIdentity: undefined,
    requireDeveloperId: process.env.CODEXHOST_REQUIRE_MACOS_DEVELOPER_ID === "1",
    skipFuses: false,
    skipRcedit: false,
  };

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const readValue = (flag) => {
      const value = argv[++index];
      if (!value || value.startsWith("--")) throw new Error(`${flag} requires a value`);
      return value;
    };

    if (arg === "--help" || arg === "-h") return { help: true };
    if (arg === "--target") options.targetKey = readValue(arg);
    else if (arg.startsWith("--target=")) options.targetKey = arg.slice("--target=".length);
    else if (arg === "--output-dir") options.outputDir = readValue(arg);
    else if (arg.startsWith("--output-dir=")) options.outputDir = arg.slice("--output-dir=".length);
    else if (arg === "--runtime-version") options.runtimeVersion = readValue(arg);
    else if (arg.startsWith("--runtime-version="))
      options.runtimeVersion = arg.slice("--runtime-version=".length);
    else if (arg === "--electron-version") options.electronVersion = readValue(arg);
    else if (arg.startsWith("--electron-version="))
      options.electronVersion = arg.slice("--electron-version=".length);
    else if (arg === "--electron-zip") options.electronZipPath = readValue(arg);
    else if (arg.startsWith("--electron-zip="))
      options.electronZipPath = arg.slice("--electron-zip=".length);
    else if (arg === "--electron-shasums") options.electronShasumsPath = readValue(arg);
    else if (arg.startsWith("--electron-shasums="))
      options.electronShasumsPath = arg.slice("--electron-shasums=".length);
    else if (arg === "--skip-shasums") options.skipShasums = true;
    else if (arg === "--bootstrap") options.bootstrapPath = readValue(arg);
    else if (arg.startsWith("--bootstrap="))
      options.bootstrapPath = arg.slice("--bootstrap=".length);
    else if (arg === "--native-bridge") options.nativeBridgePath = readValue(arg);
    else if (arg.startsWith("--native-bridge="))
      options.nativeBridgePath = arg.slice("--native-bridge=".length);
    else if (arg === "--skip-native-bridge") options.skipNativeBridge = true;
    else if (arg === "--skip-sign") options.sign = false;
    else if (arg === "--require-developer-id") options.requireDeveloperId = true;
    else if (arg === "--sign-identity") options.signIdentity = readValue(arg);
    else if (arg.startsWith("--sign-identity="))
      options.signIdentity = arg.slice("--sign-identity=".length);
    else if (arg === "--skip-fuses") options.skipFuses = true;
    else if (arg === "--skip-rcedit") options.skipRcedit = true;
    else throw new Error(`unknown option: ${arg}`);
  }

  if (!options.targetKey) {
    throw new Error("--target is required");
  }
  return options;
}

export async function runBuildElectronRuntimeCli(argv) {
  const options = parseBuildElectronRuntimeArguments(argv);
  if (options.help) {
    console.log(
      [
        "usage: node scripts/release/build-electron-runtime.mjs --target <darwin-arm64|darwin-x64|win32-x64|win32-arm64>",
        "         [--output-dir <dir>] [--runtime-version <ver>] [--electron-version <ver>]",
        "         [--electron-zip <path>] [--electron-shasums <path>] [--skip-shasums]",
        "         [--bootstrap <path>] [--native-bridge <path>] [--skip-native-bridge]",
        "         [--sign-identity <id>] [--require-developer-id] [--skip-sign] [--skip-fuses] [--skip-rcedit]",
      ].join("\n"),
    );
    return null;
  }
  const result = await buildElectronRuntime(options);
  console.log(`archive=${result.archivePath}`);
  console.log(`manifest=${result.manifestPath}`);
  console.log(`shasums=${result.shasumsPath}`);
  console.log(`sha256=${result.manifest.sha256}`);
  console.log(`size=${result.manifest.size}`);
  console.log("electron_runtime_config_pin_snippet_begin");
  process.stdout.write(result.configPinSnippet);
  console.log("electron_runtime_config_pin_snippet_end");
  return result;
}

const invoked = process.argv[1] ? pathToFileURL(path.resolve(process.argv[1])).href : null;
if (invoked === import.meta.url) {
  runBuildElectronRuntimeCli(process.argv.slice(2)).catch((error) => {
    console.error(`codexhost electron runtime: ${error instanceof Error ? error.message : error}`);
    process.exitCode = 1;
  });
}
