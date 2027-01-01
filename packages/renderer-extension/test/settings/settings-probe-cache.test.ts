// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  harnessIdSchema,
  harnessModelRefIdSchema,
  type HarnessAuthParams,
  type HarnessAuthStatus,
  type HarnessInspection,
  type HarnessPreferenceSnapshot,
} from "@codexhost/shared-contracts";

import { createAgentGroupPreferenceStore } from "../../src/agent-group-preference.js";
import {
  ACCOUNTS_SNAPSHOT_FRESH_MS,
  clearAccountsPageSnapshot,
  clearPausedAccountProbes,
  readAccountsPageSnapshot,
  resolveFreshAccountsSnapshotFlags,
  runWithConcurrencyLimit,
  writeAccountsPageSnapshot,
} from "../../src/settings/accounts-cache.js";
import { createAccountsSettingsPage } from "../../src/settings/accounts-page.js";
import {
  createConnectionsSettingsPage,
  type RendererConnectionDiagnostics,
  type RendererConnectionSnapshot,
} from "../../src/settings/connections-page.js";
import { RendererSettingsPageScope } from "../../src/settings/core.js";
import {
  createDelegationSettingsPage,
  type RendererDelegationClient,
} from "../../src/settings/delegation-page.js";
import { rendererSettingsMessages } from "../../src/settings/localization.js";

function readyCatalog(modelId: string, label: string): HarnessInspection {
  return {
    status: "ready",
    catalog: {
      models: [{ ref: { id: harnessModelRefIdSchema.parse(modelId) }, label }],
      defaultModel: { id: harnessModelRefIdSchema.parse(modelId) },
      thinkingOptions: [],
    },
    capabilities: {
      configuration: {
        selectModel: true,
        selectThinkingOption: false,
        selectPermissionMode: false,
        permissionModeScope: "live",
      },
      history: { fork: false, forkAcrossCwd: false, rollbackLastTurn: false },
    },
  };
}

