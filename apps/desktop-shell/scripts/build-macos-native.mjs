#!/usr/bin/env node
// Builds the macOS Node-API bridge `codexhost_macos_bridge.node` without node-gyp
// or NODE_MODULE_VERSION binding.
//
// When a macOS 27.3+ SDK with native ActivityKit support is available, compiles
// `macos_live_activity.swift` + `live-activity/CodexHostLiveActivityAttributes.swift`
// and weak-links `ActivityKit.framework` (`-weak_framework ActivityKit`) so the
// resulting addon still loads and runs cleanly on macOS < 27.3.
// When building with an older macOS SDK, compiles `macos_live_activity_stub.c`
// instead so Live Activities degrade safely to unsupported.
//
// Usage:
//   node apps/desktop-shell/scripts/build-macos-native.mjs \
//     [--arch arm64|x64|universal] [--output <path>] [--headers auto|node|vendored] \
//     [--min-macos <version>] [--no-live-activity]
//
// Non-darwin hosts skip the build and exit 0.

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SHELL_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const NATIVE_DIR = path.join(SHELL_DIR, "native");
const VENDORED_INCLUDE_DIR = path.join(NATIVE_DIR, "include");
const DEFAULT_OUTPUT = path.join(SHELL_DIR, "dist", "native", "codexhost_macos_bridge.node");
const BASE_SOURCES = ["codexhost_macos_bridge.c", "macos_notifications.m", "macos_occlusion.m"];
const STUB_SOURCE = "macos_live_activity_stub.c";
const SWIFT_SOURCES = [
  path.join("live-activity", "CodexHostLiveActivityAttributes.swift"),
  "macos_live_activity.swift",
];
const ARCH_FLAGS = {
  arm64: ["-arch", "arm64"],
  x64: ["-arch", "x86_64"],
  universal: ["-arch", "arm64", "-arch", "x86_64"],
};
const SWIFT_ARCHS = {
  arm64: ["arm64"],
  x64: ["x86_64"],
  universal: ["arm64", "x86_64"],
};
const DEFAULT_MIN_MACOS = "11.0";
const MIN_ACTIVITYKIT_MACOS = [27, 3];

function usage(message) {
  if (message) console.error(`build-macos-native: ${message}`);
  console.error(
    "Usage: build-macos-native.mjs [--arch arm64|x64|universal] [--output <path>] " +
      "[--headers auto|node|vendored] [--min-macos <version>] [--no-live-activity]",
  );
  process.exit(message ? 2 : 0);
}

export function parseArgs(argv) {
  const options = {
    arch: process.arch === "x64" ? "x64" : "arm64",
    output: DEFAULT_OUTPUT,
    headers: "auto",
    minMacos: DEFAULT_MIN_MACOS,
    liveActivity: true,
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
      case "--headers":
        options.headers = next();
        break;
      case "--min-macos":
        options.minMacos = next();
        break;
      case "--no-live-activity":
        options.liveActivity = false;
        break;
      case "--help":
      case "-h":
        usage();
        break;
      default:
        usage(`unknown argument ${flag}`);
    }
  }
  if (!Object.hasOwn(ARCH_FLAGS, options.arch)) usage(`unsupported --arch ${options.arch}`);
  if (!["auto", "node", "vendored"].includes(options.headers)) {
    usage(`unsupported --headers ${options.headers}`);
  }
  if (!/^\d+(\.\d+){0,2}$/.test(options.minMacos)) usage(`invalid --min-macos ${options.minMacos}`);
  return options;
}

export function isMacosSdkAtLeast(versionString, [minMajor, minMinor] = MIN_ACTIVITYKIT_MACOS) {
  const parts = String(versionString ?? "")
    .trim()
    .split(".")
    .map((part) => Number.parseInt(part, 10));
  const major = parts[0] ?? 0;
  const minor = parts[1] ?? 0;
  if (!Number.isFinite(major) || !Number.isFinite(minor)) return false;
  return major > minMajor || (major === minMajor && minor >= minMinor);
}

