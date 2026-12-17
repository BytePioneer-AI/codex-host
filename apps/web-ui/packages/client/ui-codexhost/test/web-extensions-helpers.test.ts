import { afterEach, describe, expect, it, vi } from "vitest";
import type { HostExtensionCatalogEntry, HostExtensionListItem } from "@codexhost/shared-contracts";
import {
  SORT_MODE_ORDER,
  formatHostExtensionOperationError,
  formatManagementError,
  needsAttention,
  rankHostExtensionCatalogEntries,
  resolveEligibleGitHubRepository,
  resolveExtensionDeprecation,
  resolveScreenshotUrls,
  selectFeaturedCatalogEntries,
  sortModeLabel,
  type Translate,
} from "../src/client/web-extensions-helpers.ts";
import {
  DESKTOP_CONTENT_LOCALE_STORAGE_KEY,
  WEB_CONTENT_LOCALE_STORAGE_KEY,
  classifyDefaultExtensionError,
  readStoredContentLocalePreference,
} from "../src/client/extensions-host-adapter.ts";

function makeEntry(
  id: string,
  overrides: Partial<HostExtensionCatalogEntry> = {},
): HostExtensionCatalogEntry {
  return {
    id,
    format: "codexhost",
    name: { en: id, "zh-CN": id },
    description: { en: `${id} description`, "zh-CN": `${id} 描述` },
    version: "1.0.0",
    targets: ["desktop", "web"],
    apis: { page: 1 },
    downloadUrl: `https://github.com/owner/${id}/releases/download/v1.0.0/${id}.zip`,
    ...overrides,
  };
}

describe("selectFeaturedCatalogEntries", () => {
  it("prioritizes explicit featured entries sorted by featuredOrder and rank without truncating at default limit 3", () => {
    const entries: HostExtensionCatalogEntry[] = [
      makeEntry("official-high-downloads", { trustTier: "official", downloads: 5000 }),
      makeEntry("curated-third", { featured: true, featuredOrder: 3 }),
      makeEntry("curated-first", { featured: true, featuredOrder: 1 }),
      makeEntry("curated-unordered-low", { featured: true, downloads: 10 }),
      makeEntry("curated-unordered-high", { featured: true, downloads: 200 }),
      makeEntry("curated-second", { featured: true, featuredOrder: 2 }),
      makeEntry("explicit-false", { featured: false, featuredOrder: 0, downloads: 9999 }),
    ];

    const selected = selectFeaturedCatalogEntries(entries, 3);
    expect(selected.map((entry) => entry.id)).toEqual([
      "curated-first",
      "curated-second",
      "curated-third",
      "curated-unordered-high",
      "curated-unordered-low",
    ]);
  });

  it("falls back to automatic top-N ranking when no entry sets featured: true", () => {
    const entries: HostExtensionCatalogEntry[] = [
      makeEntry("alpha", { downloads: 100 }),
      makeEntry("beta", { trustTier: "official", downloads: 50 }),
      makeEntry("gamma", { downloads: 500 }),
      makeEntry("delta", { downloads: 300 }),
    ];

    const selected = selectFeaturedCatalogEntries(entries, 3);
    expect(selected.map((entry) => entry.id)).toEqual(["beta", "gamma", "delta"]);
  });

  it("prioritizes host-compatible entries in fallback ranking for web vs desktop", () => {
    const entries: HostExtensionCatalogEntry[] = [
      makeEntry("desktop-only-popular", {
        downloads: 9000,
        targets: ["desktop"],
        apis: { desktop: 1 },
      }),
      makeEntry("web-only-modest", {
        downloads: 500,
        targets: ["web"],
        apis: { web: 1 },
      }),
      makeEntry("cross-platform", {
        downloads: 1000,
        targets: ["desktop", "web"],
        apis: { page: 1 },
      }),
    ];

    expect(selectFeaturedCatalogEntries(entries, 2, "web").map((e) => e.id)).toEqual([
      "cross-platform",
      "web-only-modest",
    ]);
    expect(selectFeaturedCatalogEntries(entries, 2, "desktop").map((e) => e.id)).toEqual([
      "desktop-only-popular",
      "cross-platform",
    ]);
  });
});

describe("marketplace sort by likes", () => {
  it("exposes likes in SORT_MODE_ORDER and ranks by likes desc, downloads desc, then recommended score", () => {
    expect(SORT_MODE_ORDER).toContain("likes");
    const t = ((key: string) => `t:${key}`) as unknown as Translate;
    expect(sortModeLabel("likes", t)).toBe("t:extensions.sort.likes");

    const entries: HostExtensionCatalogEntry[] = [
      makeEntry("tied-low-rec", { likes: 15, downloads: 200, stars: 5 }),
      makeEntry("tied-high-rec", {
        likes: 15,
        downloads: 200,
        stars: 300,
        icon: "https://example.com/i.png",
      }),
      makeEntry("tied-more-downloads", { likes: 15, downloads: 900 }),
      makeEntry("top-liked", { likes: 42, downloads: 10 }),
      makeEntry("zero-likes", { downloads: 5000 }),
    ];

    expect(
      rankHostExtensionCatalogEntries(entries, {
        host: "web",
        sortMode: "likes",
        nowMs: Date.parse("2026-12-07T00:00:00.000Z"),
      }).map((entry) => entry.id),
    ).toEqual(["top-liked", "tied-more-downloads", "tied-high-rec", "tied-low-rec", "zero-likes"]);
  });
});

