/**
 * Pure `node:*` staging helpers for prebuilt shared JS release bundles and local payload reuse.
 * Keeps target `package` runners free of `node_modules` installs and repeated Vite/esbuild builds.
 */
import { existsSync } from "node:fs";
import { chmod, copyFile, lstat, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import path from "node:path";

import { writeDistributionMetadata } from "./distribution-metadata.mjs";
import {
  DESKTOP_SHELL_ICON_FILES,
  DESKTOP_SHELL_VERSION_FILE,
  ELECTRON_RUNTIME_APP_DIR_RELATIVE,
} from "./electron-runtime.mjs";

export const SHARED_JS_SCHEMA_VERSION = 1;
export const SHARED_JS_MANIFEST_FILE = "manifest.json";

async function copyTreeStrict(sourceRoot, destinationRoot, label, { skipRelative } = {}) {
  const metadata = await lstat(sourceRoot).catch((error) => {
    throw new Error(`${label} is unavailable: ${error.message}`);
  });
  if (metadata.isSymbolicLink() || !metadata.isDirectory()) {
    throw new Error(`${label} must be a regular directory: ${sourceRoot}`);
  }
  await mkdir(destinationRoot, { recursive: true });

  async function walk(currentSource, currentDestination, relativePrefix = "") {
    const entries = await readdir(currentSource, { withFileTypes: true });
    entries.sort((left, right) => left.name.localeCompare(right.name));
    for (const entry of entries) {
      const relative = relativePrefix ? `${relativePrefix}/${entry.name}` : entry.name;
      if (skipRelative?.(relative)) continue;
      const sourcePath = path.join(currentSource, entry.name);
      const destinationPath = path.join(currentDestination, entry.name);
      const stats = await lstat(sourcePath);
      if (stats.isSymbolicLink()) {
        throw new Error(`${label} contains a symbolic link: ${relative}`);
      }
      if (stats.isDirectory()) {
        await mkdir(destinationPath, { recursive: true });
        await walk(sourcePath, destinationPath, relative);
      } else if (stats.isFile()) {
        await copyFile(sourcePath, destinationPath);
        if (process.platform !== "win32" && (stats.mode & 0o111) !== 0) {
          await chmod(destinationPath, stats.mode & 0o777);
        }
      } else {
        throw new Error(`${label} contains a non-file entry: ${relative}`);
      }
    }
  }

  await walk(sourceRoot, destinationRoot);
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

export function targetPlatformKey(target) {
  return `${target.hostPlatform}-${target.installerArchitecture}`;
}

export async function readSharedJsManifest(sharedJsRoot) {
  const manifestPath = path.join(sharedJsRoot, SHARED_JS_MANIFEST_FILE);
  await requireRegularFile(manifestPath, "shared JS manifest");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  if (
    typeof manifest !== "object" ||
    manifest === null ||
    manifest.schemaVersion !== SHARED_JS_SCHEMA_VERSION ||
    typeof manifest.version !== "string" ||
    manifest.version.length === 0 ||
    !Array.isArray(manifest.targets)
  ) {
    throw new Error(`invalid shared JS manifest: ${manifestPath}`);
  }
  return manifest;
}

async function ensureDarwinSpawnHelperExecutable(destinationRoot, target) {
  if (target.hostPlatform !== "darwin" || process.platform === "win32") return;
  const platformKey = targetPlatformKey(target);
  const spawnHelper = path.join(
    destinationRoot,
    "app",
    "web-modules",
    "node_modules",
    "node-pty",
    "prebuilds",
    platformKey,
    "spawn-helper",
  );
  const metadata = await lstat(spawnHelper).catch(() => null);
  if (metadata?.isFile() && !metadata.isSymbolicLink()) {
    await chmod(spawnHelper, 0o755);
  }
}

/**
 * Writes the codexhost application release version alongside `main.cjs` so the
 * business desktop shell knows the product version independently of the Electron
 * runtime skeleton version stored in `Resources/app/package.json`.
 */
export async function writeDesktopShellVersionMetadata(destinationDir, appVersion) {
  if (typeof appVersion !== "string" || appVersion.trim().length === 0) {
    throw new Error("desktop-shell appVersion must be a non-empty string");
  }
  await mkdir(destinationDir, { recursive: true });
  await writeFile(
    path.join(destinationDir, DESKTOP_SHELL_VERSION_FILE),
    `${JSON.stringify({ appVersion: appVersion.trim() }, null, 2)}\n`,
    "utf8",
  );
}

/**
 * Copies prebuilt lightweight Electron desktop-shell JS/UI/icon assets from a
 * staged `desktop-shell/` directory (e.g. inside `shared-js`) into a target destination.
 */
export async function stageDesktopShellAssets({
  sourceDir,
  destinationDir,
  includeRuntimeInstaller = false,
  appVersion,
}) {
  await copyTreeStrict(sourceDir, destinationDir, "desktop-shell assets", {
    skipRelative: (relative) => !includeRuntimeInstaller && relative === "runtime-installer.mjs",
  });
  if (appVersion !== undefined) {
    await writeDesktopShellVersionMetadata(destinationDir, appVersion);
  }
}

/**
 * Copies lightweight Electron desktop-shell JS/UI/icon assets directly from the
 * repository `apps/desktop-shell/` directory into a target destination.
 */
export async function stageDesktopShellFromCheckout({
  repositoryRoot,
  destinationDir,
  includeRuntimeInstaller = false,
  appVersion,
}) {
  const shellRoot = path.join(repositoryRoot, "apps", "desktop-shell");
  const distRoot = path.join(shellRoot, "dist");
  await mkdir(path.join(destinationDir, "preload"), { recursive: true });
  await mkdir(path.join(destinationDir, "icons"), { recursive: true });

  const requiredCopies = [
    [
      path.join(distRoot, "main", "main.cjs"),
      path.join(destinationDir, "main.cjs"),
      "desktop-shell main.cjs",
    ],
    [
      path.join(distRoot, "preload", "main-preload.cjs"),
      path.join(destinationDir, "preload", "main-preload.cjs"),
      "desktop-shell main-preload.cjs",
    ],
    [
      path.join(distRoot, "preload", "extension-window-preload.cjs"),
      path.join(destinationDir, "preload", "extension-window-preload.cjs"),
      "desktop-shell extension-window-preload.cjs",
    ],
  ];
  if (includeRuntimeInstaller) {
    requiredCopies.push([
      path.join(shellRoot, "runtime-installer.mjs"),
      path.join(destinationDir, "runtime-installer.mjs"),
      "desktop-shell runtime-installer.mjs",
    ]);
  }
  for (const [source, destination, label] of requiredCopies) {
    await requireRegularFile(source, label);
    await copyFile(source, destination);
  }

  await copyTreeStrict(
    path.join(shellRoot, "ui"),
    path.join(destinationDir, "ui"),
    "desktop-shell ui",
  );
  for (const iconFile of DESKTOP_SHELL_ICON_FILES) {
    const sourceIcon = path.join(shellRoot, "icons", iconFile);
    await requireRegularFile(sourceIcon, `desktop-shell icon ${iconFile}`);
    await copyFile(sourceIcon, path.join(destinationDir, "icons", iconFile));
  }
  await writeDesktopShellVersionMetadata(destinationDir, appVersion);
}

/**
 * Stage prebuilt `app/**`, target-specific `koffi`/`node-pty` native files, and notices
 * from a `build-shared-js.mjs` output directory into an installer payload or npm package root.
 */
export async function stageSharedJs({
  sharedJsRoot,
  destinationRoot,
  target,
  distribution,
  version,
}) {
  if (distribution !== "installer" && distribution !== "npm") {
    throw new Error(`unsupported shared JS distribution: ${distribution}`);
  }
  const resolvedRoot = path.resolve(sharedJsRoot);
  const manifest = await readSharedJsManifest(resolvedRoot);
  if (version && manifest.version !== version) {
    throw new Error(
      `shared JS bundle at '${resolvedRoot}' was built for version '${manifest.version}', expected '${version}'`,
    );
  }
  if (!manifest.targets.includes(target.id)) {
    throw new Error(
      `shared JS bundle at '${resolvedRoot}' does not include target '${target.id}' (available: ${manifest.targets.join(", ")})`,
    );
  }

  const platformKey = targetPlatformKey(target);
  await copyTreeStrict(
    path.join(resolvedRoot, "app"),
    path.join(destinationRoot, "app"),
    "shared JS app directory",
  );

  const resolvedVersion = version ?? manifest.version;
  const sharedDesktopShell = path.join(resolvedRoot, "desktop-shell");
  if (distribution === "npm" && target.hostPlatform !== "linux" && existsSync(sharedDesktopShell)) {
    await stageDesktopShellAssets({
      sourceDir: sharedDesktopShell,
      destinationDir: path.join(destinationRoot, ...ELECTRON_RUNTIME_APP_DIR_RELATIVE.split("/")),
      includeRuntimeInstaller: true,
      appVersion: resolvedVersion,
    });
  }

  const platformNodeModules = path.join(resolvedRoot, "platform-deps", platformKey, "node_modules");
  const destinationWebNodeModules = path.join(
    destinationRoot,
    "app",
    "web-modules",
    "node_modules",
  );
  await copyTreeStrict(
    path.join(platformNodeModules, "@koromix", `koffi-${platformKey}`),
    path.join(destinationWebNodeModules, "@koromix", `koffi-${platformKey}`),
    `shared JS Koffi binding (${platformKey})`,
  );
  await copyTreeStrict(
    path.join(platformNodeModules, "node-pty", "prebuilds", platformKey),
    path.join(destinationWebNodeModules, "node-pty", "prebuilds", platformKey),
    `shared JS node-pty prebuild (${platformKey})`,
  );
  await ensureDarwinSpawnHelperExecutable(destinationRoot, target);

  const noticesSource = path.join(resolvedRoot, "notices", distribution);
  await copyTreeStrict(
    path.join(noticesSource, "licenses"),
    path.join(destinationRoot, "licenses"),
    `shared JS ${distribution} licenses`,
  );
  const noticeFile = path.join(noticesSource, "THIRD_PARTY_NOTICES.txt");
  await requireRegularFile(noticeFile, `shared JS ${distribution} THIRD_PARTY_NOTICES.txt`);
  await copyFile(noticeFile, path.join(destinationRoot, "THIRD_PARTY_NOTICES.txt"));

  await writeDistributionMetadata(
    path.join(destinationRoot, "app", "codexhost-distribution.json"),
    {
      version,
      distribution,
      target: target.id,
    },
  );

  return manifest;
}

/**
 * Reuse `app/**` from an already-built installer payload for npm packaging without
 * rebuilding Vite or esbuild bundles, rewriting only `app/codexhost-distribution.json`.
 */
export async function stageAppFromPayload({
  payloadRoot,
  destinationRoot,
  target,
  distribution,
  version,
}) {
  const resolvedPayload = path.resolve(payloadRoot);
  const sourceApp = path.join(resolvedPayload, "app");
  const platformKey = targetPlatformKey(target);

  await requireRegularFile(
    path.join(sourceApp, "host-runtime.mjs"),
    "reused payload host-runtime.mjs",
  );
  await requireRegularFile(path.join(sourceApp, "web-server.mjs"), "reused payload web-server.mjs");
  await requireRegularFile(
    path.join(
      sourceApp,
      "web-modules",
      "node_modules",
      "@koromix",
      `koffi-${platformKey}`,
      "package.json",
    ),
    `reused payload Koffi binding (${platformKey})`,
  );
  await requireRegularFile(
    path.join(
      sourceApp,
      "web-modules",
      "node_modules",
      "node-pty",
      "prebuilds",
      platformKey,
      target.hostPlatform === "win32" ? "conpty.node" : "pty.node",
    ),
    `reused payload node-pty prebuild (${platformKey})`,
  );

  await copyTreeStrict(sourceApp, path.join(destinationRoot, "app"), "reused payload app", {
    skipRelative: (relative) => relative === "codexhost-distribution.json",
  });
  await ensureDarwinSpawnHelperExecutable(destinationRoot, target);
  await writeDistributionMetadata(
    path.join(destinationRoot, "app", "codexhost-distribution.json"),
    {
      version,
      distribution,
      target: target.id,
    },
  );
}
