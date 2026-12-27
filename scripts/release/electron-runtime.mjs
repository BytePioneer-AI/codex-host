/**
 * Pure `node:*` metadata and manifest helpers for the prebuilt CodexHost Electron
 * desktop shell runtime skeletons and lightweight desktop-shell JS assets.
 */
import { createHash } from "node:crypto";
import { createReadStream, readFileSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import path from "node:path";

export const ELECTRON_RUNTIME_CONFIG_PATH = path.resolve(
  import.meta.dirname,
  "electron-runtime-config.json",
);
export const ELECTRON_RUNTIME_SCHEMA_VERSION = 1;
export const ELECTRON_RUNTIME_TAG_PREFIX = "electron-runtime-";
export const ELECTRON_RUNTIME_MANIFEST_RELATIVE = "app/desktop-shell-runtime.json";
export const ELECTRON_RUNTIME_APP_DIR_RELATIVE = "app/desktop-shell";
export const DESKTOP_SHELL_VERSION_FILE = "shell-version.json";
export const ELECTRON_RUNTIME_ALLOW_UNPINNED_ENV = "CODEXHOST_ALLOW_UNPINNED_ELECTRON_RUNTIME";
export const WINDOWS_SHELL_DIR_RELATIVE = "libexec/codexhost-shell";
export const WINDOWS_SHELL_EXECUTABLE_RELATIVE = `${WINDOWS_SHELL_DIR_RELATIVE}/codexhost-shell.exe`;

export const SUPPORTED_ELECTRON_RUNTIME_TARGETS = Object.freeze([
  "darwin-arm64",
  "darwin-x64",
  "win32-x64",
  "win32-arm64",
]);

export const DESKTOP_SHELL_ICON_FILES = Object.freeze([
  "AppIcon.icns",
  "dock-otter-midnight.png",
  "dock-otter-wave.png",
  "dock-otter-white.png",
  "dock.png",
  "icon.ico",
  "otter-midnight.ico",
  "otter-wave.ico",
  "otter-white.ico",
  "status-marks.ttf",
  "tray-macos.png",
  "tray-otter-midnight.png",
  "tray-otter-wave.png",
  "tray-otter-white.png",
  "tray.png",
]);

export const DESKTOP_SHELL_REQUIRED_APP_PATHS = Object.freeze([
  `${ELECTRON_RUNTIME_APP_DIR_RELATIVE}/main.cjs`,
  `${ELECTRON_RUNTIME_APP_DIR_RELATIVE}/${DESKTOP_SHELL_VERSION_FILE}`,
  `${ELECTRON_RUNTIME_APP_DIR_RELATIVE}/preload/main-preload.cjs`,
  `${ELECTRON_RUNTIME_APP_DIR_RELATIVE}/preload/extension-window-preload.cjs`,
  `${ELECTRON_RUNTIME_APP_DIR_RELATIVE}/runtime-installer.mjs`,
  `${ELECTRON_RUNTIME_APP_DIR_RELATIVE}/ui/loading.html`,
  `${ELECTRON_RUNTIME_APP_DIR_RELATIVE}/ui/onboarding.html`,
  `${ELECTRON_RUNTIME_APP_DIR_RELATIVE}/icons/tray.png`,
  `${ELECTRON_RUNTIME_APP_DIR_RELATIVE}/icons/tray-macos.png`,
  `${ELECTRON_RUNTIME_APP_DIR_RELATIVE}/icons/icon.ico`,
]);

export const ELECTRON_FUSES_CONFIG = Object.freeze({
  RunAsNode: false,
  EnableNodeOptionsEnvironmentVariable: false,
  EnableNodeCliInspectArguments: false,
  OnlyLoadAppFromAsar: false,
});

const RELEASE_TARGET_TO_RUNTIME_KEY = Object.freeze({
  "macos-arm64": "darwin-arm64",
  "macos-x64": "darwin-x64",
  "windows-x64": "win32-x64",
  "windows-arm64": "win32-arm64",
});

const SUPPORTED_LOCALE_CODES = new Set([
  "en",
  "en-us",
  "en-gb",
  "zh-cn",
  "zh-tw",
  "zh-hans",
  "zh-hant",
  "zh-hk",
]);

const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/iu;
const PATH_TOKEN_PATTERN = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,63}$/u;
const PLACEHOLDER_SHA256 = "0".repeat(64);

