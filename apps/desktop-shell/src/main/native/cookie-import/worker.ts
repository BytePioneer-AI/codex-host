import { isMainThread, parentPort, workerData } from "node:worker_threads";

import type {
  SidebarBrowserCookieOffer,
  SidebarBrowserImportSitesResult,
  SidebarBrowserImportSourcesResult,
  SidebarCookieBrowserId,
  SidebarCookieBrowserProfile,
  SidebarCookieBrowserSource,
} from "../../../shared/contracts.js";
import {
  hasMatchingChromiumCookies,
  readChromiumCookiesForSites,
  scanChromiumSites,
} from "./chromium.js";
import { readFirefoxCookiesForSites, scanFirefoxSites } from "./firefox.js";
import { KeychainError, readMacosSafeStoragePassword } from "./keychain.js";
import {
  discoverBrowserSourcesDetailed,
  resolveBrowserProfile,
  type SourceDiscoveryEnv,
} from "./sources.js";
import {
  captureSiteIndexFingerprint,
  type SiteIndexFingerprint,
} from "./site-index-fingerprint.js";
import type { ExtractedCookie } from "./types.js";

export type CookieImportWorkerTask = (
  | {
      readonly kind: "listSources";
      readonly nowMs?: number;
      readonly env?: Partial<SourceDiscoveryEnv>;
    }
  | {
      readonly kind: "listSites";
      readonly browserId: SidebarCookieBrowserId;
      readonly profileId: string;
      readonly nowMs?: number;
      readonly env?: Partial<SourceDiscoveryEnv>;
    }
  | {
      readonly kind: "buildSiteIndex";
      readonly nowMs?: number;
      readonly env?: Partial<SourceDiscoveryEnv>;
    }
  | {
      readonly kind: "extractCookies";
      readonly browserId: SidebarCookieBrowserId;
      readonly profileId: string;
      readonly sites: readonly string[];
      readonly nowMs?: number;
      readonly env?: Partial<SourceDiscoveryEnv>;
    }
) & {
  readonly tempDir?: string;
};

export interface SiteIndexEntry extends SidebarBrowserCookieOffer {
  readonly lastUsedAt: number;
}

export interface BuildSiteIndexTaskData {
  readonly entries: readonly SiteIndexEntry[];
  readonly fingerprint: SiteIndexFingerprint;
  readonly failedProfiles: readonly Pick<SiteIndexEntry, "browserId" | "profileId">[];
}

export interface ExtractCookiesTaskData {
  readonly browserLabel: string;
  readonly profileName: string;
  readonly cookies: readonly ExtractedCookie[];
  readonly skippedCookieCount: number;
}

export type CookieImportWorkerTaskData<T extends CookieImportWorkerTask> = T extends {
  kind: "listSources";
}
  ? SidebarBrowserImportSourcesResult
  : T extends { kind: "listSites" }
    ? SidebarBrowserImportSitesResult
    : T extends { kind: "buildSiteIndex" }
      ? BuildSiteIndexTaskData
      : ExtractCookiesTaskData;

export type CookieImportWorkerErrorCode =
  "cancelled" | "keychain_denied" | "keychain_not_found" | "failed";

export type CookieImportWorkerResponse<T = unknown> =
  | { readonly ok: true; readonly data: T }
  | {
      readonly ok: false;
      readonly code: CookieImportWorkerErrorCode;
      readonly message: string;
    };

export interface WorkerExecutionDeps {
  readonly readKeychainPassword?: (serviceName: string, signal: AbortSignal) => Promise<string>;
  readonly onKeychainPid?: (pid: number | null) => void;
}

