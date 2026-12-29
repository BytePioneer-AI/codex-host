import { stat } from "node:fs/promises";

import type { ResolvedSourcesResult } from "./sources.js";

export interface SiteIndexFingerprint {
  readonly paths: readonly string[];
  readonly stamps: readonly (string | null)[];
}

async function stamp(file: string): Promise<string | null> {
  try {
    const { size, mtimeMs, ino } = await stat(file);
    return `${ino}:${size}:${mtimeMs}`;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return null;
    if (code === "EACCES" || code === "EPERM" || code === "ELOOP" || code === "ENAMETOOLONG") {
      return `error:${code}`;
    }
    throw error;
  }
}

// Discovery records profile registries, Chromium roots and candidate DB paths (even
// missing ones). A warm lookup need not enumerate directories or parse profiles again.
export async function captureSiteIndexFingerprint(
  discoveryPaths: Set<string>,
  { sources }: ResolvedSourcesResult,
): Promise<SiteIndexFingerprint> {
  for (const source of sources) {
    for (const { cookieDbPath } of source.profiles) {
      discoveryPaths.add(cookieDbPath);
      discoveryPaths.add(`${cookieDbPath}-wal`);
    }
  }
  const paths = [...discoveryPaths];
  return { paths, stamps: await Promise.all(paths.map(stamp)) };
}

export async function siteIndexChanged({ paths, stamps }: SiteIndexFingerprint): Promise<boolean> {
  const current = await Promise.all(paths.map(stamp));
  return current.some((value, i) => value !== stamps[i]);
}
