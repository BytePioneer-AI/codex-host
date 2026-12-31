export const NODE_VERSION = "24.24.0";
export const NODE_DIST_BASE_URL = `https://nodejs.org/dist/v${NODE_VERSION}`;

export const RELEASE_TARGETS = Object.freeze({
  "macos-arm64": Object.freeze({
    id: "macos-arm64",
    hostPlatform: "darwin",
    rustTarget: "aarch64-apple-darwin",
    installerArchitecture: "arm64",
    executableSuffix: "",
    nodeArchive: `node-v${NODE_VERSION}-darwin-arm64.tar.gz`,
    nodeArchiveSha256: "a729e07b7a04780eaf657544ab0a6d6c25a64a06f835cbc4caf50d9fe4126e14",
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
    nodeArchiveSha256: "584e8ea7a28ae61bd74d550c23883026b6febf7c0def35588a0ff62128875272",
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
    nodeArchiveSha256: "97cde0e6f2bfc44422cdb37ea507ca06f257b8bd70852ee532d44684e46561fc",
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
    nodeArchiveSha256: "e182bd1026a6811c5ef22d8380dcc0bbb78006f752ee911f830f9b418e0da22f",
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
    nodeArchiveSha256: "dde10a3a9dc4b3a942ecd0aef322dd9ed3ad869eebe7988cfba8101efd6ea937",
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
    nodeArchiveSha256: "b6f6681e3560e4d61ffbcd6686e25640624276f4b6b28015647bbeee0fb9a5a8",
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
