import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ROLES_CATALOG_METHOD,
  ROLES_LIKE_METHOD,
  ROLES_SAVE_METHOD,
  type RoleCatalogDocument,
  type RoleCatalogEntry,
} from "@codexhost/shared-contracts";
import { RoleCatalogService } from "../src/role-catalog.js";
import { handleRoleRequest } from "../src/roles-host.js";
import { RoleStore } from "../src/role-store.js";

const SAMPLE_ROLE: RoleCatalogEntry = {
  slug: "reviewer",
  name: {
    en: "Code Reviewer",
    "zh-CN": "代码审查员",
  },
  description: {
    en: "High-signal static code review.",
    "zh-CN": "高信噪比静态代码审查。",
  },
  avatar: "builtin:reviewer-otter",
  accentColor: "sage",
  recommendedHarnessId: "codex",
  author: "codexhost",
  authorUrl: "https://github.com/BytePioneer-AI/codex-host",
  sourceUrl:
    "https://github.com/openai/codex/blob/main/codex-rs/prompts/templates/review/rubric.md",
  license: "Apache-2.0",
  official: true,
  instructions: "# Review guidelines\nFocus on actionable bugs.",
  updatedAt: "2026-12-02T15:00:00.000Z",
};

function catalogDoc(
  roles: RoleCatalogEntry[] = [SAMPLE_ROLE],
  generatedAt = "2026-12-02T15:00:00.000Z",
): RoleCatalogDocument {
  return {
    formatVersion: 1,
    generatedAt,
    roles,
  };
}