describe("ExtensionsHostAdapter error classification & locale fallback", () => {
  it("classifies unavailable and revision conflict errors and formats them via custom classifiers", () => {
    const methodUnavailable = Object.assign(new Error("Method missing"), {
      name: "RendererMethodUnavailableError",
    });
    expect(classifyDefaultExtensionError(methodUnavailable)).toBe("unavailable");
    expect(classifyDefaultExtensionError(new Error("revision conflict"))).toBe("revision-conflict");

    const t = ((key: string) => `t:${key}`) as unknown as Translate;
    expect(formatManagementError(methodUnavailable, t, classifyDefaultExtensionError)).toBe(
      "t:extensions.unavailable",
    );
    expect(formatManagementError(new Error("boom"), t, () => "auth-disabled")).toBe(
      "t:extensions.authDisabled",
    );
  });

  it("falls back to legacy content locale storage keys when primary key is unset", () => {
    const store = new Map<string, string>([[DESKTOP_CONTENT_LOCALE_STORAGE_KEY, "en"]]);
    const storage = {
      getItem: (key: string) => store.get(key) ?? null,
    };
    expect(
      readStoredContentLocalePreference(
        WEB_CONTENT_LOCALE_STORAGE_KEY,
        [DESKTOP_CONTENT_LOCALE_STORAGE_KEY],
        storage,
      ),
    ).toBe("en");
    store.set(WEB_CONTENT_LOCALE_STORAGE_KEY, "zh-CN");
    expect(
      readStoredContentLocalePreference(
        WEB_CONTENT_LOCALE_STORAGE_KEY,
        [DESKTOP_CONTENT_LOCALE_STORAGE_KEY],
        storage,
      ),
    ).toBe("zh-CN");
  });
});

describe("resolveScreenshotUrls", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("proxies uninstalled catalog screenshots through the Host while preserving catalog indices", () => {
    vi.stubGlobal("document", { baseURI: "https://host.local/sub/" });
    const entry = makeEntry("market-preview", {
      version: "2.1.0",
      screenshots: [
        "https://github.com/owner/market-preview/releases/download/v2.1.0/shot-0.png",
        "javascript:alert(1)",
        "https://github.com/owner/market-preview/releases/download/v2.1.0/shot-2.webp",
      ],
    });

    expect(resolveScreenshotUrls(undefined, entry)).toEqual([
      "https://host.local/sub/api/extensions/catalog-screenshot?id=market-preview&index=0&v=2.1.0",
      "https://host.local/sub/api/extensions/catalog-screenshot?id=market-preview&index=2&v=2.1.0",
    ]);
  });
});

describe("Host extension operation attention helpers", () => {
  const t = ((key: string, params?: Record<string, string>) => {
    if (key === "extensions.updateInterruptedNotice") return "Interrupted on close";
    if (key === "extensions.updateFailedNotice") return `Failed: ${params?.message ?? ""}`;
    if (key === "extensions.error.downloadTimeout") return "Download timed out localized";
    if (key === "extensions.error.downloadUnavailable") return "Download unavailable localized";
    if (key === "extensions.error.checksumMismatch") return "Checksum mismatch localized";
    return key;
  }) as unknown as Translate;

  it("marks failed update operations as needing attention and formats shutdown vs error copy", () => {
    const failedItem: HostExtensionListItem = {
      state: "valid",
      id: "theme-ext",
      activationId: "act-1",
      digest: "a".repeat(64),
      installedAt: "2026-12-04T00:00:00.000Z",
      enabled: false,
      manifest: {
        manifestVersion: 2,
        id: "theme-ext",
        name: { en: "Theme", "zh-CN": "主题" },
        description: { en: "Desc", "zh-CN": "描述" },
        version: "1.0.0",
        web: { apiVersion: 1, style: "theme.css" },
      },
      operation: {
        state: "failed",
        targetVersion: "1.2.0",
        startedAt: "2026-12-04T10:00:00.000Z",
        updatedAt: "2026-12-04T10:00:10.000Z",
        error: "Download timed out",
      },
    };
    expect(needsAttention(failedItem)).toBe(true);
    expect(
      formatHostExtensionOperationError(
        failedItem.operation as Extract<
          NonNullable<typeof failedItem.operation>,
          { state: "failed" }
        >,
        t,
      ),
    ).toBe("Failed: Download timed out localized");
    expect(
      formatHostExtensionOperationError(
        {
          state: "failed",
          startedAt: "2026-12-04T10:00:00.000Z",
          updatedAt: "2026-12-04T10:00:10.000Z",
          error: "Download returned HTTP 503",
        },
        t,
      ),
    ).toBe("Failed: Download unavailable localized");
    expect(
      formatHostExtensionOperationError(
        {
          state: "failed",
          startedAt: "2026-12-04T10:00:00.000Z",
          updatedAt: "2026-12-04T10:00:10.000Z",
          error: "Extension ZIP SHA-256 mismatch",
        },
        t,
      ),
    ).toBe("Failed: Checksum mismatch localized");
    expect(
      formatHostExtensionOperationError(
        {
          state: "failed",
          startedAt: "2026-12-04T10:00:00.000Z",
          updatedAt: "2026-12-04T10:00:10.000Z",
          error: "Extension update was interrupted when CodexHost closed",
          interruptedByShutdown: true,
        },
        t,
      ),
    ).toBe("Interrupted on close");
  });
});

