import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  HostExtensionCatalogEntry,
  UpdateCheckResult,
  UpdateReleaseHistoryResult,
} from "@codexhost/shared-contracts";
import {
  clearSharedContributorAvatarCache,
  ContributorsAvatarLoader,
  INITIAL_CONTRIBUTOR_AVATAR_BUDGET,
  MAX_CONCURRENT_CONTRIBUTOR_AVATARS,
} from "../../src/settings/contributors-avatar-loader.js";
import {
  clearRemoteContributorsCache,
  fetchRemoteContributorsData,
  getCachedRemoteContributorsData,
  type ContributorEntry,
} from "../../src/settings/contributors-data.js";
import { createDesktopCatalogIconLoader } from "../../src/settings/desktop-extensions-catalog-icons.js";
import { createRendererUpdatePageCache } from "../../src/settings/update-cache.js";

function createMemoryStorage(): Storage {
  const store = new Map<string, string>();
  return {
    get length() {
      return store.size;
    },
    clear() {
      store.clear();
    },
    getItem(key: string) {
      return store.get(key) ?? null;
    },
    key(index: number) {
      return [...store.keys()][index] ?? null;
    },
    removeItem(key: string) {
      store.delete(key);
    },
    setItem(key: string, value: string) {
      store.set(key, value);
    },
  };
}

function makeContributor(index: number): ContributorEntry {
  return {
    id: index + 1,
    login: `dev-${index + 1}`,
    avatar: `https://github.com/dev-${index + 1}.png?size=96`,
    url: `https://github.com/dev-${index + 1}`,
    contributions: 200 - index,
    prs: Math.max(1, 50 - index),
    firstTag: "v0.1.0",
    firstTagIndex: 0,
    firstDate: "2026-08-09",
    tier: index < 5 ? "core" : "community",
  };
}

function makeCatalogEntry(id: string): HostExtensionCatalogEntry {
  return {
    id,
    version: "1.0.0",
    name: { en: id },
    description: { en: id },
    icon: `https://cdn.example.com/${id}.png`,
    downloadUrl: `https://github.com/example/${id}/releases/download/v1.0.0/${id}.zip`,
    sha256: "a".repeat(64),
    categories: ["tools"],
    trustTier: "community",
    hosts: ["desktop", "web"],
    manifestVersion: 2,
  } as unknown as HostExtensionCatalogEntry;
}

afterEach(() => {
  clearSharedContributorAvatarCache();
  clearRemoteContributorsCache();
  vi.restoreAllMocks();
});

describe("createRendererUpdatePageCache localStorage SWR", () => {
  it("persists sanitized check + history snapshots and hydrates cold instances without ephemeral status", () => {
    const storage = createMemoryStorage();
    let clock = 1_700_000_000_000;
    const cache1 = createRendererUpdatePageCache({ storage, now: () => clock });

    const check: UpdateCheckResult = {
      currentVersion: "1.2.2",
      installation: "macos-dmg",
      latestVersion: "1.2.3",
      updateAvailable: true,
      installationAvailable: true,
      releaseNotes: "Release 1.2.3",
      releaseNotesUrl: "https://github.com/BytePioneer-AI/codex-host/releases/tag/v1.2.3",
      status: {
        version: "1.2.3",
        installation: "macos-dmg",
        phase: "downloading",
        updatedAt: "2026-12-23T00:00:00Z",
        error: null,
      },
      error: null,
      checkedAt: clock,
      backgroundPhase: "downloading",
      runningTaskCount: 2,
    };
    const history: UpdateReleaseHistoryResult = {
      releases: [
        {
          version: "1.2.3",
          publishedAt: "2026-12-23T00:00:00Z",
          releaseNotes: "Latest notes",
          releaseNotesUrl: "https://github.com/BytePioneer-AI/codex-host/releases/tag/v1.2.3",
        },
      ],
      fetchedAt: clock,
    };

    cache1.setCheck(check);
    cache1.setHistory(history);

    // Cold cache instance hydrates version + release notes cleanly, stripping ephemeral status.
    const cache2 = createRendererUpdatePageCache({ storage, now: () => clock + 60_000 });
    const hydratedCheck = cache2.getCheck();
    expect(hydratedCheck).toMatchObject({
      currentVersion: "1.2.2",
      latestVersion: "1.2.3",
      updateAvailable: true,
      status: null,
      error: null,
      stale: true,
    });
    expect(hydratedCheck?.backgroundPhase).toBeUndefined();
    expect(hydratedCheck?.runningTaskCount).toBeUndefined();
    expect(cache2.getHistory()?.releases.map((r) => r.version)).toEqual(["1.2.3"]);

    // Expired snapshots (> 7 days) are ignored.
    const expired = createRendererUpdatePageCache({
      storage,
      now: () => clock + 8 * 24 * 60 * 60 * 1000,
    });
    expect(expired.getCheck()).toBeNull();
    expect(expired.getHistory()).toBeNull();

    cache2.clear();
    expect(storage.length).toBe(0);
  });
});

