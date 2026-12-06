import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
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

function catalogDoc(roles: RoleCatalogEntry[] = [SAMPLE_ROLE]): RoleCatalogDocument {
  return {
    formatVersion: 1,
    generatedAt: "2026-12-02T15:00:00.000Z",
    roles,
  };
}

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

  it("returns the fastest valid mirror immediately when primary stalls and aborts the stalled request", async () => {
    const home = await makeHome();
    let primaryAborted = false;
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
      return jsonResponse(catalogDoc());
    };

    const service = new RoleCatalogService({
      codexhostHome: home,
      urls: ["https://primary.example/roles.json", "https://fastly.example/roles.json"],
      statsUrl: null,
      fetchImpl,
      timeoutMs: 60_000,
    });

    const result = await service.getCatalog();
    expect(result.roles).toEqual([SAMPLE_ROLE]);
    expect(result.error).toBeUndefined();
    expect(primaryAborted).toBe(true);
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
});
