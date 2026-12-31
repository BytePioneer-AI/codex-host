import { describe, expect, it, vi } from "vitest";

import {
  createWebAnnualReportShareTransport,
  createWebUsageStatisticsSource,
  webServerCall,
} from "../src/web-usage-statistics-source.js";

describe("web usage statistics transport", () => {
  it("sends a request when randomUUID is unavailable", async () => {
    const fetchMock = vi.fn(async (_url: string, _init: RequestInit) => ({
      ok: true,
      json: async () => ({ result: { ok: true, value: "ok" } }),
    }));
    vi.stubGlobal("crypto", { getRandomValues: (bytes: Uint8Array) => bytes.fill(7) });
    vi.stubGlobal("fetch", fetchMock);
    try {
      await expect(webServerCall("method", {})).resolves.toBe("ok");
      const body = JSON.parse(fetchMock.mock.calls[0]![1].body as string);
      expect(body.rpcId).toMatch(/^[0-9a-f]{32}$/);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("offers enabled paired computers and forwards their usage reads through the Web server", async () => {
    const local = vi.fn(async () => ({ machine: "local" }));
    const call = vi.fn(async (method: string, args: Record<string, unknown>) =>
      method === "codexhost/remote-peers/list"
        ? {
            peers: [
              { hostId: "remote-peer:studio", name: "Studio", enabled: true },
              { hostId: "remote-peer:old", name: "Old laptop", enabled: false },
              { hostId: "remote-ssh-codex-managed:x", name: "Not a peer", enabled: true },
            ],
          }
        : { forwarded: args },
    );
    const source = createWebUsageStatisticsSource({ local, call });

    await expect(source.hosts()).resolves.toEqual([
      { hostId: "remote-peer:studio", label: "Studio" },
    ]);
    await expect(
      source.request("codexhost/usage/statistics/get", { range: "7d" }, "remote-peer:studio"),
    ).resolves.toEqual({
      forwarded: {
        peerId: "studio",
        method: "codexhost/usage/statistics/get",
        params: { range: "7d" },
      },
    });
    await expect(source.request("codexhost/usage/statistics/get", {}, "local")).resolves.toEqual({
      machine: "local",
    });
    // Nothing outside the usage page's own methods is sent to a paired computer.
    await expect(
      source.request("codexhost/update/start", {}, "remote-peer:studio"),
    ).rejects.toThrow("not available");
  });

  it("forwards optional AbortSignal to fetch, local, and remote calls", async () => {
    const controller = new AbortController();
    const fetchMock = vi.fn(async (_url: string, _init: RequestInit) => ({
      ok: true,
      json: async () => ({ result: { ok: true, value: "ok" } }),
    }));
    vi.stubGlobal("crypto", { getRandomValues: (bytes: Uint8Array) => bytes.fill(3) });
    vi.stubGlobal("fetch", fetchMock);
    try {
      await expect(webServerCall("method", {}, controller.signal)).resolves.toBe("ok");
      expect(fetchMock.mock.calls[0]![1].signal).toBe(controller.signal);
    } finally {
      vi.unstubAllGlobals();
    }

    const local = vi.fn(async () => ({ machine: "local" }));
    const call = vi.fn(async () => ({ machine: "remote" }));
    const source = createWebUsageStatisticsSource({ local, call });
    await source.request("codexhost/usage/statistics/get", {}, "local", controller.signal);
    expect(local).toHaveBeenCalledWith(
      "codexhost/usage/statistics/get",
      {},
      "local",
      controller.signal,
    );
    await source.request(
      "codexhost/usage/statistics/get",
      { range: "today" },
      "remote-peer:studio",
      controller.signal,
    );
    expect(call).toHaveBeenCalledWith(
      "codexhost/remote-peers/usage",
      {
        peerId: "studio",
        method: "codexhost/usage/statistics/get",
        params: { range: "today" },
      },
      controller.signal,
    );
    await source.hosts(controller.signal);
    expect(call).toHaveBeenCalledWith("codexhost/remote-peers/list", {}, controller.signal);
  });

  it("preserves RPC error code in webServerCall", async () => {
    const fetchMock = vi.fn(async () => ({
      ok: true,
      json: async () => ({
        result: {
          ok: false,
          error: { code: "ARTIFACT_NOT_FOUND", message: "Artifact missing" },
        },
      }),
    }));
    vi.stubGlobal("crypto", { getRandomValues: (bytes: Uint8Array) => bytes.fill(1) });
    vi.stubGlobal("fetch", fetchMock);
    try {
      await expect(webServerCall("codexhost/artifacts/get", {})).rejects.toMatchObject({
        message: "Artifact missing",
        code: "ARTIFACT_NOT_FOUND",
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("refreshes full official profile after claimSubdomain omits baseDomain and omits undefined ttlDays on publish", async () => {
    const fullProfile = {
      subdomains: ["alice"],
      maxSubdomains: 1,
      activeShares: 0,
      maxShares: 50,
      usedBytes: 0,
      quotaBytes: 100 * 1024 * 1024,
      baseDomain: "chost.page",
    };
    const call = vi.fn(async (method: string, _args: Record<string, unknown>) => {
      if (method === "codexhost/artifacts/share/subdomain/claim") {
        return { subdomain: "alice", subdomains: ["alice"] };
      }
      if (method === "codexhost/artifacts/share/status") {
        return { officialProfile: fullProfile };
      }
      return { ok: true };
    });
    const transport = createWebAnnualReportShareTransport(call);

    await expect(transport.claimSubdomain("Alice")).resolves.toEqual(fullProfile);
    expect(call).toHaveBeenCalledWith("codexhost/artifacts/share/status", {}, undefined);

    await transport.publishShare({
      artifactId: "art_1",
      version: 1,
      provider: "cloudflare_byo",
      accessMode: "public",
    });
    const publishArgs = call.mock.calls.find(
      ([method]) => method === "codexhost/artifacts/share/publish",
    )?.[1];
    expect(publishArgs).toEqual({
      artifactId: "art_1",
      version: 1,
      provider: "cloudflare_byo",
      accessMode: "public",
    });
    expect("ttlDays" in (publishArgs ?? {})).toBe(false);
  });
});