describe("createDesktopCatalogIconLoader bounded concurrency", () => {
  it("caps concurrent catalog icon RPCs to <= 3 while resolving all requested icons", async () => {
    let active = 0;
    let peakActive = 0;
    const resolvers: Array<() => void> = [];
    const pngBase64 = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).toString("base64");

    const loader = createDesktopCatalogIconLoader(() => async () => {
      active += 1;
      peakActive = Math.max(peakActive, active);
      await new Promise<void>((resolve) => {
        resolvers.push(resolve);
      });
      active -= 1;
      return { mimeType: "image/png", base64: pngBase64 };
    });

    const entries = Array.from({ length: 10 }, (_, idx) => makeCatalogEntry(`ext-${idx}`));
    const promises = entries.map((entry) => loader.load(entry));

    await vi.waitFor(() => expect(resolvers.length).toBe(3));
    expect(peakActive).toBe(3);

    while (resolvers.length > 0) {
      const next = resolvers.shift();
      next?.();
      await Promise.resolve();
      await new Promise((r) => setTimeout(r, 0));
    }

    const results = await Promise.all(promises);
    expect(peakActive).toBe(3);
    expect(results.every((url) => url?.startsWith("data:image/png;base64,"))).toBe(true);
  });
});

describe("ContributorsAvatarLoader", () => {
  it("caps initial eager loads to budget and concurrency <= 4, supports visibility gate, on-demand prioritize, and shared cache", () => {
    const pendingImages: Array<{
      src: string;
      naturalWidth: number;
      decoding: string;
      referrerPolicy: string;
      onload: (() => void) | null;
      onerror: (() => void) | null;
    }> = [];
    let peakActive = 0;
    let active = 0;

    class FakeImage {
      naturalWidth = 96;
      decoding = "";
      referrerPolicy = "";
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      private _src = "";
      get src(): string {
        return this._src;
      }
      set src(value: string) {
        this._src = value;
        active += 1;
        peakActive = Math.max(peakActive, active);
        pendingImages.push(this);
      }
    }

    const completeOne = (img: (typeof pendingImages)[number]) => {
      active -= 1;
      img.onload?.();
    };

    const contributors = Array.from({ length: 150 }, (_, idx) => makeContributor(idx));
    const loader = new ContributorsAvatarLoader({
      imageCtor: FakeImage as unknown as typeof Image,
      getColor: () => "#64748b",
      getInitials: (login) => login.slice(0, 2).toUpperCase(),
      useSharedCache: true,
    });

    loader.setVisible(false);
    loader.prepare(contributors);
    // Offscreen pool fires 0 image requests until visible.
    expect(pendingImages).toHaveLength(0);

    loader.setVisible(true);
    expect(pendingImages).toHaveLength(MAX_CONCURRENT_CONTRIBUTOR_AVATARS);
    expect(peakActive).toBe(MAX_CONCURRENT_CONTRIBUTOR_AVATARS);

    // Drain initial batch.
    let loadedCount = 0;
    while (pendingImages.length > 0) {
      const img = pendingImages.shift()!;
      loadedCount += 1;
      completeOne(img);
    }
    expect(peakActive).toBe(MAX_CONCURRENT_CONTRIBUTOR_AVATARS);
    expect(loadedCount).toBe(INITIAL_CONTRIBUTOR_AVATAR_BUDGET);

    // Out-of-budget contributor #120 is not loaded eagerly, but loads immediately on prioritize().
    const tailContributor = contributors[120]!;
    expect(loader.get(tailContributor)?.loaded).toBe(false);
    loader.prioritize(tailContributor);
    expect(pendingImages).toHaveLength(1);
    completeOne(pendingImages.shift()!);
    expect(loader.get(tailContributor)?.loaded).toBe(true);

    // A fresh loader reuses sharedLoadedAvatars for already-loaded contributors with 0 network requests.
    const remounted = new ContributorsAvatarLoader({
      imageCtor: FakeImage as unknown as typeof Image,
      getColor: () => "#64748b",
      getInitials: (login) => login.slice(0, 2).toUpperCase(),
      useSharedCache: true,
    });
    remounted.prepare(contributors.slice(0, INITIAL_CONTRIBUTOR_AVATAR_BUDGET));
    expect(pendingImages).toHaveLength(0);
    expect(remounted.get(contributors[0]!)?.loaded).toBe(true);
  });

  it("preserves exact login-to-avatar mapping when rank-derived numeric IDs swap across dataset refreshes", () => {
    const pendingImages: Array<{
      src: string;
      naturalWidth: number;
      decoding: string;
      referrerPolicy: string;
      onload: (() => void) | null;
      onerror: (() => void) | null;
    }> = [];

    class FakeImage {
      naturalWidth = 96;
      decoding = "";
      referrerPolicy = "";
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      private _src = "";
      get src(): string {
        return this._src;
      }
      set src(value: string) {
        this._src = value;
        pendingImages.push(this);
      }
    }

    const aliceV1: ContributorEntry = {
      ...makeContributor(0),
      id: 1,
      login: "alice",
      avatar: "https://avatars.githubusercontent.com/u/101?v=4&s=96",
      contributions: 50,
    };
    const bobV1: ContributorEntry = {
      ...makeContributor(1),
      id: 2,
      login: "bob",
      avatar: "https://avatars.githubusercontent.com/u/202?v=4&s=96",
      contributions: 40,
    };

    const loader = new ContributorsAvatarLoader({
      imageCtor: FakeImage as unknown as typeof Image,
      getColor: () => "#64748b",
      getInitials: (login) => login.slice(0, 2).toUpperCase(),
      useSharedCache: false,
    });

    loader.prepare([aliceV1, bobV1]);
    while (pendingImages.length > 0) {
      pendingImages.shift()!.onload?.();
    }
    expect(loader.get(aliceV1)?.img?.src).toBe(aliceV1.avatar);
    expect(loader.get(bobV1)?.img?.src).toBe(bobV1.avatar);

    // Remote dataset renumbers rank IDs: bob overtakes alice (bob becomes id=1, alice becomes id=2),
    // and charlie takes id=3.
    const bobV2: ContributorEntry = { ...bobV1, id: 1, contributions: 80 };
    const aliceV2: ContributorEntry = { ...aliceV1, id: 2, contributions: 50 };
    const charlieV2: ContributorEntry = {
      ...makeContributor(2),
      id: 3,
      login: "charlie",
      avatar: "https://avatars.githubusercontent.com/u/303?v=4&s=96",
      contributions: 10,
    };

    loader.prepare([bobV2, aliceV2, charlieV2]);
    while (pendingImages.length > 0) {
      pendingImages.shift()!.onload?.();
    }

    expect(loader.get(bobV2)?.img?.src).toBe(bobV1.avatar);
    expect(loader.get(aliceV2)?.img?.src).toBe(aliceV1.avatar);
    expect(loader.get(charlieV2)?.img?.src).toBe(charlieV2.avatar);
  });
});

