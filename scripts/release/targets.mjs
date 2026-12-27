export const NODE_VERSION = "24.22.1";
export const NODE_DIST_BASE_URL = `https://nodejs.org/dist/v${NODE_VERSION}`;

export const RELEASE_TARGETS = Object.freeze({
  "macos-arm64": Object.freeze({
    id: "macos-arm64",
    hostPlatform: "darwin",
    rustTarget: "aarch64-apple-darwin",
    installerArchitecture: "arm64",
    executableSuffix: "",
    nodeArchive: `node-v${NODE_VERSION}-darwin-arm64.tar.gz`,
    nodeArchiveSha256: "89c682593d76cd44233fa53b1563264e7de9cbb189cad169135c5b4fadfbc0a7",
    nodeArchiveFormat: "tar.gz",
    nodeArchiveRoot: `node-v${NODE_VERSION}-darwin-arm64`,
    nodeExecutable: "bin/node",
  }),
  "macos-x64": Object.freeze({
    id: "macos-x64",
    hostPlatform: "darwin",
    rustTarget: "x86_64-apple-darwin",
    installerArchitecture: "x64",
    executableSuffix: "",
    nodeArchive: `node-v${NODE_VERSION}-darwin-x64.tar.gz`,
    nodeArchiveSha256: "d132557e7ee2b85af08b0c8c34338e65c6430f2238d01f727728ef42dc83b035",
    nodeArchiveFormat: "tar.gz",
    nodeArchiveRoot: `node-v${NODE_VERSION}-darwin-x64`,
    nodeExecutable: "bin/node",
  }),
  "windows-x64": Object.freeze({
    id: "windows-x64",
    hostPlatform: "win32",
    rustTarget: "x86_64-pc-windows-msvc",
    installerArchitecture: "x64",
    executableSuffix: ".exe",
    nodeArchive: `node-v${NODE_VERSION}-win-x64.zip`,
    nodeArchiveSha256: "d2046d28c2c3dcd211ac5145c0bf30e2047ef9dfb306693c8c6e2eccd8b95fa5",
    nodeArchiveFormat: "zip",
    nodeArchiveRoot: `node-v${NODE_VERSION}-win-x64`,
    nodeExecutable: "node.exe",
  }),
  "windows-arm64": Object.freeze({
    id: "windows-arm64",
    hostPlatform: "win32",
    rustTarget: "aarch64-pc-windows-msvc",
    installerArchitecture: "arm64",
    executableSuffix: ".exe",
    nodeArchive: `node-v${NODE_VERSION}-win-arm64.zip`,
    nodeArchiveSha256: "a0c807319fede24c4a0d8f84564c82a619bd313b16b10c007c383c2609e99171",
    nodeArchiveFormat: "zip",
    nodeArchiveRoot: `node-v${NODE_VERSION}-win-arm64`,
    nodeExecutable: "node.exe",
  }),
  "linux-x64": Object.freeze({
    id: "linux-x64",
    hostPlatform: "linux",
    rustTarget: "x86_64-unknown-linux-gnu",
    installerArchitecture: "x64",
    executableSuffix: "",
    nodeArchive: `node-v${NODE_VERSION}-linux-x64.tar.gz`,
    nodeArchiveSha256: "eb6728e77c576a35162c122c45ccadf224d89ff00abc8dae46cc2897c6002d7c",
    nodeArchiveFormat: "tar.gz",
    nodeArchiveRoot: `node-v${NODE_VERSION}-linux-x64`,
    nodeExecutable: "bin/node",
  }),
  "linux-arm64": Object.freeze({
    id: "linux-arm64",
    hostPlatform: "linux",
    rustTarget: "aarch64-unknown-linux-gnu",
    installerArchitecture: "arm64",
    executableSuffix: "",
    nodeArchive: `node-v${NODE_VERSION}-linux-arm64.tar.gz`,
    nodeArchiveSha256: "33c37be234ba8bee041961047b19160f4d7d0f164e8e246f78bdd10feff148b3",
    nodeArchiveFormat: "tar.gz",
    nodeArchiveRoot: `node-v${NODE_VERSION}-linux-arm64`,
    nodeExecutable: "bin/node",
  }),
});

export function supportedReleaseTargets() {
  return Object.keys(RELEASE_TARGETS);
}

export function releaseTarget(name) {
  if (!Object.hasOwn(RELEASE_TARGETS, name)) {
    throw new Error(
      `unknown release target '${name}'; expected one of: ${supportedReleaseTargets().join(", ")}`,
    );
  }
  return RELEASE_TARGETS[name];
}

