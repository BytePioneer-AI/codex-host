import fs from "node:fs";
import path from "node:path";

import type { Cookie, CookiesGetFilter, CookiesSetDetails } from "electron";

import { isSidebarCookieBrowserId } from "../../../shared/contracts.js";
import type {
  NativeSidebarCookieImportController,
  ShellCoreHostContext,
  SidebarBrowserCookieOffer,
  SidebarBrowserImportRunResult,
  SidebarBrowserImportSitesResult,
  SidebarBrowserImportSourcesResult,
  SidebarBrowserImportedSiteRecord,
  SidebarCookieBrowserId,
} from "../../../shared/contracts.js";
import { createCachedBrowserIconResolver } from "./browser-icons.js";
import { createCollabCookieSyncClient, type CollabCookieSyncClient } from "./collab-sync.js";
import { importTargets, isBlockedGoogleSite, isSensitiveSite, registrableSite } from "./domain.js";
import { siteIndexChanged, type SiteIndexFingerprint } from "./site-index-fingerprint.js";
import type { SourceDiscoveryEnv } from "./sources.js";
import type { ExtractedCookie } from "./types.js";
import { cleanupStaleCookieDbTempDirs, removeCookieDbTempDir } from "./sqlite-copy.js";
import {
  createCookieImportTaskRunner,
  type ActiveCookieWorkerEntry,
  type CookieImportTaskRunner,
} from "./worker-runner.js";

export const IMPORTED_SITES_METADATA_FILE = "sidebar-browser-imported-sites.json";
export const SITE_INDEX_MAX_AGE_MS = 2 * 60 * 1000;

export interface SidebarCookieSessionLike {
  readonly cookies: {
    get(filter: CookiesGetFilter): Promise<Cookie[]>;
    set(details: CookiesSetDetails): Promise<void>;
    remove(url: string, name: string): Promise<void>;
    flushStore(): Promise<void>;
  };
}

export interface SidebarCookieImportControllerDeps {
  getSidebarSession(): SidebarCookieSessionLike;
  now?: () => number;
  runWorkerTask?: CookieImportTaskRunner;
  discoveryEnv?: Partial<SourceDiscoveryEnv>;
  resolveBrowserIcon?: (browserId: SidebarCookieBrowserId) => Promise<string | undefined>;
  getHomeLogin?: () => string | null;
  collabCookieSync?: CollabCookieSyncClient;
  suppressMirrorSites?: (sites: readonly string[]) => () => void;
  onCleanupSync?: () => void;
}

export type SidebarCookieImportController = NativeSidebarCookieImportController;

interface PersistedImportedSitesFile {
  readonly version: 1;
  readonly sites: SidebarBrowserImportedSiteRecord[];
}

function readImportedSitesStore(filePath: string): SidebarBrowserImportedSiteRecord[] {
  try {
    if (!fs.existsSync(filePath)) {
      return [];
    }
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8")) as {
      version?: unknown;
      sites?: unknown;
    };
    if (!Array.isArray(parsed?.sites)) {
      return [];
    }
    const records: SidebarBrowserImportedSiteRecord[] = [];
    for (const item of parsed.sites) {
      if (!item || typeof item !== "object") {
        continue;
      }
      const rec = item as Record<string, unknown>;
      if (
        typeof rec.site === "string" &&
        rec.site.length > 0 &&
        isSidebarCookieBrowserId(rec.browserId) &&
        typeof rec.browserLabel === "string" &&
        typeof rec.profileId === "string" &&
        typeof rec.profileName === "string" &&
        typeof rec.importedAt === "number" &&
        Number.isFinite(rec.importedAt) &&
        typeof rec.cookieCount === "number" &&
        Number.isFinite(rec.cookieCount)
      ) {
        records.push({
          site: rec.site,
          browserId: rec.browserId,
          browserLabel: rec.browserLabel,
          profileId: rec.profileId,
          profileName: rec.profileName,
          importedAt: rec.importedAt,
          cookieCount: rec.cookieCount,
        });
      }
    }
    records.sort((a, b) => b.importedAt - a.importedAt || a.site.localeCompare(b.site));
    return records;
  } catch {
    return [];
  }
}

