import { describe, expect, it } from "vitest";
import {
  hostExtensionCatalogEntrySchema,
  isHostExtensionCompatibleWithHost,
  isHostExtensionDeprecated,
  rankHostExtensionCatalogEntries,
  scoreHostExtensionForRecommended,
  scoreHostExtensionSearchRelevance,
  selectFeaturedHostExtensions,
  type HostExtensionCatalogEntry,
} from "../src/index.js";

const NOW_MS = Date.parse("2026-12-04T12:00:00.000Z");

function makeEntry(
  overrides: Partial<HostExtensionCatalogEntry> & { id: string },
): HostExtensionCatalogEntry {
  const { id, ...rest } = overrides;
  return {
    id,
    version: "1.0.0",
    format: "codexhost",
    targets: ["desktop", "web"],
    apis: { desktop: 1, web: 1 },
    name: { en: id, "zh-CN": id },
    description: { en: `Description for ${id}`, "zh-CN": `${id} 的描述` },
    author: "author-default",
    repository: `https://github.com/example/${id}`,
    trustTier: "community",
    downloadUrl: `https://github.com/example/${id}/releases/download/v1.0.0/${id}.zip`,
    sha256: "a".repeat(64),
    icon: `https://github.com/example/${id}/releases/download/v1.0.0/icon.png`,
    screenshots: [`https://github.com/example/${id}/releases/download/v1.0.0/shot-1.png`],
    publishedAt: "2026-11-01T00:00:00.000Z",
    updatedAt: "2026-11-01T00:00:00.000Z",
    ...rest,
  };
}

describe("hostExtensionCatalogEntrySchema downloads7d", () => {
  it("accepts optional non-negative integer downloads7d and rejects invalid values", () => {
    const base = makeEntry({ id: "sample-ext" });
    expect(hostExtensionCatalogEntrySchema.parse(base).downloads7d).toBeUndefined();
    expect(hostExtensionCatalogEntrySchema.parse({ ...base, downloads7d: 42 }).downloads7d).toBe(
      42,
    );
    expect(hostExtensionCatalogEntrySchema.parse({ ...base, downloads7d: 0 }).downloads7d).toBe(0);
    expect(hostExtensionCatalogEntrySchema.safeParse({ ...base, downloads7d: -1 }).success).toBe(
      false,
    );
    expect(hostExtensionCatalogEntrySchema.safeParse({ ...base, downloads7d: 3.5 }).success).toBe(
      false,
    );
  });
});

describe("hostExtensionCatalogEntrySchema deprecation", () => {
  it("accepts optional deprecation metadata for core or extension replacements and rejects invalid shapes", () => {
    const base = makeEntry({ id: "legacy-ext" });
    expect(hostExtensionCatalogEntrySchema.parse(base).deprecation).toBeUndefined();

    const coreDep = hostExtensionCatalogEntrySchema.parse({
      ...base,
      deprecation: {
        replacedBy: "core",
        reason: { en: "Built into CodexHost.", "zh-CN": "已内置。" },
        since: "2026-12-17",
      },
    });
    expect(coreDep.deprecation).toEqual({
      replacedBy: "core",
      reason: { en: "Built into CodexHost.", "zh-CN": "已内置。" },
      since: "2026-12-17",
    });
    expect(isHostExtensionDeprecated(coreDep)).toBe(true);
    expect(isHostExtensionDeprecated(base)).toBe(false);

    const extDep = hostExtensionCatalogEntrySchema.parse({
      ...base,
      deprecation: { replacedBy: "successor-ext", reason: { en: "Use successor-ext." } },
    });
    expect(extDep.deprecation?.replacedBy).toBe("successor-ext");

    expect(
      hostExtensionCatalogEntrySchema.safeParse({
        ...base,
        deprecation: { replacedBy: "INVALID ID!" },
      }).success,
    ).toBe(false);
    expect(
      hostExtensionCatalogEntrySchema.safeParse({
        ...base,
        deprecation: { reason: { en: "   " } },
      }).success,
    ).toBe(false);
  });
});

