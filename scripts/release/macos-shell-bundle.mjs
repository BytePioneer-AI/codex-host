import { execFileSync } from "node:child_process";
import { chmod, copyFile, mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

export const MACOS_SHELL_APP_RELATIVE = "libexec/CodexHost.app";
export const MACOS_SHELL_EXECUTABLE_PATH = `${MACOS_SHELL_APP_RELATIVE}/Contents/MacOS/CodexHost`;
export const MACOS_SHELL_SIGNATURE_PATH = `${MACOS_SHELL_APP_RELATIVE}/Contents/_CodeSignature/CodeResources`;
export const MACOS_SHELL_BUNDLE_PATHS = Object.freeze([
  `${MACOS_SHELL_APP_RELATIVE}/Contents/Info.plist`,
  MACOS_SHELL_EXECUTABLE_PATH,
  `${MACOS_SHELL_APP_RELATIVE}/Contents/PkgInfo`,
  `${MACOS_SHELL_APP_RELATIVE}/Contents/Resources/AppIcon.icns`,
  MACOS_SHELL_SIGNATURE_PATH,
]);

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
  <string>12.0</string>
  <key>LSUIElement</key>
  <true/>
  <key>NSHighResolutionCapable</key>
  <true/>
  <key>NSMicrophoneUsageDescription</key>
  <string>CodexHost uses the microphone for voice input.</string>
</dict>
</plist>
`;
}

export const MACOS_APP_ENTITLEMENTS_PATH = path.resolve(
  import.meta.dirname,
  "macos",
  "entitlements-app.plist",
);

export function signMacosShellBundle(appPath, { signIdentity, execFile = execFileSync } = {}) {
  const identity = signIdentity ?? (process.env.CODEXHOST_MACOS_SIGN_IDENTITY || "-");
  // Bind Info.plist (CFBundleIdentifier = com.codexhost.shell) and seal bundle resources so
  // macOS usernotificationsd matches the signing identifier instead of the linker-signed binary name.
  if (identity === "-") {
    execFile("/usr/bin/codesign", ["--force", "--sign", identity, appPath], {
      stdio: "pipe",
    });
  } else {
    const executablePath = path.join(appPath, "Contents", "MacOS", "CodexHost");
    const signingArgs = [
      "--force",
      "--options",
      "runtime",
      "--timestamp",
      "--entitlements",
      MACOS_APP_ENTITLEMENTS_PATH,
      "--sign",
      identity,
    ];
    execFile("/usr/bin/codesign", [...signingArgs, executablePath], {
      stdio: "pipe",
    });
    execFile("/usr/bin/codesign", [...signingArgs, appPath], {
      stdio: "pipe",
    });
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
