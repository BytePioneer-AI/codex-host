import { describe, expect, it, vi } from "vitest";
import {
  getSidebarCookieImportBridge,
  getTauriSidebarBrowserBridge,
  type SidebarBrowserCookieImportBridge,
  type SidebarBrowserCookieOffer,
  type SidebarCookieBrowserSource,
  type SidebarCookieSiteSummary,
  type TauriSidebarBrowserBridge,
} from "../src/client/tauri/bridge.ts";
import {
  buildInitialSelection,
  extractSiteFromUrl,
  orderSitesForDisplay,
  pickPreferredBrowserSource,
  shortBrowserLabel,
} from "../src/client/view/cookie-import-helpers.ts";

function makeBaseBridge(
  cookieImport?: Partial<SidebarBrowserCookieImportBridge>,
): Partial<TauriSidebarBrowserBridge> {
  return {
    version: 1,
    ensure: vi.fn(async () => {}),
    navigate: vi.fn(async () => {}),
    setBounds: vi.fn(async () => {}),
    navAction: vi.fn(async () => {}),
    close: vi.fn(async () => {}),
    subscribe: vi.fn(() => () => {}),
    ...(cookieImport === undefined
      ? {}
      : { cookieImport: cookieImport as SidebarBrowserCookieImportBridge }),
  };
}

function makeCookieImportBridge(): SidebarBrowserCookieImportBridge {
  return {
    listSources: vi.fn(async () => ({ platform: "darwin" as const, sources: [] })),
    listSites: vi.fn(async () => ({
      browserId: "chrome" as const,
      profileId: "Default",
      sites: [],
      skippedGoogleCount: 0,
    })),
    importSites: vi.fn(async () => ({
      status: "imported" as const,
      importedSites: [],
      importedCookieCount: 0,
      skippedCookieCount: 0,
      failedSites: [],
    })),
    cancel: vi.fn(async () => {}),
    listImported: vi.fn(async () => []),
    removeImportedSite: vi.fn(async () => []),
  };
}