let cachedConfig = null;

export function loadElectronRuntimeConfig(configPath = ELECTRON_RUNTIME_CONFIG_PATH) {
  if (configPath === ELECTRON_RUNTIME_CONFIG_PATH && cachedConfig !== null) {
    return cachedConfig;
  }
  const parsed = JSON.parse(readFileSync(configPath, "utf8"));
  if (
    !parsed ||
    typeof parsed !== "object" ||
    parsed.schemaVersion !== ELECTRON_RUNTIME_SCHEMA_VERSION ||
    typeof parsed.runtimeVersion !== "string" ||
    typeof parsed.electronVersion !== "string" ||
    !parsed.targets ||
    typeof parsed.targets !== "object"
  ) {
    throw new Error(`invalid Electron runtime configuration: ${configPath}`);
  }
  if (configPath === ELECTRON_RUNTIME_CONFIG_PATH) {
    cachedConfig = parsed;
  }
  return parsed;
}

export function isElectronRuntimeTag(tagName) {
  return (
    typeof tagName === "string" &&
    tagName.trim().toLowerCase().startsWith(ELECTRON_RUNTIME_TAG_PREFIX)
  );
}

export function isElectronRuntimeR2Prefix(prefix) {
  if (typeof prefix !== "string") return false;
  const normalized = prefix.trim().replace(/^\/+/u, "").toLowerCase();
  if (
    normalized === "releases/electron-runtime" ||
    normalized.startsWith("releases/electron-runtime/")
  ) {
    return true;
  }
  const segments = normalized.split("/").filter(Boolean);
  return segments.some(
    (segment) => segment === "electron-runtime" || segment.startsWith(ELECTRON_RUNTIME_TAG_PREFIX),
  );
}

export function electronRuntimeTag(runtimeVersion, { config = loadElectronRuntimeConfig() } = {}) {
  const prefix = config.releaseTagPrefix || "electron-runtime-v";
  return `${prefix}${runtimeVersion}`;
}

export function electronRuntimeTargetKey(targetOrKey) {
  if (!targetOrKey) return null;
  if (typeof targetOrKey === "string") {
    if (SUPPORTED_ELECTRON_RUNTIME_TARGETS.includes(targetOrKey)) return targetOrKey;
    return RELEASE_TARGET_TO_RUNTIME_KEY[targetOrKey] ?? null;
  }
  if (typeof targetOrKey === "object") {
    if (typeof targetOrKey.id === "string") {
      return electronRuntimeTargetKey(targetOrKey.id);
    }
    if (
      typeof targetOrKey.hostPlatform === "string" &&
      typeof targetOrKey.installerArchitecture === "string"
    ) {
      return electronRuntimeTargetKey(
        `${targetOrKey.hostPlatform}-${targetOrKey.installerArchitecture}`,
      );
    }
  }
  return null;
}

export function requireElectronRuntimeTarget(targetOrKey, config = loadElectronRuntimeConfig()) {
  const key = electronRuntimeTargetKey(targetOrKey);
  if (!key || !Object.hasOwn(config.targets, key)) {
    throw new Error(
      `unsupported Electron runtime target '${String(targetOrKey?.id ?? targetOrKey)}'; expected one of: ${SUPPORTED_ELECTRON_RUNTIME_TARGETS.join(", ")}`,
    );
  }
  return { key, ...config.targets[key] };
}

/**
 * Pure locale filter for Chromium `.pak` and macOS `.lproj` directories.
 * Keeps English and Chinese variants supported by CodexHost; prunes all other Chromium locales.
 */
export function shouldKeepChromiumLocale(entryName) {
  if (typeof entryName !== "string") return false;
  const base = path.basename(entryName).trim();
  const stripped = base.replace(/\.(?:pak|lproj)$/iu, "");
  if (!stripped) return false;
  const normalized = stripped.replaceAll("_", "-").toLowerCase();
  return SUPPORTED_LOCALE_CODES.has(normalized);
}

