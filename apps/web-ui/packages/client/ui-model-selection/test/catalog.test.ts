import { Context } from "@deepseek-ai/cordis";
import type {
  ModelCatalog,
  ModelSelectionProjection,
} from "@deepseek-ai/dsh-api-session-controller/types";
import { createSnapshotStore } from "@deepseek-ai/dsh-client-store";
import { SessionId } from "@deepseek-ai/dsh-session/types";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ModelCatalogDirectory } from "../src/client/catalog.ts";
import { ModelDirectoryResolver } from "../src/client/service.ts";

function makeMemoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear() {
      map.clear();
    },
    getItem(key: string) {
      return map.get(key) ?? null;
    },
    key(index: number) {
      return [...map.keys()][index] ?? null;
    },
    removeItem(key: string) {
      map.delete(key);
    },
    setItem(key: string, value: string) {
      map.set(key, value);
    },
  };
}

const hostACatalog: ModelCatalog = {
  default: { provider: "codex", model: "gpt-5.4", reasoningEffort: "high" },
  groups: [
    {
      id: "codex",
      name: "Codex",
      models: [
        {
          id: "gpt-5.4",
          name: "GPT-5.4",
          reasoning: {
            efforts: [
              { id: "medium", name: "中" },
              { id: "high", name: "高" },
            ],
            defaultEffort: "medium",
          },
        },
        {
          id: "retired-model",
          name: "Retired Model",
          reasoning: {
            efforts: [{ id: "xhigh", name: "超高" }],
            defaultEffort: "xhigh",
          },
        },
      ],
    },
  ],
  routableProviders: ["codex"],
  failures: [],
  notInstalled: [],
};

const hostAUpdatedCatalog: ModelCatalog = {
  default: { provider: "codex", model: "gpt-5.4", reasoningEffort: "high" },
  groups: [
    {
      id: "codex",
      name: "Codex",
      models: [
        {
          id: "gpt-5.4",
          name: "GPT-5.4",
          reasoning: {
            efforts: [
              { id: "medium", name: "中" },
              { id: "high", name: "高" },
              { id: "xhigh", name: "超高" },
            ],
            defaultEffort: "high",
          },
        },
      ],
    },
  ],
  routableProviders: ["codex"],
  failures: [],
  notInstalled: [],
};

const hostBCatalog: ModelCatalog = {
  default: { provider: "claude-code", model: "claude-opus-4-6" },
  groups: [
    {
      id: "claude-code",
      name: "Claude Code",
      models: [{ id: "claude-opus-4-6", name: "Claude Opus 4.6" }],
    },
  ],
  routableProviders: ["claude-code"],
  failures: [],
  notInstalled: [],
};