describe("Settings cross-tab caching and bounded probe concurrency", () => {
  afterEach(() => {
    clearAccountsPageSnapshot(document);
    clearPausedAccountProbes(document);
    vi.useRealTimers();
  });

  it("persists delegation catalogs per Document across remounts within TTL and bypasses cache on explicit retry", async () => {
    const doc = document.implementation.createHTMLDocument("delegation-cache");
    const snapshot: RendererConnectionSnapshot = {
      adapter: { state: "ready", reason: "ready", modelUpdates: 0, hook: "request-bridge" },
      hosts: [
        {
          hostId: "local",
          active: true,
          agents: [{ agent: "grok", availability: "ready", error: null }],
        },
      ],
    };
    const diagnostics: RendererConnectionDiagnostics = {
      snapshot: () => snapshot,
      refresh: async () => undefined,
      subscribe: () => () => undefined,
    };

    let grokCalls = 0;
    let failGrok = false;
    const inspectHarness = vi.fn(async ({ harnessId }: { harnessId: string }) => {
      if (harnessId === "grok") {
        grokCalls += 1;
        if (failGrok) {
          return {
            status: "unavailable" as const,
            error: { code: "unavailable" as const, message: "retry me", retryable: true },
          };
        }
        return readyCatalog("grok-4", "Grok 4");
      }
      return readyCatalog("gpt-5.4", "GPT-5.4");
    });

    const prefs: HarnessPreferenceSnapshot = {
      scope: "external",
      revision: 1,
      values: { favorites: {} },
    };
    const client: RendererDelegationClient = {
      getHarnessPreferences: vi.fn(async () => prefs),
      patchHarnessPreferences: vi.fn(async () => prefs),
      subscribeHarnessPreferences: vi.fn(() => () => undefined),
      inspectHarness,
    };

    const page = createDelegationSettingsPage(
      rendererSettingsMessages("zh-CN"),
      () => diagnostics,
      () => client,
      createAgentGroupPreferenceStore(null),
    );

    // Mount 1 populates document cache.
    const scope1 = new RendererSettingsPageScope();
    const content1 = doc.createElement("div");
    const cleanup1 = page.mount({
      content: content1,
      signal: scope1.signal,
      runLatest: (op, handlers) => scope1.runLatest(op, handlers),
    });
    await vi.waitFor(() => expect(inspectHarness).toHaveBeenCalledTimes(2));
    cleanup1?.();
    scope1.dispose();

    // Mount 2 on the same Document renders immediately from cache with zero new inspectHarness calls.
    const scope2 = new RendererSettingsPageScope();
    const content2 = doc.createElement("div");
    const cleanup2 = page.mount({
      content: content2,
      signal: scope2.signal,
      runLatest: (op, handlers) => scope2.runLatest(op, handlers),
    });
    expect(content2.textContent).toContain("Grok 4");
    expect(content2.textContent).toContain("GPT-5.4");
    await Promise.resolve();
    expect(inspectHarness).toHaveBeenCalledTimes(2);
    expect(grokCalls).toBe(1);
    cleanup2?.();
    scope2.dispose();

    // On a new Document where grok initially fails, explicit Retry bypasses cache with credentialAccess: "retry".
    const docRetry = document.implementation.createHTMLDocument("delegation-retry");
    failGrok = true;
    const scope3 = new RendererSettingsPageScope();
    const content3 = docRetry.createElement("div");
    const cleanup3 = page.mount({
      content: content3,
      signal: scope3.signal,
      runLatest: (op, handlers) => scope3.runLatest(op, handlers),
    });
    await vi.waitFor(() => {
      expect(content3.querySelector(".settings-delegation__retry-link")).not.toBeNull();
    });
    failGrok = false;
    content3.querySelector<HTMLButtonElement>(".settings-delegation__retry-link")!.click();
    await vi.waitFor(() => expect(content3.textContent).toContain("Grok 4"));
    expect(inspectHarness).toHaveBeenCalledWith(
      { harnessId: harnessIdSchema.parse("grok"), credentialAccess: "retry" },
      expect.anything(),
    );
    cleanup3?.();
    scope3.dispose();
  });

  it("tracks per-section freshness timestamps, fetches missing codexUsage when codex is cached, and avoids settling failed probes", async () => {
    const doc = document.implementation.createHTMLDocument("accounts-per-section");
    const t0 = 1_700_000_000_000;

    // 1. Updating harnessAccounts at t0 + 40s must not renew codex/codexUsage/auth/plugins timestamps from t0.
    writeAccountsPageSnapshot(
      doc,
      {
        codex: {
          accounts: [{ accountId: "acct-1", label: "a@example.com", email: "a@example.com" }],
          currentAccountId: "acct-1",
          phase: "ready",
        },
        codexUsage: {
          "acct-1": {
            credits: { usedPercent: 10, periodType: "five_hour" },
            freshness: "live",
            observedAt: "2026-12-27T07:00:00.000Z",
          },
        },
        harnessAccounts: [],
        sourceHarnessIds: [],
        authByHarness: [],
        plugins: [],
        settled: { codex: true, harnessAccounts: true, auth: true, plugins: true },
        settledAt: {
          codex: t0,
          codexUsage: t0,
          harnessAccounts: t0 + 40_000,
          auth: t0,
          plugins: t0,
        },
      },
      t0 + 40_000,
    );
    const snap = readAccountsPageSnapshot(doc, t0 + ACCOUNTS_SNAPSHOT_FRESH_MS + 1_000);
    expect(
      resolveFreshAccountsSnapshotFlags(snap, t0 + ACCOUNTS_SNAPSHOT_FRESH_MS + 1_000),
    ).toEqual({
      codex: false,
      codexUsage: false,
      harnessAccounts: true,
      auth: false,
      plugins: false,
    });

    // 2. When codex is fresh but codexUsage is missing/stale, mount skips listCodexAccounts() and calls inspectCodexAccountUsage().
    const docUsage = document.implementation.createHTMLDocument("accounts-usage-backfill");
    const now = Date.now();
    writeAccountsPageSnapshot(
      docUsage,
      {
        codex: {
          accounts: [{ accountId: "acct-1", label: "a@example.com", email: "a@example.com" }],
          currentAccountId: "acct-1",
          phase: "ready",
        },
        settled: { codex: true, harnessAccounts: true, auth: true, plugins: true },
        settledAt: {
          codex: now,
          harnessAccounts: now,
          auth: now,
          plugins: now,
        },
      },
      now,
    );
    const listCodexAccounts = vi.fn(async () => ({
      version: 2 as const,
      currentAccountId: "acct-1",
      phase: "ready" as const,
      revision: 1,
      instanceId: "host-1",
      accounts: [{ accountId: "acct-1", label: "a@example.com", email: "a@example.com" }],
    }));
    const inspectCodexAccountUsage = vi.fn(async () => ({
      accountId: "acct-1",
      usage: null,
      accountCredits: { usedPercent: 25, periodType: "five_hour" as const },
      freshness: "live" as const,
      observedAt: "2026-12-27T07:00:00.000Z",
    }));
    const page = createAccountsSettingsPage(
      rendererSettingsMessages("zh-CN"),
      () => ({ listCodexAccounts, inspectCodexAccountUsage }),
      () => null,
    );
    const scope = new RendererSettingsPageScope();
    const content = docUsage.createElement("div");
    const cleanup = page.mount({
      content,
      signal: scope.signal,
      runLatest: (op, handlers) => scope.runLatest(op, handlers),
    });
    await vi.waitFor(() => expect(inspectCodexAccountUsage).toHaveBeenCalledTimes(1));
    expect(listCodexAccounts).not.toHaveBeenCalled();
    cleanup?.();
    scope.dispose();

    // 3. Transient auth/harness/plugin failures must not mark sections settled or persist them as settled.
    const docFail = document.implementation.createHTMLDocument("accounts-transient-fail");
    const failingDiagnostics: RendererConnectionDiagnostics = {
      snapshot: () => ({
        adapter: { state: "ready", reason: "ready", modelUpdates: 0, hook: "request-bridge" },
        hosts: [
          {
            hostId: "local",
            active: true,
            agents: [{ agent: "grok", availability: "ready", error: null }],
          },
        ],
      }),
      refresh: async () => undefined,
      subscribe: () => () => undefined,
    };
    const failPage = createAccountsSettingsPage(
      rendererSettingsMessages("zh-CN"),
      () => ({
        listCodexAccounts: vi.fn(async () => {
          throw new Error("codex down");
        }),
        listHarnessAccountSources: vi.fn(async () => {
          throw new Error("sources down");
        }),
        listHarnessAccounts: vi.fn(async () => {
          throw new Error("accounts down");
        }),
        listHarnessPlugins: vi.fn(async () => {
          throw new Error("plugins down");
        }),
        harnessAuth: vi.fn(async () => {
          throw new Error("temporary network error");
        }),
      }),
      () => failingDiagnostics,
    );
    const failScope = new RendererSettingsPageScope();
    const failContent = docFail.createElement("div");
    const failCleanup = failPage.mount({
      content: failContent,
      signal: failScope.signal,
      runLatest: (op, handlers) => failScope.runLatest(op, handlers),
    });
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(readAccountsPageSnapshot(docFail)).toBeNull();
    failCleanup?.();
    failScope.dispose();
  });

  it("keeps the quota snapshot stale if the page closes while a new login is loading", async () => {
    const doc = document.implementation.createHTMLDocument("accounts-switch");
    const harnessId = harnessIdSchema.parse("qwen-code");
    const source = { harnessId, harnessName: "Qwen Code" };
    const status = (id: string): HarnessAuthStatus => ({
      harnessId,
      mode: "single-slot",
      authenticated: true,
      activeAccountId: id,
      accounts: [{ id, label: id, active: true, authKind: "oauth" }],
      methods: [],
    });
    writeAccountsPageSnapshot(doc, {
      harnessAccounts: [
        { ...source, label: "A", credits: { periodType: "weekly", usedPercent: 27 } },
      ],
      sourceHarnessIds: [harnessId],
      authByHarness: [status("A")],
      settled: { harnessAccounts: true },
      settledAt: { harnessAccounts: Date.now() },
    });
    const account = { label: "B", credits: { periodType: "weekly" as const, usedPercent: 82 } };
    const pending = Promise.withResolvers<{ account: typeof account } & typeof source>();
    const page = createAccountsSettingsPage(
      rendererSettingsMessages("zh-CN"),
      () => ({
        harnessAuth: async ({ harnessId: id }) => {
          if (id !== harnessId) throw new Error("unavailable");
          return status("B");
        },
        listHarnessAccountSources: async () => ({ sources: [source] }),
        inspectHarnessAccount: () => pending.promise,
      }),
      () => null,
    );
    const open = () => {
      const scope = new RendererSettingsPageScope();
      const cleanup = page.mount({
        content: doc.createElement("div"),
        signal: scope.signal,
        runLatest: (op, handlers) => scope.runLatest(op, handlers),
      });
      return () => {
        cleanup?.();
        scope.dispose();
      };
    };
    const close = open();
    await vi.waitFor(() =>
      expect(readAccountsPageSnapshot(doc)?.authByHarness?.[0]?.activeAccountId).toBe("B"),
    );
    close();
    const cached = readAccountsPageSnapshot(doc);
    expect(cached?.harnessAccounts).toEqual([]);
    expect(resolveFreshAccountsSnapshotFlags(cached).harnessAccounts).toBe(false);
    pending.resolve({ ...source, account });
    const closeAgain = open();
    await vi.waitFor(() =>
      expect(readAccountsPageSnapshot(doc)?.harnessAccounts?.[0]?.label).toBe("B"),
    );
    closeAgain();
  });

  it("invalidates delegation catalog cache on Connections explicit refresh and clears accounts snapshot on Connections auth change", async () => {
    const doc = document.implementation.createHTMLDocument("connections-invalidate");
    const snapshot: RendererConnectionSnapshot = {
      adapter: { state: "ready", reason: "ready", modelUpdates: 1, hook: "request-bridge" },
      hosts: [
        {
          hostId: "local",
          active: true,
          agents: [{ agent: "grok", availability: "ready", error: null }],
        },
      ],
    };
    const diagnostics: RendererConnectionDiagnostics = {
      snapshot: () => snapshot,
      refresh: vi.fn(async () => undefined),
      harnessAuth: vi.fn(
        async (hostId: string, params: HarnessAuthParams): Promise<HarnessAuthStatus> => ({
          harnessId: params.harnessId,
          mode: "single-slot",
          authenticated: true,
          activeAccountId: `${hostId}-slot-1`,
          accounts: [
            { id: `${hostId}-slot-1`, label: "a@example.com", authKind: "oauth", active: true },
          ],
          methods: [{ id: "oauth", label: "OAuth", primitive: "browser-oauth" }],
        }),
      ),
      subscribe: () => () => undefined,
    };
    const inspectHarness = vi.fn(async ({ harnessId }: { harnessId: string }) =>
      readyCatalog(`${harnessId}-m1`, `${harnessId.toUpperCase()} V1`),
    );
    const prefs: HarnessPreferenceSnapshot = {
      scope: "external",
      revision: 1,
      values: { favorites: {} },
    };
    const delegationPage = createDelegationSettingsPage(
      rendererSettingsMessages("zh-CN"),
      () => diagnostics,
      () => ({
        getHarnessPreferences: async () => prefs,
        patchHarnessPreferences: async () => prefs,
        subscribeHarnessPreferences: () => () => undefined,
        inspectHarness,
      }),
      createAgentGroupPreferenceStore(null),
    );
    const dScope1 = new RendererSettingsPageScope();
    const dCleanup1 = delegationPage.mount({
      content: doc.createElement("div"),
      signal: dScope1.signal,
      runLatest: (op, handlers) => dScope1.runLatest(op, handlers),
    });
    await vi.waitFor(() => expect(inspectHarness).toHaveBeenCalledTimes(2));
    dCleanup1?.();
    dScope1.dispose();

    writeAccountsPageSnapshot(doc, {
      codex: { accounts: [], currentAccountId: null, phase: "ready" },
      settled: { codex: true },
      settledAt: { codex: Date.now() },
    });
    expect(readAccountsPageSnapshot(doc)).not.toBeNull();

    const connectionsPage = createConnectionsSettingsPage(
      rendererSettingsMessages("zh-CN"),
      () => diagnostics,
      () => createAgentGroupPreferenceStore(null),
    );
    const cScope = new RendererSettingsPageScope();
    const cContent = doc.createElement("div");
    const cCleanup = connectionsPage.mount({
      content: cContent,
      signal: cScope.signal,
      runLatest: (op, handlers) => cScope.runLatest(op, handlers),
    });
    const refreshBtn = cContent.querySelector<HTMLButtonElement>(
      `[data-connection-action="refresh"]`,
    );
    expect(refreshBtn).not.toBeNull();
    refreshBtn!.click();
    await vi.waitFor(() => expect(diagnostics.refresh).toHaveBeenCalled());

    // Select the grok row and trigger auth mutation via its compact auth panel.
    const grokRow = cContent.querySelector<HTMLElement>(`[data-connection-item="grok"]`);
    expect(grokRow).not.toBeNull();
    grokRow!.click();
    await vi.waitFor(() =>
      expect(cContent.querySelector(`[data-harness-auth-action="sign-out"]`)).not.toBeNull(),
    );
    cContent.querySelector<HTMLButtonElement>(`[data-harness-auth-action="sign-out"]`)!.click();
    await vi.waitFor(() => expect(readAccountsPageSnapshot(doc)).toBeNull());
    cCleanup?.();
    cScope.dispose();

    const dScope2 = new RendererSettingsPageScope();
    const dCleanup2 = delegationPage.mount({
      content: doc.createElement("div"),
      signal: dScope2.signal,
      runLatest: (op, handlers) => dScope2.runLatest(op, handlers),
    });
    await vi.waitFor(() => expect(inspectHarness).toHaveBeenCalledTimes(4));
    dCleanup2?.();
    dScope2.dispose();
  });

  it("stops dispatching queued concurrency-pool items immediately when shouldStop flips true", async () => {
    const started: string[] = [];
    const gates = new Map<string, PromiseWithResolvers<void>>();
    let stopped = false;

    const task = runWithConcurrencyLimit(
      ["a", "b", "c", "d", "e"],
      2,
      async (item) => {
        started.push(item);
        const gate = Promise.withResolvers<void>();
        gates.set(item, gate);
        await gate.promise;
      },
      () => stopped,
    );

    await vi.waitFor(() => expect(started).toEqual(["a", "b"]));
    stopped = true;
    gates.get("a")!.resolve();
    gates.get("b")!.resolve();
    await task;
    expect(started).toEqual(["a", "b"]);
  });
});
