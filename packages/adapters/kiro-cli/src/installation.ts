import { constants as fsConstants } from "node:fs";
import { access, realpath } from "node:fs/promises";
import path from "node:path";

import {
  createInstallationManager,
  installationVersion,
  newerInstallationVersion,
  runInstallationCommand,
  versionFromOutput,
  type InstallationState,
} from "@codexhost/harness-discovery";
import { resolveKiroExecutable } from "./command.js";

const PACKAGE_MANAGER_PREFIXES = [
  "/opt/homebrew/",
  "/usr/local/cellar/",
  "/usr/local/caskroom/",
  "/home/linuxbrew/",
  "/nix/store/",
  "/snap/",
  "/usr/bin/",
  "/bin/",
  "/sbin/",
  "/usr/sbin/",
] as const;

const MANUAL_UPDATE_NOTICE = {
  en: "This Kiro CLI installation is managed by a package manager or read-only location. Update it with its original installer or package manager.",
  es: "Esta Kiro CLI se instaló con un gestor de paquetes o está en una ruta de solo lectura. Actualiza con el instalador o el gestor de paquetes original.",
  "zh-CN": "此 Kiro CLI 由包管理器安装或位于只读路径，请使用原安装程序或包管理器更新。",
} as const;

const UNKNOWN_LATEST_NOTICE = {
  en: "Could not check the latest Kiro CLI version. Run `kiro-cli update` or use the original installer.",
  es: "No se pudo comprobar la última versión de Kiro CLI. Ejecuta `kiro-cli update` o actualiza con el instalador original.",
  "zh-CN": "无法检查 Kiro CLI 最新版本，请运行 `kiro-cli update` 或使用原安装程序更新。",
} as const;

export interface KiroInstallationDependencies {
  resolveExecutable?: (() => string) | undefined;
  run?:
    | ((executable: string, args: readonly string[], timeout?: number) => Promise<string>)
    | undefined;
  resolveRealpath?: ((filePath: string) => Promise<string>) | undefined;
  isWritablePath?: ((filePath: string) => Promise<boolean>) | undefined;
}

export interface KiroUpdateCheckResult {
  latestVersion: string;
  updateAvailable: boolean;
  latestVersionKind?: "unknown";
}

const VERSION_TOKEN_PATTERN = /\bv?(\d+(?:\.\d+){1,3}(?:-[\w.-]+)?(?:\+[\w.-]+)?)\b/gu;
const UP_TO_DATE_PATTERN =
  /on the current version|up[\s-]to[\s-]date|already on the latest|no updates? available/iu;

/**
 * Parses `kiro-cli update --check` stdout/stderr into latest version and update status.
 */
export function parseKiroUpdateCheckOutput(
  output: string,
  currentVersion: string,
): KiroUpdateCheckResult {
  const candidates: string[] = [];
  for (const match of output.matchAll(VERSION_TOKEN_PATTERN)) {
    const raw = match[1];
    if (!raw) continue;
    try {
      candidates.push(installationVersion(raw));
    } catch {
      // Ignore malformed version-like fragments.
    }
  }

  if (UP_TO_DATE_PATTERN.test(output)) {
    const reported = candidates.at(-1) ?? currentVersion;
    return {
      latestVersion: reported,
      updateAvailable: false,
    };
  }

  let newest: string | undefined;
  for (const candidate of candidates) {
    if (!newerInstallationVersion(currentVersion, candidate)) continue;
    if (!newest || newerInstallationVersion(newest, candidate)) {
      newest = candidate;
    }
  }
  if (newest) {
    return {
      latestVersion: newest,
      updateAvailable: true,
    };
  }

  const reported = candidates.at(-1);
  if (reported) {
    return {
      latestVersion: reported,
      updateAvailable: false,
    };
  }

  return {
    latestVersion: "Unknown",
    updateAvailable: false,
    latestVersionKind: "unknown",
  };
}

async function defaultIsWritable(filePath: string): Promise<boolean> {
  try {
    await access(filePath, fsConstants.W_OK);
    await access(path.dirname(filePath), fsConstants.W_OK);
    return true;
  } catch {
    return false;
  }
}

async function isStandaloneWritableInstall(
  executable: string,
  dependencies: KiroInstallationDependencies,
): Promise<boolean> {
  const resolveReal = dependencies.resolveRealpath ?? realpath;
  const resolved = await resolveReal(executable).catch(() => path.resolve(executable));
  const normalized = resolved.replace(/\\/gu, "/").toLowerCase();
  if (PACKAGE_MANAGER_PREFIXES.some((prefix) => normalized.startsWith(prefix))) {
    return false;
  }
  const checkWritable = dependencies.isWritablePath ?? defaultIsWritable;
  return checkWritable(resolved);
}

/**
 * Manages version checks (`kiro-cli update --check`) and updates (`kiro-cli update`)
 * for standalone writable installations, falling back safely to manual guidance
 * for package-manager or read-only installations.
 */
export function createKiroInstallation(
  environment: NodeJS.ProcessEnv,
  command?: string,
  dependencies: KiroInstallationDependencies = {},
) {
  const resolveExec =
    dependencies.resolveExecutable ??
    (() => resolveKiroExecutable({ environment, ...(command ? { command } : {}) }));
  const run =
    dependencies.run ??
    ((executable: string, args: readonly string[], timeout?: number) =>
      runInstallationCommand(executable, args, environment, timeout));

  let resolvedExecutable: string | undefined;

  return createInstallationManager({
    async check(): Promise<InstallationState> {
      const executable = resolveExec();
      resolvedExecutable = executable;
      const currentVersion = versionFromOutput(await run(executable, ["--version"]));

      let parsed: KiroUpdateCheckResult;
      try {
        const checkOutput = await run(executable, ["update", "--check"], 30_000);
        parsed = parseKiroUpdateCheckOutput(checkOutput, currentVersion);
      } catch {
        return {
          currentVersion,
          latestVersion: "Unknown",
          latestVersionKind: "unknown",
          updateAvailable: false,
          canUpdate: false,
          messageCode: "kiro-update-check-failed",
          notice: { ...UNKNOWN_LATEST_NOTICE },
          message: UNKNOWN_LATEST_NOTICE.en,
        };
      }

      if (parsed.latestVersionKind === "unknown") {
        return {
          currentVersion,
          latestVersion: "Unknown",
          latestVersionKind: "unknown",
          updateAvailable: false,
          canUpdate: false,
          messageCode: "kiro-native-updater",
          notice: { ...UNKNOWN_LATEST_NOTICE },
          message: UNKNOWN_LATEST_NOTICE.en,
        };
      }

      const canUpdate = await isStandaloneWritableInstall(executable, dependencies);
      return {
        currentVersion,
        latestVersion: parsed.latestVersion,
        updateAvailable: parsed.updateAvailable,
        canUpdate,
        ...(!canUpdate
          ? {
              messageCode: "kiro-manual-update",
              notice: { ...MANUAL_UPDATE_NOTICE },
              message: MANUAL_UPDATE_NOTICE.en,
            }
          : {}),
      };
    },
    async update(): Promise<void> {
      const executable = resolvedExecutable ?? resolveExec();
      await run(executable, ["update"], 300_000);
    },
  });
}
