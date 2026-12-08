import { describe, expect, it } from "vitest";
import {
  hostExtensionCatalogEntrySchema,
  isHostExtensionCompatibleWithHost,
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

  it("gates newcomer boost on icon + screenshots and caps update boost at 0.15", () => {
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

    const deltaNewcomer =
      scoreHostExtensionForRecommended(polishedNewcomer, NOW_MS) -
      scoreHostExtensionForRecommended(bareNewcomer, NOW_MS);
    // +0.30 quality (icon+screenshots) + ~0.45 newcomer boost
    expect(deltaNewcomer).toBeGreaterThan(0.7);
    expect(scoreHostExtensionForRecommended(staleEstablished, NOW_MS)).toBeGreaterThan(
      scoreHostExtensionForRecommended(freshlyBumpedLow, NOW_MS),
    );
  });

  it("applies top-6 diversity guardrail by author and exclusive slot only when enabled", () => {
    const entries = [
      makeEntry({
        id: "theme-1",
        author: "alice",
        slots: ["appearance.theme"],
        downloads: 500,
        downloads7d: 100,
      }),
      makeEntry({
        id: "theme-2",
        author: "bob",
        slots: ["appearance.theme"],
        downloads: 480,
        downloads7d: 95,
      }),
      makeEntry({
        id: "theme-3",
        author: "carol",
        slots: ["appearance.theme"],
        downloads: 460,
        downloads7d: 90,
      }),
      makeEntry({ id: "tool-1", author: "alice", downloads: 440, downloads7d: 85 }),
      makeEntry({ id: "tool-2", author: "alice", downloads: 420, downloads7d: 80 }),
      makeEntry({ id: "workflow-1", author: "dave", downloads: 300, downloads7d: 60 }),
      makeEntry({ id: "workflow-2", author: "erin", downloads: 280, downloads7d: 55 }),
      makeEntry({ id: "workflow-3", author: "frank", downloads: 260, downloads7d: 50 }),
    ];

    const diversified = rankHostExtensionCatalogEntries(entries, {
      host: "web",
      sortMode: "recommended",
      applyDiversity: true,
      nowMs: NOW_MS,
    });
    const top6 = diversified.slice(0, 6).map((e) => e.id);
    // theme-3 (3rd appearance.theme) and tool-2 (3rd by alice) must be deferred past top 6.
    expect(top6).not.toContain("theme-3");
    expect(top6).not.toContain("tool-2");
    expect(top6).toEqual([
      "theme-1",
      "theme-2",
      "tool-1",
      "workflow-1",
      "workflow-2",
      "workflow-3",
    ]);
    expect(diversified.slice(6).map((e) => e.id)).toEqual(["theme-3", "tool-2"]);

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
      "theme-3",
      "tool-1",
      "tool-2",
    ]);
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
    // Two dual-slot extensions saturate both appearance.theme and sidebar.thread-layout quotas.
    const dual1 = makeEntry({
      id: "dual-1",
      author: "a1",
      slots: ["appearance.theme", "sidebar.thread-layout"],
      downloads: 500,
      downloads7d: 100,
    });
    const dual2 = makeEntry({
      id: "dual-2",
      author: "a2",
      slots: ["appearance.theme", "sidebar.thread-layout"],
      downloads: 480,
      downloads7d: 95,
    });
    const dual3OverCap = makeEntry({
      id: "dual-3-overcap",
      author: "a3",
      slots: ["appearance.theme", "sidebar.thread-layout"],
      downloads: 460,
      downloads7d: 90,
    });
    const badge1 = makeEntry({
      id: "badge-1",
      author: "a4",
      slots: ["sidebar.thread-badge"],
      downloads: 440,
      downloads7d: 85,
    });
    const badge2 = makeEntry({
      id: "badge-2",
      author: "a5",
      slots: ["sidebar.thread-badge"],
      downloads: 420,
      downloads7d: 80,
    });
    const plain1 = makeEntry({
      id: "plain-1",
      author: "a6",
      downloads: 400,
      downloads7d: 75,
    });
    const singleThemeDeferred = makeEntry({
      id: "single-theme-deferred",
      author: "a7",
      slots: ["appearance.theme"],
      downloads: 300,
      downloads7d: 50,
    });
    const plain2Compliant = makeEntry({
      id: "plain-2-compliant",
      author: "a8",
      downloads: 200,
      downloads7d: 30,
    });

    // 1) When a compliant candidate exists after over-cap entries, Top 6 must pick it instead of any over-cap item.
    const withCompliant = rankHostExtensionCatalogEntries(
      [dual1, dual2, dual3OverCap, badge1, badge2, plain1, singleThemeDeferred, plain2Compliant],
      { host: "web", sortMode: "recommended", applyDiversity: true, nowMs: NOW_MS },
    );
    expect(withCompliant.slice(0, 6).map((e) => e.id)).toEqual([
      "dual-1",
      "dual-2",
      "badge-1",
      "badge-2",
      "plain-1",
      "plain-2-compliant",
    ]);

    // 2) When only 5 compliant items exist, slot #6 backfills with the single-slot candidate
    //    (1 cap exceeded) rather than the higher-ranked dual-slot entry (2 caps exceeded).
    const backfillOnly = rankHostExtensionCatalogEntries(
      [dual1, dual2, dual3OverCap, badge1, badge2, plain1, singleThemeDeferred],
      { host: "web", sortMode: "recommended", applyDiversity: true, nowMs: NOW_MS },
    );
    expect(backfillOnly.slice(0, 6).map((e) => e.id)).toEqual([
      "dual-1",
      "dual-2",
      "badge-1",
      "badge-2",
      "plain-1",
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
});
