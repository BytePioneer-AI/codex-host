import path from "node:path";

import type { NativeSessionRef } from "@codexhost/shared-contracts";

/** The two stores understood by the official `agy` CLI. */
export type AntigravityAppDataDir = "antigravity-cli" | "antigravity";
export const DEFAULT_ANTIGRAVITY_APP_DATA_DIR: AntigravityAppDataDir = "antigravity-cli";
export const DESKTOP_ANTIGRAVITY_APP_DATA_DIR: AntigravityAppDataDir = "antigravity";
export const ANTIGRAVITY_SOURCE_KEYS = {
  [DEFAULT_ANTIGRAVITY_APP_DATA_DIR]: "antigravity-cli",
  [DESKTOP_ANTIGRAVITY_APP_DATA_DIR]: "antigravity-desktop",
} as const;

export function sourceKeyFromAppDataDir(appDataDir: AntigravityAppDataDir): string {
  return ANTIGRAVITY_SOURCE_KEYS[appDataDir];
}

export function appDataDirFromSourceKey(sourceKey: unknown): AntigravityAppDataDir | undefined {
  if (sourceKey === ANTIGRAVITY_SOURCE_KEYS[DEFAULT_ANTIGRAVITY_APP_DATA_DIR])
    return DEFAULT_ANTIGRAVITY_APP_DATA_DIR;
  if (sourceKey === ANTIGRAVITY_SOURCE_KEYS[DESKTOP_ANTIGRAVITY_APP_DATA_DIR])
    return DESKTOP_ANTIGRAVITY_APP_DATA_DIR;
  return undefined;
}

export function normalizeAntigravityAppDataDir(value: unknown): AntigravityAppDataDir {
  return value === DESKTOP_ANTIGRAVITY_APP_DATA_DIR
    ? DESKTOP_ANTIGRAVITY_APP_DATA_DIR
    : DEFAULT_ANTIGRAVITY_APP_DATA_DIR;
}

export function appDataDirFromNativeRef(ref: NativeSessionRef | undefined): AntigravityAppDataDir {
  const byKey = appDataDirFromSourceKey(
    (ref as (NativeSessionRef & { sourceKey?: unknown }) | undefined)?.sourceKey,
  );
  if (byKey) {
    return byKey;
  }
  const locator = ref?.locator;
  if (!locator || typeof locator !== "object" || Array.isArray(locator))
    return DEFAULT_ANTIGRAVITY_APP_DATA_DIR;
  return normalizeAntigravityAppDataDir(locator.appDataDir);
}

export function antigravityStoreRoot(
  home: string,
  appDataDir: AntigravityAppDataDir = DEFAULT_ANTIGRAVITY_APP_DATA_DIR,
): string {
  return path.join(home, ".gemini", appDataDir);
}
