// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CodexIsolationState, UsageStatisticsResult } from "@codexhost/shared-contracts";
import { RendererSettingsPageScope } from "../src/settings/core.js";
import { rendererSettingsMessages } from "../src/settings/localization.js";
import { syncCodexHomeScopeFromClient } from "../src/renderer-codex-isolation-client.js";
import {
  mountCodexIsolationControls,
  type CodexIsolationClient,
} from "../src/settings/codex-isolation-controls.js";
import { emptyTotals } from "../src/console/usage/format.js";
import {
  clearUsageStatisticsSwrCache,
  readCachedHostPlugins,
  readUsageSwrSnapshot,
  usageViewStorageKey,
  writeCachedHostPlugins,
  writeUsageSwrSnapshot,
  type UsageStatisticsSwrKey,
} from "../src/console/usage/swr-cache.js";

function flushMicrotasks(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function makeState(overrides: Partial<CodexIsolationState> = {}): CodexIsolationState {
  return {
    enabled: false,
    source: "shared",
    effectiveHome: "/Users/demo/.codex",
    targetHome: "/Users/demo/.codex",
    isolatedHome: "/Users/demo/.codexhost/codex-isolated",
    defaultHome: "/Users/demo/.codex",
    scopeKey: "shared",
    restartRequired: false,
    overridden: false,
    effectiveIsolated: false,
    ...overrides,
  };
}

function makeUsageResult(requests: number): UsageStatisticsResult {
  return {
    range: "30d",
    from: "2026-09-06",
    to: "2026-10-05",
    filters: {
      harness: null,
      model: null,
      unknownModel: false,
      project: null,
      unknownProject: false,
      date: null,
    },
    reading: { complete: true, sources: 1, read: 1 },
    failures: [],
    options: { harnesses: [], models: [], projects: [] },
    totals: {
      ...emptyTotals(),
      requests,
      inputTokens: requests * 1000,
    },
    daily: [],
    hourly: [],
    byHarness: [],
    byModel: [],
    byProject: [],
    sessions: [],
    recentSessions: [],
  };
}

afterEach(() => {
  document.body.innerHTML = "";
  window.localStorage.clear();
  delete (globalThis as { __CODEXHOST_CODEX_HOME_SCOPE__?: unknown })
    .__CODEXHOST_CODEX_HOME_SCOPE__;
});

describe("mountCodexIsolationControls", () => {
  it("retries transient scope reads but leaves unsupported Hosts unconfirmed", async () => {
    const global = globalThis as { __CODEXHOST_CODEX_HOME_SCOPE__?: string };
    let failure: Error | undefined = new Error("offline");
    const client = {
      async getCodexIsolationSettings() {
        if (failure) throw failure;
        return makeState();
      },
    };
    syncCodexHomeScopeFromClient(client);
    await flushMicrotasks();
    expect(global.__CODEXHOST_CODEX_HOME_SCOPE__).toBeUndefined();
    failure = undefined;
    syncCodexHomeScopeFromClient(client);
    await flushMicrotasks();
    expect(global.__CODEXHOST_CODEX_HOME_SCOPE__).toBe("shared");

    delete global.__CODEXHOST_CODEX_HOME_SCOPE__;
    const legacy = { ...client };
    failure = Object.assign(new Error("unsupported"), { code: -32601 });
    syncCodexHomeScopeFromClient(legacy);
    await flushMicrotasks();
    failure = undefined;
    syncCodexHomeScopeFromClient(legacy);
    await flushMicrotasks();
    expect(global.__CODEXHOST_CODEX_HOME_SCOPE__).toBeUndefined();
  });

  it("keeps backend details out of localized settings and folder errors", async () => {
    const content = document.createElement("div");
    document.body.append(content);
    const scope = new RendererSettingsPageScope();
    const messages = rendererSettingsMessages("zh-CN");
    const reason = "access denied at /private/home";
    const dispose = mountCodexIsolationControls(
      { content, signal: scope.signal },
      messages,
      () => ({
        getCodexIsolationSettings: async () => makeState(),
        setCodexIsolationSettings: async () => {
          throw new Error(reason);
        },
        openStorageFolder: async () => ({ opened: false, path: "/private/home", reason }),
      }),
    );
    await flushMicrotasks();
    content.querySelector<HTMLInputElement>("[data-codex-isolation-toggle]")!.click();
    await flushMicrotasks();
    expect(content.textContent).toContain(messages.codexIsolation.saveErrorFallback);
    content.querySelector<HTMLButtonElement>("[data-codex-isolation-open-folder]")!.click();
    await flushMicrotasks();
    expect(content.textContent).toContain(messages.codexIsolation.openFolderFailed);
    expect(content.textContent).not.toContain(reason);
    dispose();
  });

  it("renders Shared -> Pending Restart -> Shared toggle flow and copies paths", async () => {
    const content = document.createElement("div");
    document.body.append(content);
    const scope = new RendererSettingsPageScope();
    let current = makeState();
    const client: CodexIsolationClient = {
      getCodexIsolationSettings: vi.fn(async () => current),
      setCodexIsolationSettings: vi.fn(async ({ enabled }) => {
        current = makeState({
          enabled,
          targetHome: enabled ? current.isolatedHome : current.defaultHome,
          restartRequired: enabled,
        });
        return current;
      }),
      openStorageFolder: vi.fn(async () => ({ opened: true, path: current.effectiveHome })),
    };

    const dispose = mountCodexIsolationControls(
      { content, signal: scope.signal },
      rendererSettingsMessages("zh-CN"),
      () => client,
    );
    await flushMicrotasks();

    const toggle = content.querySelector<HTMLInputElement>('[data-codex-isolation-toggle="true"]')!;
    const badge = content.querySelector<HTMLElement>('[data-codex-isolation-badge="true"]')!;
    const activePath = content.querySelector<HTMLElement>(
      '[data-codex-isolation-active-path="true"]',
    )!;
    const notice = content.querySelector<HTMLElement>('[data-codex-isolation-notice="true"]')!;

    expect(toggle.checked).toBe(false);
    expect(toggle.disabled).toBe(false);
    expect(badge.textContent).toBe("共享默认目录");
    expect(activePath.textContent).toBe("/Users/demo/.codex");
    expect(notice.hidden).toBe(true);

    // Enable isolation -> shows pending restart notice and target isolated directory.
    toggle.checked = true;
    toggle.dispatchEvent(new Event("change"));
    await flushMicrotasks();

    expect(client.setCodexIsolationSettings).toHaveBeenCalledWith({ enabled: true });
    expect(badge.textContent).toBe("重启后生效");
    expect(notice.hidden).toBe(false);
    expect(
      content.querySelector<HTMLElement>('[data-codex-isolation-target-path="true"]')?.textContent,
    ).toBe("/Users/demo/.codexhost/codex-isolated");

    // Disable back -> clears pending restart notice.
    toggle.checked = false;
    toggle.dispatchEvent(new Event("change"));
    await flushMicrotasks();

    expect(badge.textContent).toBe("共享默认目录");
    expect(notice.hidden).toBe(true);
    dispose();
  });

  it("renders Active Isolated and Overridden (CODEX_HOME env) states accurately", async () => {
    const content = document.createElement("div");
    document.body.append(content);
    const scope = new RendererSettingsPageScope();

    const isolatedState = makeState({
      enabled: true,
      source: "isolated",
      effectiveHome: "/Users/demo/.codexhost/codex-isolated",
      targetHome: "/Users/demo/.codexhost/codex-isolated",
      scopeKey: "0123456789abcdef0123456789abcdef",
      effectiveIsolated: true,
    });
    const disposeIso = mountCodexIsolationControls(
      { content, signal: scope.signal },
      rendererSettingsMessages("en"),
      () => ({ getCodexIsolationSettings: async () => isolatedState }),
    );
    await flushMicrotasks();

    expect(
      content.querySelector<HTMLElement>('[data-codex-isolation-badge="true"]')?.textContent,
    ).toBe("Isolated");
    expect(
      content.querySelector<HTMLInputElement>('[data-codex-isolation-toggle="true"]')?.checked,
    ).toBe(true);
    disposeIso();

    const envOverridden = makeState({
      enabled: true,
      source: "environment",
      effectiveHome: "/custom/codex",
      targetHome: "/custom/codex",
      scopeKey: "abcdef0123456789abcdef0123456789",
      overridden: true,
      effectiveIsolated: true,
    });
    const disposeEnv = mountCodexIsolationControls(
      { content, signal: scope.signal },
      rendererSettingsMessages("en"),
      () => ({ getCodexIsolationSettings: async () => envOverridden }),
    );
    await flushMicrotasks();

    const toggle = content.querySelector<HTMLInputElement>('[data-codex-isolation-toggle="true"]')!;
    expect(toggle.disabled).toBe(true);
    expect(
      content.querySelector<HTMLElement>('[data-codex-isolation-badge="true"]')?.textContent,
    ).toBe("Overridden by CODEX_HOME");
    expect(content.querySelector<HTMLElement>('[data-codex-isolation-notice="true"]')?.hidden).toBe(
      false,
    );
    disposeEnv();
  });
});

describe("usage statistics SWR cache codexHomeScope isolation", () => {
  const ISO_SCOPE = "0123456789abcdef0123456789abcdef";
  const baseKey: UsageStatisticsSwrKey = {
    hostId: "local",
    range: "30d",
    timeZone: "UTC",
    harness: "",
    model: "",
    project: "",
    date: null,
    includeSubagents: false,
  };

  it("separates persisted and in-memory snapshots by __CODEXHOST_CODEX_HOME_SCOPE__", () => {
    const g = globalThis as { __CODEXHOST_CODEX_HOME_SCOPE__?: unknown };
    g.__CODEXHOST_CODEX_HOME_SCOPE__ = "shared";
    writeUsageSwrSnapshot(document, baseKey, makeUsageResult(100), 1_000);
    expect(readUsageSwrSnapshot(document, baseKey, 1_500)?.result.totals.requests).toBe(100);
    const sharedViewKey = usageViewStorageKey();

    // Switching to isolated scope must NOT hydrate shared snapshot (neither memory nor localStorage).
    g.__CODEXHOST_CODEX_HOME_SCOPE__ = ISO_SCOPE;
    expect(usageViewStorageKey()).not.toBe(sharedViewKey);
    expect(usageViewStorageKey()).toContain(ISO_SCOPE);
    expect(readUsageSwrSnapshot(document, baseKey, 1_500)).toBeNull();

    writeUsageSwrSnapshot(document, baseKey, makeUsageResult(3), 2_000);
    expect(readUsageSwrSnapshot(document, baseKey, 2_500)?.result.totals.requests).toBe(3);

    // Switching back to shared scope still sees 100 without being overwritten by 3.
    g.__CODEXHOST_CODEX_HOME_SCOPE__ = "shared";
    expect(readUsageSwrSnapshot(document, baseKey, 2_500)?.result.totals.requests).toBe(100);

    // Unconfirmed scope (absent or "unknown") must NEVER hydrate or overwrite shared persisted cache.
    delete g.__CODEXHOST_CODEX_HOME_SCOPE__;
    const freshDoc = document.implementation.createHTMLDocument("unconfirmed");
    expect(readUsageSwrSnapshot(freshDoc, baseKey, 2_600)).toBeNull();
    writeUsageSwrSnapshot(freshDoc, baseKey, makeUsageResult(7), 2_700);

    g.__CODEXHOST_CODEX_HOME_SCOPE__ = "unknown";
    const unknownDoc = document.implementation.createHTMLDocument("unknown");
    expect(readUsageSwrSnapshot(unknownDoc, baseKey, 2_800)).toBeNull();
    writeUsageSwrSnapshot(unknownDoc, baseKey, makeUsageResult(9), 2_900);
    writeCachedHostPlugins(unknownDoc, "local", [{ id: "one", name: "First Host" }]);
    expect(readUsageSwrSnapshot(unknownDoc, baseKey, 3_000)?.result.totals.requests).toBe(9);
    syncCodexHomeScopeFromClient({});
    try {
      expect(readUsageSwrSnapshot(unknownDoc, baseKey, 3_000)).toBeNull();
      expect(readCachedHostPlugins(unknownDoc, "local")).toBeUndefined();
    } finally {
      syncCodexHomeScopeFromClient(null);
    }

    // Restoring confirmed shared scope proves original persisted shared snapshot (100) is intact.
    g.__CODEXHOST_CODEX_HOME_SCOPE__ = "shared";
    const verifyDoc = document.implementation.createHTMLDocument("shared-verify");
    expect(readUsageSwrSnapshot(verifyDoc, baseKey, 3_000)?.result.totals.requests).toBe(100);

    clearUsageStatisticsSwrCache(document);
  });
});