describe("resolveEligibleGitHubRepository", () => {
  it.each([
    ["owner/plugin", "owner/plugin"],
    ["https://github.com/owner/plugin", "owner/plugin"],
    ["https://github.com/owner/plugin.git", "owner/plugin"],
    ["https://github.com/owner/plugin/tree/main/ext", "owner/plugin"],
    ["BytePioneer-AI/codex-host", undefined],
    ["https://github.com/bytepioneer-ai/codex-host", undefined],
    ["https://gitlab.com/owner/plugin", undefined],
    ["", undefined],
    [undefined, undefined],
  ] as const)("resolves %s -> %s", (input, expected) => {
    expect(resolveEligibleGitHubRepository(input)).toBe(expected);
  });
});

describe("resolveExtensionDeprecation", () => {
  const t = ((key: string, params?: Record<string, string>) => {
    if (key === "extensions.deprecation.badgeCore") return "Built into CodexHost";
    if (key === "extensions.deprecation.badgeReplaced") return "Replacement available";
    if (key === "extensions.deprecation.badgeArchived") return "Archived";
    if (key === "extensions.deprecation.installedCore") return "Built-in core notice";
    if (key === "extensions.deprecation.installedReplaced") {
      return `Replaced by ${params?.replacement ?? ""}`;
    }
    if (key === "extensions.deprecation.installedArchived") return "Archived notice";
    if (key === "extensions.deprecation.detailCore") return "Detail core";
    if (key === "extensions.deprecation.detailReplaced") {
      return `Detail replaced by ${params?.replacement ?? ""}`;
    }
    if (key === "extensions.deprecation.detailArchived") return "Detail archived";
    return key;
  }) as unknown as Translate;

  it("returns null for active extensions and resolves core, replacement, and retired metadata", () => {
    const active = makeEntry("successor-ext", {
      name: { en: "Successor Ext", "zh-CN": "继任插件" },
    });
    const coreDep = makeEntry("old-core", {
      deprecation: {
        replacedBy: "core",
        reason: { en: "Now native.", "zh-CN": "已原生内置。" },
        since: "2026-12-17",
      },
    });
    const extDep = makeEntry("old-ext", {
      deprecation: {
        replacedBy: "successor-ext",
        reason: { en: "Try successor.", "zh-CN": "请切换继任插件。" },
      },
    });
    const retiredDep = makeEntry("old-retired", {
      deprecation: {},
    });
    const catalogById = new Map([
      [active.id, active],
      [coreDep.id, coreDep],
      [extDep.id, extDep],
      [retiredDep.id, retiredDep],
    ]);

    expect(resolveExtensionDeprecation(active, catalogById, "en", t)).toBeNull();

    const resolvedCore = resolveExtensionDeprecation(coreDep, catalogById, "zh-CN", t);
    expect(resolvedCore).toMatchObject({
      kind: "core",
      badgeLabel: "Built into CodexHost",
      reasonText: "已原生内置。",
      since: "2026-12-17",
      installedNoticeText: "Built-in core notice",
    });

    const resolvedExt = resolveExtensionDeprecation(extDep, catalogById, "zh-CN", t);
    expect(resolvedExt).toMatchObject({
      kind: "extension",
      replacementId: "successor-ext",
      replacementName: "继任插件",
      installedNoticeText: "Replaced by 继任插件",
    });
    expect(resolvedExt?.replacementEntry?.id).toBe("successor-ext");

    const resolvedRetired = resolveExtensionDeprecation(retiredDep, catalogById, "en", t);
    expect(resolvedRetired).toMatchObject({
      kind: "retired",
      badgeLabel: "Archived",
      reasonText: null,
      installedNoticeText: "Archived notice",
    });
  });
});