describe("fetchRemoteContributorsData dedupe and synchronous cache", () => {
  it("deduplicates concurrent fetches and returns cached dataset synchronously on revisit", async () => {
    const url = "https://dl.chost.dev/contributors.json";
    let fetchCount = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });

    vi.stubGlobal("fetch", async () => {
      fetchCount += 1;
      await gate;
      return {
        ok: true,
        json: async () => ({
          stats: {
            contributors: 1,
            prs: 5,
            commits: 20,
            releases: 1,
            firstTag: "v0.1.0",
            latestTag: "v0.1.0",
          },
          tags: [
            {
              index: 0,
              name: "v0.1.0",
              date: "2026-08-09",
              newContributors: 1,
              totalContributors: 1,
              weight: 1,
            },
          ],
          contributors: [makeContributor(0)],
        }),
      };
    });

    const controller = new AbortController();
    const p1 = fetchRemoteContributorsData(url, controller.signal);
    const p2 = fetchRemoteContributorsData(url, controller.signal);
    release();
    const [d1, d2] = await Promise.all([p1, p2]);
    expect(fetchCount).toBe(1);
    expect(d1?.contributors[0]?.login).toBe("dev-1");
    expect(d2?.contributors[0]?.login).toBe("dev-1");
    expect(getCachedRemoteContributorsData(url)?.contributors[0]?.login).toBe("dev-1");
  });
});
