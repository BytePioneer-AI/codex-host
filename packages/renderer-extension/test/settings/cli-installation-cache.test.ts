// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import type {
  CodexInstallationState,
  CodexStatusResult,
  HarnessInstallationState,
} from "@codexhost/shared-contracts";
import { createAgentGroupPreferenceStore } from "../../src/agent-group-preference.js";
import {
  CLI_INSTALLATION_CACHE_TTL_MS,
  createCliInstallationCache,
  type CliInstallationCache,
} from "../../src/settings/cli-installation-cache.js";
import {
  createConnectionsSettingsPage,
  type RendererConnectionCodexSnapshot,
  type RendererConnectionDiagnostics,
  type RendererConnectionSnapshot,
} from "../../src/settings/connections-page.js";
import { RendererSettingsPageScope } from "../../src/settings/core.js";
import { rendererSettingsMessages } from "../../src/settings/localization.js";

function codexStatus(version = "0.165.0"): CodexStatusResult {
  return {
    status: "ready",
    source: "cli",
    installChannel: "npm",
    executablePath: "/usr/local/bin/codex",
    version,
    minimumVersion: "0.161.0",
    rejectedCandidate: null,
    running: true,
    hasActiveWork: false,
    errorMessage: null,
  };
}

function mountConnectionsPage(diagnostics: RendererConnectionDiagnostics) {
  const root = document.createElement("div");
  document.body.replaceChildren(root);
  const scope = new RendererSettingsPageScope();
  const groupStore = createAgentGroupPreferenceStore();
  const page = createConnectionsSettingsPage(
    rendererSettingsMessages("zh-CN"),
    () => diagnostics,
    () => groupStore,
  );
  const cleanup = page.mount({
    content: root,
    signal: scope.signal,
    runLatest: (operation, handlers) => scope.runLatest(operation, handlers),
  });
  return {
    root,
    dispose() {
      scope.dispose();
      cleanup?.();
    },
  };
}