function writeImportedSitesStore(
  filePath: string,
  records: readonly SidebarBrowserImportedSiteRecord[],
): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const payload: PersistedImportedSitesFile = {
    version: 1,
    sites: [...records].sort((a, b) => b.importedAt - a.importedAt || a.site.localeCompare(b.site)),
  };
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(payload, null, 2), { encoding: "utf8", mode: 0o600 });
  fs.renameSync(tmpPath, filePath);
  try {
    fs.chmodSync(filePath, 0o600);
  } catch {
    // Ignore chmod failures on Windows.
  }
}

/**
 * Converts an extracted cookie into Electron `CookiesSetDetails`.
 * Host-only cookies (no leading `.`, and unconditionally all `__Host-` cookies)
 * omit `domain` so Electron stores them as strict host-only cookies.
 */
export function buildElectronCookieSetDetails(cookie: ExtractedCookie): CookiesSetDetails | null {
  const cleanHost = cookie.hostKey.replace(/^\.+/, "").trim();
  if (cleanHost.length === 0) {
    return null;
  }
  const cookiePath = cookie.path && cookie.path.startsWith("/") ? cookie.path : "/";
  const isHostPrefix = cookie.name.startsWith("__Host-");
  const isSecurePrefix = cookie.name.startsWith("__Secure-");
  const scheme = cookie.secure || isHostPrefix || isSecurePrefix ? "https" : "http";
  const url = `${scheme}://${cleanHost}${cookiePath}`;
  const includeDomain = cookie.hostKey.startsWith(".") && !isHostPrefix;

  return {
    url,
    name: cookie.name,
    value: cookie.value,
    path: cookiePath,
    secure: cookie.secure,
    httpOnly: cookie.httpOnly,
    sameSite: cookie.sameSite,
    ...(includeDomain ? { domain: cookie.hostKey } : {}),
    ...(cookie.expirationDate !== undefined ? { expirationDate: cookie.expirationDate } : {}),
  };
}

function buildCookieRemovalUrl(cookie: Cookie): string | null {
  const cleanHost = (cookie.domain ?? "").replace(/^\.+/, "").trim();
  if (cleanHost.length === 0) {
    return null;
  }
  const cookiePath = cookie.path && cookie.path.startsWith("/") ? cookie.path : "/";
  const scheme = cookie.secure ? "https" : "http";
  return `${scheme}://${cleanHost}${cookiePath}`;
}

function isCookieUnexpired(cookie: Cookie, nowSec: number): boolean {
  if (cookie.expirationDate === undefined || cookie.expirationDate === null) {
    return true;
  }
  if (!Number.isFinite(cookie.expirationDate)) {
    return true;
  }
  if (cookie.session === true && cookie.expirationDate <= 0) {
    return true;
  }
  return cookie.expirationDate > nowSec;
}

function parseOfferSite(rawUrl: string): string | null {
  if (typeof rawUrl !== "string") {
    return null;
  }
  const trimmed = rawUrl.trim();
  if (trimmed.length === 0) {
    return null;
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return null;
  }
  if (parsed.username !== "" || parsed.password !== "") {
    return null;
  }
  const site = registrableSite(parsed.hostname);
  // The single-site shortcut bypasses the manual sensitive-site selection step.
  if (!site || isBlockedGoogleSite(site) || isSensitiveSite(site)) {
    return null;
  }
  return site;
}

