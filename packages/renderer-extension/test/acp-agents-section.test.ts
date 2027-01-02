// @vitest-environment jsdom
import { afterEach, describe, expect, test, vi } from "vitest";
import {
  FEATURED_ACP_REGISTRY_AGENTS,
  customAcpHarnessIdSchema,
  featuredAcpRegistryAgentById,
  type AcpRegistryAgentSummary,
  type AcpRegistryInstallConfirmation,
  type AcpRegistryInstallTask,
  type AcpRegistryListResult,
  type CustomAcpAgentConfig,
  type CustomAcpAgentsListResult,
} from "@codexhost/shared-contracts";
import type { RendererAcpAgentsClient } from "../src/acp-registry-client.js";
import { createAcpAgentsSection } from "../src/settings/acp-agents-section.js";
import {
  createConnectionsSettingsPage,
  requestConnectionsPageFocus,
  type RendererConnectionDiagnostics,
} from "../src/settings/connections-page.js";
import { RendererSettingsPageScope } from "../src/settings/core.js";
import { rendererSettingsMessages } from "../src/settings/localization.js";

const SOURCE_URL = "https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json";
const SAMPLE_SHA256 = "a".repeat(64);
const TASK_ID = "11111111-2222-4333-8444-555555555555";

function flushMicrotasks(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function makeConfirmation(
  overrides: Partial<AcpRegistryInstallConfirmation> = {},
): AcpRegistryInstallConfirmation {
  return {
    sourceUrl: SOURCE_URL,
    agentId: "gemini",
    version: "1.2.3",
    distributionKind: "binary",
    platform: "darwin-aarch64",
    targetSpec: "https://downloads.example.com/gemini-1.2.3.tar.gz",
    command: "bin/gemini",
    sha256: SAMPLE_SHA256,
    ...overrides,
  };
}

function makeRegistryCatalog(
  agents: AcpRegistryAgentSummary[],
  writable = true,
): AcpRegistryListResult {
  return {
    writable,
    sourceUrl: SOURCE_URL,
    fetchedAt: "2026-12-31T00:00:00.000Z",
    agents,
  };
}

function makeDefaultAgents(): AcpRegistryAgentSummary[] {
  const geminiConfirmation = makeConfirmation();
  const qwenConfirmation = makeConfirmation({
    agentId: "qwen-code",
    version: "2.1.0",
    distributionKind: "npx",
    platform: undefined,
    targetSpec: "@qwen/acp@2.1.0",
    command: "qwen-acp",
    sha256: undefined,
  });
  return [
    {
      id: "gemini",
      harnessId: customAcpHarnessIdSchema.parse("acp.gemini"),
      name: "Gemini CLI",
      version: "1.2.3",
      description: "Official Gemini ACP coding agent",
      website: "https://ai.google.dev",
      repository: "https://github.com/google-gemini/gemini-cli",
      updateAvailable: false,
      resolution: {
        supported: true,
        kind: "binary",
        platform: "darwin-aarch64",
        targetSpec: geminiConfirmation.targetSpec,
        command: geminiConfirmation.command,
        canAutoInstall: true,
        confirmation: geminiConfirmation,
      },
    },
    {
      id: "qwen-code",
      harnessId: customAcpHarnessIdSchema.parse("acp.qwen-code"),
      name: "Qwen Code",
      version: "2.1.0",
      description: "Qwen ACP agent",
      installedVersion: "2.0.0",
      updateAvailable: true,
      resolution: {
        supported: true,
        kind: "npx",
        targetSpec: qwenConfirmation.targetSpec,
        command: qwenConfirmation.command,
        canAutoInstall: true,
        confirmation: qwenConfirmation,
      },
    },
    {
      id: "unsigned-agent",
      harnessId: customAcpHarnessIdSchema.parse("acp.unsigned-agent"),
      name: "Unsigned Agent",
      version: "0.9.0",
      description: "Missing digest archive",
      website: "https://unsigned.example.com",
      updateAvailable: false,
      resolution: {
        supported: true,
        kind: "binary",
        platform: "darwin-aarch64",
        canAutoInstall: false,
        blockedReason: "missingSha256",
      },
    },
    {
      id: "linux-only",
      harnessId: customAcpHarnessIdSchema.parse("acp.linux-only"),
      name: "Linux Only",
      version: "0.5.0",
      updateAvailable: false,
      resolution: {
        supported: false,
        canAutoInstall: false,
        blockedReason: "unsupportedPlatform",
      },
    },
  ];
}

function makeCustomAgent(overrides: Partial<CustomAcpAgentConfig> = {}): CustomAcpAgentConfig {
  return {
    id: customAcpHarnessIdSchema.parse("acp.demo"),
    name: "Demo ACP",
    command: "/usr/local/bin/demo-acp",
    args: ["--stdio"],
    enabled: true,
    ...overrides,
  };
}

function createMockClient(
  overrides: Partial<{
    catalog: AcpRegistryListResult;
    customList: CustomAcpAgentsListResult;
    startInstall: RendererAcpAgentsClient["startInstall"];
    getInstallStatus: RendererAcpAgentsClient["getInstallStatus"];
    uninstallRegistry: RendererAcpAgentsClient["uninstallRegistry"];
    upsertCustomAgent: RendererAcpAgentsClient["upsertCustomAgent"];
    removeCustomAgent: RendererAcpAgentsClient["removeCustomAgent"];
  }> = {},
) {
  let catalog = overrides.catalog ?? makeRegistryCatalog(makeDefaultAgents(), true);
  let customList = overrides.customList ?? { writable: true, agents: [makeCustomAgent()] };

  const client = {
    listRegistry: vi.fn(async () => catalog),
    startInstall: vi.fn(
      overrides.startInstall ??
        (async (): Promise<AcpRegistryInstallTask> => ({
          taskId: TASK_ID,
          status: "running",
        })),
    ),
    getInstallStatus: vi.fn(
      overrides.getInstallStatus ??
        (async (): Promise<AcpRegistryInstallTask> => ({
          taskId: TASK_ID,
          status: "succeeded",
          result: {
            harnessId: customAcpHarnessIdSchema.parse("acp.gemini"),
            record: {
              schemaVersion: 1,
              sourceUrl: SOURCE_URL,
              agentId: "gemini",
              harnessId: customAcpHarnessIdSchema.parse("acp.gemini"),
              name: "Gemini CLI",
              version: "1.2.3",
              distributionKind: "binary",
              platform: "darwin-aarch64",
              targetSpec: "https://downloads.example.com/gemini-1.2.3.tar.gz",
              installPath: "/tmp/acp/gemini/1.2.3",
              command: "/tmp/acp/gemini/1.2.3/bin/gemini",
              sha256: SAMPLE_SHA256,
              installedAt: "2026-12-31T00:00:00.000Z",
            },
            agent: {
              id: customAcpHarnessIdSchema.parse("acp.gemini"),
              name: "Gemini CLI",
              command: "/tmp/acp/gemini/1.2.3/bin/gemini",
              args: [],
              enabled: true,
            },
            restartRequired: true,
          },
        })),
    ),
    uninstallRegistry: vi.fn(
      overrides.uninstallRegistry ??
        (async () => ({
          harnessId: customAcpHarnessIdSchema.parse("acp.qwen-code"),
          removedConfig: true,
          removedFiles: true,
          restartRequired: true,
        })),
    ),
    listCustomAgents: vi.fn(async () => customList),
    upsertCustomAgent: vi.fn(
      overrides.upsertCustomAgent ??
        (async ({ agent }) => {
          const exists = customList.agents.some((item) => item.id === agent.id);
          customList = {
            ...customList,
            agents: exists
              ? customList.agents.map((item) => (item.id === agent.id ? agent : item))
              : [...customList.agents, agent],
          };
          return { agent, restartRequired: true };
        }),
    ),
    removeCustomAgent: vi.fn(
      overrides.removeCustomAgent ??
        (async ({ id }) => {
          customList = {
            ...customList,
            agents: customList.agents.filter((item) => item.id !== id),
          };
          return { removed: true, restartRequired: false };
        }),
    ),
    setCatalog(next: AcpRegistryListResult) {
      catalog = next;
    },
    setCustomList(next: CustomAcpAgentsListResult) {
      customList = next;
    },
  };

  return client;
}

afterEach(() => {
  vi.useRealTimers();
  document.body.replaceChildren();
});

describe("createAcpAgentsSection", () => {
  test("lists official registry agents, filters with CJK-safe search and filter pills, and refreshes", async () => {
    const container = document.createElement("div");
    document.body.append(container);
    const controller = new AbortController();
    const client = createMockClient();
    const onMutated = vi.fn();

    const section = createAcpAgentsSection({
      document,
      container,
      messages: rendererSettingsMessages("zh-CN"),
      signal: controller.signal,
      getClient: () => client,
      onMutated,
      pollIntervalMs: 10,
    });
    container.append(section.headerButton, section.summaryElement);
    section.setHost("local");
    await flushMicrotasks();

    expect(section.headerButton.hidden).toBe(false);
    expect(section.summaryElement.hidden).toBe(false);
    expect(
      section.summaryElement.querySelector('[data-acp-summary-status="true"]')?.textContent,
    ).toContain("已配置 1 个 · 官方市场已安装 1 个");

    section.headerButton.click();
    await flushMicrotasks();

    const dialog = container.querySelector<HTMLElement>('[data-acp-agents-dialog="true"]');
    expect(dialog).not.toBeNull();
    expect(dialog?.getAttribute("role")).toBe("dialog");
    expect(dialog?.getAttribute("aria-modal")).toBe("true");
    expect(dialog?.querySelectorAll("[data-acp-registry-agent]").length).toBe(4);

    // Filter pill: Installed (1)
    const installedFilter = dialog?.querySelector<HTMLButtonElement>(
      '[data-acp-registry-filter="installed"]',
    );
    expect(installedFilter?.textContent).toContain("1");
    installedFilter?.click();
    expect(dialog?.querySelectorAll("[data-acp-registry-agent]").length).toBe(1);
    expect(dialog?.querySelector('[data-acp-registry-agent="qwen-code"]')).not.toBeNull();

    // Filter pill: Auto-installable (2)
    dialog?.querySelector<HTMLButtonElement>('[data-acp-registry-filter="autoInstall"]')?.click();
    expect(dialog?.querySelectorAll("[data-acp-registry-agent]").length).toBe(2);

    // Back to All + CJK IME composition safety
    dialog?.querySelector<HTMLButtonElement>('[data-acp-registry-filter="all"]')?.click();
    const search = dialog?.querySelector<HTMLInputElement>('[data-acp-registry-search="true"]');
    expect(search).not.toBeNull();
    search!.dispatchEvent(new Event("compositionstart"));
    search!.value = "gemini";
    search!.dispatchEvent(new Event("input"));
    // Still 4 while composing
    expect(dialog?.querySelectorAll("[data-acp-registry-agent]").length).toBe(4);
    search!.dispatchEvent(new Event("compositionend"));
    expect(dialog?.querySelectorAll("[data-acp-registry-agent]").length).toBe(1);
    expect(dialog?.querySelector('[data-acp-registry-agent="gemini"]')).not.toBeNull();

    // Refresh button calls listRegistry({ refresh: true })
    dialog?.querySelector<HTMLButtonElement>('[data-acp-registry-refresh="true"]')?.click();
    await flushMicrotasks();
    expect(client.listRegistry).toHaveBeenCalledWith({ refresh: true }, expect.any(AbortSignal));

    controller.abort();
  });

  test("shows confirmation snapshot, polls install status every 600ms, notifies restartRequired, and calls onMutated", async () => {
    vi.useFakeTimers();
    const container = document.createElement("div");
    document.body.append(container);
    const controller = new AbortController();
    let pollCalls = 0;
    const client = createMockClient({
      getInstallStatus: async () => {
        pollCalls += 1;
        if (pollCalls < 2) {
          return { taskId: TASK_ID, status: "running" };
        }
        return {
          taskId: TASK_ID,
          status: "succeeded",
          result: {
            harnessId: customAcpHarnessIdSchema.parse("acp.gemini"),
            record: {
              schemaVersion: 1,
              sourceUrl: SOURCE_URL,
              agentId: "gemini",
              harnessId: customAcpHarnessIdSchema.parse("acp.gemini"),
              name: "Gemini CLI",
              version: "1.2.3",
              distributionKind: "binary",
              platform: "darwin-aarch64",
              targetSpec: "https://downloads.example.com/gemini-1.2.3.tar.gz",
              installPath: "/tmp/acp/gemini/1.2.3",
              command: "/tmp/acp/gemini/1.2.3/bin/gemini",
              sha256: SAMPLE_SHA256,
              installedAt: "2026-12-31T00:00:00.000Z",
            },
            agent: {
              id: customAcpHarnessIdSchema.parse("acp.gemini"),
              name: "Gemini CLI",
              command: "/tmp/acp/gemini/1.2.3/bin/gemini",
              args: [],
              enabled: true,
            },
            restartRequired: true,
          },
        };
      },
    });
    const onMutated = vi.fn();

    const section = createAcpAgentsSection({
      document,
      container,
      messages: rendererSettingsMessages("en"),
      signal: controller.signal,
      getClient: () => client,
      onMutated,
    });
    section.setHost("local");
    await vi.runAllTimersAsync();

    section.open("registry");
    await vi.runAllTimersAsync();

    const dialog = container.querySelector<HTMLElement>('[data-acp-agents-dialog="true"]')!;
    dialog.querySelector<HTMLButtonElement>('[data-acp-install-agent="gemini"]')?.click();

    // Verify exact confirmation snapshot fields
    const snapshot = dialog.querySelector('[data-acp-install-snapshot="true"]');
    expect(snapshot).not.toBeNull();
    expect(snapshot?.querySelector('[data-acp-snapshot-field="agentId"]')?.textContent).toBe(
      "gemini",
    );
    expect(snapshot?.querySelector('[data-acp-snapshot-field="version"]')?.textContent).toBe(
      "1.2.3",
    );
    expect(snapshot?.querySelector('[data-acp-snapshot-field="platform"]')?.textContent).toBe(
      "darwin-aarch64",
    );
    expect(
      snapshot?.querySelector('[data-acp-snapshot-field="distributionKind"]')?.textContent,
    ).toBe("binary");
    expect(snapshot?.querySelector('[data-acp-snapshot-field="targetSpec"]')?.textContent).toBe(
      "https://downloads.example.com/gemini-1.2.3.tar.gz",
    );
    expect(snapshot?.querySelector('[data-acp-snapshot-field="command"]')?.textContent).toBe(
      "bin/gemini",
    );
    expect(snapshot?.querySelector('[data-acp-snapshot-field="sha256"]')?.textContent).toBe(
      SAMPLE_SHA256,
    );

    // Confirm install and advance fake timers for two 600ms polls
    dialog.querySelector<HTMLButtonElement>('[data-acp-confirm-install="true"]')?.click();
    await vi.advanceTimersByTimeAsync(600);
    expect(pollCalls).toBe(1);
    await vi.advanceTimersByTimeAsync(600);
    expect(pollCalls).toBe(2);

    expect(client.startInstall).toHaveBeenCalledTimes(1);
    expect(client.getInstallStatus).toHaveBeenCalledWith(
      { taskId: TASK_ID },
      expect.any(AbortSignal),
    );
    expect(onMutated).toHaveBeenCalledWith("local");

    const notice = dialog.querySelector('[data-acp-dialog-notice="warning"]');
    expect(notice?.textContent).toContain("Restart the Host");

    controller.abort();
  });

  test("renders missingSha256 blocked state with custom ACP handoff and handles uninstall confirmation", async () => {
    const container = document.createElement("div");
    document.body.append(container);
    const controller = new AbortController();
    const client = createMockClient();
    const onMutated = vi.fn();

    const section = createAcpAgentsSection({
      document,
      container,
      messages: rendererSettingsMessages("zh-CN"),
      signal: controller.signal,
      getClient: () => client,
      onMutated,
      pollIntervalMs: 10,
    });
    section.setHost("local");
    section.open("registry");
    await flushMicrotasks();

    const dialog = container.querySelector<HTMLElement>('[data-acp-agents-dialog="true"]')!;
    const blockedRow = dialog.querySelector('[data-acp-registry-agent="unsigned-agent"]');
    expect(
      blockedRow?.querySelector('[data-acp-blocked-reason="missingSha256"]')?.textContent,
    ).toContain("SHA-256");
    expect(blockedRow?.querySelector('[data-acp-install-agent="unsigned-agent"]')).toBeNull();

    // Two-step uninstall confirmation on installed agent
    dialog.querySelector<HTMLButtonElement>('[data-acp-uninstall-agent="qwen-code"]')?.click();
    expect(client.uninstallRegistry).not.toHaveBeenCalled();
    dialog.querySelector<HTMLButtonElement>('[data-acp-confirm-uninstall="qwen-code"]')?.click();
    await flushMicrotasks();

    expect(client.uninstallRegistry).toHaveBeenCalledWith(
      { agentId: "qwen-code" },
      expect.any(AbortSignal),
    );
    expect(onMutated).toHaveBeenCalledWith("local");

    // Fallback handoff button switches to Custom ACP tab with prefilled form
    dialog.querySelector<HTMLButtonElement>('[data-acp-fallback-custom="unsigned-agent"]')?.click();
    await flushMicrotasks();

    const form = dialog.querySelector('[data-acp-custom-form="add"]');
    expect(form).not.toBeNull();
    expect(form?.querySelector<HTMLInputElement>('[data-acp-form-input="name"]')?.value).toBe(
      "Unsigned Agent",
    );
    expect(form?.querySelector<HTMLInputElement>('[data-acp-form-input="id"]')?.value).toBe(
      "acp.unsigned-agent",
    );

    controller.abort();
  });

  test("manages custom ACP agents: validation, create, toggle, edit, and delete", async () => {
    const container = document.createElement("div");
    document.body.append(container);
    const controller = new AbortController();
    const client = createMockClient();
    const onMutated = vi.fn();

    const section = createAcpAgentsSection({
      document,
      container,
      messages: rendererSettingsMessages("en"),
      signal: controller.signal,
      getClient: () => client,
      onMutated,
    });
    section.setHost("local");
    section.open("custom");
    await flushMicrotasks();

    const dialog = container.querySelector<HTMLElement>('[data-acp-agents-dialog="true"]')!;
    expect(dialog.querySelector('[data-acp-custom-agent="acp.demo"]')).not.toBeNull();

    // Toggle enabled switch
    const toggle = dialog.querySelector<HTMLInputElement>('[data-acp-toggle-agent="acp.demo"]')!;
    toggle.checked = false;
    toggle.dispatchEvent(new Event("change"));
    await flushMicrotasks();
    expect(client.upsertCustomAgent).toHaveBeenCalledWith({
      agent: expect.objectContaining({ id: "acp.demo", enabled: false }),
    });
    expect(onMutated).toHaveBeenCalledTimes(1);

    // Open Add form and test validation errors (missing fields + forbidden env var)
    dialog.querySelector<HTMLButtonElement>('[data-acp-add-custom="true"]')?.click();
    const addForm = dialog.querySelector<HTMLFormElement>('[data-acp-custom-form="add"]')!;
    const nameInput = addForm.querySelector<HTMLInputElement>('[data-acp-form-input="name"]')!;
    const idInput = addForm.querySelector<HTMLInputElement>('[data-acp-form-input="id"]')!;
    const commandInput = addForm.querySelector<HTMLInputElement>(
      '[data-acp-form-input="command"]',
    )!;
    const argsInput = addForm.querySelector<HTMLTextAreaElement>('[data-acp-form-input="args"]')!;
    const envInput = addForm.querySelector<HTMLTextAreaElement>('[data-acp-form-input="env"]')!;

    envInput.value = "LD_PRELOAD=/tmp/bad.so";
    addForm.dispatchEvent(new Event("submit", { cancelable: true }));
    expect(client.upsertCustomAgent).toHaveBeenCalledTimes(1);
    expect(addForm.querySelector('[data-acp-field-error="name"]')?.hidden).toBe(false);
    expect(addForm.querySelector('[data-acp-field-error="command"]')?.hidden).toBe(false);
    expect(addForm.querySelector('[data-acp-field-error="env"]')?.hidden).toBe(false);

    // Fill valid values; ID auto-generates from name
    nameInput.value = "My Local Bot";
    nameInput.dispatchEvent(new Event("input"));
    expect(idInput.value).toBe("acp.my-local-bot");
    commandInput.value = "/opt/bin/local-bot";
    argsInput.value = "--stdio\n--fast";
    envInput.value = "API_TOKEN=secret123";
    addForm.dispatchEvent(new Event("submit", { cancelable: true }));
    await flushMicrotasks();

    expect(client.upsertCustomAgent).toHaveBeenLastCalledWith(
      {
        mode: "create",
        agent: {
          id: "acp.my-local-bot",
          name: "My Local Bot",
          command: "/opt/bin/local-bot",
          args: ["--stdio", "--fast"],
          env: { API_TOKEN: "secret123" },
          enabled: true,
        },
      },
      expect.any(AbortSignal),
    );
    expect(onMutated).toHaveBeenCalledTimes(2);

    // Edit existing agent: ID is read-only
    dialog.querySelector<HTMLButtonElement>('[data-acp-edit-agent="acp.my-local-bot"]')?.click();
    const editForm = dialog.querySelector<HTMLFormElement>('[data-acp-custom-form="edit"]')!;
    const editIdInput = editForm.querySelector<HTMLInputElement>('[data-acp-form-input="id"]')!;
    expect(editIdInput.readOnly).toBe(true);
    const editNameInput = editForm.querySelector<HTMLInputElement>('[data-acp-form-input="name"]')!;
    editNameInput.value = "My Renamed Bot";
    editForm.dispatchEvent(new Event("submit", { cancelable: true }));
    await flushMicrotasks();
    expect(client.upsertCustomAgent).toHaveBeenLastCalledWith(
      {
        mode: "update",
        agent: expect.objectContaining({
          id: "acp.my-local-bot",
          name: "My Renamed Bot",
        }),
      },
      expect.any(AbortSignal),
    );

    // Delete with two-step confirmation
    dialog.querySelector<HTMLButtonElement>('[data-acp-delete-agent="acp.my-local-bot"]')?.click();
    expect(client.removeCustomAgent).not.toHaveBeenCalled();
    dialog
      .querySelector<HTMLButtonElement>('[data-acp-confirm-delete="acp.my-local-bot"]')
      ?.click();
    await flushMicrotasks();
    expect(client.removeCustomAgent).toHaveBeenCalledWith(
      { id: "acp.my-local-bot" },
      expect.any(AbortSignal),
    );
    expect(onMutated).toHaveBeenCalledTimes(4);

    controller.abort();
  });

  test("disables mutating controls in read-only mode and supports Escape sub-view back-navigation", async () => {
    const container = document.createElement("div");
    document.body.append(container);
    const controller = new AbortController();
    const client = createMockClient({
      catalog: makeRegistryCatalog(makeDefaultAgents(), false),
      customList: { writable: false, agents: [makeCustomAgent()] },
    });

    const section = createAcpAgentsSection({
      document,
      container,
      messages: rendererSettingsMessages("en"),
      signal: controller.signal,
      getClient: () => client,
      onMutated: vi.fn(),
    });
    section.setHost("local");
    section.open("registry");
    await flushMicrotasks();

    const dialog = container.querySelector<HTMLElement>('[data-acp-agents-dialog="true"]')!;
    expect(
      dialog.querySelector<HTMLButtonElement>('[data-acp-install-agent="gemini"]')?.disabled,
    ).toBe(true);
    expect(
      dialog.querySelector<HTMLButtonElement>('[data-acp-uninstall-agent="qwen-code"]')?.disabled,
    ).toBe(true);

    // Esc closes dialog when at top level
    dialog.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(section.isOpen()).toBe(false);

    controller.abort();
  });

  test("wires Connections page host switching and triggers diagnostics.refresh after ACP mutations", async () => {
    const content = document.createElement("div");
    document.body.append(content);
    const scope = new RendererSettingsPageScope();
    const localClient = createMockClient();
    const refreshMock = vi.fn(async () => undefined);

    const diagnostics: RendererConnectionDiagnostics = {
      snapshot: () => ({
        adapter: { state: "ready", version: "1.0.0", detail: null },
        hosts: [
          { hostId: "local", active: true, agents: [] },
          { hostId: "ssh:remote", active: false, agents: [] },
        ],
      }),
      refresh: refreshMock,
      subscribe: () => () => {},
    };

    const page = createConnectionsSettingsPage(
      rendererSettingsMessages("en"),
      () => diagnostics,
      undefined,
      () => null,
      (hostId) => (hostId === "local" ? localClient : null),
    );
    const cleanup = page.mount({
      content,
      signal: scope.signal,
      runLatest: scope.runLatest.bind(scope),
    });
    await flushMicrotasks();

    const headerBtn = content.querySelector<HTMLButtonElement>(
      '[data-connection-action="acp-agents"]',
    );
    const summaryStrip = content.querySelector<HTMLElement>('[data-acp-summary-strip="true"]');
    expect(headerBtn?.hidden).toBe(false);
    expect(summaryStrip?.hidden).toBe(false);

    // Switch to remote host without ACP client -> controls hide
    content.querySelector<HTMLButtonElement>('[data-connection-host-tab="ssh:remote"]')?.click();
    expect(headerBtn?.hidden).toBe(true);
    expect(summaryStrip?.hidden).toBe(true);

    // Switch back to local host -> controls reappear and mutation refreshes diagnostics("local")
    content.querySelector<HTMLButtonElement>('[data-connection-host-tab="local"]')?.click();
    expect(headerBtn?.hidden).toBe(false);
    content.querySelector<HTMLButtonElement>('[data-acp-open-custom="true"]')?.click();
    await flushMicrotasks();

    const dialog = content.querySelector<HTMLElement>('[data-acp-agents-dialog="true"]')!;
    dialog.querySelector<HTMLButtonElement>('[data-acp-delete-agent="acp.demo"]')?.click();
    dialog.querySelector<HTMLButtonElement>('[data-acp-confirm-delete="acp.demo"]')?.click();
    await flushMicrotasks();

    expect(refreshMock).toHaveBeenCalledWith("local");

    cleanup?.();
    scope.dispose();
  });

  test("renders featured ACP agents with official vector logos, excludes installed/loaded ones, and opens install confirmation directly", async () => {
    const container = document.createElement("div");
    document.body.append(container);
    const controller = new AbortController();

    let resolveRegistry: ((value: AcpRegistryListResult) => void) | null = null;
    const gooseConfirmation = makeConfirmation({
      agentId: "goose",
      version: "1.5.0",
      targetSpec: "https://downloads.example.com/goose-1.5.0.tar.gz",
      command: "bin/goose",
    });
    const catalogWithGoose = makeRegistryCatalog([
      ...makeDefaultAgents(),
      {
        id: "goose",
        harnessId: customAcpHarnessIdSchema.parse("acp.goose"),
        name: "goose",
        version: "1.5.0",
        installedVersion: "1.5.0",
        updateAvailable: false,
        resolution: {
          supported: true,
          kind: "binary",
          platform: "darwin-aarch64",
          targetSpec: gooseConfirmation.targetSpec,
          command: gooseConfirmation.command,
          canAutoInstall: true,
          confirmation: gooseConfirmation,
        },
      },
    ]);

    const client = createMockClient({ catalog: catalogWithGoose });
    const section = createAcpAgentsSection({
      document,
      container,
      messages: rendererSettingsMessages("zh-CN"),
      signal: controller.signal,
      getClient: () => client,
      onMutated: vi.fn(),
      pollIntervalMs: 10,
    });
    container.append(section.headerButton, section.summaryElement);
    section.setHost("local");
    // Host already has acp.cline loaded; registry summary also reports goose as installed.
    section.setLoadedHarnessIds(["acp.cline"]);
    await flushMicrotasks();

    const featuredRows = section.summaryElement.querySelectorAll("[data-acp-featured-agent]");
    expect(featuredRows.length).toBe(FEATURED_ACP_REGISTRY_AGENTS.length - 2);
    expect(section.summaryElement.querySelector('[data-acp-featured-agent="cline"]')).toBeNull();
    expect(section.summaryElement.querySelector('[data-acp-featured-agent="goose"]')).toBeNull();

    const geminiRow = section.summaryElement.querySelector<HTMLElement>(
      '[data-acp-featured-agent="gemini"]',
    );
    expect(geminiRow).not.toBeNull();
    const geminiSvg = geminiRow?.querySelector<SVGSVGElement>(
      '[data-acp-featured-icon="gemini"] svg',
    );
    expect(geminiSvg?.getAttribute("viewBox")).toBe(
      featuredAcpRegistryAgentById("gemini")?.iconStyle.vector?.viewBox,
    );
    expect(geminiSvg?.querySelectorAll("path").length).toBeGreaterThan(0);
    expect(geminiRow?.querySelector('[data-acp-featured-badge="true"]')?.textContent).toBe("ACP");
    expect(
      section.summaryElement.querySelector('[data-acp-open-registry="true"]')?.textContent,
    ).toContain("(5)");

    // Delay the dialog's registry fetch to verify loading state transitions into confirmation snapshot
    client.listRegistry.mockImplementationOnce(
      () =>
        new Promise<AcpRegistryListResult>((resolve) => {
          resolveRegistry = resolve;
        }),
    );

    geminiRow?.querySelector<HTMLButtonElement>('[data-acp-featured-install="gemini"]')?.click();
    const dialog = container.querySelector<HTMLElement>('[data-acp-agents-dialog="true"]');
    expect(dialog).not.toBeNull();
    expect(dialog?.querySelector('[data-acp-target-install-loading="gemini"]')).not.toBeNull();

    resolveRegistry!(catalogWithGoose);
    await flushMicrotasks();

    const snapshot = dialog?.querySelector('[data-acp-install-snapshot="true"]');
    expect(snapshot).not.toBeNull();
    expect(snapshot?.querySelector('[data-acp-snapshot-field="agentId"]')?.textContent).toBe(
      "gemini",
    );
    expect(snapshot?.querySelector('[data-acp-snapshot-field="version"]')?.textContent).toBe(
      "1.2.3",
    );
    expect(snapshot?.querySelector('[data-acp-snapshot-field="sha256"]')?.textContent).toBe(
      SAMPLE_SHA256,
    );

    controller.abort();
  });

  test("opens gemini security install confirmation when requestConnectionsPageFocus('acp.gemini') fires for an uninstalled featured agent", async () => {
    const content = document.createElement("div");
    document.body.append(content);
    const scope = new RendererSettingsPageScope();
    const localClient = createMockClient();

    const diagnostics: RendererConnectionDiagnostics = {
      snapshot: () => ({
        adapter: { state: "ready", version: "1.0.0", detail: null },
        hosts: [
          {
            hostId: "local",
            active: true,
            agents: [],
            enablement: { writable: true, harnesses: [] },
          },
        ],
      }),
      refresh: vi.fn(async () => undefined),
      subscribe: () => () => {},
    };

    const page = createConnectionsSettingsPage(
      rendererSettingsMessages("zh-CN"),
      () => diagnostics,
      undefined,
      () => null,
      (hostId) => (hostId === "local" ? localClient : null),
    );
    const cleanup = page.mount({
      content,
      signal: scope.signal,
      runLatest: scope.runLatest.bind(scope),
    });
    await flushMicrotasks();

    requestConnectionsPageFocus("acp.gemini");
    // Wait for requestAnimationFrame / microtask render + async registry fetch
    await new Promise((resolve) => setTimeout(resolve, 25));

    const dialog = content.querySelector<HTMLElement>('[data-acp-agents-dialog="true"]');
    expect(dialog).not.toBeNull();
    const snapshot = dialog?.querySelector('[data-acp-install-snapshot="true"]');
    expect(snapshot).not.toBeNull();
    expect(snapshot?.querySelector('[data-acp-snapshot-field="agentId"]')?.textContent).toBe(
      "gemini",
    );
    expect(snapshot?.querySelector('[data-acp-snapshot-field="command"]')?.textContent).toBe(
      "bin/gemini",
    );

    cleanup?.();
    scope.dispose();
  });

  test("waits for external agents to load before deciding whether requestConnectionsPageFocus('acp.gemini') should open install modal", async () => {
    const content = document.createElement("div");
    document.body.append(content);
    const scope = new RendererSettingsPageScope();
    const localClient = createMockClient();
    const listeners = new Set<() => void>();
    let loaded = false;

    const diagnostics: RendererConnectionDiagnostics = {
      snapshot: () => ({
        adapter: { state: "ready", version: "1.0.0", detail: null },
        hosts: [
          {
            hostId: "local",
            active: true,
            agents: loaded
              ? [
                  {
                    agent: "acp.gemini" as never,
                    availability: "ready",
                    error: null,
                  },
                ]
              : [],
          },
        ],
      }),
      refresh: vi.fn(async () => undefined),
      subscribe: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    };

    const page = createConnectionsSettingsPage(
      rendererSettingsMessages("en"),
      () => diagnostics,
      undefined,
      () => null,
      (hostId) => (hostId === "local" ? localClient : null),
    );
    const cleanup = page.mount({
      content,
      signal: scope.signal,
      runLatest: scope.runLatest.bind(scope),
    });
    await flushMicrotasks();

    requestConnectionsPageFocus("acp.gemini");
    await new Promise((resolve) => setTimeout(resolve, 25));
    // External directory is still loading -> must NOT prematurely open install dialog.
    expect(content.querySelector('[data-acp-agents-dialog="true"]')).toBeNull();

    // Once acp.gemini loads, it is selected rather than prompting install.
    loaded = true;
    for (const listener of listeners) listener();
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(content.querySelector('[data-acp-agents-dialog="true"]')).toBeNull();

    cleanup?.();
    scope.dispose();
  });

  test("preserves lossless empty args and multiline env values when editing a custom ACP agent and shows refresh errors with cached catalog", async () => {
    const container = document.createElement("div");
    document.body.append(container);
    const controller = new AbortController();
    const specialAgent = {
      id: "acp.multiline",
      name: "Multiline Bot",
      command: "/usr/local/bin/multiline-bot",
      args: ["--prompt", "", "line1\nline2"],
      env: { MULTI: "a\nb", EMPTY: "" },
      enabled: true,
    };
    const client = createMockClient({
      customList: { writable: true, agents: [specialAgent] },
    });
    client.listRegistry.mockImplementation(async (params?: { refresh?: boolean }) => {
      if (params?.refresh) throw new Error("Registry network down");
      return makeRegistryCatalog(makeDefaultAgents(), true);
    });
    const section = createAcpAgentsSection({
      document,
      container,
      messages: rendererSettingsMessages("en"),
      signal: controller.signal,
      getClient: () => client,
      onMutated: vi.fn(),
    });
    section.setHost("local");
    section.open("registry");
    await flushMicrotasks();

    const dialog = container.querySelector<HTMLElement>('[data-acp-agents-dialog="true"]')!;
    // Trigger refresh failure while catalog is already loaded -> error notice must be shown.
    dialog.querySelector<HTMLButtonElement>('[data-acp-registry-refresh="true"]')?.click();
    await flushMicrotasks();
    expect(dialog.querySelector('[data-acp-dialog-notice="error"]')?.textContent).toContain(
      "Registry network down",
    );

    // Switch to custom tab and edit specialAgent -> args & env round-trip losslessly.
    dialog.querySelector<HTMLButtonElement>('[data-acp-tab="custom"]')?.click();
    await flushMicrotasks();
    dialog.querySelector<HTMLButtonElement>('[data-acp-edit-agent="acp.multiline"]')?.click();
    const editForm = dialog.querySelector<HTMLFormElement>('[data-acp-custom-form="edit"]')!;
    editForm.dispatchEvent(new Event("submit", { cancelable: true }));
    await flushMicrotasks();
    expect(client.upsertCustomAgent).toHaveBeenLastCalledWith(
      {
        mode: "update",
        agent: specialAgent,
      },
      expect.any(AbortSignal),
    );

    controller.abort();
  });

  test("renders official vector logos for featured agents, plug fallback icons, and built-in available badge for muse-code in registry tab", async () => {
    const container = document.createElement("div");
    document.body.append(container);
    const controller = new AbortController();
    const museConfirmation = makeConfirmation({
      agentId: "muse-code",
      version: "0.8.0",
      distributionKind: "npx",
      platform: undefined,
      targetSpec: "@muse/acp@0.8.0",
      command: "muse-acp",
      sha256: undefined,
    });
    const client = createMockClient({
      catalog: makeRegistryCatalog([
        ...makeDefaultAgents(),
        {
          id: "muse-code",
          harnessId: customAcpHarnessIdSchema.parse("acp.muse-code"),
          name: "Muse Code",
          version: "0.8.0",
          description: "Muse coding agent",
          updateAvailable: false,
          resolution: {
            supported: true,
            kind: "npx",
            targetSpec: museConfirmation.targetSpec,
            command: museConfirmation.command,
            canAutoInstall: true,
            confirmation: museConfirmation,
          },
        },
      ]),
    });

    const section = createAcpAgentsSection({
      document,
      container,
      messages: rendererSettingsMessages("zh-CN"),
      signal: controller.signal,
      getClient: () => client,
      onMutated: vi.fn(),
    });
    section.setHost("local");
    section.open("registry");
    await flushMicrotasks();

    const dialog = container.querySelector<HTMLElement>('[data-acp-agents-dialog="true"]')!;

    // Featured agent (gemini) gets official vector logo and no built-in badge
    const geminiRow = dialog.querySelector('[data-acp-registry-agent="gemini"]');
    const geminiIcon = geminiRow?.querySelector<SVGSVGElement>(
      '[data-acp-registry-icon="gemini"] svg',
    );
    expect(geminiIcon?.getAttribute("viewBox")).toBe(
      featuredAcpRegistryAgentById("gemini")?.iconStyle.vector?.viewBox,
    );
    expect(geminiIcon?.getAttribute("data-settings-icon")).toBeNull();
    expect(geminiRow?.querySelector("[data-acp-builtin-covered]")).toBeNull();

    // Built-in covered agent (muse-code) gets plug fallback icon and "已有内置版" badge
    const museRow = dialog.querySelector('[data-acp-registry-agent="muse-code"]');
    const museIcon = museRow?.querySelector<SVGSVGElement>(
      '[data-acp-registry-icon="muse-code"] svg',
    );
    expect(museIcon?.getAttribute("data-settings-icon")).toBe("plug");
    expect(museRow?.querySelector('[data-acp-builtin-covered="muse-code"]')?.textContent).toBe(
      "已有内置版",
    );

    // qwen-code is also built-in covered
    const qwenRow = dialog.querySelector('[data-acp-registry-agent="qwen-code"]');
    expect(qwenRow?.querySelector('[data-acp-builtin-covered="qwen-code"]')?.textContent).toBe(
      "已有内置版",
    );

    controller.abort();
  });
});
