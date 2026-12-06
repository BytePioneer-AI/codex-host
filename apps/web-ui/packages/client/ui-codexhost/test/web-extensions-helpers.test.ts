import { afterEach, describe, expect, it, vi } from "vitest";
import type { HostExtensionCatalogEntry, HostExtensionListItem } from "@codexhost/shared-contracts";
import {
  formatHostExtensionOperationError,
  needsAttention,
  resolveScreenshotUrls,
  selectFeaturedCatalogEntries,
  type Translate,
} from "../src/client/web-extensions-helpers.ts";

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
