#!/usr/bin/env node
// Builds the macOS 27.3+ WidgetKit Live Activity app extension bundle
// `CodexHostLiveActivity.appex` using `swiftc` directly (no Xcode project
// generation required).
//
// Usage:
//   node apps/desktop-shell/scripts/build-macos-live-activity-extension.mjs \
//     [--arch arm64|x64|universal] [--output <path/to/CodexHostLiveActivity.appex>] \
//     [--version <ver>] [--optional]
//
// With `--optional`, exits 0 cleanly on non-darwin hosts or macOS hosts without
// a macOS 27.3+ SDK.

import { execFileSync } from "node:child_process";
import {
  chmodSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { detectMacosActivityKitSdk } from "./build-macos-native.mjs";

const SHELL_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const EXTENSION_SRC_DIR = path.join(SHELL_DIR, "native", "live-activity");
const EXTENSION_RESOURCES_DIR = path.join(EXTENSION_SRC_DIR, "Resources");
const DEFAULT_OUTPUT = path.join(SHELL_DIR, "dist", "native", "CodexHostLiveActivity.appex");
const EXTENSION_NAME = "CodexHostLiveActivity";
const EXTENSION_BUNDLE_ID = "com.codexhost.shell.LiveActivity";
const MIN_LIVE_ACTIVITY_MACOS = "27.3";

const SWIFT_SOURCES = [
  "CodexHostLiveActivityAttributes.swift",
  "CodexHostLiveActivityWidget.swift",
  "CodexHostLiveActivityBundle.swift",
];

const SWIFT_ARCHS = {
  arm64: ["arm64"],
  x64: ["x86_64"],
  universal: ["arm64", "x86_64"],
};

function usage(message) {
  if (message) console.error(`build-macos-live-activity-extension: ${message}`);
  console.error(
    "Usage: build-macos-live-activity-extension.mjs [--arch arm64|x64|universal] " +
      "[--output <path/to/CodexHostLiveActivity.appex>] [--version <ver>] [--optional]",
  );
  process.exit(message ? 2 : 0);
}

function escapeXml(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

function defaultVersion() {
  try {
    const pkg = JSON.parse(readFileSync(path.join(SHELL_DIR, "package.json"), "utf8"));
    return typeof pkg.version === "string" && pkg.version.trim() ? pkg.version.trim() : "0.0.0";
  } catch {
    return "0.0.0";
  }
}

/**
 * Normalizes a semver or Electron runtime version tag (e.g. `45.8.2-1` or `0.66.0-rc.1`)
 * into Apple-valid period-separated numeric bundle version strings.
 */
export function normalizeMacosBundleVersion(rawVersion) {
  const trimmed = String(rawVersion ?? "").trim();
  const match = /^(\d+(?:\.\d+){0,2})(?:[-.](\d+))?(?:[^0-9].*)?$/u.exec(trimmed);
  if (!match) {
    throw new Error(`Invalid macOS bundle version: '${trimmed}'`);
  }
  const shortVersion = match[1];
  const suffix = match[2];
  const bundleVersion = suffix ? `${shortVersion}.${suffix}` : shortVersion;
  if (!/^\d+(?:\.\d+){0,2}$/u.test(shortVersion) || !/^\d+(?:\.\d+)*$/u.test(bundleVersion)) {
    throw new Error(
      `Normalized macOS bundle version is invalid: '${shortVersion}' / '${bundleVersion}'`,
    );
  }
  return { shortVersion, bundleVersion };
}

export function createLiveActivityExtensionInfoPlist(version) {
  const { shortVersion, bundleVersion } = normalizeMacosBundleVersion(version);
  const safeShortVersion = escapeXml(shortVersion);
  const safeBundleVersion = escapeXml(bundleVersion);
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "https://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleDevelopmentRegion</key>
  <string>en</string>
  <key>CFBundleDisplayName</key>
  <string>CodexHost</string>
  <key>CFBundleExecutable</key>
  <string>${EXTENSION_NAME}</string>
  <key>CFBundleIdentifier</key>
  <string>${EXTENSION_BUNDLE_ID}</string>
  <key>CFBundleInfoDictionaryVersion</key>
  <string>6.0</string>
  <key>CFBundleLocalizations</key>
  <array>
    <string>en</string>
    <string>zh-Hans</string>
  </array>
  <key>CFBundleName</key>
  <string>${EXTENSION_NAME}</string>
  <key>CFBundlePackageType</key>
  <string>XPC!</string>
  <key>CFBundleShortVersionString</key>
  <string>${safeShortVersion}</string>
  <key>CFBundleVersion</key>
  <string>${safeBundleVersion}</string>
  <key>LSMinimumSystemVersion</key>
  <string>${MIN_LIVE_ACTIVITY_MACOS}</string>
  <key>NSExtension</key>
  <dict>
    <key>NSExtensionPointIdentifier</key>
    <string>com.apple.widgetkit-extension</string>
  </dict>
</dict>
</plist>
`;
}

export function parseArgs(argv) {
  const options = {
    arch: process.arch === "x64" ? "x64" : "arm64",
    output: DEFAULT_OUTPUT,
    version: defaultVersion(),
    optional: false,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    const next = () => {
      const value = argv[index + 1];
      if (value === undefined || value.startsWith("--")) usage(`${flag} requires a value`);
      index += 1;
      return value;
    };
    switch (flag) {
      case "--arch":
        options.arch = next();
        break;
      case "--output":
        options.output = path.resolve(next());
        break;
      case "--version":
        options.version = next();
        break;
      case "--optional":
        options.optional = true;
        break;
      case "--help":
      case "-h":
        usage();
        break;
      default:
        usage(`unknown argument ${flag}`);
    }
  }
  if (!Object.hasOwn(SWIFT_ARCHS, options.arch)) usage(`unsupported --arch ${options.arch}`);
  return options;
}

function compileSlice({ swiftArch, sdk, outputBinary }) {
  const env = { ...process.env, DEVELOPER_DIR: sdk.developerDir };
  execFileSync(
    "xcrun",
    [
      "swiftc",
      "-parse-as-library",
      "-O",
      "-application-extension",
      "-target",
      `${swiftArch}-apple-macos${MIN_LIVE_ACTIVITY_MACOS}`,
      "-sdk",
      sdk.sdkPath,
      "-module-name",
      EXTENSION_NAME,
      ...SWIFT_SOURCES.map((source) => path.join(EXTENSION_SRC_DIR, source)),
      "-o",
      outputBinary,
    ],
    { env, stdio: "inherit" },
  );
}

export function buildMacosLiveActivityExtension({ arch, output, version, sdk }) {
  const contentsDir = path.join(output, "Contents");
  const macosDir = path.join(contentsDir, "MacOS");
  const resourcesDir = path.join(contentsDir, "Resources");
  const executablePath = path.join(macosDir, EXTENSION_NAME);
  const infoPlistPath = path.join(contentsDir, "Info.plist");

  rmSync(output, { recursive: true, force: true });
  mkdirSync(macosDir, { recursive: true });
  mkdirSync(resourcesDir, { recursive: true });

  const swiftArchs = SWIFT_ARCHS[arch];
  const env = { ...process.env, DEVELOPER_DIR: sdk.developerDir };
  if (swiftArchs.length === 1) {
    compileSlice({ swiftArch: swiftArchs[0], sdk, outputBinary: executablePath });
  } else {
    const tempDir = mkdtempSync(path.join(os.tmpdir(), "codexhost-live-activity-appex-"));
    try {
      const slices = [];
      for (const swiftArch of swiftArchs) {
        const slicePath = path.join(tempDir, `${EXTENSION_NAME}_${swiftArch}`);
        compileSlice({ swiftArch, sdk, outputBinary: slicePath });
        slices.push(slicePath);
      }
      execFileSync("xcrun", ["lipo", "-create", ...slices, "-output", executablePath], {
        env,
        stdio: "inherit",
      });
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  }

  chmodSync(executablePath, 0o755);
  writeFileSync(infoPlistPath, createLiveActivityExtensionInfoPlist(version), "utf8");
  execFileSync("/usr/bin/plutil", ["-lint", infoPlistPath], { stdio: "pipe" });
  cpSync(EXTENSION_RESOURCES_DIR, resourcesDir, { recursive: true });
  return output;
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  if (process.platform !== "darwin") {
    console.log(`build-macos-live-activity-extension: skipped on ${process.platform}`);
    return;
  }
  const sdk = detectMacosActivityKitSdk();
  if (!sdk) {
    const message =
      "build-macos-live-activity-extension: macOS 27.3+ SDK with ActivityKit not found";
    if (options.optional) {
      console.log(`${message}; skipping .appex build`);
      return;
    }
    console.error(message);
    process.exit(1);
  }
  buildMacosLiveActivityExtension({ ...options, sdk });
  console.log(
    `build-macos-live-activity-extension: ${path.relative(process.cwd(), options.output)} ` +
      `(${options.arch}, macOS ${sdk.sdkVersion} SDK)`,
  );
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
