import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  DESKTOP_SHELL_VERSION_FILE,
  ELECTRON_RUNTIME_APP_DIR_RELATIVE,
  ELECTRON_RUNTIME_MANIFEST_RELATIVE,
  WINDOWS_SHELL_DIR_RELATIVE,
} from "./electron-runtime.mjs";
import {
  LINUX_GLIBC_BASELINE_IMAGE,
  verifyLinuxGlibcBaseline,
  verifyLinuxGlibcLoad,
} from "./linux-glibc.mjs";
import { MACOS_SHELL_APP_RELATIVE } from "./macos-shell-bundle.mjs";
import {
  NPM_PLATFORM_PACKAGE_NAMES,
  npmTarballFileName,
  packNpmPackage,
  prepareNpmPackage,
} from "./prepare-npm.mjs";
import {
  npmMetaTarballFileName,
  packNpmMetaPackage,
  prepareNpmMetaPackage,
} from "./prepare-npm-meta.mjs";
import { releaseTarget } from "./targets.mjs";

const root = path.resolve(import.meta.dirname, "../..");
const executablePaths = [
  "bin/codexhost",
  "libexec/codexhost-shim",
  "libexec/codexhost-updater",
  "libexec/codexhost-chrome-host",
];

function requireArgument(arguments_, name) {
  const index = arguments_.indexOf(name);
  if (index === -1 || index + 1 >= arguments_.length) {
    throw new Error(`${name} is required`);
  }
  return arguments_[index + 1];
}

function optionalArgument(arguments_, name) {
  for (let index = 0; index < arguments_.length; index += 1) {
    const argument = arguments_[index];
    if (argument === name) {
      const value = arguments_[index + 1];
      if (!value) throw new Error(`${name} requires a value`);
      return value;
    }
    if (argument.startsWith(`${name}=`)) {
      const value = argument.slice(name.length + 1);
      if (!value) throw new Error(`${name} requires a value`);
      return value;
    }
  }
  return undefined;
}

export async function smokeNpmPackage({
  targetName,
  version,
  workDirectory,
  skipJsBuild = false,
  reuseSharedJs,
}) {
  const target = releaseTarget(targetName);
  if (target.hostPlatform !== process.platform) {
    throw new Error(`${targetName} package smoke requires ${target.hostPlatform}`);
  }
  const platform = await prepareNpmPackage({
    root,
    target,
    version,
    skipBuild: false,
    skipJsBuild,
    reuseSharedJs,
  });
  if (target.hostPlatform === "linux") {
    for (const result of verifyLinuxGlibcBaseline({ packageRoot: platform.packageRoot })) {
      console.log(`${result.relative}: GLIBC_${result.maximum}`);
    }
    verifyLinuxGlibcLoad({ packageRoot: platform.packageRoot });
    console.log(`native executables load on ${LINUX_GLIBC_BASELINE_IMAGE}`);
  }
  const platformTarball = await packNpmPackage({
    packageRoot: platform.packageRoot,
    outputRoot: platform.outputRoot,
    version: platform.version,
    target,
  });
  const meta = await prepareNpmMetaPackage({ root, version });
  const metaTarball = await packNpmMetaPackage(meta);
  if (path.basename(platformTarball) !== npmTarballFileName({ version, target })) {
    throw new Error("npm package smoke resolved an unexpected platform tarball");
  }
  if (path.basename(metaTarball) !== npmMetaTarballFileName(version)) {
    throw new Error("npm package smoke resolved an unexpected meta tarball");
  }

  const directory = await mkdtemp(path.join(workDirectory ?? os.tmpdir(), "codexhost-npm-smoke-"));
  try {
    await writeFile(
      path.join(directory, "package.json"),
      `${JSON.stringify({ name: "codexhost-npm-smoke", private: true }, null, 2)}\n`,
      "utf8",
    );
    execFileSync("npm", ["install", "--ignore-scripts", platformTarball, metaTarball], {
      cwd: directory,
      stdio: "inherit",
    });
    const packageName = NPM_PLATFORM_PACKAGE_NAMES[target.id];
    const packageRoot = path.join(directory, "node_modules", ...packageName.split("/"));
    const manifest = JSON.parse(await readFile(path.join(packageRoot, "package.json"), "utf8"));
    const architecture = target.installerArchitecture;
    if (JSON.stringify(manifest.os) !== JSON.stringify([target.hostPlatform])) {
      throw new Error(`installed package os is invalid: ${JSON.stringify(manifest.os)}`);
    }
    if (JSON.stringify(manifest.cpu) !== JSON.stringify([architecture])) {
      throw new Error(`installed package cpu is invalid: ${JSON.stringify(manifest.cpu)}`);
    }
    if (process.platform !== "win32") {
      const executables = [
        ...executablePaths,
        ...(target.hostPlatform === "darwin"
          ? [`app/web-modules/node_modules/node-pty/prebuilds/darwin-${architecture}/spawn-helper`]
          : []),
      ];
      for (const relative of executables) {
        const mode = (await stat(path.join(packageRoot, relative))).mode & 0o777;
        if ((mode & 0o111) === 0) throw new Error(`${relative} is not executable`);
      }
    }
    if (target.hostPlatform !== "linux") {
      if (
        existsSync(path.join(packageRoot, ...MACOS_SHELL_APP_RELATIVE.split("/"))) ||
        existsSync(path.join(packageRoot, ...WINDOWS_SHELL_DIR_RELATIVE.split("/")))
      ) {
        throw new Error("npm platform package unexpectedly embeds desktop shell binaries");
      }
      for (const required of [
        ELECTRON_RUNTIME_MANIFEST_RELATIVE,
        `${ELECTRON_RUNTIME_APP_DIR_RELATIVE}/main.cjs`,
        `${ELECTRON_RUNTIME_APP_DIR_RELATIVE}/${DESKTOP_SHELL_VERSION_FILE}`,
        `${ELECTRON_RUNTIME_APP_DIR_RELATIVE}/runtime-installer.mjs`,
      ]) {
        if (!existsSync(path.join(packageRoot, ...required.split("/")))) {
          throw new Error(
            `npm platform package missing lightweight desktop shell asset: ${required}`,
          );
        }
      }
      const shellVersion = JSON.parse(
        await readFile(
          path.join(
            packageRoot,
            ...ELECTRON_RUNTIME_APP_DIR_RELATIVE.split("/"),
            DESKTOP_SHELL_VERSION_FILE,
          ),
          "utf8",
        ),
      );
      if (shellVersion?.appVersion !== version) {
        throw new Error(
          `npm platform package ${DESKTOP_SHELL_VERSION_FILE} reported '${shellVersion?.appVersion}', expected '${version}'`,
        );
      }
    }
    const command = path.join(
      directory,
      "node_modules",
      ".bin",
      process.platform === "win32" ? "codexhost.cmd" : "codexhost",
    );
    const output = execFileSync(command, ["--version"], {
      cwd: directory,
      encoding: "utf8",
    }).trim();
    if (output !== version) throw new Error(`installed codexhost reported '${output}'`);
    return { platformTarball, metaTarball, packageName };
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const arguments_ = process.argv.slice(2);
  const result = await smokeNpmPackage({
    targetName: requireArgument(arguments_, "--target"),
    version: requireArgument(arguments_, "--version"),
    skipJsBuild: arguments_.includes("--skip-js-build"),
    reuseSharedJs: optionalArgument(arguments_, "--reuse-shared-js"),
  });
  console.log(`package=${result.packageName}`);
  console.log(`platform_tarball=${result.platformTarball}`);
  console.log(`meta_tarball=${result.metaTarball}`);
}
