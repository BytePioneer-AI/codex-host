import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  VoiceConfigSnapshot,
  WebAccessState,
  WebRelayV2Node,
} from "@codexhost/shared-contracts";
import {
  clearCachedOfficialRelayNodes,
  clearCachedWebAccessState,
  getCachedOfficialRelayNodes,
  getCachedWebAccessState,
  setCachedOfficialRelayNodes,
  setCachedWebAccessState,
} from "../src/client/connect-devices-cache.ts";
import {
  createConcurrencyGate,
  isRemoteCatalogIconUrl,
} from "../src/client/extension-icon-loader.ts";
import {
  clearCachedVoiceConfig,
  fetchVoiceConfigSwr,
  getCachedVoiceConfig,
  setCachedVoiceConfig,
} from "../src/client/voice-config-cache.ts";

afterEach(() => {
  clearCachedVoiceConfig();
  clearCachedWebAccessState();
  clearCachedOfficialRelayNodes();
  vi.restoreAllMocks();
});

describe("voice-config-cache SWR", () => {
  const sampleSnapshot: VoiceConfigSnapshot = {
    mode: "openai-compatible",
    baseUrl: "https://api.openai.com/v1",
    model: "whisper-1",
    hasApiKey: true,
    apiKeyHint: "sk-...1234",
    codexAvailable: true,
    providers: {
      "openai-compatible": {
        baseUrl: "https://api.openai.com/v1",
        model: "whisper-1",
        hasApiKey: true,
        apiKeyHint: "sk-...1234",
      },
      "deepseek-asr": {
        baseUrl: "",
        model: "",
        hasApiKey: false,
      },
      "openai-chat-audio": {
        baseUrl: "",
        model: "",
        hasApiKey: false,
      },
    },
  };

  it("deduplicates in-flight fetches, caches the resolved snapshot, and updates on save", async () => {
    let calls = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });

    const fetcher = async (): Promise<VoiceConfigSnapshot> => {
      calls += 1;
      await gate;
      return sampleSnapshot;
    };

    expect(getCachedVoiceConfig()).toBeNull();
    const p1 = fetchVoiceConfigSwr(fetcher);
    const p2 = fetchVoiceConfigSwr(fetcher);
    release();
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(calls).toBe(1);
    expect(r1.mode).toBe("openai-compatible");
    expect(r2.mode).toBe("openai-compatible");
    expect(getCachedVoiceConfig()?.baseUrl).toBe("https://api.openai.com/v1");

    const updated: VoiceConfigSnapshot = { ...sampleSnapshot, mode: "codex" };
    setCachedVoiceConfig(updated);
    expect(getCachedVoiceConfig()?.mode).toBe("codex");
  });
});

describe("extension-icon-loader concurrency gate", () => {
  it("limits concurrent catalog icon slots to 3 and releases cleanly on completion or cancel", () => {
    const gate = createConcurrencyGate(3);
    const granted: number[] = [];
    const releases: Array<() => void> = [];

    for (let i = 0; i < 6; i += 1) {
      releases.push(gate.acquire(() => granted.push(i)));
    }

    expect(granted).toEqual([0, 1, 2]);
    expect(gate.activeCount()).toBe(3);
    expect(gate.queuedCount()).toBe(3);

    // Cancel queued item #4 before it is granted.
    releases[4]!();
    expect(gate.queuedCount()).toBe(2);

    // Releasing slot 0 grants #3.
    releases[0]!();
    expect(granted).toEqual([0, 1, 2, 3]);
    expect(gate.activeCount()).toBe(3);

    // Releasing slot 1 skips cancelled #4 and grants #5.
    releases[1]!();
    expect(granted).toEqual([0, 1, 2, 3, 5]);
    expect(gate.activeCount()).toBe(3);

    // Releasing remaining slots brings active count to 0.
    releases[2]!();
    releases[3]!();
    releases[5]!();
    expect(gate.activeCount()).toBe(0);
    expect(gate.queuedCount()).toBe(0);
  });

  it("distinguishes remote proxy URLs from local data/blob URLs", () => {
    expect(isRemoteCatalogIconUrl("http://127.0.0.1:4200/api/extensions/catalog-icon?id=foo")).toBe(
      true,
    );
    expect(isRemoteCatalogIconUrl("data:image/png;base64,AAAA")).toBe(false);
    expect(isRemoteCatalogIconUrl("blob:http://127.0.0.1/123")).toBe(false);
    expect(isRemoteCatalogIconUrl(null)).toBe(false);
  });
});

describe("connect-devices-cache SWR", () => {
  it("stores WebAccessState per host and caches official Relay v2 nodes", () => {
    const webState = {
      secret: "tok",
      lastUsedAt: null,
      networkUrls: [],
    } as unknown as WebAccessState;
    setCachedWebAccessState("web", webState);
    expect(getCachedWebAccessState("web")).toBe(webState);
    expect(getCachedWebAccessState("desktop")).toBeUndefined();

    const nodes: WebRelayV2Node[] = [
      { id: "hk-1", url: "https://hk-1.n.chost.dev", tier: "official", healthy: true, rttMs: 28 },
    ];
    setCachedOfficialRelayNodes("web", nodes);
    const cached = getCachedOfficialRelayNodes("web");
    expect(cached?.stale).toBe(false);
    expect(cached?.nodes[0]?.id).toBe("hk-1");
    expect(getCachedOfficialRelayNodes("desktop")).toBeUndefined();

    setCachedOfficialRelayNodes("desktop", [
      { id: "jp-1", url: "https://jp-1.n.chost.dev", tier: "official", healthy: true, rttMs: 42 },
    ]);
    clearCachedOfficialRelayNodes("web");
    expect(getCachedOfficialRelayNodes("web")).toBeUndefined();
    expect(getCachedOfficialRelayNodes("desktop")?.nodes[0]?.id).toBe("jp-1");
  });
});