describe("isHostExtensionCompatibleWithHost", () => {
  it("flags single-host appearance themes with cross-platform page as incompatible on the opposite host", () => {
    const webOnlyAppearanceWithPage = makeEntry({
      id: "claude-style",
      targets: ["desktop", "web"],
      apis: { page: 1, web: 1 },
      categories: ["appearance", "interface"],
    });
    const desktopOnlyAppearanceWithPage = makeEntry({
      id: "desktop-glass-theme",
      targets: ["desktop", "web"],
      apis: { page: 1, desktop: 1 },
      categories: ["appearance"],
    });
    const dualAppearance = makeEntry({
      id: "prism-facets",
      targets: ["desktop", "web"],
      apis: { page: 1, desktop: 1, web: 1 },
      categories: ["appearance"],
    });
    const desktopOnly = makeEntry({
      id: "desktop-only",
      targets: ["desktop"],
      apis: { desktop: 1 },
      categories: ["interface"],
    });
    const purePageTool = makeEntry({
      id: "mcp-sync-hub",
      targets: ["desktop", "web"],
      apis: { page: 1, backend: 1 },
      categories: ["integrations"],
    });

    expect(isHostExtensionCompatibleWithHost(webOnlyAppearanceWithPage, "web")).toBe(true);
    expect(isHostExtensionCompatibleWithHost(webOnlyAppearanceWithPage, "desktop")).toBe(false);
    expect(isHostExtensionCompatibleWithHost(desktopOnlyAppearanceWithPage, "desktop")).toBe(true);
    expect(isHostExtensionCompatibleWithHost(desktopOnlyAppearanceWithPage, "web")).toBe(false);
    expect(isHostExtensionCompatibleWithHost(dualAppearance, "desktop")).toBe(true);
    expect(isHostExtensionCompatibleWithHost(dualAppearance, "web")).toBe(true);
    expect(isHostExtensionCompatibleWithHost(desktopOnly, "web")).toBe(false);
    expect(isHostExtensionCompatibleWithHost(desktopOnly, "desktop")).toBe(true);
    expect(isHostExtensionCompatibleWithHost(purePageTool, "desktop")).toBe(true);
    expect(isHostExtensionCompatibleWithHost(purePageTool, "web")).toBe(true);
  });
});

describe("selectFeaturedHostExtensions", () => {
  it("preserves all explicit featured items across hosts without capping at 3", () => {
    const entries = [
      makeEntry({
        id: "feat-desktop-only",
        targets: ["desktop"],
        apis: { desktop: 1 },
        featured: true,
        featuredOrder: 0,
      }),
      makeEntry({
        id: "feat-desktop-theme-page",
        targets: ["desktop", "web"],
        apis: { page: 1, desktop: 1 },
        categories: ["appearance"],
        featured: true,
        featuredOrder: 0,
      }),
      makeEntry({ id: "feat-1", featured: true, featuredOrder: 1 }),
      makeEntry({ id: "feat-2", featured: true, featuredOrder: 2 }),
      makeEntry({ id: "feat-3", featured: true, featuredOrder: 3 }),
      makeEntry({ id: "feat-4", featured: true, featuredOrder: 4 }),
    ];

    const expectedIds = [
      "feat-desktop-only",
      "feat-desktop-theme-page",
      "feat-1",
      "feat-2",
      "feat-3",
      "feat-4",
    ];

    expect(
      selectFeaturedHostExtensions(entries, { host: "web", nowMs: NOW_MS }).map((e) => e.id),
    ).toEqual(expectedIds);

    expect(
      selectFeaturedHostExtensions(entries, { host: "desktop", nowMs: NOW_MS }).map((e) => e.id),
    ).toEqual(expectedIds);
  });

  it("caps fallback featured entries to limit when no explicit featured entry exists", () => {
    const entries = [
      makeEntry({ id: "ext-1", downloads: 500, downloads7d: 50 }),
      makeEntry({ id: "ext-2", downloads: 400, downloads7d: 40 }),
      makeEntry({ id: "ext-3", downloads: 300, downloads7d: 30 }),
      makeEntry({ id: "ext-4", downloads: 200, downloads7d: 20 }),
    ];

    expect(
      selectFeaturedHostExtensions(entries, { host: "web", limit: 3, nowMs: NOW_MS }).map(
        (e) => e.id,
      ),
    ).toEqual(["ext-1", "ext-2", "ext-3"]);
  });

  it("never includes deprecated extensions in featured selection (explicit or fallback)", () => {
    const entries = [
      makeEntry({
        id: "deprecated-featured",
        featured: true,
        featuredOrder: 0,
        downloads: 9999,
        deprecation: { replacedBy: "core" },
      }),
      makeEntry({
        id: "active-featured",
        featured: true,
        featuredOrder: 1,
        downloads: 50,
      }),
      makeEntry({
        id: "deprecated-popular",
        downloads: 5000,
        downloads7d: 900,
        deprecation: { replacedBy: "active-1" },
      }),
      makeEntry({ id: "active-1", downloads: 100, downloads7d: 20 }),
    ];

    expect(
      selectFeaturedHostExtensions(entries, { host: "web", nowMs: NOW_MS }).map((e) => e.id),
    ).toEqual(["active-featured"]);

    const fallbackOnly = entries.filter((e) => !e.featured);
    expect(
      selectFeaturedHostExtensions(fallbackOnly, { host: "web", limit: 3, nowMs: NOW_MS }).map(
        (e) => e.id,
      ),
    ).toEqual(["active-1"]);
  });
});