function createTestHarness(options: {
  initialHostHome?: string;
  modelCatalog: (request?: {
    sessionId?: SessionId;
    refresh?: true;
    harnessId?: string;
  }) => Promise<
    { ok: true; value: ModelCatalog } | { ok: false; error: { code: string; message: string } }
  >;
}) {
  let hostHome = options.initialHostHome;
  const disposers: Array<() => void> = [];
  const bindings = new Map<
    SessionId,
    {
      session: {
        getSnapshot: () => { blank: boolean };
        projections: {
          faceOf: () => ReturnType<
            typeof createSnapshotStore<ModelSelectionProjection | undefined>
          >;
        };
      };
    }
  >();

  const registerSession = (
    id: SessionId,
    blank: boolean,
    projection: ModelSelectionProjection | undefined,
  ) => {
    const store = createSnapshotStore<ModelSelectionProjection | undefined>(projection);
    bindings.set(id, {
      session: {
        getSnapshot: () => ({ blank }),
        projections: { faceOf: () => store },
      },
    });
    return store;
  };

  const resetListeners = new Set<() => void>();
  const ctx = new Context();
  Object.assign(ctx, {
    sessions: {
      scope: (id: SessionId) =>
        bindings.has(id)
          ? {
              effect: (fn: () => () => void) => {
                disposers.push(fn());
              },
            }
          : undefined,
      binding: (id: SessionId) => bindings.get(id),
      subagentAddress: () => undefined,
    },
    remote: {
      get $host() {
        return { home: hostHome, isLoopback: true };
      },
      $on: () => () => {},
      session: {
        modelCatalog: options.modelCatalog,
        selectModel: vi.fn(async () => ({ ok: true as const, value: undefined })),
      },
    },
    on: (event: string, listener: () => void) => {
      if (event === "connection/reset") resetListeners.add(listener);
      return () => {
        resetListeners.delete(listener);
      };
    },
    effect: () => () => {},
  });

  return {
    ctx,
    registerSession,
    setHostHome(next: string | undefined) {
      hostHome = next;
    },
    emitReset() {
      for (const listener of resetListeners) listener();
    },
    dispose() {
      resetListeners.clear();
      for (const dispose of disposers) dispose();
    },
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("ModelCatalogDirectory SWR, seeding, and cold-boot snapshot", () => {
  it("keeps current models and reasoning visible during same-Host connection/reset and atomically replaces reasoning on update", async () => {
    const draftId = SessionId("draft-swr");
    let gate = Promise.withResolvers<{ ok: true; value: ModelCatalog }>();
    let calls = 0;
    const harness = createTestHarness({
      initialHostHome: "/Users/alice",
      modelCatalog: async () => {
        calls += 1;
        if (calls === 1) return { ok: true, value: hostACatalog };
        return gate.promise;
      },
    });
    const projection = harness.registerSession(draftId, true, {
      lastUsed: null,
      next: { provider: "codex", model: "gpt-5.4", reasoningEffort: "high" },
    });

    const resolver = new ModelDirectoryResolver(harness.ctx);
    const dir = resolver.directoryFor(draftId);
    await dir.load();

    expect(dir.store.getSnapshot()).toMatchObject({
      status: "ready",
      current: { provider: "codex", model: "gpt-5.4", reasoningEffort: "high" },
      routable: true,
    });
    expect(dir.store.getSnapshot().groups[0]?.models.map((m) => m.id)).toEqual([
      "gpt-5.4",
      "retired-model",
    ]);

    // Same-Host reconnect: must NOT drop to loading / current: null / empty groups while revalidating.
    harness.emitReset();
    expect(dir.store.getSnapshot()).toMatchObject({
      status: "ready",
      current: { provider: "codex", model: "gpt-5.4", reasoningEffort: "high" },
      routable: true,
    });
    expect(dir.store.getSnapshot().groups[0]?.models.length).toBe(2);

    // Server replies with updated catalog (retired-model removed, xhigh added to gpt-5.4).
    gate.resolve({ ok: true, value: hostAUpdatedCatalog });
    await vi.waitFor(() => {
      expect(dir.store.getSnapshot().groups[0]?.models.map((m) => m.id)).toEqual(["gpt-5.4"]);
    });
    expect(
      dir.store.getSnapshot().groups[0]?.models[0]?.reasoning?.efforts.map((e) => e.name),
    ).toEqual(["中", "高", "超高"]);

    // Verify stale reasoning for removed model was replaced atomically instead of lingering.
    projection.set({
      lastUsed: null,
      next: { provider: "codex", model: "retired-model" },
    });
    expect(dir.store.getSnapshot().retainedEffort).toBeUndefined();

    // Cross-Host switch MUST clear old Host catalog and transition to loading.
    gate = Promise.withResolvers<{ ok: true; value: ModelCatalog }>();
    harness.setHostHome("/Users/bob");
    harness.emitReset();
    expect(dir.store.getSnapshot()).toMatchObject({
      status: "loading",
      current: null,
      groups: [],
    });

    gate.resolve({ ok: true, value: hostBCatalog });
    await vi.waitFor(() => {
      expect(dir.store.getSnapshot().status).toBe("ready");
    });
    expect(dir.store.getSnapshot().harnesses.map((g) => g.id)).toEqual(["claude-code"]);

    harness.dispose();
  });

  it("seeds local non-blank sessions from the ready global catalog while keeping remote sessions isolated", async () => {
    const localSessionId = SessionId("thread-local-1");
    const remoteSessionId = SessionId("web-remote:peer-1:thread-9");
    const remoteControlId = SessionId("remote-control:box-1");
    const localSessionGate = Promise.withResolvers<{ ok: true; value: ModelCatalog }>();
    const remoteSessionGate = Promise.withResolvers<{ ok: true; value: ModelCatalog }>();
    const remoteControlGate = Promise.withResolvers<{ ok: true; value: ModelCatalog }>();

    const sessionSpecificCatalog: ModelCatalog = {
      default: { provider: "codex", model: "gpt-5.4", reasoningEffort: "high" },
      groups: [
        {
          id: "codex",
          name: "Codex",
          models: [
            {
              id: "gpt-5.4",
              name: "GPT-5.4 Session",
              reasoning: {
                efforts: [{ id: "high", name: "高" }],
                defaultEffort: "high",
              },
            },
          ],
        },
      ],
      routableProviders: ["codex"],
      failures: [],
      notInstalled: [],
    };

    const harness = createTestHarness({
      initialHostHome: "/Users/alice",
      modelCatalog: async (request) => {
        if (request?.sessionId === localSessionId) return localSessionGate.promise;
        if (request?.sessionId === remoteSessionId) return remoteSessionGate.promise;
        if (request?.sessionId === remoteControlId) return remoteControlGate.promise;
        return { ok: true, value: hostACatalog };
      },
    });

    harness.registerSession(localSessionId, false, {
      lastUsed: { provider: "codex", model: "gpt-5.4", reasoningEffort: "high" },
      next: { provider: "codex", model: "gpt-5.4", reasoningEffort: "high" },
    });
    harness.registerSession(remoteSessionId, false, {
      lastUsed: { provider: "claude-code", model: "claude-opus-4-6" },
      next: { provider: "claude-code", model: "claude-opus-4-6" },
    });
    harness.registerSession(remoteControlId, false, {
      lastUsed: { provider: "claude-code", model: "claude-opus-4-6" },
      next: { provider: "claude-code", model: "claude-opus-4-6" },
    });

    const resolver = new ModelDirectoryResolver(harness.ctx);
    await vi.waitFor(() => {
      expect(resolver.harnessCatalog.getSnapshot().status).toBe("ready");
    });

    // Opening a historical local session immediately renders from the local global seed (no loading flash).
    const localDir = resolver.directoryFor(localSessionId);
    expect(localDir.store.getSnapshot()).toMatchObject({
      status: "ready",
      current: { provider: "codex", model: "gpt-5.4", reasoningEffort: "high" },
      routable: true,
    });
    expect(localDir.store.getSnapshot().groups[0]?.models[0]?.name).toBe("GPT-5.4");

    // Remote sessions must NEVER be seeded with local Host models.
    const remoteDir = resolver.directoryFor(remoteSessionId);
    expect(remoteDir.store.getSnapshot()).toMatchObject({
      status: "loading",
      current: null,
      groups: [],
    });
    const remoteControlDir = resolver.directoryFor(remoteControlId);
    expect(remoteControlDir.store.getSnapshot()).toMatchObject({
      status: "loading",
      current: null,
      groups: [],
    });

    // Session-specific response overwrites the local seed seamlessly.
    localSessionGate.resolve({ ok: true, value: sessionSpecificCatalog });
    await vi.waitFor(() => {
      expect(localDir.store.getSnapshot().groups[0]?.models[0]?.name).toBe("GPT-5.4 Session");
    });

    // Remote session resolves its own catalog cleanly.
    remoteSessionGate.resolve({ ok: true, value: hostBCatalog });
    remoteControlGate.resolve({ ok: true, value: hostBCatalog });
    await vi.waitFor(() => {
      expect(remoteDir.store.getSnapshot().status).toBe("ready");
      expect(remoteControlDir.store.getSnapshot().status).toBe("ready");
    });
    expect(remoteDir.store.getSnapshot().groups[0]?.id).toBe("claude-code");

    harness.dispose();
  });

  it("hydrates cold boot from localStorage snapshot, degrades on corrupt JSON, and isolates across Hosts", async () => {
    const storage = makeMemoryStorage();
    vi.stubGlobal("localStorage", storage);
    vi.stubGlobal("location", { origin: "http://127.0.0.1:4400" });

    // 1. First session loads and persists snapshot for Host A.
    const first = createTestHarness({
      initialHostHome: "/Users/alice",
      modelCatalog: async () => ({ ok: true, value: hostACatalog }),
    });
    const firstResolver = new ModelDirectoryResolver(first.ctx);
    await vi.waitFor(() => {
      expect(firstResolver.harnessCatalog.getSnapshot().status).toBe("ready");
    });
    first.dispose();

    // 2. Cold boot on same origin before Host home is known: frame 0 immediately has Host A snapshot.
    const coldGate = Promise.withResolvers<{ ok: true; value: ModelCatalog }>();
    const cold = createTestHarness({
      initialHostHome: undefined,
      modelCatalog: async () => coldGate.promise,
    });
    const coldDraftId = SessionId("draft-cold");
    cold.registerSession(coldDraftId, true, { lastUsed: null, next: null });
    const coldResolver = new ModelDirectoryResolver(cold.ctx);
    const coldDir = coldResolver.directoryFor(coldDraftId);

    expect(coldDir.store.getSnapshot()).toMatchObject({
      status: "ready",
      current: { provider: "codex", model: "gpt-5.4", reasoningEffort: "high" },
      routable: true,
    });

    // If connection/reset then reveals a DIFFERENT Host, the snapshot is immediately discarded.
    cold.setHostHome("/Users/bob");
    cold.emitReset();
    expect(coldDir.store.getSnapshot()).toMatchObject({
      status: "loading",
      current: null,
      groups: [],
    });
    coldGate.resolve({ ok: true, value: hostBCatalog });
    await vi.waitFor(() => {
      expect(coldDir.store.getSnapshot().status).toBe("ready");
    });
    expect(coldDir.store.getSnapshot().harnesses.map((g) => g.id)).toEqual(["claude-code"]);
    cold.dispose();

    // 3. Cold boot when Host home is ALREADY known to differ from stored Host B snapshot: never hydrates Host B models.
    const mismatchedGate = Promise.withResolvers<{ ok: true; value: ModelCatalog }>();
    const mismatched = createTestHarness({
      initialHostHome: "/Users/alice",
      modelCatalog: async () => mismatchedGate.promise,
    });
    const mismatchedResolver = new ModelDirectoryResolver(mismatched.ctx);
    expect(mismatchedResolver.harnessCatalog.getSnapshot()).toMatchObject({
      value: null,
      status: "loading",
    });
    mismatchedGate.resolve({ ok: true, value: hostACatalog });
    await vi.waitFor(() => {
      expect(mismatchedResolver.harnessCatalog.getSnapshot().status).toBe("ready");
    });
    mismatched.dispose();

    // 4. Corrupt JSON in localStorage degrades gracefully to normal loading without throwing.
    storage.setItem("codexhost:model-catalog:v1:http://127.0.0.1:4400", "{not-valid-json");
    const corruptGate = Promise.withResolvers<{ ok: true; value: ModelCatalog }>();
    const corrupt = createTestHarness({
      initialHostHome: "/Users/alice",
      modelCatalog: async () => corruptGate.promise,
    });
    const corruptResolver = new ModelDirectoryResolver(corrupt.ctx);
    expect(corruptResolver.harnessCatalog.getSnapshot()).toMatchObject({
      value: null,
      status: "loading",
    });
    corruptGate.resolve({ ok: true, value: hostACatalog });
    await vi.waitFor(() => {
      expect(corruptResolver.harnessCatalog.getSnapshot().status).toBe("ready");
    });
    corrupt.dispose();
  });

  it("still exposes error state when explicit refreshModels() fails even with a ready catalog", async () => {
    const draftId = SessionId("draft-manual-refresh");
    let failRefresh = false;
    const harness = createTestHarness({
      initialHostHome: "/Users/alice",
      modelCatalog: async (request) => {
        if (request?.refresh === true && failRefresh) {
          return {
            ok: false,
            error: { code: "host/unavailable", message: "Refresh failed" },
          };
        }
        return { ok: true, value: hostACatalog };
      },
    });
    harness.registerSession(draftId, true, { lastUsed: null, next: null });

    const resolver = new ModelDirectoryResolver(harness.ctx);
    const dir = resolver.directoryFor(draftId);
    await dir.load();
    expect(dir.store.getSnapshot().status).toBe("ready");

    failRefresh = true;
    await expect(resolver.refreshModels("codex")).rejects.toThrow(/Refresh failed/);
    expect(dir.store.getSnapshot()).toMatchObject({
      status: "error",
      error: "host/unavailable: Refresh failed",
    });

    harness.dispose();
  });

  it("reuses the shared catalog via loadCatalog() and throttles rapid focus/visibility refreshes", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-12-26T12:00:00Z"));
      const focusListeners: Array<() => void> = [];
      const visibilityListeners: Array<() => void> = [];
      const effectDisposers: Array<() => void> = [];
      vi.stubGlobal("window", {
        addEventListener: (event: string, fn: () => void) => {
          if (event === "focus") focusListeners.push(fn);
        },
        removeEventListener: () => {},
      });
      vi.stubGlobal("document", {
        visibilityState: "visible",
        addEventListener: (event: string, fn: () => void) => {
          if (event === "visibilitychange") visibilityListeners.push(fn);
        },
        removeEventListener: () => {},
      });

      let calls = 0;
      const harness = createTestHarness({
        initialHostHome: "/Users/alice",
        modelCatalog: async () => {
          calls += 1;
          return { ok: true, value: hostACatalog };
        },
      });
      harness.ctx.effect = (fn: () => () => void) => {
        effectDisposers.push(fn());
        return () => {};
      };

      const resolver = new ModelDirectoryResolver(harness.ctx);
      const first = await resolver.loadCatalog();
      const second = await resolver.loadCatalog();
      expect(first).toBe(hostACatalog);
      expect(second).toBe(hostACatalog);
      expect(calls).toBe(1);

      // Immediate visibility + focus burst stays within cooldown and triggers zero extra fetches.
      for (const fn of visibilityListeners) fn();
      for (const fn of focusListeners) fn();
      await Promise.resolve();
      expect(calls).toBe(1);

      // After cooldown expires, focus refreshes once and throttles the immediate follow-up event.
      vi.advanceTimersByTime(31_000);
      for (const fn of focusListeners) fn();
      for (const fn of visibilityListeners) fn();
      await vi.waitFor(() => expect(calls).toBe(2));

      for (const dispose of effectDisposers) dispose();
      harness.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("coalesces boot modelCatalog across same-host connection/reset while bypassing on host switch", async () => {
    let calls = 0;
    let gate = Promise.withResolvers<{ ok: true; value: ModelCatalog }>();
    const harness = createTestHarness({
      initialHostHome: "/Users/alice",
      modelCatalog: async () => {
        calls += 1;
        return gate.promise;
      },
    });

    const resolver = new ModelDirectoryResolver(harness.ctx);
    expect(calls).toBe(1);

    // Same-host connection/reset while initial boot request is in flight reuses the active RPC.
    harness.emitReset();
    expect(calls).toBe(1);

    gate.resolve({ ok: true, value: hostACatalog });
    await vi.waitFor(() => expect(resolver.harnessCatalog.getSnapshot().status).toBe("ready"));
    expect(calls).toBe(1);

    // Cross-host switch clears the in-flight dedupe entry and issues a fresh RPC.
    gate = Promise.withResolvers<{ ok: true; value: ModelCatalog }>();
    harness.setHostHome("/Users/bob");
    harness.emitReset();
    expect(calls).toBe(2);

    // Reset with an unknown host home must also clear the in-flight dedupe entry.
    const unknownGate = Promise.withResolvers<{ ok: true; value: ModelCatalog }>();
    const previousGate = gate;
    gate = unknownGate;
    harness.setHostHome(undefined);
    harness.emitReset();
    expect(calls).toBe(3);

    previousGate.resolve({ ok: true, value: hostACatalog });
    unknownGate.resolve({ ok: true, value: hostBCatalog });
    await vi.waitFor(() =>
      expect(resolver.harnessCatalog.getSnapshot().value?.groups.map((g) => g.id)).toEqual([
        "claude-code",
      ]),
    );

    harness.dispose();
  });

  it("times out hung session/modelCatalog calls without looping on passive refresh events", async () => {
    vi.useFakeTimers();
    try {
      let calls = 0;
      const harness = createTestHarness({
        initialHostHome: "/Users/alice",
        modelCatalog: async () => {
          calls += 1;
          if (calls === 1) return new Promise(() => {});
          return { ok: true, value: hostACatalog };
        },
      });
      const catalog = new ModelCatalogDirectory(harness.ctx, undefined, {
        requestTimeoutMs: 100,
      });

      const pending = catalog.load();
      // Passive refreshes arriving while the RPC is hung must not loop after timeout.
      catalog.refresh();
      catalog.refresh();

      const rejection = expect(pending).rejects.toThrow(/timed out/i);
      await vi.advanceTimersByTimeAsync(110);
      await rejection;

      expect(calls).toBe(1);
      expect(catalog.store.getSnapshot()).toMatchObject({
        status: "error",
        error: "Model catalog request timed out.",
      });

      // A subsequent manual retry clears the hung dedupe entry and succeeds.
      await expect(catalog.load()).resolves.toEqual(hostACatalog);
      expect(calls).toBe(2);
      expect(catalog.store.getSnapshot().status).toBe("ready");

      catalog.dispose();
      harness.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("skips session/modelCatalog fetches and reconnect refreshes for Desktop WSL sessions even before list metadata loads", async () => {
    const wslSessionId = SessionId(
      `web-remote:${Buffer.from(JSON.stringify(["remote-wsl:Ubuntu-24.04", "t1"])).toString("base64url")}`,
    );
    const requestedSessionIds: Array<SessionId | undefined> = [];
    const harness = createTestHarness({
      initialHostHome: "/Users/alice",
      modelCatalog: async (request) => {
        requestedSessionIds.push(request?.sessionId);
        return { ok: true, value: hostACatalog };
      },
    });
    harness.registerSession(wslSessionId, false, undefined);

    const resolver = new ModelDirectoryResolver(harness.ctx);
    const dir = resolver.directoryFor(wslSessionId);
    await vi.waitFor(() => {
      expect(requestedSessionIds).toEqual([undefined]);
    });

    harness.emitReset();
    await Promise.resolve();
    expect(requestedSessionIds).not.toContain(wslSessionId);
    await expect(dir.load()).rejects.toThrow(/unavailable/i);

    harness.dispose();
  });

  it("preserves previously persisted ready groups in localStorage when a provider transiently enters failures, and removes it when notInstalled", async () => {
    const storage = makeMemoryStorage();
    vi.stubGlobal("localStorage", storage);
    vi.stubGlobal("location", { origin: "http://127.0.0.1:4400" });

    const fullCatalog: ModelCatalog = {
      default: { provider: "codex", model: "gpt-5.4", reasoningEffort: "high" },
      groups: [
        ...hostACatalog.groups,
        {
          id: "antigravity",
          name: "Antigravity CLI",
          models: [
            {
              id: "gemini-3.1-pro",
              name: "Gemini 3.1 Pro",
              reasoning: {
                efforts: [{ id: "high", name: "高" }],
                defaultEffort: "high",
              },
            },
          ],
        },
      ],
      routableProviders: ["codex", "antigravity"],
      failures: [],
      notInstalled: [],
    };
    const transientFailureCatalog: ModelCatalog = {
      default: { provider: "codex", model: "gpt-5.4", reasoningEffort: "high" },
      groups: hostACatalog.groups,
      routableProviders: ["codex"],
      failures: [{ id: "antigravity", name: "Antigravity CLI", message: "Timed out after wake" }],
      notInstalled: [],
    };
    const notInstalledCatalog: ModelCatalog = {
      default: { provider: "codex", model: "gpt-5.4", reasoningEffort: "high" },
      groups: hostACatalog.groups,
      routableProviders: ["codex"],
      failures: [],
      notInstalled: [{ id: "antigravity", name: "Antigravity CLI" }],
    };

    let currentResponse = fullCatalog;
    const harness = createTestHarness({
      initialHostHome: "/Users/alice",
      modelCatalog: async () => ({ ok: true, value: currentResponse }),
    });
    const resolver = new ModelDirectoryResolver(harness.ctx);
    await vi.waitFor(() => {
      expect(resolver.harnessCatalog.getSnapshot().value?.groups.map((g) => g.id)).toEqual([
        "codex",
        "antigravity",
      ]);
    });

    // Transient failure: in-memory live store accurately reflects the failure,
    // while localStorage snapshot keeps antigravity's last known ready group.
    currentResponse = transientFailureCatalog;
    await resolver.refreshModels();
    expect(resolver.harnessCatalog.getSnapshot().value?.failures.map((f) => f.id)).toEqual([
      "antigravity",
    ]);
    expect(resolver.harnessCatalog.getSnapshot().value?.groups.map((g) => g.id)).toEqual(["codex"]);

    // Reloading into a fresh resolver hydrates antigravity cleanly from localStorage.
    const reloadGate = Promise.withResolvers<{ ok: true; value: ModelCatalog }>();
    const reloaded = createTestHarness({
      initialHostHome: "/Users/alice",
      modelCatalog: async () => reloadGate.promise,
    });
    const reloadedResolver = new ModelDirectoryResolver(reloaded.ctx);
    expect(reloadedResolver.harnessCatalog.getSnapshot().value?.groups.map((g) => g.id)).toEqual([
      "codex",
      "antigravity",
    ]);
    expect(reloadedResolver.harnessCatalog.getSnapshot().value?.routableProviders).toEqual([
      "codex",
      "antigravity",
    ]);
    expect(reloadedResolver.harnessCatalog.getSnapshot().value?.failures).toEqual([]);
    reloaded.dispose();

    // When antigravity transitions to notInstalled, it is removed from the persisted snapshot.
    currentResponse = notInstalledCatalog;
    await resolver.refreshModels();
    const afterUninstall = createTestHarness({
      initialHostHome: "/Users/alice",
      modelCatalog: async () => new Promise(() => {}),
    });
    const afterUninstallResolver = new ModelDirectoryResolver(afterUninstall.ctx);
    expect(
      afterUninstallResolver.harnessCatalog.getSnapshot().value?.groups.map((g) => g.id),
    ).toEqual(["codex"]);
    expect(afterUninstallResolver.harnessCatalog.getSnapshot().value?.routableProviders).toEqual([
      "codex",
    ]);
    afterUninstall.dispose();
    harness.dispose();
  });
});
