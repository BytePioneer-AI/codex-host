import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, readdirSync } from "node:fs";
import { chmod, copyFile, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";

export const MACOS_SHELL_APP_RELATIVE = "libexec/CodexHost.app";
export const MACOS_SHELL_EXECUTABLE_PATH = `${MACOS_SHELL_APP_RELATIVE}/Contents/MacOS/CodexHost`;
export const MACOS_SHELL_SIGNATURE_PATH = `${MACOS_SHELL_APP_RELATIVE}/Contents/_CodeSignature/CodeResources`;
export const MACOS_SHELL_BUNDLE_PATHS = Object.freeze([
  `${MACOS_SHELL_APP_RELATIVE}/Contents/Info.plist`,
  MACOS_SHELL_EXECUTABLE_PATH,
  `${MACOS_SHELL_APP_RELATIVE}/Contents/PkgInfo`,
  `${MACOS_SHELL_APP_RELATIVE}/Contents/Resources/AppIcon.icns`,
  `${MACOS_SHELL_APP_RELATIVE}/Contents/Resources/app/bootstrap.cjs`,
  `${MACOS_SHELL_APP_RELATIVE}/Contents/Resources/app/shell/main.cjs`,
  `${MACOS_SHELL_APP_RELATIVE}/Contents/Resources/app/shell/shell-version.json`,
  `${MACOS_SHELL_APP_RELATIVE}/Contents/Resources/app/shell/preload/main-preload.cjs`,
  `${MACOS_SHELL_APP_RELATIVE}/Contents/Resources/app/shell/preload/extension-window-preload.cjs`,
  MACOS_SHELL_SIGNATURE_PATH,
]);

export const MACOS_APP_ENTITLEMENTS_PATH = path.resolve(
  import.meta.dirname,
  "macos",
  "entitlements-app.plist",
);
export const MACOS_ELECTRON_ENTITLEMENTS_PATH = path.resolve(
  import.meta.dirname,
  "macos",
  "entitlements-electron.plist",
);
export const MACOS_ELECTRON_HELPER_ENTITLEMENTS_PATH = path.resolve(
  import.meta.dirname,
  "macos",
  "entitlements-electron-helper.plist",
);
export const MACOS_LIVE_ACTIVITY_ENTITLEMENTS_PATH = path.resolve(
  import.meta.dirname,
  "macos",
  "entitlements-live-activity.plist",
);
export const MACOS_LIVE_ACTIVITY_APPEX_RELATIVE = "Contents/PlugIns/CodexHostLiveActivity.appex";

function escapeXml(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

export function createMacosShellInfoPlist(version) {
  const safeVersion = escapeXml(version);
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "https://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleDisplayName</key>
  <string>CodexHost</string>
  <key>CFBundleAllowMixedLocalizations</key>
  <true/>
  <key>CFBundleLocalizations</key>
  <array>
    <string>ar</string>
    <string>ca</string>
    <string>cs</string>
    <string>da</string>
    <string>de</string>
    <string>el</string>
    <string>en</string>
    <string>en-AU</string>
    <string>en-GB</string>
    <string>es</string>
    <string>es-419</string>
    <string>fi</string>
    <string>fr</string>
    <string>fr-CA</string>
    <string>he</string>
    <string>hi</string>
    <string>hr</string>
    <string>hu</string>
    <string>id</string>
    <string>it</string>
    <string>ja</string>
    <string>ko</string>
    <string>ms</string>
    <string>nl</string>
    <string>no</string>
    <string>pl</string>
    <string>pt</string>
    <string>pt-PT</string>
    <string>ro</string>
    <string>ru</string>
    <string>sk</string>
    <string>sl</string>
    <string>sv</string>
    <string>th</string>
    <string>tr</string>
    <string>uk</string>
    <string>vi</string>
    <string>zh-Hans</string>
    <string>zh-Hant</string>
    <string>zh-HK</string>
  </array>
  <key>CFBundleExecutable</key>
  <string>CodexHost</string>
  <key>CFBundleIconFile</key>
  <string>AppIcon.icns</string>
  <key>CFBundleIdentifier</key>
  <string>com.codexhost.shell</string>
  <key>CFBundleInfoDictionaryVersion</key>
  <string>6.0</string>
  <key>CFBundleName</key>
  <string>CodexHost</string>
  <key>CFBundleURLTypes</key>
  <array>
    <dict>
      <key>CFBundleURLName</key>
      <string>com.codexhost.shell.link</string>
      <key>CFBundleURLSchemes</key>
      <array>
        <string>codexhost</string>
      </array>
    </dict>
  </array>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleShortVersionString</key>
  <string>${safeVersion}</string>
  <key>CFBundleVersion</key>
  <string>${safeVersion}</string>
  <key>LSMinimumSystemVersion</key>
  <string>13.0</string>
  <key>LSUIElement</key>
  <true/>
  <key>NSHighResolutionCapable</key>
  <true/>
  <key>NSMicrophoneUsageDescription</key>
  <string>CodexHost uses the microphone for voice input.</string>
  <key>NSSupportsLiveActivities</key>
  <true/>
</dict>
</plist>
`;
}

/**
 * Copies a macOS `.app` bundle using `/usr/bin/ditto` so internal `.framework`
 * relative symbolic links, permissions, and bundle layout remain intact.
 */
export async function copyMacosAppBundle(
  sourceAppPath,
  destinationAppPath,
  { execFile = execFileSync } = {},
) {
  await rm(destinationAppPath, { recursive: true, force: true });
  await mkdir(path.dirname(destinationAppPath), { recursive: true });
  execFile("/usr/bin/ditto", [sourceAppPath, destinationAppPath], { stdio: "pipe" });
}

/**
 * Collects nested signable items inside a macOS Electron `.app` bundle in strict
 * bottom-up order:
 * 1. Native libraries (`.dylib`, `.so`, `.node`, skipping symlinks)
 * 2. Standalone framework helper executables (e.g., `chrome_crashpad_handler`, `ShipIt`)
 * 3. Nested `.framework` bundles (deepest first)
 * 4. Nested `*Helper*.app` bundles
 * 5. Embedded app extensions (`Contents/PlugIns/*.appex`)
 */
export function collectMacosElectronSigningTargets(appPath) {
  const libraries = [];
  const frameworkHelpers = [];
  const frameworks = [];
  const helperApps = [];
  const appExtensions = [];

  if (!existsSync(appPath)) {
    return { libraries, frameworkHelpers, frameworks, helperApps, appExtensions };
  }

  function walk(directory) {
    const entries = readdirSync(directory, { withFileTypes: true }).sort((left, right) =>
      left.name.localeCompare(right.name),
    );
    for (const entry of entries) {
      const fullPath = path.join(directory, entry.name);
      const stats = lstatSync(fullPath);
      if (stats.isSymbolicLink()) continue;
      if (stats.isDirectory()) {
        walk(fullPath);
        if (entry.name.endsWith(".framework")) {
          frameworks.push(fullPath);
        } else if (entry.name.endsWith(".appex")) {
          appExtensions.push(fullPath);
        } else if (
          entry.name.endsWith(".app") &&
          fullPath !== appPath &&
          entry.name.includes("Helper")
        ) {
          helperApps.push(fullPath);
        }
        continue;
      }
      if (!stats.isFile()) continue;
      if (/\.(?:dylib|so|node)$/u.test(entry.name)) {
        libraries.push(fullPath);
        continue;
      }
      const relative = path.relative(appPath, fullPath).split(path.sep).join("/");
      if (
        relative.startsWith("Contents/Frameworks/") &&
        relative.includes(".framework/") &&
        (entry.name === "chrome_crashpad_handler" ||
          entry.name === "ShipIt" ||
          path.basename(path.dirname(fullPath)) === "Helpers")
      ) {
        frameworkHelpers.push(fullPath);
      }
    }
  }

  walk(appPath);
  libraries.sort();
  frameworkHelpers.sort();
  // Deepest nested frameworks first, then deterministic lexicographic order.
  frameworks.sort((left, right) => {
    const depthDiff = right.split(path.sep).length - left.split(path.sep).length;
    return depthDiff !== 0 ? depthDiff : left.localeCompare(right);
  });
  helperApps.sort();
  appExtensions.sort();
  return { libraries, frameworkHelpers, frameworks, helperApps, appExtensions };
}

function normalizeMacosBundleVersion(rawVersion) {
  const trimmed = String(rawVersion ?? "").trim();
  const match = /^(\d+(?:\.\d+){0,2})(?:[-.](\d+))?(?:[^0-9].*)?$/u.exec(trimmed);
  if (!match) {
    throw new Error(`Invalid macOS bundle version: '${trimmed}'`);
  }
  const shortVersion = match[1];
  const bundleVersion = match[2] ? `${shortVersion}.${match[2]}` : shortVersion;
  return { shortVersion, bundleVersion };
}

/**
 * Keeps the embedded Live Activity extension's `Info.plist` version aligned with
 * the packaged `CodexHost.app` product version (using numeric-only Apple bundle versions).
 */
export async function syncMacosLiveActivityExtensionVersion(appPath, version) {
  const plistPath = path.join(
    appPath,
    MACOS_LIVE_ACTIVITY_APPEX_RELATIVE,
    "Contents",
    "Info.plist",
  );
  if (!existsSync(plistPath)) return false;
  const { shortVersion, bundleVersion } = normalizeMacosBundleVersion(version);
  const buffer = await readFile(plistPath);
  if (process.platform === "darwin") {
    for (const [key, value] of [
      ["CFBundleShortVersionString", shortVersion],
      ["CFBundleVersion", bundleVersion],
    ]) {
      execFileSync("/usr/bin/plutil", ["-replace", key, "-string", value, plistPath], {
        stdio: "pipe",
      });
    }
    return true;
  }
  if (buffer.subarray(0, 8).toString("ascii") === "bplist00") {
    throw new Error(`Updating a binary plist requires macOS plutil: ${plistPath}`);
  }
  let plist = buffer.toString("utf8");
  const shortKey = /(<key>CFBundleShortVersionString<\/key>\s*<string>)[^<]*(<\/string>)/u;
  const buildKey = /(<key>CFBundleVersion<\/key>\s*<string>)[^<]*(<\/string>)/u;
  if (!shortKey.test(plist) || !buildKey.test(plist)) {
    throw new Error(
      `Expected CFBundleShortVersionString and CFBundleVersion strings in ${plistPath}`,
    );
  }
  plist = plist.replace(shortKey, `$1${escapeXml(shortVersion)}$2`);
  plist = plist.replace(buildKey, `$1${escapeXml(bundleVersion)}$2`);
  await writeFile(plistPath, plist, "utf8");
  return true;
}

function codesignLibrary(target, identity, execFile) {
  const args =
    identity === "-"
      ? ["--force", "--sign", "-", target]
      : ["--force", "--timestamp", "--sign", identity, target];
  execFile("/usr/bin/codesign", args, { stdio: "pipe" });
}

function codesignExecutable(
  target,
  identity,
  entitlementsPath,
  execFile,
  { applyEntitlementsWhenAdHoc = false } = {},
) {
  if (identity === "-") {
    const args = ["--force"];
    if (applyEntitlementsWhenAdHoc && entitlementsPath) {
      args.push("--entitlements", entitlementsPath);
    }
    args.push("--sign", "-", target);
    execFile("/usr/bin/codesign", args, { stdio: "pipe" });
    return;
  }
  const args = ["--force", "--options", "runtime", "--timestamp"];
  if (entitlementsPath) {
    args.push("--entitlements", entitlementsPath);
  }
  args.push("--sign", identity, target);
  execFile("/usr/bin/codesign", args, { stdio: "pipe" });
}

/**
 * Performs strict bottom-up macOS deep code signing on `CodexHost.app`:
 * `.dylib`/`.so`/`.node` -> framework helpers -> `.framework` -> `*Helper*.app` -> `*.appex` -> `CodexHost.app`
 * followed by `codesign --verify --deep --strict`.
 */
export function signMacosShellBundle(
  appPath,
  {
    signIdentity,
    execFile = execFileSync,
    mainEntitlements = MACOS_ELECTRON_ENTITLEMENTS_PATH,
    helperEntitlements = MACOS_ELECTRON_HELPER_ENTITLEMENTS_PATH,
    liveActivityEntitlements = MACOS_LIVE_ACTIVITY_ENTITLEMENTS_PATH,
  } = {},
) {
  const identity = signIdentity ?? (process.env.CODEXHOST_MACOS_SIGN_IDENTITY || "-");
  const { libraries, frameworkHelpers, frameworks, helperApps, appExtensions } =
    collectMacosElectronSigningTargets(appPath);

  for (const library of libraries) {
    codesignLibrary(library, identity, execFile);
  }
  for (const helperBin of frameworkHelpers) {
    codesignExecutable(helperBin, identity, helperEntitlements, execFile);
  }
  for (const framework of frameworks) {
    codesignLibrary(framework, identity, execFile);
  }
  for (const helperApp of helperApps) {
    codesignExecutable(helperApp, identity, helperEntitlements, execFile);
  }
  for (const extension of appExtensions) {
    codesignExecutable(extension, identity, liveActivityEntitlements, execFile, {
      applyEntitlementsWhenAdHoc: true,
    });
  }

  // Bind Info.plist (CFBundleIdentifier = com.codexhost.shell) and seal bundle resources so
  // macOS usernotificationsd matches the signing identifier instead of the linker-signed binary name.
  if (identity === "-") {
    execFile("/usr/bin/codesign", ["--force", "--sign", "-", appPath], { stdio: "pipe" });
  } else {
    const executablePath = path.join(appPath, "Contents", "MacOS", "CodexHost");
    codesignExecutable(executablePath, identity, mainEntitlements, execFile);
    codesignExecutable(appPath, identity, mainEntitlements, execFile);
  }
  execFile("/usr/bin/codesign", ["--verify", "--deep", "--strict", appPath], {
    stdio: "pipe",
  });
}

export async function stageMacosShellBundle({
  sourceExecutable,
  iconSource,
  destinationRoot,
  version,
  sign = process.platform === "darwin",
  signIdentity,
}) {
  const appPath = path.join(destinationRoot, MACOS_SHELL_APP_RELATIVE);
  const contentsDir = path.join(appPath, "Contents");
  const macosDir = path.join(contentsDir, "MacOS");
  const resourcesDir = path.join(contentsDir, "Resources");
  await mkdir(macosDir, { recursive: true });
  await mkdir(resourcesDir, { recursive: true });

  const executableDestination = path.join(macosDir, "CodexHost");
  await copyFile(sourceExecutable, executableDestination);
  await chmod(executableDestination, 0o755);

  await copyFile(iconSource, path.join(resourcesDir, "AppIcon.icns"));
  await writeFile(path.join(contentsDir, "PkgInfo"), "APPL????", "utf8");
  await writeFile(path.join(contentsDir, "Info.plist"), createMacosShellInfoPlist(version), "utf8");
  if (sign) {
    signMacosShellBundle(appPath, { signIdentity });
  }
}