export function releaseTargetForHost(name, hostPlatform = process.platform) {
  const target = releaseTarget(name);
  if (target.hostPlatform !== hostPlatform) {
    throw new Error(
      `release target '${name}' requires host platform '${target.hostPlatform}', current host is '${hostPlatform}'`,
    );
  }
  return target;
}

export function hostReleaseTargetId(platform = process.platform, arch = process.arch) {
  if (platform === "darwin" && arch === "arm64") return "macos-arm64";
  if (platform === "darwin" && arch === "x64") return "macos-x64";
  if (platform === "win32" && arch === "x64") return "windows-x64";
  if (platform === "win32" && arch === "arm64") return "windows-arm64";
  if (platform === "linux" && arch === "x64") return "linux-x64";
  if (platform === "linux" && arch === "arm64") return "linux-arm64";
  throw new Error(`unsupported npm release host: ${platform}/${arch}`);
}

export function hostReleaseTarget(platform = process.platform, arch = process.arch) {
  return releaseTarget(hostReleaseTargetId(platform, arch));
}

export function releaseUsage() {
  return [
    "usage: npm run release:package -- --target <target> [--skip-build] [--reuse-shared-js <directory>] [--electron-runtime-dir <directory>]",
    `targets: ${supportedReleaseTargets().join(", ")}`,
  ].join("\n");
}

export function npmReleaseUsage() {
  return [
    "usage: npm run release:npm -- [--target <target>] [--version <semver>] [--pack] [--skip-build] [--reuse-shared-js <directory> | --reuse-payload <directory>] [--electron-runtime-manifest <file>]",
    `targets: ${supportedReleaseTargets().join(", ")} (default: current host)`,
  ].join("\n");
}

export function parseReleaseArguments(arguments_, hostPlatform = process.platform) {
  let targetName;
  let skipBuild = false;
  let reuseSharedJs;
  let electronRuntimeDir;
  for (let index = 0; index < arguments_.length; index += 1) {
    const argument = arguments_[index];
    if (argument === "--help" || argument === "-h") return { help: true };
    if (argument === "--skip-build") {
      skipBuild = true;
      continue;
    }
    if (argument === "--target") {
      if (targetName !== undefined) throw new Error("--target may only be provided once");
      targetName = arguments_[index + 1];
      if (!targetName) throw new Error("--target requires a value");
      index += 1;
      continue;
    }
    if (argument.startsWith("--target=")) {
      if (targetName !== undefined) throw new Error("--target may only be provided once");
      targetName = argument.slice("--target=".length);
      if (!targetName) throw new Error("--target requires a value");
      continue;
    }
    if (argument === "--reuse-shared-js") {
      if (reuseSharedJs !== undefined) {
        throw new Error("--reuse-shared-js may only be provided once");
      }
      reuseSharedJs = arguments_[index + 1];
      if (!reuseSharedJs) throw new Error("--reuse-shared-js requires a value");
      index += 1;
      continue;
    }
    if (argument.startsWith("--reuse-shared-js=")) {
      if (reuseSharedJs !== undefined) {
        throw new Error("--reuse-shared-js may only be provided once");
      }
      reuseSharedJs = argument.slice("--reuse-shared-js=".length);
      if (!reuseSharedJs) throw new Error("--reuse-shared-js requires a value");
      continue;
    }
    if (argument === "--electron-runtime-dir") {
      if (electronRuntimeDir !== undefined) {
        throw new Error("--electron-runtime-dir may only be provided once");
      }
      electronRuntimeDir = arguments_[index + 1];
      if (!electronRuntimeDir) throw new Error("--electron-runtime-dir requires a value");
      index += 1;
      continue;
    }
    if (argument.startsWith("--electron-runtime-dir=")) {
      if (electronRuntimeDir !== undefined) {
        throw new Error("--electron-runtime-dir may only be provided once");
      }
      electronRuntimeDir = argument.slice("--electron-runtime-dir=".length);
      if (!electronRuntimeDir) throw new Error("--electron-runtime-dir requires a value");
      continue;
    }
    throw new Error(`unknown release option: ${argument}`);
  }
  if (targetName === undefined) throw new Error("--target is required");
  return {
    help: false,
    target: releaseTargetForHost(targetName, hostPlatform),
    skipBuild,
    reuseSharedJs,
    electronRuntimeDir,
  };
}