/** Parses an official Electron `SHASUMS256.txt` document into a `Map<filename, sha256>`. */
export function parseElectronShasums256(content) {
  const checksums = new Map();
  for (const rawLine of String(content ?? "").split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (!line) continue;
    const match = /^([0-9a-fA-F]{64})\s+\*?(.+)$/u.exec(line);
    if (!match) continue;
    const digest = match[1].toLowerCase();
    const filename = path.basename(match[2].trim());
    checksums.set(filename, digest);
  }
  return checksums;
}

export function buildElectronRuntimeMirrors({
  runtimeVersion,
  assetName,
  config = loadElectronRuntimeConfig(),
}) {
  const tag = electronRuntimeTag(runtimeVersion, { config });
  const githubRepo = config.githubRepo || "BytePioneer-AI/codex-host";
  const cnbRepo = config.cnbRepo || githubRepo;
  const r2Origin = String(config.r2Origin || "https://dl.chost.dev").replace(/\/+$/u, "");
  const r2Prefix = String(config.r2Prefix || "releases/electron-runtime")
    .replace(/^\/+/u, "")
    .replace(/\/+$/u, "");
  return {
    cnb: `https://cnb.cool/${cnbRepo}/-/releases/download/${tag}/${assetName}`,
    r2: `${r2Origin}/${r2Prefix}/${runtimeVersion}/${assetName}`,
    github: `https://github.com/${githubRepo}/releases/download/${tag}/${assetName}`,
  };
}

function isSafeRelativePosixPath(value) {
  if (typeof value !== "string" || value.length === 0 || value.includes("\\")) return false;
  if (path.posix.isAbsolute(value) || path.win32.isAbsolute(value)) return false;
  return value.split("/").every((segment) => segment !== "" && segment !== "." && segment !== "..");
}

export function validateDesktopShellRuntimeManifest(manifest, expectedTargetKey = null) {
  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) {
    throw new Error("desktop-shell-runtime.json must be a JSON object");
  }
  if (manifest.schemaVersion !== ELECTRON_RUNTIME_SCHEMA_VERSION) {
    throw new Error(
      `desktop-shell-runtime.json has invalid schemaVersion: ${String(manifest.schemaVersion)}`,
    );
  }
  for (const field of ["runtimeVersion", "target"]) {
    if (typeof manifest[field] !== "string" || !PATH_TOKEN_PATTERN.test(manifest[field])) {
      throw new Error(`desktop-shell-runtime.json has invalid ${field}`);
    }
  }
  if (expectedTargetKey && manifest.target !== expectedTargetKey) {
    throw new Error(
      `desktop-shell-runtime.json target mismatch: expected '${expectedTargetKey}', got '${manifest.target}'`,
    );
  }
  if (typeof manifest.electronVersion !== "string" || manifest.electronVersion.trim() === "") {
    throw new Error("desktop-shell-runtime.json has invalid electronVersion");
  }
  if (
    typeof manifest.assetName !== "string" ||
    manifest.assetName.trim() === "" ||
    manifest.assetName.includes("/") ||
    manifest.assetName.includes("\\")
  ) {
    throw new Error("desktop-shell-runtime.json has invalid assetName");
  }
  if (manifest.archiveFormat !== "tar.gz" && manifest.archiveFormat !== "zip") {
    throw new Error(
      `desktop-shell-runtime.json has invalid archiveFormat: ${manifest.archiveFormat}`,
    );
  }
  if (!isSafeRelativePosixPath(manifest.executableRelativePath)) {
    throw new Error("desktop-shell-runtime.json has invalid executableRelativePath");
  }
  if (!Number.isSafeInteger(manifest.size) || manifest.size <= 0) {
    throw new Error("desktop-shell-runtime.json has invalid size");
  }
  if (typeof manifest.sha256 !== "string" || !SHA256_HEX_PATTERN.test(manifest.sha256)) {
    throw new Error("desktop-shell-runtime.json has invalid sha256");
  }
  if (
    !manifest.mirrors ||
    typeof manifest.mirrors !== "object" ||
    Array.isArray(manifest.mirrors)
  ) {
    throw new Error("desktop-shell-runtime.json has invalid mirrors");
  }
  if (
    typeof manifest.mirrors.github !== "string" ||
    !manifest.mirrors.github.startsWith("https://")
  ) {
    throw new Error("desktop-shell-runtime.json mirrors.github must be an https:// URL");
  }
  for (const mirrorKey of ["cnb", "r2"]) {
    const value = manifest.mirrors[mirrorKey];
    if (value !== undefined && (typeof value !== "string" || !value.startsWith("https://"))) {
      throw new Error(`desktop-shell-runtime.json mirrors.${mirrorKey} must be an https:// URL`);
    }
  }
  return { ...manifest, sha256: manifest.sha256.toLowerCase() };
}

