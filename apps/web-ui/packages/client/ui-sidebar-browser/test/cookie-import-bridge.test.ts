import { describe, expect, it, vi } from "vitest";
import en from "../src/client/locales/en.json";
import zh from "../src/client/locales/zh.json";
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
  defaultKeychainItem,
  extractSiteFromUrl,
  formatRelativeUsageLabel,
  hasUsableBrowserSource,
  isPlatformLockedUnavailableSource,
  isUsableBrowserSource,
  isValidIconDataUrl,
  orderSitesForDisplay,
  pickDefaultProfile,
  pickPreferredBrowserSource,
  shortBrowserLabel,
  siteTileLetter,
  siteTileToneIndex,
  sortBrowserSourcesForDisplay,
  totalSourceSiteCount,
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

  it("preserves optional findOffer and optional v3 contract fields", async () => {
    const sampleOffer: SidebarBrowserCookieOffer = {
      site: "github.com",
      browserId: "chrome",
      browserLabel: "Google Chrome",
      profileId: "Default",
      profileName: "Default",
      requiresKeychain: true,
      keychainItem: "Chrome Safe Storage",
      iconDataUrl: "data:image/png;base64,iVBORw0KGgo=",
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

describe("locale parity", () => {
  it("keeps zh and en keys 100% aligned", () => {
    expect(Object.keys(en).sort()).toEqual(Object.keys(zh).sort());
  });
});

describe("browser selection, sorting, and keychain helpers", () => {
  it("shortens verbose browser names while preserving concise labels", () => {
    expect(shortBrowserLabel("Google Chrome")).toBe("Chrome");
    expect(shortBrowserLabel("  Google Chrome  ")).toBe("Chrome");
    expect(shortBrowserLabel("Microsoft Edge")).toBe("Edge");
    expect(shortBrowserLabel("Firefox")).toBe("Firefox");
    expect(shortBrowserLabel("Arc")).toBe("Arc");
  });

  it("validates icon data URLs strictly", () => {
    expect(isValidIconDataUrl("data:image/png;base64,abc")).toBe(true);
    expect(isValidIconDataUrl("data:image/webp;base64,abc")).toBe(true);
    expect(isValidIconDataUrl("https://example.com/icon.png")).toBe(false);
    expect(isValidIconDataUrl("javascript:alert(1)")).toBe(false);
    expect(isValidIconDataUrl(undefined)).toBe(false);
  });

  it("resolves defaultKeychainItem from explicit value or browserId", () => {
    expect(defaultKeychainItem("chrome", "Custom Storage")).toBe("Custom Storage");
    expect(defaultKeychainItem("chrome", "   ")).toBe("Chrome Safe Storage");
    expect(defaultKeychainItem("chrome")).toBe("Chrome Safe Storage");
    expect(defaultKeychainItem("arc")).toBe("Arc Safe Storage");
    expect(defaultKeychainItem("edge")).toBe("Microsoft Edge Safe Storage");
    expect(defaultKeychainItem("brave")).toBe("Brave Safe Storage");
    expect(defaultKeychainItem("ego-lite")).toBe("ego safe storage");
  });

  it("prefers the highest siteCount browser source and sorts available browsers first", () => {
    const unavailableSafari: SidebarCookieBrowserSource = {
      browserId: "safari",
      label: "Safari",
      available: false,
      requiresKeychain: false,
      unavailableReason: "safari_fda",
      profiles: [],
    };
    const chromeLight: SidebarCookieBrowserSource = {
      browserId: "chrome",
      label: "Google Chrome",
      available: true,
      requiresKeychain: true,
      profiles: [
        { id: "Default", name: "Personal", isDefault: true, siteCount: 5 },
        { id: "Profile 1", name: "Work", email: "dev@example.com", siteCount: 3 },
      ],
    };
    const arcHeavy: SidebarCookieBrowserSource = {
      browserId: "arc",
      label: "Arc",
      available: true,
      requiresKeychain: true,
      profiles: [{ id: "Default", name: "Default", isDefault: true, siteCount: 19 }],
    };

    expect(totalSourceSiteCount(chromeLight)).toBe(8);
    expect(totalSourceSiteCount(unavailableSafari)).toBeUndefined();
    expect(pickPreferredBrowserSource([unavailableSafari, chromeLight, arcHeavy])).toBe(arcHeavy);
    expect(
      sortBrowserSourcesForDisplay([unavailableSafari, chromeLight, arcHeavy]).map(
        (source) => source.browserId,
      ),
    ).toEqual(["arc", "chrome", "safari"]);
  });

  it("keeps original order in pickPreferredBrowserSource when siteCount is absent", () => {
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

    expect(isUsableBrowserSource(readyFirefox)).toBe(true);
    expect(isUsableBrowserSource(emptyArc)).toBe(false);
    expect(isUsableBrowserSource(unavailableChrome)).toBe(false);
    expect(hasUsableBrowserSource([unavailableChrome, emptyArc])).toBe(false);
    expect(hasUsableBrowserSource([unavailableChrome, readyFirefox])).toBe(true);
    expect(isPlatformLockedUnavailableSource(unavailableChrome)).toBe(true);
    expect(
      isPlatformLockedUnavailableSource({
        browserId: "chrome",
        label: "Google Chrome",
        available: false,
        requiresKeychain: false,
        unavailableReason: "linux_keyring",
        profiles: [],
      }),
    ).toBe(true);
    expect(
      isPlatformLockedUnavailableSource({
        browserId: "safari",
        label: "Safari",
        available: false,
        requiresKeychain: false,
        unavailableReason: "safari_fda",
        profiles: [],
      }),
    ).toBe(false);
    expect(isPlatformLockedUnavailableSource(readyFirefox)).toBe(false);
  });

  it("picks default profile or falls back to richest profile when default is empty", () => {
    const source: SidebarCookieBrowserSource = {
      browserId: "chrome",
      label: "Google Chrome",
      available: true,
      requiresKeychain: true,
      profiles: [
        { id: "Default", name: "Default", isDefault: true, siteCount: 0 },
        { id: "Profile 1", name: "Work", siteCount: 14 },
      ],
    };
    expect(pickDefaultProfile(source)?.id).toBe("Profile 1");
    expect(pickDefaultProfile(source, "Default")?.id).toBe("Default");
  });
});

describe("siteTileLetter, siteTileToneIndex, and formatRelativeUsageLabel", () => {
  it("extracts primary domain monogram letters while skipping www and subdomains", () => {
    expect(siteTileLetter("github.com")).toBe("G");
    expect(siteTileLetter("linear.app")).toBe("L");
    expect(siteTileLetter("accounts.google.com")).toBe("G");
    expect(siteTileLetter("www.notion.so")).toBe("N");
    expect(siteTileLetter("news.bbc.co.uk")).toBe("B");
    expect(siteTileLetter("localhost")).toBe("L");
    expect(siteTileLetter("")).toBe("?");
  });

  it("maps site domains deterministically into [0, 8)", () => {
    const first = siteTileToneIndex("github.com");
    expect(first).toBeGreaterThanOrEqual(0);
    expect(first).toBeLessThan(8);
    expect(siteTileToneIndex("GITHUB.COM.")).toBe(first);
    expect(siteTileToneIndex("linear.app")).toBeGreaterThanOrEqual(0);
    expect(siteTileToneIndex("linear.app")).toBeLessThan(8);
  });

  it("formats relative usage timestamps into today, yesterday, days, lastWeek, weeks, months, years", () => {
    const now = new Date(2026, 5, 15, 14, 0, 0).getTime();
    const day = 86_400_000;
    expect(formatRelativeUsageLabel(0, now)).toBeNull();
    expect(formatRelativeUsageLabel(now - 3_600_000, now)).toEqual({ kind: "today" });
    expect(formatRelativeUsageLabel(now - day, now)).toEqual({ kind: "yesterday" });
    expect(formatRelativeUsageLabel(now - 3 * day, now)).toEqual({ kind: "days", n: 3 });
    expect(formatRelativeUsageLabel(now - 9 * day, now)).toEqual({ kind: "lastWeek" });
    expect(formatRelativeUsageLabel(now - 21 * day, now)).toEqual({ kind: "weeks", n: 3 });
    expect(formatRelativeUsageLabel(now - 75 * day, now)).toEqual({ kind: "months", n: 2 });
    expect(formatRelativeUsageLabel(now - 400 * day, now)).toEqual({ kind: "years", n: 1 });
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
      sensitiveKind: "email",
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
