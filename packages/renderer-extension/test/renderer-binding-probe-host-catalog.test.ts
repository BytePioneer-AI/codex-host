import {
  ROLES_LIST_METHOD,
  encodeHarnessPluginRoute,
  harnessIdSchema,
  harnessPluginDescriptorSchema,
  harnessModelRefKey,
  harnessModelRefSchema,
  harnessThinkingOptionIdSchema,
  type AccountCreditsSnapshot,
  type HarnessModelCatalog,
} from "@codexhost/shared-contracts";
import { afterEach, assert, describe, expect, it, vi } from "vitest";

import type * as RendererComposerDom from "../src/renderer-composer-dom.js";
import { DELEGATION_MENTION_MENU_SELECTOR } from "../src/renderer-delegation-mention.js";
import {
  collectHarnessAgentsToInspect,
  harnessObservationForAgent,
} from "../src/renderer-refresh-queue.js";
import {
  CODEX_ACCOUNT_LIST_METHOD,
  createRendererModelClient,
  HARNESS_PLUGIN_LIST_METHOD,
  THREAD_INSPECT_METHOD,
  THREAD_USAGE_INSPECT_METHOD,
  THREAD_USAGE_UPDATED_METHOD,
} from "../src/renderer-model-client.js";
import {
  canRetryRendererModelCatalog,
  isRendererModelPickerDisabled,
  rendererModelSelectionFailed,
  type RendererModelControlView,
} from "../src/renderer-model-picker.js";
import type { RendererRequestOptions } from "../src/renderer-request-sender.js";
import type * as RendererSidebarAgentIcons from "../src/renderer-sidebar-agent-icons.js";
import type { RendererConnectionDiagnostics } from "../src/settings/connections-page.js";
import type { RendererSessionImportClient } from "../src/settings/session-import-page.js";
import type * as VersionedRendererAdapter from "../src/versioned-renderer-adapter.js";

it("filters Desktop internal environments from connection hosts", async () => {
  installFakeBrowser();
  const { isListedConnectionHost } = await import("../src/renderer-binding-probe.js");
  expect(["local", "remote-mac", "ssh:mac"].filter(isListedConnectionHost)).toEqual([
    "local",
    "remote-mac",
    "ssh:mac",
  ]);
  expect(["durable", "env_e_internal"].filter(isListedConnectionHost)).toEqual([]);
});

const testState = vi.hoisted(() => ({
  composer: null as unknown as Element,
  editor: null as unknown as Element,
  sendButton: null as unknown as HTMLButtonElement,
  renderedModelViews: [] as RendererModelControlView[],
  selectAgent: null as null | Parameters<typeof RendererComposerDom.mountComposerAgentControl>[4],
  selectRole: null as null | ((roleSlug: string) => void),
  showSwitchFailure: vi.fn(),
  refreshModels: null as null | (() => void),
  selectPermissionMode: null as null | ((permissionModeId: string) => void),
  renderedPermissionMode: null as
    null | Parameters<typeof RendererComposerDom.renderComposerAgentControl>[6],
  renderedCredits: null as AccountCreditsSnapshot | null,
  selectModel: null as null | ((modelId: string) => void),
  selectThinking: null as null | ((thinkingOptionId: string) => void),
  getConnectionDiagnostics: null as null | (() => RendererConnectionDiagnostics | null),
  getSessionImportClient: null as null | ((hostId?: string) => RendererSessionImportClient | null),
  sidebarOptions: null as
    null | Parameters<typeof RendererSidebarAgentIcons.installRendererSidebarAgentIcons>[0],
  sidebarRefresh: vi.fn(),
  documentListeners: new Map<string, EventListener>(),
  modelTarget: ["conversation", "thread-a"] as readonly unknown[] | null,
  prewarmClears: 0,
  notifyMutations: null as null | ((records: MutationRecord[]) => void),
  animationFrames: [] as FrameRequestCallback[],
  replacePickerOnSetPlugins: false,
  mountedPickers: [] as {
    root: { isConnected: boolean };
    setRoles: ReturnType<typeof vi.fn>;
    setSettingsEntry: ReturnType<typeof vi.fn>;
  }[],
  settingsUpdateState: {
    updateAvailable: false,
    updateReadyVersion: null as string | null,
    latestVersion: null as string | null,
  },
  openSettings: vi.fn(),
}));

vi.mock("../src/renderer-composer-dom.js", async (importOriginal) => {
  const original = await importOriginal<typeof RendererComposerDom>();
  return {
    ...original,
    composerForEditor: () => testState.composer,
    composerForElement: () => testState.composer,
    editorForElement: (element: Element) =>
      element === testState.editor || element === testState.composer ? testState.editor : null,
    mountComposerAgentControl: (
      ...args: Parameters<typeof RendererComposerDom.mountComposerAgentControl>
    ) => {
      testState.selectAgent = args[4];
      testState.refreshModels = args[11] ?? null;
      testState.selectModel = args[7];
      testState.selectThinking = args[8];
      testState.selectPermissionMode = args[9];
      const createPicker = () => {
        const picker = {
          root: { isConnected: true },
          setRoles: vi.fn((roles: readonly unknown[], select: (roleSlug: string) => void) => {
            testState.selectRole = roles.length ? select : null;
          }),
          setSettingsEntry: vi.fn(),
          showSwitchFailure: testState.showSwitchFailure,
        };
        testState.mountedPickers.push(picker);
        return picker;
      };
      let currentPluginIds = "";
      const control = {
        composer: testState.composer,
        composerId: "composer-1",
        setPlugins: vi.fn((plugins: readonly { id: string }[] = []) => {
          const nextIds = plugins.map((plugin) => plugin.id).join(",");
          if (testState.replacePickerOnSetPlugins && nextIds !== currentPluginIds) {
            currentPluginIds = nextIds;
            const nextPicker = createPicker();
            control.picker = nextPicker;
            control.root = { isConnected: true, remove: vi.fn() };
          }
        }),
        root: { isConnected: true, remove: vi.fn() },
        picker: createPicker(),
        modelPicker: { root: { isConnected: true }, trigger: {} },
        permissionModePicker: { root: { isConnected: true } },
        nativeModelControl: null,
        nativePermissionModeControl: null,
        nativeContextUsageControl: null,
        nativePermissionModeControlVerified: false,
        credits: {
          anchor: null,
          place: vi.fn(),
          refreshCountdown: () => {},
          root: { remove: vi.fn() },
        },
        usage: null,
        harnessCommands: {
          setCommands: vi.fn(),
          setExecuting: vi.fn(),
          setLocale: vi.fn(),
          placeBefore: vi.fn(),
          dispose: vi.fn(),
        },
        sendButton: testState.sendButton,
        sendDisabledBeforeSwitch: null,
      };
      return control;
    },
    renderComposerAgentControl: (
      _control: unknown,
      _selection: unknown,
      _adapter: unknown,
      _switching: unknown,
      _availability: unknown,
      modelView: RendererModelControlView,
      permissionModeView: Parameters<typeof RendererComposerDom.renderComposerAgentControl>[6],
      _usage: unknown,
      credits: AccountCreditsSnapshot | null,
    ) => {
      testState.renderedModelViews.push({ ...modelView });
      testState.renderedPermissionMode = permissionModeView;
      testState.renderedCredits = credits;
    },
    reconcileComposerNativeControls: vi.fn(),
    disposeComposerAgentControl: vi.fn(),
    sendButtonWithin: () => testState.sendButton,
  };
});

vi.mock("../src/versioned-renderer-adapter.js", async (importOriginal) => {
  const original = await importOriginal<typeof VersionedRendererAdapter>();
  return {
    ...original,
    findComposerModelTarget: () => testState.modelTarget,
    waitForRendererDraftPrewarmPolicy: async () => ({
      clear: async () => {
        testState.prewarmClears += 1;
      },
    }),
  };
});

vi.mock("../src/renderer-sidebar-agent-icons.js", async (importOriginal) => ({
  ...(await importOriginal<typeof RendererSidebarAgentIcons>()),
  SIDEBAR_THREAD_ROW_SELECTOR: "[data-app-action-sidebar-thread-row]",
  installRendererSidebarAgentIcons: (
    options: Parameters<typeof RendererSidebarAgentIcons.installRendererSidebarAgentIcons>[0],
  ) => {
    testState.sidebarOptions = options;
    return { refresh: testState.sidebarRefresh, refreshRoles: vi.fn(), dispose: vi.fn() };
  },
}));

vi.mock("../src/renderer-settings-lifecycle.js", () => ({
  installRendererSettingsLifecycle: (
    _window: unknown,
    options: {
      getConnectionDiagnostics(): RendererConnectionDiagnostics | null;
      getSessionImportClient(hostId?: string): RendererSessionImportClient | null;
    },
  ) => {
    testState.getConnectionDiagnostics = options.getConnectionDiagnostics;
    testState.getSessionImportClient = options.getSessionImportClient;
    return {
      locale: "en",
      get updateState() {
        return testState.settingsUpdateState;
      },
      openSettings: testState.openSettings,
      refresh: vi.fn(),
      dispose: vi.fn(),
    };
  },
}));

async function listHarnessPlugins() {
  return {
    plugins: ["pi", "claude-code", "deepseek-harness"].map((id) => ({
      id: harnessIdSchema.parse(id),
      name: id,
      version: "1",
    })),
  };
}

function readyInspection(modelId = "claude-model-v1.b3B1cw") {
  const model = harnessModelRefSchema.parse({ id: modelId });
  return {
    status: "ready" as const,
    catalog: {
      models: [{ ref: model, label: modelId }],
      defaultModel: model,
      thinkingOptions: [],
    },
    capabilities: {
      configuration: {
        selectModel: true,
        selectThinkingOption: false,
        selectPermissionMode: false,
        permissionModeScope: "live" as const,
      },
      history: { fork: true, forkAcrossCwd: false, rollbackLastTurn: true },
    },
  };
}

function emptyInspection() {
  return {
    status: "ready" as const,
    catalog: { models: [], thinkingOptions: [] },
    capabilities: {
      configuration: {
        selectModel: false,
        selectThinkingOption: false,
        selectPermissionMode: false,
        permissionModeScope: "live" as const,
      },
      history: { fork: true, forkAcrossCwd: false, rollbackLastTurn: true },
    },
  };
}

function installFakeBrowser(): void {
  const listeners = new EventTarget();
  class FakeElement {
    readonly nodeType = 1;
    // This catalog-only fixture has no layout; visible question cards have browser coverage.
    getClientRects(): DOMRect[] {
      return [];
    }
    closest(): Element | null {
      return null;
    }
    matches(): boolean {
      return false;
    }
    querySelector(): Element | null {
      return null;
    }
  }
  const composer = Object.assign(new FakeElement(), {
    isConnected: true,
    matches: (selector: string) => selector === "[data-codex-composer-root]",
    contains: (element: Element) => element === testState.sendButton,
    querySelectorAll: (selector: string) => (selector === "button" ? [testState.sendButton] : []),
    querySelector: (selector: string) => (selector.includes("textarea") ? testState.editor : null),
  }) as unknown as Element;
  const editor = Object.assign(new FakeElement(), {
    // The editor sits inside the Composer, never inside the delegation mention menu.
    closest: (selector: string) =>
      selector === DELEGATION_MENTION_MENU_SELECTOR ? null : composer,
  }) as unknown as Element;
  const sendButton = Object.assign(new FakeElement(), {
    isConnected: true,
    closest: (selector: string): Element | null => (selector === "button" ? sendButton : null),
    type: "submit",
    disabled: false,
    parentElement: null,
    getAttribute: () => null,
  }) as unknown as HTMLButtonElement;
  testState.composer = composer;
  testState.editor = editor;
  testState.sendButton = sendButton;
  testState.renderedModelViews = [];
  testState.selectAgent = null;
  testState.selectRole = null;
  testState.refreshModels = null;
  testState.selectPermissionMode = null;
  testState.renderedPermissionMode = null;
  testState.renderedCredits = null;
  testState.selectModel = null;
  testState.selectThinking = null;
  testState.getConnectionDiagnostics = null;
  testState.getSessionImportClient = null;
  testState.documentListeners.clear();
  testState.modelTarget = ["conversation", "thread-a"];
  testState.prewarmClears = 0;
  testState.notifyMutations = null;
  testState.animationFrames = [];
  testState.replacePickerOnSetPlugins = false;
  testState.mountedPickers = [];
  testState.settingsUpdateState = {
    updateAvailable: false,
    updateReadyVersion: null,
    latestVersion: null,
  };
  testState.openSettings = vi.fn();
  const window_ = {
    addEventListener: listeners.addEventListener.bind(listeners),
    removeEventListener: listeners.removeEventListener.bind(listeners),
    dispatchEvent: listeners.dispatchEvent.bind(listeners),
    requestAnimationFrame: (callback: FrameRequestCallback) =>
      testState.animationFrames.push(callback),
    cancelAnimationFrame: vi.fn(),
    setTimeout,
    clearTimeout,
    setInterval: vi.fn(() => 0),
    clearInterval: vi.fn(),
    open: vi.fn(),
  };
  const document_ = {
    documentElement: {},
    head: { append: vi.fn() },
    body: {},
    createElement: vi.fn(() => ({
      setAttribute: vi.fn(),
      textContent: "",
      remove: vi.fn(),
    })),
    activeElement: null,
    querySelectorAll: (selector: string) => (selector.includes("textarea") ? [editor] : []),
    querySelector: () => null,
    addEventListener: vi.fn((type: string, listener: EventListener) => {
      testState.documentListeners.set(type, listener);
    }),
    removeEventListener: vi.fn(),
  };
  vi.stubGlobal("window", window_);
  vi.stubGlobal("document", document_);
  vi.stubGlobal("Node", { ELEMENT_NODE: 1 });
  vi.stubGlobal("Element", FakeElement);
  vi.stubGlobal("requestAnimationFrame", window_.requestAnimationFrame);
  vi.stubGlobal(
    "MutationObserver",
    class {
      constructor(callback: MutationCallback) {
        testState.notifyMutations = (records) => callback(records, this);
      }
      takeRecords(): MutationRecord[] {
        return [];
      }
      observe(): void {}
      disconnect(): void {}
    },
  );
  vi.stubGlobal(
    "CustomEvent",
    class extends Event {
      readonly detail: unknown;

      constructor(type: string, init?: CustomEventInit) {
        super(type, init);
        this.detail = init?.detail;
      }
    },
  );
}

function scanComposer(): void {
  testState.notifyMutations?.([
    {
      type: "attributes",
      target: testState.sendButton,
      addedNodes: [],
      removedNodes: [],
    } as unknown as MutationRecord,
  ]);
  for (const callback of testState.animationFrames.splice(0)) callback(performance.now());
}

// Keep the DOM node connected while React temporarily publishes a tree without its Fiber.
function unpublishEditor(): () => void {
  const root = { stateNode: { current: null as unknown }, child: null as unknown };
  root.stateNode.current = root;
  const editor = { return: root, memoizedProps: { isOrbit: false } };
  Object.assign(testState.editor, { __reactFiber$editor: editor });
  return () => {
    root.child = editor;
  };
}

