// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import type { HarnessAuthStatus } from "@codexhost/shared-contracts";

import { createAgentGroupPreferenceStore } from "../../src/agent-group-preference.js";
import {
  connectionStatusTone,
  createConnectionRowView,
  type ConnectionListItem,
} from "../../src/settings/connection-row.js";
import {
  CODEXHOST_GITHUB_ISSUES_NEW_URL,
  createConnectionsSettingsPage,
  type RendererConnectionDiagnostics,
  type RendererConnectionSnapshot,
} from "../../src/settings/connections-page.js";
import { RendererSettingsPageScope } from "../../src/settings/core.js";
import { rendererSettingsMessages } from "../../src/settings/localization.js";

function makeItem(code: string, message: string): ConnectionListItem {
  return {
    key: "agent:kimi-code",
    name: "Kimi Code",
    availability: "unavailable",
    error: { code, message, retryable: false },
  };
}

function mountPage(
  snapshot: RendererConnectionSnapshot,
  options?: {
    locale?: "zh-CN" | "en";
    harnessAuth?: RendererConnectionDiagnostics["harnessAuth"];
    moreAgents?: string[];
  },
) {
  const root = document.createElement("div");
  document.body.replaceChildren(root);
  const scope = new RendererSettingsPageScope();
  const groupStore = createAgentGroupPreferenceStore(null);
  groupStore.setSyncStatus("ready");
  groupStore.setWriter((entries) => groupStore.replace(entries));
  if (options?.moreAgents?.length) {
    const entries = [
      ...(snapshot.hosts[0]?.codex ? [{ agent: "codex", section: "main" as const }] : []),
      ...(snapshot.hosts[0]?.agents ?? []).map((agent) => ({
        agent: agent.agent,
        section: options.moreAgents!.includes(agent.agent) ? ("more" as const) : ("main" as const),
      })),
    ];
    groupStore.replace(entries);
  }
  const refresh = vi.fn(async () => undefined);
  const diagnostics: RendererConnectionDiagnostics = {
    snapshot: () => snapshot,
    refresh,
    ...(options?.harnessAuth ? { harnessAuth: options.harnessAuth } : {}),
    subscribe: () => () => undefined,
  };
  const page = createConnectionsSettingsPage(
    rendererSettingsMessages(options?.locale ?? "zh-CN"),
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
    refresh,
    dispose() {
      scope.dispose();
      cleanup?.();
    },
  };
}

