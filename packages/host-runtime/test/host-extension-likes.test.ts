import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { releaseHostExtensionCatalog } from "@codexhost/harness-plugin-files";
import {
  EXTENSION_LIKES_MAX_PER_EXTENSION,
  HOST_EXTENSION_CATALOG_MIRROR_URL,
  HOST_EXTENSION_CATALOG_URL,
  HOST_EXTENSIONS_RPC as RPC,
} from "@codexhost/shared-contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HostExtensionManager } from "../src/host-extension-manager.js";
import { handleHostExtensionRequest } from "../src/host-extension-requests.js";

const SAMPLE_CATALOG = {
  schemaVersion: 2,
  generatedAt: "2026-12-07T00:00:00.000Z",
  extensions: [
    {
      id: "sidebar-thread-tree",
      version: "0.2.0",
      format: "codexhost",
      targets: ["desktop"],
      apis: { desktop: 1 },
      name: { en: "Sidebar Thread Tree", "zh-CN": "侧边栏线程树" },
      description: { en: "Tree layout for threads.", "zh-CN": "线程树布局。" },
      author: "codexhost",
      repository: "https://github.com/BytePioneer-AI/sidebar-thread-tree",
      downloadUrl:
        "https://github.com/BytePioneer-AI/sidebar-thread-tree/releases/download/v0.2.0/sidebar-thread-tree.zip",
      sha256: "a".repeat(64),
    },
    {
      id: "focus-pomodoro",
      version: "1.0.0",
      format: "codexhost",
      targets: ["web", "desktop"],
      apis: { page: 1 },
      name: { en: "Focus Pomodoro", "zh-CN": "专注番茄钟" },
      description: { en: "Timer widget.", "zh-CN": "计时器。" },
      author: "codexhost",
      repository: "https://github.com/BytePioneer-AI/focus-pomodoro",
      downloadUrl:
        "https://github.com/BytePioneer-AI/focus-pomodoro/releases/download/v1.0.0/focus-pomodoro.zip",
      sha256: "b".repeat(64),
    },
  ],
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("HostExtensionManager likes", () => {
  let dataDir: string;
  const cleanup: (() => Promise<void> | void)[] = [];

  beforeEach(async () => {
    dataDir = await mkdtemp(path.join(tmpdir(), "codexhost-ext-likes-"));
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    for (const dispose of cleanup.splice(0).reverse()) await dispose();
    await releaseHostExtensionCatalog(dataDir);
    await rm(dataDir, { recursive: true, force: true });
  });

  it("merges remote stats likes with local myLikes, serializes concurrent clicks, enforces persisted 5-like cap, and prevents stale regressions", async () => {
    let remoteLikes = 10;
    let statsLikes = 10;
    let postCount = 0;
    let inFlightPosts = 0;
    let maxConcurrentPosts = 0;

    vi.stubEnv("CODEXHOST_DESKTOP_EXTENSIONS_STATS_URL", "https://stats.example/counter/");
    vi.stubGlobal("fetch", async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === HOST_EXTENSION_CATALOG_URL || url === HOST_EXTENSION_CATALOG_MIRROR_URL) {
        return jsonResponse(SAMPLE_CATALOG);
      }
      if (url === "https://stats.example/counter/stats.json") {
        return jsonResponse({
          generatedAt: "2026-12-07T00:00:00.000Z",
          downloads: { "sidebar-thread-tree": 120 },
          likes: { "sidebar-thread-tree": statsLikes },
        });
      }
      if (url === "https://stats.example/counter/extensions/like" && init?.method === "POST") {
        inFlightPosts += 1;
        maxConcurrentPosts = Math.max(maxConcurrentPosts, inFlightPosts);
        const body = JSON.parse(String(init.body)) as { id: string; delta: number };
        expect(body).toEqual({ id: "sidebar-thread-tree", delta: 1 });
        await new Promise((resolve) => setTimeout(resolve, 15));
        postCount += 1;
        remoteLikes += 1;
        inFlightPosts -= 1;
        return jsonResponse({ ok: true, id: body.id, likes: remoteLikes });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    const manager = new HostExtensionManager(dataDir, () => undefined);
    cleanup.push(() => manager.close());

    const initial = await manager.catalog({ forceRefresh: true });
    expect(initial.likes).toEqual({ "sidebar-thread-tree": 10 });
    expect(initial.myLikes).toEqual({});
    expect(initial.extensions.find((e) => e.id === "sidebar-thread-tree")?.likes).toBe(10);
    expect(initial.extensions.find((e) => e.id === "focus-pomodoro")?.likes).toBeUndefined();

    // Rapidly fire 6 concurrent likes: first 5 serialize and hit server, 6th hits cap.
    const burst = await Promise.all(
      Array.from({ length: 6 }, () => manager.like({ id: "sidebar-thread-tree" })),
    );
    expect(maxConcurrentPosts).toBe(1);
    expect(postCount).toBe(5);
    expect(burst.slice(0, 5)).toEqual([
      {
        id: "sidebar-thread-tree",
        likes: 11,
        myLikes: 1,
        maxLikes: EXTENSION_LIKES_MAX_PER_EXTENSION,
      },
      {
        id: "sidebar-thread-tree",
        likes: 12,
        myLikes: 2,
        maxLikes: EXTENSION_LIKES_MAX_PER_EXTENSION,
      },
      {
        id: "sidebar-thread-tree",
        likes: 13,
        myLikes: 3,
        maxLikes: EXTENSION_LIKES_MAX_PER_EXTENSION,
      },
      {
        id: "sidebar-thread-tree",
        likes: 14,
        myLikes: 4,
        maxLikes: EXTENSION_LIKES_MAX_PER_EXTENSION,
      },
      {
        id: "sidebar-thread-tree",
        likes: 15,
        myLikes: 5,
        maxLikes: EXTENSION_LIKES_MAX_PER_EXTENSION,
      },
    ]);
    expect(burst[5]).toEqual({
      id: "sidebar-thread-tree",
      likes: 15,
      myLikes: 5,
      maxLikes: EXTENSION_LIKES_MAX_PER_EXTENSION,
      limitReached: true,
    });

    // Even when /stats.json is still serving a stale lower count (10), knownMinLikes prevents regression.
    statsLikes = 10;
    const afterBurst = await manager.catalog({ forceRefresh: true });
    expect(afterBurst.likes).toEqual({ "sidebar-thread-tree": 15 });
    expect(afterBurst.myLikes).toEqual({ "sidebar-thread-tree": 5 });
    expect(afterBurst.extensions.find((e) => e.id === "sidebar-thread-tree")?.likes).toBe(15);

    // Persisted v2 file enforces cap across manager restarts without another POST.
    const likesFile = path.join(dataDir, "host-extensions", ".likes.json");
    expect(JSON.parse(await readFile(likesFile, "utf8"))).toEqual({
      version: 2,
      likes: { "sidebar-thread-tree": 5 },
    });

    const restarted = new HostExtensionManager(dataDir, () => undefined);
    cleanup.push(() => restarted.close());
    const rpcReply = await handleHostExtensionRequest(restarted, RPC.like, {
      id: "sidebar-thread-tree",
    });
    expect(rpcReply).toEqual({
      result: {
        id: "sidebar-thread-tree",
        likes: 5,
        myLikes: 5,
        maxLikes: EXTENSION_LIKES_MAX_PER_EXTENSION,
        limitReached: true,
      },
    });
    expect(postCount).toBe(5);
  });

  it("ignores unversioned local likes files and does not consume local quota when POST fails", async () => {
    const likesFile = path.join(dataDir, "host-extensions", ".likes.json");
    await mkdir(path.dirname(likesFile), { recursive: true });
    await writeFile(likesFile, JSON.stringify({ "focus-pomodoro": 5 }), "utf8");

    let mode: "http-error" | "network-error" | "bad-json" | "ok" = "http-error";
    const diagnostics: string[] = [];

    vi.stubEnv("CODEXHOST_DESKTOP_EXTENSIONS_STATS_URL", "https://stats.example/");
    vi.stubGlobal("fetch", async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === HOST_EXTENSION_CATALOG_URL || url === HOST_EXTENSION_CATALOG_MIRROR_URL) {
        return jsonResponse(SAMPLE_CATALOG);
      }
      if (url === "https://stats.example/stats.json") {
        return jsonResponse({
          generatedAt: "2026-12-07T00:00:00.000Z",
          downloads: {},
          likes: { "focus-pomodoro": 42 },
        });
      }
      if (url === "https://stats.example/extensions/like" && init?.method === "POST") {
        if (mode === "http-error") return jsonResponse({ error: "Service unavailable" }, 503);
        if (mode === "network-error") throw new Error("ECONNREFUSED secret-internal-host");
        if (mode === "bad-json") return jsonResponse({ unexpected: true }, 200);
        return jsonResponse({ ok: true, id: "focus-pomodoro", likes: 43 });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    const manager = new HostExtensionManager(
      dataDir,
      () => undefined,
      (msg) => diagnostics.push(msg),
    );
    cleanup.push(() => manager.close());

    const catalog = await manager.catalog({ forceRefresh: true });
    expect(catalog.likes).toEqual({ "focus-pomodoro": 42 });
    expect(catalog.myLikes).toEqual({});

    const httpFailure = await handleHostExtensionRequest(manager, RPC.like, {
      id: "focus-pomodoro",
    });
    expect(httpFailure).toEqual({
      error: { code: -32000, message: "Extension like failed: HTTP 503" },
    });

    mode = "network-error";
    const netFailure = await handleHostExtensionRequest(manager, RPC.like, {
      id: "focus-pomodoro",
    });
    expect(netFailure).toEqual({
      error: { code: -32000, message: "Extension like request failed" },
    });
    expect(JSON.stringify(netFailure)).not.toContain("secret-internal-host");

    mode = "bad-json";
    const payloadFailure = await handleHostExtensionRequest(manager, RPC.like, {
      id: "focus-pomodoro",
    });
    expect(payloadFailure).toEqual({
      error: { code: -32000, message: "Extension like failed: invalid response" },
    });

    // Reject invalid params without touching storage or network.
    const invalidParams = await handleHostExtensionRequest(manager, RPC.like, {
      id: "Invalid_ID",
    });
    expect(invalidParams).toMatchObject({ error: { code: -32602 } });

    // Local quota was preserved across all failed attempts; retry succeeds with myLikes = 1.
    mode = "ok";
    const retry = await handleHostExtensionRequest(manager, RPC.like, {
      id: "focus-pomodoro",
    });
    expect(retry).toEqual({
      result: {
        id: "focus-pomodoro",
        likes: 43,
        myLikes: 1,
        maxLikes: EXTENSION_LIKES_MAX_PER_EXTENSION,
      },
    });
    expect(JSON.parse(await readFile(likesFile, "utf8"))).toEqual({
      version: 2,
      likes: { "focus-pomodoro": 1 },
    });
    expect(diagnostics.some((line) => line.includes("HTTP 503"))).toBe(true);
  });

  it("keeps local like counting working without outbound requests when statsUrl is disabled", async () => {
    vi.stubEnv("CODEXHOST_DESKTOP_EXTENSIONS_STATS_URL", "off");
    const fetchCalls: string[] = [];
    vi.stubGlobal("fetch", async (input: string | URL) => {
      const url = String(input);
      fetchCalls.push(url);
      if (url === HOST_EXTENSION_CATALOG_URL || url === HOST_EXTENSION_CATALOG_MIRROR_URL) {
        return jsonResponse(SAMPLE_CATALOG);
      }
      throw new Error(`Unexpected outbound stats/like request: ${url}`);
    });

    const manager = new HostExtensionManager(dataDir, () => undefined);
    cleanup.push(() => manager.close());

    const firstLike = await manager.like({ id: "focus-pomodoro" });
    expect(firstLike).toEqual({
      id: "focus-pomodoro",
      likes: 1,
      myLikes: 1,
      maxLikes: EXTENSION_LIKES_MAX_PER_EXTENSION,
    });
    expect(fetchCalls).toEqual([]);

    const catalog = await manager.catalog({ forceRefresh: true });
    expect(catalog.likes).toEqual({ "focus-pomodoro": 1 });
    expect(catalog.myLikes).toEqual({ "focus-pomodoro": 1 });
    expect(catalog.extensions.find((e) => e.id === "focus-pomodoro")?.likes).toBe(1);
    expect(
      fetchCalls.some((url) => url.includes("/extensions/like") || url.includes("stats.json")),
    ).toBe(false);
  });

  it("preserves last-known remote likes on transient stats outage and enforces the in-memory cap if disk write fails", async () => {
    let statsAvailable = true;
    let remoteLikes = 18;
    let postCount = 0;
    const diagnostics: string[] = [];

    vi.stubEnv("CODEXHOST_DESKTOP_EXTENSIONS_STATS_URL", "https://stats.example/");
    vi.stubGlobal("fetch", async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === HOST_EXTENSION_CATALOG_URL || url === HOST_EXTENSION_CATALOG_MIRROR_URL) {
        return jsonResponse(SAMPLE_CATALOG);
      }
      if (url === "https://stats.example/stats.json") {
        if (!statsAvailable) return jsonResponse({ error: "unavailable" }, 503);
        return jsonResponse({
          generatedAt: "2026-12-07T00:00:00.000Z",
          downloads: { "sidebar-thread-tree": 120 },
          likes: { "sidebar-thread-tree": 33, "focus-pomodoro": remoteLikes },
        });
      }
      if (url === "https://stats.example/extensions/like" && init?.method === "POST") {
        postCount += 1;
        remoteLikes += 1;
        return jsonResponse({ ok: true, id: "focus-pomodoro", likes: remoteLikes });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    const manager = new HostExtensionManager(
      dataDir,
      () => undefined,
      (msg) => diagnostics.push(msg),
    );
    cleanup.push(() => manager.close());

    const initial = await manager.catalog({ forceRefresh: true });
    expect(initial.likes).toEqual({ "sidebar-thread-tree": 33, "focus-pomodoro": 18 });

    // Transient stats outage on a later refresh must not zero out previously known remote likes.
    statsAvailable = false;
    const duringOutage = await manager.catalog({ forceRefresh: true });
    expect(duringOutage.likes).toEqual({ "sidebar-thread-tree": 33, "focus-pomodoro": 18 });
    expect(duringOutage.extensions.find((e) => e.id === "sidebar-thread-tree")?.likes).toBe(33);

    // Block .likes.json persistence by placing a directory at the target path; cap must still hold in memory.
    const likesPath = path.join(dataDir, "host-extensions", ".likes.json");
    await mkdir(likesPath, { recursive: true });
    for (let i = 1; i <= EXTENSION_LIKES_MAX_PER_EXTENSION; i += 1) {
      const reply = await manager.like({ id: "focus-pomodoro" });
      expect(reply.myLikes).toBe(i);
      expect(reply.limitReached).toBeUndefined();
    }
    const capped = await manager.like({ id: "focus-pomodoro" });
    expect(capped).toEqual({
      id: "focus-pomodoro",
      likes: 23,
      myLikes: EXTENSION_LIKES_MAX_PER_EXTENSION,
      maxLikes: EXTENSION_LIKES_MAX_PER_EXTENSION,
      limitReached: true,
    });
    expect(postCount).toBe(EXTENSION_LIKES_MAX_PER_EXTENSION);
    expect(diagnostics.some((line) => line.includes("Extension likes cache write failed"))).toBe(
      true,
    );
  });
});