afterEach(() => {
  const api = (
    globalThis.window as unknown as {
      __codexhostRendererBindingProbeV1?: { dispose(): void };
    }
  ).__codexhostRendererBindingProbeV1;
  api?.dispose();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe("Renderer binding native draft routing", () => {
  it("allows editing without a private Model binding but waits for routing before Send", async () => {
    installFakeBrowser();
    testState.modelTarget = null;
    const { installRendererBindingProbe } = await import("../src/renderer-binding-probe.js");
    const probe = installRendererBindingProbe({ enabledAgents: ["codex"], defaultAgent: "codex" });
    const [selection] = probe.status().selections;
    assert(selection);
    expect(selection).toMatchObject({ agent: "codex", phase: "draft" });

    const submissions: unknown[] = [];
    window.addEventListener("codexhost:renderer-submission", (event) => {
      submissions.push((event as CustomEvent<unknown>).detail);
    });
    const dispatch = (event: Event, target: Element): boolean => {
      const listener = testState.documentListeners.get(event.type);
      assert(listener);
      Object.defineProperty(event, "target", { value: target });
      listener(event);
      return event.defaultPrevented;
    };
    const send = () => dispatch(new Event("click", { cancelable: true }), testState.sendButton);
    const backspace = Object.assign(new Event("keydown", { cancelable: true }), {
      key: "Backspace",
    });
    const beforeInput = Object.assign(new Event("beforeinput", { cancelable: true }), {
      inputType: "deleteContentBackward",
    });
    expect(dispatch(backspace, testState.editor)).toBe(false);
    expect(dispatch(beforeInput, testState.editor)).toBe(false);
    expect(send()).toBe(true);
    expect(submissions).toEqual([]);

    const applyAgent = vi.fn(() => true);
    probe.setAdapter(
      { state: "ready", reason: "ready", modelUpdates: 0, hook: "request-bridge" },
      undefined,
      applyAgent,
    );
    expect(send()).toBe(false);
    expect(applyAgent).toHaveBeenCalledWith(
      "codex",
      undefined,
      undefined,
      undefined,
      testState.composer,
    );
    expect(submissions).toEqual([
      { composerId: selection.composerId, agent: "codex", trigger: "click" },
    ]);
  });
});

describe("Renderer binding Codex Account loading", () => {
  it("does not reload Codex Accounts on every scan for a Thread whose owner cannot be read", async () => {
    installFakeBrowser();
    const sendRequest = vi.fn(async (method: string) => {
      if (method === HARNESS_PLUGIN_LIST_METHOD) return { plugins: [] };
      if (method === CODEX_ACCOUNT_LIST_METHOD) {
        return {
          version: 2,
          currentAccountId: "account-a",
          phase: "ready",
          revision: 1,
          accounts: [{ accountId: "account-a", label: "Account A" }],
        };
      }
      // The Thread's native Session is gone, so its owner stays unknown.
      if (method === THREAD_INSPECT_METHOD) {
        throw Object.assign(new Error("External Native Session is unavailable"), {
          code: -32079,
        });
      }
      throw new Error(`Unexpected method: ${method}`);
    });
    const client = createRendererModelClient([{ sendRequest }]);
    const { installRendererBindingProbe } = await import("../src/renderer-binding-probe.js");
    const probe = installRendererBindingProbe({ enabledAgents: ["codex"], defaultAgent: "codex" });
    probe.setAdapter(
      { state: "ready", reason: "ready", modelUpdates: 0, hook: "request-bridge" },
      undefined,
      () => true,
      { currentHostId: () => "local", clientForHost: () => client } as never,
    );
    await vi.waitFor(() =>
      expect(sendRequest).toHaveBeenCalledWith(THREAD_INSPECT_METHOD, { threadId: "thread-a" }),
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    const accountLists = () =>
      sendRequest.mock.calls.filter(([method]) => method === CODEX_ACCOUNT_LIST_METHOD).length;
    const listsBeforeScans = accountLists();

    // Every render changes the DOM, and every DOM change schedules a scan.
    const notify = testState.notifyMutations;
    assert(notify);
    for (let scan = 0; scan < 3; scan += 1) {
      notify([{ type: "attributes", target: testState.editor } as unknown as MutationRecord]);
      for (const callback of testState.animationFrames.splice(0)) callback(performance.now());
      await new Promise((resolve) => setTimeout(resolve, 0));
    }

    expect(probe.status().selections).toMatchObject([{ agent: "codex", phase: "draft" }]);
    expect(accountLists()).toBe(listsBeforeScans);
  });
});

describe("Renderer binding Harness directory diagnostics", () => {
  it("lets a user select a Harness whose background probe requires authorization", async () => {
    installFakeBrowser();
    testState.modelTarget = ["default"];
    const inspectHarness = vi.fn(async ({ credentialAccess }: { credentialAccess?: string }) =>
      credentialAccess
        ? readyInspection()
        : {
            status: "unavailable",
            error: {
              code: "credentialAccessRequired",
              message: "Authorize in Connections",
              retryable: false,
            },
          },
    );
    const client = {
      listHarnessPlugins: async () => ({ plugins: [{ id: "zcode", name: "ZCode", version: "1" }] }),
      inspectHarness,
    };
    const { installRendererBindingProbe } = await import("../src/renderer-binding-probe.js");
    const probe = installRendererBindingProbe({});
    try {
      probe.setAdapter(
        { state: "ready", reason: "ready", modelUpdates: 0, hook: "request-bridge" },
        undefined,
        () => true,
        { currentHostId: () => "local", clientForHost: () => client } as never,
      );
      const agent = () => testState.getConnectionDiagnostics?.()?.snapshot().hosts[0]?.agents[0];
      await vi.waitFor(() => expect(agent()?.availability).toBe("unavailable"));
      expect(
        inspectHarness.mock.calls.every(([params]) => params.credentialAccess === undefined),
      ).toBe(true);
      testState.selectAgent?.("zcode");
      await vi.waitFor(() => expect(agent()).toMatchObject({ availability: "ready", error: null }));
      expect(inspectHarness).toHaveBeenCalledWith({
        harnessId: "zcode",
        credentialAccess: "allow",
      });
      expect(testState.renderedModelViews.at(-1)).toMatchObject({ status: "ready" });
    } finally {
      probe.dispose();
    }
  });
  it("restores draft Agent selection when the same SSH Host gets a capable client", async () => {
    installFakeBrowser();
    testState.modelTarget = ["default"];
    const hostId = "remote-ssh-discovered:linux";
    const stock = createRendererModelClient([
      {
        sendRequest: async () => {
          throw Object.assign(new Error("Method not found"), { code: -32601 });
        },
      },
    ]);
    const local = { listHarnessPlugins: async () => ({ plugins: [] }) };
    const connected = { listHarnessPlugins, inspectHarness: async () => readyInspection() };
    let remote: unknown = stock;
    const { installRendererBindingProbe } = await import("../src/renderer-binding-probe.js");
    const probe = installRendererBindingProbe({
      enabledAgents: ["codex", "claude-code"],
      defaultAgent: "codex",
    });
    try {
      probe.setAdapter(
        { state: "ready", reason: "ready", modelUpdates: 0, hook: "request-bridge" },
        undefined,
        () => true,
        {
          currentHostId: () => hostId,
          clientForHost: (target: string) => (target === "local" ? local : remote),
        } as never,
      );
      const host = () =>
        testState
          .getConnectionDiagnostics?.()
          ?.snapshot()
          .hosts.find((h) => h.hostId === hostId);
      await vi.waitFor(() => expect(host()?.directoryUnsupported).toBe(true));
      remote = connected;
      testState.notifyMutations?.([
        { type: "attributes", target: testState.editor } as unknown as MutationRecord,
      ]);
      for (const callback of testState.animationFrames.splice(0)) callback(performance.now());
      await vi.waitFor(() =>
        expect(host()?.agents.find((a) => a.agent === "claude-code")?.availability).toBe("ready"),
      );
      testState.selectAgent?.("claude-code");
      await vi.waitFor(() => expect(testState.renderedModelViews.at(-1)?.status).toBe("ready"));
    } finally {
      probe.dispose();
    }
  });

  it.each([null, { totalTokens: 120 }])(
    "keeps periodic Codex checks out of picker rendering and handoff layout (usage %j)",
    async (usage) => {
      vi.useFakeTimers();
      installFakeBrowser();
      const { installRendererBindingProbe } = await import("../src/renderer-binding-probe.js");
      const probe = installRendererBindingProbe({ enabledAgents: ["codex"] });
      const checks: string[] = [];
      let layoutRead = false;
      const client = {
        listHarnessPlugins: async () => ({ plugins: [] }),
        inspectThread: async () => ({ owner: "codex", locked: true }),
        inspectThreadCommands: async () => ({ commands: [] }),
        inspectThreadUsage: async () => ({ threadId: "thread-a", usage }),
        usesIndependentNativeInference: async ({ threadId }: { threadId: string }) => {
          checks.push(threadId);
          return checks.length === 2;
        },
      };
      try {
        probe.setAdapter(
          { state: "ready", reason: "ready", modelUpdates: 0, hook: "request-bridge" },
          undefined,
          undefined,
          { currentHostId: () => "local", clientForHost: () => client } as never,
          () => true,
          () => {
            layoutRead = true;
            return false;
          },
        );
        await vi.advanceTimersByTimeAsync(1000);
        expect(layoutRead).toBe(true);
        layoutRead = false;
        checks.length = 0;
        testState.renderedModelViews.length = 0;
        await vi.advanceTimersByTimeAsync(10000);
        expect(checks).toEqual(["thread-a", "thread-a"]);
        expect(layoutRead).toBe(false);
        expect(testState.renderedModelViews).toEqual([]);
      } finally {
        probe.dispose();
        vi.useRealTimers();
      }
    },
  );

  it("keeps stock Codex usable and probes a replacement local connection", async () => {
    installFakeBrowser();
    const request = vi.fn(async (method: string) => {
      if (method === "thread/read") {
        return { thread: { id: "thread-a", modelProvider: "openai", cliVersion: "1" } };
      }
      throw Object.assign(new Error("Method not found"), { code: -32601 });
    });
    let local = createRendererModelClient([{ sendRequest: request }]);
    const { installRendererBindingProbe } = await import("../src/renderer-binding-probe.js");
    const probe = installRendererBindingProbe({});
    probe.setAdapter(
      { state: "ready", reason: "ready", modelUpdates: 0, hook: "request-bridge" },
      undefined,
      () => true,
      { currentHostId: () => "local", clientForHost: () => local } as never,
    );
    const diagnostics = testState.getConnectionDiagnostics?.();
    assert(diagnostics);
    await diagnostics.refresh("local");
    expect(diagnostics.snapshot()).toMatchObject({
      adapter: { state: "ready" },
      hosts: [{ hostId: "local", directoryUnsupported: true, agents: [] }],
    });
    expect(request).toHaveBeenCalledWith(THREAD_INSPECT_METHOD, { threadId: "thread-a" });
    expect(request).toHaveBeenCalledWith("thread/read", {
      threadId: "thread-a",
      includeTurns: false,
    });
    const prevented = vi.fn();
    testState.documentListeners.get("submit")?.({
      target: testState.composer,
      preventDefault: prevented,
      stopImmediatePropagation: vi.fn(),
    } as unknown as Event);
    expect(prevented).not.toHaveBeenCalled();

    await diagnostics.refresh("local");
    expect(
      request.mock.calls.filter(([method]) => method === HARNESS_PLUGIN_LIST_METHOD),
    ).toHaveLength(1);
    local = null;
    window.dispatchEvent(new Event("codexhost:draft-prewarm-policy-changed"));
    expect(diagnostics.snapshot().hosts[0]?.directoryUnsupported).toBeUndefined();

    local = createRendererModelClient([
      {
        sendRequest: async (method) => {
          if (method === HARNESS_PLUGIN_LIST_METHOD) return { plugins: [] };
          throw new Error(`Unexpected method: ${method}`);
        },
      },
    ]);
    window.dispatchEvent(new Event("codexhost:draft-prewarm-policy-changed"));
    await vi.waitFor(() => {
      expect(diagnostics.snapshot().hosts[0]).not.toHaveProperty("directoryError");
    });
  });

  it.each(["remote-ssh-discovered:linux", "remote-control:mac"])(
    "refreshes connection diagnostics when the local client changes while %s stays active",
    async (hostId) => {
      installFakeBrowser();
      let local = createRendererModelClient([
        {
          sendRequest: async () => {
            throw Object.assign(new Error("Method not found"), { code: -32601 });
          },
        },
      ]);
      const remote = {
        listHarnessPlugins: async () => ({ plugins: [] }),
        inspectThread: async () => ({ owner: "codex", locked: true }),
        inspectThreadCommands: async () => ({ commands: [] }),
        inspectThreadUsage: async () => ({ threadId: "thread-a", usage: null }),
      };
      const { installRendererBindingProbe } = await import("../src/renderer-binding-probe.js");
      const probe = installRendererBindingProbe({});
      probe.setAdapter(
        { state: "ready", reason: "ready", modelUpdates: 0, hook: "request-bridge" },
        undefined,
        undefined,
        {
          currentHostId: () => hostId,
          clientForHost: (target: string) => (target === "local" ? local : remote),
        } as never,
      );
      const diagnostics = testState.getConnectionDiagnostics?.();
      assert(diagnostics);
      await vi.waitFor(() =>
        expect(diagnostics.snapshot().hosts).toMatchObject([
          { hostId: "local", active: false, directoryUnsupported: true },
          { hostId, active: true },
        ]),
      );
      let latestStatus: ReturnType<typeof diagnostics.snapshot> | undefined;
      diagnostics.subscribe(() => {
        latestStatus = diagnostics.snapshot();
      });
      const sendRequest = vi.fn(async () => ({ plugins: [] }));
      local = createRendererModelClient([{ sendRequest }]);
      const [localBeforeScan] = diagnostics.snapshot().hosts;
      expect.soft(localBeforeScan).not.toHaveProperty("directoryError");
      expect.soft(localBeforeScan).not.toHaveProperty("directoryUnsupported");

      const notify = testState.notifyMutations;
      assert(notify);
      notify([{ type: "attributes", target: testState.editor } as unknown as MutationRecord]);
      for (const callback of testState.animationFrames.splice(0)) callback(performance.now());
      expect(sendRequest).toHaveBeenCalledWith(HARNESS_PLUGIN_LIST_METHOD, {});
      await vi.waitFor(() => {
        expect(latestStatus?.hosts).toMatchObject([
          { hostId: "local", active: false },
          { hostId, active: true },
        ]);
        expect(latestStatus?.hosts[0]).not.toHaveProperty("directoryError");
        expect(latestStatus?.hosts[0]).not.toHaveProperty("directoryUnsupported");
      });
    },
  );

  it.each([
    { reject: Object.assign(new Error("Method not found"), { code: -32601 }), retry: false },
    { reject: new Error("Connection timed out"), retry: true },
  ])("only retries transient directory failures ($reject.message)", async ({ reject, retry }) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      installFakeBrowser();
      // Give the probe a directory call that does not cache RPC errors itself,
      // so retry attempts at this seam are visible.
      const { RendererMethodUnavailableError } = await import("../src/renderer-request-sender.js");
      const list = vi.fn(async () => ({ plugins: [] }));
      list.mockRejectedValueOnce(
        retry ? reject : new RendererMethodUnavailableError(HARNESS_PLUGIN_LIST_METHOD, reject),
      );
      const { installRendererBindingProbe } = await import("../src/renderer-binding-probe.js");
      const probe = installRendererBindingProbe({});
      probe.setAdapter(
        { state: "ready", reason: "ready", modelUpdates: 0, hook: "request-bridge" },
        undefined,
        undefined,
        { currentHostId: () => "local", listHarnessPlugins: list } as never,
      );
      const diagnostics = testState.getConnectionDiagnostics?.();
      assert(diagnostics);
      await vi.advanceTimersByTimeAsync(1000);
      if (retry) expect(diagnostics.snapshot().hosts[0]).not.toHaveProperty("directoryError");
      else {
        expect(diagnostics.snapshot().hosts[0]?.directoryUnsupported).toBe(true);
        await diagnostics.refresh("local");
      }
      expect(list).toHaveBeenCalledTimes(retry ? 2 : 1);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("Renderer binding Host-scoped Claude catalogs", () => {
  it("loads remote sidebar artwork before any Composer opens on that Host", async () => {
    installFakeBrowser();
    const plugin = harnessPluginDescriptorSchema.parse({
      id: "remote-only",
      name: "Remote plugin",
      version: "1",
      icon: "data:image/svg+xml;base64,PHN2Zy8+",
      iconStyle: {
        vector: { viewBox: "0 0 24 24", color: "currentColor", paths: [{ d: "M0 0h4v4z" }] },
      },
    });
    const local = {
      listHarnessPlugins: vi.fn(async () => ({ plugins: [] })),
      inspectThread: vi.fn(async () => ({ owner: "codex", locked: true })),
      inspectThreadUsage: vi.fn(async () => ({ threadId: "thread-a", usage: null })),
    };
    const remote = {
      listHarnessPlugins: vi.fn(async () => ({ plugins: [plugin] })),
      inspectHarness: vi.fn(async () => readyInspection()),
    };
    const { installRendererBindingProbe } = await import("../src/renderer-binding-probe.js");
    const probe = installRendererBindingProbe({});
    probe.setAdapter(
      { state: "ready", reason: "ready", modelUpdates: 0, hook: "request-bridge" },
      undefined,
      undefined,
      {
        currentHostId: () => "local",
        knownHostIds: () => ["local", "remote"],
        clientForHost: (host: string) => (host === "local" ? local : remote),
      } as never,
    );
    try {
      await vi.waitFor(() => expect(local.listHarnessPlugins).toHaveBeenCalledOnce());
      expect(remote.listHarnessPlugins).not.toHaveBeenCalled();
      const getPlugins = testState.sidebarOptions?.getPlugins;
      assert(getPlugins);
      expect(getPlugins("remote")).toBeUndefined();
      await vi.waitFor(() => expect(getPlugins("remote")).toEqual([plugin]));
      expect(remote.listHarnessPlugins).toHaveBeenCalledOnce();
      expect(getPlugins("local")).toEqual([]);
    } finally {
      probe.dispose();
    }
  });

  it("keeps main-branch styling for an identical old remote image without replacing metadata", async () => {
    installFakeBrowser();
    const localPlugin = harnessPluginDescriptorSchema.parse({
      id: "pi",
      name: "Local Pi",
      version: "new",
      icon: "data:image/svg+xml;base64,PHN2Zy8+",
      iconStyle: {
        vector: { viewBox: "0 0 24 24", color: "currentColor", paths: [{ d: "M0 0h4v4z" }] },
      },
    });
    const remotePlugin = {
      ...localPlugin,
      name: "Remote Pi",
      version: "old",
      iconStyle: undefined,
    };
    const local = {
      listHarnessPlugins: async () => ({ plugins: [localPlugin] }),
      inspectHarness: async () => readyInspection(),
      inspectThread: async () => ({ owner: "codex", locked: true }),
      inspectThreadUsage: async () => ({ threadId: "thread-a", usage: null }),
    };
    const remote = {
      listHarnessPlugins: async () => ({ plugins: [remotePlugin] }),
      inspectHarness: async () => readyInspection(),
    };
    const { installRendererBindingProbe } = await import("../src/renderer-binding-probe.js");
    const probe = installRendererBindingProbe({});
    probe.setAdapter(
      { state: "ready", reason: "ready", modelUpdates: 0, hook: "request-bridge" },
      undefined,
      undefined,
      {
        currentHostId: () => "local",
        knownHostIds: () => ["local", "remote"],
        clientForHost: (host: string) => (host === "local" ? local : remote),
      } as never,
    );
    try {
      const getPlugins = testState.sidebarOptions?.getPlugins;
      assert(getPlugins);
      await vi.waitFor(() =>
        expect(getPlugins("remote")).toEqual([
          { ...remotePlugin, iconStyle: localPlugin.iconStyle },
        ]),
      );
      expect(
        testState
          .getConnectionDiagnostics?.()
          ?.snapshot()
          .hosts.find(({ hostId }) => hostId === "remote")?.agents[0]?.plugin,
      ).toEqual({
        ...remotePlugin,
        iconStyle: localPlugin.iconStyle,
      });
    } finally {
      probe.dispose();
    }
  });

  it("discovers session plugins per Host, excludes usage-only plugins and supports an empty directory", async () => {
    installFakeBrowser();
    let localPlugins = [
      { id: "unseen-local", name: "Local plugin", version: "1" },
      { id: "codex-usage", name: "Codex usage", version: "1", kind: "usage" as const },
    ];
    const local = {
      listHarnessPlugins: async () => ({ plugins: localPlugins }),
      inspectHarness: vi.fn(async () => readyInspection()),
      inspectThread: vi.fn(async () => ({ owner: "codex", locked: true })),
      inspectThreadUsage: vi.fn(async () => ({ threadId: "thread-a", usage: null })),
    };
    const remote = {
      listHarnessPlugins: async () => ({
        plugins: [{ id: "unseen-remote", name: "Remote plugin", version: "2" }],
      }),
      inspectHarness: vi.fn(async () => readyInspection()),
    };
    const { installRendererBindingProbe } = await import("../src/renderer-binding-probe.js");
    const probe = installRendererBindingProbe({});
    probe.setAdapter(
      { state: "ready", reason: "ready", modelUpdates: 0, hook: "request-bridge" },
      undefined,
      undefined,
      {
        currentHostId: () => "local",
        knownHostIds: () => ["local", "remote"],
        clientForHost: (host: string) => (host === "local" ? local : remote),
        subscribeThreadUsage: () => () => undefined,
      } as never,
    );
    try {
      const diagnostics = testState.getConnectionDiagnostics?.();
      assert(diagnostics);
      await diagnostics.refresh();
      const hosts = diagnostics.snapshot().hosts;
      expect(hosts.find(({ hostId }) => hostId === "local")?.agents).toMatchObject([
        { agent: "unseen-local", plugin: { name: "Local plugin" }, availability: "ready" },
      ]);
      expect(hosts.find(({ hostId }) => hostId === "remote")?.agents).toMatchObject([
        { agent: "unseen-remote", plugin: { name: "Remote plugin" }, availability: "ready" },
      ]);
      expect(local.inspectHarness.mock.calls.flat()).not.toContainEqual(
        expect.objectContaining({ harnessId: "codex-usage" }),
      );
      expect(remote.inspectHarness).toHaveBeenCalledWith(
        { harnessId: "unseen-remote", refresh: true, purpose: "availability" },
        { priority: "background" },
      );
      localPlugins = [];
      await diagnostics.refresh("local");
      expect(diagnostics.snapshot().hosts.find(({ hostId }) => hostId === "local")?.agents).toEqual(
        [],
      );
      expect(probe.lockedSelection()?.agent).toBe("codex");
    } finally {
      probe.dispose();
    }
  });
  it.each([
    { pendingHarness: "pi", modelFirst: true },
    { pendingHarness: "claude-code", modelFirst: true },
    { pendingHarness: "claude-code", modelFirst: false },
  ] as const)(
    "loads the current remote Model while $pendingHarness is queued (Model completes first: $modelFirst)",
    async ({ pendingHarness, modelFirst }) => {
      installFakeBrowser();
      const pending = Promise.withResolvers<ReturnType<typeof readyInspection>>();
      const catalog = Promise.withResolvers<ReturnType<typeof readyInspection>>();
      if (modelFirst) catalog.resolve(readyInspection());
      const local = {
        listHarnessPlugins,
        inspectHarness: vi.fn(async () => readyInspection()),
      };
      const remote = {
        listHarnessPlugins,
        inspectHarness: vi.fn(
          async (input: { harnessId: string }, options?: RendererRequestOptions) => {
            if (!options) return catalog.promise;
            return input.harnessId === pendingHarness ? pending.promise : readyInspection();
          },
        ),
        inspectThread: vi.fn(async () => ({
          owner: "external" as const,
          harnessId: "claude-code",
          transportModelId:
            "codexhost/claude-code-native@claude-model-v1.b3B1cw@bypassPermissions@auto",
          effectiveModel: harnessModelRefSchema.parse({ id: "claude-model-v1.b3B1cw" }),
          history: { fork: true, forkAcrossCwd: false, rollbackLastTurn: true },
          locked: true,
        })),
        inspectThreadCommands: vi.fn(async () => ({ commands: [] })),
        inspectThreadUsage: vi.fn(async () => ({ threadId: "thread-a", usage: null })),
      };
      const { installRendererBindingProbe } = await import("../src/renderer-binding-probe.js");
      const probe = installRendererBindingProbe({
        enabledAgents: ["codex", "pi", "claude-code"],
        defaultAgent: "codex",
      });
      try {
        probe.setAdapter(
          { state: "ready", reason: "ready", modelUpdates: 0, hook: "request-bridge" },
          undefined,
          undefined,
          {
            ...remote,
            currentHostId: () => "remote-host",
            clientForHost: (hostId: string) => (hostId === "local" ? local : remote),
            subscribeThreadUsage: () => () => undefined,
          } as never,
        );
        await vi.waitFor(() => {
          expect(probe.lockedSelection()?.agent).toBe("claude-code");
          expect(remote.inspectHarness).toHaveBeenCalledWith({ harnessId: "claude-code" });
          expect(testState.renderedModelViews.at(-1)).toMatchObject({
            status: modelFirst ? "ready" : "loading",
          });
        });
        expect(remote.inspectHarness).toHaveBeenCalledWith(
          { harnessId: "pi", refresh: false, purpose: "availability" },
          { priority: "background" },
        );
        expect(remote.inspectHarness).toHaveBeenCalledWith(
          { harnessId: "claude-code", refresh: false, purpose: "availability" },
          { priority: "background" },
        );
        expect(local.inspectHarness).toHaveBeenCalledWith(
          { harnessId: "pi", refresh: false, purpose: "availability" },
          { priority: "background" },
        );
        expect(remote.inspectThread).toHaveBeenCalledWith({ threadId: "thread-a" });
        expect(probe.status().availability[pendingHarness]).toBe("checking");
        const foregroundCalls = () =>
          remote.inspectHarness.mock.calls.filter(([, options]) => options === undefined).length;
        expect(foregroundCalls()).toBe(1);
        const renderedBeforeDiscovery = testState.renderedModelViews.length;
        pending.resolve(readyInspection());
        await vi.waitFor(() => expect(probe.status().availability[pendingHarness]).toBe("ready"));
        expect(foregroundCalls()).toBe(1);
        if (modelFirst) {
          expect(testState.renderedModelViews.slice(renderedBeforeDiscovery)).not.toContainEqual(
            expect.objectContaining({ status: "loading" }),
          );
        }
        catalog.resolve(readyInspection());
        await vi.waitFor(() =>
          expect(testState.renderedModelViews.at(-1)).toMatchObject({ status: "ready" }),
        );
      } finally {
        probe.dispose();
        pending.resolve(readyInspection());
        catalog.resolve(readyInspection());
      }
    },
  );

  it("waits for Host ownership rather than probing local when the route is unknown", async () => {
    installFakeBrowser();
    const inspectHarness = vi.fn(async () => {
      throw new Error("Renderer Model request manager is unavailable");
    });
    const modelControl = {
      currentHostId: () => null,
      clientForHost: vi.fn(() => null),
      inspectHarness,
      inspectThread: vi.fn(),
      inspectThreadCommands: vi.fn(async () => ({ commands: [] })),
      inspectThreadUsage: vi.fn(),
      subscribeThreadUsage: () => () => undefined,
    };
    const { installRendererBindingProbe } = await import("../src/renderer-binding-probe.js");
    const probe = installRendererBindingProbe({
      enabledAgents: ["codex", "pi"],
      defaultAgent: "codex",
    });
    probe.setAdapter(
      { state: "ready", reason: "ready", modelUpdates: 0, hook: "request-bridge" },
      undefined,
      undefined,
      modelControl as never,
    );
    await Promise.resolve();
    const diagnostics = testState.getConnectionDiagnostics?.();
    expect(diagnostics?.snapshot().hosts.find(({ hostId }) => hostId === "local")?.agents).toEqual(
      [],
    ); // An unresolved Host has no invented plugin directory.
    expect(inspectHarness).not.toHaveBeenCalled();
  });
  it("includes discovered remote Hosts when the active Composer route is ambiguous", async () => {
    installFakeBrowser();
    const local = { listHarnessPlugins, inspectHarness: vi.fn(async () => readyInspection()) };
    const remote = { listHarnessPlugins, inspectHarness: vi.fn(async () => readyInspection()) };
    const { installRendererBindingProbe } = await import("../src/renderer-binding-probe.js");
    const probe = installRendererBindingProbe({
      enabledAgents: ["codex", "pi"],
      defaultAgent: "codex",
    });
    probe.setAdapter(
      { state: "ready", reason: "ready", modelUpdates: 0, hook: "request-bridge" },
      undefined,
      undefined,
      {
        currentHostId: () => null,
        knownHostIds: () => ["local", "remote-ssh-discovered:linux"],
        clientForHost: (hostId: string) => (hostId === "local" ? local : remote),
      } as never,
    );
    const diagnostics = testState.getConnectionDiagnostics?.();
    await diagnostics?.refresh();
    expect(remote.inspectHarness).toHaveBeenCalledWith(
      { harnessId: "pi", refresh: true, purpose: "availability" },
      expect.anything(),
    );
    expect(diagnostics?.snapshot().hosts.map(({ hostId }) => hostId)).toEqual([
      "local",
      "remote-ssh-discovered:linux",
    ]);
    expect(
      diagnostics?.snapshot().hosts[1]?.agents.find(({ agent }) => agent === "pi"),
    ).toMatchObject({ availability: "ready", error: null });
  });

  it("excludes the reserved durable Host from connection diagnostics even when active or listed", async () => {
    installFakeBrowser();
    const local = { listHarnessPlugins, inspectHarness: vi.fn(async () => readyInspection()) };
    const durable = { listHarnessPlugins: vi.fn(), inspectHarness: vi.fn() };
    const { installRendererBindingProbe } = await import("../src/renderer-binding-probe.js");
    const probe = installRendererBindingProbe({
      enabledAgents: ["codex", "pi"],
      defaultAgent: "codex",
    });
    probe.setAdapter(
      { state: "ready", reason: "ready", modelUpdates: 0, hook: "request-bridge" },
      undefined,
      undefined,
      {
        currentHostId: () => "durable",
        knownHostIds: () => ["local", "durable"],
        clientForHost: (hostId: string) => (hostId === "durable" ? durable : local),
      } as never,
    );
    const diagnostics = testState.getConnectionDiagnostics?.();
    await diagnostics?.refresh();
    expect(diagnostics?.snapshot().hosts.map(({ hostId }) => hostId)).toEqual(["local"]);
    expect(durable.listHarnessPlugins).not.toHaveBeenCalled();
    expect(durable.inspectHarness).not.toHaveBeenCalled();
    probe.dispose();
  });

  it("reports a disconnected Host and ignores its late availability reply without affecting local", async () => {
    installFakeBrowser();
    const pending = Promise.withResolvers<ReturnType<typeof readyInspection>>();
    const local = {
      listHarnessPlugins,
      inspectHarness: vi.fn(async () => readyInspection()),
      inspectThread: vi.fn(async () => ({ owner: "codex", locked: true })),
      inspectThreadCommands: vi.fn(async () => ({ commands: [] })),
      inspectThreadUsage: vi.fn(async () => ({ threadId: "thread-a", usage: null })),
      subscribeThreadUsage: () => () => undefined,
    };
    const remote = {
      ...local,
      inspectHarness: vi.fn(async (input: { harnessId: string }) =>
        input.harnessId === "pi" ? pending.promise : readyInspection(),
      ),
    };
    let connected = true;
    const modelControl = {
      ...remote,
      currentHostId: () => "remote-ssh-discovered:linux",
      clientForHost: (hostId: string) => (hostId === "local" ? local : connected ? remote : null),
    };
    const { installRendererBindingProbe } = await import("../src/renderer-binding-probe.js");
    const probe = installRendererBindingProbe({
      enabledAgents: ["codex", "pi"],
      defaultAgent: "codex",
    });
    probe.setAdapter(
      { state: "ready", reason: "ready", modelUpdates: 0, hook: "request-bridge" },
      undefined,
      undefined,
      modelControl as never,
    );
    await vi.waitFor(() => expect(remote.inspectHarness).toHaveBeenCalled());
    connected = false;
    const diagnostics = testState.getConnectionDiagnostics?.();
    await diagnostics?.refresh();
    pending.resolve(readyInspection());
    await Promise.resolve();
    await Promise.resolve();
    const hosts = diagnostics?.snapshot().hosts;
    expect(
      hosts
        ?.find(({ hostId }) => hostId === "remote-ssh-discovered:linux")
        ?.agents.find(({ agent }) => agent === "pi"),
    ).toMatchObject({ availability: "error", error: { code: "unavailable", retryable: true } });
    expect(
      hosts?.find(({ hostId }) => hostId === "local")?.agents.find(({ agent }) => agent === "pi"),
    ).toMatchObject({ availability: "ready", error: null });
  });

  it("skips editor text/IME mutations but retains visibility and structural reconciliation", async () => {
    installFakeBrowser();
    const { installRendererBindingProbe } = await import("../src/renderer-binding-probe.js");
    const { reconcileComposerNativeControls } = await import("../src/renderer-composer-dom.js");
    installRendererBindingProbe({ enabledAgents: ["codex"], defaultAgent: "codex" });
    const notify = testState.notifyMutations;
    assert(notify);
    const reconcile = vi.mocked(reconcileComposerNativeControls);
    const flushFrame = () => {
      for (const callback of testState.animationFrames.splice(0)) callback(performance.now());
    };
    reconcile.mockClear();
    const text = { nodeType: 3, parentElement: testState.editor } as unknown as Text;
    const mutation = (type: MutationRecordType, target: Node) =>
      ({ type, target, addedNodes: [], removedNodes: [] }) as unknown as MutationRecord;

    // Text replacement and rich-text paragraph edits are also childList changes.
    for (let index = 0; index < 10; index += 1) {
      notify([mutation("characterData", text), mutation("childList", testState.editor)]);
      await Promise.resolve();
    }
    expect(reconcile).not.toHaveBeenCalled();
    expect(testState.animationFrames).toHaveLength(0);

    notify([mutation("attributes", testState.editor)]);
    notify([mutation("attributes", testState.editor)]);
    await Promise.resolve();
    expect(reconcile).not.toHaveBeenCalled();
    expect(testState.animationFrames).toHaveLength(1);
    flushFrame();
    expect(reconcile).toHaveBeenCalledTimes(1);
    reconcile.mockClear();

    // Replacement/removal happens on the editor's parent, outside its contents.
    const parent = Object.assign(Object.create(Element.prototype), { nodeType: 1 });
    notify([mutation("childList", parent)]);
    flushFrame();
    expect(reconcile).toHaveBeenCalledTimes(1);
    reconcile.mockClear();

    // Never drop a real structural change mixed into the same observer batch.
    notify([
      mutation("characterData", text),
      mutation("childList", parent),
      mutation("childList", testState.editor),
    ]);
    flushFrame();
    expect(reconcile).toHaveBeenCalledTimes(1);
  });

  it("does not refresh sidebar ownership during unchanged Host reconciliation, but refreshes on a Host switch", async () => {
    installFakeBrowser();
    let hostId = "local";
    const subscriptions = new Set<string>();
    const host = {
      listHarnessPlugins: async () => ({ plugins: [] }),
      inspectThread: vi.fn(async () => ({ owner: "codex", locked: true })),
      inspectThreadCommands: async () => ({ commands: [] }),
      inspectThreadUsage: async () => ({ threadId: "thread-a", usage: null }),
      subscribeThreadUsage: () => {
        const subscribedHost = hostId;
        subscriptions.add(subscribedHost);
        return () => subscriptions.delete(subscribedHost);
      },
    };
    const { installRendererBindingProbe } = await import("../src/renderer-binding-probe.js");
    const probe = installRendererBindingProbe({ enabledAgents: ["codex"], defaultAgent: "codex" });
    probe.setAdapter(
      { state: "ready", reason: "ready", modelUpdates: 0, hook: "request-bridge" },
      undefined,
      undefined,
      { currentHostId: () => hostId, clientForHost: () => host } as never,
    );
    const getAgent = testState.sidebarOptions?.getLocalAgent;
    assert(getAgent);
    await vi.waitFor(() =>
      expect(getAgent({ hostId: "local", threadId: "thread-a", draftId: null })).toBe("codex"),
    );
    const notify = testState.notifyMutations;
    assert(notify);
    const reconcile = () => {
      notify([
        {
          type: "attributes",
          target: testState.editor,
          addedNodes: [],
          removedNodes: [],
        } as unknown as MutationRecord,
      ]);
      for (const callback of testState.animationFrames.splice(0)) callback(performance.now());
    };
    testState.sidebarRefresh.mockClear();
    for (let index = 0; index < 10; index += 1) reconcile();
    expect(testState.sidebarRefresh).not.toHaveBeenCalled();

    expect([...subscriptions]).toEqual(["local"]);
    hostId = "remote";
    reconcile();
    expect(testState.sidebarRefresh).toHaveBeenCalled();
    expect([...subscriptions]).toEqual(["remote"]);
    await vi.waitFor(() =>
      expect(getAgent({ hostId: "remote", threadId: "thread-a", draftId: null })).toBe("codex"),
    );
  });

  it("refreshes sidebar ownership when a mounted Host disconnects or replaces its client without changing Host ID", async () => {
    installFakeBrowser();
    const unsubscribe = vi.fn();
    const host = {
      listHarnessPlugins: async () => ({ plugins: [] }),
      inspectThread: async () => ({ owner: "codex", locked: true }),
      inspectThreadCommands: async () => ({ commands: [] }),
      inspectThreadUsage: async () => ({ threadId: "thread-a", usage: null }),
      subscribeThreadUsage: vi.fn(() => unsubscribe),
    };
    let client: typeof host | null = host;
    const { installRendererBindingProbe } = await import("../src/renderer-binding-probe.js");
    const probe = installRendererBindingProbe({ enabledAgents: ["codex"], defaultAgent: "codex" });
    probe.setAdapter(
      { state: "ready", reason: "ready", modelUpdates: 0, hook: "request-bridge" },
      undefined,
      undefined,
      { currentHostId: () => "local", clientForHost: () => client } as never,
    );
    await vi.waitFor(() =>
      expect(
        testState.sidebarOptions?.getLocalAgent?.({
          hostId: "local",
          threadId: "thread-a",
          draftId: null,
        }),
      ).toBe("codex"),
    );
    const notify = testState.notifyMutations;
    assert(notify);
    const reconcile = () => {
      notify([
        {
          type: "attributes",
          target: testState.editor,
          addedNodes: [],
          removedNodes: [],
        } as unknown as MutationRecord,
      ]);
      for (const callback of testState.animationFrames.splice(0)) callback(performance.now());
    };
    for (const next of [null, { ...host }]) {
      testState.sidebarRefresh.mockClear();
      client = next;
      reconcile();
      expect(testState.sidebarRefresh).toHaveBeenCalledOnce();
      testState.sidebarRefresh.mockClear();
      reconcile();
      expect(testState.sidebarRefresh).not.toHaveBeenCalled();
    }
    expect(unsubscribe).toHaveBeenCalledOnce();
    expect(host.subscribeThreadUsage).toHaveBeenCalledTimes(2);
  });

  it("renders a restarted Claude Thread's quota push after Composer polling has stopped", async () => {
    vi.useFakeTimers();
    try {
      installFakeBrowser();
      const usage = { totalTokens: 120 };
      const quota: AccountCreditsSnapshot = { usedPercent: 10, periodType: "five_hour" };
      let accountCredits: AccountCreditsSnapshot | undefined;
      let notifyUsage: ((notification: unknown) => void) | undefined;
      const sendRequest = vi.fn(async (method: string, params: unknown) => {
        if (method !== THREAD_USAGE_INSPECT_METHOD) throw new Error(`Unexpected method ${method}`);
        return {
          threadId: (params as { threadId: string }).threadId,
          usage,
          accountCreditsSupported: true,
          accountCredits,
        };
      });
      const client = createRendererModelClient([
        {
          sendRequest,
          addNotificationCallback: (methods, callback) => {
            if (methods.includes(THREAD_USAGE_UPDATED_METHOD)) notifyUsage = callback;
            return () => undefined;
          },
        },
      ]);
      assert(client);
      const inspection = readyInspection();
      const host = {
        ...client,
        listHarnessPlugins,
        inspectHarness: async () => inspection,
        inspectThread: async () => ({
          owner: "external" as const,
          harnessId: harnessIdSchema.parse("claude-code"),
          transportModelId:
            "codexhost/claude-code-native@claude-model-v1.b3B1cw@bypassPermissions@auto",
          effectiveModel: inspection.catalog.defaultModel,
          history: inspection.capabilities.history,
          locked: true as const,
          usage,
        }),
        inspectThreadCommands: async () => ({ commands: [] }),
      };
      const { installRendererBindingProbe } = await import("../src/renderer-binding-probe.js");
      const probe = installRendererBindingProbe({ enabledAgents: ["codex", "claude-code"] });
      try {
        probe.setAdapter(
          { state: "ready", reason: "ready", modelUpdates: 0, hook: "request-bridge" },
          undefined,
          undefined,
          { ...host, currentHostId: () => "local", clientForHost: () => host },
        );
        const usageReads = () =>
          sendRequest.mock.calls.filter(([method]) => method === THREAD_USAGE_INSPECT_METHOD)
            .length;
        await vi.advanceTimersByTimeAsync(24_000);
        expect(usageReads()).toBe(7); // Initial read and one pass of the six backoff delays.
        await vi.advanceTimersByTimeAsync(16_000);
        expect(usageReads()).toBe(7);
        expect(testState.renderedCredits).toBeNull();

        // The slow account inspection completed without a Turn or native token update.
        accountCredits = quota;
        assert(notifyUsage);
        notifyUsage({ method: THREAD_USAGE_UPDATED_METHOD, params: { threadId: "thread-a" } });
        await vi.advanceTimersByTimeAsync(16_000);
        expect(testState.renderedCredits).toEqual(quota);
        expect(usageReads()).toBe(8); // Notification-triggered read, not renewed polling.

        const push = async (threadId: string) => {
          notifyUsage?.({ method: THREAD_USAGE_UPDATED_METHOD, params: { threadId } });
          await vi.advanceTimersByTimeAsync(0);
        };
        const displayed = testState.renderedCredits;
        await push("thread-a");
        expect(usageReads()).toBe(9);
        expect(testState.renderedCredits).toBe(displayed);
        await push("unmounted");
        expect(usageReads()).toBe(9);

        accountCredits = { ...quota, creditBalance: { balance: 12 } };
        await push("thread-a");
        expect(testState.renderedCredits).toEqual(accountCredits);

        const restore = unpublishEditor();
        const previous = accountCredits;
        accountCredits = { ...quota, usedPercent: 40 };
        await push("thread-a");
        accountCredits = undefined;
        await push("thread-a");
        expect(testState.renderedCredits).toEqual(previous);
        restore();
        scanComposer();
        expect(testState.renderedCredits).toBeNull();
      } finally {
        probe.dispose();
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not rediscover the request route for unrelated sidebar rows", async () => {
    installFakeBrowser();
    const host = {
      listHarnessPlugins,
      inspectHarness: vi.fn(async () => readyInspection()),
      inspectThread: vi.fn(async () => ({ owner: "codex", locked: true })),
      inspectThreadCommands: vi.fn(async () => ({ commands: [] })),
      inspectThreadUsage: vi.fn(async () => ({
        threadId: "thread-a",
        usage: null,
        accountCredits: null,
      })),
      subscribeThreadUsage: () => () => undefined,
    };
    const currentHostId = vi.fn(() => "local");
    const { installRendererBindingProbe } = await import("../src/renderer-binding-probe.js");
    const probe = installRendererBindingProbe({ enabledAgents: ["codex"], defaultAgent: "codex" });
    probe.setAdapter(
      { state: "ready", reason: "ready", modelUpdates: 0, hook: "request-bridge" },
      undefined,
      undefined,
      { ...host, currentHostId, clientForHost: () => host } as never,
    );
    const getAgent = testState.sidebarOptions?.getLocalAgent;
    assert(getAgent);
    await vi.waitFor(() =>
      expect(getAgent({ hostId: "local", threadId: "thread-a", draftId: null })).toBe("codex"),
    );
    currentHostId.mockClear();
    for (let index = 0; index < 77; index += 1) {
      expect(
        getAgent({ hostId: "local", threadId: `unrelated-${index}`, draftId: null }),
      ).toBeNull();
    }
    expect(currentHostId).not.toHaveBeenCalled();
    expect(getAgent({ hostId: "local", threadId: "thread-a", draftId: null })).toBe("codex");
    expect(currentHostId).toHaveBeenCalledTimes(1);
    currentHostId.mockReturnValue("remote-host");
    expect(getAgent({ hostId: "local", threadId: "thread-a", draftId: null })).toBeNull();
  });

  it.each([
    { description: "keeps the confirmed Fast pair through refresh", advertised: true },
    { description: "rejects an unadvertised tier even for the same Model ID", advertised: false },
  ])("uses the live Thread Session catalog and $description", async ({ advertised }) => {
    installFakeBrowser();
    const normal = harnessModelRefSchema.parse({ id: "model-alpha" });
    const fast = harnessModelRefSchema.parse({ id: normal.id, serviceTier: "priority" });
    const liveNormal = harnessModelRefSchema.parse({ id: "model-alpha.with-context" });
    const liveFast = harnessModelRefSchema.parse({ id: liveNormal.id, serviceTier: "priority" });
    const confirmed = advertised
      ? liveFast
      : harnessModelRefSchema.parse({ id: normal.id, serviceTier: "ultrafast" });
    const initialCatalog = {
      models: [{ ref: normal, fastModel: fast, label: "Alpha" }],
      defaultModel: normal,
      thinkingOptions: [],
    };
    const confirmedCatalog = advertised
      ? {
          ...initialCatalog,
          models: [{ ref: liveNormal, fastModel: liveFast, label: "Alpha with context" }],
          defaultModel: liveNormal,
        }
      : initialCatalog;
    let catalog: HarnessModelCatalog = initialCatalog;
    let effectiveModel = normal;
    let enabled = true;
    let directoryChanged: (() => void) | undefined;
    const host = {
      listHarnessPlugins: async () => (enabled ? listHarnessPlugins() : { plugins: [] }),
      subscribeHarnessInspectionChanged: (listener: (id: string, changed: boolean) => void) => {
        directoryChanged = () => listener("claude-code", true);
        return () => {
          directoryChanged = undefined;
        };
      },
      inspectHarness: async () => readyInspection("catalog-only"),
      inspectThread: async () => ({
        owner: "external" as const,
        harnessId: "claude-code",
        transportModelId:
          "codexhost/claude-code-native@claude-model-v1.b3B1cw@bypassPermissions@auto",
        effectiveModel,
        catalog,
        history: { fork: true, forkAcrossCwd: false, rollbackLastTurn: true },
        locked: true,
      }),
      inspectThreadCommands: async () => ({ commands: [] }),
      inspectThreadUsage: async () => ({ threadId: "thread-a", usage: null }),
      selectThreadModel: vi.fn(async () => {
        catalog = confirmedCatalog;
        effectiveModel = confirmed;
        return { effectiveModel };
      }),
    };
    const { installRendererBindingProbe } = await import("../src/renderer-binding-probe.js");
    const probe = installRendererBindingProbe({
      enabledAgents: ["codex", "claude-code"],
      defaultAgent: "codex",
    });
    probe.setAdapter(
      { state: "ready", reason: "ready", modelUpdates: 0, hook: "request-bridge" },
      undefined,
      () => true,
      { currentHostId: () => "local", clientForHost: () => host } as never,
    );
    const latest = () => testState.renderedModelViews.at(-1);
    try {
      await vi.waitFor(() => expect(latest()).toMatchObject({ status: "ready", selected: normal }));
      expect(latest()?.catalog).toEqual(initialCatalog);
      const { selectModel, refreshModels } = testState;
      assert(selectModel && refreshModels);
      selectModel(harnessModelRefKey(fast));
      expect(host.selectThreadModel).toHaveBeenCalledWith({ threadId: "thread-a", model: fast });
      if (!advertised) {
        await vi.waitFor(() =>
          expect(latest()).toMatchObject({
            status: "error",
            error: "External Harness activated a Model outside the current catalog",
            selectionRejected: "model",
            selected: normal,
          }),
        );
        expect(latest()?.catalog).toEqual(initialCatalog);
        expect(probe.lockedSelection()?.model).toEqual(normal);
        return;
      }
      await vi.waitFor(() =>
        expect(latest()).toMatchObject({ status: "ready", selected: liveFast }),
      );
      expect(latest()?.catalog).toEqual(confirmedCatalog);
      expect(probe.lockedSelection()?.model).toEqual(liveFast);

      const refreshedCatalog = {
        ...confirmedCatalog,
        models: [
          ...confirmedCatalog.models,
          ...readyInspection("another-session-model").catalog.models,
        ],
      };
      catalog = refreshedCatalog;
      refreshModels();
      expect(latest()?.refreshing).toBe(true);
      await vi.waitFor(() => expect(latest()?.refreshing).not.toBe(true));
      expect(latest()).toMatchObject({ status: "ready", selected: liveFast });
      expect(latest()?.catalog).toEqual(refreshedCatalog);
      const agents = () => testState.getConnectionDiagnostics?.()?.snapshot().hosts[0]?.agents;
      enabled = false;
      directoryChanged?.();
      await vi.waitFor(() => expect(agents()).toEqual([]));
      enabled = true;
      directoryChanged?.();
      await vi.waitFor(() => {
        expect(agents()?.[0]?.availability).toBe("ready");
        expect(latest()).toMatchObject({ status: "ready", selected: liveFast });
      });
      expect(probe.lockedSelection()?.model).toEqual(liveFast);
    } finally {
      probe.dispose();
    }
  });

  it("keeps the latest catalog selectable until a locked Thread explicitly replaces its missing Model", async () => {
    installFakeBrowser();
    const oldModel = harnessModelRefSchema.parse({ id: "claude-model-v1.b3B1cw" });
    const inspection = {
      ...readyInspection("claude-model-v1.c29ubmV0"),
      permissionModes: {
        modes: [{ id: "bypassPermissions", label: "Bypass permissions" }],
        defaultModeId: "bypassPermissions",
      },
    };
    inspection.capabilities.configuration.selectThinkingOption = true;
    inspection.capabilities.configuration.selectPermissionMode = true;
    const newModel = inspection.catalog.defaultModel;
    let resolveSelection!: (state: { effectiveModel: typeof newModel }) => void;
    const host = {
      listHarnessPlugins,
      inspectHarness: vi.fn(async () => inspection),
      inspectThread: vi.fn(async () => ({
        owner: "external" as const,
        harnessId: "claude-code",
        transportModelId:
          "codexhost/claude-code-native@claude-model-v1.b3B1cw@bypassPermissions@auto",
        effectiveModel: oldModel,
        history: { fork: true, forkAcrossCwd: false, rollbackLastTurn: true },
        locked: true,
      })),
      inspectThreadCommands: vi.fn(async () => ({ commands: [] })),
      inspectThreadUsage: vi.fn(async () => ({
        threadId: "thread-a",
        usage: null,
        accountCredits: null,
      })),
      selectThreadModel: vi
        .fn()
        .mockRejectedValueOnce(new Error("Model selection failed"))
        .mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              resolveSelection = resolve;
            }),
        ),
      subscribeThreadUsage: () => () => undefined,
    };
    const modelControl = {
      ...host,
      currentHostId: () => "local",
      clientForHost: () => host,
    };
    const applyAgent = vi.fn(() => true);
    const { installRendererBindingProbe } = await import("../src/renderer-binding-probe.js");
    const probe = installRendererBindingProbe({
      enabledAgents: ["codex", "claude-code"],
      defaultAgent: "codex",
    });
    probe.setAdapter(
      { state: "ready", reason: "ready", modelUpdates: 0, hook: "request-bridge" },
      undefined,
      applyAgent,
      modelControl as never,
    );
    const expectSubmissionBlocked = (blocked: boolean) => {
      const preventDefault = vi.fn();
      const stopImmediatePropagation = vi.fn();
      const submit = testState.documentListeners.get("submit");
      assert(submit);
      submit({
        target: testState.composer,
        preventDefault,
        stopImmediatePropagation,
      } as unknown as Event);
      expect(preventDefault).toHaveBeenCalledTimes(blocked ? 1 : 0);
      expect(stopImmediatePropagation).toHaveBeenCalledTimes(blocked ? 1 : 0);
    };
    const expectRecoverableView = (error: string, selectionRejected: boolean) => {
      const view = testState.renderedModelViews.at(-1);
      assert(view);
      expect(view).toMatchObject({
        status: "error",
        catalog: inspection.catalog,
        selected: oldModel,
        thinkingSelectionSupported: true,
        error,
      });
      expect(isRendererModelPickerDisabled(view)).toBe(false);
      // Only a rejected user choice pops the picker notice; a catalog mismatch does not.
      expect(rendererModelSelectionFailed(view)).toBe(selectionRejected);
      expect(view.selectionRejected).toBe(selectionRejected ? "model" : undefined);
      expect(typeof view.selectionErrorId).toBe(selectionRejected ? "number" : "undefined");
      expect(probe.lockedSelection()?.model).toEqual(oldModel);
      expectSubmissionBlocked(true);
    };

    await vi.waitFor(() => {
      expectRecoverableView("Existing Thread Model is absent from the current Catalog", false);
    });
    expect(host.selectThreadModel).not.toHaveBeenCalled();
    expect(applyAgent).not.toHaveBeenCalled();

    const selectModel = testState.selectModel;
    assert(selectModel);
    selectModel(newModel.id);
    await vi.waitFor(() => expectRecoverableView("Model selection failed", true));
    expect(host.selectThreadModel).toHaveBeenCalledExactlyOnceWith({
      threadId: "thread-a",
      model: newModel,
    });

    selectModel(newModel.id);
    expect(testState.renderedModelViews.at(-1)).toMatchObject({
      status: "selecting",
      selected: oldModel,
    });
    expect(testState.renderedModelViews.at(-1)).not.toHaveProperty("selectionRejected");
    expect(probe.lockedSelection()?.model).toEqual(oldModel);
    expectSubmissionBlocked(true);
    resolveSelection({ effectiveModel: newModel });
    await vi.waitFor(() => {
      expect(testState.renderedModelViews.at(-1)).toMatchObject({
        status: "ready",
        catalog: inspection.catalog,
        selected: newModel,
      });
    });
    expect(testState.renderedModelViews.at(-1)).not.toHaveProperty("selectionRejected");
    expect(testState.renderedModelViews.at(-1)).not.toHaveProperty("selectionErrorId");
    expect(host.selectThreadModel).toHaveBeenCalledTimes(2);
    expect(probe.lockedSelection()?.model).toEqual(newModel);
    expectSubmissionBlocked(false);
    expect(applyAgent).not.toHaveBeenCalled();
  });

  it("marks each rejected Thinking choice with a new notice id and keeps the confirmed option", async () => {
    installFakeBrowser();
    const model = harnessModelRefSchema.parse({ id: "claude-model-v1.b3B1cw" });
    const high = harnessThinkingOptionIdSchema.parse("high");
    const ultracode = harnessThinkingOptionIdSchema.parse("ultracode");
    const inspection = readyInspection(model.id);
    inspection.capabilities.configuration.selectThinkingOption = true;
    const catalog = {
      ...inspection.catalog,
      models: [{ ref: model, label: "Haiku", supportedThinkingOptionIds: [high, ultracode] }],
      thinkingOptions: [
        { id: high, label: "High" },
        { id: ultracode, label: "Ultracode" },
      ],
      defaultThinkingOptionId: high,
    };
    const rejection =
      "Claude Code reports Ultracode is unavailable for the selected Model; choose another Model or Thinking option";
    const host = {
      inspectHarness: vi.fn(async () => ({ ...inspection, catalog })),
      inspectThread: vi.fn(async () => ({
        owner: "external" as const,
        harnessId: "claude-code",
        transportModelId:
          "codexhost/claude-code-native@claude-model-v1.b3B1cw@bypassPermissions@high",
        effectiveModel: model,
        effectiveThinkingOptionId: high,
        history: { fork: true, forkAcrossCwd: false, rollbackLastTurn: true },
        locked: true,
      })),
      inspectThreadCommands: vi.fn(async () => ({ commands: [] })),
      inspectThreadUsage: vi.fn(async () => ({
        threadId: "thread-a",
        usage: null,
        accountCredits: null,
      })),
      selectThreadThinking: vi.fn(async () => {
        throw new Error(rejection);
      }),
      subscribeThreadUsage: () => () => undefined,
    };
    const modelControl = {
      ...host,
      currentHostId: () => "local",
      clientForHost: () => host,
    };
    const { installRendererBindingProbe } = await import("../src/renderer-binding-probe.js");
    const probe = installRendererBindingProbe({
      enabledAgents: ["codex", "claude-code"],
      defaultAgent: "codex",
    });
    probe.setAdapter(
      { state: "ready", reason: "ready", modelUpdates: 0, hook: "request-bridge" },
      undefined,
      vi.fn(() => true),
      modelControl as never,
    );
    await vi.waitFor(() => {
      expect(testState.renderedModelViews.at(-1)).toMatchObject({
        status: "ready",
        selected: model,
        selectedThinkingOptionId: high,
      });
    });

    const rejectedView = async (): Promise<RendererModelControlView> => {
      const selectThinking = testState.selectThinking;
      assert(selectThinking);
      const rendered = testState.renderedModelViews.length;
      selectThinking(ultracode);
      await vi.waitFor(() => {
        expect(testState.renderedModelViews.length).toBeGreaterThan(rendered);
        expect(testState.renderedModelViews.at(-1)).toMatchObject({ status: "error" });
      });
      const view = testState.renderedModelViews.at(-1);
      assert(view);
      expect(view).toMatchObject({
        status: "error",
        selected: model,
        selectedThinkingOptionId: high,
        error: rejection,
        selectionRejected: "thinking",
      });
      expect(rendererModelSelectionFailed(view)).toBe(true);
      expect(isRendererModelPickerDisabled(view)).toBe(false);
      return view;
    };

    const first = await rejectedView();
    const second = await rejectedView();
    expect(host.selectThreadThinking).toHaveBeenCalledTimes(2);
    expect(host.selectThreadThinking).toHaveBeenLastCalledWith({
      threadId: "thread-a",
      thinkingOptionId: ultracode,
    });
    // Same choice, same message: only the id tells the picker to show the notice again.
    expect(second.selectionErrorId).toBeGreaterThan(first.selectionErrorId ?? Infinity);
  });

  it("routes Session import to the current remote Composer Host", async () => {
    installFakeBrowser();
    const local = {
      listHarnessPlugins,
      inspectHarness: vi.fn(async () => readyInspection()),
      listSessionImportSources: vi.fn(async () => ({
        harnesses: [
          { harnessId: harnessIdSchema.parse("deepseek-harness"), name: "DeepSeek Harness" },
        ],
      })),
      listHarnessSessions: vi.fn(async () => ({ candidates: [] })),
      importHarnessSession: vi.fn(async () => ({ threadId: "local-thread" })),
    };
    const remote = {
      listHarnessPlugins,
      inspectHarness: vi.fn(async () => readyInspection()),
      listSessionImportSources: vi.fn(async () => ({
        harnesses: [
          { harnessId: harnessIdSchema.parse("deepseek-harness"), name: "DeepSeek Harness" },
        ],
      })),
      listHarnessSessions: vi.fn(),
      importHarnessSession: vi.fn(),
    };
    let currentHostId: string | null = "remote-1";
    const modelControl = {
      ...remote,
      currentHostId: () => currentHostId,
      clientForHost: vi.fn((hostId: string) => (hostId === "local" ? local : remote)),
      inspectThread: vi.fn(),
      inspectThreadCommands: vi.fn(async () => ({ commands: [] })),
      inspectThreadUsage: vi.fn(),
      subscribeThreadUsage: () => () => undefined,
    };
    const { installRendererBindingProbe } = await import("../src/renderer-binding-probe.js");
    const probe = installRendererBindingProbe({
      enabledAgents: ["codex", "deepseek-harness"],
      defaultAgent: "codex",
    });
    probe.setAdapter(
      { state: "ready", reason: "ready", modelUpdates: 0, hook: "request-bridge" },
      undefined,
      undefined,
      modelControl as never,
    );

    const client = testState.getSessionImportClient?.();
    if (!client) throw new Error("Remote Session import client was not installed");
    expect(client.hostId).toBe("remote-1");
    await client.listSessionImportSources();
    await client.listHarnessSessions({ harnessId: harnessIdSchema.parse("pi") });
    await client.importHarnessSession({
      harnessId: harnessIdSchema.parse("pi"),
      nativeSessionId: "native-session",
    });

    expect(modelControl.clientForHost).toHaveBeenCalledWith("remote-1");
    expect(remote.listSessionImportSources).toHaveBeenCalledOnce();
    expect(remote.listHarnessSessions).toHaveBeenCalledWith({ harnessId: "pi" });
    expect(remote.importHarnessSession).toHaveBeenCalledWith({
      harnessId: "pi",
      nativeSessionId: "native-session",
    });
    expect(local.listSessionImportSources).not.toHaveBeenCalled();
    expect(local.listHarnessSessions).not.toHaveBeenCalled();
    expect(local.importHarnessSession).not.toHaveBeenCalled();
    currentHostId = null;
    expect(testState.getSessionImportClient?.()).toBeNull();
    const selected = testState.getSessionImportClient?.("remote-1");
    expect(selected?.hostId).toBe("remote-1");
    await selected?.listSessionImportSources();
    expect(remote.listSessionImportSources).toHaveBeenCalledTimes(2);
    expect(local.listSessionImportSources).not.toHaveBeenCalled();
    modelControl.clientForHost.mockReturnValueOnce(null as never);
    expect(testState.getSessionImportClient?.("remote-1")).toBeNull();
  });

  it("invalidates and refreshes a stale managed Web capability after open fails", async () => {
    installFakeBrowser();
    let dshAvailable = true;
    let dshInspections = 0;
    const local = {
      listHarnessPlugins,
      inspectHarness: vi.fn(async ({ harnessId }: { harnessId: string }) => {
        if (harnessId !== "deepseek-harness") return readyInspection();
        dshInspections += 1;
        return dshAvailable
          ? { ...readyInspection("deepseek-model-v1.bW9kZWw"), webUi: { open: true as const } }
          : {
              status: "unavailable" as const,
              error: { code: "processExited", message: "managed DSH exited", retryable: true },
            };
      }),
      openHarnessWebUi: vi.fn(async () => {
        throw new Error("managed DSH exited");
      }),
      inspectThread: vi.fn(),
      inspectThreadCommands: vi.fn(async () => ({ commands: [] })),
      inspectThreadUsage: vi.fn(),
      subscribeThreadUsage: () => () => undefined,
    };
    const modelControl = {
      ...local,
      currentHostId: () => "local",
      clientForHost: vi.fn(() => local),
    };
    const { installRendererBindingProbe } = await import("../src/renderer-binding-probe.js");
    const probe = installRendererBindingProbe({
      enabledAgents: ["codex", "deepseek-harness"],
      defaultAgent: "codex",
    });
    probe.setAdapter(
      { state: "ready", reason: "ready", modelUpdates: 0, hook: "request-bridge" },
      undefined,
      undefined,
      modelControl as never,
    );

    await vi.waitFor(() => {
      const diagnostics = testState.getConnectionDiagnostics?.();
      const dsh = diagnostics
        ?.snapshot()
        .hosts.find(({ hostId }) => hostId === "local")
        ?.agents.find(({ agent }) => agent === "deepseek-harness");
      expect(dsh?.webUiAvailable).toBe(true);
    });
    const inspectionsBeforeFailure = dshInspections;
    dshAvailable = false;
    const diagnostics = testState.getConnectionDiagnostics?.();
    await expect(diagnostics?.openWebUi?.("local", "deepseek-harness")).rejects.toThrow(
      "managed DSH exited",
    );
    expect(
      diagnostics
        ?.snapshot()
        .hosts.find(({ hostId }) => hostId === "local")
        ?.agents.find(({ agent }) => agent === "deepseek-harness")?.webUiAvailable,
    ).toBeUndefined();
    await vi.waitFor(() => expect(dshInspections).toBeGreaterThan(inspectionsBeforeFailure));

    probe.dispose();
  });

  it.each(["local", "remote"])(
    "keeps %s Harness operations isolated with an ambiguous global route",
    async (ownerHostId) => {
      installFakeBrowser();
      let globalHostId: string | null = null;
      const local = {
        listHarnessPlugins,
        inspectHarness: vi.fn(async () => readyInspection()),
        inspectThread: vi.fn(async () => ({
          owner: "external" as const,
          harnessId: "claude-code",
          transportModelId:
            "codexhost/claude-code-native@claude-model-v1.b3B1cw@bypassPermissions@auto",
          effectiveModel: harnessModelRefSchema.parse({ id: "claude-model-v1.b3B1cw" }),
          history: { fork: true, forkAcrossCwd: false, rollbackLastTurn: true },
          locked: true,
        })),
        inspectThreadCommands: vi.fn(async () => ({ commands: [] })),
        inspectThreadUsage: vi.fn(async () => ({ threadId: "thread-a", usage: null })),
        selectThreadModel: vi.fn(async ({ model }: { model: unknown }) => ({
          effectiveModel: model,
        })),
      };
      const remote = {
        listHarnessPlugins,
        inspectHarness: vi.fn(async () => {
          throw new Error("Harness unsupported on stock Codex");
        }),
        inspectThread: vi.fn(async () => {
          throw new Error("Thread is not on this Host");
        }),
      };
      const { installRendererBindingProbe } = await import("../src/renderer-binding-probe.js");
      const probe = installRendererBindingProbe({
        enabledAgents: ["codex", "claude-code"],
        defaultAgent: "codex",
      });
      probe.setAdapter(
        {
          state: "installing",
          reason: "draft-routing-policy-unavailable",
          modelUpdates: 0,
          hook: null,
        },
        undefined,
        undefined,
        {
          currentHostId: (composer?: Element) =>
            composer === testState.composer ? ownerHostId : globalHostId,
          clientForHost: (hostId: string) => (hostId === ownerHostId ? local : remote),
          inspectThreadUsage: () => {
            throw new Error("Global client must not be used");
          },
          selectThreadModel: () => {
            throw new Error("Global client must not be used");
          },
        } as never,
      );
      await vi.waitFor(() => expect(testState.renderedModelViews.at(-1)?.status).toBe("ready"));
      for (const hostId of [null, "local", "remote", "local"]) {
        globalHostId = hostId;
        window.dispatchEvent(new Event("codexhost:draft-prewarm-policy-changed"));
        await Promise.resolve();
      }
      await testState
        .getConnectionDiagnostics?.()
        ?.refresh(ownerHostId === "local" ? "remote" : "local");
      testState.selectModel?.("claude-model-v1.b3B1cw");
      await vi.waitFor(() => expect(local.selectThreadModel).toHaveBeenCalled());
      await vi.waitFor(() => expect(testState.renderedModelViews.at(-1)?.status).toBe("ready"));
      expect(local.inspectThread).toHaveBeenCalledWith({ threadId: "thread-a" });
      expect(remote.inspectThread).not.toHaveBeenCalled();
      expect(testState.renderedModelViews.at(-1)?.status).toBe("ready");
      expect(
        testState.sidebarOptions?.getLocalAgent?.({
          hostId: ownerHostId,
          threadId: "thread-a",
          draftId: null,
        }),
      ).toBe("claude-code");
    },
  );

  it("does not let a stale remote Host response mark a locked Claude Model unavailable", async () => {
    installFakeBrowser();
    let currentHostId = "host-a";
    let resolveCatalog!: (value: ReturnType<typeof readyInspection>) => void;
    const pendingCatalog = new Promise<ReturnType<typeof readyInspection>>((resolve) => {
      resolveCatalog = resolve;
    });
    let claudeInspections = 0;
    const hostA = {
      listHarnessPlugins,
      inspectHarness: vi.fn(({ harnessId }: { harnessId: string }) => {
        if (harnessId !== "claude-code") return Promise.resolve(readyInspection());
        claudeInspections += 1;
        return claudeInspections === 1 ? Promise.resolve(readyInspection()) : pendingCatalog;
      }),
      inspectThread: vi.fn(async () => ({
        owner: "external" as const,
        harnessId: "claude-code",
        transportModelId:
          "codexhost/claude-code-native@claude-model-v1.b3B1cw@bypassPermissions@auto",
        effectiveModel: harnessModelRefSchema.parse({ id: "claude-model-v1.b3B1cw" }),
        history: { fork: true, forkAcrossCwd: false, rollbackLastTurn: true },
        locked: true,
      })),
      inspectThreadCommands: vi.fn(async () => ({ commands: [] })),
      inspectThreadUsage: vi.fn(async () => ({
        threadId: "thread-a",
        usage: null,
        accountCredits: null,
      })),
    };
    const genericHostB = {
      listHarnessPlugins,
      inspectHarness: vi.fn(async () => readyInspection("opencodex-model-v1.generic")),
    };
    const modelControl = {
      currentHostId: () => currentHostId,
      clientForHost: vi.fn((hostId: string) => (hostId === "host-a" ? hostA : genericHostB)),
      inspectHarness: genericHostB.inspectHarness,
      inspectThread: vi.fn(),
      inspectThreadCommands: vi.fn(async () => ({ commands: [] })),
      inspectThreadUsage: vi.fn(),
      subscribeThreadUsage: () => () => undefined,
    };
    const { installRendererBindingProbe } = await import("../src/renderer-binding-probe.js");
    const probe = installRendererBindingProbe({
      enabledAgents: ["codex", "claude-code"],
      defaultAgent: "codex",
    });
    probe.setAdapter(
      { state: "ready", reason: "ready", modelUpdates: 0, hook: "request-bridge" },
      undefined,
      undefined,
      modelControl as never,
    );

    await vi.waitFor(() => expect(claudeInspections).toBe(2));
    currentHostId = "host-b";
    resolveCatalog(readyInspection("claude-model-v1.c29ubmV0"));
    await Promise.resolve();
    await Promise.resolve();

    expect(hostA.inspectThread).toHaveBeenCalledWith({ threadId: "thread-a" });
    expect(modelControl.clientForHost).toHaveBeenCalledWith("host-a");
    expect(genericHostB.inspectHarness).not.toHaveBeenCalledWith({ harnessId: "claude-code" });
    expect(testState.renderedModelViews.at(-1)).not.toMatchObject({ status: "error" });
    expect(testState.renderedModelViews).not.toContainEqual(
      expect.objectContaining({
        error: "Existing Thread Model is absent from the current Catalog",
      }),
    );
  });

  it("discards a stale catalog when the selected client changes for the same Host", async () => {
    installFakeBrowser();
    let resolveCatalog!: (value: ReturnType<typeof readyInspection>) => void;
    const pendingCatalog = new Promise<ReturnType<typeof readyInspection>>((resolve) => {
      resolveCatalog = resolve;
    });
    let claudeInspections = 0;
    const originalHost = {
      listHarnessPlugins,
      inspectHarness: vi.fn(
        ({ harnessId }: { harnessId: string }, options?: RendererRequestOptions) => {
          if (harnessId !== "claude-code" || options) return Promise.resolve(readyInspection());
          claudeInspections += 1;
          return pendingCatalog;
        },
      ),
      inspectThread: vi.fn(async () => ({
        owner: "external" as const,
        harnessId: "claude-code",
        transportModelId:
          "codexhost/claude-code-native@claude-model-v1.b3B1cw@bypassPermissions@auto",
        effectiveModel: harnessModelRefSchema.parse({ id: "claude-model-v1.b3B1cw" }),
        history: { fork: true, forkAcrossCwd: false, rollbackLastTurn: true },
        locked: true,
      })),
      inspectThreadCommands: vi.fn(async () => ({ commands: [] })),
      inspectThreadUsage: vi.fn(async () => ({
        threadId: "thread-a",
        usage: null,
        accountCredits: null,
      })),
    };
    const replacementHost = {
      listHarnessPlugins,
      inspectHarness: vi.fn(async () => readyInspection()),
    };
    let selectedHost: typeof originalHost | typeof replacementHost = originalHost;
    const modelControl = {
      currentHostId: () => "host-a",
      clientForHost: vi.fn(() => selectedHost),
      inspectHarness: originalHost.inspectHarness,
      inspectThread: vi.fn(),
      inspectThreadCommands: vi.fn(async () => ({ commands: [] })),
      inspectThreadUsage: vi.fn(),
      subscribeThreadUsage: () => () => undefined,
    };
    const { installRendererBindingProbe } = await import("../src/renderer-binding-probe.js");
    const probe = installRendererBindingProbe({
      enabledAgents: ["codex", "claude-code"],
      defaultAgent: "codex",
    });
    probe.setAdapter(
      { state: "ready", reason: "ready", modelUpdates: 0, hook: "request-bridge" },
      undefined,
      undefined,
      modelControl as never,
    );

    await vi.waitFor(() => expect(claudeInspections).toBe(1));
    selectedHost = replacementHost;
    resolveCatalog(readyInspection("claude-model-v1.c3RhbGU"));
    await Promise.resolve();
    await Promise.resolve();

    expect(testState.renderedModelViews.at(-1)).not.toMatchObject({ status: "error" });
    expect(testState.renderedModelViews).not.toContainEqual(
      expect.objectContaining({
        error: "Existing Thread Model is absent from the current Catalog",
      }),
    );
  });

  it("loads an external catalog for a draft mounted before the Adapter", async () => {
    installFakeBrowser();
    testState.modelTarget = ["default"];
    const hostA = {
      listHarnessPlugins,
      inspectHarness: vi.fn(async () => readyInspection()),
    };
    const modelControl = {
      currentHostId: () => "host-a",
      clientForHost: vi.fn(() => hostA),
      inspectHarness: hostA.inspectHarness,
      inspectThread: vi.fn(),
      inspectThreadCommands: vi.fn(async () => ({ commands: [] })),
      inspectThreadUsage: vi.fn(),
      subscribeThreadUsage: () => () => undefined,
    };
    const applyAgent = vi.fn(() => true);
    const { installRendererBindingProbe } = await import("../src/renderer-binding-probe.js");
    const probe = installRendererBindingProbe({
      enabledAgents: ["codex", "claude-code"],
      defaultAgent: "claude-code",
    });
    probe.setAdapter(
      { state: "ready", reason: "ready", modelUpdates: 0, hook: "request-bridge" },
      undefined,
      applyAgent,
      modelControl as never,
    );

    expect(applyAgent).toHaveBeenCalledWith(
      "claude-code",
      undefined,
      undefined,
      undefined,
      testState.composer,
    );
    await vi.waitFor(() =>
      expect(testState.renderedModelViews.at(-1)).toMatchObject({ status: "ready" }),
    );
    expect(hostA.inspectHarness).toHaveBeenCalledWith({ harnessId: "claude-code" });
  });

  it("reloads a ready draft catalog when the Composer changes Hosts", async () => {
    installFakeBrowser();
    testState.modelTarget = ["default"];
    let hostId = "local";
    const local = { listHarnessPlugins, inspectHarness: vi.fn(async () => readyInspection()) };
    const remoteModelId = "claude-model-v1.c29ubmV0";
    const remote = {
      listHarnessPlugins,
      inspectHarness: vi.fn(async () => readyInspection(remoteModelId)),
    };
    const { installRendererBindingProbe } = await import("../src/renderer-binding-probe.js");
    const probe = installRendererBindingProbe({
      enabledAgents: ["codex", "claude-code"],
      defaultAgent: "claude-code",
    });
    probe.setAdapter(
      { state: "ready", reason: "ready", modelUpdates: 0, hook: "request-bridge" },
      undefined,
      () => true,
      {
        currentHostId: () => hostId,
        clientForHost: (id: string) => (id === "local" ? local : remote),
        subscribeThreadUsage: () => () => undefined,
      } as never,
    );
    await vi.waitFor(() =>
      expect(testState.renderedModelViews.at(-1)).toMatchObject({
        status: "ready",
        selected: readyInspection().catalog.defaultModel,
      }),
    );

    hostId = "remote";
    window.dispatchEvent(new Event("codexhost:draft-prewarm-policy-changed"));
    await vi.waitFor(() =>
      expect(testState.renderedModelViews.at(-1)).toMatchObject({
        status: "ready",
        selected: { id: remoteModelId },
      }),
    );

    hostId = "local";
    window.dispatchEvent(new Event("codexhost:draft-prewarm-policy-changed"));
    await vi.waitFor(() =>
      expect(testState.renderedModelViews.at(-1)).toMatchObject({
        status: "ready",
        selected: readyInspection().catalog.defaultModel,
      }),
    );
  });

  it("reapplies the selected carrier and clears destination prewarm when a draft changes Hosts", async () => {
    installFakeBrowser();
    testState.modelTarget = ["default"];
    let hostId = "local";
    const local = { listHarnessPlugins, inspectHarness: vi.fn(async () => readyInspection()) };
    const remote = { listHarnessPlugins, inspectHarness: vi.fn(async () => readyInspection()) };
    const applyAgent = vi.fn<(agent: string) => boolean>(() => true);
    const { installRendererBindingProbe } = await import("../src/renderer-binding-probe.js");
    const probe = installRendererBindingProbe({
      enabledAgents: ["codex", "claude-code"],
      defaultAgent: "claude-code",
    });
    probe.setAdapter(
      { state: "ready", reason: "ready", modelUpdates: 0, hook: "request-bridge" },
      undefined,
      applyAgent,
      {
        currentHostId: () => hostId,
        clientForHost: (id: string) => (id === "local" ? local : remote),
        subscribeThreadUsage: () => () => undefined,
      } as never,
    );
    await vi.waitFor(() =>
      expect(testState.renderedModelViews.at(-1)).toMatchObject({ status: "ready" }),
    );
    const applicationsBeforeSwitch = applyAgent.mock.calls.length;
    const clearsBeforeSwitch = testState.prewarmClears;

    hostId = "remote";
    window.dispatchEvent(new Event("codexhost:draft-prewarm-policy-changed"));

    await vi.waitFor(() => expect(remote.inspectHarness).toHaveBeenCalled());
    expect(applyAgent.mock.calls.length).toBeGreaterThan(applicationsBeforeSwitch);
    expect(applyAgent.mock.calls.at(-1)?.[0]).toBe("claude-code");
    expect(testState.prewarmClears).toBeGreaterThan(clearsBeforeSwitch);
  });

  it("refreshes only the selected Harness without replacing its ready view in flight", async () => {
    installFakeBrowser();
    testState.modelTarget = ["default"];
    const pending = Promise.withResolvers<ReturnType<typeof readyInspection>>();
    const client = {
      listHarnessPlugins,
      inspectHarness: vi.fn(async ({ refresh }: { refresh?: boolean }) =>
        refresh ? pending.promise : readyInspection(),
      ),
    };
    const { installRendererBindingProbe } = await import("../src/renderer-binding-probe.js");
    const probe = installRendererBindingProbe({
      enabledAgents: ["codex", "claude-code"],
      defaultAgent: "claude-code",
    });
    probe.setAdapter(
      { state: "ready", reason: "ready", modelUpdates: 0, hook: "request-bridge" },
      undefined,
      () => true,
      { currentHostId: () => "local", clientForHost: () => client } as never,
    );
    const latest = () => testState.renderedModelViews.at(-1);
    await vi.waitFor(() => expect(latest()?.status).toBe("ready"));
    const original = readyInspection();
    const refresh = testState.refreshModels;
    assert(refresh);
    refresh();
    refresh();
    expect(latest()).toMatchObject({
      status: "ready",
      refreshing: true,
      catalog: original.catalog,
    });
    expect(client.inspectHarness.mock.calls.flat().filter(({ refresh }) => refresh)).toEqual([
      { harnessId: "claude-code", refresh: true, credentialAccess: "retry" },
    ]);
    pending.resolve({
      ...original,
      catalog: {
        ...original.catalog,
        models: [...original.catalog.models, ...readyInspection("new-model").catalog.models],
      },
    });
    await vi.waitFor(() => expect(latest()?.catalog?.models.at(-1)?.ref.id).toBe("new-model"));
    expect(latest()).toMatchObject({ status: "ready", selected: original.catalog.defaultModel });
    expect(latest()?.refreshing).not.toBe(true);

    client.inspectHarness.mockRejectedValueOnce(new Error("Refresh failed"));
    refresh();
    expect(latest()?.refreshing).toBe(true);
    await vi.waitFor(() => expect(latest()?.refreshing).not.toBe(true));
    expect(latest()?.status).toBe("ready");
    expect(latest()?.catalog?.models.at(-1)?.ref.id).toBe("new-model");
  });

  it.each([
    ["rejects", { reject: "request timed out", availability: "ready" }],
    [
      "is not ready",
      {
        inspection: {
          status: "error",
          error: { code: "unavailable", message: "models failed", retryable: true },
        },
        availability: "error",
      },
    ],
  ] as const)(
    "retries a draft whose first catalog request %s and restores its Model",
    async (_case, failure) => {
      installFakeBrowser();
      testState.modelTarget = ["default"];
      let catalogRequests = 0;
      const client = {
        listHarnessPlugins,
        inspectHarness: vi.fn(async ({ purpose }: { purpose?: string }) => {
          if (purpose === "availability") return emptyInspection();
          catalogRequests += 1;
          if (catalogRequests > 1) return readyInspection();
          if ("reject" in failure) throw new Error(failure.reject);
          return failure.inspection;
        }),
      };
      const { installRendererBindingProbe } = await import("../src/renderer-binding-probe.js");
      const probe = installRendererBindingProbe({
        enabledAgents: ["codex", "claude-code"],
        defaultAgent: "codex",
      });
      probe.setAdapter(
        { state: "ready", reason: "ready", modelUpdates: 0, hook: "request-bridge" },
        undefined,
        () => true,
        { currentHostId: () => "local", clientForHost: () => client } as never,
      );
      const availability = () =>
        testState
          .getConnectionDiagnostics?.()
          ?.snapshot()
          .hosts[0]?.agents.find(({ plugin }) => plugin?.id === "claude-code")?.availability;
      const latest = () => testState.renderedModelViews.at(-1);
      const submitBlocked = () => {
        const preventDefault = vi.fn();
        testState.documentListeners.get("submit")?.({
          target: testState.composer,
          preventDefault,
          stopImmediatePropagation: vi.fn(),
        } as unknown as Event);
        return preventDefault.mock.calls.length > 0;
      };
      await vi.waitFor(() => expect(availability()).toBe("ready"));
      testState.selectAgent?.("claude-code");
      await vi.waitFor(() => expect(latest()?.status).toBe("error"));
      expect(latest()?.catalog).toBeUndefined();
      expect(availability()).toBe(failure.availability);
      expect(submitBlocked()).toBe(true);

      testState.refreshModels?.();
      await vi.waitFor(() => expect(latest()?.status).toBe("ready"));
      expect(latest()?.selected).toEqual(readyInspection().catalog.defaultModel);
      expect(availability()).toBe("ready");
      expect(submitBlocked()).toBe(false);
    },
  );

  it("retries a failed first catalog with a full inspection that bypasses cached failures", async () => {
    installFakeBrowser();
    testState.modelTarget = ["default"];
    let catalogRequests = 0;
    const cachedFailure = {
      status: "unavailable",
      error: { code: "unavailable", message: "cached handshake failure", retryable: false },
    } as const;
    const client = {
      listHarnessPlugins,
      inspectHarness: vi.fn(
        async ({ purpose, refresh }: { purpose?: string; refresh?: boolean }) => {
          if (purpose === "availability") return emptyInspection();
          catalogRequests += 1;
          if (catalogRequests === 1) throw new Error("request timed out");
          // Like Kimi Code, the Adapter answers non-refresh inspections from a cached failure.
          return refresh === true ? readyInspection() : cachedFailure;
        },
      ),
    };
    const { installRendererBindingProbe } = await import("../src/renderer-binding-probe.js");
    const probe = installRendererBindingProbe({
      enabledAgents: ["codex", "claude-code"],
      defaultAgent: "codex",
    });
    probe.setAdapter(
      { state: "ready", reason: "ready", modelUpdates: 0, hook: "request-bridge" },
      undefined,
      () => true,
      { currentHostId: () => "local", clientForHost: () => client } as never,
    );
    const availability = () =>
      testState
        .getConnectionDiagnostics?.()
        ?.snapshot()
        .hosts[0]?.agents.find(({ plugin }) => plugin?.id === "claude-code")?.availability;
    const latest = () => testState.renderedModelViews.at(-1);
    await vi.waitFor(() => expect(availability()).toBe("ready"));
    testState.selectAgent?.("claude-code");
    await vi.waitFor(() => expect(latest()?.status).toBe("error"));
    expect(latest()?.catalog).toBeUndefined();
    expect(availability()).toBe("ready");

    testState.refreshModels?.();
    await vi.waitFor(() => expect(catalogRequests).toBe(2));
    const retry = client.inspectHarness.mock.calls
      .map(([input]) => input)
      .filter(({ purpose }) => purpose !== "availability")
      .at(-1);
    expect(retry).toMatchObject({ harnessId: "claude-code", refresh: true });
    await vi.waitFor(() => expect(latest()?.status).toBe("ready"));
    expect(latest()?.selected).toEqual(readyInspection().catalog.defaultModel);
  });

  it("sends a failed first catalog's credential retry even while a plain forced check runs", async () => {
    installFakeBrowser();
    testState.modelTarget = ["default"];
    const plainCheck = Promise.withResolvers<ReturnType<typeof emptyInspection>>();
    let holdPlainCheck = false;
    let catalogRequests = 0;
    const client = {
      listHarnessPlugins,
      inspectHarness: vi.fn(
        async ({ purpose, credentialAccess }: { purpose?: string; credentialAccess?: string }) => {
          if (purpose === "availability") {
            if (holdPlainCheck && credentialAccess === undefined) return plainCheck.promise;
            return emptyInspection();
          }
          catalogRequests += 1;
          if (catalogRequests > 1) return readyInspection();
          return {
            status: "error",
            error: { code: "unavailable", message: "models failed", retryable: true },
          } as const;
        },
      ),
    };
    const { installRendererBindingProbe } = await import("../src/renderer-binding-probe.js");
    const probe = installRendererBindingProbe({
      enabledAgents: ["codex", "claude-code"],
      defaultAgent: "codex",
    });
    probe.setAdapter(
      { state: "ready", reason: "ready", modelUpdates: 0, hook: "request-bridge" },
      undefined,
      () => true,
      { currentHostId: () => "local", clientForHost: () => client } as never,
    );
    const availability = () =>
      testState
        .getConnectionDiagnostics?.()
        ?.snapshot()
        .hosts[0]?.agents.find(({ plugin }) => plugin?.id === "claude-code")?.availability;
    const latest = () => testState.renderedModelViews.at(-1);
    await vi.waitFor(() => expect(availability()).toBe("ready"));
    testState.selectAgent?.("claude-code");
    await vi.waitFor(() => expect(latest()?.status).toBe("error"));
    expect(latest()?.catalog).toBeUndefined();
    expect(availability()).toBe("error");

    // A forced availability check without credential retry is still in flight.
    holdPlainCheck = true;
    const plainRefresh = testState.getConnectionDiagnostics?.()?.refresh("local");
    await vi.waitFor(() =>
      expect(
        client.inspectHarness.mock.calls.some(
          ([input]) => input.purpose === "availability" && input.credentialAccess === undefined,
        ),
      ).toBe(true),
    );

    testState.refreshModels?.();
    await vi.waitFor(() =>
      expect(
        client.inspectHarness.mock.calls.some(
          ([input]) => input.purpose === "availability" && input.credentialAccess === "retry",
        ),
      ).toBe(true),
    );
    plainCheck.resolve(emptyInspection());
    await plainRefresh;
    await vi.waitFor(() => expect(latest()?.status).toBe("ready"));
    expect(latest()?.selected).toEqual(readyInspection().catalog.defaultModel);
  });

  it("shows loading while a failed first catalog rechecks an unready Harness", async () => {
    installFakeBrowser();
    testState.modelTarget = ["default"];
    const recheck = Promise.withResolvers<ReturnType<typeof emptyInspection>>();
    let catalogRequests = 0;
    const client = {
      listHarnessPlugins,
      inspectHarness: vi.fn(
        async ({ purpose, credentialAccess }: { purpose?: string; credentialAccess?: string }) => {
          if (purpose === "availability")
            return credentialAccess === "retry" ? recheck.promise : emptyInspection();
          catalogRequests += 1;
          if (catalogRequests === 1)
            return {
              status: "error",
              error: { code: "unavailable", message: "models failed", retryable: true },
            } as const;
          return readyInspection();
        },
      ),
    };
    const { installRendererBindingProbe } = await import("../src/renderer-binding-probe.js");
    const probe = installRendererBindingProbe({
      enabledAgents: ["codex", "claude-code"],
      defaultAgent: "codex",
    });
    probe.setAdapter(
      { state: "ready", reason: "ready", modelUpdates: 0, hook: "request-bridge" },
      undefined,
      () => true,
      { currentHostId: () => "local", clientForHost: () => client } as never,
    );
    const availability = () =>
      testState
        .getConnectionDiagnostics?.()
        ?.snapshot()
        .hosts[0]?.agents.find(({ plugin }) => plugin?.id === "claude-code")?.availability;
    const latest = () => testState.renderedModelViews.at(-1);
    await vi.waitFor(() => expect(availability()).toBe("ready"));
    testState.selectAgent?.("claude-code");
    await vi.waitFor(() => expect(latest()?.status).toBe("error"));
    expect(latest()?.catalog).toBeUndefined();
    expect(availability()).toBe("error");

    testState.refreshModels?.();
    await vi.waitFor(() => expect(latest()?.status).toBe("loading"));
    expect(latest()?.catalog).toBeUndefined();
    const { canRetryRendererModelCatalog } = await import("../src/renderer-model-picker.js");
    expect(canRetryRendererModelCatalog(latest() ?? { status: "idle" })).toBe(false);

    recheck.resolve(emptyInspection());
    await vi.waitFor(() => expect(latest()?.status).toBe("ready"));
    expect(latest()?.selected).toEqual(readyInspection().catalog.defaultModel);
  });

  it("returns a failed recheck to a retryable error", async () => {
    installFakeBrowser();
    testState.modelTarget = ["default"];
    let catalogRequests = 0;
    const client = {
      listHarnessPlugins,
      inspectHarness: vi.fn(
        async ({ purpose, credentialAccess }: { purpose?: string; credentialAccess?: string }) => {
          if (purpose === "availability") {
            if (credentialAccess === "retry")
              return {
                status: "unavailable",
                error: { code: "unavailable", message: "still down", retryable: true },
              } as const;
            return emptyInspection();
          }
          catalogRequests += 1;
          if (catalogRequests === 1)
            return {
              status: "error",
              error: { code: "unavailable", message: "models failed", retryable: true },
            } as const;
          return readyInspection();
        },
      ),
    };
    const { installRendererBindingProbe } = await import("../src/renderer-binding-probe.js");
    const probe = installRendererBindingProbe({
      enabledAgents: ["codex", "claude-code"],
      defaultAgent: "codex",
    });
    probe.setAdapter(
      { state: "ready", reason: "ready", modelUpdates: 0, hook: "request-bridge" },
      undefined,
      () => true,
      { currentHostId: () => "local", clientForHost: () => client } as never,
    );
    const availability = () =>
      testState
        .getConnectionDiagnostics?.()
        ?.snapshot()
        .hosts[0]?.agents.find(({ plugin }) => plugin?.id === "claude-code")?.availability;
    const latest = () => testState.renderedModelViews.at(-1);
    await vi.waitFor(() => expect(availability()).toBe("ready"));
    testState.selectAgent?.("claude-code");
    await vi.waitFor(() => expect(latest()?.status).toBe("error"));
    expect(latest()?.catalog).toBeUndefined();
    expect(availability()).toBe("error");

    const views = testState.renderedModelViews.length;
    testState.refreshModels?.();
    await vi.waitFor(() =>
      expect(
        testState.renderedModelViews.slice(views).some(({ status }) => status === "loading"),
      ).toBe(true),
    );
    await vi.waitFor(() => expect(latest()?.status).toBe("error"));
    const { canRetryRendererModelCatalog } = await import("../src/renderer-model-picker.js");
    expect(canRetryRendererModelCatalog(latest() ?? { status: "idle" })).toBe(true);
    expect(availability()).toBe("unavailable");
  });

  it("passes refresh to the catalog reload after a forced check recovers availability", async () => {
    installFakeBrowser();
    testState.modelTarget = ["default"];
    let catalogRequests = 0;
    const client = {
      listHarnessPlugins,
      inspectHarness: vi.fn(
        async ({ purpose, refresh }: { purpose?: string; refresh?: boolean }) => {
          if (purpose === "availability") return emptyInspection();
          catalogRequests += 1;
          if (catalogRequests === 1)
            return {
              status: "error",
              error: { code: "unavailable", message: "models failed", retryable: true },
            } as const;
          // Like Kimi Code, the Adapter answers non-refresh inspections from a cached failure.
          return refresh === true
            ? readyInspection()
            : ({
                status: "unavailable",
                error: { code: "unavailable", message: "cached failure", retryable: false },
              } as const);
        },
      ),
    };
    const { installRendererBindingProbe } = await import("../src/renderer-binding-probe.js");
    const probe = installRendererBindingProbe({
      enabledAgents: ["codex", "claude-code"],
      defaultAgent: "codex",
    });
    probe.setAdapter(
      { state: "ready", reason: "ready", modelUpdates: 0, hook: "request-bridge" },
      undefined,
      () => true,
      { currentHostId: () => "local", clientForHost: () => client } as never,
    );
    const availability = () =>
      testState
        .getConnectionDiagnostics?.()
        ?.snapshot()
        .hosts[0]?.agents.find(({ plugin }) => plugin?.id === "claude-code")?.availability;
    const latest = () => testState.renderedModelViews.at(-1);
    await vi.waitFor(() => expect(availability()).toBe("ready"));
    testState.selectAgent?.("claude-code");
    await vi.waitFor(() => expect(latest()?.status).toBe("error"));
    expect(latest()?.catalog).toBeUndefined();
    expect(availability()).toBe("error");

    await testState.getConnectionDiagnostics?.()?.refresh("local");
    await vi.waitFor(() => expect(latest()?.status).toBe("ready"));
    const reload = client.inspectHarness.mock.calls
      .map(([input]) => input)
      .filter(({ purpose }) => purpose !== "availability")
      .at(-1);
    expect(reload).toMatchObject({ harnessId: "claude-code", refresh: true });
  });

  const notInstalledInspection = {
    status: "notInstalled",
    error: { code: "notInstalled", message: "CLI not found", retryable: false },
  } as const;

  /** A probe on one local Host whose Model client reports background availability changes. */
  async function installChangeNotifyingProbe(
    inspect: (request: {
      harnessId: string;
      refresh?: boolean;
      purpose?: string;
    }) => Promise<unknown>,
    overrides: {
      listHarnessPlugins?: typeof listHarnessPlugins;
      getHarnessEnablement?: () => Promise<unknown>;
      inspectCodexStatus?: (request: { refresh?: boolean }) => Promise<unknown>;
      sendDesktopSurfaceRequest?: () => Promise<unknown>;
      inspectThread?: () => Promise<unknown>;
      inspectThreadUsage?: (input: { threadId: string }) => Promise<unknown>;
    } = {},
    prepareDraft?: () => void,
  ) {
    installFakeBrowser();
    prepareDraft?.();
    let notifyChanged: ((harnessId: string, directoryChanged?: boolean) => void) | undefined;
    const client = {
      listHarnessPlugins,
      inspectHarness: vi.fn(inspect),
      ...overrides,
      subscribeHarnessInspectionChanged: (
        listener: (harnessId: string, directoryChanged?: boolean) => void,
      ) => {
        notifyChanged = listener;
        return () => {
          notifyChanged = undefined;
        };
      },
    };
    const { installRendererBindingProbe } = await import("../src/renderer-binding-probe.js");
    const probe = installRendererBindingProbe({
      enabledAgents: ["codex", "claude-code", "grok", "pi"],
      defaultAgent: "codex",
    });
    probe.setAdapter(
      { state: "ready", reason: "ready", modelUpdates: 0, hook: "request-bridge" },
      undefined,
      () => true,
      { currentHostId: () => "local", clientForHost: () => client } as never,
    );
    const diagnostics = testState.getConnectionDiagnostics?.();
    assert(diagnostics);
    return {
      client,
      diagnostics,
      availability: () =>
        diagnostics.snapshot().hosts[0]?.agents.find(({ plugin }) => plugin?.id === "claude-code")
          ?.availability,
      notifyChanged: (directoryChanged?: boolean, harnessId = "claude-code") =>
        notifyChanged?.(harnessId, directoryChanged),
    };
  }

  function prepareLocalRoleDraft(
    selectRole: (draftId: string, role: { slug: string } | null) => void = () => {},
  ) {
    testState.modelTarget = ["default", "client-new-thread:role"];
    Object.assign(testState.editor, { focus: () => {} });
    Object.assign(testState.composer, {
      __reactFiber$draft: {
        memoizedProps: { value: { navigationType: "PUSH", location: { pathname: "/" } } },
      },
    });
    const route = {
      hostId: "local",
      manager: { sendRequest: async () => ({ threads: [] }) },
      policy: { hostId: "local", scopedCreation: true, selectRole },
    };
    Object.assign(window, {
      document,
      __codexhostHostRoutingV1: {
        forComposer: () => route,
        forHost: (hostId: string) => (hostId === "local" ? route : null),
      },
    });
  }

  it.each([false, true])("reads Role draft quota on owner error (recovery %s)", async (recover) => {
    const role = {
      slug: "reviewer",
      name: "Reviewer",
      harnessId: "claude-code",
      model: "role-model",
      avatar: "builtin:reviewer-otter",
    };
    const credits = { periodType: "weekly", usedPercent: 37 };
    const { availability } = await installChangeNotifyingProbe(
      async () => readyInspection(role.model),
      {
        listHarnessPlugins: async () => ({
          plugins: [{ id: role.harnessId, name: "Claude Code", version: "1" }],
        }),
        sendDesktopSurfaceRequest: async () => ({ roles: [role] }),
        inspectThread: async () => {
          throw new Error("Owner unavailable");
        },
        inspectThreadUsage: async ({ threadId }) => ({
          threadId,
          usage: { totalTokens: 12 },
          accountCredits: credits,
        }),
      },
      prepareLocalRoleDraft,
    );
    await vi.waitFor(() => {
      expect(availability()).toBe("ready");
      expect(testState.selectRole).not.toBeNull();
    });
    testState.selectRole?.(role.slug);
    await vi.waitFor(() => expect(testState.renderedModelViews.at(-1)?.status).toBe("ready"));
    const event = new Event("click", { cancelable: true });
    Object.defineProperty(event, "target", { value: testState.sendButton });
    testState.documentListeners.get("click")!(event);
    expect(event.defaultPrevented).toBe(false);
    testState.modelTarget = ["conversation", "created"];
    scanComposer();
    if (recover) {
      // The first inspection settles while the same editor is absent from the published tree.
      const restore = unpublishEditor();
      await Promise.resolve();
      scanComposer();
      restore();
      scanComposer();
    }
    await vi.waitFor(() => expect(testState.renderedCredits).toEqual(credits));
  });

  it("rebuilds the Host execution directory and discards inspections for a disabled Harness", async () => {
    const plugin = { id: "claude-code", name: "Claude Code", version: "1" };
    let enabled = true;
    const stale = Promise.withResolvers<unknown>();
    const list = vi.fn(async () => ({ plugins: enabled ? [plugin] : [] }));
    const inventory = vi.fn(async () => ({ writable: true, harnesses: [{ plugin, enabled }] }));
    const inspect = vi
      .fn(async () => emptyInspection())
      .mockImplementationOnce(() => stale.promise as never);
    const { diagnostics, availability, notifyChanged } = await installChangeNotifyingProbe(
      inspect,
      {
        listHarnessPlugins: list,
        getHarnessEnablement: inventory,
      },
    );
    const host = () => diagnostics.snapshot().hosts[0];
    await vi.waitFor(() => expect(inspect).toHaveBeenCalledOnce());

    enabled = false;
    notifyChanged(true);
    stale.resolve(emptyInspection());
    await vi.waitFor(() => expect(host()?.enablement?.harnesses[0]?.enabled).toBe(false));
    expect(host()?.agents).toEqual([]);
    notifyChanged();
    await Promise.resolve();
    expect(inspect).toHaveBeenCalledOnce();
    expect(availability()).toBeUndefined();

    enabled = true;
    notifyChanged(true);
    await vi.waitFor(() => expect(availability()).toBe("ready"));
    expect(inspect).toHaveBeenCalledTimes(2);
  });

  it("reapplies the bound Role's model and Thinking after its Harness is re-enabled", async () => {
    const plugin = { id: "claude-code", name: "Claude Code", version: "1" };
    const role = {
      slug: "reviewer",
      name: "Reviewer",
      harnessId: plugin.id,
      model: "role-model",
      thinkingOptionId: "high",
      avatar: "builtin:reviewer-otter",
    };
    const inspection = readyInspection("default-model");
    const ref = harnessModelRefSchema.parse({ id: role.model });
    const high = harnessThinkingOptionIdSchema.parse("high");
    const low = harnessThinkingOptionIdSchema.parse("low");
    const catalog = {
      ...inspection.catalog,
      models: [
        ...inspection.catalog.models,
        { ref, label: role.model, supportedThinkingOptionIds: [low, high] },
      ],
      thinkingOptions: [
        { id: low, label: "Low" },
        { id: high, label: "High" },
      ],
      defaultThinkingOptionId: low,
    };
    inspection.capabilities.configuration.selectThinkingOption = true;
    let enabled = true;
    const { availability, notifyChanged } = await installChangeNotifyingProbe(
      async () => ({ ...inspection, catalog }),
      {
        listHarnessPlugins: async () => ({ plugins: enabled ? [plugin] : [] }),
        sendDesktopSurfaceRequest: async () => ({ roles: [role] }),
      },
      prepareLocalRoleDraft,
    );
    await vi.waitFor(() => {
      expect(availability()).toBe("ready");
      expect(testState.selectRole).not.toBeNull();
    });
    testState.selectRole?.(role.slug);
    const expectRoleConfiguration = () =>
      expect(testState.renderedModelViews.at(-1)).toMatchObject({
        status: "ready",
        selected: ref,
        selectedThinkingOptionId: high,
      });
    await vi.waitFor(expectRoleConfiguration);

    enabled = false;
    notifyChanged(true);
    await vi.waitFor(() => {
      expect(availability()).toBeUndefined();
      expect(testState.renderedModelViews.at(-1)?.status).toBe("idle");
    });
    enabled = true;
    notifyChanged(true);
    await vi.waitFor(expectRoleConfiguration);
  });

  it("targeted refresh inspects only the requested Harness", async () => {
    const pi = { id: "pi", name: "Pi", version: "1" };
    const claude = { id: "claude-code", name: "Claude Code", version: "1" };
    const inspectHarness = vi.fn(async () => readyInspection("target-model"));
    const { diagnostics } = await installChangeNotifyingProbe(inspectHarness, {
      listHarnessPlugins: async () => ({ plugins: [pi, claude] }),
    });
    await vi.waitFor(() => expect(inspectHarness).toHaveBeenCalledTimes(2));
    inspectHarness.mockClear();

    await diagnostics.refreshHarness?.("local", "pi", "retry");
    expect(inspectHarness).toHaveBeenCalledTimes(1);
    expect(inspectHarness.mock.calls[0]?.[0]).toEqual({
      harnessId: "pi",
      refresh: true,
      purpose: "availability",
      credentialAccess: "retry",
    });
  });

  it("reloads a ready Harness model catalog on a targeted refresh", async () => {
    installFakeBrowser();
    testState.modelTarget = ["default"];
    let refreshed = false;
    const client = {
      listHarnessPlugins: vi.fn(async () => ({
        plugins: [{ id: "claude-code", name: "Claude Code", version: "1" }],
      })),
      inspectHarness: vi.fn(async (input: { purpose?: string; refresh?: boolean }) => {
        if (input.purpose === "availability") {
          if (input.refresh === true) refreshed = true;
          return readyInspection(refreshed ? "reloaded-model" : "initial-model");
        }
        return readyInspection(input.refresh ? "reloaded-model" : "initial-model");
      }),
    };
    const { installRendererBindingProbe } = await import("../src/renderer-binding-probe.js");
    const probe = installRendererBindingProbe({
      enabledAgents: ["codex", "claude-code"],
      defaultAgent: "claude-code",
    });
    probe.setAdapter(
      { state: "ready", reason: "ready", modelUpdates: 0, hook: "request-bridge" },
      undefined,
      () => true,
      { currentHostId: () => "local", clientForHost: () => client } as never,
    );
    const latest = () => testState.renderedModelViews.at(-1);
    await vi.waitFor(() => expect(latest()?.catalog?.models[0]?.label).toBe("initial-model"));
    client.inspectHarness.mockClear();

    await testState.getConnectionDiagnostics?.()?.refreshHarness?.("local", "claude-code");

    await vi.waitFor(() => expect(latest()?.catalog?.models[0]?.label).toBe("reloaded-model"));
    const catalogInspect = client.inspectHarness.mock.calls
      .map(([input]) => input as { purpose?: string; refresh?: boolean })
      .filter((input) => input.purpose !== "availability")
      .at(-1);
    expect(catalogInspect).toMatchObject({ refresh: true });
  });

  it("targeted refresh inspects newly checking Harnesses when recovering from a directory error", async () => {
    const pi = { id: "pi", name: "Pi", version: "1" };
    const grok = { id: "grok", name: "Grok", version: "1" };
    let plugins = [pi];
    let failNextList = false;
    const inspectHarness = vi.fn(async () => readyInspection("target-model"));
    const { diagnostics } = await installChangeNotifyingProbe(inspectHarness, {
      listHarnessPlugins: async () => {
        if (failNextList) {
          failNextList = false;
          throw new Error("dir down");
        }
        return { plugins };
      },
    });
    const snapshot = () => diagnostics.snapshot().hosts[0];
    await vi.waitFor(() =>
      expect(snapshot()?.agents.find(({ plugin }) => plugin?.id === "pi")?.availability).toBe(
        "ready",
      ),
    );
    inspectHarness.mockClear();

    failNextList = true;
    await diagnostics.refresh("local");
    expect(snapshot()?.directoryError).toBe("dir down");

    plugins = [pi, grok];
    await diagnostics.refreshHarness?.("local", "pi", "retry");
    const availabilityCalls = inspectHarness.mock.calls
      .map(
        ([input]) =>
          input as {
            harnessId?: string;
            purpose?: string;
            refresh?: boolean;
            credentialAccess?: string;
          },
      )
      .filter((input) => input.purpose === "availability");
    expect(availabilityCalls).toHaveLength(2);
    expect(availabilityCalls.find((input) => input.harnessId === "pi")).toEqual({
      harnessId: "pi",
      refresh: true,
      purpose: "availability",
      credentialAccess: "retry",
    });
    expect(availabilityCalls.find((input) => input.harnessId === "grok")).toEqual({
      harnessId: "grok",
      refresh: false,
      purpose: "availability",
    });
  });

  it("keeps fallback probes passive when a targeted Harness disappears from the directory", async () => {
    const pi = { id: "pi", name: "Pi", version: "1" };
    const claude = { id: "claude-code", name: "Claude Code", version: "1" };
    const grok = { id: "grok", name: "Grok", version: "1" };
    let plugins = [pi, claude];
    let failNextList = false;
    const inspectHarness = vi.fn(async ({ harnessId }: { harnessId?: string }) =>
      readyInspection(harnessId === "grok" ? "grok-model" : "claude-model"),
    );
    const { diagnostics } = await installChangeNotifyingProbe(inspectHarness, {
      listHarnessPlugins: async () => {
        if (failNextList) {
          failNextList = false;
          throw new Error("dir down");
        }
        return { plugins };
      },
    });
    const snapshot = () => diagnostics.snapshot().hosts[0];
    await vi.waitFor(() => {
      const agents = snapshot()?.agents ?? [];
      expect(agents.find(({ plugin }) => plugin?.id === "pi")?.availability).toBe("ready");
      expect(agents.find(({ plugin }) => plugin?.id === "claude-code")?.availability).toBe("ready");
    });

    failNextList = true;
    await diagnostics.refresh("local");
    expect(snapshot()?.directoryError).toBe("dir down");
    inspectHarness.mockClear();

    plugins = [claude, grok];
    await diagnostics.refreshHarness?.("local", "pi", "retry");
    const availabilityCalls = inspectHarness.mock.calls
      .map(
        ([input]) =>
          input as {
            harnessId?: string;
            purpose?: string;
            refresh?: boolean;
            credentialAccess?: string;
          },
      )
      .filter((input) => input.purpose === "availability");
    expect(availabilityCalls).toEqual([
      { harnessId: "grok", refresh: false, purpose: "availability" },
    ]);
  });

  it("collects targeted refresh agents with pending changes and directory-error recovery", () => {
    installFakeBrowser();
    const plugins = [{ id: "pi" }, { id: "claude-code" }, { id: "grok" }];
    expect(
      [
        ...collectHarnessAgentsToInspect({
          plugins,
          directoryChanged: "pi",
          force: true,
          directoryOnly: false,
          availability: { pi: "ready", "claude-code": "ready", grok: "notInstalled" },
          changedDirectoryIds: new Map([["grok", Symbol()]]),
          recoveredDirectoryError: false,
          passiveAgents: [],
        }),
      ].sort(),
    ).toEqual(["grok", "pi"]);
    expect(
      [
        ...collectHarnessAgentsToInspect({
          plugins,
          directoryChanged: "pi",
          force: true,
          directoryOnly: false,
          availability: { pi: "ready", "claude-code": "checking", grok: "checking" },
          recoveredDirectoryError: false,
          passiveAgents: [],
        }),
      ].sort(),
    ).toEqual(["pi"]);
    expect(
      [
        ...collectHarnessAgentsToInspect({
          plugins,
          directoryChanged: "pi",
          force: true,
          directoryOnly: false,
          availability: { pi: "ready", "claude-code": "checking", grok: "checking" },
          recoveredDirectoryError: true,
          passiveAgents: [],
        }),
      ].sort(),
    ).toEqual(["claude-code", "grok", "pi"]);
    expect(
      collectHarnessAgentsToInspect({
        plugins: [{ id: "grok" }, { id: "claude-code" }],
        directoryChanged: "pi",
        force: true,
        directoryOnly: false,
        availability: { "claude-code": "ready", grok: "checking" },
        changedDirectoryIds: new Map([["pi", Symbol()]]),
        recoveredDirectoryError: true,
        passiveAgents: [],
      }),
    ).toEqual(new Set(["grok"]));
    expect(
      harnessObservationForAgent("pi", "pi", {
        refresh: true,
        force: true,
        credentialAccess: "retry",
      }),
    ).toEqual({ refresh: true, forcedRefresh: true, credentialAccess: "retry" });
    expect(
      harnessObservationForAgent("pi", "grok", {
        refresh: true,
        force: true,
        credentialAccess: "retry",
      }),
    ).toEqual({ refresh: false, forcedRefresh: false });
  });

  it("preserves refresh and credentialAccess for concurrent targeted refreshes", async () => {
    const pi = { id: "pi", name: "Pi", version: "1" };
    const grok = { id: "grok", name: "Grok", version: "1" };
    const initial = Promise.withResolvers<unknown>();
    const inspectHarness = vi.fn(async (request: { harnessId: string }) =>
      request.harnessId === "pi" || request.harnessId === "grok"
        ? initial.promise
        : initial.promise,
    );
    const { diagnostics } = await installChangeNotifyingProbe(inspectHarness, {
      listHarnessPlugins: async () => ({ plugins: [pi, grok] }),
    });
    await vi.waitFor(() => expect(inspectHarness).toHaveBeenCalledTimes(2));
    inspectHarness.mockClear();
    const first = diagnostics.refreshHarness?.("local", "pi", "retry");
    const second = diagnostics.refreshHarness?.("local", "grok", "retry");
    expect(inspectHarness).not.toHaveBeenCalled();
    initial.resolve(readyInspection("target-model"));
    await Promise.all([first, second]);
    const targeted = inspectHarness.mock.calls
      .map(
        ([input]) => input as { harnessId: string; refresh?: boolean; credentialAccess?: string },
      )
      .filter((input) => input.refresh === true);
    expect(targeted).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          harnessId: "pi",
          refresh: true,
          credentialAccess: "retry",
        }),
        expect.objectContaining({
          harnessId: "grok",
          refresh: true,
          credentialAccess: "retry",
        }),
      ]),
    );
    expect(targeted).toHaveLength(2);
  });

  it("does not self-wait for explicit rechecks and directory notifications queued behind one check", async () => {
    const pi = { id: "pi", name: "Pi", version: "1" };
    const gates: Array<ReturnType<typeof Promise.withResolvers<unknown>>> = [];
    const inspectHarness = vi.fn(() => {
      const gate = Promise.withResolvers<unknown>();
      gates.push(gate);
      return gate.promise;
    });
    const { diagnostics, notifyChanged } = await installChangeNotifyingProbe(inspectHarness, {
      listHarnessPlugins: async () => ({ plugins: [pi] }),
    });
    await vi.waitFor(() => expect(inspectHarness).toHaveBeenCalledOnce());
    const recheck = diagnostics.refreshHarness?.("local", "pi", "retry");
    notifyChanged(true, "pi");
    gates[0]!.resolve(readyInspection("initial"));
    await vi.waitFor(() => expect(inspectHarness).toHaveBeenCalledTimes(2));
    gates[1]!.resolve(readyInspection("recheck"));
    await recheck;
    await vi.waitFor(() => expect(inspectHarness).toHaveBeenCalledTimes(3));
    gates[2]!.resolve(readyInspection("directory"));
    await vi.waitFor(() =>
      expect(
        diagnostics.snapshot().hosts[0]?.agents.find(({ agent }) => agent === "pi")?.availability,
      ).toBe("ready"),
    );
    expect(inspectHarness).toHaveBeenCalledTimes(3);
  });

  it("loads the restored Role's catalog when a replacement invalidates its pending inspection", async () => {
    const plugin = { id: "claude-code", name: "Claude Code", version: "1" };
    const role = {
      slug: "reviewer",
      name: "Reviewer",
      harnessId: plugin.id,
      model: "role-model",
      avatar: "builtin:reviewer-otter",
    };
    const replacement = { ...role, slug: "broken", name: "Broken" };
    const inspection = readyInspection(role.model);
    const pending = Promise.withResolvers<ReturnType<typeof readyInspection>>();
    const initialCatalog = vi.fn(() => pending.promise);
    const { availability } = await installChangeNotifyingProbe(
      async ({ purpose }) => {
        if (purpose !== "availability" && initialCatalog.mock.calls.length === 0)
          return initialCatalog();
        return inspection;
      },
      {
        listHarnessPlugins: async () => ({ plugins: [plugin] }),
        sendDesktopSurfaceRequest: async () => ({ roles: [role, replacement] }),
      },
      () =>
        prepareLocalRoleDraft((_draftId, selected) => {
          if (selected?.slug === replacement.slug) throw new Error("Draft routing is unavailable");
        }),
    );
    await vi.waitFor(() => {
      expect(availability()).toBe("ready");
      expect(testState.selectRole).not.toBeNull();
    });
    testState.selectRole?.(role.slug);
    await vi.waitFor(() => expect(initialCatalog).toHaveBeenCalledOnce());
    expect(testState.renderedModelViews.at(-1)?.status).toBe("loading");
    testState.selectRole?.(replacement.slug);
    await vi.waitFor(() => expect(testState.showSwitchFailure).toHaveBeenCalledOnce());
    pending.resolve(inspection);
    await vi.waitFor(() =>
      expect(testState.renderedModelViews.at(-1)).toMatchObject({
        status: "ready",
        selected: { id: role.model },
      }),
    );
  });

  it("queues directory changes independently on a replacement connection", async () => {
    installFakeBrowser();
    const plugin = { id: "claude-code", name: "Claude Code", version: "1" };
    function connection() {
      let enabled = true;
      let notify: ((id: string, directoryChanged?: boolean) => void) | undefined;
      const inspecting = Promise.withResolvers<void>();
      const release = Promise.withResolvers<ReturnType<typeof emptyInspection>>();
      return {
        client: {
          listHarnessPlugins: async () => ({ plugins: enabled ? [plugin] : [] }),
          inspectHarness: async () => {
            inspecting.resolve();
            return release.promise;
          },
          subscribeHarnessInspectionChanged(listener: typeof notify) {
            notify = listener;
            return () => {
              notify = undefined;
            };
          },
        },
        inspecting: inspecting.promise,
        finish: () => release.resolve(emptyInspection()),
        disable() {
          enabled = false;
          notify?.(plugin.id, true);
        },
      };
    }
    const oldConnection = connection();
    const replacement = connection();
    let local = oldConnection.client;
    const { installRendererBindingProbe } = await import("../src/renderer-binding-probe.js");
    const probe = installRendererBindingProbe({});
    probe.setAdapter(
      { state: "ready", reason: "ready", modelUpdates: 0, hook: "request-bridge" },
      undefined,
      () => true,
      { currentHostId: () => "local", clientForHost: () => local } as never,
    );
    const diagnostics = testState.getConnectionDiagnostics?.();
    assert(diagnostics);
    try {
      await oldConnection.inspecting;
      oldConnection.disable();
      local = replacement.client;
      window.dispatchEvent(new Event("codexhost:draft-prewarm-policy-changed"));
      await replacement.inspecting;
      replacement.disable();
      oldConnection.finish();
      replacement.finish();
      await vi.waitFor(() => expect(diagnostics.snapshot().hosts[0]?.agents).toEqual([]));
    } finally {
      oldConnection.finish();
      replacement.finish();
      probe.dispose();
    }
  });

  it("retries the directory after an unrelated Harness becomes ready", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const plugin = { id: "claude-code", name: "Claude Code", version: "1" };
      const grok = { id: "grok", name: "Grok", version: "1" };
      let enabled = true;
      let failDirectory = false;
      let grokInstalled = false;
      const { diagnostics, availability, notifyChanged } = await installChangeNotifyingProbe(
        async ({ harnessId }) =>
          harnessId === "grok" && !grokInstalled ? notInstalledInspection : emptyInspection(),
        {
          listHarnessPlugins: async () => {
            if (failDirectory) throw new Error("Directory unavailable");
            return { plugins: enabled ? [plugin, grok] : [grok] };
          },
          getHarnessEnablement: async () => ({ writable: true, harnesses: [{ plugin, enabled }] }),
        },
      );
      const host = () => diagnostics.snapshot().hosts[0];
      const grokAvailability = () =>
        host()?.agents.find(({ agent }) => agent === "grok")?.availability;
      await vi.waitFor(() => {
        expect(availability()).toBe("ready");
        expect(grokAvailability()).toBe("notInstalled");
      });

      enabled = false;
      failDirectory = true;
      notifyChanged(true);
      await vi.waitFor(() => expect(host()?.directoryError).toBe("Directory unavailable"));
      expect(host()?.enablement?.harnesses[0]?.enabled).toBe(true);

      grokInstalled = true;
      notifyChanged(false, "grok");
      await vi.waitFor(() => expect(grokAvailability()).toBe("ready"));
      failDirectory = false;
      await vi.advanceTimersByTimeAsync(1000);
      expect(host()?.directoryError).toBeUndefined();
      expect(host()?.agents.map(({ agent }) => agent)).toEqual(["grok"]);
      expect(host()?.enablement?.harnesses[0]?.enabled).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(["notification", "retry timer", "window focus"])(
    "rechecks different Harnesses changed during another inspection (%s)",
    async (recovery) => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        const plugins = [
          { id: "claude-code", name: "Claude Code", version: "1" },
          { id: "grok", name: "Grok", version: "1" },
          { id: "pi", name: "Pi", version: "1" },
        ];
        const grokCheck = Promise.withResolvers<ReturnType<typeof emptyInspection>>();
        let enabled = true;
        let installed = false;
        let failDirectory = false;
        const { diagnostics, availability, notifyChanged } = await installChangeNotifyingProbe(
          async ({ harnessId }) => {
            if (harnessId !== "grok") return installed ? emptyInspection() : notInstalledInspection;
            if (installed) throw new Error("Unchanged Harness was checked again");
            return grokCheck.promise;
          },
          {
            listHarnessPlugins: async () => {
              if (failDirectory) throw new Error("Directory unavailable");
              return { plugins: enabled ? plugins : plugins.slice(1) };
            },
          },
        );
        const host = () => diagnostics.snapshot().hosts[0];
        const status = (id: string) =>
          host()?.agents.find(({ agent }) => agent === id)?.availability;
        await vi.waitFor(() => {
          expect(availability()).toBe("notInstalled");
          expect(status("pi")).toBe("notInstalled");
          expect(status("grok")).toBe("checking");
        });

        enabled = false;
        notifyChanged(true);
        installed = true;
        enabled = true;
        notifyChanged(true, "pi");
        notifyChanged(true);
        failDirectory = recovery !== "notification";
        grokCheck.resolve(emptyInspection());
        if (failDirectory) {
          await vi.waitFor(() => expect(host()?.directoryError).toBe("Directory unavailable"));
          failDirectory = false;
          if (recovery === "window focus") {
            window.dispatchEvent(new Event("focus"));
            await vi.advanceTimersByTimeAsync(0);
            expect(host()?.directoryError).toBeUndefined();
            expect(status("pi")).toBe("ready");
          } else {
            await vi.advanceTimersByTimeAsync(1000);
          }
        }
        await vi.waitFor(() => {
          expect(availability()).toBe("ready");
          expect(status("pi")).toBe("ready");
        });
        expect(status("grok")).toBe("ready");
        expect(host()?.directoryError).toBeUndefined();
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it("preserves unrelated diagnostics while refreshing the directory", async () => {
    const plugins = [
      { id: "claude-code", name: "Claude Code", version: "1" },
      { id: "grok", name: "Grok", version: "1" },
    ];
    let claudeEnabled = true;
    let recovered = false;
    const { diagnostics, notifyChanged } = await installChangeNotifyingProbe(
      async ({ harnessId }) =>
        harnessId === "grok" && !recovered
          ? {
              status: "unavailable",
              error: { code: "unavailable", message: "Retry later", retryable: true },
            }
          : emptyInspection(),
      {
        listHarnessPlugins: async () => ({
          plugins: claudeEnabled ? plugins : plugins.slice(1),
        }),
        inspectCodexStatus: async () => ({
          status: "ready",
          version: recovered ? "2.0.0" : "1.0.0",
        }),
      },
    );
    const snapshot = () => diagnostics.snapshot().hosts[0];
    await vi.waitFor(() => {
      expect(snapshot()?.agents).toMatchObject([
        { agent: "claude-code", availability: "ready" },
        { agent: "grok", availability: "unavailable" },
      ]);
      expect(snapshot()?.codex?.status?.version).toBe("1.0.0");
    });

    recovered = true;
    claudeEnabled = false;
    notifyChanged(true);
    await vi.waitFor(() =>
      expect(snapshot()?.agents).toMatchObject([{ agent: "grok", availability: "unavailable" }]),
    );
    expect(snapshot()?.codex?.status?.version).toBe("1.0.0");
  });

  it("runs a manual diagnostic refresh requested during a directory reload", async () => {
    const plugin = { id: "claude-code", name: "Claude Code", version: "1" };
    const directoryStarted = Promise.withResolvers<void>();
    const directoryGate = Promise.withResolvers<void>();
    let holdDirectory = false;
    const { diagnostics, availability, notifyChanged } = await installChangeNotifyingProbe(
      async ({ refresh }) => (refresh ? emptyInspection() : notInstalledInspection),
      {
        listHarnessPlugins: async () => {
          if (holdDirectory) {
            directoryStarted.resolve();
            await directoryGate.promise;
          }
          return { plugins: [plugin] };
        },
      },
    );
    await vi.waitFor(() => expect(availability()).toBe("notInstalled"));
    holdDirectory = true;
    notifyChanged(true);
    await directoryStarted.promise;
    const refreshed = diagnostics.refresh();
    directoryGate.resolve();
    await refreshed;
    expect(availability()).toBe("ready");
  });

  it("rereads a settled Harness when the Host reports a background availability change", async () => {
    let installed = false;
    const { client, availability, notifyChanged } = await installChangeNotifyingProbe(async () =>
      installed ? emptyInspection() : notInstalledInspection,
    );
    await vi.waitFor(() => expect(availability()).toBe("notInstalled"));
    const settledCalls = client.inspectHarness.mock.calls.length;

    installed = true;
    notifyChanged();
    await vi.waitFor(() => expect(availability()).toBe("ready"));
    expect(client.inspectHarness.mock.calls.slice(settledCalls)).toEqual([
      [{ harnessId: "claude-code", refresh: false, purpose: "availability" }, expect.anything()],
    ]);
  });

  it("rereads a change reported during an explicit refresh only after the refresh publishes", async () => {
    let cached: unknown = notInstalledInspection;
    const adapterProbe = Promise.withResolvers<void>();
    const { client, diagnostics, availability, notifyChanged } = await installChangeNotifyingProbe(
      async ({ refresh }) => {
        if (!refresh) return cached;
        await adapterProbe.promise;
        cached = emptyInspection();
        return cached;
      },
    );
    await vi.waitFor(() => expect(availability()).toBe("notInstalled"));
    const refreshed = diagnostics.refresh("local");
    await vi.waitFor(() =>
      expect(client.inspectHarness).toHaveBeenCalledWith(
        expect.objectContaining({ refresh: true }),
        expect.anything(),
      ),
    );

    // The notification predates the probe, so the cache still holds the old answer.
    notifyChanged();
    adapterProbe.resolve();
    await refreshed;
    await vi.waitFor(() => {
      expect(availability()).toBe("ready");
      expect(client.inspectHarness.mock.calls.at(-1)?.[0]).toMatchObject({ refresh: false });
    });
  });

  it("does not let an earlier cached reread replace a newer explicit refresh", async () => {
    let installed = true;
    let heldRead: PromiseWithResolvers<void> | undefined;
    const { client, diagnostics, availability, notifyChanged } = await installChangeNotifyingProbe(
      async ({ refresh }) => {
        const hold = refresh ? undefined : heldRead;
        if (hold) {
          heldRead = undefined;
          await hold.promise;
          return emptyInspection();
        }
        return installed ? emptyInspection() : notInstalledInspection;
      },
    );
    await vi.waitFor(() => expect(availability()).toBe("ready"));
    const staleRead = Promise.withResolvers<void>();
    heldRead = staleRead;
    const callsBefore = client.inspectHarness.mock.calls.length;
    notifyChanged();
    await vi.waitFor(() =>
      expect(client.inspectHarness.mock.calls.length).toBeGreaterThan(callsBefore),
    );

    installed = false;
    await diagnostics.refresh("local");
    expect(availability()).toBe("notInstalled");
    staleRead.resolve();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(availability()).toBe("notInstalled");
  });

  it("retries a cached reread that failed transiently", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      let failNextRead = false;
      const { client, availability, notifyChanged } = await installChangeNotifyingProbe(
        async ({ refresh }) => {
          if (refresh || !failNextRead) return emptyInspection();
          failNextRead = false;
          return {
            status: "error",
            error: { code: "unavailable", message: "Host busy", retryable: true },
          } as const;
        },
      );
      await vi.waitFor(() => expect(availability()).toBe("ready"));

      failNextRead = true;
      notifyChanged();
      await vi.advanceTimersByTimeAsync(1000);
      expect(availability()).toBe("ready");
      expect(client.inspectHarness.mock.calls.at(-1)?.[0]).toMatchObject({ refresh: true });
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not let an in-flight Host check absorb a failed first catalog's retry", async () => {
    installFakeBrowser();
    testState.modelTarget = ["default"];
    const slowCheck = Promise.withResolvers<ReturnType<typeof emptyInspection>>();
    let holdRetryChecks = false;
    let retryChecks = 0;
    let catalogRequests = 0;
    const client = {
      listHarnessPlugins,
      inspectHarness: vi.fn(
        async ({ purpose, credentialAccess }: { purpose?: string; credentialAccess?: string }) => {
          if (purpose === "availability") {
            if (credentialAccess === "retry") {
              retryChecks += 1;
              if (holdRetryChecks && retryChecks === 1) return slowCheck.promise;
            }
            return emptyInspection();
          }
          catalogRequests += 1;
          if (catalogRequests === 1)
            return {
              status: "error",
              error: { code: "unavailable", message: "models failed", retryable: true },
            } as const;
          return readyInspection();
        },
      ),
    };
    const { installRendererBindingProbe } = await import("../src/renderer-binding-probe.js");
    const probe = installRendererBindingProbe({
      enabledAgents: ["codex", "claude-code"],
      defaultAgent: "codex",
    });
    probe.setAdapter(
      { state: "ready", reason: "ready", modelUpdates: 0, hook: "request-bridge" },
      undefined,
      () => true,
      { currentHostId: () => "local", clientForHost: () => client } as never,
    );
    const availability = () =>
      testState
        .getConnectionDiagnostics?.()
        ?.snapshot()
        .hosts[0]?.agents.find(({ plugin }) => plugin?.id === "claude-code")?.availability;
    const latest = () => testState.renderedModelViews.at(-1);
    await vi.waitFor(() => expect(availability()).toBe("ready"));
    testState.selectAgent?.("claude-code");
    await vi.waitFor(() => expect(latest()?.status).toBe("error"));
    expect(latest()?.catalog).toBeUndefined();
    expect(availability()).toBe("error");

    // A forced credential retry for the Host is still waiting on a slow inspection.
    holdRetryChecks = true;
    const hostRefresh = testState.getConnectionDiagnostics?.()?.refresh("local", "retry");
    await vi.waitFor(() => expect(retryChecks).toBe(1));

    testState.refreshModels?.();
    await vi.waitFor(() => expect(retryChecks).toBe(2));
    await vi.waitFor(() => expect(latest()?.status).toBe("ready"));
    expect(latest()?.selected).toEqual(readyInspection().catalog.defaultModel);

    // The older answer arrives last and must not undo the retry.
    slowCheck.resolve({
      status: "unavailable",
      error: { code: "unavailable", message: "stale", retryable: true },
    } as never);
    await hostRefresh;
    expect(availability()).toBe("ready");
    expect(latest()?.status).toBe("ready");
  });

  it("confirms a pending Permission Mode selection while models refresh", async () => {
    installFakeBrowser();
    const inspection = {
      ...readyInspection(),
      permissionModes: {
        modes: [
          { id: "default", label: "Default" },
          { id: "acceptEdits", label: "Accept edits" },
        ],
        defaultModeId: "default",
      },
    };
    inspection.capabilities.configuration.selectPermissionMode = true;
    const model = inspection.catalog.defaultModel;
    const permission = Promise.withResolvers<{ effectivePermissionModeId: string }>();
    const pendingRefresh = Promise.withResolvers<typeof inspection>();
    const client = {
      listHarnessPlugins,
      inspectHarness: vi.fn(async ({ refresh }: { refresh?: boolean }) =>
        refresh ? pendingRefresh.promise : inspection,
      ),
      inspectThread: async () => ({
        owner: "external" as const,
        harnessId: "claude-code",
        transportModelId: "codexhost/claude-code-native@claude-model-v1.b3B1cw@default@auto",
        effectiveModel: model,
        effectivePermissionModeId: "default",
        locked: true,
      }),
      inspectThreadCommands: async () => ({ commands: [] }),
      inspectThreadUsage: async () => ({ usage: null, accountCredits: null }),
      selectThreadPermissionMode: vi.fn(() => permission.promise),
    };
    const { installRendererBindingProbe } = await import("../src/renderer-binding-probe.js");
    const probe = installRendererBindingProbe({
      enabledAgents: ["codex", "claude-code"],
      defaultAgent: "codex",
    });
    probe.setAdapter(
      { state: "ready", reason: "ready", modelUpdates: 0, hook: "request-bridge" },
      undefined,
      () => true,
      { currentHostId: () => "local", clientForHost: () => client } as never,
    );
    await vi.waitFor(() => {
      expect(testState.renderedPermissionMode).toMatchObject({
        status: "ready",
        selected: "default",
      });
    });
    const { selectPermissionMode, refreshModels } = testState;
    assert(selectPermissionMode && refreshModels);
    selectPermissionMode("acceptEdits");
    expect(client.selectThreadPermissionMode).toHaveBeenCalledWith({
      threadId: "thread-a",
      permissionModeId: "acceptEdits",
    });
    expect(testState.renderedPermissionMode?.status).toBe("selecting");
    refreshModels();
    expect(testState.renderedModelViews.at(-1)?.refreshing).toBe(true);

    permission.resolve({ effectivePermissionModeId: "acceptEdits" });
    await vi.waitFor(() => {
      expect(testState.renderedPermissionMode).toMatchObject({
        status: "ready",
        selected: "acceptEdits",
      });
    });
    expect(testState.renderedModelViews.at(-1)?.refreshing).toBe(true);
    pendingRefresh.resolve(inspection);
    await vi.waitFor(() => expect(testState.renderedModelViews.at(-1)?.refreshing).not.toBe(true));
    expect(testState.renderedPermissionMode).toMatchObject({
      status: "ready",
      selected: "acceptEdits",
    });
  });

  it("discards a model refresh after replacing its Composer", async () => {
    installFakeBrowser();
    testState.modelTarget = ["default"];
    const pending = Promise.withResolvers<ReturnType<typeof readyInspection>>();
    const client = {
      listHarnessPlugins,
      inspectHarness: vi.fn(async ({ refresh }: { refresh?: boolean }) =>
        refresh ? pending.promise : readyInspection(),
      ),
    };
    const { installRendererBindingProbe } = await import("../src/renderer-binding-probe.js");
    const probe = installRendererBindingProbe({
      enabledAgents: ["codex", "claude-code"],
      defaultAgent: "claude-code",
    });
    probe.setAdapter(
      { state: "ready", reason: "ready", modelUpdates: 0, hook: "request-bridge" },
      undefined,
      () => true,
      { currentHostId: () => "local", clientForHost: () => client } as never,
    );
    const latest = () => testState.renderedModelViews.at(-1);
    await vi.waitFor(() => expect(latest()?.status).toBe("ready"));
    const { composer, refreshModels, notifyMutations } = testState;
    assert(refreshModels && notifyMutations);
    refreshModels();
    const refreshResponse = client.inspectHarness.mock.results.at(-1)?.value;
    assert(refreshResponse);
    expect(latest()?.refreshing).toBe(true);

    const replacement = Object.assign(Object.create(Element.prototype) as Element, composer);
    Object.assign(composer, { isConnected: false });
    testState.composer = replacement;
    notifyMutations([
      {
        type: "childList",
        target: document.body,
        addedNodes: [replacement],
        removedNodes: [composer],
      } as unknown as MutationRecord,
    ]);
    for (const callback of testState.animationFrames.splice(0)) callback(performance.now());
    await vi.waitFor(() => {
      expect(testState.refreshModels).not.toBe(refreshModels);
      expect(latest()?.status).toBe("ready");
      expect(latest()?.refreshing).not.toBe(true);
    });
    pending.resolve(readyInspection("stale-model"));
    await refreshResponse;
    expect(latest()?.catalog).toEqual(readyInspection().catalog);
    expect(
      testState.renderedModelViews.some(
        ({ catalog }) => catalog?.defaultModel?.id === "stale-model",
      ),
    ).toBe(false);
  });

  it("discards a model refresh that finishes after switching Harnesses", async () => {
    installFakeBrowser();
    testState.modelTarget = ["default"];
    const pending = Promise.withResolvers<ReturnType<typeof readyInspection>>();
    const client = {
      listHarnessPlugins,
      inspectHarness: vi.fn(
        async ({ harnessId, refresh }: { harnessId: string; refresh?: boolean }) =>
          refresh ? pending.promise : readyInspection(harnessId === "pi" ? "pi-model" : undefined),
      ),
    };
    const { installRendererBindingProbe } = await import("../src/renderer-binding-probe.js");
    const probe = installRendererBindingProbe({
      enabledAgents: ["codex", "claude-code", "pi"],
      defaultAgent: "claude-code",
    });
    probe.setAdapter(
      { state: "ready", reason: "ready", modelUpdates: 0, hook: "request-bridge" },
      undefined,
      () => true,
      { currentHostId: () => "local", clientForHost: () => client } as never,
    );
    const latest = () => testState.renderedModelViews.at(-1);
    await vi.waitFor(() => expect(latest()?.status).toBe("ready"));
    testState.refreshModels?.();
    expect(latest()?.refreshing).toBe(true);
    testState.selectAgent?.("pi");
    await vi.waitFor(() => expect(latest()?.selected?.id).toBe("pi-model"));
    pending.resolve(readyInspection("stale-claude-model"));
    await pending.promise;
    await Promise.resolve();
    expect(latest()).toMatchObject({
      status: "ready",
      catalog: readyInspection("pi-model").catalog,
    });
    expect(latest()?.refreshing).not.toBe(true);
    expect(
      testState.renderedModelViews.some((view) =>
        view.catalog?.models.some(({ ref }) => ref.id === "stale-claude-model"),
      ),
    ).toBe(false);
  });

  it("reloads a same-Host empty Claude catalog on explicit refresh", async () => {
    installFakeBrowser();
    let claudeInspections = 0;
    const hostA = {
      listHarnessPlugins,
      inspectHarness: vi.fn(({ harnessId }: { harnessId: string }) => {
        if (harnessId !== "claude-code") return Promise.resolve(readyInspection());
        claudeInspections += 1;
        return Promise.resolve(claudeInspections === 2 ? emptyInspection() : readyInspection());
      }),
      inspectThread: vi.fn(async () => ({
        owner: "external" as const,
        harnessId: "claude-code",
        transportModelId:
          "codexhost/claude-code-native@claude-model-v1.b3B1cw@bypassPermissions@auto",
        effectiveModel: harnessModelRefSchema.parse({ id: "claude-model-v1.b3B1cw" }),
        history: { fork: true, forkAcrossCwd: false, rollbackLastTurn: true },
        locked: true,
      })),
      inspectThreadCommands: vi.fn(async () => ({ commands: [] })),
      inspectThreadUsage: vi.fn(async () => ({
        threadId: "thread-a",
        usage: null,
        accountCredits: null,
      })),
    };
    const local = { listHarnessPlugins, inspectHarness: vi.fn(async () => readyInspection()) };
    const modelControl = {
      currentHostId: () => "host-a",
      clientForHost: vi.fn((hostId: string) => (hostId === "host-a" ? hostA : local)),
      inspectHarness: local.inspectHarness,
      inspectThread: vi.fn(),
      inspectThreadCommands: vi.fn(async () => ({ commands: [] })),
      inspectThreadUsage: vi.fn(),
      subscribeThreadUsage: () => () => undefined,
    };
    const { installRendererBindingProbe } = await import("../src/renderer-binding-probe.js");
    const probe = installRendererBindingProbe({
      enabledAgents: ["codex", "claude-code"],
      defaultAgent: "codex",
    });
    probe.setAdapter(
      { state: "ready", reason: "ready", modelUpdates: 0, hook: "request-bridge" },
      undefined,
      undefined,
      modelControl as never,
    );

    await vi.waitFor(() => {
      expect(testState.renderedModelViews.at(-1)).toMatchObject({ status: "empty" });
    });
    expect(claudeInspections).toBe(2);
    const preventDefault = vi.fn();
    const stopImmediatePropagation = vi.fn();
    testState.documentListeners.get("submit")?.({
      target: testState.composer,
      preventDefault,
      stopImmediatePropagation,
    } as unknown as Event);
    expect(preventDefault).toHaveBeenCalledOnce();
    expect(stopImmediatePropagation).toHaveBeenCalledOnce();

    await testState.getConnectionDiagnostics?.()?.refresh();
    await vi.waitFor(() => expect(claudeInspections).toBeGreaterThan(2));
    const inspectionsAfterRefresh = claudeInspections;
    await new Promise((resolve) => setTimeout(resolve, 25));

    expect(claudeInspections).toBe(inspectionsAfterRefresh);
    expect(testState.renderedModelViews.at(-1)).toMatchObject({
      status: "ready",
      catalog: readyInspection().catalog,
    });
    expect(testState.renderedModelViews).not.toContainEqual(
      expect.objectContaining({ status: "error" }),
    );
  });

  it("inspects draft external Harness credits using cached account telemetry instead of forcing refresh", async () => {
    installFakeBrowser();
    testState.modelTarget = ["default"];
    const inspectHarnessAccount = vi.fn(async ({ harnessId }: { harnessId: string }) => ({
      harnessId,
      harnessName: "Antigravity",
      account: { credits: { usedPercent: 18, periodType: "five_hour" as const } },
    }));
    const local = {
      listHarnessPlugins: vi.fn(async () => ({
        plugins: [{ id: "antigravity", name: "Antigravity", version: "1.0.0" }],
      })),
      inspectHarness: vi.fn(async () => readyInspection("gemini-4-neon")),
      inspectHarnessAccount,
      inspectThread: vi.fn(),
      inspectThreadCommands: vi.fn(async () => ({ commands: [] })),
      inspectThreadUsage: vi.fn(),
      subscribeThreadUsage: () => () => undefined,
    };
    const applyAgent = vi.fn(() => true);
    const { installRendererBindingProbe } = await import("../src/renderer-binding-probe.js");
    const probe = installRendererBindingProbe({
      enabledAgents: ["codex", "antigravity"],
      defaultAgent: "codex",
    });
    probe.setAdapter(
      { state: "ready", reason: "ready", modelUpdates: 0, hook: "request-bridge" },
      undefined,
      applyAgent,
      {
        ...local,
        currentHostId: () => "local",
        clientForHost: () => local,
      } as never,
    );
    await vi.waitFor(() => expect(local.inspectHarness).toHaveBeenCalled());
    await testState.selectAgent?.("antigravity");

    await vi.waitFor(() => expect(inspectHarnessAccount).toHaveBeenCalledTimes(1));
    expect(inspectHarnessAccount).toHaveBeenCalledWith({ harnessId: "antigravity" });
    expect(testState.renderedCredits).toMatchObject({ usedPercent: 18, periodType: "five_hour" });
  });

  it("avoids layout reads for official Codex questions checks and reuses applied draft carrier while typing", async () => {
    installFakeBrowser();
    testState.modelTarget = ["default", "client-new-thread:typing-perf"];
    const getClientRectsSpy = vi.fn(() => [{ width: 100, height: 40 }]);
    const getComputedStyleSpy = vi.fn(() => ({ visibility: "visible" }));
    (testState.composer as unknown as { getClientRects: unknown }).getClientRects =
      getClientRectsSpy;
    (window as unknown as { getComputedStyle: unknown }).getComputedStyle = getComputedStyleSpy;

    const { installRendererBindingProbe } = await import("../src/renderer-binding-probe.js");
    const probe = installRendererBindingProbe({
      enabledAgents: ["codex", "pi"],
      defaultAgent: "codex",
    });
    const applyAgent = vi.fn(() => true);
    probe.setAdapter(
      { state: "ready", reason: "ready", modelUpdates: 0, hook: "request-bridge" },
      undefined,
      applyAgent,
    );

    // Official Codex composer must short-circuit questions visibility checks before layout reads.
    expect(getClientRectsSpy).not.toHaveBeenCalled();
    expect(getComputedStyleSpy).not.toHaveBeenCalled();

    // Repeated typing on an already-applied draft reuses the applied carrier without re-invoking applyAgent.
    const callsAfterMount = applyAgent.mock.calls.length;
    const keyDownListener = testState.documentListeners.get("keydown");
    const beforeInputListener = testState.documentListeners.get("beforeinput");
    const clickListener = testState.documentListeners.get("click");
    assert(keyDownListener && beforeInputListener && clickListener);

    for (const key of ["a", "b", "c", "d", "e"]) {
      const keyEvent = Object.assign(new Event("keydown", { cancelable: true }), { key });
      Object.defineProperty(keyEvent, "target", { value: testState.editor });
      keyDownListener(keyEvent);
      expect(keyEvent.defaultPrevented).toBe(false);

      const inputEvent = Object.assign(new Event("beforeinput", { cancelable: true }), {
        inputType: "insertText",
      });
      Object.defineProperty(inputEvent, "target", { value: testState.editor });
      beforeInputListener(inputEvent);
      expect(inputEvent.defaultPrevented).toBe(false);
    }
    expect(applyAgent.mock.calls.length).toBe(callsAfterMount);

    // Submitting still performs a fresh applyAgent verification.
    const sendEvent = new Event("click", { cancelable: true });
    Object.defineProperty(sendEvent, "target", { value: testState.sendButton });
    clickListener(sendEvent);
    expect(applyAgent.mock.calls.length).toBe(callsAfterMount + 1);
  });

  it("deduplicates per-composer host lookups and skips full-document host scans on steady-state mutation scans while still detecting host switches", async () => {
    installFakeBrowser();
    let activeHost = "local";
    const localClient = {
      listHarnessPlugins: vi.fn(listHarnessPlugins),
      inspectHarness: vi.fn(async () => readyInspection()),
      inspectThread: vi.fn(async () => ({ owner: "codex", locked: true })),
      inspectThreadUsage: vi.fn(async () => ({ threadId: "thread-a", usage: null })),
      subscribeThreadUsage: () => () => undefined,
    };
    const remoteClient = {
      listHarnessPlugins: vi.fn(listHarnessPlugins),
      inspectHarness: vi.fn(async () => readyInspection()),
      inspectThread: vi.fn(async () => ({ owner: "codex", locked: true })),
      inspectThreadUsage: vi.fn(async () => ({ threadId: "thread-a", usage: null })),
      subscribeThreadUsage: () => () => undefined,
    };
    const currentHostId = vi.fn((composer?: Element) => (composer ? activeHost : activeHost));
    const knownHostIds = vi.fn(() => ["local", "remote-ssh:box"]);
    const canOpenHandoff = vi.fn((_composer: Element, _hostId?: string | null) => true);

    const { installRendererBindingProbe } = await import("../src/renderer-binding-probe.js");
    const probe = installRendererBindingProbe({
      enabledAgents: ["codex", "pi"],
      defaultAgent: "codex",
    });
    probe.setAdapter(
      { state: "ready", reason: "ready", modelUpdates: 0, hook: "request-bridge" },
      undefined,
      undefined,
      {
        currentHostId,
        knownHostIds,
        clientForHost: (hostId: string) => (hostId === "local" ? localClient : remoteClient),
      } as never,
      vi.fn(() => true),
      canOpenHandoff,
    );

    const flushAnimationFrame = () => {
      const callbacks = testState.animationFrames.splice(0);
      for (const callback of callbacks) callback(0);
    };
    const triggerMutationScan = () => {
      testState.notifyMutations?.([
        {
          type: "childList",
          target: document.documentElement,
          addedNodes: [],
          removedNodes: [],
        } as unknown as MutationRecord,
      ]);
      flushAnimationFrame();
    };

    try {
      await vi.waitFor(() => expect(localClient.listHarnessPlugins).toHaveBeenCalledOnce());
      currentHostId.mockClear();
      knownHostIds.mockClear();
      canOpenHandoff.mockClear();

      // Steady-state scan: resolves each mounted composer's hostId once (shared with canOpenHandoff),
      // and avoids redundant full-document knownHostIds() and unscoped currentHostId() scans.
      triggerMutationScan();
      expect(currentHostId).toHaveBeenCalledTimes(1);
      expect(currentHostId).toHaveBeenCalledWith(testState.composer);
      expect(knownHostIds).not.toHaveBeenCalled();
      expect(canOpenHandoff).toHaveBeenCalledWith(testState.composer, "local");

      // Host switch on the mounted composer is detected immediately on the next scan.
      activeHost = "remote-ssh:box";
      currentHostId.mockClear();
      triggerMutationScan();
      await vi.waitFor(() => expect(remoteClient.inspectThread).toHaveBeenCalledOnce());
      expect(currentHostId).toHaveBeenCalledWith(testState.composer);
      expect(currentHostId).toHaveBeenCalledWith(undefined);

      // When a mounted composer's live host drops to null, scan() and renderMounted()
      // both pass null (never stale mounted.hostId) to canOpenHandoff without looping.
      activeHost = null as unknown as string;
      canOpenHandoff.mockImplementation(
        (_composer: Element, hostId?: string | null) => hostId != null,
      );
      canOpenHandoff.mockClear();
      triggerMutationScan();
      expect(canOpenHandoff).toHaveBeenCalledWith(testState.composer, null);
      expect(canOpenHandoff.mock.calls.every(([, hostId]) => hostId === null)).toBe(true);
      canOpenHandoff.mockClear();
      triggerMutationScan();
      expect(canOpenHandoff).toHaveBeenCalledTimes(1);
      expect(canOpenHandoff).toHaveBeenCalledWith(testState.composer, null);

      // Raw "durable" hostId is preserved for handoff availability checks instead of normalizing to null.
      activeHost = "durable";
      canOpenHandoff.mockClear();
      triggerMutationScan();
      expect(canOpenHandoff).toHaveBeenCalledWith(testState.composer, "durable");
    } finally {
      probe.dispose();
    }
  });

  it("rebinds roles and settings entry when setPlugins replaces the picker after plugin catalog load", async () => {
    installFakeBrowser();
    testState.replacePickerOnSetPlugins = true;
    testState.settingsUpdateState = {
      updateAvailable: true,
      updateReadyVersion: "2.3.4",
      latestVersion: "2.3.4",
    };

    let resolvePlugins: ((value: Awaited<ReturnType<typeof listHarnessPlugins>>) => void) | null =
      null;
    const pendingPlugins = new Promise<Awaited<ReturnType<typeof listHarnessPlugins>>>(
      (resolve) => {
        resolvePlugins = resolve;
      },
    );
    const roles = [
      {
        slug: "reviewer",
        name: "Reviewer",
        harnessId: "pi",
        avatar: "builtin:reviewer-otter",
      },
    ];
    const localClient = {
      listHarnessPlugins: vi.fn(() => pendingPlugins),
      inspectHarness: vi.fn(async () => readyInspection()),
      inspectThread: vi.fn(async () => ({ owner: "codex", locked: true })),
      inspectThreadUsage: vi.fn(async () => ({ threadId: "thread-a", usage: null })),
      subscribeThreadUsage: () => () => undefined,
      sendDesktopSurfaceRequest: vi.fn(async (method: string) => {
        if (method === ROLES_LIST_METHOD) return { roles };
        return {};
      }),
    };

    const { installRendererBindingProbe } = await import("../src/renderer-binding-probe.js");
    const probe = installRendererBindingProbe({
      enabledAgents: ["codex", "pi"],
      defaultAgent: "codex",
    });
    probe.setAdapter(
      { state: "ready", reason: "ready", modelUpdates: 0, hook: "request-bridge" },
      undefined,
      undefined,
      {
        currentHostId: () => "local",
        knownHostIds: () => ["local"],
        clientForHost: () => localClient,
      } as never,
    );

    try {
      await vi.waitFor(() =>
        expect(localClient.sendDesktopSurfaceRequest).toHaveBeenCalledWith(
          ROLES_LIST_METHOD,
          expect.objectContaining({ locale: "en" }),
        ),
      );
      expect(testState.mountedPickers).toHaveLength(1);
      const initialPicker = testState.mountedPickers[0];
      assert(initialPicker);
      expect(initialPicker.setRoles).toHaveBeenCalledWith(
        roles,
        expect.any(Function),
        expect.any(Function),
      );
      expect(initialPicker.setSettingsEntry).toHaveBeenCalledWith(
        expect.objectContaining({
          updateLabel: expect.stringContaining("2.3.4"),
          onOpen: expect.any(Function),
        }),
      );

      // Resolving the async plugin catalog causes setPlugins to mount a replacement picker.
      resolvePlugins?.(await listHarnessPlugins());
      await vi.waitFor(() => expect(testState.mountedPickers).toHaveLength(2));
      const replacementPicker = testState.mountedPickers[1];
      assert(replacementPicker);
      expect(replacementPicker.setRoles).toHaveBeenCalledWith(
        roles,
        expect.any(Function),
        expect.any(Function),
      );
      expect(replacementPicker.setSettingsEntry).toHaveBeenCalledWith(
        expect.objectContaining({
          updateLabel: expect.stringContaining("2.3.4"),
          onOpen: expect.any(Function),
        }),
      );
    } finally {
      probe.dispose();
    }
  });

  it("keeps a locked external Thread selectable via its native session catalog when global inspectHarness fails without marking global availability ready", async () => {
    installFakeBrowser();
    const modelA = harnessModelRefSchema.parse({ id: "gemini-3.1-pro" });
    const modelB = harnessModelRefSchema.parse({ id: "claude-opus-4-6" });
    const modelC = harnessModelRefSchema.parse({ id: "gemini-4-neon" });
    const high = harnessThinkingOptionIdSchema.parse("high");
    const initialSessionCatalog: HarnessModelCatalog = {
      models: [
        { ref: modelA, label: "Gemini 3.1 Pro", supportedThinkingOptionIds: [high] },
        { ref: modelB, label: "Claude Opus 4.6", supportedThinkingOptionIds: [high] },
      ],
      defaultModel: modelA,
      thinkingOptions: [{ id: high, label: "High" }],
      defaultThinkingOptionId: high,
    };
    const refreshedSessionCatalog: HarnessModelCatalog = {
      ...initialSessionCatalog,
      models: [
        ...initialSessionCatalog.models,
        { ref: modelC, label: "Gemini 4 Neon", supportedThinkingOptionIds: [high] },
      ],
    };
    let currentCatalog = initialSessionCatalog;
    let currentModel = modelA;
    const eligibilityError = {
      code: "unavailable" as const,
      message: "Eligibility check failed: not currently available in your location",
      retryable: true,
    };
    const localClient = {
      listHarnessPlugins: vi.fn(async () => ({
        plugins: [
          harnessPluginDescriptorSchema.parse({
            id: "antigravity",
            name: "Antigravity CLI",
            version: "1.0.0",
          }),
        ],
      })),
      inspectHarness: vi.fn(async () => ({
        status: "unavailable" as const,
        error: eligibilityError,
      })),
      inspectThread: vi.fn(async () => ({
        owner: "external" as const,
        locked: true as const,
        harnessId: harnessIdSchema.parse("antigravity"),
        transportModelId: "codexhost/antigravity-native",
        effectiveModel: currentModel,
        effectiveThinkingOptionId: high,
        availableThinkingOptions: [{ id: high, label: "High" }],
        catalog: currentCatalog,
        history: { fork: true, forkAcrossCwd: false, rollbackLastTurn: true },
      })),
      inspectThreadCommands: vi.fn(async () => ({ commands: [] })),
      selectThreadModel: vi.fn(async ({ model }: { threadId: string; model: typeof modelB }) => {
        currentModel = model;
        return {
          effectiveModel: model,
          effectiveThinkingOptionId: high,
          availableThinkingOptions: [{ id: high, label: "High" }],
        };
      }),
      inspectThreadUsage: vi.fn(async () => ({ threadId: "thread-a", usage: null })),
      subscribeThreadUsage: () => () => undefined,
      sendDesktopSurfaceRequest: vi.fn(async () => ({ roles: [] })),
    };

    const { installRendererBindingProbe } = await import("../src/renderer-binding-probe.js");
    const probe = installRendererBindingProbe({
      enabledAgents: ["codex", "antigravity"],
      defaultAgent: "codex",
    });
    probe.setAdapter(
      { state: "ready", reason: "ready", modelUpdates: 0, hook: "request-bridge" },
      undefined,
      () => true,
      {
        ...localClient,
        currentHostId: () => "local",
        knownHostIds: () => ["local"],
        clientForHost: () => localClient,
      } as never,
    );

    try {
      await vi.waitFor(() => {
        const last = testState.renderedModelViews.at(-1);
        expect(last?.status).toBe("ready");
        expect(last?.catalog?.models.map((m) => m.ref.id)).toEqual([
          "gemini-3.1-pro",
          "claude-opus-4-6",
        ]);
      });
      // Wait for background availability to settle as unavailable and confirm the locked Thread stays ready without blocking send.
      await vi.waitFor(() => {
        expect(probe.status().availability.antigravity).toBe("unavailable");
      });
      expect(testState.renderedModelViews.at(-1)?.status).toBe("ready");
      expect(testState.renderedPermissionMode?.status).toBe("unsupported");

      // Switching model goes through native selectThreadModel and confirms the new model.
      assert(testState.selectModel);
      testState.selectModel(harnessModelRefKey(modelB));
      await vi.waitFor(() => {
        const last = testState.renderedModelViews.at(-1);
        expect(last?.status).toBe("ready");
        expect(last?.selected?.id).toBe("claude-opus-4-6");
      });
      expect(localClient.selectThreadModel).toHaveBeenCalledWith({
        threadId: "thread-a",
        model: modelB,
      });

      // Refreshing models on the locked Thread updates from native session catalog even when global inspectHarness still fails.
      currentCatalog = refreshedSessionCatalog;
      assert(testState.refreshModels);
      testState.refreshModels();
      await vi.waitFor(() => {
        const last = testState.renderedModelViews.at(-1);
        expect(last?.status).toBe("ready");
        expect(last?.catalog?.models.map((m) => m.ref.id)).toEqual([
          "gemini-3.1-pro",
          "claude-opus-4-6",
          "gemini-4-neon",
        ]);
      });
      expect(probe.status().availability.antigravity).toBe("unavailable");
    } finally {
      probe.dispose();
    }
  });

  it("keeps an error and allows retry when a locked external Thread has an empty session catalog while global inspectHarness fails, then recovers on retry", async () => {
    installFakeBrowser();
    const modelA = harnessModelRefSchema.parse({ id: "gemini-3.1-pro" });
    const modelB = harnessModelRefSchema.parse({ id: "claude-opus-4-6" });
    let threadCatalog: HarnessModelCatalog = { models: [], thinkingOptions: [] };
    const localClient = {
      listHarnessPlugins: vi.fn(async () => ({
        plugins: [
          harnessPluginDescriptorSchema.parse({
            id: "antigravity",
            name: "Antigravity CLI",
            version: "1.0.0",
          }),
        ],
      })),
      inspectHarness: vi.fn(async () => ({
        status: "unavailable" as const,
        error: {
          code: "unavailable" as const,
          message: "Eligibility check failed",
          retryable: true,
        },
      })),
      inspectThread: vi.fn(async () => ({
        owner: "external" as const,
        locked: true as const,
        harnessId: harnessIdSchema.parse("antigravity"),
        transportModelId: "codexhost/antigravity-native",
        effectiveModel: modelA,
        catalog: threadCatalog,
        history: { fork: true, forkAcrossCwd: false, rollbackLastTurn: true },
      })),
      inspectThreadCommands: vi.fn(async () => ({ commands: [] })),
      inspectThreadUsage: vi.fn(async () => ({ threadId: "thread-a", usage: null })),
      subscribeThreadUsage: () => () => undefined,
      sendDesktopSurfaceRequest: vi.fn(async () => ({ roles: [] })),
    };

    const { installRendererBindingProbe } = await import("../src/renderer-binding-probe.js");
    const probe = installRendererBindingProbe({
      enabledAgents: ["codex", "antigravity"],
      defaultAgent: "codex",
    });
    probe.setAdapter(
      { state: "ready", reason: "ready", modelUpdates: 0, hook: "request-bridge" },
      undefined,
      () => true,
      {
        ...localClient,
        currentHostId: () => "local",
        knownHostIds: () => ["local"],
        clientForHost: () => localClient,
      } as never,
    );

    try {
      await vi.waitFor(() => {
        const last = testState.renderedModelViews.at(-1);
        expect(last?.status).toBe("error");
        expect(last?.catalog).toBeUndefined();
      });
      await vi.waitFor(() => {
        expect(probe.status().availability.antigravity).toBe("unavailable");
      });

      // After the native session reconnects and returns models, Retry recovers the Thread without marking global availability ready.
      threadCatalog = {
        models: [
          { ref: modelA, label: "Gemini 3.1 Pro" },
          { ref: modelB, label: "Claude Opus 4.6" },
        ],
        defaultModel: modelA,
        thinkingOptions: [],
      };
      assert(testState.refreshModels);
      testState.refreshModels();
      await vi.waitFor(() => {
        const last = testState.renderedModelViews.at(-1);
        expect(last?.status).toBe("ready");
        expect(last?.catalog?.models.map((m) => m.ref.id)).toEqual([
          "gemini-3.1-pro",
          "claude-opus-4-6",
        ]);
      });
      expect(probe.status().availability.antigravity).toBe("unavailable");
    } finally {
      probe.dispose();
    }
  });

  it("does not abort an in-flight selectThreadModel on a locked Thread using session catalog when background availability retry returns unavailable", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      installFakeBrowser();
      const modelA = harnessModelRefSchema.parse({ id: "gemini-3.1-pro" });
      const modelB = harnessModelRefSchema.parse({ id: "claude-opus-4-6" });
      const high = harnessThinkingOptionIdSchema.parse("high");
      const sessionCatalog: HarnessModelCatalog = {
        models: [
          { ref: modelA, label: "Gemini 3.1 Pro", supportedThinkingOptionIds: [high] },
          { ref: modelB, label: "Claude Opus 4.6", supportedThinkingOptionIds: [high] },
        ],
        defaultModel: modelA,
        thinkingOptions: [{ id: high, label: "High" }],
        defaultThinkingOptionId: high,
      };
      let currentModel = modelA;
      let resolveSelection:
        | ((value: {
            effectiveModel: typeof modelB;
            effectiveThinkingOptionId: typeof high;
            availableThinkingOptions: Array<{ id: typeof high; label: string }>;
          }) => void)
        | undefined;
      const localClient = {
        listHarnessPlugins: vi.fn(async () => ({
          plugins: [
            harnessPluginDescriptorSchema.parse({
              id: "antigravity",
              name: "Antigravity CLI",
              version: "1.0.0",
            }),
          ],
        })),
        inspectHarness: vi.fn(async () => ({
          status: "unavailable" as const,
          error: {
            code: "unavailable" as const,
            message: "Eligibility check failed",
            retryable: true,
          },
        })),
        inspectThread: vi.fn(async () => ({
          owner: "external" as const,
          locked: true as const,
          harnessId: harnessIdSchema.parse("antigravity"),
          transportModelId: "codexhost/antigravity-native",
          effectiveModel: currentModel,
          effectiveThinkingOptionId: high,
          availableThinkingOptions: [{ id: high, label: "High" }],
          catalog: sessionCatalog,
          history: { fork: true, forkAcrossCwd: false, rollbackLastTurn: true },
        })),
        inspectThreadCommands: vi.fn(async () => ({ commands: [] })),
        selectThreadModel: vi.fn(
          ({ model }: { threadId: string; model: typeof modelB }) =>
            new Promise<{
              effectiveModel: typeof modelB;
              effectiveThinkingOptionId: typeof high;
              availableThinkingOptions: Array<{ id: typeof high; label: string }>;
            }>((resolve) => {
              resolveSelection = (result) => {
                currentModel = model;
                resolve(result);
              };
            }),
        ),
        inspectThreadUsage: vi.fn(async () => ({ threadId: "thread-a", usage: null })),
        subscribeThreadUsage: () => () => undefined,
        sendDesktopSurfaceRequest: vi.fn(async () => ({ roles: [] })),
      };

      const { installRendererBindingProbe } = await import("../src/renderer-binding-probe.js");
      const probe = installRendererBindingProbe({
        enabledAgents: ["codex", "antigravity"],
        defaultAgent: "codex",
      });
      probe.setAdapter(
        { state: "ready", reason: "ready", modelUpdates: 0, hook: "request-bridge" },
        undefined,
        () => true,
        {
          ...localClient,
          currentHostId: () => "local",
          knownHostIds: () => ["local"],
          clientForHost: () => localClient,
        } as never,
      );

      try {
        await vi.waitFor(() => {
          const last = testState.renderedModelViews.at(-1);
          expect(last?.status).toBe("ready");
          expect(last?.selected?.id).toBe("gemini-3.1-pro");
          expect(probe.status().availability.antigravity).toBe("unavailable");
        });

        // Start switching model and leave selectThreadModel in flight.
        assert(testState.selectModel);
        testState.selectModel(harnessModelRefKey(modelB));
        expect(testState.renderedModelViews.at(-1)?.status).toBe("selecting");
        const availabilityCallsBefore = localClient.inspectHarness.mock.calls.length;

        // Fire the scheduled background availability retry while selectThreadModel is still pending.
        await vi.advanceTimersByTimeAsync(500);
        await vi.waitFor(() => {
          expect(localClient.inspectHarness.mock.calls.length).toBeGreaterThan(
            availabilityCallsBefore,
          );
        });
        expect(testState.renderedModelViews.at(-1)?.status).toBe("selecting");

        // Resolve selectThreadModel and ensure the confirmed selection is not dropped as stale.
        assert(resolveSelection);
        resolveSelection({
          effectiveModel: modelB,
          effectiveThinkingOptionId: high,
          availableThinkingOptions: [{ id: high, label: "High" }],
        });
        await vi.waitFor(() => {
          const last = testState.renderedModelViews.at(-1);
          expect(last?.status).toBe("ready");
          expect(last?.selected?.id).toBe("claude-opus-4-6");
        });
      } finally {
        probe.dispose();
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("transitions a locked Thread to a retryable error view when refresh returns an empty session catalog and global inspectHarness also fails", async () => {
    installFakeBrowser();
    const modelA = harnessModelRefSchema.parse({ id: "gemini-3.1-pro" });
    const modelB = harnessModelRefSchema.parse({ id: "claude-opus-4-6" });
    const modelC = harnessModelRefSchema.parse({ id: "gemini-4-neon" });
    const initialSessionCatalog: HarnessModelCatalog = {
      models: [
        { ref: modelA, label: "Gemini 3.1 Pro" },
        { ref: modelB, label: "Claude Opus 4.6" },
      ],
      defaultModel: modelA,
      thinkingOptions: [],
    };
    const recoveredSessionCatalog: HarnessModelCatalog = {
      models: [
        { ref: modelA, label: "Gemini 3.1 Pro" },
        { ref: modelC, label: "Gemini 4 Neon" },
      ],
      defaultModel: modelA,
      thinkingOptions: [],
    };
    let currentCatalog: HarnessModelCatalog = initialSessionCatalog;
    const localClient = {
      listHarnessPlugins: vi.fn(async () => ({
        plugins: [
          harnessPluginDescriptorSchema.parse({
            id: "antigravity",
            name: "Antigravity CLI",
            version: "1.0.0",
          }),
        ],
      })),
      inspectHarness: vi.fn(async () => ({
        status: "unavailable" as const,
        error: {
          code: "unavailable" as const,
          message: "Eligibility check failed",
          retryable: true,
        },
      })),
      inspectThread: vi.fn(async () => ({
        owner: "external" as const,
        locked: true as const,
        harnessId: harnessIdSchema.parse("antigravity"),
        transportModelId: "codexhost/antigravity-native",
        effectiveModel: modelA,
        catalog: currentCatalog,
        history: { fork: true, forkAcrossCwd: false, rollbackLastTurn: true },
      })),
      inspectThreadCommands: vi.fn(async () => ({ commands: [] })),
      inspectThreadUsage: vi.fn(async () => ({ threadId: "thread-a", usage: null })),
      subscribeThreadUsage: () => () => undefined,
      sendDesktopSurfaceRequest: vi.fn(async () => ({ roles: [] })),
    };

    const { installRendererBindingProbe } = await import("../src/renderer-binding-probe.js");
    const probe = installRendererBindingProbe({
      enabledAgents: ["codex", "antigravity"],
      defaultAgent: "codex",
    });
    probe.setAdapter(
      { state: "ready", reason: "ready", modelUpdates: 0, hook: "request-bridge" },
      undefined,
      () => true,
      {
        ...localClient,
        currentHostId: () => "local",
        knownHostIds: () => ["local"],
        clientForHost: () => localClient,
      } as never,
    );

    try {
      await vi.waitFor(() => {
        const last = testState.renderedModelViews.at(-1);
        expect(last?.status).toBe("ready");
        expect(last?.catalog?.models.map((m) => m.ref.id)).toEqual([
          "gemini-3.1-pro",
          "claude-opus-4-6",
        ]);
        expect(probe.status().availability.antigravity).toBe("unavailable");
      });

      // Refresh returns an empty session catalog while global inspectHarness still fails.
      currentCatalog = { models: [], thinkingOptions: [] };
      assert(testState.refreshModels);
      testState.refreshModels();
      await vi.waitFor(() => {
        const last = testState.renderedModelViews.at(-1);
        expect(last?.refreshing).not.toBe(true);
        expect(last?.status).toBe("error");
      });
      const failedView = testState.renderedModelViews.at(-1);
      assert(failedView);
      expect(failedView.catalog).toBeUndefined();
      expect(failedView.error).toBe("Eligibility check failed");
      expect(canRetryRendererModelCatalog(failedView)).toBe(true);

      // Retrying once the native session catalog recovers restores the ready catalog.
      currentCatalog = recoveredSessionCatalog;
      testState.refreshModels();
      await vi.waitFor(() => {
        const last = testState.renderedModelViews.at(-1);
        expect(last?.status).toBe("ready");
        expect(last?.catalog?.models.map((m) => m.ref.id)).toEqual([
          "gemini-3.1-pro",
          "gemini-4-neon",
        ]);
      });
      expect(probe.status().availability.antigravity).toBe("unavailable");
    } finally {
      probe.dispose();
    }
  });

  it("shows newly refreshed readyInspection models on a locked Thread even when sessionCatalog still holds the older snapshot", async () => {
    installFakeBrowser();
    const modelA = harnessModelRefSchema.parse({ id: "gemini-3.1-pro" });
    const modelB = harnessModelRefSchema.parse({ id: "claude-opus-4-6" });
    const modelC = harnessModelRefSchema.parse({ id: "gemini-4-neon" });
    const staleSessionCatalog: HarnessModelCatalog = {
      models: [
        { ref: modelA, label: "Gemini 3.1 Pro" },
        { ref: modelB, label: "Claude Opus 4.6" },
      ],
      defaultModel: modelA,
      thinkingOptions: [],
    };
    let upgraded = false;
    const localClient = {
      listHarnessPlugins: vi.fn(async () => ({
        plugins: [
          harnessPluginDescriptorSchema.parse({
            id: "antigravity",
            name: "Antigravity CLI",
            version: "1.0.0",
          }),
        ],
      })),
      inspectHarness: vi.fn(async () => ({
        status: "ready" as const,
        catalog: {
          models: [
            { ref: modelA, label: "Gemini 3.1 Pro" },
            { ref: modelB, label: "Claude Opus 4.6" },
            ...(upgraded ? [{ ref: modelC, label: "Gemini 4 Neon" }] : []),
          ],
          defaultModel: modelA,
          thinkingOptions: [],
        },
        capabilities: {
          configuration: {
            selectModel: true,
            selectThinkingOption: false,
            selectPermissionMode: false,
            permissionModeScope: "live" as const,
          },
          history: { fork: true, forkAcrossCwd: false, rollbackLastTurn: true },
        },
      })),
      inspectThread: vi.fn(async () => ({
        owner: "external" as const,
        locked: true as const,
        harnessId: harnessIdSchema.parse("antigravity"),
        transportModelId: "codexhost/antigravity-native",
        effectiveModel: modelA,
        catalog: staleSessionCatalog,
        history: { fork: true, forkAcrossCwd: false, rollbackLastTurn: true },
      })),
      selectThreadModel: vi.fn(async ({ model }: { threadId: string; model: typeof modelB }) => ({
        effectiveModel: model,
      })),
      inspectThreadCommands: vi.fn(async () => ({ commands: [] })),
      inspectThreadUsage: vi.fn(async () => ({ threadId: "thread-a", usage: null })),
      subscribeThreadUsage: () => () => undefined,
      sendDesktopSurfaceRequest: vi.fn(async () => ({ roles: [] })),
    };

    const { installRendererBindingProbe } = await import("../src/renderer-binding-probe.js");
    const probe = installRendererBindingProbe({
      enabledAgents: ["codex", "antigravity"],
      defaultAgent: "codex",
    });
    probe.setAdapter(
      { state: "ready", reason: "ready", modelUpdates: 0, hook: "request-bridge" },
      undefined,
      () => true,
      {
        ...localClient,
        currentHostId: () => "local",
        knownHostIds: () => ["local"],
        clientForHost: () => localClient,
      } as never,
    );

    try {
      await vi.waitFor(() => {
        const last = testState.renderedModelViews.at(-1);
        expect(last?.status).toBe("ready");
        expect(last?.catalog?.models.map((m) => m.ref.id)).toEqual([
          "gemini-3.1-pro",
          "claude-opus-4-6",
        ]);
      });

      upgraded = true;
      assert(testState.refreshModels);
      testState.refreshModels();
      await vi.waitFor(() => {
        const last = testState.renderedModelViews.at(-1);
        expect(last?.refreshing).not.toBe(true);
        expect(last?.status).toBe("ready");
        expect(last?.catalog?.models.map((m) => m.ref.id)).toEqual([
          "gemini-3.1-pro",
          "claude-opus-4-6",
          "gemini-4-neon",
        ]);
      });

      // Selecting modelB when inspectThread still returns the stale 2-model session catalog keeps modelC.
      assert(testState.selectModel);
      testState.selectModel(harnessModelRefKey(modelB));
      await vi.waitFor(() => {
        const last = testState.renderedModelViews.at(-1);
        expect(last?.status).toBe("ready");
        expect(last?.selected?.id).toBe("claude-opus-4-6");
        expect(last?.catalog?.models.map((m) => m.ref.id)).toEqual([
          "gemini-3.1-pro",
          "claude-opus-4-6",
          "gemini-4-neon",
        ]);
      });
    } finally {
      probe.dispose();
    }
  });

  it("renders empty status when a ready inspection returns an empty model catalog with selectModel enabled", async () => {
    installFakeBrowser();
    testState.modelTarget = ["default"];
    const localClient = {
      listHarnessPlugins: vi.fn(async () => ({
        plugins: [
          harnessPluginDescriptorSchema.parse({
            id: "kimi",
            name: "Kimi",
            version: "1.0.0",
          }),
        ],
      })),
      inspectHarness: vi.fn(async () => ({
        status: "ready" as const,
        catalog: { models: [], thinkingOptions: [] },
        capabilities: {
          configuration: {
            selectModel: true,
            selectThinkingOption: false,
            selectPermissionMode: false,
            permissionModeScope: "live" as const,
          },
          history: { fork: true, forkAcrossCwd: false, rollbackLastTurn: true },
        },
      })),
    };
    const { installRendererBindingProbe } = await import("../src/renderer-binding-probe.js");
    const probe = installRendererBindingProbe({
      enabledAgents: ["codex", "kimi"],
      defaultAgent: "kimi",
    });
    probe.setAdapter(
      { state: "ready", reason: "ready", modelUpdates: 0, hook: "request-bridge" },
      undefined,
      () => true,
      {
        ...localClient,
        currentHostId: () => "local",
        knownHostIds: () => ["local"],
        clientForHost: () => localClient,
      } as never,
    );
    try {
      await vi.waitFor(() => {
        const last = testState.renderedModelViews.at(-1);
        expect(last?.status).toBe("empty");
        expect(last?.catalog).toEqual({ models: [], thinkingOptions: [] });
      });
    } finally {
      probe.dispose();
    }
  });

  it("selects the fixed default model and allows draft submission when selectModel is false with a non-empty catalog", async () => {
    installFakeBrowser();
    testState.modelTarget = ["default"];
    const museModel = harnessModelRefSchema.parse({ id: "muse-default" });
    const applyAgent = vi.fn(() => true);
    const localClient = {
      listHarnessPlugins: vi.fn(async () => ({
        plugins: [
          harnessPluginDescriptorSchema.parse({
            id: "muse-app",
            name: "Meta Muse",
            version: "1.0.0",
          }),
        ],
      })),
      inspectHarness: vi.fn(async () => ({
        status: "ready" as const,
        catalog: {
          models: [{ ref: museModel, label: "Meta Muse" }],
          defaultModel: museModel,
          thinkingOptions: [],
        },
        capabilities: {
          configuration: {
            selectModel: false,
            selectThinkingOption: false,
            selectPermissionMode: false,
            permissionModeScope: "live" as const,
          },
          history: { fork: false, forkAcrossCwd: false, rollbackLastTurn: false },
        },
      })),
      selectThreadModel: vi.fn(),
    };
    const { installRendererBindingProbe } = await import("../src/renderer-binding-probe.js");
    const probe = installRendererBindingProbe({
      enabledAgents: ["codex", "muse-app"],
      defaultAgent: "muse-app",
    });
    probe.setAdapter(
      { state: "ready", reason: "ready", modelUpdates: 0, hook: "request-bridge" },
      undefined,
      applyAgent,
      {
        ...localClient,
        currentHostId: () => "local",
        knownHostIds: () => ["local"],
        clientForHost: () => localClient,
      } as never,
    );
    try {
      await vi.waitFor(() => {
        expect(testState.renderedModelViews.at(-1)).toMatchObject({
          status: "ready",
          selected: museModel,
          modelSelectionSupported: false,
          thinkingSelectionSupported: false,
        });
      });
      expect(applyAgent).toHaveBeenCalledWith(
        "muse-app",
        museModel,
        undefined,
        undefined,
        testState.composer,
      );

      const preventDefault = vi.fn();
      const stopImmediatePropagation = vi.fn();
      testState.documentListeners.get("submit")?.({
        target: testState.composer,
        preventDefault,
        stopImmediatePropagation,
      } as unknown as Event);
      expect(preventDefault).not.toHaveBeenCalled();
      expect(stopImmediatePropagation).not.toHaveBeenCalled();

      const applyCallsBeforeSelect = applyAgent.mock.calls.length;
      testState.selectModel?.(harnessModelRefKey(museModel));
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(applyAgent.mock.calls.length).toBe(applyCallsBeforeSelect);
      expect(localClient.selectThreadModel).not.toHaveBeenCalled();
    } finally {
      probe.dispose();
    }
  });

  it("keeps locked fixed-model Threads ready without calling selectThreadModel and preserves modelSelectionSupported across refresh and thinking changes", async () => {
    installFakeBrowser();
    const grokBotModel = harnessModelRefSchema.parse({ id: "grok-bot-default" });
    const lowThinking = harnessThinkingOptionIdSchema.parse("low");
    const highThinking = harnessThinkingOptionIdSchema.parse("high");
    const localClient = {
      listHarnessPlugins: vi.fn(async () => ({
        plugins: [
          harnessPluginDescriptorSchema.parse({
            id: "grok-bot",
            name: "Grok Bot",
            version: "1.0.0",
          }),
        ],
      })),
      inspectHarness: vi.fn(async () => ({
        status: "ready" as const,
        catalog: {
          models: [
            {
              ref: grokBotModel,
              label: "Grok Bot",
              supportedThinkingOptionIds: [lowThinking, highThinking],
            },
          ],
          defaultModel: grokBotModel,
          thinkingOptions: [
            { id: lowThinking, label: "Low" },
            { id: highThinking, label: "High" },
          ],
          defaultThinkingOptionId: lowThinking,
        },
        capabilities: {
          configuration: {
            selectModel: false,
            selectThinkingOption: true,
            selectPermissionMode: false,
            permissionModeScope: "live" as const,
          },
          history: { fork: false, forkAcrossCwd: false, rollbackLastTurn: false },
        },
      })),
      inspectThread: vi.fn(async () => ({
        owner: "external" as const,
        locked: true as const,
        harnessId: harnessIdSchema.parse("grok-bot"),
        transportModelId: encodeHarnessPluginRoute({
          harnessId: harnessIdSchema.parse("grok-bot"),
          model: grokBotModel,
          thinkingOptionId: lowThinking,
        }),
        effectiveModel: grokBotModel,
        effectiveThinkingOptionId: lowThinking,
        availableThinkingOptions: [
          { id: lowThinking, label: "Low" },
          { id: highThinking, label: "High" },
        ],
        history: { fork: false, forkAcrossCwd: false, rollbackLastTurn: false },
      })),
      selectThreadModel: vi.fn(),
      selectThreadThinking: vi.fn(async () => ({
        effectiveModel: grokBotModel,
        effectiveThinkingOptionId: highThinking,
        availableThinkingOptions: [
          { id: lowThinking, label: "Low" },
          { id: highThinking, label: "High" },
        ],
      })),
      inspectThreadCommands: vi.fn(async () => ({ commands: [] })),
      inspectThreadUsage: vi.fn(async () => ({ threadId: "thread-a", usage: null })),
      subscribeThreadUsage: () => () => undefined,
      sendDesktopSurfaceRequest: vi.fn(async () => ({ roles: [] })),
    };

    const { installRendererBindingProbe } = await import("../src/renderer-binding-probe.js");
    const probe = installRendererBindingProbe({
      enabledAgents: ["codex", "grok-bot"],
      defaultAgent: "codex",
    });
    probe.setAdapter(
      { state: "ready", reason: "ready", modelUpdates: 0, hook: "request-bridge" },
      undefined,
      () => true,
      {
        ...localClient,
        currentHostId: () => "local",
        knownHostIds: () => ["local"],
        clientForHost: () => localClient,
      } as never,
    );

    try {
      await vi.waitFor(() => {
        expect(testState.renderedModelViews.at(-1)).toMatchObject({
          status: "ready",
          selected: grokBotModel,
          selectedThinkingOptionId: lowThinking,
          modelSelectionSupported: false,
          thinkingSelectionSupported: true,
        });
      });

      const preventDefault = vi.fn();
      testState.documentListeners.get("submit")?.({
        target: testState.composer,
        preventDefault,
        stopImmediatePropagation: vi.fn(),
      } as unknown as Event);
      expect(preventDefault).not.toHaveBeenCalled();

      testState.selectModel?.(harnessModelRefKey(grokBotModel));
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(localClient.selectThreadModel).not.toHaveBeenCalled();

      testState.refreshModels?.();
      await vi.waitFor(() => {
        const last = testState.renderedModelViews.at(-1);
        expect(last?.refreshing).not.toBe(true);
        expect(last).toMatchObject({
          status: "ready",
          selected: grokBotModel,
          modelSelectionSupported: false,
          thinkingSelectionSupported: true,
        });
      });

      testState.selectThinking?.(highThinking);
      await vi.waitFor(() => {
        expect(testState.renderedModelViews.at(-1)).toMatchObject({
          status: "ready",
          selected: grokBotModel,
          selectedThinkingOptionId: highThinking,
          modelSelectionSupported: false,
          thinkingSelectionSupported: true,
        });
      });
    } finally {
      probe.dispose();
    }
  });

  it("still renders empty and blocks submission when selectModel is false and catalog.models is empty", async () => {
    installFakeBrowser();
    testState.modelTarget = ["default"];
    const applyAgent = vi.fn(() => true);
    const localClient = {
      listHarnessPlugins: vi.fn(async () => ({
        plugins: [
          harnessPluginDescriptorSchema.parse({
            id: "muse-app",
            name: "Meta Muse",
            version: "1.0.0",
          }),
        ],
      })),
      inspectHarness: vi.fn(async () => emptyInspection()),
    };
    const { installRendererBindingProbe } = await import("../src/renderer-binding-probe.js");
    const probe = installRendererBindingProbe({
      enabledAgents: ["codex", "muse-app"],
      defaultAgent: "muse-app",
    });
    probe.setAdapter(
      { state: "ready", reason: "ready", modelUpdates: 0, hook: "request-bridge" },
      undefined,
      applyAgent,
      {
        ...localClient,
        currentHostId: () => "local",
        knownHostIds: () => ["local"],
        clientForHost: () => localClient,
      } as never,
    );
    try {
      await vi.waitFor(() => {
        expect(testState.renderedModelViews.at(-1)).toMatchObject({
          status: "empty",
          catalog: { models: [], thinkingOptions: [] },
          modelSelectionSupported: false,
        });
      });
      expect(applyAgent.mock.calls.every((call) => call[1] === undefined)).toBe(true);
      const preventDefault = vi.fn();
      const stopImmediatePropagation = vi.fn();
      testState.documentListeners.get("submit")?.({
        target: testState.composer,
        preventDefault,
        stopImmediatePropagation,
      } as unknown as Event);
      expect(preventDefault).toHaveBeenCalledOnce();
      expect(stopImmediatePropagation).toHaveBeenCalledOnce();
    } finally {
      probe.dispose();
    }
  });
});