export function buildDesktopShellRuntimeManifest(
  targetOrKey,
  {
    config = loadElectronRuntimeConfig(),
    runtimeVersion,
    electronVersion,
    assetName,
    size,
    sha256,
    mirrors,
    requireIntegrity = false,
  } = {},
) {
  const entry = requireElectronRuntimeTarget(targetOrKey, config);
  const resolvedRuntimeVersion = runtimeVersion || config.runtimeVersion;
  const resolvedElectronVersion = electronVersion || config.electronVersion;
  const resolvedAssetName =
    assetName ||
    (resolvedRuntimeVersion === config.runtimeVersion
      ? entry.assetName
      : `codexhost-electron-runtime-${resolvedRuntimeVersion}-${entry.key}.${entry.archiveFormat}`);

  const rawSize = size ?? entry.size;
  const rawSha256 = sha256 ?? entry.sha256;
  const hasRealIntegrity =
    Number.isSafeInteger(rawSize) &&
    rawSize > 0 &&
    typeof rawSha256 === "string" &&
    SHA256_HEX_PATTERN.test(rawSha256) &&
    rawSha256.toLowerCase() !== PLACEHOLDER_SHA256;

  if (!hasRealIntegrity && requireIntegrity) {
    throw new Error(
      `Electron runtime integrity (size & sha256) is required for '${entry.key}'; ` +
        "supply --electron-runtime-manifest or lock published integrity values in scripts/release/electron-runtime-config.json",
    );
  }

  const resolvedSize = Number.isSafeInteger(rawSize) && rawSize > 0 ? rawSize : 1;
  const resolvedSha256 =
    typeof rawSha256 === "string" && SHA256_HEX_PATTERN.test(rawSha256)
      ? rawSha256.toLowerCase()
      : PLACEHOLDER_SHA256;

  const manifest = {
    schemaVersion: ELECTRON_RUNTIME_SCHEMA_VERSION,
    runtimeVersion: resolvedRuntimeVersion,
    electronVersion: resolvedElectronVersion,
    target: entry.key,
    assetName: resolvedAssetName,
    archiveFormat: entry.archiveFormat,
    executableRelativePath: entry.executableRelativePath,
    size: resolvedSize,
    sha256: resolvedSha256,
    mirrors:
      mirrors ??
      buildElectronRuntimeMirrors({
        runtimeVersion: resolvedRuntimeVersion,
        assetName: resolvedAssetName,
        config,
      }),
  };

  return validateDesktopShellRuntimeManifest(manifest, entry.key);
}

/**
 * Inspects the pinned `sha256` and `size` for a target in `electron-runtime-config.json`.
 * Rejects partially pinned or malformed entries so formal releases cannot silently accept broken locks.
 */
export function getPinnedElectronRuntimeIntegrity(
  targetOrKey,
  { config = loadElectronRuntimeConfig() } = {},
) {
  const entry = requireElectronRuntimeTarget(targetOrKey, config);
  const rawSha256 = typeof entry.sha256 === "string" ? entry.sha256.trim() : "";
  const rawSize = entry.size;
  const hasSha256 = rawSha256.length > 0;
  const hasSize = Number.isSafeInteger(rawSize) && rawSize > 0;

  if (!hasSha256 && (!rawSize || rawSize === 0)) {
    return {
      pinned: false,
      target: entry.key,
      runtimeVersion: config.runtimeVersion,
      assetName: entry.assetName,
      size: 0,
      sha256: "",
    };
  }

  if (
    !hasSha256 ||
    !hasSize ||
    !SHA256_HEX_PATTERN.test(rawSha256) ||
    rawSha256.toLowerCase() === PLACEHOLDER_SHA256
  ) {
    throw new Error(
      `electron-runtime-config.json has malformed or partially pinned integrity for '${entry.key}' (size=${String(rawSize)}, sha256=${JSON.stringify(rawSha256)})`,
    );
  }

  return {
    pinned: true,
    target: entry.key,
    runtimeVersion: config.runtimeVersion,
    assetName: entry.assetName,
    size: rawSize,
    sha256: rawSha256.toLowerCase(),
  };
}