describe("createConnectionRowView guidance vs failure states", () => {
  it("uses guidance tone and non-red action labels for auth/config/credential states, and failed tone for real errors", () => {
    const messages = rendererSettingsMessages("zh-CN");
    const view = createConnectionRowView(document, messages, false);
    const select = () => undefined;

    view.update(makeItem("authenticationRequired", "Sign in required"), false, select, null);
    expect(
      view.element.querySelector<HTMLElement>(".settings-connection-row__status")?.dataset
        .connectionTone,
    ).toBe("guidance");
    expect(view.element.querySelector(".settings-connection-row__status")?.textContent).toBe(
      "未登录",
    );
    expect(view.element.querySelector(".settings-connection-guidance-action")?.textContent).toBe(
      "去登录",
    );
    expect(view.element.querySelector(".settings-connection-view-error")).toBeNull();

    view.update(makeItem("configurationRequired", "Provider missing"), false, select, null);
    expect(
      view.element.querySelector<HTMLElement>(".settings-connection-row__status")?.dataset
        .connectionTone,
    ).toBe("guidance");
    expect(view.element.querySelector(".settings-connection-row__status")?.textContent).toBe(
      "待配置",
    );
    expect(view.element.querySelector(".settings-connection-guidance-action")?.textContent).toBe(
      "去配置",
    );
    expect(view.element.querySelector(".settings-connection-view-error")).toBeNull();

    view.update(makeItem("credentialAccessRequired", "Keychain denied"), false, select, null);
    expect(
      view.element.querySelector<HTMLElement>(".settings-connection-row__status")?.dataset
        .connectionTone,
    ).toBe("guidance");
    expect(view.element.querySelector(".settings-connection-row__status")?.textContent).toBe(
      "待授权",
    );
    expect(view.element.querySelector(".settings-connection-guidance-action")?.textContent).toBe(
      "去授权",
    );
    expect(view.element.querySelector(".settings-connection-view-error")).toBeNull();

    view.update(makeItem("processExited", "exited with code 1"), false, select, null);
    expect(
      view.element.querySelector<HTMLElement>(".settings-connection-row__status")?.dataset
        .connectionTone,
    ).toBe("failed");
    expect(view.element.querySelector(".settings-connection-view-error")?.textContent).toBe(
      messages.connectionViewError,
    );
    expect(view.element.querySelector(".settings-connection-guidance-action")).toBeNull();

    const enMessages = rendererSettingsMessages("en");
    const enView = createConnectionRowView(document, enMessages, false);
    enView.update(makeItem("authenticationRequired", "Sign in required"), false, select, null);
    expect(enView.element.querySelector(".settings-connection-row__status")?.textContent).toBe(
      "Not signed in",
    );
    expect(enView.element.querySelector(".settings-connection-guidance-action")?.textContent).toBe(
      "Sign in",
    );
    expect(
      connectionStatusTone("error", {
        code: "authenticationRequired",
        message: "Sign in",
        retryable: false,
      }),
    ).toBe("guidance");
    expect(
      connectionStatusTone("error", {
        code: "transportUnavailable",
        message: "Socket closed",
        retryable: true,
      }),
    ).toBe("failed");
  });
});