const SECOND_ROLE: RoleCatalogEntry = {
  ...SAMPLE_ROLE,
  slug: "architect",
  name: {
    en: "System Architect",
    "zh-CN": "系统架构师",
  },
  updatedAt: "2026-12-03T15:00:00.000Z",
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("RoleCatalogService", () => {
  const dirs: string[] = [];

  async function makeHome(): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), "codexhost-role-catalog-"));
    dirs.push(dir);
    return dir;
  }

  afterEach(async () => {
    for (const dir of dirs.splice(0)) {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("races configured URLs, caches within TTL, and refreshes on demand", async () => {
    const home = await makeHome();
    let nowMs = Date.parse("2026-12-02T15:10:00.000Z");
    const calls: string[] = [];
    let mirrorAborted = false;
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input);
      calls.push(url);
      if (url.includes("mirror")) {
        return new Promise<Response>((_, reject) => {
          init?.signal?.addEventListener("abort", () => {
            mirrorAborted = true;
            reject(new DOMException("Aborted", "AbortError"));
          });
        });
      }
      return jsonResponse(catalogDoc());
    };

    const service = new RoleCatalogService({
      codexhostHome: home,
      urls: ["https://primary.example/roles.json", "https://mirror.example/roles.json"],
      statsUrl: null,
      fetchImpl,
      now: () => nowMs,
      cacheTtlMs: 60_000,
    });

    const first = await service.getCatalog();
    expect(first.roles).toEqual([SAMPLE_ROLE]);
    expect(first.stale).toBeUndefined();
    expect(first.error).toBeUndefined();
    expect(calls).toEqual([
      "https://primary.example/roles.json",
      "https://mirror.example/roles.json",
    ]);
    expect(mirrorAborted).toBe(true);

    nowMs += 30_000;
    const second = await service.getCatalog();
    expect(second.roles).toEqual([SAMPLE_ROLE]);
    expect(calls).toHaveLength(2);

    const refreshed = await service.getCatalog({ refresh: true });
    expect(refreshed.roles).toEqual([SAMPLE_ROLE]);
    expect(calls).toHaveLength(4);
  });

  it("returns the fastest valid mirror immediately when primary stalls, aborts slower mirrors, and times out stalled primary", async () => {
    const home = await makeHome();
    let primaryAborted = false;
    let slowerMirrorAborted = false;
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.includes("primary")) {
        return new Promise<Response>((_, reject) => {
          init?.signal?.addEventListener("abort", () => {
            primaryAborted = true;
            reject(new DOMException("Aborted", "AbortError"));
          });
        });
      }
      if (url.includes("gcore")) {
        return new Promise<Response>((_, reject) => {
          init?.signal?.addEventListener("abort", () => {
            slowerMirrorAborted = true;
            reject(new DOMException("Aborted", "AbortError"));
          });
        });
      }
      return jsonResponse(catalogDoc());
    };

    const service = new RoleCatalogService({
      codexhostHome: home,
      urls: [
        "https://primary.example/roles.json",
        "https://fastly.example/roles.json",
        "https://gcore.example/roles.json",
      ],
      statsUrl: null,
      fetchImpl,
      timeoutMs: 80,
    });

    const result = await service.getCatalog();
    expect(result.roles).toEqual([SAMPLE_ROLE]);
    expect(result.error).toBeUndefined();
    expect(slowerMirrorAborted).toBe(true);
    // Primary stays alive briefly for background catch-up, then aborts cleanly on timeout.
    expect(primaryAborted).toBe(false);
    await vi.waitFor(() => {
      expect(primaryAborted).toBe(true);
    });
  });

  it("falls back to mirror URL when primary fails or returns invalid schema", async () => {
    const home = await makeHome();
    const calls: string[] = [];
    const fetchImpl: typeof fetch = async (input) => {
      const url = String(input);
      calls.push(url);
      if (url.includes("primary")) {
        // Missing zh-CN name fails strict bilingual validation.
        return jsonResponse({
          formatVersion: 1,
          generatedAt: "2026-12-02T15:00:00.000Z",
          roles: [{ ...SAMPLE_ROLE, name: { en: "Only English" } }],
        });
      }
      return jsonResponse(catalogDoc());
    };

    const service = new RoleCatalogService({
      codexhostHome: home,
      urls: ["https://primary.example/roles.json", "https://mirror.example/roles.json"],
      statsUrl: null,
      fetchImpl,
    });

    const result = await service.getCatalog();
    expect(calls).toEqual([
      "https://primary.example/roles.json",
      "https://mirror.example/roles.json",
    ]);
    expect(result.roles).toEqual([SAMPLE_ROLE]);
    expect(result.error).toBeUndefined();
  });

  it("serves persisted disk cache as stale fallback when all sources fail", async () => {
    const home = await makeHome();
    let nowMs = Date.parse("2026-12-02T15:10:00.000Z");
    const online = new RoleCatalogService({
      codexhostHome: home,
      urls: ["https://primary.example/roles.json"],
      statsUrl: null,
      fetchImpl: async () => jsonResponse(catalogDoc()),
      now: () => nowMs,
      cacheTtlMs: 60_000,
    });
    await online.getCatalog();

    // Advance past TTL and create a fresh service instance with failing network.
    nowMs += 120_000;
    const offline = new RoleCatalogService({
      codexhostHome: home,
      urls: ["https://primary.example/roles.json"],
      statsUrl: null,
      fetchImpl: async () => jsonResponse({}, 503),
      now: () => nowMs,
      cacheTtlMs: 60_000,
    });
    const stale = await offline.getCatalog();
    expect(stale.roles).toEqual([SAMPLE_ROLE]);
    expect(stale.stale).toBe(true);
    expect(stale.error).toContain("HTTP 503");
  });

  it("handles codexhost/roles/catalog via handleRoleRequest", async () => {
    const home = await makeHome();
    const store = new RoleStore({ codexhostHome: home });
    const catalog = new RoleCatalogService({
      codexhostHome: home,
      urls: ["https://primary.example/roles.json"],
      statsUrl: null,
      fetchImpl: async () => jsonResponse(catalogDoc()),
    });

    const response = await handleRoleRequest(
      { id: 1, method: ROLES_CATALOG_METHOD, params: { refresh: false } },
      store,
      catalog,
    );
    expect("result" in response && response.result).toMatchObject({
      roles: [SAMPLE_ROLE],
    });
  });

  it("fetches role likes, enforces a persisted 5-like cap per role, and handles codexhost/roles/like", async () => {
    const home = await makeHome();
    let serverLikes = 10;
    let postCount = 0;
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.endsWith("/roles/likes.json")) {
        return jsonResponse({
          generatedAt: "2026-12-02T15:00:00.000Z",
          likes: { reviewer: serverLikes },
        });
      }
      if (url.endsWith("/roles/like") && init?.method === "POST") {
        postCount += 1;
        serverLikes += 1;
        return jsonResponse({ ok: true, slug: "reviewer", likes: serverLikes });
      }
      return jsonResponse(catalogDoc());
    };

    const service = new RoleCatalogService({
      codexhostHome: home,
      urls: ["https://primary.example/roles.json"],
      statsUrl: "https://stats.example",
      fetchImpl,
    });

    const initial = await service.getCatalog();
    expect(initial.likes).toEqual({ reviewer: 10 });
    expect(initial.myLikes).toEqual({});

    for (let i = 1; i <= 5; i += 1) {
      const res = await service.likeRole("reviewer");
      expect(res).toEqual({
        slug: "reviewer",
        likes: 10 + i,
        myLikes: i,
        maxLikes: 5,
      });
    }
    expect(postCount).toBe(5);

    // 6th like hits the persisted cap without calling the server again.
    const store = new RoleStore({ codexhostHome: home });
    const restarted = new RoleCatalogService({
      codexhostHome: home,
      urls: ["https://primary.example/roles.json"],
      statsUrl: "https://stats.example",
      fetchImpl,
    });
    const capped = await handleRoleRequest(
      { id: 2, method: ROLES_LIKE_METHOD, params: { slug: "reviewer" } },
      store,
      restarted,
    );
    expect("result" in capped && capped.result).toMatchObject({
      slug: "reviewer",
      myLikes: 5,
      maxLikes: 5,
      limitReached: true,
    });
    expect(postCount).toBe(5);
  });

  it("ignores unversioned local likes files, does not burn quota on failed POST, and awaits likes within 4s", async () => {
    const home = await makeHome();
    const likesFile = join(home, "roles", ".likes.json");
    await mkdir(join(home, "roles"), { recursive: true });
    await writeFile(likesFile, JSON.stringify({ reviewer: 5 }), "utf8");

    let failLike = true;
    const diagnostics: string[] = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.endsWith("/roles/likes.json")) {
        await new Promise((resolve) => setTimeout(resolve, 2_100));
        return jsonResponse({
          generatedAt: "2026-12-04T10:00:00.000Z",
          likes: { reviewer: 42 },
        });
      }
      if (url.endsWith("/roles/like") && init?.method === "POST") {
        if (failLike) {
          return jsonResponse({ error: "Not found" }, 404);
        }
        return jsonResponse({ ok: true, slug: "reviewer", likes: 43 });
      }
      return jsonResponse(catalogDoc());
    };

    const service = new RoleCatalogService({
      codexhostHome: home,
      urls: ["https://primary.example/roles.json"],
      statsUrl: "https://stats.example",
      fetchImpl,
      diagnose: (msg) => diagnostics.push(msg),
    });

    const catalog = await service.getCatalog();
    expect(catalog.likes).toEqual({ reviewer: 42 });
    expect(catalog.myLikes).toEqual({});

    await expect(service.likeRole("reviewer")).rejects.toThrow("HTTP 404");
    expect(diagnostics.some((line) => line.includes("HTTP 404"))).toBe(true);

    // Local quota was not consumed by the failed 404 request; retry succeeds and writes v2 format.
    failLike = false;
    const retry = await service.likeRole("reviewer");
    expect(retry).toEqual({
      slug: "reviewer",
      likes: 43,
      myLikes: 1,
      maxLikes: 5,
    });
    expect(JSON.parse(await readFile(likesFile, "utf8"))).toEqual({
      version: 2,
      likes: { reviewer: 1 },
    });
  });

  it("materializes catalog:<file> avatars by racing mirrors and aborting stalled sources on save", async () => {
    const home = await makeHome();
    const store = new RoleStore({ directory: join(home, "roles") });
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
    const requested: string[] = [];
    let stalledAborted = false;
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input);
      requested.push(url);
      if (url.startsWith("https://raw.example/")) {
        return new Promise<Response>((_, reject) => {
          init?.signal?.addEventListener("abort", () => {
            stalledAborted = true;
            reject(new DOMException("Aborted", "AbortError"));
          });
        });
      }
      if (url === "https://mirror.example/assets/custom-otter.png") {
        return new Response(pngBytes, { status: 200, headers: { "content-type": "image/png" } });
      }
      return new Response("not found", { status: 404 });
    };
    const service = new RoleCatalogService({
      codexhostHome: home,
      assetBaseUrls: ["https://raw.example/assets", "https://mirror.example/assets"],
      statsUrl: null,
      fetchImpl,
      timeoutMs: 60_000,
    });

    const saved = await handleRoleRequest(
      {
        id: 1,
        method: ROLES_SAVE_METHOD,
        params: {
          slug: "custom-otter",
          name: "Custom Otter",
          description: "Uses a curated custom portrait.",
          avatar: "catalog:custom-otter.png",
          accentColor: "sage",
          harnessId: "codex",
          instructions: "# Custom Otter",
        },
      },
      store,
      service,
    );

    expect("result" in saved && saved.result).toMatchObject({
      role: {
        slug: "custom-otter",
        avatar: "custom:catalog-custom-otter.png",
      },
    });
    expect(requested).toEqual([
      "https://raw.example/assets/custom-otter.png",
      "https://mirror.example/assets/custom-otter.png",
    ]);
    expect(stalledAborted).toBe(true);
    const stored = await readFile(join(home, "role-avatars", "catalog-custom-otter.png"));
    expect(stored.equals(pngBytes)).toBe(true);
  });

  it("rejects stale mirror faster than primary against local baseline and preserves fresher cache when primary fails", async () => {
    const home = await makeHome();
    let nowMs = Date.parse("2026-12-03T16:00:00.000Z");
    const T_OLD = "2026-12-02T10:00:00.000Z";
    const T_CUR = "2026-12-03T15:00:00.000Z";
    const T_NEW = "2026-12-04T15:00:00.000Z";

    // Seed disk cache with T_CUR (2 roles).
    const seeder = new RoleCatalogService({
      codexhostHome: home,
      urls: ["https://primary.example/roles.json"],
      statsUrl: null,
      fetchImpl: async () => jsonResponse(catalogDoc([SAMPLE_ROLE, SECOND_ROLE], T_CUR)),
      now: () => nowMs,
      cacheTtlMs: 60_000,
    });
    expect((await seeder.getCatalog()).roles).toHaveLength(2);

    // Advance past TTL and create a cold service instance.
    nowMs += 120_000;
    let primaryFails = false;
    const service = new RoleCatalogService({
      codexhostHome: home,
      urls: ["https://primary.example/roles.json", "https://fastly.example/roles.json"],
      statsUrl: null,
      now: () => nowMs,
      cacheTtlMs: 60_000,
      fetchImpl: async (input) => {
        const url = String(input);
        if (url.includes("fastly")) {
          // Stale mirror responds immediately with T_OLD (only 1 role).
          return jsonResponse(catalogDoc([SAMPLE_ROLE], T_OLD));
        }
        await new Promise((resolve) => setTimeout(resolve, 25));
        if (primaryFails) {
          return jsonResponse({}, 503);
        }
        return jsonResponse(catalogDoc([SAMPLE_ROLE, SECOND_ROLE], T_NEW));
      },
    });

    // 1) Stale mirror wins latency race but is rejected; service waits for primary and returns T_NEW (2 roles).
    const fresh = await service.getCatalog();
    expect(fresh.roles).toHaveLength(2);
    expect(fresh.stale).toBeUndefined();
    const cacheFile = join(home, "roles", ".catalog-cache.json");
    expect(JSON.parse(await readFile(cacheFile, "utf8")).document.generatedAt).toBe(T_NEW);

    // 2) Primary fails while stale mirror keeps returning T_OLD: must fall back to T_NEW cache without downgrading disk.
    nowMs += 120_000;
    primaryFails = true;
    const fallback = await service.getCatalog();
    expect(fallback.roles).toHaveLength(2);
    expect(fallback.stale).toBe(true);
    expect(fallback.error).toContain("HTTP 503");
    expect(JSON.parse(await readFile(cacheFile, "utf8")).document.generatedAt).toBe(T_NEW);
  });

  it("opens fast from mirror on normal load and silently upgrades cache when primary returns fresher catalog", async () => {
    const home = await makeHome();
    const T_OLD = "2026-12-02T10:00:00.000Z";
    const T_NEW = "2026-12-03T15:00:00.000Z";
    let releasePrimary!: () => void;
    const primaryGate = new Promise<void>((resolve) => {
      releasePrimary = resolve;
    });

    const service = new RoleCatalogService({
      codexhostHome: home,
      urls: ["https://primary.example/roles.json", "https://fastly.example/roles.json"],
      statsUrl: null,
      cacheTtlMs: 60_000,
      fetchImpl: async (input) => {
        const url = String(input);
        if (url.includes("fastly")) {
          return jsonResponse(catalogDoc([SAMPLE_ROLE], T_OLD));
        }
        await primaryGate;
        return jsonResponse(catalogDoc([SAMPLE_ROLE, SECOND_ROLE], T_NEW));
      },
    });

    const initial = await service.getCatalog();
    expect(initial.roles).toHaveLength(1);

    releasePrimary();
    const cacheFile = join(home, "roles", ".catalog-cache.json");
    await vi.waitFor(async () => {
      const disk = JSON.parse(await readFile(cacheFile, "utf8")) as {
        document: RoleCatalogDocument;
      };
      expect(disk.document.generatedAt).toBe(T_NEW);
      expect(disk.document.roles).toHaveLength(2);
    });

    const subsequent = await service.getCatalog();
    expect(subsequent.roles).toHaveLength(2);
  });

  it("sends no-cache on refresh, waits grace period for primary over same-age mirror, and falls back cleanly on grace timeout", async () => {
    const home = await makeHome();
    const T1 = "2026-12-02T10:00:00.000Z";
    const T2 = "2026-12-03T15:00:00.000Z";
    const T3 = "2026-12-04T15:00:00.000Z";
    const seenCacheControl: Array<string | null> = [];
    let phase: "seed" | "grace-hit" | "grace-timeout" = "seed";
    let releaseSlowPrimary!: () => void;
    const slowPrimaryGate = new Promise<void>((resolve) => {
      releaseSlowPrimary = resolve;
    });

    const service = new RoleCatalogService({
      codexhostHome: home,
      urls: ["https://primary.example/roles.json", "https://fastly.example/roles.json"],
      statsUrl: null,
      preferPrimaryGraceMs: 60,
      fetchImpl: async (input, init) => {
        const url = String(input);
        const headers = new Headers(init?.headers);
        seenCacheControl.push(headers.get("cache-control"));
        if (phase === "seed") {
          return jsonResponse(catalogDoc([SAMPLE_ROLE], T1));
        }
        if (phase === "grace-hit") {
          if (url.includes("fastly")) {
            return jsonResponse(catalogDoc([SAMPLE_ROLE], T1));
          }
          await new Promise((resolve) => setTimeout(resolve, 20));
          return jsonResponse(catalogDoc([SAMPLE_ROLE, SECOND_ROLE], T2));
        }
        if (url.includes("fastly")) {
          return jsonResponse(catalogDoc([SAMPLE_ROLE, SECOND_ROLE], T2));
        }
        await slowPrimaryGate;
        return jsonResponse(catalogDoc([SAMPLE_ROLE, SECOND_ROLE], T3));
      },
    });

    // Seed with T1.
    expect((await service.getCatalog()).roles).toHaveLength(1);
    expect(seenCacheControl.every((value) => value === null)).toBe(true);

    // Force refresh: mirror returns T1 immediately, primary returns T2 within grace window.
    seenCacheControl.length = 0;
    phase = "grace-hit";
    const refreshed = await service.getCatalog({ refresh: true });
    expect(refreshed.roles).toHaveLength(2);
    expect(seenCacheControl).toEqual(["no-cache", "no-cache"]);

    // Force refresh when primary exceeds grace window: gracefully falls back to mirror (T2)
    // and background primary still updates disk cache to T3.
    phase = "grace-timeout";
    const timedOut = await service.getCatalog({ refresh: true });
    expect(timedOut.roles).toHaveLength(2);
    expect(timedOut.error).toBeUndefined();

    releaseSlowPrimary();
    const cacheFile = join(home, "roles", ".catalog-cache.json");
    await vi.waitFor(async () => {
      const disk = JSON.parse(await readFile(cacheFile, "utf8")) as {
        document: RoleCatalogDocument;
      };
      expect(disk.document.generatedAt).toBe(T3);
    });
  });

  it("does not reuse non-refresh inflight for force refresh and prevents out-of-order generation downgrade", async () => {
    const home = await makeHome();
    const T_OLD = "2026-12-02T10:00:00.000Z";
    const T_NEW = "2026-12-03T15:00:00.000Z";
    let releaseNormal!: () => void;
    const normalGate = new Promise<void>((resolve) => {
      releaseNormal = resolve;
    });
    let fetchCount = 0;

    const service = new RoleCatalogService({
      codexhostHome: home,
      urls: ["https://primary.example/roles.json"],
      statsUrl: null,
      fetchImpl: async (_input, init) => {
        fetchCount += 1;
        const headers = new Headers(init?.headers);
        if (headers.get("cache-control") === "no-cache") {
          return jsonResponse(catalogDoc([SAMPLE_ROLE, SECOND_ROLE], T_NEW));
        }
        await normalGate;
        return jsonResponse(catalogDoc([SAMPLE_ROLE], T_OLD));
      },
    });

    const normalPromise = service.getCatalog();
    // Wait a tick so normalPromise enters inflight.
    await new Promise((resolve) => setTimeout(resolve, 10));

    // Force refresh starts a fresh request rather than reusing the pending non-refresh request.
    const refreshResult = await service.getCatalog({ refresh: true });
    expect(fetchCount).toBe(2);
    expect(refreshResult.roles).toHaveLength(2);

    // Now the older non-refresh request finishes with T_OLD: must not downgrade memory or disk cache.
    releaseNormal();
    const normalResult = await normalPromise;
    expect(normalResult.roles).toHaveLength(2);
    const cacheFile = join(home, "roles", ".catalog-cache.json");
    const disk = JSON.parse(await readFile(cacheFile, "utf8")) as {
      document: RoleCatalogDocument;
    };
    expect(disk.document.generatedAt).toBe(T_NEW);
    expect(disk.document.roles).toHaveLength(2);
  });

  it("ignores disk cache expired past staleMaxAgeMs as baseline so online catalog can recover", async () => {
    const home = await makeHome();
    const DAY_MS = 24 * 60 * 60 * 1_000;
    let nowMs = Date.parse("2026-12-01T00:00:00.000Z");
    const T_EXPIRED_HIGH = "2026-12-10T00:00:00.000Z";
    const T_LIVE_EARLIER = "2026-12-05T00:00:00.000Z";

    // Seed disk cache with a high generatedAt timestamp.
    const seeder = new RoleCatalogService({
      codexhostHome: home,
      urls: ["https://primary.example/roles.json"],
      statsUrl: null,
      fetchImpl: async () => jsonResponse(catalogDoc([SAMPLE_ROLE, SECOND_ROLE], T_EXPIRED_HIGH)),
      now: () => nowMs,
      staleMaxAgeMs: 7 * DAY_MS,
    });
    expect((await seeder.getCatalog()).roles).toHaveLength(2);

    // Advance past staleMaxAgeMs (8 days): the disk cache is no longer fallback-eligible
    // and must not block a live online catalog with an earlier generatedAt.
    nowMs += 8 * DAY_MS;
    const recoveredService = new RoleCatalogService({
      codexhostHome: home,
      urls: ["https://primary.example/roles.json", "https://fastly.example/roles.json"],
      statsUrl: null,
      fetchImpl: async () => jsonResponse(catalogDoc([SAMPLE_ROLE], T_LIVE_EARLIER)),
      now: () => nowMs,
      staleMaxAgeMs: 7 * DAY_MS,
    });

    const recovered = await recoveredService.getCatalog();
    expect(recovered.roles).toEqual([SAMPLE_ROLE]);
    expect(recovered.stale).toBeUndefined();
    expect(recovered.error).toBeUndefined();

    const cacheFile = join(home, "roles", ".catalog-cache.json");
    const disk = JSON.parse(await readFile(cacheFile, "utf8")) as {
      document: RoleCatalogDocument;
    };
    expect(disk.document.generatedAt).toBe(T_LIVE_EARLIER);
    expect(disk.document.roles).toEqual([SAMPLE_ROLE]);
  });
});