/**
 * Validates a runtime manifest and cross-checks it against `electron-runtime-config.json`.
 * - When the config pins `sha256` and `size`, exact equality with `runtimeVersion`, `assetName`,
 *   `size`, and `sha256` is always enforced.
 * - When the config is unpinned (`sha256 === ""` / `size === 0`), `requirePinned: true` rejects
 *   unless explicitly opted in via `allowUnpinned` / `CODEXHOST_ALLOW_UNPINNED_ELECTRON_RUNTIME=1`.
 */
export function verifyElectronRuntimeAgainstPinnedConfig(
  manifest,
  targetOrKey,
  {
    config = loadElectronRuntimeConfig(),
    requirePinned = false,
    allowUnpinned = process.env[ELECTRON_RUNTIME_ALLOW_UNPINNED_ENV] === "1",
  } = {},
) {
  const entry = requireElectronRuntimeTarget(targetOrKey, config);
  const validated = validateDesktopShellRuntimeManifest(manifest, entry.key);
  const pinned = getPinnedElectronRuntimeIntegrity(entry.key, { config });

  if (pinned.pinned) {
    if (validated.runtimeVersion !== pinned.runtimeVersion) {
      throw new Error(
        `Electron runtime version mismatch for '${entry.key}': config pins '${pinned.runtimeVersion}', manifest has '${validated.runtimeVersion}'`,
      );
    }
    if (validated.assetName !== pinned.assetName) {
      throw new Error(
        `Electron runtime assetName mismatch for '${entry.key}': config pins '${pinned.assetName}', manifest has '${validated.assetName}'`,
      );
    }
    if (validated.size !== pinned.size) {
      throw new Error(
        `Electron runtime size mismatch for '${entry.key}': config pins ${pinned.size}, manifest has ${validated.size}`,
      );
    }
    if (validated.sha256 !== pinned.sha256) {
      throw new Error(
        `Electron runtime sha256 mismatch for '${entry.key}': config pins ${pinned.sha256}, manifest has ${validated.sha256}`,
      );
    }
    return { manifest: validated, pinned };
  }

  if (requirePinned && !allowUnpinned) {
    throw new Error(
      `Electron runtime integrity for '${entry.key}' is not pinned in scripts/release/electron-runtime-config.json (sha256 is empty). ` +
        `Publish the skeleton with build-electron-runtime.yml and lock sha256/size in electron-runtime-config.json, ` +
        `or set ${ELECTRON_RUNTIME_ALLOW_UNPINNED_ENV}=1 for bootstrap/local testing.`,
    );
  }

  return { manifest: validated, pinned };
}

async function computeFileSha256(filePath) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(filePath)) {
    hash.update(chunk);
  }
  return hash.digest("hex");
}

async function verifyArchiveMatchesManifest(archivePath, manifest) {
  const resolvedArchive = path.resolve(archivePath);
  const archiveStats = await stat(resolvedArchive);
  const actualSha256 = await computeFileSha256(resolvedArchive);
  if (archiveStats.size !== manifest.size) {
    throw new Error(
      `Electron runtime archive size mismatch for '${manifest.target}': manifest expects ${manifest.size}, archive has ${archiveStats.size}`,
    );
  }
  if (actualSha256 !== manifest.sha256) {
    throw new Error(
      `Electron runtime archive sha256 mismatch for '${manifest.target}': manifest expects ${manifest.sha256}, archive has ${actualSha256}`,
    );
  }
  return { size: archiveStats.size, sha256: actualSha256 };
}

/**
 * Self-verifies a newly built Electron runtime skeleton archive against its
 * accompanying manifest before publishing a revision. Checks manifest structure,
 * target metadata, expected versions, and real archive size/sha256 without
 * comparing against previously pinned digests in `electron-runtime-config.json`.
 */