describe("sidebar browser cookie import bridge", () => {
  it("exposes cookieImport only on local hosts when all six methods exist", () => {
    const cookieImport = makeCookieImportBridge();
    const bridge = makeBaseBridge(cookieImport);

    const local127 = {
      location: { hostname: "127.0.0.1" },
      __codexhostShell: { sidebarBrowser: bridge },
    };
    expect(getTauriSidebarBrowserBridge(local127)).toBe(bridge);
    expect(getSidebarCookieImportBridge(local127)).toBe(cookieImport);

    const localhost = {
      location: { hostname: "localhost" },
      __codexhostShell: { sidebarBrowser: bridge },
    };
    expect(getSidebarCookieImportBridge(localhost)).toBe(cookieImport);

    const remoteHost = {
      location: { hostname: "peer.r.chost.dev" },
      __codexhostShell: { sidebarBrowser: bridge },
    };
    expect(getTauriSidebarBrowserBridge(remoteHost)).toBeUndefined();
    expect(getSidebarCookieImportBridge(remoteHost)).toBeUndefined();
  });

  it("stays backward-compatible with legacy bridges lacking cookieImport", () => {
    const legacyBridge = makeBaseBridge();
    const host = {
      location: { hostname: "127.0.0.1" },
      __codexhostShell: { sidebarBrowser: legacyBridge },
    };
    expect(getTauriSidebarBrowserBridge(host)).toBe(legacyBridge);
    expect(getSidebarCookieImportBridge(host)).toBeUndefined();
  });

  it("strips an incomplete cookieImport object while keeping the base bridge working", async () => {
    const incompleteBridge = makeBaseBridge({
      listSources: vi.fn(async () => ({ platform: "darwin" as const, sources: [] })),
      listSites: vi.fn(async () => ({
        browserId: "chrome" as const,
        profileId: "Default",
        sites: [],
        skippedGoogleCount: 0,
      })),
      // missing importSites / cancel / listImported / removeImportedSite
    });
    const host = {
      location: { hostname: "127.0.0.1" },
      __codexhostShell: { sidebarBrowser: incompleteBridge },
    };
    const resolved = getTauriSidebarBrowserBridge(host);
    expect(resolved).toBeDefined();
    expect(resolved?.cookieImport).toBeUndefined();
    expect(getSidebarCookieImportBridge(host)).toBeUndefined();

    await resolved?.navigate("tab-1", "https://github.com");
    expect(incompleteBridge.navigate).toHaveBeenCalledWith("tab-1", "https://github.com");
  });

  it("preserves optional findOffer when provided as a function and degrades cleanly otherwise", async () => {
    const sampleOffer: SidebarBrowserCookieOffer = {
      site: "github.com",
      browserId: "chrome",
      browserLabel: "Google Chrome",
      profileId: "Default",
      profileName: "Default",
      requiresKeychain: true,
      cookieCount: 8,
    };
    const withFindOffer: SidebarBrowserCookieImportBridge = {
      ...makeCookieImportBridge(),
      findOffer: vi.fn(async () => sampleOffer),
    };
    const hostWithOffer = {
      location: { hostname: "127.0.0.1" },
      __codexhostShell: { sidebarBrowser: makeBaseBridge(withFindOffer) },
    };
    const resolvedWithOffer = getSidebarCookieImportBridge(hostWithOffer);
    expect(resolvedWithOffer).toBe(withFindOffer);
    await expect(resolvedWithOffer?.findOffer?.("https://github.com/org/repo")).resolves.toEqual(
      sampleOffer,
    );

    const invalidFindOffer = {
      ...makeCookieImportBridge(),
      findOffer: "not-a-function",
    } as unknown as Partial<SidebarBrowserCookieImportBridge>;
    const hostInvalidOffer = {
      location: { hostname: "127.0.0.1" },
      __codexhostShell: { sidebarBrowser: makeBaseBridge(invalidFindOffer) },
    };
    const resolvedInvalid = getSidebarCookieImportBridge(hostInvalidOffer);
    expect(resolvedInvalid).toBeDefined();
    expect(resolvedInvalid?.findOffer).toBeUndefined();
    await expect(resolvedInvalid?.listImported()).resolves.toEqual([]);

    const incompleteWithOffer = makeBaseBridge({
      findOffer: vi.fn(async () => sampleOffer),
    });
    const hostIncomplete = {
      location: { hostname: "127.0.0.1" },
      __codexhostShell: { sidebarBrowser: incompleteWithOffer },
    };
    expect(getSidebarCookieImportBridge(hostIncomplete)).toBeUndefined();
  });
});

describe("shortBrowserLabel and pickPreferredBrowserSource", () => {
  it("shortens verbose browser names while preserving concise labels", () => {
    expect(shortBrowserLabel("Google Chrome")).toBe("Chrome");
    expect(shortBrowserLabel("  Google Chrome  ")).toBe("Chrome");
    expect(shortBrowserLabel("Microsoft Edge")).toBe("Edge");
    expect(shortBrowserLabel("Firefox")).toBe("Firefox");
    expect(shortBrowserLabel("Arc")).toBe("Arc");
  });

  it("prefers the first available browser with profiles, then falls back to the first source", () => {
    const unavailableChrome: SidebarCookieBrowserSource = {
      browserId: "chrome",
      label: "Google Chrome",
      available: false,
      requiresKeychain: false,
      unavailableReason: "windows_locked",
      profiles: [],
    };
    const emptyArc: SidebarCookieBrowserSource = {
      browserId: "arc",
      label: "Arc",
      available: true,
      requiresKeychain: true,
      profiles: [],
    };
    const readyFirefox: SidebarCookieBrowserSource = {
      browserId: "firefox",
      label: "Firefox",
      available: true,
      requiresKeychain: false,
      profiles: [{ id: "default-release", name: "Default", isDefault: true }],
    };

    expect(pickPreferredBrowserSource([])).toBeUndefined();
    expect(pickPreferredBrowserSource([unavailableChrome, emptyArc, readyFirefox])).toBe(
      readyFirefox,
    );
    expect(pickPreferredBrowserSource([unavailableChrome, emptyArc])).toBe(unavailableChrome);
  });
});

