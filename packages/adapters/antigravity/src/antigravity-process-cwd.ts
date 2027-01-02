import { statSync } from "node:fs";
import os from "node:os";

/** Return whether a path is a Windows WSL UNC path. */
export function isWindowsWslUncPath(value: string): boolean {
  const normalized = value.replaceAll("/", "\\").replace(/^\\\\\?\\UNC\\/iu, "\\\\");
  return /^\\\\(?:wsl\.localhost|wsl\$)\\[^\\]+(?:\\|$)/iu.test(normalized);
}

function isUncPath(value: string): boolean {
  return /^[\\/]{2}/u.test(value);
}

function readEnvValue(
  environment: NodeJS.ProcessEnv | undefined,
  name: string,
): string | undefined {
  if (!environment) return undefined;
  const direct = environment[name]?.trim();
  if (direct) return direct;
  const upper = name.toUpperCase();
  for (const [key, value] of Object.entries(environment)) {
    if (key.toUpperCase() === upper) {
      const trimmed = value?.trim();
      if (trimmed) return trimmed;
    }
  }
  return undefined;
}

function isExistingLocalDirectory(candidate: string): boolean {
  if (isUncPath(candidate)) return false;
  try {
    return statSync(candidate).isDirectory();
  } catch {
    return false;
  }
}

function readFallbackDirectory(read: () => string): string | undefined {
  try {
    return read().trim() || undefined;
  } catch {
    return undefined;
  }
}

/**
 * Windows agy selects its credential backend from the process cwd. Keep WSL
 * UNC paths for ACP session parameters, but start the process from a local
 * Windows directory so the Windows credential manager remains in use.
 */
export function resolveAntigravityProcessCwd(
  cwd: string,
  environment: NodeJS.ProcessEnv | undefined,
  platform: NodeJS.Platform = process.platform,
): string {
  if (platform !== "win32" || !isWindowsWslUncPath(cwd)) return cwd;

  const userProfile = readEnvValue(environment, "USERPROFILE");
  const homeDrive = readEnvValue(environment, "HOMEDRIVE");
  const homePath = readEnvValue(environment, "HOMEPATH");
  const candidates = [
    userProfile,
    homeDrive && homePath ? `${homeDrive}${homePath}` : undefined,
    readFallbackDirectory(() => os.homedir()),
    readFallbackDirectory(() => os.tmpdir()),
  ].filter((candidate): candidate is string => Boolean(candidate));
  return candidates.find((candidate) => isExistingLocalDirectory(candidate)) ?? os.tmpdir();
}