export function createSidebarCookieImportController(
  ctx: Pick<ShellCoreHostContext, "dataDir">,
  deps: SidebarCookieImportControllerDeps,
): SidebarCookieImportController {
  cleanupStaleCookieDbTempDirs();

  const activeWorkers = new Set<ActiveCookieWorkerEntry>();
  const activeTaskControllers = new Set<AbortController>();
  const now = deps.now ?? (() => Date.now());
  const runWorkerTask =
    deps.runWorkerTask ??
    createCookieImportTaskRunner(undefined, {
      onWorkerStart(entry) {
        activeWorkers.add(entry);
      },
      onWorkerExit(entry) {
        activeWorkers.delete(entry);
      },
    });
  const resolveBrowserIcon: (browserId: SidebarCookieBrowserId) => Promise<string | undefined> =
    deps.resolveBrowserIcon ??
    (deps.discoveryEnv ? async () => undefined : createCachedBrowserIconResolver());
  const collabCookieSync =
    deps.collabCookieSync ??
    (deps.getHomeLogin
      ? createCollabCookieSyncClient({ getHomeLogin: deps.getHomeLogin })
      : undefined);
  const metadataPath = path.join(ctx.dataDir, IMPORTED_SITES_METADATA_FILE);

  let activeImportController: AbortController | null = null;
  let activeImportDone: Promise<void> | null = null;
  let siteIndex: Map<string, SidebarBrowserCookieOffer> | null = null;
  let siteIndexUpdatedAt = 0;
  let fingerprint: SiteIndexFingerprint | undefined;
  let refreshGeneration = 0;
  let inflightSiteIndex: Promise<Map<string, SidebarBrowserCookieOffer>> | null = null;

  const refreshSiteIndex = (): Promise<Map<string, SidebarBrowserCookieOffer>> => {
    if (inflightSiteIndex) {
      return inflightSiteIndex;
    }
    const controller = new AbortController();
    activeTaskControllers.add(controller);
    const generation = refreshGeneration;
    const pending = (async () => {
      try {
        const response = await runWorkerTask(
          {
            kind: "buildSiteIndex",
            nowMs: now(),
            ...(deps.discoveryEnv ? { env: deps.discoveryEnv } : {}),
          },
          controller.signal,
        );
        if (response.ok && !controller.signal.aborted) {
          const next = new Map<string, SidebarBrowserCookieOffer>();
          for (const entry of response.data.entries) {
            next.set(entry.site, {
              site: entry.site,
              browserId: entry.browserId,
              browserLabel: entry.browserLabel,
              profileId: entry.profileId,
              profileName: entry.profileName,
              requiresKeychain: entry.requiresKeychain,
              ...(entry.keychainItem ? { keychainItem: entry.keychainItem } : {}),
              cookieCount: entry.cookieCount,
            });
          }
          // A locked profile is not evidence that its cookies disappeared.
          if (siteIndex && response.data.failedProfiles.length > 0) {
            for (const [site, offer] of siteIndex) {
              if (
                !next.has(site) &&
                response.data.failedProfiles.some(
                  (p) => p.browserId === offer.browserId && p.profileId === offer.profileId,
                )
              ) {
                next.set(site, offer);
              }
            }
          }
          siteIndex = next;
          fingerprint = generation === refreshGeneration ? response.data.fingerprint : undefined;
          siteIndexUpdatedAt = now();
          return next;
        }
      } catch {
        // Keep existing cached index on transient scan failures.
      }
      return siteIndex ?? new Map<string, SidebarBrowserCookieOffer>();
    })().finally(() => {
      activeTaskControllers.delete(controller);
      if (inflightSiteIndex === pending) {
        inflightSiteIndex = null;
      }
    });
    inflightSiteIndex = pending;
    return pending;
  };

  let probe: Promise<boolean> | undefined;
  const getSiteIndex = async (): Promise<Map<string, SidebarBrowserCookieOffer>> => {
    const cached = siteIndex;
    if (!cached) return refreshSiteIndex();
    if (inflightSiteIndex) return cached;

    const age = now() - siteIndexUpdatedAt;
    if (!fingerprint || age < 0 || age >= SITE_INDEX_MAX_AGE_MS) {
      void refreshSiteIndex();
    } else {
      probe ??= siteIndexChanged(fingerprint)
        .catch(() => false)
        .finally(() => {
          probe = undefined;
        });
      if ((await probe) && cached === siteIndex && !disposed) void refreshSiteIndex();
    }
    return cached;
  };

  let disposed = false;

  const cancelActiveImport = async (): Promise<void> => {
    const controller = activeImportController;
    const done = activeImportDone;
    if (controller) {
      controller.abort();
    }
    if (done) {
      try {
        await done;
      } catch {
        // Ignore cancellation rejection from prior run.
      }
    }
  };

  const cleanupSync = (): void => {
    disposed = true;
    deps.onCleanupSync?.();
    for (const controller of activeTaskControllers) {
      controller.abort();
    }
    activeTaskControllers.clear();
    for (const entry of activeWorkers) {
      if (entry.keychainPid !== null) {
        try {
          process.kill(entry.keychainPid, "SIGTERM");
        } catch {
          // Process already exited or cannot be signalled.
        }
        entry.keychainPid = null;
      }
      try {
        void entry.worker.terminate();
      } catch {
        // Worker already exited.
      }
      removeCookieDbTempDir(entry.tempDir);
    }
    activeWorkers.clear();
  };

  return {
    async listSources(): Promise<SidebarBrowserImportSourcesResult> {
      const controller = new AbortController();
      activeTaskControllers.add(controller);
      let response;
      try {
        response = await runWorkerTask(
          {
            kind: "listSources",
            nowMs: now(),
            ...(deps.discoveryEnv ? { env: deps.discoveryEnv } : {}),
          },
          controller.signal,
        );
      } finally {
        activeTaskControllers.delete(controller);
      }
      if (!response.ok) {
        throw new Error(response.message);
      }
      // An explicit source refresh also invalidates any in-flight offer snapshot.
      refreshGeneration++;
      fingerprint = undefined;
      const sources = await Promise.all(
        response.data.sources.map(async (source) => {
          let iconDataUrl: string | undefined;
          try {
            iconDataUrl = await resolveBrowserIcon(source.browserId);
          } catch {
            iconDataUrl = undefined;
          }
          return iconDataUrl ? { ...source, iconDataUrl } : source;
        }),
      );
      return {
        ...response.data,
        sources,
      };
    },

    async listSites(
      browserId: SidebarCookieBrowserId,
      profileId: string,
    ): Promise<SidebarBrowserImportSitesResult> {
      const controller = new AbortController();
      activeTaskControllers.add(controller);
      let response;
      try {
        response = await runWorkerTask(
          {
            kind: "listSites",
            browserId,
            profileId,
            nowMs: now(),
            ...(deps.discoveryEnv ? { env: deps.discoveryEnv } : {}),
          },
          controller.signal,
        );
      } finally {
        activeTaskControllers.delete(controller);
      }
      if (!response.ok) {
        throw new Error(response.message);
      }
      const importedSet = new Set(readImportedSitesStore(metadataPath).map((item) => item.site));
      return {
        ...response.data,
        sites: response.data.sites.map((site) => ({
          ...site,
          alreadyImported: importedSet.has(site.site),
        })),
      };
    },

    async importSites(
      browserId: SidebarCookieBrowserId,
      profileId: string,
      sites: readonly string[],
    ): Promise<SidebarBrowserImportRunResult> {
      await cancelActiveImport();

      const requestedSites = [...importTargets(sites)];
      if (requestedSites.length === 0) {
        return {
          status: "empty",
          importedSites: [],
          importedCookieCount: 0,
          skippedCookieCount: 0,
          failedSites: [],
        };
      }

      const abortController = new AbortController();
      activeImportController = abortController;
      activeTaskControllers.add(abortController);

      let resolveDone!: () => void;
      const donePromise = new Promise<void>((resolve) => {
        resolveDone = resolve;
      });
      activeImportDone = donePromise;

      try {
        const response = await runWorkerTask(
          {
            kind: "extractCookies",
            browserId,
            profileId,
            sites: requestedSites,
            nowMs: now(),
            ...(deps.discoveryEnv ? { env: deps.discoveryEnv } : {}),
          },
          abortController.signal,
        );

        if (abortController.signal.aborted) {
          return {
            status: "cancelled",
            importedSites: [],
            importedCookieCount: 0,
            skippedCookieCount: 0,
            failedSites: [],
          };
        }

        if (!response.ok) {
          return {
            status: response.code,
            importedSites: [],
            importedCookieCount: 0,
            skippedCookieCount: 0,
            failedSites: [],
            message: response.message,
          };
        }

        const { browserLabel, profileName, cookies, skippedCookieCount } = response.data;
        let totalSkipped = skippedCookieCount;

        const cookiesBySite = new Map<string, ExtractedCookie[]>();
        for (const cookie of cookies) {
          let list = cookiesBySite.get(cookie.site);
          if (!list) {
            list = [];
            cookiesBySite.set(cookie.site, list);
          }
          list.push(cookie);
        }

        const session = deps.getSidebarSession();
        const importedSites: string[] = [];
        const failedSites: string[] = [];
        const perSiteCounts = new Map<string, number>();
        const syncedCookies: ExtractedCookie[] = [];
        let importedCookieCount = 0;

        const releaseMirrorSuppression = deps.suppressMirrorSites?.(requestedSites);
        try {
          for (const site of requestedSites) {
            if (abortController.signal.aborted) {
              break;
            }
            const siteCookies = cookiesBySite.get(site) ?? [];
            if (siteCookies.length === 0) {
              continue;
            }

            let siteImported = 0;
            let siteFailed = 0;
            for (const cookie of siteCookies) {
              if (abortController.signal.aborted) {
                break;
              }
              const details = buildElectronCookieSetDetails(cookie);
              if (!details) {
                totalSkipped += 1;
                continue;
              }
              try {
                await session.cookies.set(details);
                siteImported += 1;
                importedCookieCount += 1;
                syncedCookies.push(cookie);
              } catch {
                siteFailed += 1;
                totalSkipped += 1;
              }
            }

            if (siteImported > 0) {
              importedSites.push(site);
              perSiteCounts.set(site, siteImported);
            } else if (siteFailed > 0) {
              failedSites.push(site);
            }
          }

          if (importedCookieCount > 0) {
            await session.cookies.flushStore();
            const importedAt = now();
            const existing = readImportedSitesStore(metadataPath);
            const bySite = new Map<string, SidebarBrowserImportedSiteRecord>(
              existing.map((record) => [record.site, record]),
            );
            for (const site of importedSites) {
              bySite.set(site, {
                site,
                browserId,
                browserLabel,
                profileId,
                profileName,
                importedAt,
                cookieCount: perSiteCounts.get(site) ?? 0,
              });
            }
            writeImportedSitesStore(metadataPath, [...bySite.values()]);
            if (collabCookieSync) {
              try {
                await collabCookieSync.syncImportedCookies(importedSites, syncedCookies);
              } catch {
                // Best-effort sync must never fail Electron cookie import.
              }
            }
          }
        } finally {
          releaseMirrorSuppression?.();
        }

        if (abortController.signal.aborted) {
          return {
            status: "cancelled",
            importedSites,
            importedCookieCount,
            skippedCookieCount: totalSkipped,
            failedSites,
          };
        }

        if (importedSites.length > 0) {
          return {
            status: "imported",
            importedSites,
            importedCookieCount,
            skippedCookieCount: totalSkipped,
            failedSites,
          };
        }

        if (failedSites.length > 0) {
          return {
            status: "failed",
            importedSites,
            importedCookieCount,
            skippedCookieCount: totalSkipped,
            failedSites,
            message: "Failed to write cookies into the sidebar browser session",
          };
        }

        return {
          status: "empty",
          importedSites,
          importedCookieCount,
          skippedCookieCount: totalSkipped,
          failedSites,
        };
      } finally {
        activeTaskControllers.delete(abortController);
        if (activeImportController === abortController) {
          activeImportController = null;
        }
        if (activeImportDone === donePromise) {
          activeImportDone = null;
        }
        resolveDone();
      }
    },

    async cancel(): Promise<void> {
      await cancelActiveImport();
    },

    cleanupSync,

    async listImported(): Promise<SidebarBrowserImportedSiteRecord[]> {
      const persisted = readImportedSitesStore(metadataPath);
      if (persisted.length === 0) {
        return persisted;
      }

      let allCookies: Cookie[];
      try {
        allCookies = await deps.getSidebarSession().cookies.get({});
      } catch {
        return persisted;
      }

      const nowSec = Math.floor(now() / 1000);
      const activeSites = new Set<string>();
      for (const cookie of allCookies) {
        if (!isCookieUnexpired(cookie, nowSec)) {
          continue;
        }
        const cookieSite = registrableSite(cookie.domain ?? "");
        if (cookieSite) {
          activeSites.add(cookieSite);
        }
      }

      const liveRecords = persisted.filter((record) => activeSites.has(record.site));
      if (liveRecords.length !== persisted.length) {
        try {
          writeImportedSitesStore(metadataPath, liveRecords);
        } catch {
          // Return reconciled records even if metadata write fails.
        }
      }
      return liveRecords;
    },

    async removeImportedSite(rawSite: string): Promise<SidebarBrowserImportedSiteRecord[]> {
      const targetSite = registrableSite(rawSite) ?? rawSite.trim().toLowerCase();
      if (!targetSite) {
        return readImportedSitesStore(metadataPath);
      }

      const releaseMirrorSuppression = deps.suppressMirrorSites?.([targetSite]);
      try {
        const session = deps.getSidebarSession();
        const allCookies = await session.cookies.get({});
        for (const cookie of allCookies) {
          const cookieSite = registrableSite(cookie.domain ?? "");
          if (cookieSite !== targetSite) {
            continue;
          }
          const removalUrl = buildCookieRemovalUrl(cookie);
          if (!removalUrl) {
            continue;
          }
          try {
            await session.cookies.remove(removalUrl, cookie.name);
          } catch {
            // Best-effort removal for individual cookies.
          }
        }
        await session.cookies.flushStore();

        const nextRecords = readImportedSitesStore(metadataPath).filter(
          (record) => record.site !== targetSite,
        );
        writeImportedSitesStore(metadataPath, nextRecords);
        if (collabCookieSync) {
          try {
            await collabCookieSync.clearImportedSite(targetSite);
          } catch {
            // Best-effort sync must never fail Electron cookie removal.
          }
        }
        return nextRecords;
      } finally {
        releaseMirrorSuppression?.();
      }
    },

    async findOffer(rawUrl: string): Promise<SidebarBrowserCookieOffer | null> {
      const site = parseOfferSite(rawUrl);
      if (!site) {
        return null;
      }

      const nowSec = Math.floor(now() / 1000);
      try {
        const existingCookies = await deps.getSidebarSession().cookies.get({});
        for (const cookie of existingCookies) {
          if (
            cookie.httpOnly === true &&
            isCookieUnexpired(cookie, nowSec) &&
            registrableSite(cookie.domain ?? "") === site
          ) {
            return null;
          }
        }
      } catch {
        return null;
      }

      const index = await getSiteIndex();
      const match = index.get(site);
      if (!match) {
        return null;
      }
      let iconDataUrl: string | undefined;
      try {
        iconDataUrl = await resolveBrowserIcon(match.browserId);
      } catch {
        iconDataUrl = undefined;
      }
      return iconDataUrl ? { ...match, iconDataUrl } : { ...match };
    },
  };
}
