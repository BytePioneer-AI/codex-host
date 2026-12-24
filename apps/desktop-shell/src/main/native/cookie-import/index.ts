import fs from "node:fs";
import path from "node:path";

import type { Cookie, CookiesGetFilter, CookiesSetDetails } from "electron";

import type {
  NativeSidebarCookieImportController,
  ShellCoreHostContext,
  SidebarBrowserImportRunResult,
  SidebarBrowserImportSitesResult,
  SidebarBrowserImportSourcesResult,
  SidebarBrowserImportedSiteRecord,
  SidebarCookieBrowserId,
} from "../../../shared/contracts.js";
import { registrableSite } from "./domain.js";
import type { SourceDiscoveryEnv } from "./sources.js";
import type { ExtractedCookie } from "./types.js";
import { createCookieImportTaskRunner, type CookieImportTaskRunner } from "./worker-runner.js";

export const IMPORTED_SITES_METADATA_FILE = "sidebar-browser-imported-sites.json";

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
}

export type SidebarCookieImportController = NativeSidebarCookieImportController;

interface PersistedImportedSitesFile {
  readonly version: 1;
  readonly sites: SidebarBrowserImportedSiteRecord[];
}

function isValidBrowserId(raw: unknown): raw is SidebarCookieBrowserId {
  return (
    raw === "chrome" ||
    raw === "arc" ||
    raw === "edge" ||
    raw === "brave" ||
    raw === "firefox" ||
    raw === "safari"
  );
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
        isValidBrowserId(rec.browserId) &&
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

export function createSidebarCookieImportController(
  ctx: Pick<ShellCoreHostContext, "dataDir">,
  deps: SidebarCookieImportControllerDeps,
): SidebarCookieImportController {
  const now = deps.now ?? (() => Date.now());
  const runWorkerTask = deps.runWorkerTask ?? createCookieImportTaskRunner();
  const metadataPath = path.join(ctx.dataDir, IMPORTED_SITES_METADATA_FILE);

  let activeImportController: AbortController | null = null;
  let activeImportDone: Promise<void> | null = null;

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

  return {
    async listSources(): Promise<SidebarBrowserImportSourcesResult> {
      const controller = new AbortController();
      const response = await runWorkerTask(
        {
          kind: "listSources",
          ...(deps.discoveryEnv ? { env: deps.discoveryEnv } : {}),
        },
        controller.signal,
      );
      if (!response.ok) {
        throw new Error(response.message);
      }
      return response.data;
    },

    async listSites(
      browserId: SidebarCookieBrowserId,
      profileId: string,
    ): Promise<SidebarBrowserImportSitesResult> {
      const controller = new AbortController();
      const response = await runWorkerTask(
        {
          kind: "listSites",
          browserId,
          profileId,
          nowMs: now(),
          ...(deps.discoveryEnv ? { env: deps.discoveryEnv } : {}),
        },
        controller.signal,
      );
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

      const requestedSites = [
        ...new Set(
          sites
            .map((raw) => registrableSite(raw) ?? raw.trim().toLowerCase())
            .filter((s) => s.length > 0),
        ),
      ];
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
        let importedCookieCount = 0;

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

    async listImported(): Promise<SidebarBrowserImportedSiteRecord[]> {
      return readImportedSitesStore(metadataPath);
    },

    async removeImportedSite(rawSite: string): Promise<SidebarBrowserImportedSiteRecord[]> {
      const targetSite = registrableSite(rawSite) ?? rawSite.trim().toLowerCase();
      if (!targetSite) {
        return readImportedSitesStore(metadataPath);
      }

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
      return nextRecords;
    },
  };
}