export async function verifyBuiltElectronRuntimeArchive(options) {
  const {
    manifestPath,
    archivePath,
    targetOrKey,
    expectedRuntimeVersion,
    expectedElectronVersion,
    config = loadElectronRuntimeConfig(),
  } = options;
  const entry = requireElectronRuntimeTarget(targetOrKey, config);
  const rawManifest = JSON.parse(await readFile(path.resolve(manifestPath), "utf8"));
  const manifest = validateDesktopShellRuntimeManifest(rawManifest, entry.key);

  if (Object.hasOwn(options, "expectedRuntimeVersion")) {
    if (typeof expectedRuntimeVersion !== "string" || expectedRuntimeVersion.trim() === "") {
      throw new Error("expectedRuntimeVersion must be a non-empty string");
    }
    if (manifest.runtimeVersion !== expectedRuntimeVersion) {
      throw new Error(
        `Electron runtime version mismatch for '${entry.key}': expected '${expectedRuntimeVersion}', manifest has '${manifest.runtimeVersion}'`,
      );
    }
  }
  if (Object.hasOwn(options, "expectedElectronVersion")) {
    if (typeof expectedElectronVersion !== "string" || expectedElectronVersion.trim() === "") {
      throw new Error("expectedElectronVersion must be a non-empty string");
    }
    if (manifest.electronVersion !== expectedElectronVersion) {
      throw new Error(
        `Electron runtime electronVersion mismatch for '${entry.key}': expected '${expectedElectronVersion}', manifest has '${manifest.electronVersion}'`,
      );
    }
  }
  if (manifest.archiveFormat !== entry.archiveFormat) {
    throw new Error(
      `Electron runtime archiveFormat mismatch for '${entry.key}': expected '${entry.archiveFormat}', manifest has '${manifest.archiveFormat}'`,
    );
  }
  if (manifest.executableRelativePath !== entry.executableRelativePath) {
    throw new Error(
      `Electron runtime executableRelativePath mismatch for '${entry.key}': expected '${entry.executableRelativePath}', manifest has '${manifest.executableRelativePath}'`,
    );
  }
  const expectedAssetName =
    manifest.runtimeVersion === config.runtimeVersion
      ? entry.assetName
      : `codexhost-electron-runtime-${manifest.runtimeVersion}-${entry.key}.${entry.archiveFormat}`;
  if (manifest.assetName !== expectedAssetName) {
    throw new Error(
      `Electron runtime assetName mismatch for '${entry.key}': expected '${expectedAssetName}', manifest has '${manifest.assetName}'`,
    );
  }
  if (manifest.sha256 === PLACEHOLDER_SHA256) {
    throw new Error(`Electron runtime manifest for '${entry.key}' has placeholder sha256`);
  }

  const { size, sha256 } = await verifyArchiveMatchesManifest(archivePath, manifest);
  return { manifest, size, sha256 };
}

/**
 * Verifies a downloaded Electron runtime archive against both its accompanying manifest
 * and (by default) the repository's pinned `electron-runtime-config.json` integrity values.
 */
export async function verifyElectronRuntimeArchive(options) {
  const {
    manifestPath,
    archivePath,
    targetOrKey,
    config = loadElectronRuntimeConfig(),
    checkPinnedConfig = true,
    expectedRuntimeVersion,
    expectedElectronVersion,
    requirePinned = false,
    allowUnpinned = process.env[ELECTRON_RUNTIME_ALLOW_UNPINNED_ENV] === "1",
  } = options;

  if (!checkPinnedConfig) {
    const builtOptions = { manifestPath, archivePath, targetOrKey, config };
    if (Object.hasOwn(options, "expectedRuntimeVersion")) {
      builtOptions.expectedRuntimeVersion = expectedRuntimeVersion;
    }
    if (Object.hasOwn(options, "expectedElectronVersion")) {
      builtOptions.expectedElectronVersion = expectedElectronVersion;
    }
    return verifyBuiltElectronRuntimeArchive(builtOptions);
  }

  const rawManifest = JSON.parse(await readFile(path.resolve(manifestPath), "utf8"));
  const { manifest, pinned } = verifyElectronRuntimeAgainstPinnedConfig(rawManifest, targetOrKey, {
    config,
    requirePinned,
    allowUnpinned,
  });

  if (Object.hasOwn(options, "expectedRuntimeVersion")) {
    if (typeof expectedRuntimeVersion !== "string" || expectedRuntimeVersion.trim() === "") {
      throw new Error("expectedRuntimeVersion must be a non-empty string");
    }
    if (manifest.runtimeVersion !== expectedRuntimeVersion) {
      throw new Error(
        `Electron runtime version mismatch for '${manifest.target}': expected '${expectedRuntimeVersion}', manifest has '${manifest.runtimeVersion}'`,
      );
    }
  }

  const { size, sha256 } = await verifyArchiveMatchesManifest(archivePath, manifest);
  return { manifest, pinned, size, sha256 };
}

