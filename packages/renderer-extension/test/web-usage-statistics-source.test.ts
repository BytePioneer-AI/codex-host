import { describe, expect, it, vi } from "vitest";

import {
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
});