describe("Connections inspector guidance vs real failure presentation", () => {
  it("renders inline auth panel without red error box, error log, or GitHub Issue link for guidance states", async () => {
    const harnessAuth = vi.fn(async (): Promise<HarnessAuthStatus> => ({
      harnessId: "grok" as never,
      mode: "single-slot",
      authenticated: false,
      accounts: [],
      methods: [{ id: "oauth", label: "OAuth", primitive: "browser-oauth" }],
    }));
    const mounted = mountPage(
      {
        adapter: { state: "ready", reason: "ready", modelUpdates: 0, hook: "request-bridge" },
        hosts: [
          {
            hostId: "local",
            active: true,
            agents: [
              {
                agent: "grok",
                plugin: { id: "grok", name: "Grok Bot", version: "1.0.0" },
                availability: "unavailable",
                error: {
                  code: "authenticationRequired",
                  message: "Please sign in to Grok",
                  retryable: false,
                },
              },
            ],
          },
        ],
      },
      { harnessAuth },
    );
    try {
      mounted.root.querySelector<HTMLElement>('[data-connection-item="grok"]')?.click();
      await vi.waitFor(() => {
        expect(mounted.root.querySelector('[data-harness-auth-panel="grok"]')).not.toBeNull();
      });
      const inspector = mounted.root.querySelector(".settings-connection-inspector")!;
      expect(
        inspector.querySelector<HTMLElement>(".settings-connection-row__status")?.dataset
          .connectionTone,
      ).toBe("guidance");
      expect(inspector.querySelector(".settings-connection-error-summary")).toBeNull();
      expect(inspector.querySelector(".settings-connection-stderr")).toBeNull();
      expect(inspector.querySelector(`a[href="${CODEXHOST_GITHUB_ISSUES_NEW_URL}"]`)).toBeNull();
    } finally {
      mounted.dispose();
    }
  });

  it("keeps actionable configuration note visible alongside the auth panel for configurationRequired", async () => {
    const harnessAuth = vi.fn(async (): Promise<HarnessAuthStatus> => ({
      harnessId: "zcode" as never,
      mode: "external-app",
      authenticated: true,
      activeAccountId: "acct-1",
      accounts: [{ accountId: "acct-1", label: "ZCode User", isActive: true }],
      methods: [{ id: "zcode-desktop", label: "Open ZCode", primitive: "external-app-handoff" }],
    }));
    const reason = "ZCode is signed in, but the account has no active plan or personal provider.";
    const mounted = mountPage(
      {
        adapter: { state: "ready", reason: "ready", modelUpdates: 0, hook: "request-bridge" },
        hosts: [
          {
            hostId: "local",
            active: true,
            agents: [
              {
                agent: "zcode",
                plugin: { id: "zcode", name: "ZCode", version: "1.0.0" },
                availability: "unavailable",
                error: {
                  code: "configurationRequired",
                  message: reason,
                  retryable: true,
                },
              },
            ],
          },
        ],
      },
      { harnessAuth },
    );
    try {
      mounted.root.querySelector<HTMLElement>('[data-connection-item="zcode"]')?.click();
      await vi.waitFor(() => {
        expect(mounted.root.querySelector('[data-harness-auth-panel="zcode"]')).not.toBeNull();
      });
      const inspector = mounted.root.querySelector(".settings-connection-inspector")!;
      expect(inspector.querySelector(".settings-connection-guidance-note")?.textContent).toBe(
        reason,
      );
      expect(inspector.querySelector(".settings-connection-error-summary")).toBeNull();
      expect(inspector.querySelector(`a[href="${CODEXHOST_GITHUB_ISSUES_NEW_URL}"]`)).toBeNull();
    } finally {
      mounted.dispose();
    }
  });

  it("renders calm guidance card with recheck and collapsed diagnostics when no inline auth panel is available or auth returns -32078", async () => {
    const harnessAuth = vi.fn(async () => {
      throw Object.assign(new Error("Unsupported"), { code: -32078 });
    });
    const mounted = mountPage(
      {
        adapter: { state: "ready", reason: "ready", modelUpdates: 0, hook: "request-bridge" },
        hosts: [
          {
            hostId: "local",
            active: true,
            agents: [
              {
                agent: "kimi-code",
                plugin: { id: "kimi-code", name: "Kimi Code", version: "1.0.0" },
                availability: "unavailable",
                error: {
                  code: "configurationRequired",
                  message: "Missing API key",
                  retryable: false,
                },
              },
            ],
          },
        ],
      },
      { harnessAuth },
    );
    try {
      mounted.root.querySelector<HTMLElement>('[data-connection-item="kimi-code"]')?.click();
      await vi.waitFor(() => {
        expect(mounted.root.querySelector(".settings-connection-guidance-card")).not.toBeNull();
      });
      const inspector = mounted.root.querySelector(".settings-connection-inspector")!;
      expect(inspector.querySelector(".settings-connection-error-summary")).toBeNull();
      expect(inspector.querySelector(`a[href="${CODEXHOST_GITHUB_ISSUES_NEW_URL}"]`)).toBeNull();
      const details = inspector.querySelector<HTMLDetailsElement>(
        ".settings-connection-guidance-details",
      );
      expect(details).not.toBeNull();
      expect(details?.open).toBe(false);
      const recheck = inspector.querySelector<HTMLButtonElement>(
        '[data-connection-action="recheck-guidance"]',
      );
      expect(recheck).not.toBeNull();
      recheck?.click();
      expect(mounted.refresh).toHaveBeenCalled();
    } finally {
      mounted.dispose();
    }
  });

  it("keeps red error summary, error log, and GitHub Issue link for true failures", () => {
    const mounted = mountPage({
      adapter: { state: "ready", reason: "ready", modelUpdates: 0, hook: "request-bridge" },
      hosts: [
        {
          hostId: "local",
          active: true,
          agents: [
            {
              agent: "pi",
              plugin: { id: "pi", name: "Pi", version: "1.0.0" },
              availability: "error",
              error: {
                code: "transportUnavailable",
                message: "Broker exited unexpectedly",
                retryable: true,
              },
            },
          ],
        },
      ],
    });
    try {
      const inspector = mounted.root.querySelector(".settings-connection-inspector")!;
      expect(
        inspector.querySelector<HTMLElement>(".settings-connection-row__status")?.dataset
          .connectionTone,
      ).toBe("failed");
      expect(inspector.querySelector(".settings-connection-error-summary")).not.toBeNull();
      expect(inspector.querySelector(".settings-connection-stderr")?.textContent).toContain(
        "transportUnavailable",
      );
      expect(
        inspector.querySelector(`a[href="${CODEXHOST_GITHUB_ISSUES_NEW_URL}"]`),
      ).not.toBeNull();
    } finally {
      mounted.dispose();
    }
  });

  it("does not hijack initial focus or force-expand More for guidance-only Agents", () => {
    const mounted = mountPage(
      {
        adapter: { state: "ready", reason: "ready", modelUpdates: 0, hook: "request-bridge" },
        hosts: [
          {
            hostId: "local",
            active: true,
            agents: [
              {
                agent: "claude-code",
                plugin: { id: "claude-code", name: "Claude Code", version: "1.0.0" },
                availability: "ready",
                error: null,
              },
              {
                agent: "grok",
                plugin: { id: "grok", name: "Grok Bot", version: "1.0.0" },
                availability: "unavailable",
                error: {
                  code: "authenticationRequired",
                  message: "Sign in",
                  retryable: false,
                },
              },
              {
                agent: "kimi-code",
                plugin: { id: "kimi-code", name: "Kimi Code", version: "1.0.0" },
                availability: "unavailable",
                error: {
                  code: "configurationRequired",
                  message: "Configure",
                  retryable: false,
                },
              },
            ],
          },
        ],
      },
      { moreAgents: ["kimi-code"] },
    );
    try {
      const claudeRow = mounted.root.querySelector<HTMLElement>(
        '[data-connection-item="claude-code"]',
      );
      const grokRow = mounted.root.querySelector<HTMLElement>('[data-connection-item="grok"]');
      const moreZone = mounted.root.querySelector<HTMLElement>(".settings-connection-group-more");
      expect(claudeRow?.dataset.connectionSelected).toBe("true");
      expect(grokRow?.dataset.connectionSelected).toBe("false");
      expect(moreZone?.hidden).toBe(true);
    } finally {
      mounted.dispose();
    }
  });

  it("renders Codex authenticationRequired with guidance tone and calm card instead of red error box", () => {
    const mounted = mountPage({
      adapter: { state: "ready", reason: "ready", modelUpdates: 0, hook: "request-bridge" },
      hosts: [
        {
          hostId: "local",
          active: true,
          codex: {
            availability: "error",
            status: {
              status: "authenticationRequired",
              source: "cli",
              installChannel: "npm",
              executablePath: "/usr/local/bin/codex",
              version: "0.170.0",
              minimumVersion: "0.161.0",
              rejectedCandidate: null,
              running: false,
              errorMessage: null,
            },
            error: {
              code: "authenticationRequired",
              message: "Run codex login",
              retryable: false,
            },
          },
          agents: [],
        },
      ],
    });
    try {
      const codexRow = mounted.root.querySelector<HTMLElement>('[data-connection-item="codex"]');
      expect(
        codexRow?.querySelector<HTMLElement>(".settings-connection-row__status")?.dataset
          .connectionTone,
      ).toBe("guidance");
      expect(codexRow?.querySelector(".settings-connection-guidance-action")?.textContent).toBe(
        "去登录",
      );
      codexRow?.click();
      const inspector = mounted.root.querySelector(".settings-connection-inspector")!;
      expect(
        inspector.querySelector<HTMLElement>(".settings-connection-row__status")?.dataset
          .connectionTone,
      ).toBe("guidance");
      expect(inspector.querySelector(".settings-connection-error-summary")).toBeNull();
      expect(inspector.querySelector(".settings-connection-guidance-card")).not.toBeNull();
      expect(inspector.textContent).toContain("codex login");
    } finally {
      mounted.dispose();
    }
  });
});