export async function executeCookieImportTask(
  task: CookieImportWorkerTask,
  signal: AbortSignal,
  deps: WorkerExecutionDeps = {},
): Promise<CookieImportWorkerResponse> {
  if (signal.aborted) {
    return { ok: false, code: "cancelled", message: "Operation cancelled" };
  }

  try {
    if (task.kind === "listSources") {
      const nowMs = task.nowMs ?? Date.now();
      const detailed = discoverBrowserSourcesDetailed(task.env);
      const sources: SidebarCookieBrowserSource[] = [];

      for (const source of detailed.sources) {
        if (signal.aborted) {
          return { ok: false, code: "cancelled", message: "Operation cancelled" };
        }
        const profiles: SidebarCookieBrowserProfile[] = [];
        if (source.available) {
          for (const profile of source.profiles) {
            if (signal.aborted) {
              return { ok: false, code: "cancelled", message: "Operation cancelled" };
            }
            let siteCount = 0;
            try {
              const scan =
                profile.engine === "chromium"
                  ? scanChromiumSites(profile.cookieDbPath, nowMs, undefined, task.tempDir)
                  : scanFirefoxSites(profile.cookieDbPath, nowMs, undefined, task.tempDir);
              siteCount = scan.sites.length;
            } catch {
              siteCount = 0;
            }
            profiles.push({
              id: profile.id,
              name: profile.name,
              ...(profile.isDefault ? { isDefault: true } : {}),
              ...(profile.email ? { email: profile.email } : {}),
              siteCount,
            });
          }
        }
        sources.push({
          browserId: source.browserId,
          label: source.label,
          available: source.available,
          requiresKeychain: source.requiresKeychain,
          ...(source.unavailableReason ? { unavailableReason: source.unavailableReason } : {}),
          ...(source.keychainItem ? { keychainItem: source.keychainItem } : {}),
          profiles,
        });
      }

      const result: SidebarBrowserImportSourcesResult = {
        platform: detailed.platform,
        sources,
      };
      return { ok: true, data: result };
    }

    if (task.kind === "buildSiteIndex") {
      const nowMs = task.nowMs ?? Date.now();
      const paths = new Set<string>();
      const detailed = discoverBrowserSourcesDetailed(task.env, paths);
      // Stamp before copying so writes during a scan invalidate its result on the next lookup.
      const fingerprint = await captureSiteIndexFingerprint(paths, detailed);
      const failedProfiles: Pick<SiteIndexEntry, "browserId" | "profileId">[] = [];
      const bestBySite = new Map<string, SiteIndexEntry>();

      for (const source of detailed.sources) {
        if (!source.available) {
          continue;
        }
        for (const profile of source.profiles) {
          if (signal.aborted) {
            return { ok: false, code: "cancelled", message: "Operation cancelled" };
          }
          try {
            const scan =
              profile.engine === "chromium"
                ? scanChromiumSites(profile.cookieDbPath, nowMs, undefined, task.tempDir)
                : scanFirefoxSites(profile.cookieDbPath, nowMs, undefined, task.tempDir);
            for (const summary of scan.sites) {
              if (summary.group === "sensitive") continue;
              const existing = bestBySite.get(summary.site);
              if (!existing || summary.lastUsedAt > existing.lastUsedAt) {
                bestBySite.set(summary.site, {
                  site: summary.site,
                  browserId: source.browserId,
                  browserLabel: source.label,
                  profileId: profile.id,
                  profileName: profile.name,
                  requiresKeychain: source.requiresKeychain,
                  ...(source.keychainItem ? { keychainItem: source.keychainItem } : {}),
                  cookieCount: summary.cookieCount,
                  lastUsedAt: summary.lastUsedAt,
                });
              }
            }
          } catch {
            failedProfiles.push({ browserId: source.browserId, profileId: profile.id });
          }
        }
      }

      const data: BuildSiteIndexTaskData = {
        entries: [...bestBySite.values()],
        fingerprint,
        failedProfiles,
      };
      return { ok: true, data };
    }

    const resolved = resolveBrowserProfile(task.browserId, task.profileId, task.env);
    if (!resolved) {
      return {
        ok: false,
        code: "failed",
        message: "Selected browser profile is unavailable or does not contain a cookie database",
      };
    }

    const nowMs = task.nowMs ?? Date.now();
    const { source, profile } = resolved;

    if (task.kind === "listSites") {
      const scan =
        profile.engine === "chromium"
          ? scanChromiumSites(profile.cookieDbPath, nowMs, undefined, task.tempDir)
          : scanFirefoxSites(profile.cookieDbPath, nowMs, undefined, task.tempDir);
      const result: SidebarBrowserImportSitesResult = {
        browserId: task.browserId,
        profileId: task.profileId,
        sites: scan.sites,
        skippedGoogleCount: scan.skippedGoogleCount,
      };
      return { ok: true, data: result };
    }

    if (profile.engine === "chromium") {
      if (!profile.keychainService) {
        return {
          ok: false,
          code: "failed",
          message: "Chromium decryption is not supported on this platform",
        };
      }
      if (!hasMatchingChromiumCookies(profile.cookieDbPath, task.sites, nowMs, task.tempDir)) {
        const data: ExtractCookiesTaskData = {
          browserLabel: source.label,
          profileName: profile.name,
          cookies: [],
          skippedCookieCount: 0,
        };
        return { ok: true, data };
      }
      const readPassword =
        deps.readKeychainPassword ??
        ((service, abortSignal) =>
          readMacosSafeStoragePassword(service, {
            signal: abortSignal,
            onChildPid: deps.onKeychainPid,
          }));
      const password = await readPassword(profile.keychainService, signal);
      if (signal.aborted) {
        return { ok: false, code: "cancelled", message: "Operation cancelled" };
      }
      const extracted = readChromiumCookiesForSites(
        profile.cookieDbPath,
        task.sites,
        password,
        nowMs,
        task.tempDir,
      );
      const data: ExtractCookiesTaskData = {
        browserLabel: source.label,
        profileName: profile.name,
        cookies: extracted.cookies,
        skippedCookieCount: extracted.skippedCookieCount,
      };
      return { ok: true, data };
    }

    const extracted = readFirefoxCookiesForSites(
      profile.cookieDbPath,
      task.sites,
      nowMs,
      task.tempDir,
    );
    const data: ExtractCookiesTaskData = {
      browserLabel: source.label,
      profileName: profile.name,
      cookies: extracted.cookies,
      skippedCookieCount: extracted.skippedCookieCount,
    };
    return { ok: true, data };
  } catch (error) {
    if (signal.aborted) {
      return { ok: false, code: "cancelled", message: "Operation cancelled" };
    }
    if (error instanceof KeychainError) {
      return { ok: false, code: error.code, message: error.message };
    }
    const message = error instanceof Error ? error.message : String(error);
    return { ok: false, code: "failed", message };
  }
}

if (!isMainThread && parentPort && workerData && typeof workerData === "object") {
  const port = parentPort;
  const abortController = new AbortController();
  port.on("message", (msg: unknown) => {
    if (msg && typeof msg === "object" && (msg as { type?: unknown }).type === "cancel") {
      abortController.abort();
    }
  });

  void executeCookieImportTask(workerData as CookieImportWorkerTask, abortController.signal, {
    onKeychainPid(pid) {
      try {
        port.postMessage({ type: "keychain-pid", pid });
      } catch {
        // Parent may already have terminated this worker.
      }
    },
  }).then((response) => {
    try {
      port.postMessage(response);
    } catch {
      // Parent may already have terminated this worker.
    }
    port.close();
  });
}