function probeDeveloperDir(developerDir, execFile = execFileSync) {
  const env = developerDir ? { ...process.env, DEVELOPER_DIR: developerDir } : { ...process.env };
  try {
    const sdkVersion = execFile("xcrun", ["--sdk", "macosx", "--show-sdk-version"], {
      env,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    if (!isMacosSdkAtLeast(sdkVersion)) return null;
    const sdkPath = execFile("xcrun", ["--sdk", "macosx", "--show-sdk-path"], {
      env,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    const swiftModuleDir = path.join(
      sdkPath,
      "System",
      "Library",
      "Frameworks",
      "ActivityKit.framework",
      "Versions",
      "A",
      "Modules",
      "ActivityKit.swiftmodule",
    );
    const hasMacosInterface =
      existsSync(path.join(swiftModuleDir, "arm64e-apple-macos.swiftinterface")) ||
      existsSync(path.join(swiftModuleDir, "x86_64-apple-macos.swiftinterface"));
    if (!hasMacosInterface) return null;
    const resolvedDeveloperDir =
      developerDir ??
      execFile("xcode-select", ["-p"], {
        env,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      }).trim();
    const swiftLibDir = path.join(
      resolvedDeveloperDir,
      "Toolchains",
      "XcodeDefault.xctoolchain",
      "usr",
      "lib",
      "swift",
      "macosx",
    );
    return {
      developerDir: resolvedDeveloperDir,
      sdkPath,
      sdkVersion,
      swiftLibDir: existsSync(swiftLibDir) ? swiftLibDir : null,
    };
  } catch {
    return null;
  }
}

/** Locates a macOS 27.3+ SDK with native macOS `ActivityKit.framework` support, or returns null. */
export function detectMacosActivityKitSdk(execFile = execFileSync) {
  const candidates = [];
  if (process.env.DEVELOPER_DIR) {
    candidates.push(process.env.DEVELOPER_DIR);
  } else {
    candidates.push(undefined);
    if (existsSync("/Applications/Xcode.app/Contents/Developer")) {
      candidates.push("/Applications/Xcode.app/Contents/Developer");
    }
  }
  for (const candidate of candidates) {
    const found = probeDeveloperDir(candidate, execFile);
    if (found) return found;
  }
  return null;
}

/** Locates `node_api.h` next to the running Node.js install (`<prefix>/include/node`). */
export function findNodeIncludeDir(execPath = process.execPath) {
  const prefix = path.dirname(path.dirname(execPath));
  const candidates = [path.join(prefix, "include", "node")];
  if (process.env.npm_config_nodedir) {
    candidates.push(path.join(process.env.npm_config_nodedir, "include", "node"));
  }
  return candidates.find((dir) => existsSync(path.join(dir, "node_api.h"))) ?? null;
}

function resolveIncludeDir(mode) {
  if (mode === "vendored") return { dir: VENDORED_INCLUDE_DIR, source: "vendored" };
  const nodeDir = findNodeIncludeDir();
  if (nodeDir) return { dir: nodeDir, source: "node" };
  if (mode === "node") {
    console.error("build-macos-native: Node.js headers not found next to the node executable");
    process.exit(1);
  }
  return { dir: VENDORED_INCLUDE_DIR, source: "vendored" };
}

export function buildClangArgs({
  arch,
  output,
  includeDir,
  minMacos,
  swiftObjectPath = null,
  sdk = null,
}) {
  const sources = BASE_SOURCES.map((source) => path.join(NATIVE_DIR, source));
  const extraInputs = swiftObjectPath ? [swiftObjectPath] : [path.join(NATIVE_DIR, STUB_SOURCE)];
  const sdkArgs = sdk ? ["-isysroot", sdk.sdkPath] : [];
  const swiftLinkArgs = swiftObjectPath
    ? [
        "-weak_framework",
        "ActivityKit",
        ...(sdk?.swiftLibDir ? [`-L${sdk.swiftLibDir}`] : []),
        "-L/usr/lib/swift",
        "-Wl,-rpath,/usr/lib/swift",
      ]
    : [];
  return [
    "-shared",
    "-undefined",
    "dynamic_lookup",
    "-fobjc-arc",
    "-fPIC",
    "-O2",
    "-Wall",
    "-Werror=implicit-function-declaration",
    "-fvisibility=hidden",
    "-DNAPI_VERSION=8",
    `-mmacosx-version-min=${minMacos}`,
    ...ARCH_FLAGS[arch],
    ...sdkArgs,
    "-I",
    includeDir,
    ...sources,
    ...extraInputs,
    "-framework",
    "Foundation",
    "-framework",
    "AppKit",
    "-framework",
    "UserNotifications",
    "-framework",
    "CoreServices",
    ...swiftLinkArgs,
    "-Wl,-dead_strip",
    "-Wl,-x",
    "-o",
    output,
  ];
}

function compileSwiftObject({ swiftArch, minMacos, sdk, outputPath }) {
  const env = { ...process.env, DEVELOPER_DIR: sdk.developerDir };
  execFileSync(
    "xcrun",
    [
      "swiftc",
      "-c",
      "-wmo",
      "-parse-as-library",
      "-O",
      "-DCODEXHOST_MACOS_ACTIVITYKIT",
      "-target",
      `${swiftArch}-apple-macos${minMacos}`,
      "-sdk",
      sdk.sdkPath,
      "-module-name",
      "CodexHostMacosBridge",
      ...SWIFT_SOURCES.map((source) => path.join(NATIVE_DIR, source)),
      "-o",
      outputPath,
    ],
    { env, stdio: "inherit" },
  );
}

function main() {
  if (process.platform !== "darwin") {
    console.log(`build-macos-native: skipped on ${process.platform}`);
    return;
  }
  const options = parseArgs(process.argv.slice(2));
  const include = resolveIncludeDir(options.headers);
  mkdirSync(path.dirname(options.output), { recursive: true });

  const sdk = options.liveActivity ? detectMacosActivityKitSdk() : null;
  if (sdk) {
    const tempDir = mkdtempSync(path.join(os.tmpdir(), "codexhost-macos-bridge-"));
    try {
      const swiftArchs = SWIFT_ARCHS[options.arch];
      const clangEnv = { ...process.env, DEVELOPER_DIR: sdk.developerDir };
      const clangBin = process.env.CC || "xcrun";
      const runClang = (args) => {
        if (process.env.CC) {
          execFileSync(clangBin, args, { env: clangEnv, stdio: "inherit" });
        } else {
          execFileSync("xcrun", ["clang", ...args], { env: clangEnv, stdio: "inherit" });
        }
      };

      if (swiftArchs.length === 1) {
        const swiftObj = path.join(tempDir, `macos_live_activity_${swiftArchs[0]}.o`);
        compileSwiftObject({
          swiftArch: swiftArchs[0],
          minMacos: options.minMacos,
          sdk,
          outputPath: swiftObj,
        });
        const args = buildClangArgs({
          ...options,
          includeDir: include.dir,
          swiftObjectPath: swiftObj,
          sdk,
        });
        runClang(args);
      } else {
        const slices = [];
        for (const swiftArch of swiftArchs) {
          const singleArch = swiftArch === "arm64" ? "arm64" : "x64";
          const swiftObj = path.join(tempDir, `macos_live_activity_${swiftArch}.o`);
          const sliceOut = path.join(tempDir, `codexhost_macos_bridge_${swiftArch}.node`);
          compileSwiftObject({
            swiftArch,
            minMacos: options.minMacos,
            sdk,
            outputPath: swiftObj,
          });
          const args = buildClangArgs({
            ...options,
            arch: singleArch,
            output: sliceOut,
            includeDir: include.dir,
            swiftObjectPath: swiftObj,
            sdk,
          });
          runClang(args);
          slices.push(sliceOut);
        }
        execFileSync("xcrun", ["lipo", "-create", ...slices, "-output", options.output], {
          env: clangEnv,
          stdio: "inherit",
        });
      }
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  } else {
    const args = buildClangArgs({ ...options, includeDir: include.dir });
    execFileSync(process.env.CC || "clang", args, { stdio: "inherit" });
  }

  const size = statSync(options.output).size;
  const liveActivityLabel = sdk
    ? `ActivityKit SDK ${sdk.sdkVersion} (weak-linked)`
    : "ActivityKit stub";
  console.log(
    `build-macos-native: ${path.relative(process.cwd(), options.output)} ` +
      `(${options.arch}, ${include.source} headers, ${liveActivityLabel}, ${size} bytes)`,
  );
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
