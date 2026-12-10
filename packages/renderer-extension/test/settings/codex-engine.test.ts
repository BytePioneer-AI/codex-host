// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import type {
  CodexInstallationState,
  CodexStatusResult,
  HarnessInstallationState,
} from "@codexhost/shared-contracts";
import { createConsoleConnectionDiagnostics } from "../../src/console/connection-diagnostics.js";
import type { RendererModelClient } from "../../src/renderer-model-client.js";
import { RendererMethodUnavailableError } from "../../src/renderer-request-sender.js";
import { createAgentGroupPreferenceStore } from "../../src/agent-group-preference.js";
import {
  createConnectionsSettingsPage,
  type RendererConnectionCodexSnapshot,
  type RendererConnectionDiagnostics,
  type RendererConnectionSnapshot,
} from "../../src/settings/connections-page.js";
import { RendererSettingsPageScope } from "../../src/settings/core.js";
import {
  createRendererSettingsIcon,
  isRendererSettingsIconName,
} from "../../src/settings/icons.js";
import { rendererSettingsMessages } from "../../src/settings/localization.js";

function mountConnectionsPage(
  diagnostics: RendererConnectionDiagnostics,
  locale: "en" | "zh-CN" = "zh-CN",
) {
  const root = document.createElement("div");
  document.body.replaceChildren(root);
  const scope = new RendererSettingsPageScope();
  const groupStore = createAgentGroupPreferenceStore();
  const page = createConnectionsSettingsPage(
    rendererSettingsMessages(locale),
    () => diagnostics,
    groupStore,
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

function makeDiagnostics(options: {
  codex: RendererConnectionCodexSnapshot;
  codexInstallation?: RendererConnectionDiagnostics["codexInstallation"];
  refreshCodex?: RendererConnectionDiagnostics["refreshCodex"];
  externalInstallation?: RendererConnectionDiagnostics["installation"];
}) {
  let currentCodex = options.codex;
  const listeners = new Set<() => void>();
  const publish = () => {
    for (const listener of [...listeners]) listener();
  };
  const diagnostics: RendererConnectionDiagnostics = {
    snapshot(): RendererConnectionSnapshot {
      return {
        adapter: { state: "ready", reason: "ready", modelUpdates: 0, hook: "request-bridge" },
        hosts: [
          {
            hostId: "local",
            active: true,
            codex: currentCodex,
            agents: [
              {
                agent: "pi",
                plugin: { id: "pi", name: "Pi", version: "1.0.0" },
                availability: "ready",
                error: null,
              },
            ],
          },
        ],
      };
    },
    async refresh() {
      publish();
    },
    ...(options.refreshCodex ? { refreshCodex: options.refreshCodex } : {}),
    ...(options.codexInstallation
      ? {
          codexInstallation: async (hostId, action, confirmedVersion) => {
            const state = await options.codexInstallation!(hostId, action, confirmedVersion);
            currentCodex = {
              availability:
                state.status.status === "ready"
                  ? "ready"
                  : state.status.status === "notInstalled"
                    ? "notInstalled"
                    : "error",
              status: state.status,
              error:
                state.status.status === "ready" || state.status.status === "notInstalled"
                  ? null
                  : {
                      code:
                        state.status.status === "authenticationRequired"
                          ? "authenticationRequired"
                          : "unavailable",
                      message: state.status.errorMessage ?? "Error",
                      retryable: true,
                    },
            };
            publish();
            return state;
          },
        }
      : {}),
    ...(options.externalInstallation ? { installation: options.externalInstallation } : {}),
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  return diagnostics;
}

describe("Settings → Agents pinned Codex engine row and inspector", () => {
  it("pins Codex at the top outside Main/More drag sorting and includes npm CLI updates in Update all", async () => {
    const cliStatus: CodexStatusResult = {
      status: "ready",
      source: "cli",
      installChannel: "npm",
      executablePath: "/usr/local/bin/codex",
      version: "0.165.0",
      minimumVersion: "0.161.0",
      rejectedCandidate: null,
      running: true,
      hasActiveWork: false,
      errorMessage: null,
    };
    const updatedStatus: CodexStatusResult = { ...cliStatus, version: "0.172.0" };
    const codexInstallation = vi.fn(
      async (
        _hostId: string,
        action: "check" | "install" | "update",
      ): Promise<CodexInstallationState> => {
        if (action === "update") {
          return {
            currentVersion: "0.172.0",
            latestVersion: "0.172.0",
            updateAvailable: false,
            canInstall: false,
            canUpdate: true,
            source: "cli",
            installChannel: "npm",
            status: updatedStatus,
            reasonCode: "ok",
          };
        }
        return {
          currentVersion: "0.165.0",
          latestVersion: "0.172.0",
          updateAvailable: true,
          canInstall: false,
          canUpdate: true,
          source: "cli",
          installChannel: "npm",
          status: cliStatus,
        };
      },
    );
    const externalInstallation = vi.fn(async (): Promise<HarnessInstallationState> => ({
      currentVersion: "1.0.0",
      latestVersion: "1.0.0",
      updateAvailable: false,
      canUpdate: true,
    }));

    const diagnostics = makeDiagnostics({
      codex: { availability: "ready", status: cliStatus, error: null },
      codexInstallation,
      externalInstallation,
    });
    const mounted = mountConnectionsPage(diagnostics, "zh-CN");
    try {
      const rows = [...mounted.root.querySelectorAll<HTMLElement>("[data-connection-item]")];
      expect(rows.map((row) => row.dataset.connectionItem)).toEqual([
        "codex",
        "renderer-adapter",
        "pi",
      ]);
      // Pinned Codex row must NOT be draggable or have Main/More controls.
      expect(rows[0]?.draggable).toBe(false);
      expect(rows[0]?.querySelector(".settings-connection-row__handle")).toBeNull();
      expect(rows[0]?.querySelector(".settings-connection-row__group-toggle")).toBeNull();
      expect(isRendererSettingsIconName("pin")).toBe(true);
      expect(isRendererSettingsIconName("pin-filled")).toBe(true);
      expect(createRendererSettingsIcon("pin", 15).querySelectorAll("path").length).toBeGreaterThan(
        0,
      );
      expect(
        createRendererSettingsIcon("pin-filled", 15).querySelector('path[fill="currentColor"]'),
      ).not.toBeNull();
      expect(
        rows[2]?.querySelector(
          '.settings-connection-row__group-toggle[aria-pressed="true"] svg[data-settings-icon="pin-filled"]',
        ),
      ).not.toBeNull();

      // Wait for version check to enable Update all (1) for npm Codex CLI.
      await vi.waitFor(() => {
        const updateAll = mounted.root.querySelector<HTMLButtonElement>(
          '[data-connection-action="update-all"]',
        );
        expect(updateAll?.disabled).toBe(false);
        expect(updateAll?.textContent).toContain("(1)");
      });

      // Inspector shows source, path, and versions.
      expect(mounted.root.textContent).toContain("Codex CLI (npm)");
      expect(mounted.root.textContent).toContain("/usr/local/bin/codex");
      expect(mounted.root.textContent).toContain("0.165.0");
      expect(mounted.root.textContent).toContain("0.172.0");

      // Clicking Update all updates Codex CLI.
      const updateAll = mounted.root.querySelector<HTMLButtonElement>(
        '[data-connection-action="update-all"]',
      );
      updateAll?.click();
      await vi.waitFor(() => {
        expect(codexInstallation).toHaveBeenCalledWith("local", "update", undefined);
      });
    } finally {
      mounted.dispose();
    }
  });

  it("disables npm update and excludes Desktop bundled Codex from Update all", async () => {
    const desktopStatus: CodexStatusResult = {
      status: "ready",
      source: "desktop",
      installChannel: "desktop",
      executablePath: "/Applications/Codex.app/Contents/Resources/codex",
      version: "0.165.0",
      minimumVersion: "0.161.0",
      rejectedCandidate: null,
      running: true,
      errorMessage: null,
    };
    const diagnostics = makeDiagnostics({
      codex: { availability: "ready", status: desktopStatus, error: null },
      codexInstallation: async () => ({
        currentVersion: "0.165.0",
        latestVersion: "0.175.0",
        updateAvailable: true,
        canInstall: false,
        canUpdate: false,
        source: "desktop",
        installChannel: "desktop",
        status: desktopStatus,
        reasonCode: "desktopBundled",
      }),
    });
    const mounted = mountConnectionsPage(diagnostics, "zh-CN");
    try {
      await vi.waitFor(() => {
        expect(mounted.root.textContent).toContain("随 Codex Desktop 更新");
      });
      expect(mounted.root.textContent).toContain("Codex Desktop 内置");
      const updateAll = mounted.root.querySelector<HTMLButtonElement>(
        '[data-connection-action="update-all"]',
      );
      expect(updateAll?.disabled).toBe(true);
      expect(
        mounted.root.querySelector(
          '[data-harness-version="codex"] [data-harness-version-action="update"]',
        ),
      ).toBeNull();
    } finally {
      mounted.dispose();
    }
  });

  it("renders install controls & manual commands when notInstalled and transitions to ready after install", async () => {
    const notInstalledStatus: CodexStatusResult = {
      status: "notInstalled",
      source: "none",
      installChannel: "none",
      executablePath: null,
      version: null,
      minimumVersion: "0.161.0",
      rejectedCandidate: null,
      running: false,
      errorMessage: null,
    };
    const installedStatus: CodexStatusResult = {
      status: "ready",
      source: "cli",
      installChannel: "npm",
      executablePath: "/usr/local/bin/codex",
      version: "0.172.0",
      minimumVersion: "0.161.0",
      rejectedCandidate: null,
      running: true,
      errorMessage: null,
    };
    let installed = false;
    const codexInstallation = vi.fn(
      async (
        _hostId: string,
        action: "check" | "install" | "update",
      ): Promise<CodexInstallationState> => {
        if (action === "install") {
          installed = true;
          return {
            currentVersion: "0.172.0",
            latestVersion: "0.172.0",
            updateAvailable: false,
            canInstall: false,
            canUpdate: true,
            source: "cli",
            installChannel: "npm",
            status: installedStatus,
            reasonCode: "ok",
          };
        }
        if (installed) {
          return {
            currentVersion: "0.172.0",
            latestVersion: "0.172.0",
            updateAvailable: false,
            canInstall: false,
            canUpdate: true,
            source: "cli",
            installChannel: "npm",
            status: installedStatus,
          };
        }
        return {
          currentVersion: null,
          latestVersion: "0.172.0",
          updateAvailable: false,
          canInstall: true,
          canUpdate: false,
          source: "none",
          installChannel: "none",
          status: notInstalledStatus,
        };
      },
    );

    const diagnostics = makeDiagnostics({
      codex: { availability: "notInstalled", status: notInstalledStatus, error: null },
      codexInstallation,
    });
    const mounted = mountConnectionsPage(diagnostics, "zh-CN");
    try {
      await vi.waitFor(() => {
        expect(mounted.root.querySelector('[data-codex-action="install"]')).not.toBeNull();
      });
      expect(mounted.root.textContent).toContain("npm install -g @openai/codex");
      expect(mounted.root.textContent).toContain("brew install --cask codex");

      const installButton = mounted.root.querySelector<HTMLButtonElement>(
        '[data-codex-action="install"]',
      );
      installButton?.click();
      await vi.waitFor(() => {
        expect(codexInstallation).toHaveBeenCalledWith("local", "install", undefined);
        expect(mounted.root.textContent).toContain("Codex CLI (npm)");
        expect(mounted.root.textContent).toContain("/usr/local/bin/codex");
      });
    } finally {
      mounted.dispose();
    }
  });

  it("renders outdated (<0.161.0) diagnosis and Homebrew manual upgrade instructions", async () => {
    const outdatedBrewStatus: CodexStatusResult = {
      status: "outdated",
      source: "cli",
      installChannel: "homebrew",
      executablePath: null,
      version: "0.150.0",
      minimumVersion: "0.161.0",
      rejectedCandidate: {
        executablePath: "/opt/homebrew/bin/codex",
        version: "0.150.0",
        reason: "outdated",
      },
      running: false,
      errorMessage: null,
    };
    const diagnostics = makeDiagnostics({
      codex: {
        availability: "error",
        status: outdatedBrewStatus,
        error: { code: "unavailable", message: "too old", retryable: false },
      },
      codexInstallation: async () => ({
        currentVersion: "0.150.0",
        latestVersion: "0.172.0",
        updateAvailable: true,
        canInstall: false,
        canUpdate: false,
        source: "cli",
        installChannel: "homebrew",
        status: outdatedBrewStatus,
        reasonCode: "manualChannel",
      }),
    });
    const mounted = mountConnectionsPage(diagnostics, "zh-CN");
    try {
      await vi.waitFor(() => {
        expect(mounted.root.textContent).toContain("brew upgrade --cask codex");
      });
      expect(mounted.root.textContent).toContain("Codex CLI 版本过低");
      expect(mounted.root.textContent).toContain("/opt/homebrew/bin/codex");
      expect(mounted.root.textContent).toContain("0.150.0");
      expect(mounted.root.textContent).toContain("0.161.0");
      const updateAll = mounted.root.querySelector<HTMLButtonElement>(
        '[data-connection-action="update-all"]',
      );
      expect(updateAll?.disabled).toBe(true);
    } finally {
      mounted.dispose();
    }
  });

  it("gracefully downgrades to read-only harness/inspect when remote Host lacks codexhost/codex/status", async () => {
    const inspectHarness = vi.fn(async ({ harnessId }: { harnessId: string }) => {
      if (harnessId === "codex") return { status: "ready" as const };
      return { status: "ready" as const };
    });
    const diagnostics = createConsoleConnectionDiagnostics({
      listHarnessPlugins: async () => ({ plugins: [{ id: "pi", name: "Pi", version: "1" }] }),
      inspectCodexStatus: async () => {
        throw new RendererMethodUnavailableError("codexhost/codex/status", { code: -32601 });
      },
      inspectHarness: inspectHarness as never,
    } as RendererModelClient);

    diagnostics.snapshot();
    await vi.waitFor(() => {
      expect(diagnostics.snapshot().hosts[0]?.codex?.availability).toBe("ready");
    });
    expect(diagnostics.snapshot().hosts[0]?.codex).toMatchObject({
      availability: "ready",
      status: null,
      legacyFallback: true,
    });
    expect(inspectHarness).toHaveBeenCalledWith(
      { harnessId: "codex", refresh: false, purpose: "availability" },
      { priority: "background" },
    );
  });
});
