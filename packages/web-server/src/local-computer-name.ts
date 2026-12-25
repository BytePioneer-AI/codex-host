import { execFileSync } from "node:child_process";
import { hostname as osHostname } from "node:os";

export const LOCAL_COMPUTER_NAME_MAX_LENGTH = 120;
const SCUTIL_TIMEOUT_MS = 1_500;

/** Strip whitespace and any trailing `.local` mDNS suffix (case-insensitive). */
export function stripTrailingLocalSuffix(raw: string): string {
  const trimmed = raw.trim();
  const stripped = trimmed.replace(/\.local$/iu, "").trim();
  return stripped || trimmed;
}

/** Read the macOS friendly ComputerName from `scutil`, returning undefined on failure or empty output. */
export function readMacOsComputerName(): string | undefined {
  try {
    const out = execFileSync("scutil", ["--get", "ComputerName"], {
      encoding: "utf8",
      timeout: SCUTIL_TIMEOUT_MS,
      stdio: ["ignore", "pipe", "ignore"],
    });
    const trimmed = out.trim();
    return trimmed.length > 0 ? trimmed.slice(0, LOCAL_COMPUTER_NAME_MAX_LENGTH) : undefined;
  } catch {
    return undefined;
  }
}

export interface DefaultLocalComputerNameOptions {
  platform?: NodeJS.Platform;
  hostname?: () => string;
  readMacComputerName?: () => string | undefined;
}

/**
 * Derive the default display name for this computer:
 * - macOS: prefer `scutil --get ComputerName`, falling back to `os.hostname()` without `.local`.
 * - Other platforms: `os.hostname()` with any trailing `.local` suffix stripped.
 */
export function resolveDefaultLocalComputerName(
  options: DefaultLocalComputerNameOptions = {},
): string {
  const platform = options.platform ?? process.platform;
  if (platform === "darwin") {
    const readMac = options.readMacComputerName ?? readMacOsComputerName;
    const friendly = readMac()?.trim();
    if (friendly) {
      return friendly.slice(0, LOCAL_COMPUTER_NAME_MAX_LENGTH);
    }
  }
  const rawHost = (options.hostname ?? osHostname)();
  const normalized = stripTrailingLocalSuffix(rawHost);
  return normalized.slice(0, LOCAL_COMPUTER_NAME_MAX_LENGTH);
}

/** Normalize a user-supplied custom name; empty/blank input returns `null` to restore the default. */
export function normalizeCustomLocalComputerName(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  return trimmed.slice(0, LOCAL_COMPUTER_NAME_MAX_LENGTH);
}

export interface LocalComputerNameState {
  readonly localHostname: string;
  readonly localDefaultHostname: string;
  readonly localCustomName: string | null;
}

export interface LocalComputerNameStore {
  get(): LocalComputerNameState;
  set(name: string | null): LocalComputerNameState;
}

export function resolveLocalComputerNameState(
  customName: string | null | undefined,
  defaultName: string,
): LocalComputerNameState {
  const localDefaultHostname = defaultName.trim().slice(0, LOCAL_COMPUTER_NAME_MAX_LENGTH);
  const localCustomName = normalizeCustomLocalComputerName(customName);
  return {
    localHostname: localCustomName ?? localDefaultHostname,
    localDefaultHostname,
    localCustomName,
  };
}
