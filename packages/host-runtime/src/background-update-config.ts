import { lstatSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

export const BACKGROUND_UPDATE_ENV = "CODEXHOST_BACKGROUND_UPDATE";
export const BACKGROUND_UPDATE_PREFERENCES_FILE = "background-update-v1.json";

const DISABLED_ENV_VALUES = /^(?:0|false|off|no|none)$/iu;
const MAX_PREFERENCES_FILE_BYTES = 16 * 1024;

function resolveBackgroundUpdateDataDirectory(environment: NodeJS.ProcessEnv): string {
  const explicit = environment.CODEXHOST_DATA_DIR?.trim();
  if (explicit) return path.resolve(explicit);
  const envHome =
    process.platform === "win32"
      ? environment.USERPROFILE?.trim() || environment.HOME?.trim()
      : environment.HOME?.trim();
  return path.join(envHome || os.homedir(), ".codexhost");
}

export function isBackgroundUpdateDisabledByEnvironment(
  environment: NodeJS.ProcessEnv = process.env,
): boolean {
  const explicit = environment[BACKGROUND_UPDATE_ENV];
  return explicit !== undefined && DISABLED_ENV_VALUES.test(explicit.trim());
}

export function isBackgroundUpdateDisabledByFile(
  environment: NodeJS.ProcessEnv = process.env,
): boolean {
  const filePath = path.join(
    resolveBackgroundUpdateDataDirectory(environment),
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

export function isBackgroundUpdateDisabled(environment: NodeJS.ProcessEnv = process.env): boolean {
  return (
    isBackgroundUpdateDisabledByEnvironment(environment) ||
    isBackgroundUpdateDisabledByFile(environment)
  );
}
