import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { WebHarnessPreferences } from "../src/harness-preferences.ts";
import { EventHub } from "../src/transport.ts";
import { FakeChChannel } from "./support/ch-channel.ts";

it("retains normal catalogs when an older Host lacks preference methods", async () => {
  const root = mkdtempSync(join(tmpdir(), "web-old-preferences-"));
  const prefs = new WebHarnessPreferences(new FakeChChannel(), new EventHub(root));
  try {
    const result = await prefs.decorate({
      default: { provider: "fake", model: "native" },
      groups: [],
    });
    assert.equal(result.preferencesAvailable, false);
    assert.equal(result.default.model, "native");
  } finally {
    await prefs.close();
    rmSync(root, { recursive: true, force: true });
  }
});

it("drops incompatible stored thinkingOptionId when decorating a non-thinking Model", async () => {
  const root = mkdtempSync(join(tmpdir(), "web-polluted-preferences-"));
  const prefs = new WebHarnessPreferences(new FakeChChannel(), new EventHub(root));
  try {
    const result = await prefs.decorate(
      {
        default: { provider: "antigravity", model: "gemini-3.1-pro" },
        groups: [
          {
            id: "antigravity",
            name: "Antigravity",
            models: [
              { id: "orchestrator-neon", name: "Orchestrator (Neon)" },
              {
                id: "gemini-3.1-pro",
                name: "Gemini 3.1 Pro",
                reasoning: { efforts: [{ id: "high", name: "High" }], defaultEffort: "high" },
              },
            ],
          },
        ],
      },
      Promise.resolve({
        scope: "external",
        revision: 1,
        values: {
          favorites: {},
          newThread: {
            lastHarness: "antigravity",
            byHarness: {
              antigravity: {
                model: { id: "orchestrator-neon" },
                thinkingOptionId: "high",
              },
            },
          },
        },
      }),
    );
    assert.deepEqual(result.default, { provider: "antigravity", model: "orchestrator-neon" });
    assert.deepEqual(result.rememberedSelections.antigravity, {
      provider: "antigravity",
      model: "orchestrator-neon",
    });
  } finally {
    await prefs.close();
    rmSync(root, { recursive: true, force: true });
  }
});

it("projects Thinking-only and deferred preferences through the owning Host without rewriting saved values", async () => {
  const root = mkdtempSync(join(tmpdir(), "web-deferred-preferences-"));
  const host = new FakeChChannel();
  const request = host.request.bind(host);
  host.request = async <T>(method: string, params: Record<string, unknown>): Promise<T> => {
    if (method === "codexhost/harness/selection/normalize")
      return { model: params.model, thinkingOptionId: " 高 " } as T;
    return request<T>(method, params);
  };
  const prefs = new WebHarnessPreferences(host, new EventHub(root));
  try {
    const saved = { thinkingOptionId: "old" };
    const result = await prefs.decorate(
      {
        default: { provider: "fake", model: "second" },
        groups: [
          {
            id: "fake",
            name: "Fake",
            defaultModelId: "second",
            models: [{ id: "second", name: "Second", deferredThinkingValidation: true }],
          },
        ],
      },
      Promise.resolve({
        scope: "external",
        revision: 1,
        values: { favorites: {}, newThread: { byHarness: { fake: saved } } },
      }),
    );
    assert.deepEqual(result.default, {
      provider: "fake",
      model: "second",
      reasoningEffort: " 高 ",
    });
    assert.deepEqual(result.rememberedSelections.fake, result.default);
    assert.equal(saved.thinkingOptionId, "old");
  } finally {
    await prefs.close();
    rmSync(root, { recursive: true, force: true });
  }
});

it("caches preferences in memory, deduplicates local patch echoes, and invalidates on newer revisions or hello", async () => {
  const root = mkdtempSync(join(tmpdir(), "web-cached-preferences-"));
  const host = new FakeChChannel();
  const events = new EventHub(root);
  const emitted: string[] = [];
  events.emit = (event) => {
    emitted.push(event);
  };
  let revision = 1;
  let stored: Record<string, { model?: { id: string } }> = {
    fake: { model: { id: "first" } },
  };
  let getCalls = 0;
  const request = host.request.bind(host);
  host.request = async <T>(method: string, params: Record<string, unknown>): Promise<T> => {
    if (method === "codexhost/harness/preferences/get") {
      getCalls += 1;
      return {
        scope: "external",
        revision,
        values: { favorites: {}, newThread: { byHarness: structuredClone(stored) } },
      } as T;
    }
    if (method === "codexhost/harness/preferences/patch") {
      revision += 1;
      const [op] = params.operations as Array<{
        harnessId: string;
        configuration: { model?: { id: string } };
      }>;
      if (op) stored[op.harnessId] = op.configuration;
      return {
        scope: "external",
        revision,
        values: { favorites: {}, newThread: { byHarness: structuredClone(stored) } },
      } as T;
    }
    return request<T>(method, params);
  };

  const prefs = new WebHarnessPreferences(host, events);
  emitted.length = 0;
  try {
    // Repeated reads hit the in-memory cache.
    assert.deepEqual(await prefs.configuration("fake"), { model: { id: "first" } });
    assert.deepEqual(await prefs.configuration("fake"), { model: { id: "first" } });
    assert.equal(getCalls, 1);

    // Local remember() updates cache directly and suppresses duplicate same-revision realtime echo.
    await prefs.remember("fake", { model: { id: "second" } });
    assert.equal(emitted.length, 1);
    for (const listener of host.listeners) {
      listener({
        type: "preferences-changed",
        revision,
        cursor: { epoch: host.epoch, sequence: ++host.sequence },
      });
    }
    assert.equal(emitted.length, 1);
    assert.deepEqual(await prefs.configuration("fake"), { model: { id: "second" } });
    assert.equal(getCalls, 1);

    // Higher revision from another client invalidates cache and emits once.
    revision += 1;
    stored.fake = { model: { id: "external-edit" } };
    for (const listener of host.listeners) {
      listener({
        type: "preferences-changed",
        revision,
        cursor: { epoch: host.epoch, sequence: ++host.sequence },
      });
    }
    assert.equal(emitted.length, 2);
    assert.deepEqual(await prefs.configuration("fake"), { model: { id: "external-edit" } });
    assert.equal(getCalls, 2);

    // Host hello invalidates the cache.
    host.connection(true);
    await prefs.configuration("fake");
    assert.equal(getCalls, 3);
  } finally {
    await prefs.close();
    rmSync(root, { recursive: true, force: true });
  }
});