function createDiagnosticsFixture(options: {
  agents: readonly { id: string; name: string }[];
  codex?: RendererConnectionCodexSnapshot;
  installationCache?: CliInstallationCache;
  installation?: RendererConnectionDiagnostics["installation"];
  codexInstallation?: RendererConnectionDiagnostics["codexInstallation"];
  refresh?: RendererConnectionDiagnostics["refresh"];
  refreshCodex?: RendererConnectionDiagnostics["refreshCodex"];
}): RendererConnectionDiagnostics {
  const listeners = new Set<() => void>();
  const publish = () => {
    for (const listener of [...listeners]) listener();
  };
  return {
    snapshot(): RendererConnectionSnapshot {
      return {
        adapter: { state: "ready", reason: "ready", modelUpdates: 0, hook: "request-bridge" },
        hosts: [
          {
            hostId: "local",
            active: true,
            ...(options.codex ? { codex: options.codex } : {}),
            agents: options.agents.map(({ id, name }) => ({
              agent: id,
              plugin: { id, name, version: "1.0.0" },
              availability: "ready" as const,
              error: null,
            })),
          },
        ],
      };
    },
    refresh: options.refresh ?? (async () => publish()),
    ...(options.refreshCodex ? { refreshCodex: options.refreshCodex } : {}),
    ...(options.installation ? { installation: options.installation } : {}),
    ...(options.codexInstallation ? { codexInstallation: options.codexInstallation } : {}),
    ...(options.installationCache ? { installationCache: options.installationCache } : {}),
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

describe("Settings → Agents & Engines CLI update cache reuse", () => {
  it("immediately renders cached Harness and Codex updates without issuing redundant check RPCs", async () => {
    const cache = createCliInstallationCache();
    cache.setHarness(
      "claude-code",
      {
        currentVersion: "2.1.337",
        latestVersion: "2.1.339",
        updateAvailable: true,
        canUpdate: true,
      },
      { pluginName: "Claude Code" },
    );
    cache.setHarness(
      "grok",
      {
        currentVersion: "1.0.104",
        latestVersion: "1.0.106",
        updateAvailable: true,
        canUpdate: true,
      },
      { pluginName: "Grok" },
    );
    cache.setCodex({
      currentVersion: "0.165.0",
      latestVersion: "0.172.0",
      updateAvailable: true,
      canInstall: false,
      canUpdate: true,
      source: "cli",
      installChannel: "npm",
      status: codexStatus("0.165.0"),
    });

    const installation = vi.fn(async (): Promise<HarnessInstallationState> => {
      throw new Error("should not call harness installation check when cached");
    });
    const codexInstallation = vi.fn(async (): Promise<CodexInstallationState> => {
      throw new Error("should not call codex installation check when cached");
    });

    const diagnostics = createDiagnosticsFixture({
      agents: [
        { id: "claude-code", name: "Claude Code" },
        { id: "grok", name: "Grok" },
      ],
      codex: { availability: "ready", status: codexStatus("0.165.0"), error: null },
      installationCache: cache,
      installation,
      codexInstallation,
    });

    const mounted = mountConnectionsPage(diagnostics);
    try {
      const updateAll = mounted.root.querySelector<HTMLButtonElement>(
        '[data-connection-action="update-all"]',
      );
      expect(updateAll?.disabled).toBe(false);
      expect(updateAll?.textContent).toContain("全部更新 (3)");

      const badges = mounted.root.querySelectorAll(".settings-connection-version-available");
      expect(badges).toHaveLength(3);
      expect(mounted.root.textContent).toContain("0.165.0");
      expect(mounted.root.textContent).toContain("0.172.0");
      expect(mounted.root.textContent).not.toContain("正在检查版本");

      // Let any rAF/setTimeout timers flush to verify zero redundant check RPCs were scheduled.
      await new Promise((resolve) => setTimeout(resolve, 40));
      expect(installation).not.toHaveBeenCalled();
      expect(codexInstallation).not.toHaveBeenCalled();
    } finally {
      mounted.dispose();
    }
  });

  it("fetches only uncached agents and populates the shared cache for the sidebar", async () => {
    const cache = createCliInstallationCache();
    const cacheListener = vi.fn();
    cache.subscribe(cacheListener);
    cache.setHarness(
      "claude-code",
      {
        currentVersion: "2.1.337",
        latestVersion: "2.1.339",
        updateAvailable: true,
        canUpdate: true,
      },
      { pluginName: "Claude Code" },
    );
    cacheListener.mockClear();

    const installation = vi.fn(
      async (_host: string, agent: string): Promise<HarnessInstallationState> => ({
        currentVersion: "1.0.0",
        latestVersion: agent === "grok" ? "1.1.0" : "1.0.0",
        updateAvailable: agent === "grok",
        canUpdate: true,
      }),
    );

    const diagnostics = createDiagnosticsFixture({
      agents: [
        { id: "claude-code", name: "Claude Code" },
        { id: "grok", name: "Grok" },
      ],
      installationCache: cache,
      installation,
    });

    const mounted = mountConnectionsPage(diagnostics);
    try {
      // Cached agent is already counted synchronously on mount.
      const updateAll = mounted.root.querySelector<HTMLButtonElement>(
        '[data-connection-action="update-all"]',
      );
      expect(updateAll?.textContent).toContain("全部更新 (1)");

      await vi.waitFor(() => {
        expect(updateAll?.textContent).toContain("全部更新 (2)");
      });
      // Only the uncached agent triggered a check RPC.
      expect(installation).toHaveBeenCalledTimes(1);
      expect(installation).toHaveBeenCalledWith("local", "grok", "check");
      expect(cache.getHarness("grok")).toMatchObject({
        pluginName: "Grok",
        state: { currentVersion: "1.0.0", latestVersion: "1.1.0", updateAvailable: true },
      });
      expect(cacheListener).toHaveBeenCalled();
    } finally {
      mounted.dispose();
    }
  });

  it("reuses in-session cache across Settings reopens without external cache, and refreshes after TTL", async () => {
    vi.useFakeTimers();
    try {
      const installation = vi.fn(async (): Promise<HarnessInstallationState> => ({
        currentVersion: "1.0.0",
        latestVersion: "1.2.0",
        updateAvailable: true,
        canUpdate: true,
      }));
      const diagnostics = createDiagnosticsFixture({
        agents: [{ id: "pi", name: "Pi" }],
        installation,
      });

      const first = mountConnectionsPage(diagnostics);
      await vi.advanceTimersByTimeAsync(50);
      expect(installation).toHaveBeenCalledTimes(1);
      expect(
        first.root.querySelector<HTMLButtonElement>('[data-connection-action="update-all"]')
          ?.textContent,
      ).toContain("全部更新 (1)");
      first.dispose();

      // Reopen within TTL: immediately renders cached update and issues no check RPC.
      const second = mountConnectionsPage(diagnostics);
      expect(
        second.root.querySelector<HTMLButtonElement>('[data-connection-action="update-all"]')
          ?.textContent,
      ).toContain("全部更新 (1)");
      await vi.advanceTimersByTimeAsync(50);
      expect(installation).toHaveBeenCalledTimes(1);
      second.dispose();

      // Advance past TTL: reopening triggers a fresh check.
      vi.advanceTimersByTime(CLI_INSTALLATION_CACHE_TTL_MS + 1_000);
      const third = mountConnectionsPage(diagnostics);
      await vi.advanceTimersByTimeAsync(50);
      expect(installation).toHaveBeenCalledTimes(2);
      third.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("invalidates cache and refreshes versions on manual diagnose refresh and syncs updates back to cache", async () => {
    const cache = createCliInstallationCache();
    cache.setHarness(
      "pi",
      {
        currentVersion: "1.0.0",
        latestVersion: "1.1.0",
        updateAvailable: true,
        canUpdate: true,
      },
      { pluginName: "Pi" },
    );
    cache.setCodex({
      currentVersion: "0.165.0",
      latestVersion: "0.172.0",
      updateAvailable: true,
      canInstall: false,
      canUpdate: true,
      source: "cli",
      installChannel: "npm",
      status: codexStatus("0.165.0"),
    });

    const installation = vi.fn(
      async (_host: string, _agent: string, action: string): Promise<HarnessInstallationState> => {
        if (action === "update") {
          return {
            currentVersion: "1.1.0",
            latestVersion: "1.1.0",
            updateAvailable: false,
            canUpdate: true,
          };
        }
        return {
          currentVersion: "1.0.0",
          latestVersion: "1.2.0",
          updateAvailable: true,
          canUpdate: true,
        };
      },
    );
    const codexInstallation = vi.fn(
      async (_host: string, action: string): Promise<CodexInstallationState> => {
        if (action === "update") {
          return {
            currentVersion: "0.173.0",
            latestVersion: "0.173.0",
            updateAvailable: false,
            canInstall: false,
            canUpdate: true,
            source: "cli",
            installChannel: "npm",
            status: codexStatus("0.173.0"),
            reasonCode: "ok",
          };
        }
        return {
          currentVersion: "0.165.0",
          latestVersion: "0.173.0",
          updateAvailable: true,
          canInstall: false,
          canUpdate: true,
          source: "cli",
          installChannel: "npm",
          status: codexStatus("0.165.0"),
        };
      },
    );

    const refresh = vi.fn(async () => undefined);
    const diagnostics = createDiagnosticsFixture({
      agents: [{ id: "pi", name: "Pi" }],
      codex: { availability: "ready", status: codexStatus("0.165.0"), error: null },
      installationCache: cache,
      installation,
      codexInstallation,
      refresh,
    });

    const mounted = mountConnectionsPage(diagnostics);
    try {
      expect(installation).not.toHaveBeenCalled();
      expect(codexInstallation).not.toHaveBeenCalled();

      // Explicit manual diagnose refresh bypasses cache and checks both Harness and Codex.
      const refreshButton = mounted.root.querySelector<HTMLButtonElement>(
        '[data-connection-action="refresh"]',
      );
      refreshButton?.click();
      await vi.waitFor(() => {
        expect(installation).toHaveBeenCalledWith("local", "pi", "check");
        expect(codexInstallation).toHaveBeenCalledWith("local", "check");
      });
      expect(cache.getHarness("pi")?.state.latestVersion).toBe("1.2.0");
      expect(cache.getCodex()?.state.latestVersion).toBe("0.173.0");

      // Completing batch update writes fresh up-to-date states into cache so sidebar count clears.
      const updatesNotified = vi.fn();
      cache.subscribe(updatesNotified);
      const updateAll = mounted.root.querySelector<HTMLButtonElement>(
        '[data-connection-action="update-all"]',
      );
      updateAll?.click();
      await vi.waitFor(() => {
        expect(cache.getHarness("pi")?.state.updateAvailable).toBe(false);
        expect(cache.getCodex()?.state.updateAvailable).toBe(false);
      });
      expect(updatesNotified).toHaveBeenCalled();
    } finally {
      mounted.dispose();
    }
  });

  it("recovers invalidated in-flight Harness and Codex checks on another Host across remount and host switch", async () => {
    function deferred<T>() {
      let resolve!: (value: T) => void;
      const promise = new Promise<T>((res) => {
        resolve = res;
      });
      return { promise, resolve };
    }

    const staleLocalHarness1 = deferred<HarnessInstallationState>();
    const staleLocalCodex1 = deferred<CodexInstallationState>();
    const staleLocalHarness2 = deferred<HarnessInstallationState>();
    const staleLocalCodex2 = deferred<CodexInstallationState>();
    let localHarnessCalls = 0;
    let localCodexCalls = 0;

    const installation = vi.fn((host: string): Promise<HarnessInstallationState> => {
      if (host === "local") {
        localHarnessCalls += 1;
        if (localHarnessCalls === 1) return staleLocalHarness1.promise;
        if (localHarnessCalls === 2) return staleLocalHarness2.promise;
        return Promise.resolve({
          currentVersion: "1.0.0",
          latestVersion: `1.${localHarnessCalls}.0`,
          updateAvailable: true,
          canUpdate: true,
        });
      }
      return Promise.resolve({
        currentVersion: "2.0.0",
        latestVersion: "2.0.0",
        updateAvailable: false,
        canUpdate: true,
      });
    });
    const codexInstallation = vi.fn((host: string): Promise<CodexInstallationState> => {
      if (host === "local") {
        localCodexCalls += 1;
        if (localCodexCalls === 1) return staleLocalCodex1.promise;
        if (localCodexCalls === 2) return staleLocalCodex2.promise;
        return Promise.resolve({
          currentVersion: "0.165.0",
          latestVersion: `0.17${localCodexCalls}.0`,
          updateAvailable: true,
          canInstall: false,
          canUpdate: true,
          source: "cli",
          installChannel: "npm",
          status: codexStatus("0.165.0"),
        });
      }
      return Promise.resolve({
        currentVersion: "0.170.0",
        latestVersion: "0.170.0",
        updateAvailable: false,
        canInstall: false,
        canUpdate: true,
        source: "cli",
        installChannel: "npm",
        status: codexStatus("0.170.0"),
      });
    });

    const listeners = new Set<() => void>();
    const diagnostics: RendererConnectionDiagnostics = {
      snapshot(): RendererConnectionSnapshot {
        return {
          adapter: { state: "ready", reason: "ready", modelUpdates: 0, hook: "request-bridge" },
          hosts: [
            {
              hostId: "local",
              active: true,
              codex: { availability: "ready", status: codexStatus("0.165.0"), error: null },
              agents: [
                {
                  agent: "pi",
                  plugin: { id: "pi", name: "Pi", version: "1.0.0" },
                  availability: "ready",
                  error: null,
                },
              ],
            },
            {
              hostId: "remote-b",
              active: false,
              codex: { availability: "ready", status: codexStatus("0.170.0"), error: null },
              agents: [
                {
                  agent: "pi",
                  plugin: { id: "pi", name: "Pi", version: "2.0.0" },
                  availability: "ready",
                  error: null,
                },
              ],
            },
          ],
        };
      },
      refresh: vi.fn(async () => undefined),
      installation,
      codexInstallation,
      subscribe(listener) {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    };

    // Part 1: remount recovery after an in-flight check on another Host is invalidated by Refresh.
    const first = mountConnectionsPage(diagnostics);
    try {
      await vi.waitFor(() => {
        expect(localHarnessCalls).toBe(1);
        expect(localCodexCalls).toBe(1);
      });

      first.root.querySelector<HTMLButtonElement>('[data-connection-host-tab="remote-b"]')?.click();
      first.root.querySelector<HTMLButtonElement>('[data-connection-action="refresh"]')?.click();
      await vi.waitFor(() => {
        expect(installation).toHaveBeenCalledWith("remote-b", "pi", "check");
        expect(codexInstallation).toHaveBeenCalledWith("remote-b", "check");
      });

      staleLocalHarness1.resolve({
        currentVersion: "1.0.0",
        latestVersion: "1.0.1",
        updateAvailable: true,
        canUpdate: true,
      });
      staleLocalCodex1.resolve({
        currentVersion: "0.165.0",
        latestVersion: "0.171.0",
        updateAvailable: true,
        canInstall: false,
        canUpdate: true,
        source: "cli",
        installChannel: "npm",
        status: codexStatus("0.165.0"),
      });
      await Promise.resolve();
      await Promise.resolve();
    } finally {
      first.dispose();
    }

    // Part 2: reopening Settings starts fresh checks on local (#2), then invalidates #2 while
    // pending and verifies switching back to local within the same mount recovers (#3).
    const second = mountConnectionsPage(diagnostics);
    try {
      await vi.waitFor(() => {
        expect(localHarnessCalls).toBe(2);
        expect(localCodexCalls).toBe(2);
      });

      second.root
        .querySelector<HTMLButtonElement>('[data-connection-host-tab="remote-b"]')
        ?.click();
      second.root.querySelector<HTMLButtonElement>('[data-connection-action="refresh"]')?.click();
      await vi.waitFor(() => {
        expect(diagnostics.refresh).toHaveBeenCalledTimes(2);
      });

      staleLocalHarness2.resolve({
        currentVersion: "1.0.0",
        latestVersion: "1.0.2",
        updateAvailable: true,
        canUpdate: true,
      });
      staleLocalCodex2.resolve({
        currentVersion: "0.165.0",
        latestVersion: "0.172.0",
        updateAvailable: true,
        canInstall: false,
        canUpdate: true,
        source: "cli",
        installChannel: "npm",
        status: codexStatus("0.165.0"),
      });
      await Promise.resolve();
      await Promise.resolve();

      second.root.querySelector<HTMLButtonElement>('[data-connection-host-tab="local"]')?.click();
      await vi.waitFor(() => {
        expect(localHarnessCalls).toBe(3);
        expect(localCodexCalls).toBe(3);
      });
      await vi.waitFor(() => {
        expect(
          second.root.querySelector<HTMLButtonElement>('[data-connection-action="update-all"]')
            ?.textContent,
        ).toContain("全部更新 (2)");
      });
      expect(second.root.textContent).not.toContain("正在检查版本");
    } finally {
      second.dispose();
    }
  });
});
