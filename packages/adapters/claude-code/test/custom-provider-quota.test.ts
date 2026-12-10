import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  customProviderEndpoint,
  fetchClaudeCustomProviderAccounts,
  probeClaudeCustomProviderAccounts,
  projectCustomProviderKeyQuota,
  projectCustomProviderSeatQuota,
  readClaudeCustomProviderConfig,
} from "../src/custom-provider-quota.js";

const tempDirs: string[] = [];

async function createTempConfigDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "claude-custom-quota-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

describe("Claude Code custom Provider quota", () => {
  it("resolves non-official base URL and token with settings.json taking precedence over process env", async () => {
    const configDir = await createTempConfigDir();
    await writeFile(
      path.join(configDir, "settings.json"),
      JSON.stringify({
        env: {
          ANTHROPIC_BASE_URL: "https://gateway.example.test/v1",
          ANTHROPIC_AUTH_TOKEN: "sk-settings-token",
        },
      }),
    );

    await expect(
      readClaudeCustomProviderConfig({
        CLAUDE_CONFIG_DIR: configDir,
        ANTHROPIC_BASE_URL: "https://shell.example.test",
        ANTHROPIC_API_KEY: "sk-shell-key",
      }),
    ).resolves.toEqual({
      baseUrl: "https://gateway.example.test/v1",
      apiKey: "sk-settings-token",
      hostLabel: "gateway.example.test",
    });

    // Falls back to process env when settings.json is absent or malformed.
    await writeFile(path.join(configDir, "settings.json"), "{not-json");
    await expect(
      readClaudeCustomProviderConfig({
        CLAUDE_CONFIG_DIR: configDir,
        ANTHROPIC_BASE_URL: "https://shell.example.test",
        ANTHROPIC_API_KEY: "sk-shell-key",
      }),
    ).resolves.toEqual({
      baseUrl: "https://shell.example.test",
      apiKey: "sk-shell-key",
      hostLabel: "shell.example.test",
    });
  });

  it("rejects official Anthropic hosts and invalid URLs", async () => {
    const configDir = await createTempConfigDir();
    for (const baseUrl of [
      "https://api.anthropic.com",
      "https://api.anthropic.com.",
      "https://anthropic.com/v1",
      "ftp://gateway.example.test",
      "not-a-url",
    ]) {
      expect(customProviderEndpoint(baseUrl, "/quota-api/seats")).toBeNull();
      await expect(
        readClaudeCustomProviderConfig({
          CLAUDE_CONFIG_DIR: configDir,
          ANTHROPIC_BASE_URL: baseUrl,
          ANTHROPIC_AUTH_TOKEN: "sk-test",
        }),
      ).resolves.toBeNull();
    }
    const credentialed = new URL("https://gateway.example.test/v1/messages?foo=bar#frag");
    credentialed.username = "demo";
    credentialed.password = "placeholder";
    expect(customProviderEndpoint(credentialed.toString(), "/quota-api/seats")).toBe(
      "https://gateway.example.test/quota-api/seats",
    );
  });

  it("projects single-seat and multi-seat key_seats payloads and preserves real zero utilization", () => {
    expect(
      projectCustomProviderSeatQuota(
        {
          object: "key_seats",
          name: "TEAM-KEY",
          seats: [
            {
              no: 1,
              tier: "Max 5x",
              w5h: { used: 0.12, reset_at: "2026-12-02T05:20:00Z", limit: 0.9 },
              w7d: { used: 0.13, reset_at: "2026-12-05T07:00:00Z", limit: 0.9 },
              fable7d: { used: 0, reset_at: "2026-12-05T07:00:00Z", limit: null },
            },
          ],
        },
        "gateway.example.test",
      ),
    ).toEqual([
      {
        label: "TEAM-KEY",
        plan: "Max 5x",
        credits: {
          usedPercent: 12,
          periodType: "five_hour",
          resetsAt: "2026-12-02T05:20:00Z",
          productUsage: [
            {
              product: "7-day window",
              periodType: "seven_day",
              usagePercent: 13,
              resetsAt: "2026-12-05T07:00:00Z",
            },
            {
              product: "Fable · 7-day",
              periodType: "seven_day",
              scope: { id: "Fable", label: "Fable" },
              usagePercent: 0,
              resetsAt: "2026-12-05T07:00:00Z",
            },
          ],
        },
      },
    ]);

    // Multiple seats receive distinct labels so Settings rows do not collide.
    const multi = projectCustomProviderSeatQuota({
      object: "key_seats",
      name: "POOL",
      seats: [
        { no: 1, tier: "Max 5x", w5h: { used: 0.25 } },
        { no: 2, tier: "Max 20x", w7d: { used: 0.5 } },
        { no: 3, w5h: { used: null } },
        { no: 4, w5h: { used: 1.5 } },
      ],
    });
    expect(multi).toEqual([
      {
        label: "POOL · #1",
        plan: "Max 5x",
        credits: { usedPercent: 25, periodType: "five_hour" },
      },
      {
        label: "POOL · #2",
        plan: "Max 20x",
        credits: { usedPercent: 50, periodType: "seven_day" },
      },
    ]);

    expect(projectCustomProviderSeatQuota({ seats: [{ no: 1, w5h: { used: 0.1 } }] })).toEqual([]);
  });

  it("projects capped api_key_quota windows or USD balance and omits unlimited or expired keys", () => {
    expect(
      projectCustomProviderKeyQuota({
        object: "api_key_quota",
        key: { name: "CAPPED", status: "active", expired: false },
        usd: { limit: 100, used: 20, remaining: 80 },
        windows: {
          "5h": { limit: 50, used: 12.5, reset_at: "2026-12-02T05:30:00Z" },
          "7d": { limit: 200, used: 50, reset_at: "2026-12-05T07:00:00Z" },
        },
      }),
    ).toEqual({
      label: "CAPPED",
      credits: {
        usedPercent: 25,
        periodType: "five_hour",
        used: 12.5,
        limit: 50,
        unit: "USD",
        resetsAt: "2026-12-02T05:30:00Z",
        productUsage: [
          {
            product: "7-day window",
            periodType: "seven_day",
            usagePercent: 25,
            used: 50,
            limit: 200,
            unit: "USD",
            resetsAt: "2026-12-05T07:00:00Z",
          },
        ],
      },
    });

    expect(
      projectCustomProviderKeyQuota({
        object: "api_key_quota",
        key: { name: "PREPAID", status: "active", expired: false },
        usd: { limit: 100, used: 32.456, remaining: 67.544 },
        windows: { "5h": { limit: null, used: 10 }, "7d": { limit: null, used: 32.456 } },
      }),
    ).toEqual({
      label: "PREPAID",
      balance: { amount: 67.54, currency: "USD", label: "PREPAID" },
    });

    // Unlimited key with no caps produces no fabricated percentage or balance.
    expect(
      projectCustomProviderKeyQuota({
        object: "api_key_quota",
        key: { name: "UNLIMITED", status: "active", expired: false },
        usd: { limit: null, used: 360, remaining: null },
        windows: { "5h": { limit: null, used: 25 }, "7d": { limit: null, used: 360 } },
      }),
    ).toBeNull();

    // Expired or disabled keys are omitted.
    expect(
      projectCustomProviderKeyQuota({
        object: "api_key_quota",
        key: { name: "EXPIRED", status: "active", expired: true },
        usd: { limit: 100, used: 10, remaining: 90 },
      }),
    ).toBeNull();
    expect(
      projectCustomProviderKeyQuota({
        object: "api_key_quota",
        key: { name: "DISABLED", status: "disabled", expired: false },
        usd: { limit: 100, used: 10, remaining: 90 },
      }),
    ).toBeNull();
  });

  it("queries only the configured origin without redirects and falls back from seats to key quota", async () => {
    const seatsOnlyFetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      expect(String(url)).toBe("https://gateway.example.test/quota-api/seats");
      expect(init?.redirect).toBe("error");
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer sk-test");
      return new Response(
        JSON.stringify({
          object: "key_seats",
          name: "TEAM",
          seats: [{ no: 1, tier: "Max 5x", w5h: { used: 0.14 } }],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });

    await expect(
      fetchClaudeCustomProviderAccounts({
        fetch: seatsOnlyFetch,
        readConfig: async () => ({
          baseUrl: "https://gateway.example.test/v1",
          apiKey: "sk-test",
          hostLabel: "gateway.example.test",
        }),
      }),
    ).resolves.toEqual([
      {
        label: "TEAM",
        plan: "Max 5x",
        credits: { usedPercent: 14, periodType: "five_hour" },
      },
    ]);
    // Stops after /quota-api/seats succeeds instead of making a second request.
    expect(seatsOnlyFetch).toHaveBeenCalledOnce();

    const fallbackUrls: string[] = [];
    const fallbackFetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      fallbackUrls.push(String(url));
      expect(init?.redirect).toBe("error");
      if (String(url).endsWith("/quota-api/seats")) {
        return new Response(JSON.stringify({ object: "key_seats", seats: [] }), { status: 200 });
      }
      return new Response(
        JSON.stringify({
          object: "api_key_quota",
          key: { name: "WALLET", status: "active", expired: false },
          usd: { limit: 50, used: 10, remaining: 40 },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });

    await expect(
      fetchClaudeCustomProviderAccounts({
        fetch: fallbackFetch,
        readConfig: async () => ({
          baseUrl: "https://gateway.example.test",
          apiKey: "sk-test",
          hostLabel: "gateway.example.test",
        }),
      }),
    ).resolves.toEqual([
      {
        label: "WALLET",
        balance: { amount: 40, currency: "USD", label: "WALLET" },
      },
    ]);
    expect(fallbackUrls).toEqual([
      "https://gateway.example.test/quota-api/seats",
      "https://gateway.example.test/v1/me/quota",
    ]);
  });

  it("falls back to key quota when the seats endpoint times out, but stops on caller abort", async () => {
    vi.useFakeTimers();
    try {
      const seenUrls: string[] = [];
      const timeoutFetch = vi.fn((url: string | URL | Request, init?: RequestInit) => {
        const href = String(url);
        seenUrls.push(href);
        if (href.endsWith("/quota-api/seats")) {
          return new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener(
              "abort",
              () => reject(init.signal?.reason ?? new Error("aborted")),
              { once: true },
            );
          });
        }
        return Promise.resolve(
          new Response(
            JSON.stringify({
              object: "api_key_quota",
              key: { name: "FALLBACK", status: "active", expired: false },
              usd: { limit: 100, used: 25, remaining: 75 },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          ),
        );
      });

      const pending = fetchClaudeCustomProviderAccounts({
        fetch: timeoutFetch,
        readConfig: async () => ({
          baseUrl: "https://gateway.example.test",
          apiKey: "sk-test",
          hostLabel: "gateway.example.test",
        }),
      });
      await vi.advanceTimersByTimeAsync(5_000);
      await expect(pending).resolves.toEqual([
        {
          label: "FALLBACK",
          balance: { amount: 75, currency: "USD", label: "FALLBACK" },
        },
      ]);
      expect(seenUrls).toEqual([
        "https://gateway.example.test/quota-api/seats",
        "https://gateway.example.test/v1/me/quota",
      ]);

      // Caller cancellation aborts immediately without trying /v1/me/quota.
      const caller = new AbortController();
      const abortedUrls: string[] = [];
      let markStarted!: () => void;
      const started = new Promise<void>((resolve) => {
        markStarted = resolve;
      });
      const abortFetch = vi.fn((url: string | URL | Request, init?: RequestInit) => {
        abortedUrls.push(String(url));
        markStarted();
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener(
            "abort",
            () => reject(init.signal?.reason ?? new Error("aborted")),
            { once: true },
          );
        });
      });
      const aborted = fetchClaudeCustomProviderAccounts({
        signal: caller.signal,
        fetch: abortFetch,
        readConfig: async () => ({
          baseUrl: "https://gateway.example.test",
          apiKey: "sk-test",
          hostLabel: "gateway.example.test",
        }),
      });
      await started;
      caller.abort();
      await expect(aborted).resolves.toEqual([]);
      expect(abortedUrls).toEqual(["https://gateway.example.test/quota-api/seats"]);

      // A stalled config read that ignores AbortSignal still settles at the overall deadline.
      const stalledConfig = fetchClaudeCustomProviderAccounts({
        readConfig: () => new Promise(() => undefined),
      });
      await vi.advanceTimersByTimeAsync(10_000);
      await expect(stalledConfig).resolves.toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("distinguishes unconfigured, confirmed empty, and transient failures when probing custom Provider quota", async () => {
    vi.useFakeTimers();
    try {
      const config = {
        baseUrl: "https://gateway.example.test",
        apiKey: "sk-test",
        hostLabel: "gateway.example.test",
      };
      const expectedIdentity = expect.stringMatching(/^[0-9a-f]{64}$/u);

      await expect(
        probeClaudeCustomProviderAccounts({ readConfig: async () => null }),
      ).resolves.toEqual({ status: "unconfigured", accounts: [] });

      // Confirmed empty responses (200 empty seats + 200 unlimited key, or 404/401) yield `empty`.
      const emptyProbe = await probeClaudeCustomProviderAccounts({
        readConfig: async () => config,
        fetch: async (url) =>
          String(url).endsWith("/quota-api/seats")
            ? new Response(JSON.stringify({ object: "key_seats", seats: [] }), { status: 200 })
            : new Response(
                JSON.stringify({
                  object: "api_key_quota",
                  key: { name: "UNLIMITED", status: "active", expired: false },
                  usd: { limit: null, used: 10, remaining: null },
                  windows: { "5h": { limit: null, used: 1 }, "7d": { limit: null, used: 10 } },
                }),
                { status: 200 },
              ),
      });
      expect(emptyProbe).toEqual({
        status: "empty",
        accounts: [],
        providerIdentity: expectedIdentity,
      });
      if (emptyProbe.status !== "empty") throw new Error("Expected empty status");
      expect(emptyProbe.providerIdentity).not.toContain(config.apiKey);

      for (const status of [401, 404]) {
        await expect(
          probeClaudeCustomProviderAccounts({
            readConfig: async () => config,
            fetch: async () => new Response("Not Found", { status }),
          }),
        ).resolves.toEqual({
          status: "empty",
          accounts: [],
          providerIdentity: emptyProbe.providerIdentity,
        });
      }

      // Non-JSON 200 bodies (e.g. HTML from an unsupported proxy) throw SyntaxError and yield empty.
      await expect(
        probeClaudeCustomProviderAccounts({
          readConfig: async () => config,
          fetch: async () =>
            new Response("<html><body>Not supported</body></html>", {
              status: 200,
              headers: { "content-type": "text/html" },
            }),
        }),
      ).resolves.toEqual({
        status: "empty",
        accounts: [],
        providerIdentity: emptyProbe.providerIdentity,
      });

      // Dropped streams / socket resets during response.json() on a 200 response throw
      // a non-SyntaxError (e.g. TypeError: terminated) while signal.aborted is still false.
      await expect(
        probeClaudeCustomProviderAccounts({
          readConfig: async () => config,
          fetch: async () =>
            ({
              ok: true,
              status: 200,
              json: async () => {
                throw new TypeError("terminated");
              },
            }) as unknown as Response,
        }),
      ).resolves.toEqual({
        status: "transientError",
        accounts: [],
        providerIdentity: emptyProbe.providerIdentity,
      });

      // Changing the key or origin produces a distinct providerIdentity fingerprint,
      // while normalized path variations on the same origin and key share the same identity.
      const normalizedPathProbe = await probeClaudeCustomProviderAccounts({
        readConfig: async () => ({
          ...config,
          baseUrl: "https://gateway.example.test/v1/messages",
        }),
        fetch: async () => new Response("retry later", { status: 503 }),
      });
      expect(normalizedPathProbe).toEqual({
        status: "transientError",
        accounts: [],
        providerIdentity: emptyProbe.providerIdentity,
      });

      const rotatedKeyProbe = await probeClaudeCustomProviderAccounts({
        readConfig: async () => ({ ...config, apiKey: "sk-other-key" }),
        fetch: async () => new Response("retry later", { status: 503 }),
      });
      expect(rotatedKeyProbe).toEqual({
        status: "transientError",
        accounts: [],
        providerIdentity: expectedIdentity,
      });
      if (rotatedKeyProbe.status !== "transientError") {
        throw new Error("Expected transientError status");
      }
      expect(rotatedKeyProbe.providerIdentity).not.toBe(emptyProbe.providerIdentity);

      // Caller AbortSignal abort before reading config reports transientError with no providerIdentity.
      const aborted = new AbortController();
      aborted.abort();
      await expect(
        probeClaudeCustomProviderAccounts({
          signal: aborted.signal,
          readConfig: async () => config,
        }),
      ).resolves.toEqual({ status: "transientError", accounts: [] });

      // If /quota-api/seats times out and /v1/me/quota returns an unlimited key (null projection),
      // the overall probe must report transientError instead of confirmed empty.
      const seatsTimeoutPending = probeClaudeCustomProviderAccounts({
        readConfig: async () => config,
        fetch: (url, init) => {
          if (String(url).endsWith("/quota-api/seats")) {
            return new Promise<Response>((_resolve, reject) => {
              init?.signal?.addEventListener(
                "abort",
                () => reject(init.signal?.reason ?? new Error("aborted")),
                { once: true },
              );
            });
          }
          return Promise.resolve(
            new Response(
              JSON.stringify({
                object: "api_key_quota",
                key: { name: "UNLIMITED", status: "active", expired: false },
                usd: { limit: null, used: 10, remaining: null },
                windows: { "5h": { limit: null, used: 1 }, "7d": { limit: null, used: 10 } },
              }),
              { status: 200 },
            ),
          );
        },
      });
      await vi.advanceTimersByTimeAsync(5_000);
      await expect(seatsTimeoutPending).resolves.toEqual({
        status: "transientError",
        accounts: [],
        providerIdentity: emptyProbe.providerIdentity,
      });

      // HTTP 5xx / 429 / network errors report transientError.
      for (const status of [408, 429, 502, 503]) {
        await expect(
          probeClaudeCustomProviderAccounts({
            readConfig: async () => config,
            fetch: async () => new Response("retry later", { status }),
          }),
        ).resolves.toEqual({
          status: "transientError",
          accounts: [],
          providerIdentity: emptyProbe.providerIdentity,
        });
      }
      await expect(
        probeClaudeCustomProviderAccounts({
          readConfig: async () => config,
          fetch: async () => {
            throw new TypeError("fetch failed");
          },
        }),
      ).resolves.toEqual({
        status: "transientError",
        accounts: [],
        providerIdentity: emptyProbe.providerIdentity,
      });
    } finally {
      vi.useRealTimers();
    }
  });
});
