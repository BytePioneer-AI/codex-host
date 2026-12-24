import { isMainThread, parentPort, workerData } from "node:worker_threads";

import type {
  SidebarBrowserImportSitesResult,
  SidebarBrowserImportSourcesResult,
  SidebarCookieBrowserId,
} from "../../../shared/contracts.js";
import {
  hasMatchingChromiumCookies,
  readChromiumCookiesForSites,
  scanChromiumSites,
} from "./chromium.js";
import { readFirefoxCookiesForSites, scanFirefoxSites } from "./firefox.js";
import { KeychainError, readMacosSafeStoragePassword } from "./keychain.js";
import {
  discoverBrowserSources,
  resolveBrowserProfile,
  type SourceDiscoveryEnv,
} from "./sources.js";
import type { ExtractedCookie } from "./types.js";

export type CookieImportWorkerTask =
  | {
      readonly kind: "listSources";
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
      readonly kind: "extractCookies";
      readonly browserId: SidebarCookieBrowserId;
      readonly profileId: string;
      readonly sites: readonly string[];
      readonly nowMs?: number;
      readonly env?: Partial<SourceDiscoveryEnv>;
    };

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
      return { ok: true, data: discoverBrowserSources(task.env) };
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
          ? scanChromiumSites(profile.cookieDbPath, nowMs)
          : scanFirefoxSites(profile.cookieDbPath, nowMs);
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
      if (!hasMatchingChromiumCookies(profile.cookieDbPath, task.sites, nowMs)) {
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
        ((service, abortSignal) => readMacosSafeStoragePassword(service, { signal: abortSignal }));
      const password = await readPassword(profile.keychainService, signal);
      if (signal.aborted) {
        return { ok: false, code: "cancelled", message: "Operation cancelled" };
      }
      const extracted = readChromiumCookiesForSites(
        profile.cookieDbPath,
        task.sites,
        password,
        nowMs,
      );
      const data: ExtractCookiesTaskData = {
        browserLabel: source.label,
        profileName: profile.name,
        cookies: extracted.cookies,
        skippedCookieCount: extracted.skippedCookieCount,
      };
      return { ok: true, data };
    }

    const extracted = readFirefoxCookiesForSites(profile.cookieDbPath, task.sites, nowMs);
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

  void executeCookieImportTask(workerData as CookieImportWorkerTask, abortController.signal).then(
    (response) => {
      try {
        port.postMessage(response);
      } catch {
        // Parent may already have terminated this worker.
      }
      port.close();
    },
  );
}
