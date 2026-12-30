import {
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type {
  HarnessUsageEntry,
  HarnessUsageSource,
  HarnessUsageStatisticsCapability,
} from "@codexhost/harness-adapter";
import {
  CODEX_ISOLATION_GET_METHOD,
  CODEX_ISOLATION_SET_METHOD,
  type JsonValue,
} from "@codexhost/shared-contracts";
import type { JsonRpcRequest } from "@codexhost/protocol-core";

import {
  CODEX_ISOLATION_SETTINGS_FILE,
  CODEX_MANAGED_HOME_SOURCE_ENV,
  CodexIsolationConfigError,
  codexAuthSlotsDirectory,
  codexHomeEnvironment,
  codexHomeScopeKey,
  readCodexIsolationState,
  resolveCodexHome,
  setCodexIsolationState,
} from "../src/codex-isolation.js";
import { handleCodexIsolationRpc } from "../src/codex-isolation-rpc.js";
import { ClientChannelEvents } from "../src/client-channel-events.js";
import { startClientChannelServer } from "../src/client-channel-server.js";
import { ModelPriceCatalog } from "../src/model-prices.js";
import { UsageStatistics } from "../src/usage-statistics.js";
import { usageCacheFilePath } from "../src/usage-statistics-store.js";

const cleanup: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

async function makeTempRoot(prefix: string): Promise<{ root: string; data: string; home: string }> {
  const root = await mkdtemp(path.join(os.tmpdir(), prefix));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  const data = path.join(root, "data");
  const home = path.join(root, "home");
  await mkdir(data, { recursive: true });
  await mkdir(path.join(home, ".codex"), { recursive: true });
  return { root, data, home };
}

describe("codex-isolation core resolution & config", () => {
  it("enforces strict precedence: cli > env > persisted toggle > default ~/.codex", async () => {
    const { root, data, home } = await makeTempRoot("codex-iso-prec-");
    const envCustom = path.join(root, "env-codex");
    const cliCustom = path.join(root, "cli-codex");
    await mkdir(envCustom, { recursive: true });
    await mkdir(cliCustom, { recursive: true });

    // Missing config file -> defaults to shared ~/.codex.
    const shared = await resolveCodexHome({
      dataDirectory: data,
      environment: {},
      homeDirectory: home,
    });
    expect(shared.source).toBe("shared");
    expect(shared.scopeKey).toBe("shared");
    expect(shared.effectiveIsolated).toBe(false);
    expect(shared.overridden).toBe(false);

    // Enable persisted toggle -> isolated directory under dataDir.
    const state = await setCodexIsolationState(shared, data, true);
    expect(state.enabled).toBe(true);
    expect(state.restartRequired).toBe(true);
    expect(state.targetHome).toBe(shared.isolatedHome);

    const isolated = await resolveCodexHome({
      dataDirectory: data,
      environment: {},
      homeDirectory: home,
    });
    expect(isolated.source).toBe("isolated");
    expect(isolated.effectiveHome).toBe(shared.isolatedHome);
    expect(isolated.effectiveIsolated).toBe(true);
    expect(isolated.overridden).toBe(false);
    expect(isolated.scopeKey).toMatch(/^[0-9a-f]{32}$/u);

    // Launcher-managed CODEX_HOME + marker is classified as "isolated", NOT overridden.
    const clientEnvironment = codexHomeEnvironment({}, isolated);
    expect(clientEnvironment[CODEX_MANAGED_HOME_SOURCE_ENV]).toBe("isolated");
    const managed = await resolveCodexHome({
      dataDirectory: data,
      environment: clientEnvironment,
      homeDirectory: home,
    });
    expect(managed.source).toBe("isolated");
    expect(managed.overridden).toBe(false);
    expect(managed.scopeKey).toBe(isolated.scopeKey);

    // A shell can replace CODEX_HOME while retaining the parent's source marker.
    for (const [parent, replacement] of [
      [isolated, shared.defaultHome],
      [shared, envCustom],
    ] as const) {
      const overridden = await resolveCodexHome({
        dataDirectory: data,
        homeDirectory: home,
        environment: { ...codexHomeEnvironment({}, parent), CODEX_HOME: replacement },
      });
      expect(overridden).toMatchObject({ source: "environment", overridden: true });
      expect(codexHomeEnvironment(clientEnvironment, overridden)).toEqual({
        CODEX_HOME: overridden.effectiveHome,
      });
    }

    // External CODEX_HOME env overrides persisted toggle.
    const fromEnv = await resolveCodexHome({
      dataDirectory: data,
      environment: { CODEX_HOME: envCustom },
      homeDirectory: home,
    });
    expect(fromEnv.source).toBe("environment");
    expect(fromEnv.overridden).toBe(true);
    expect(fromEnv.effectiveIsolated).toBe(true);
    expect(fromEnv.scopeKey).not.toBe(isolated.scopeKey);

    // Explicit --codex-home CLI overrides env.
    const fromCli = await resolveCodexHome({
      dataDirectory: data,
      environment: { CODEX_HOME: envCustom },
      cliCodexHome: cliCustom,
      homeDirectory: home,
    });
    expect(fromCli.source).toBe("cli");
    expect(fromCli.overridden).toBe(true);
    expect(codexHomeEnvironment(clientEnvironment, fromCli)).toEqual({
      CODEX_HOME: fromCli.effectiveHome,
    });
    expect(fromCli.effectiveIsolated).toBe(true);

    // Remote SSH ignores persisted local toggle.
    const ignored = await resolveCodexHome({
      dataDirectory: data,
      environment: {},
      homeDirectory: home,
      ignorePersistedToggle: true,
    });
    expect(ignored.source).toBe("shared");
    expect(ignored.scopeKey).toBe("shared");
  });

  it("preserves unknown fields on atomic write and reports restartRequired accurately", async () => {
    const { data, home } = await makeTempRoot("codex-iso-state-");
    const filePath = path.join(data, CODEX_ISOLATION_SETTINGS_FILE);
    await writeFile(filePath, JSON.stringify({ version: 1, enabled: false, futureFlag: "keep" }));

    const shared = await resolveCodexHome({
      dataDirectory: data,
      environment: {},
      homeDirectory: home,
    });
    const enabledState = await setCodexIsolationState(shared, data, true);
    expect(enabledState.enabled).toBe(true);
    expect(enabledState.restartRequired).toBe(true);
    expect(enabledState.targetHome).toBe(shared.isolatedHome);

    const raw = JSON.parse(await readFile(filePath, "utf8")) as Record<string, unknown>;
    expect(raw.futureFlag).toBe("keep");
    expect(raw.enabled).toBe(true);

    // Toggling back before restart clears restartRequired.
    const reverted = await setCodexIsolationState(shared, data, false);
    expect(reverted.enabled).toBe(false);
    expect(reverted.restartRequired).toBe(false);

    // Auth slots are strictly separated per scopeKey.
    const isolatedScope = codexHomeScopeKey(shared.isolatedHome, shared.defaultHome);
    expect(codexAuthSlotsDirectory(data, "shared")).toBe(path.join(data, "auth-slots"));
    expect(codexAuthSlotsDirectory(data, isolatedScope)).toBe(
      path.join(data, "codex-profiles", isolatedScope, "auth-slots"),
    );
  });

  it("refuses silent fallback when codex-isolation-v1.json is corrupt or unsupported", async () => {
    const { data, home } = await makeTempRoot("codex-iso-corrupt-");
    const filePath = path.join(data, CODEX_ISOLATION_SETTINGS_FILE);

    await writeFile(filePath, "{broken json");
    await expect(
      resolveCodexHome({ dataDirectory: data, environment: {}, homeDirectory: home }),
    ).rejects.toThrow(CodexIsolationConfigError);

    await writeFile(filePath, JSON.stringify({ version: 99, enabled: true }));
    await expect(
      resolveCodexHome({ dataDirectory: data, environment: {}, homeDirectory: home }),
    ).rejects.toMatchObject({ code: "CONFIG_CORRUPT" });

    // Explicit CODEX_HOME override still bypasses a broken config file.
    const override = await resolveCodexHome({
      dataDirectory: data,
      environment: { CODEX_HOME: path.join(home, ".codex") },
      homeDirectory: home,
    });
    expect(override.source).toBe("environment");
  });

  it("rejects enabling isolation when codex-isolated aliases ~/.codex", async () => {
    const { data, home } = await makeTempRoot("codex-iso-link-");
    const defaultCodex = path.join(home, ".codex");
    const isolatedLink = path.join(data, "codex-isolated");
    await symlink(defaultCodex, isolatedLink, process.platform === "win32" ? "junction" : "dir");

    const shared = await resolveCodexHome({
      dataDirectory: data,
      environment: {},
      homeDirectory: home,
    });
    await expect(setCodexIsolationState(shared, data, true)).rejects.toMatchObject({
      code: "INVALID_ISOLATED_HOME",
    });
    const state = await readCodexIsolationState(shared, data);
    expect(state.enabled).toBe(false);
  });
});

describe("codex-isolation usage statistics cache separation", () => {
  const NOW = new Date(2026, 9, 5, 12).getTime();

  function fakeUsageCapability(homeDir: string, tokens: number): HarnessUsageStatisticsCapability {
    const sourceId = path.join(homeDir, "usage-thread-11111111-1111-1111-1111-111111111111");
    const sources: HarnessUsageSource[] = [{ id: sourceId, fingerprint: `fp-${tokens}` }];
    const entries: HarnessUsageEntry[] = [
      {
        id: `entry-${tokens}`,
        occurredAtMs: NOW,
        model: "gpt-5",
        inputTokens: tokens,
        outputTokens: 0,
        sessionId: "11111111-1111-1111-1111-111111111111",
      },
    ];
    return {
      listSources: async () => sources,
      readSource: async (id) => (id === sourceId ? entries : []),
    };
  }

  async function settledGet(stats: UsageStatistics) {
    await stats.get("all");
    await stats.settled();
    return stats.get("all");
  }

  it("never leaks shared codex-usage cache into isolated mode on first read and switches back losslessly", async () => {
    const { data, home } = await makeTempRoot("codex-iso-usage-");
    const sharedHome = path.join(home, ".codex");
    const isolatedHome = path.join(data, "codex-isolated");
    await mkdir(isolatedHome, { recursive: true });
    const isolatedScope = codexHomeScopeKey(isolatedHome, sharedHome);
    const usageDir = path.join(data, "usage-statistics");
    const prices = new ModelPriceCatalog({ directory: data });
    cleanup.push(async () => prices.close());

    // 1. Run in shared mode -> 100_000 tokens cached under v9/codex-usage.sqlite.
    const sharedStats = new UsageStatistics({
      directory: usageDir,
      prices,
      now: () => NOW,
      cacheScopes: {
        "codex-usage": { scopeKey: "shared", expectedSourcePrefix: sharedHome },
      },
    });
    sharedStats.attach(() => [
      { harness: "codex-usage", capability: fakeUsageCapability(sharedHome, 100_000) },
    ]);
    const sharedFirst = await settledGet(sharedStats);
    expect(sharedFirst.totals.inputTokens).toBe(100_000);
    sharedStats.close();

    // 2. Switch to isolated mode -> MUST NOT read shared 100k cache even on first warm read!
    const isolatedStats = new UsageStatistics({
      directory: usageDir,
      prices,
      now: () => NOW,
      cacheScopes: {
        "codex-usage": { scopeKey: isolatedScope, expectedSourcePrefix: isolatedHome },
      },
    });
    isolatedStats.attach(() => [
      { harness: "codex-usage", capability: fakeUsageCapability(isolatedHome, 1_000) },
    ]);
    // Even the initial un-settled get() before refresh must NOT return 100_000 from shared cache.
    const isolatedInitial = await isolatedStats.get("all");
    expect(isolatedInitial.totals.inputTokens).not.toBe(100_000);
    await isolatedStats.settled();
    const isolatedSettled = await isolatedStats.get("all");
    expect(isolatedSettled.totals.inputTokens).toBe(1_000);
    const cacheRoot = path.join(usageDir, "v9");
    const isolatedFile = usageCacheFilePath(cacheRoot, "codex-usage", isolatedScope);
    expect(isolatedFile).toContain(
      path.join("codex-profiles", isolatedScope, "codex-usage.sqlite"),
    );

    // Replacing the database while the Host is running must trigger the same scope check.
    await copyFile(usageCacheFilePath(cacheRoot, "codex-usage", "shared"), isolatedFile + ".tmp");
    await rename(isolatedFile + ".tmp", isolatedFile);
    const replaced = await isolatedStats.get("7d");
    expect(replaced.totals.inputTokens).not.toBe(100_000);
    await isolatedStats.settled();
    expect((await isolatedStats.get("7d")).totals.inputTokens).toBe(1_000);
    isolatedStats.close();

    // 3. Switch back to shared mode -> shared 100k cache is intact and unpolluted.
    const sharedAgain = new UsageStatistics({
      directory: usageDir,
      prices,
      now: () => NOW,
      cacheScopes: {
        "codex-usage": { scopeKey: "shared", expectedSourcePrefix: sharedHome },
      },
    });
    sharedAgain.attach(() => [
      { harness: "codex-usage", capability: fakeUsageCapability(sharedHome, 100_000) },
    ]);
    const sharedReopened = await sharedAgain.get("all");
    expect(sharedReopened.totals.inputTokens).toBe(100_000);
    await sharedAgain.settled();
    sharedAgain.close();
  });

  it("invalidates a legacy shared cache whose sources belong to a different CODEX_HOME", async () => {
    const { data, home } = await makeTempRoot("codex-iso-legacy-usage-");
    const sharedHome = path.join(home, ".codex");
    const otherHome = path.join(data, "other-codex");
    await mkdir(otherHome, { recursive: true });
    const usageDir = path.join(data, "usage-statistics");
    const prices = new ModelPriceCatalog({ directory: data });
    cleanup.push(async () => prices.close());

    // Simulate legacy un-scoped shared cache polluted by an older custom CODEX_HOME run.
    const legacy = new UsageStatistics({ directory: usageDir, prices, now: () => NOW });
    legacy.attach(() => [
      { harness: "codex-usage", capability: fakeUsageCapability(otherHome, 88_000) },
    ]);
    const legacyRead = await settledGet(legacy);
    expect(legacyRead.totals.inputTokens).toBe(88_000);
    legacy.close();

    // New shared Host with expectedSourcePrefix = sharedHome rejects mismatched legacy cache.
    const freshShared = new UsageStatistics({
      directory: usageDir,
      prices,
      now: () => NOW,
      cacheScopes: {
        "codex-usage": { scopeKey: "shared", expectedSourcePrefix: sharedHome },
      },
    });
    freshShared.attach(() => [
      { harness: "codex-usage", capability: fakeUsageCapability(sharedHome, 5_000) },
    ]);
    const initial = await freshShared.get("all");
    expect(initial.totals.inputTokens).not.toBe(88_000);
    await freshShared.settled();
    const result = await freshShared.get("all");
    expect(result.totals.inputTokens).toBe(5_000);
    freshShared.close();
  });
});

describe("codex-isolation RPC handler", () => {
  async function invokeRpc(
    environment: NodeJS.ProcessEnv,
    method: string,
    params: unknown,
    codexHomeResolution?: Awaited<ReturnType<typeof resolveCodexHome>>,
  ): Promise<JsonValue> {
    let reply: JsonValue | undefined;
    let pending: Promise<void> | undefined;
    const request: JsonRpcRequest = {
      id: 1,
      method,
      ...(params !== undefined ? { params: params as JsonValue } : {}),
    };
    handleCodexIsolationRpc(
      {
        environment,
        codexHomeResolution,
        diagnose: () => undefined,
        writeJson: async (message) => {
          reply = message;
        },
        dispatchReply: (_req, task) => {
          pending = task();
        },
      },
      request,
    );
    await pending;
    return reply!;
  }

  it("handles get/set locally and rejects SSH-managed remote Hosts with -32078", async () => {
    const { data, home } = await makeTempRoot("codex-iso-rpc-");
    const resolution = await resolveCodexHome({
      dataDirectory: data,
      environment: { CODEXHOST_DATA_DIR: data },
      homeDirectory: home,
    });

    const got = await invokeRpc(
      { CODEXHOST_DATA_DIR: data },
      CODEX_ISOLATION_GET_METHOD,
      {},
      resolution,
    );
    expect(got).toMatchObject({
      id: 1,
      result: { enabled: false, restartRequired: false, scopeKey: "shared" },
    });

    const updated = await invokeRpc(
      { CODEXHOST_DATA_DIR: data },
      CODEX_ISOLATION_SET_METHOD,
      { enabled: true },
      resolution,
    );
    expect(updated).toMatchObject({
      id: 1,
      result: { enabled: true, restartRequired: true, targetHome: resolution.isolatedHome },
    });

    const remoteRejected = await invokeRpc(
      { CODEXHOST_DATA_DIR: data, CODEXHOST_REMOTE_SSH_MANAGED: "1" },
      CODEX_ISOLATION_GET_METHOD,
      {},
      resolution,
    );
    expect(remoteRejected).toMatchObject({
      id: 1,
      error: { code: -32078 },
    });

    // Reject writes when CODEX_HOME overrides the active directory so RPC matches UI read-only semantics.
    const envOverrideResolution = await resolveCodexHome({
      dataDirectory: data,
      environment: { CODEXHOST_DATA_DIR: data, CODEX_HOME: path.join(data, "custom-env") },
      homeDirectory: home,
    });
    const overrideRejected = await invokeRpc(
      { CODEXHOST_DATA_DIR: data, CODEX_HOME: path.join(data, "custom-env") },
      CODEX_ISOLATION_SET_METHOD,
      { enabled: false },
      envOverrideResolution,
    );
    expect(overrideRejected).toMatchObject({
      id: 1,
      error: { code: -32078 },
    });
  });

  it("publishes nativeCodexHome identity on Direct Host descriptor without nativeSession capability", async () => {
    const { data, home } = await makeTempRoot("codex-iso-direct-desc-");
    const isolatedHome = path.join(data, "codex-isolated");
    const scopeKey = codexHomeScopeKey(isolatedHome, path.join(home, ".codex"));
    const events = new ClientChannelEvents();
    const server = await startClientChannelServer({
      environment: { CODEXHOST_DATA_DIR: data },
      nativeCodexHome: isolatedHome,
      nativeCodexHomeSource: "isolated",
      nativeCodexHomeScope: scopeKey,
      target: {
        clientEvents: events,
        handleClientRequest: async () => ({}),
        clientSnapshot: async () => {
          throw new Error("unused");
        },
        respondClient: async () => ({ resolved: false }),
      },
    });
    cleanup.push(() => server.close());

    const persisted = JSON.parse(await readFile(server.descriptorPath, "utf8")) as Record<
      string,
      unknown
    >;
    expect(persisted.nativeCodexHome).toBe(isolatedHome);
    expect(persisted.nativeCodexHomeSource).toBe("isolated");
    expect(persisted.nativeCodexHomeScope).toBe(scopeKey);
    expect(persisted.owner).toBeUndefined();
    expect(
      (persisted.capabilities as Record<string, unknown> | undefined)?.threadReferenceContext,
    ).toBeUndefined();
  });
});
