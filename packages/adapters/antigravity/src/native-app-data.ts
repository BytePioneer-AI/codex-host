import os from "node:os";
import path from "node:path";

export const ANTIGRAVITY_CLI_APP_DATA_DIR = "antigravity-cli" as const;
export const ANTIGRAVITY_DESKTOP_APP_DATA_DIR = "antigravity" as const;

export type AntigravityAppDataDir =
  typeof ANTIGRAVITY_CLI_APP_DATA_DIR | typeof ANTIGRAVITY_DESKTOP_APP_DATA_DIR;

export function isAntigravityAppDataDir(value: unknown): value is AntigravityAppDataDir {
  return value === ANTIGRAVITY_CLI_APP_DATA_DIR || value === ANTIGRAVITY_DESKTOP_APP_DATA_DIR;
}

export function assertAntigravityAppDataDir(
  appDataDir: AntigravityAppDataDir = ANTIGRAVITY_CLI_APP_DATA_DIR,
): AntigravityAppDataDir {
  if (!isAntigravityAppDataDir(appDataDir)) {
    throw new Error("Invalid Antigravity appDataDir");
  }
  return appDataDir;
}

export function antigravityLocatorRecord(locator: unknown): Record<string, unknown> {
  return locator && typeof locator === "object" && !Array.isArray(locator)
    ? (locator as Record<string, unknown>)
    : {};
}

/**
 * Returns the canonical app data directory encoded in `locator`, the CLI default when
 * omitted, or `null` when `locator.appDataDir` is present with an unsupported value.
 */
export function readAntigravityLocatorAppDataDir(locator: unknown): AntigravityAppDataDir | null {
  const value = antigravityLocatorRecord(locator).appDataDir;
  if (value === undefined) return ANTIGRAVITY_CLI_APP_DATA_DIR;
  return isAntigravityAppDataDir(value) ? value : null;
}

export function resolveAntigravityAppDataDir(locator: unknown): AntigravityAppDataDir {
  const parsed = readAntigravityLocatorAppDataDir(locator);
  if (parsed === null) throw new Error("Invalid Antigravity appDataDir");
  return parsed;
}

export function antigravityAppDataRoot(
  home = os.homedir(),
  appDataDir: AntigravityAppDataDir = ANTIGRAVITY_CLI_APP_DATA_DIR,
): string {
  return path.join(home, ".gemini", assertAntigravityAppDataDir(appDataDir));
}

export function antigravityConversationDbPath(
  id: string,
  home = os.homedir(),
  appDataDir: AntigravityAppDataDir = ANTIGRAVITY_CLI_APP_DATA_DIR,
): string {
  return path.join(antigravityAppDataRoot(home, appDataDir), "conversations", `${id}.db`);
}

export function antigravitySummariesDbPath(
  home = os.homedir(),
  appDataDir: AntigravityAppDataDir = ANTIGRAVITY_CLI_APP_DATA_DIR,
): string {
  return path.join(antigravityAppDataRoot(home, appDataDir), "conversation_summaries.db");
}

export function antigravityBrainRoot(
  home = os.homedir(),
  appDataDir: AntigravityAppDataDir = ANTIGRAVITY_CLI_APP_DATA_DIR,
): string {
  return path.join(antigravityAppDataRoot(home, appDataDir), "brain");
}

export function antigravityBrainDirPath(
  id: string,
  home = os.homedir(),
  appDataDir: AntigravityAppDataDir = ANTIGRAVITY_CLI_APP_DATA_DIR,
): string {
  return path.join(antigravityBrainRoot(home, appDataDir), id);
}

export function antigravityTranscriptPath(
  id: string,
  home = os.homedir(),
  appDataDir: AntigravityAppDataDir = ANTIGRAVITY_CLI_APP_DATA_DIR,
): string {
  return path.join(
    antigravityBrainDirPath(id, home, appDataDir),
    ".system_generated",
    "logs",
    "transcript.jsonl",
  );
}