describe("extractSiteFromUrl", () => {
  it("matches exact domains and subdomains while ignoring lookalike suffixes", () => {
    const candidates = ["github.com", "linear.app", "co.uk", "bbc.co.uk"];
    expect(extractSiteFromUrl("https://github.com/org/repo", candidates)).toBe("github.com");
    expect(extractSiteFromUrl("https://gist.github.com/user", candidates)).toBe("github.com");
    expect(extractSiteFromUrl("https://GITHUB.COM./pulls", candidates)).toBe("github.com");
    expect(extractSiteFromUrl("https://evilgithub.com/", candidates)).toBeUndefined();
    expect(extractSiteFromUrl("https://news.bbc.co.uk/world", candidates)).toBe("bbc.co.uk");
  });

  it("returns undefined for invalid or non-HTTP(S) URLs", () => {
    expect(extractSiteFromUrl(undefined, ["github.com"])).toBeUndefined();
    expect(extractSiteFromUrl("", ["github.com"])).toBeUndefined();
    expect(extractSiteFromUrl("not-a-url", ["github.com"])).toBeUndefined();
    expect(extractSiteFromUrl("file:///etc/hosts", ["hosts"])).toBeUndefined();
    expect(extractSiteFromUrl("javascript:alert(1)", ["alert"])).toBeUndefined();
  });
});

describe("buildInitialSelection and orderSitesForDisplay", () => {
  const sampleSites: readonly SidebarCookieSiteSummary[] = [
    {
      site: "github.com",
      group: "recent",
      cookieCount: 12,
      lastUsedAt: 1_700_000_000_000,
      alreadyImported: true,
    },
    {
      site: "linear.app",
      group: "recent",
      cookieCount: 6,
      lastUsedAt: 1_699_999_000_000,
      alreadyImported: false,
    },
    {
      site: "mail.proton.me",
      group: "sensitive",
      cookieCount: 4,
      lastUsedAt: 1_699_998_000_000,
      alreadyImported: false,
    },
    {
      site: "docs.rs",
      group: "older",
      cookieCount: 2,
      lastUsedAt: 1_690_000_000_000,
      alreadyImported: false,
    },
  ];

  it("selects recent sites by default, includes older currentSite, and never auto-selects sensitive", () => {
    expect([...buildInitialSelection(sampleSites)].sort()).toEqual(["github.com", "linear.app"]);
    expect([...buildInitialSelection(sampleSites, "docs.rs")].sort()).toEqual([
      "docs.rs",
      "github.com",
      "linear.app",
    ]);
    expect([...buildInitialSelection(sampleSites, "mail.proton.me")].sort()).toEqual([
      "github.com",
      "linear.app",
    ]);
  });

  it("pins currentSite to the top, groups remaining sites, and filters by search query", () => {
    const pinnedSensitive = orderSitesForDisplay(sampleSites, "mail.proton.me", "");
    expect(pinnedSensitive.pinnedCurrent?.site).toBe("mail.proton.me");
    expect(pinnedSensitive.recent.map((item) => item.site)).toEqual(["github.com", "linear.app"]);
    expect(pinnedSensitive.sensitive).toEqual([]);
    expect(pinnedSensitive.older.map((item) => item.site)).toEqual(["docs.rs"]);
    expect(pinnedSensitive.totalMatching).toBe(4);

    const filtered = orderSitesForDisplay(sampleSites, "github.com", "DOC");
    expect(filtered.pinnedCurrent).toBeUndefined();
    expect(filtered.recent).toEqual([]);
    expect(filtered.sensitive).toEqual([]);
    expect(filtered.older.map((item) => item.site)).toEqual(["docs.rs"]);
    expect(filtered.totalMatching).toBe(1);
  });
});
