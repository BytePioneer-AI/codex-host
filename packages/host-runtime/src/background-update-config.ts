import { lstatSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

export const BACKGROUND_UPDATE_ENV = "CODEXHOST_BACKGROUND_UPDATE";
export const BACKGROUND_UPDATE_PREFERENCES_FILE = "background-update-v1.json";

const DISABLED_ENV_VALUES = /^(?:0|false|off|no|none)$/iu;
const MAX_PREFERENCES_FILE_BYTES = 16 * 1024;

function readEnvironmentValue(
  environment: NodeJS.ProcessEnv,
  name: string,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  const direct = environment[name];
  if (direct !== undefined || platform !== "win32") return direct;
  const target = name.toUpperCase();
  for (const [key, value] of Object.entries(environment)) {
    if (key.toUpperCase() === target) return value;
  }
  return undefined;
}

function resolveBackgroundUpdateDataDirectory(
  environment: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): string {
  const explicit = readEnvironmentValue(environment, "CODEXHOST_DATA_DIR", platform)?.trim();
  if (explicit) return path.resolve(explicit);
  const envHome =
    platform === "win32"
      ? readEnvironmentValue(environment, "USERPROFILE", platform)?.trim() ||
        readEnvironmentValue(environment, "HOME", platform)?.trim()
      : environment.HOME?.trim();
  return path.join(envHome || os.homedir(), ".codexhost");
}

export function isBackgroundUpdateDisabledByEnvironment(
  environment: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const explicit = readEnvironmentValue(environment, BACKGROUND_UPDATE_ENV, platform);
  return explicit !== undefined && DISABLED_ENV_VALUES.test(explicit.trim());
}

export function isBackgroundUpdateDisabledByFile(
  environment: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const filePath = path.join(
    resolveBackgroundUpdateDataDirectory(environment, platform),
    BACKGROUND_UPDATE_PREFERENCES_FILE,
  );
  try {
    const meta = lstatSync(filePath);
    if (!meta.isFile() || meta.isSymbolicLink() || meta.size > MAX_PREFERENCES_FILE_BYTES) {
      return false;
    }
    const parsed = JSON.parse(readFileSync(filePath, "utf8")) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return false;
    }
    const record = parsed as { version?: unknown; enabled?: unknown };
    if (record.version !== undefined && record.version !== 1) {
      return false;
    }
    return record.enabled === false;
  } catch {
    return false;
  }
}

export function isBackgroundUpdateDisabled(
  environment: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): boolean {
  return (
    isBackgroundUpdateDisabledByEnvironment(environment, platform) ||
    isBackgroundUpdateDisabledByFile(environment, platform)
  );
}
