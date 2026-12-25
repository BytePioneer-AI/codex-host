#!/usr/bin/env node
// Builds the macOS Node-API bridge `codexhost_macos_bridge.node` with a single
// system `clang` invocation: no node-gyp, no NODE_MODULE_VERSION binding.
//
// Usage:
//   node apps/desktop-shell/scripts/build-macos-native.mjs \
//     [--arch arm64|x64|universal] [--output <path>] [--headers auto|node|vendored] \
//     [--min-macos <version>]
//
// Non-darwin hosts skip the build and exit 0.

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SHELL_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const NATIVE_DIR = path.join(SHELL_DIR, "native");
const VENDORED_INCLUDE_DIR = path.join(NATIVE_DIR, "include");
const DEFAULT_OUTPUT = path.join(SHELL_DIR, "dist", "native", "codexhost_macos_bridge.node");
const SOURCES = ["codexhost_macos_bridge.c", "macos_notifications.m", "macos_occlusion.m"];
const ARCH_FLAGS = {
  arm64: ["-arch", "arm64"],
  x64: ["-arch", "x86_64"],
  universal: ["-arch", "arm64", "-arch", "x86_64"],
};
const DEFAULT_MIN_MACOS = "11.0";

function usage(message) {
  if (message) console.error(`build-macos-native: ${message}`);
  console.error(
    "Usage: build-macos-native.mjs [--arch arm64|x64|universal] [--output <path>] " +
      "[--headers auto|node|vendored] [--min-macos <version>]",
  );
  process.exit(message ? 2 : 0);
}

export function parseArgs(argv) {
  const options = {
    arch: process.arch === "x64" ? "x64" : "arm64",
    output: DEFAULT_OUTPUT,
    headers: "auto",
    minMacos: DEFAULT_MIN_MACOS,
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

export function buildClangArgs({ arch, output, includeDir, minMacos }) {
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
    "-I",
    includeDir,
    ...SOURCES.map((source) => path.join(NATIVE_DIR, source)),
    "-framework",
    "Foundation",
    "-framework",
    "AppKit",
    "-framework",
    "UserNotifications",
    "-framework",
    "CoreServices",
    "-Wl,-dead_strip",
    "-Wl,-x",
    "-o",
    output,
  ];
}

function main() {
  if (process.platform !== "darwin") {
    console.log(`build-macos-native: skipped on ${process.platform}`);
    return;
  }
  const options = parseArgs(process.argv.slice(2));
  const include = resolveIncludeDir(options.headers);
  mkdirSync(path.dirname(options.output), { recursive: true });
  const args = buildClangArgs({ ...options, includeDir: include.dir });
  execFileSync(process.env.CC || "clang", args, { stdio: "inherit" });
  const size = statSync(options.output).size;
  console.log(
    `build-macos-native: ${path.relative(process.cwd(), options.output)} ` +
      `(${options.arch}, ${include.source} headers, ${size} bytes)`,
  );
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