describe("rankHostExtensionCatalogEntries", () => {
  it("prefers 7-day surging plugins over stagnant legacy giants when downloads7d is present", () => {
    const stagnantGiant = makeEntry({
      id: "alpha-legacy",
      downloads: 8000,
      downloads7d: 2,
      stars: 2,
      publishedAt: "2026-08-01T00:00:00.000Z",
      updatedAt: "2026-08-15T00:00:00.000Z",
    });
    const surgingPlugin = makeEntry({
      id: "zeta-rising",
      downloads: 240,
      downloads7d: 190,
      stars: 2,
      publishedAt: "2026-12-01T00:00:00.000Z",
      updatedAt: "2026-12-03T00:00:00.000Z",
    });

    const ranked = rankHostExtensionCatalogEntries([stagnantGiant, surgingPlugin], {
      host: "web",
      sortMode: "recommended",
      nowMs: NOW_MS,
    });
    expect(ranked.map((e) => e.id)).toEqual(["zeta-rising", "alpha-legacy"]);
  });

  it("falls back smoothly to age-decayed velocity when downloads7d is absent", () => {
    const olderSlow = makeEntry({
      id: "older-slow",
      downloads: 260,
      publishedAt: "2026-09-01T00:00:00.000Z",
      updatedAt: "2026-09-01T00:00:00.000Z",
    });
    const freshFast = makeEntry({
      id: "fresh-fast",
      downloads: 220,
      publishedAt: "2026-12-02T00:00:00.000Z",
      updatedAt: "2026-12-03T00:00:00.000Z",
    });

    const ranked = rankHostExtensionCatalogEntries([olderSlow, freshFast], {
      host: "web",
      sortMode: "recommended",
      nowMs: NOW_MS,
    });
    expect(ranked.map((e) => e.id)).toEqual(["fresh-fast", "older-slow"]);
  });

  it("gates newcomer boost on icon + screenshots and scales capped update boost by downloads", () => {
    const bareNewcomer = makeEntry({
      id: "bare-new",
      downloads: 10,
      downloads7d: 10,
      icon: undefined,
      screenshots: undefined,
      publishedAt: "2026-12-03T12:00:00.000Z",
      updatedAt: "2026-12-03T12:00:00.000Z",
    });
    const polishedNewcomer = makeEntry({
      id: "polished-new",
      downloads: 10,
      downloads7d: 10,
      publishedAt: "2026-12-03T12:00:00.000Z",
      updatedAt: "2026-12-03T12:00:00.000Z",
    });
    const staleEstablished = makeEntry({
      id: "established",
      downloads: 400,
      downloads7d: 80,
      publishedAt: "2026-10-01T00:00:00.000Z",
      updatedAt: "2026-10-01T00:00:00.000Z",
    });
    const freshlyBumpedLow = makeEntry({
      id: "bumped-low",
      downloads: 15,
      downloads7d: 5,
      publishedAt: "2026-10-01T00:00:00.000Z",
      updatedAt: "2026-12-04T11:55:00.000Z",
    });
    const recentlyUpdatedActive = makeEntry({
      id: "updated-active",
      downloads: 120,
      downloads7d: 60,
      publishedAt: "2026-10-01T00:00:00.000Z",
      updatedAt: "2026-12-04T11:00:00.000Z",
    });
    const unupdatedActive = makeEntry({
      id: "unupdated-active",
      downloads: 120,
      downloads7d: 60,
      publishedAt: "2026-10-01T00:00:00.000Z",
      updatedAt: "2026-11-10T00:00:00.000Z",
    });

    const deltaNewcomer =
      scoreHostExtensionForRecommended(polishedNewcomer, NOW_MS) -
      scoreHostExtensionForRecommended(bareNewcomer, NOW_MS);
    // +0.30 quality (icon+screenshots) + ~0.41 newcomer boost
    expect(deltaNewcomer).toBeGreaterThan(0.7);
    expect(scoreHostExtensionForRecommended(staleEstablished, NOW_MS)).toBeGreaterThan(
      scoreHostExtensionForRecommended(freshlyBumpedLow, NOW_MS),
    );
    const deltaUpdate =
      scoreHostExtensionForRecommended(recentlyUpdatedActive, NOW_MS) -
      scoreHostExtensionForRecommended(unupdatedActive, NOW_MS);
    expect(deltaUpdate).toBeGreaterThan(0.25);
    expect(deltaUpdate).toBeLessThanOrEqual(0.28);
  });

  it("applies two-tier diversity guardrail by author, exclusive slot, and primary category only when enabled", () => {
    const entries = [
      makeEntry({
        id: "theme-1",
        author: "alice",
        slots: ["appearance.theme"],
        categories: ["appearance"],
        downloads: 500,
        downloads7d: 100,
      }),
      makeEntry({
        id: "theme-2",
        author: "bob",
        slots: ["appearance.theme"],
        categories: ["appearance"],
        downloads: 480,
        downloads7d: 95,
      }),
      makeEntry({
        id: "tool-1",
        author: "alice",
        categories: ["tools"],
        downloads: 460,
        downloads7d: 90,
      }),
      makeEntry({
        id: "iface-1",
        author: "carol",
        categories: ["interface"],
        downloads: 440,
        downloads7d: 85,
      }),
      makeEntry({
        id: "iface-2",
        author: "dave",
        categories: ["interface"],
        downloads: 420,
        downloads7d: 80,
      }),
      makeEntry({
        id: "iface-3",
        author: "erin",
        categories: ["interface"],
        downloads: 400,
        downloads7d: 75,
      }),
      makeEntry({
        id: "workflow-1",
        author: "frank",
        categories: ["workflow"],
        downloads: 300,
        downloads7d: 60,
      }),
      makeEntry({
        id: "workflow-2",
        author: "grace",
        categories: ["workflow"],
        downloads: 280,
        downloads7d: 55,
      }),
      makeEntry({
        id: "analytics-1",
        author: "heidi",
        categories: ["analytics"],
        downloads: 260,
        downloads7d: 50,
      }),
    ];

    const diversified = rankHostExtensionCatalogEntries(entries, {
      host: "web",
      sortMode: "recommended",
      applyDiversity: true,
      nowMs: NOW_MS,
    });
    const top6 = diversified.slice(0, 6).map((e) => e.id);
    // Top 6 caps: author <= 1 (tool-1 deferred), slot <= 1 (theme-2 deferred),
    // primary category <= 2 (iface-3 deferred).
    expect(top6).toEqual([
      "theme-1",
      "iface-1",
      "iface-2",
      "workflow-1",
      "workflow-2",
      "analytics-1",
    ]);
    // Tier 2 (positions 6..11) admits the deferred entries up to author <= 2 / slot <= 2 / cat <= 3.
    expect(diversified.slice(6).map((e) => e.id)).toEqual(["theme-2", "tool-1", "iface-3"]);

    // Category tabs (applyDiversity: false) preserve pure score order without deferring.
    const categoryOrder = rankHostExtensionCatalogEntries(entries, {
      host: "web",
      sortMode: "recommended",
      applyDiversity: false,
      nowMs: NOW_MS,
    });
    expect(categoryOrder.slice(0, 5).map((e) => e.id)).toEqual([
      "theme-1",
      "theme-2",
      "tool-1",
      "iface-1",
      "iface-2",
    ]);
  });

  it("incorporates likes with anti-gaming floor and applies staleness decay to abandoned extensions", () => {
    const likedPeer = makeEntry({
      id: "liked-peer",
      downloads: 300,
      downloads7d: 180,
      likes: 12,
    });
    const zeroLikePeer = makeEntry({
      id: "zero-like-peer",
      downloads: 300,
      downloads7d: 180,
      likes: 0,
    });
    expect(scoreHostExtensionForRecommended(likedPeer, NOW_MS)).toBeGreaterThan(
      scoreHostExtensionForRecommended(zeroLikePeer, NOW_MS),
    );

    // Tiny 10-install plugin with 10 self-likes should not beat a 200-weekly-install plugin.
    const selfLikedTiny = makeEntry({
      id: "self-liked-tiny",
      downloads: 10,
      downloads7d: 10,
      likes: 10,
    });
    const steadyPopular = makeEntry({
      id: "steady-popular",
      downloads: 400,
      downloads7d: 200,
      likes: 1,
    });
    expect(scoreHostExtensionForRecommended(steadyPopular, NOW_MS)).toBeGreaterThan(
      scoreHostExtensionForRecommended(selfLikedTiny, NOW_MS),
    );

    // Abandoned DOM-injected plugin (> 45d inactive) loses to an otherwise identical active plugin.
    const staleDom = makeEntry({
      id: "stale-dom",
      downloads: 300,
      downloads7d: 60,
      publishedAt: "2026-07-01T00:00:00.000Z",
      updatedAt: "2026-07-15T00:00:00.000Z",
    });
    const maintainedDom = makeEntry({
      id: "maintained-dom",
      downloads: 300,
      downloads7d: 60,
      publishedAt: "2026-07-01T00:00:00.000Z",
      updatedAt: "2026-11-10T00:00:00.000Z",
    });
    expect(scoreHostExtensionForRecommended(maintainedDom, NOW_MS)).toBeGreaterThan(
      scoreHostExtensionForRecommended(staleDom, NOW_MS) + 0.25,
    );
  });

  it("reserves one Top-10 showcase slot for a qualified recent newcomer when Top 10 has none", () => {
    const veterans = Array.from({ length: 10 }, (_, idx) =>
      makeEntry({
        id: `vet-${idx}`,
        author: `author-v-${idx}`,
        categories: [["workflow", "tools", "interface", "analytics", "integrations"][idx % 5]!],
        downloads: 2000 - idx * 100,
        downloads7d: 600 - idx * 30,
        likes: 15,
        publishedAt: "2026-10-01T00:00:00.000Z",
        updatedAt: "2026-11-28T00:00:00.000Z",
      }),
    );
    const qualifiedNewcomer = makeEntry({
      id: "fresh-gem",
      author: "new-author",
      categories: ["appearance"],
      downloads: 22,
      downloads7d: 22,
      likes: 2,
      publishedAt: "2026-11-29T00:00:00.000Z",
      updatedAt: "2026-12-03T00:00:00.000Z",
    });
    const unpolishedNewcomer = makeEntry({
      id: "bare-gem",
      author: "bare-author",
      categories: ["appearance"],
      icon: undefined,
      screenshots: [],
      downloads: 50,
      downloads7d: 50,
      publishedAt: "2026-12-03T00:00:00.000Z",
    });

    const ranked = rankHostExtensionCatalogEntries(
      [...veterans, qualifiedNewcomer, unpolishedNewcomer],
      { host: "web", sortMode: "recommended", applyDiversity: true, nowMs: NOW_MS },
    );
    expect(ranked.slice(0, 10).map((e) => e.id)).toContain("fresh-gem");
    expect(ranked[9]?.id).toBe("fresh-gem");
    expect(ranked.slice(0, 10).map((e) => e.id)).not.toContain("bare-gem");
  });

  it("maintains strict weak ordering across all permutations for sub-1e-9 score differences", () => {
    // 5ms apart within the 14-day update boost window yields ~6.2e-10 score steps (< 1e-9),
    // which previously caused non-transitive A < B < C < A cycles under an epsilon comparator.
    const a = makeEntry({
      id: "a-ext",
      downloads: 100,
      downloads7d: 20,
      updatedAt: new Date(NOW_MS - 1_000_000).toISOString(),
    });
    const b = makeEntry({
      id: "b-ext",
      downloads: 100,
      downloads7d: 20,
      updatedAt: new Date(NOW_MS - 999_995).toISOString(),
    });
    const c = makeEntry({
      id: "c-ext",
      downloads: 100,
      downloads7d: 20,
      updatedAt: new Date(NOW_MS - 999_990).toISOString(),
    });

    const permutations = [
      [a, b, c],
      [a, c, b],
      [b, a, c],
      [b, c, a],
      [c, a, b],
      [c, b, a],
    ];
    for (const perm of permutations) {
      expect(
        rankHostExtensionCatalogEntries(perm, {
          host: "web",
          sortMode: "recommended",
          nowMs: NOW_MS,
        }).map((e) => e.id),
      ).toEqual(["c-ext", "b-ext", "a-ext"]);
    }
  });

  it("prefers compliant single-slot candidates and least-violating backfill after dual-slot extensions saturate quotas", () => {
    // One dual-slot extension saturates both appearance.theme and sidebar.thread-layout quotas in Top 6 (maxPerSlot = 1).
    const dual1 = makeEntry({
      id: "dual-1",
      author: "a1",
      slots: ["appearance.theme", "sidebar.thread-layout"],
      downloads: 500,
      downloads7d: 100,
    });
    const dual2OverCap = makeEntry({
      id: "dual-2-overcap",
      author: "a2",
      slots: ["appearance.theme", "sidebar.thread-layout"],
      downloads: 480,
      downloads7d: 95,
    });
    const badge1 = makeEntry({
      id: "badge-1",
      author: "a3",
      slots: ["sidebar.thread-badge"],
      downloads: 440,
      downloads7d: 85,
    });
    const plain1 = makeEntry({
      id: "plain-1",
      author: "a4",
      downloads: 400,
      downloads7d: 75,
    });
    const plain2 = makeEntry({
      id: "plain-2",
      author: "a5",
      downloads: 380,
      downloads7d: 70,
    });
    const plain3 = makeEntry({
      id: "plain-3",
      author: "a6",
      downloads: 360,
      downloads7d: 65,
    });
    const singleThemeDeferred = makeEntry({
      id: "single-theme-deferred",
      author: "a7",
      slots: ["appearance.theme"],
      downloads: 300,
      downloads7d: 50,
    });
    const plain4Compliant = makeEntry({
      id: "plain-4-compliant",
      author: "a8",
      downloads: 200,
      downloads7d: 30,
    });

    // 1) When a compliant candidate exists after over-cap entries, Top 6 must pick it instead of any over-cap item.
    const withCompliant = rankHostExtensionCatalogEntries(
      [dual1, dual2OverCap, badge1, plain1, plain2, plain3, singleThemeDeferred, plain4Compliant],
      { host: "web", sortMode: "recommended", applyDiversity: true, nowMs: NOW_MS },
    );
    expect(withCompliant.slice(0, 6).map((e) => e.id)).toEqual([
      "dual-1",
      "badge-1",
      "plain-1",
      "plain-2",
      "plain-3",
      "plain-4-compliant",
    ]);

    // 2) When only 5 compliant items exist, slot #6 backfills with the single-slot candidate
    //    (1 cap exceeded) rather than the higher-ranked dual-slot entry (2 caps exceeded).
    const backfillOnly = rankHostExtensionCatalogEntries(
      [dual1, dual2OverCap, badge1, plain1, plain2, plain3, singleThemeDeferred],
      { host: "web", sortMode: "recommended", applyDiversity: true, nowMs: NOW_MS },
    );
    expect(backfillOnly.slice(0, 6).map((e) => e.id)).toEqual([
      "dual-1",
      "badge-1",
      "plain-1",
      "plain-2",
      "plain-3",
      "single-theme-deferred",
    ]);
  });

  it("demotes host-incompatible items across all sort modes", () => {
    const desktopOnlyHuge = makeEntry({
      id: "desktop-giant",
      targets: ["desktop"],
      apis: { desktop: 1 },
      downloads: 9999,
      downloads7d: 999,
      publishedAt: "2026-12-04T11:00:00.000Z",
      updatedAt: "2026-12-04T11:00:00.000Z",
    });
    const webApp = makeEntry({
      id: "web-modest",
      targets: ["web"],
      apis: { web: 1 },
      downloads: 20,
      downloads7d: 5,
      publishedAt: "2026-11-20T00:00:00.000Z",
      updatedAt: "2026-11-20T00:00:00.000Z",
    });
    const webThemeWithPage = makeEntry({
      id: "web-theme-page",
      targets: ["desktop", "web"],
      apis: { page: 1, web: 1 },
      categories: ["appearance"],
      downloads: 800,
      downloads7d: 200,
    });

    for (const sortMode of ["recommended", "downloads", "likes", "newest", "updated"] as const) {
      const onWeb = rankHostExtensionCatalogEntries([desktopOnlyHuge, webApp], {
        host: "web",
        sortMode,
        nowMs: NOW_MS,
      });
      expect(onWeb.map((e) => e.id)).toEqual(["web-modest", "desktop-giant"]);

      const onDesktop = rankHostExtensionCatalogEntries([webThemeWithPage, desktopOnlyHuge], {
        host: "desktop",
        sortMode,
        nowMs: NOW_MS,
      });
      expect(onDesktop.map((e) => e.id)).toEqual(["desktop-giant", "web-theme-page"]);
    }
  });

  it("sorts explicitly by downloads, likes, newest, and updated timestamps", () => {
    const a = makeEntry({
      id: "ext-a",
      downloads: 100,
      likes: 12,
      publishedAt: "2026-11-10T00:00:00.000Z",
      updatedAt: "2026-12-04T09:00:00.000Z",
    });
    const b = makeEntry({
      id: "ext-b",
      downloads: 500,
      likes: 12,
      publishedAt: "2026-11-01T00:00:00.000Z",
      updatedAt: "2026-11-05T00:00:00.000Z",
    });
    const c = makeEntry({
      id: "ext-c",
      downloads: 25,
      likes: 40,
      publishedAt: "2026-12-03T00:00:00.000Z",
      updatedAt: "2026-12-03T00:00:00.000Z",
    });

    expect(
      rankHostExtensionCatalogEntries([a, b, c], { host: "web", sortMode: "downloads" }).map(
        (e) => e.id,
      ),
    ).toEqual(["ext-b", "ext-a", "ext-c"]);
    expect(
      rankHostExtensionCatalogEntries([a, b, c], { host: "web", sortMode: "likes" }).map(
        (e) => e.id,
      ),
    ).toEqual(["ext-c", "ext-b", "ext-a"]);
    expect(
      rankHostExtensionCatalogEntries([a, b, c], { host: "web", sortMode: "newest" }).map(
        (e) => e.id,
      ),
    ).toEqual(["ext-c", "ext-a", "ext-b"]);
    expect(
      rankHostExtensionCatalogEntries([a, b, c], { host: "web", sortMode: "updated" }).map(
        (e) => e.id,
      ),
    ).toEqual(["ext-a", "ext-c", "ext-b"]);
  });

  it("ranks search results by field relevance (exact/prefix title > substring > author > description > details)", () => {
    const detailsOnly = makeEntry({
      id: "aaa-details-hit",
      name: { en: "Unrelated Tool", "zh-CN": "无关工具" },
      description: { en: "Does other things", "zh-CN": "做别的事" },
      details: { en: "Works alongside browser tabs smoothly.", "zh-CN": "兼容标签功能" },
      downloads: 900,
      downloads7d: 300,
    });
    const descOnly = makeEntry({
      id: "bbb-desc-hit",
      name: { en: "Workspace Helper", "zh-CN": "工作区助手" },
      description: { en: "Manage browser tabs effortlessly", "zh-CN": "管理标签" },
      downloads: 500,
      downloads7d: 100,
    });
    const titleSub = makeEntry({
      id: "chatgpt-codex-tabs",
      name: { en: "Codex Tabs", "zh-CN": "Codex 标签栏" },
      downloads: 200,
      downloads7d: 80,
    });
    const titlePrefix = makeEntry({
      id: "tabs-manager",
      name: { en: "Tabs Manager", "zh-CN": "标签管理器" },
      downloads: 50,
      downloads7d: 10,
    });
    const exactMatch = makeEntry({
      id: "tabs",
      name: { en: "Tabs", "zh-CN": "标签" },
      downloads: 10,
      downloads7d: 2,
    });

    expect(scoreHostExtensionSearchRelevance(exactMatch, "tabs")).toBeGreaterThan(
      scoreHostExtensionSearchRelevance(titlePrefix, "tabs"),
    );
    expect(scoreHostExtensionSearchRelevance(titlePrefix, "tabs")).toBeGreaterThan(
      scoreHostExtensionSearchRelevance(titleSub, "tabs"),
    );
    expect(scoreHostExtensionSearchRelevance(titleSub, "tabs")).toBeGreaterThan(
      scoreHostExtensionSearchRelevance(descOnly, "tabs"),
    );
    expect(scoreHostExtensionSearchRelevance(descOnly, "tabs")).toBeGreaterThan(
      scoreHostExtensionSearchRelevance(detailsOnly, "tabs"),
    );

    const ranked = rankHostExtensionCatalogEntries(
      [detailsOnly, descOnly, titleSub, titlePrefix, exactMatch],
      { host: "web", sortMode: "downloads", query: "tabs", nowMs: NOW_MS },
    );
    expect(ranked.map((e) => e.id)).toEqual([
      "tabs",
      "tabs-manager",
      "chatgpt-codex-tabs",
      "bbb-desc-hit",
      "aaa-details-hit",
    ]);
  });

  it("places deprecated extensions behind active extensions across sort modes without consuming diversity slots", () => {
    const deprecatedGiant = makeEntry({
      id: "deprecated-giant",
      downloads: 50000,
      downloads7d: 5000,
      likes: 999,
      publishedAt: "2026-12-04T11:00:00.000Z",
      updatedAt: "2026-12-04T11:00:00.000Z",
      deprecation: { replacedBy: "core" },
    });
    const activeModest = makeEntry({
      id: "active-modest",
      downloads: 10,
      downloads7d: 2,
      likes: 1,
      publishedAt: "2026-10-01T00:00:00.000Z",
      updatedAt: "2026-10-01T00:00:00.000Z",
    });

    for (const sortMode of ["recommended", "downloads", "likes", "newest", "updated"] as const) {
      expect(
        rankHostExtensionCatalogEntries([deprecatedGiant, activeModest], {
          host: "web",
          sortMode,
          applyDiversity: true,
          nowMs: NOW_MS,
        }).map((e) => e.id),
      ).toEqual(["active-modest", "deprecated-giant"]);
    }
  });
});