/**
 * Formats a copy-pasteable JSON snippet for locking published `size` and `sha256`
 * back into `scripts/release/electron-runtime-config.json`.
 */
export function formatElectronRuntimeConfigPinSnippet(
  manifests,
  { config = loadElectronRuntimeConfig() } = {},
) {
  const list = Array.isArray(manifests) ? manifests : [manifests];
  const targets = {};
  for (const manifest of list) {
    const validated = validateDesktopShellRuntimeManifest(manifest);
    const entry = requireElectronRuntimeTarget(validated.target, config);
    targets[validated.target] = {
      releaseTargetId: entry.releaseTargetId,
      electronZip:
        validated.electronVersion === config.electronVersion
          ? entry.electronZip
          : `electron-v${validated.electronVersion}-${validated.target}.zip`,
      assetName: validated.assetName,
      archiveFormat: validated.archiveFormat,
      bundleRoot: entry.bundleRoot,
      executableRelativePath: validated.executableRelativePath,
      size: validated.size,
      sha256: validated.sha256,
    };
  }
  const runtimeVersion = list[0]?.runtimeVersion ?? config.runtimeVersion;
  const electronVersion = list[0]?.electronVersion ?? config.electronVersion;
  return `${JSON.stringify({ runtimeVersion, electronVersion, targets }, null, 2)}\n`;
}

/** Allowlist check for lightweight desktop-shell JS/UI/icon resources inside npm packages. */
export function isDesktopShellAppResource(relative, target) {
  if (target?.hostPlatform === "linux") return false;
  if (relative === ELECTRON_RUNTIME_MANIFEST_RELATIVE) return true;
  if (!relative.startsWith(`${ELECTRON_RUNTIME_APP_DIR_RELATIVE}/`)) return false;
  if (DESKTOP_SHELL_REQUIRED_APP_PATHS.includes(relative)) return true;
  if (relative.startsWith(`${ELECTRON_RUNTIME_APP_DIR_RELATIVE}/ui/`)) return true;
  if (relative.startsWith(`${ELECTRON_RUNTIME_APP_DIR_RELATIVE}/icons/`)) {
    const iconName = relative.slice(`${ELECTRON_RUNTIME_APP_DIR_RELATIVE}/icons/`.length);
    return DESKTOP_SHELL_ICON_FILES.includes(iconName);
  }
  return false;
}

/** Allowlist check for desktop-shell skeleton + embedded JS shell inside graphic installer payloads. */
export function isInstallerDesktopShellPath(relative, target) {
  if (target?.hostPlatform === "darwin") {
    return relative.startsWith("libexec/CodexHost.app/");
  }
  if (target?.hostPlatform === "win32") {
    return relative.startsWith(`${WINDOWS_SHELL_DIR_RELATIVE}/`);
  }
  return false;
}

/** Rejects binary Electron or native desktop-shell artifacts from ever entering npm packages. */
export function isForbiddenNpmDesktopBinary(relative) {
  const normalized = relative.replaceAll("\\", "/");
  if (normalized === "libexec/CodexHost.app" || normalized.startsWith("libexec/CodexHost.app/")) {
    return true;
  }
  if (
    normalized === WINDOWS_SHELL_DIR_RELATIVE ||
    normalized.startsWith(`${WINDOWS_SHELL_DIR_RELATIVE}/`) ||
    normalized === "libexec/codexhost-shell" ||
    normalized === "libexec/codexhost-shell.exe"
  ) {
    return true;
  }
  if (
    /(?:^|\/)(?:Electron(?:\.app)?|Electron Framework\.framework|codexhost_macos_bridge\.node)(?:\/|$)/u.test(
      normalized,
    )
  ) {
    return true;
  }
  if (/\.(?:asar|pak)$/iu.test(normalized)) {
    return true;
  }
  return false;
}
