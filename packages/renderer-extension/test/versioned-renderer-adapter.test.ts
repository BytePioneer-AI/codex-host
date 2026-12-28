import {
  decodeHarnessPluginRoute,
  harnessModelRefSchema,
  harnessPermissionModeIdSchema,
  harnessThinkingOptionIdSchema,
} from "@codexhost/shared-contracts";
import { describe, expect, it, vi } from "vitest";

import {
  ANTIGRAVITY_TRANSPORT_MODEL_ID,
  GROK_TRANSPORT_MODEL_ID,
  PI_TRANSPORT_MODEL_ID,
  decodeAntigravityTransportModelId,
  decodeClaudeTransportModelId,
  decodeDeepSeekHarnessTransportModelId,
  decodeGrokTransportModelId,
  decodeOpenCodeTransportModelId,
  decodePiTransportModelId,
  findActivePrewarmTargets,
  findComposerModelTarget,
  isAntigravityTransportModelId,
  isClaudeTransportModelId,
  isGrokTransportModelId,
  isOpenCodeTransportModelId,
  isPiTransportModelId,
  isDraftPrewarmPolicyReady,
  isMainProcessTitlePolicyReady,
  modelSelectionForAgent,
  hermesTransportModelId,
  threadIdFromComposerModelTarget,
} from "../src/index.js";
import {
  decodeOmpTransportModelId,
  isOmpTransportModelId,
  transitionRendererAdapterStatus,
  installCurrentRendererAdapter,
} from "../src/versioned-renderer-adapter.js";

function composerWithFiber(fiber: object): Element {
  const composer = {
    matches: () => true,
    querySelector: () => null,
    parentElement: null,
  } as unknown as Element;
  Object.defineProperty(composer, "__reactFiber$test", {
    configurable: true,
    value: fiber,
  });
  return composer;
}

function addComposerPortal(composer: Element, conversationId?: string): void {
  const portal = {
    hasAttribute: (name: string) => name === "data-above-composer-portal",
    getAttribute: (name: string) =>
      name === "data-above-composer-conversation-id" ? (conversationId ?? null) : null,
  } as unknown as Element;
  Object.defineProperty(composer, "children", {
    configurable: true,
    value: [portal],
  });
}

describe("current Codex Renderer Agent adapter", () => {
  it("publishes only semantic Adapter status transitions", () => {
    const status = {
      state: "installing" as const,
      reason: "installing" as const,
      modelUpdates: 0,
      hook: null,
    };
    const publish = vi.fn();
    const ready = {
      state: "ready" as const,
      reason: "ready" as const,
      hook: "request-bridge" as const,
    };

    expect(transitionRendererAdapterStatus(status, ready, publish)).toBe(true);
    expect(transitionRendererAdapterStatus(status, ready, publish)).toBe(false);
    expect(status).toEqual({ ...ready, modelUpdates: 0 });
    expect(publish).toHaveBeenCalledOnce();
  });

  it("keeps the outer manager so Usage notifications stay attached after wrapping", () => {
    const editor = {
      parentElement: null,
      querySelectorAll: () => [],
    } as unknown as Element;
    const root = { querySelector: () => editor } as unknown as ParentNode;
    const addNotificationCallback = vi.fn(() => () => undefined);
    const requestClient = {
      hostId: "remote-ssh-discovered:mac",
      sendRequest: vi.fn<(method: string, params: unknown) => void>(),
      prewarmThreadStart: () => undefined,
      enqueueRequest: () => undefined,
    };
    const manager = {
      requestClient,
      sendRequest: async (method: string, params: unknown) =>
        requestClient.sendRequest(method, params),
      addNotificationCallback,
    };
    Object.defineProperty(editor, "__reactFiber$test", {
      configurable: true,
      value: { memoizedState: { memoizedState: manager, next: null }, return: null },
    });

    expect(findActivePrewarmTargets(root)).toEqual([manager]);
    expect(findActivePrewarmTargets(root)[0]?.addNotificationCallback).toBe(
      addNotificationCallback,
    );
  });

  it("unwraps a Desktop 26.908 host/manager/status hook wrapper to the outer manager", () => {
    const editor = {
      parentElement: null,
      querySelectorAll: () => [],
    } as unknown as Element;
    const root = { querySelector: () => editor } as unknown as ParentNode;
    const addNotificationCallback = vi.fn(() => () => undefined);
    const requestClient = {
      hostId: "local",
      sendRequest: vi.fn<(method: string, params: unknown) => void>(),
      prewarmThreadStart: () => undefined,
      enqueueRequest: () => undefined,
    };
    const manager = {
      requestClient,
      sendRequest: async (method: string, params: unknown) =>
        requestClient.sendRequest(method, params),
      addNotificationCallback,
    };
    const wrapper = { hostId: "local", manager, status: "ready" };
    Object.defineProperty(editor, "__reactFiber$test", {
      configurable: true,
      value: {
        memoizedState: {
          memoizedState: wrapper,
          next: { memoizedState: wrapper, next: null },
        },
        return: null,
      },
    });

    expect(findActivePrewarmTargets(root)).toEqual([manager]);
    expect(findActivePrewarmTargets(root)[0]?.addNotificationCallback).toBe(
      addNotificationCallback,
    );
  });

  it("routes account requests through the committed manager when the DOM retains the retired Fiber", async () => {
    const retired = {
      hostId: "local",
      sendRequest: vi.fn(),
      prewarmThreadStart: vi.fn(),
      enqueueRequest: vi.fn(),
    };
    const active = {
      ...retired,
      sendRequest: vi.fn().mockRejectedValue(new Error("Codex is busy")),
    };
    const rootState: { current?: object } = {};
    const oldRoot = { stateNode: rootState };
    const newRoot: { stateNode: typeof rootState; child?: object } = { stateNode: rootState };
    const current = { memoizedState: { memoizedState: active, next: null }, return: newRoot };
    const previous = {
      memoizedState: { memoizedState: retired, next: null },
      return: oldRoot,
      alternate: current,
    };
    newRoot.child = current;
    rootState.current = newRoot;
    const editor = { parentElement: null, querySelectorAll: () => [] } as unknown as Element;
    Object.defineProperty(editor, "__reactFiber$test", { value: previous });
    const targets = findActivePrewarmTargets({
      querySelector: () => editor,
    } as unknown as ParentNode);
    expect(targets).toEqual([active]);
    await expect(targets[0]?.sendRequest?.("codexhost/account/switch", {})).rejects.toThrow(
      "Codex is busy",
    );
    expect(retired.sendRequest).not.toHaveBeenCalled();
  });

  it("finds a nearby request manager without requiring the root within 200 ancestors", async () => {
    const active = {
      hostId: "local",
      sendRequest: vi.fn().mockRejectedValue(new Error("Codex is busy")),
      prewarmThreadStart: vi.fn(),
      enqueueRequest: vi.fn(),
    };
    const first: Record<string, unknown> = { memoizedState: { memoizedState: active, next: null } };
    let node = first;
    for (let depth = 1; depth < 209; depth += 1) {
      const parent: Record<string, unknown> = { child: node };
      node.return = parent;
      node = parent;
    }
    node.stateNode = { current: node };
    const editor = { parentElement: null, querySelectorAll: () => [] } as unknown as Element;
    Object.defineProperty(editor, "__reactFiber$test", { value: first });
    const targets = findActivePrewarmTargets({
      querySelector: () => editor,
    } as unknown as ParentNode);
    expect(targets).toEqual([active]);
    await expect(targets[0]?.sendRequest?.("codexhost/account/switch", {})).rejects.toThrow(
      "Codex is busy",
    );
    expect(active.sendRequest).toHaveBeenCalledOnce();
  });

  it("ignores Host manager registries and unrelated nested manager fields", () => {
    const editor = {
      parentElement: null,
      querySelectorAll: () => [],
    } as unknown as Element;
    const root = { querySelector: () => editor } as unknown as ParentNode;
    Object.defineProperty(editor, "__reactFiber$test", {
      configurable: true,
      value: {
        memoizedState: {
          memoizedState: {
            addManager: () => undefined,
            getForHostId: () => undefined,
            scope: {},
          },
          next: {
            memoizedState: {
              hostId: "local",
              manager: { getHostId: () => "local" },
              status: "ready",
            },
            next: null,
          },
        },
        return: null,
      },
    });

    expect(findActivePrewarmTargets(root)).toEqual([]);
  });

  it("finds the current seven-slot new Thread draft identity", () => {
    const wrapper = { isManuallyChanged: false, modelSettings: null, serviceTier: null };
    const draftAtom = { get: vi.fn(() => wrapper) };
    const composer = composerWithFiber({
      updateQueue: {
        memoCache: {
          data: [
            [
              {},
              { resolve: vi.fn(), scope: {}, kind: "value", read: vi.fn() },
              "client-new-thread:opaque",
              draftAtom,
              undefined,
              draftAtom,
              draftAtom,
            ],
          ],
        },
      },
      return: null,
    });

    expect(findComposerModelTarget(composer)).toEqual(["default", "client-new-thread:opaque"]);
  });

  it("waits to switch a deferred external draft to Codex until its carrier can be cleared", () => {
    const draftId = "client-new-thread:role";
    const draft = { modelSettings: null };
    const update = vi.fn();
    const setModel = vi.fn();
    const context = { usesAccountPreferences: true };
    const modelRow = [
      context,
      update,
      setModel,
      setModel,
      { ...context, setModelAndReasoningEffort: setModel },
    ];
    const data = [
      [
        draftId,
        draftId,
        draft,
        update,
        update,
        { draftSettings: draft, isNewThreadDraft: true, updateDraftSettings: update },
      ],
      modelRow,
    ];
    const composer = composerWithFiber({ updateQueue: { memoCache: { data } }, return: null });
    let registeredModel: string | null = null;
    const policy = {
      state: "ready",
      hostId: "local",
      scopedCreation: true,
      select(model: string | null) {
        registeredModel = model;
        return true;
      },
      clear: async () => {},
    };
    const route = {
      hostId: "local",
      manager: { sendRequest: vi.fn(async () => ({})) },
      policy,
    };
    const document = {
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      querySelector: () => null,
      documentElement: {},
    };
    vi.stubGlobal("document", document);
    vi.stubGlobal("window", {
      document,
      __codexhostHostRoutingV1: { forComposer: () => route, forHost: () => route },
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
      setInterval: vi.fn(() => 1),
      clearInterval: vi.fn(),
    });
    const adapter = installCurrentRendererAdapter();
    try {
      expect(
        adapter.applyAgent("pi", undefined, undefined, undefined, composer, { deferPrewarm: true }),
      ).toBe(true);
      expect(registeredModel).toMatch(/^codexhost\//u);
      policy.scopedCreation = false;
      expect(adapter.applyAgent("codex", undefined, undefined, undefined, composer)).toBe(false);
      policy.scopedCreation = true;
      data.pop();
      expect(adapter.applyAgent("codex", undefined, undefined, undefined, composer)).toBe(false);
      expect(registeredModel).toMatch(/^codexhost\//u);
      data.push(modelRow);
      expect(adapter.applyAgent("codex", undefined, undefined, undefined, composer)).toBe(true);
      expect(registeredModel).toBeNull();
    } finally {
      adapter.dispose();
      vi.unstubAllGlobals();
    }
  });

  it("finds the Desktop 26.908 duplicated client-new-thread memo identity", () => {
    const nineteenSlot = Array.from({ length: 19 }, () => ({}));
    nineteenSlot[2] = "client-new-thread:opaque-19";
    nineteenSlot[7] = "client-new-thread:opaque-19";
    const thirteenSlot = Array.from({ length: 13 }, () => ({}));
    thirteenSlot[3] = "client-new-thread:opaque-13";
    thirteenSlot[5] = "client-new-thread:opaque-13";
    thirteenSlot[6] = "client-new-thread:opaque-13";
    const unduplicated = Array.from({ length: 19 }, () => ({}));
    unduplicated[2] = "client-new-thread:once";

    const nineteen = composerWithFiber({
      updateQueue: { memoCache: { data: [nineteenSlot] } },
      return: null,
    });
    const thirteen = composerWithFiber({
      updateQueue: { memoCache: { data: [thirteenSlot] } },
      return: null,
    });
    const missing = composerWithFiber({
      updateQueue: { memoCache: { data: [unduplicated] } },
      return: null,
    });

    expect(findComposerModelTarget(nineteen)).toEqual(["default", "client-new-thread:opaque-19"]);
    expect(findComposerModelTarget(thirteen)).toEqual(["default", "client-new-thread:opaque-13"]);
    expect(findComposerModelTarget(missing)).toBeNull();
  });

  it("uses the current Composer conversation identity", () => {
    const composer = composerWithFiber({
      memoizedProps: { conversationId: "thread-1" },
      return: null,
    });

    expect(findComposerModelTarget(composer)).toEqual(["conversation", "thread-1"]);
  });

  it("keeps a remote client Thread mutable when an ancestor exposes a prewarm identity", () => {
    const wrapper = { isManuallyChanged: false, modelSettings: null, serviceTier: null };
    const draftAtom = { get: vi.fn(() => wrapper) };
    const composer = composerWithFiber({
      updateQueue: {
        memoCache: {
          data: [
            [
              {},
              { resolve: vi.fn(), scope: {}, kind: "value", read: vi.fn() },
              "client-new-thread:remote-draft",
              draftAtom,
              undefined,
              draftAtom,
              draftAtom,
            ],
          ],
        },
      },
      return: { memoizedProps: { conversationId: "prewarm-thread" }, return: null },
    });
    addComposerPortal(composer);

    expect(findComposerModelTarget(composer)).toEqual([
      "default",
      "client-new-thread:remote-draft",
    ]);
  });

  it("uses the scoped Composer Thread after a client draft is bound", () => {
    const wrapper = { isManuallyChanged: true, modelSettings: null, serviceTier: null };
    const draftAtom = { get: vi.fn(() => wrapper) };
    const composer = composerWithFiber({
      updateQueue: {
        memoCache: {
          data: [
            [
              {},
              { resolve: vi.fn(), scope: {}, kind: "value", read: vi.fn() },
              "client-new-thread:bound-draft",
              draftAtom,
              undefined,
              draftAtom,
              draftAtom,
            ],
          ],
        },
      },
      return: { memoizedProps: { conversationId: "unrelated-thread" }, return: null },
    });
    addComposerPortal(composer, "bound-thread");

    expect(findComposerModelTarget(composer)).toEqual(["conversation", "bound-thread"]);
  });

  it("fails closed for ambiguous current identities", () => {
    const wrapper = { isManuallyChanged: false, modelSettings: null };
    const draftAtom = { get: vi.fn(() => wrapper) };
    const composer = composerWithFiber({
      updateQueue: {
        memoCache: {
          data: [
            [{}, {}, "client-new-thread:first", draftAtom, undefined, draftAtom, draftAtom],
            [{}, {}, "client-new-thread:second", draftAtom, undefined, draftAtom, draftAtom],
          ],
        },
      },
      return: null,
    });
    const conflictingConversation = composerWithFiber({
      memoizedProps: { conversationId: "thread-1" },
      return: { memoizedProps: { conversationId: "thread-2" }, return: null },
    });

    expect(findComposerModelTarget(composer)).toBeNull();
    expect(findComposerModelTarget(conflictingConversation)).toBeNull();
  });

  it.each(["local", "remote-ssh-discovered:mac"])(
    "installs for %s and reads Host-owned settings without overwriting them",
    async (hostId) => {
      const requestTarget = {
        hostId,
        sendRequest: vi.fn(),
        prewarmThreadStart: vi.fn(),
        enqueueRequest: vi.fn(),
      };
      const policy = {
        state: "ready" as const,
        hostId,
        requestTarget: () => requestTarget,
        select: vi.fn(() => true),
        clear: vi.fn(async () => {}),
      };
      const listeners = new Map<string, EventListener>();
      const fakeWindow = {
        get document() {
          return fakeDocument;
        },
        __codexhostDraftPrewarmPolicyV1: policy,
        dispatchEvent: vi.fn(),
        addEventListener: vi.fn((type: string, listener: EventListener) => {
          listeners.set(type, listener);
        }),
        removeEventListener: vi.fn(),
        setInterval: vi.fn(() => 1),
        clearInterval: vi.fn(),
      };
      const fakeDocument = {
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        querySelector: vi.fn(),
        documentElement: {},
      };
      const knownPolicies = new Map([[hostId, policy]]);
      const routes = new Map<
        typeof policy,
        {
          bridge: unknown;
          route: { hostId: string; manager: typeof requestTarget; policy: typeof policy };
        }
      >();
      const routeFor = (selected: typeof policy) => {
        const manager = selected.requestTarget();
        const bridge = Reflect.get(manager, "requestClient");
        const cached = routes.get(selected);
        if (cached && cached.bridge === bridge) return cached.route;
        const route = { hostId: selected.hostId, manager, policy: selected };
        routes.set(selected, { bridge, route });
        return route;
      };
      Object.defineProperty(fakeWindow, "__codexhostHostRoutingV1", {
        value: {
          hostIdForComposer: () => fakeWindow.__codexhostDraftPrewarmPolicyV1.hostId,
          forComposer: () => {
            const selected = fakeWindow.__codexhostDraftPrewarmPolicyV1;
            knownPolicies.set(selected.hostId, selected);
            return routeFor(selected);
          },
          forHost: (id: string) => {
            const current = fakeWindow.__codexhostDraftPrewarmPolicyV1;
            knownPolicies.set(current.hostId, current);
            const selected = knownPolicies.get(id);
            return selected ? routeFor(selected) : null;
          },
        },
      });
      const priorWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
      const priorDocument = Object.getOwnPropertyDescriptor(globalThis, "document");
      const priorCustomEvent = Object.getOwnPropertyDescriptor(globalThis, "CustomEvent");
      Object.defineProperties(globalThis, {
        window: { configurable: true, value: fakeWindow },
        document: { configurable: true, value: fakeDocument },
        CustomEvent: {
          configurable: true,
          value: class CustomEvent {
            constructor(readonly type: string) {}
          },
        },
      });

      const adapter = installCurrentRendererAdapter();
      try {
        expect(adapter.status).toMatchObject({ state: "ready", reason: "ready" });
        expect("__codexhostMainProcessTitlePolicyV1" in fakeWindow).toBe(false);
        if (hostId === "local") {
          expect(requestTarget.sendRequest).toHaveBeenCalledWith(
            "codexhost/harness/preferences/get",
            { scope: "external" },
          );
          const localClient = adapter.modelControl?.clientForHost?.("local");
          expect(localClient).toBeTruthy();
          // The local target remains discoverable while the remote route is active.
          fakeDocument.querySelector.mockReturnValue({
            querySelectorAll: () => [],
            __reactFiber$idle: {
              memoizedState: { memoizedState: requestTarget, next: null },
              return: null,
            },
          });
          const remoteTarget = {
            ...requestTarget,
            hostId: "remote-ssh-discovered:mac",
            sendRequest: vi.fn(),
          };
          for (let index = 0; index < 2; index += 1) {
            fakeWindow.__codexhostDraftPrewarmPolicyV1 = {
              ...policy,
              hostId: remoteTarget.hostId,
              requestTarget: () => remoteTarget,
            };
            expect(adapter.modelControl?.currentHostId?.()).toBe(remoteTarget.hostId);
            fakeWindow.__codexhostDraftPrewarmPolicyV1 = policy;
            expect(adapter.modelControl?.clientForHost?.("local")).toBe(localClient);
          }
          expect(requestTarget.sendRequest).toHaveBeenCalledTimes(3);
          expect(requestTarget.sendRequest).toHaveBeenCalledWith(
            "codexhost/storage/codex-isolation/get",
            {},
          );
          expect(requestTarget.sendRequest).toHaveBeenCalledWith(
            "codexhost/harness/display-settings/get",
            {},
          );
          // Harness order follows the Composer's Host, so each remote route reads its own.
          expect(remoteTarget.sendRequest.mock.calls).toEqual([
            ["codexhost/harness/display-settings/get", {}],
            ["codexhost/harness/preferences/get", { scope: "external" }],
            ["codexhost/harness/display-settings/get", {}],
            ["codexhost/harness/preferences/get", { scope: "external" }],
          ]);
          fakeWindow.__codexhostDraftPrewarmPolicyV1 = {
            ...policy,
            hostId: remoteTarget.hostId,
            requestTarget: () => remoteTarget,
          };
          requestTarget.sendRequest.mockResolvedValueOnce({});
          await expect(adapter.modelControl?.openWeb?.()).resolves.toEqual({});
          expect(requestTarget.sendRequest).toHaveBeenLastCalledWith("codexhost/web/open", {});
          expect(
            remoteTarget.sendRequest.mock.calls.some(([method]) => method === "codexhost/web/open"),
          ).toBe(false);
          fakeWindow.__codexhostDraftPrewarmPolicyV1 = policy;
          // Auxiliary lookups must not disable real connection or explicit policy invalidation.
          Object.defineProperty(requestTarget, "requestClient", { value: { ...requestTarget } });
          const reconnected = adapter.modelControl?.clientForHost?.("local");
          expect(reconnected).toBeTruthy();
          expect(reconnected).not.toBe(localClient);
          fakeWindow.__codexhostDraftPrewarmPolicyV1 = { ...policy };
          expect(adapter.modelControl?.clientForHost?.("local")).not.toBe(reconnected);
        } else {
          expect(requestTarget.sendRequest.mock.calls).toEqual([
            ["codexhost/harness/display-settings/get", {}],
            ["codexhost/harness/preferences/get", { scope: "external" }],
          ]);
        }
        if (hostId !== "local") {
          await expect(adapter.modelControl?.openWeb?.()).rejects.toThrow(
            "The local Host is unavailable",
          );
          expect(
            requestTarget.sendRequest.mock.calls.some(
              ([method]) => method === "codexhost/web/open",
            ),
          ).toBe(false);
        }
        expect(
          requestTarget.sendRequest.mock.calls.some(([method]) => method.endsWith("/set")),
        ).toBe(false);
      } finally {
        adapter.dispose();
        for (const [name, descriptor] of [
          ["window", priorWindow],
          ["document", priorDocument],
          ["CustomEvent", priorCustomEvent],
        ] as const) {
          if (descriptor) Object.defineProperty(globalThis, name, descriptor);
          else Reflect.deleteProperty(globalThis, name);
        }
      }
    },
  );

  it("forwards update preferences read and write through modelControl and rejects cleanly when disconnected", async () => {
    const sendRequest = vi.fn(async (method: string, params: unknown) => {
      if (method === "codexhost/update/preferences/get") {
        return { backgroundStagingEnabled: true };
      }
      if (method === "codexhost/update/preferences/set") {
        return params;
      }
      return {};
    });
    const requestTarget = {
      hostId: "local",
      sendRequest,
      prewarmThreadStart: vi.fn(),
      enqueueRequest: vi.fn(),
    };
    const policy = {
      state: "ready" as const,
      hostId: "local",
      requestTarget: () => requestTarget,
      select: vi.fn(() => true),
      clear: vi.fn(async () => {}),
    };
    const route = { hostId: "local", manager: requestTarget, policy };
    const fakeDocument = {
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      querySelector: vi.fn(),
      documentElement: {},
    };
    const fakeWindow = {
      get document() {
        return fakeDocument;
      },
      __codexhostHostRoutingV1: {
        hostIdForComposer: () => "local",
        forComposer: () => route,
        forHost: (id: string) => (id === "local" ? route : null),
      },
      dispatchEvent: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      setInterval: vi.fn(() => 1),
      clearInterval: vi.fn(),
    };
    const priorWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
    const priorDocument = Object.getOwnPropertyDescriptor(globalThis, "document");
    const priorCustomEvent = Object.getOwnPropertyDescriptor(globalThis, "CustomEvent");
    Object.defineProperties(globalThis, {
      window: { configurable: true, value: fakeWindow },
      document: { configurable: true, value: fakeDocument },
      CustomEvent: {
        configurable: true,
        value: class CustomEvent {
          constructor(readonly type: string) {}
        },
      },
    });

    const adapter = installCurrentRendererAdapter();
    try {
      expect(adapter.modelControl?.readUpdatePreferences).toBeTypeOf("function");
      expect(adapter.modelControl?.setUpdatePreferences).toBeTypeOf("function");
      await expect(adapter.modelControl?.readUpdatePreferences?.()).resolves.toEqual({
        backgroundStagingEnabled: true,
      });
      expect(sendRequest).toHaveBeenCalledWith("codexhost/update/preferences/get", {});
      await expect(
        adapter.modelControl?.setUpdatePreferences?.({ backgroundStagingEnabled: false }),
      ).resolves.toEqual({ backgroundStagingEnabled: false });
      expect(sendRequest).toHaveBeenCalledWith("codexhost/update/preferences/set", {
        backgroundStagingEnabled: false,
      });

      adapter.dispose();
      await expect(adapter.modelControl?.readUpdatePreferences?.()).rejects.toThrow(
        "Renderer Model request manager is unavailable",
      );
      await expect(
        adapter.modelControl?.setUpdatePreferences?.({ backgroundStagingEnabled: true }),
      ).rejects.toThrow("Renderer Model request manager is unavailable");
    } finally {
      adapter.dispose();
      for (const [name, descriptor] of [
        ["window", priorWindow],
        ["document", priorDocument],
        ["CustomEvent", priorCustomEvent],
      ] as const) {
        if (descriptor) Object.defineProperty(globalThis, name, descriptor);
        else Reflect.deleteProperty(globalThis, name);
      }
    }
  });

  it("recognizes current-version policy readiness markers independently", () => {
    expect(isMainProcessTitlePolicyReady({ state: "ready" })).toBe(true);
    expect(isMainProcessTitlePolicyReady({ state: "installing" })).toBe(false);
    expect(
      isDraftPrewarmPolicyReady({
        state: "ready",
        hostId: "remote-ssh-discovered:mac",
        select: vi.fn(),
        clear: vi.fn(),
      }),
    ).toBe(true);
    expect(isDraftPrewarmPolicyReady({ state: "ready", select: vi.fn(), clear: vi.fn() })).toBe(
      false,
    );
    expect(isDraftPrewarmPolicyReady({ state: "ready", clear: vi.fn() })).toBe(false);
  });

  it("creates base transport selections and clears routing for Codex", () => {
    for (const agent of [
      "pi",
      "claude-code",
      "deepseek-harness",
      "grok",
      "opencode",
      "unknown-plugin",
    ]) {
      expect(decodeHarnessPluginRoute(modelSelectionForAgent(null, null, agent)?.model)).toEqual({
        harnessId: agent,
      });
    }
    expect(modelSelectionForAgent(null, null, "codex")).toBeNull();
  });

  it("encodes selected Pi Model and Thinking in the transport carrier", () => {
    const model = harnessModelRefSchema.parse({ id: "pi-model-v1.synthetic" });
    const thinkingOptionId = harnessThinkingOptionIdSchema.parse("xhigh");

    expect(
      decodeHarnessPluginRoute(
        modelSelectionForAgent(null, null, "pi", model, thinkingOptionId)?.model,
      ),
    ).toEqual({ harnessId: "pi", model, thinkingOptionId });
    expect(isPiTransportModelId(`${PI_TRANSPORT_MODEL_ID}@${model.id}@${thinkingOptionId}`)).toBe(
      true,
    );
    expect(
      decodePiTransportModelId(`${PI_TRANSPORT_MODEL_ID}@${model.id}@${thinkingOptionId}`),
    ).toEqual({ model, thinkingOptionId });
  });

  it("encodes OMP Model, Permission Mode, and Thinking in the transport carrier", () => {
    const model = harnessModelRefSchema.parse({ id: "omp-model-v1.synthetic" });
    const thinkingOptionId = harnessThinkingOptionIdSchema.parse("high");
    const permissionModeId = harnessPermissionModeIdSchema.parse("write");
    const carrier = "codexhost/omp-native@omp-model-v1.synthetic@write@high";
    expect(isOmpTransportModelId(carrier)).toBe(true);
    expect(decodeOmpTransportModelId(carrier)).toEqual({
      model,
      permissionModeId,
      thinkingOptionId,
    });
    expect(
      decodeHarnessPluginRoute(
        modelSelectionForAgent(null, null, "omp", model, thinkingOptionId, permissionModeId)?.model,
      ),
    ).toEqual({ harnessId: "omp", model, thinkingOptionId, permissionModeId });
  });

  it("encodes Claude Model, Permission Mode, and Thinking in the transport carrier", () => {
    const model = harnessModelRefSchema.parse({ id: "claude-model-v1.c29ubmV0" });
    const thinkingOptionId = harnessThinkingOptionIdSchema.parse("xhigh");
    const permissionModeId = harnessPermissionModeIdSchema.parse("acceptEdits");
    const carrier = "codexhost/claude-code-native@claude-model-v1.c29ubmV0@acceptEdits@xhigh";

    expect(isClaudeTransportModelId(carrier)).toBe(true);
    expect(decodeClaudeTransportModelId(carrier)).toEqual({
      model,
      thinkingOptionId,
      permissionModeId,
    });
    expect(
      decodeHarnessPluginRoute(
        modelSelectionForAgent(null, null, "claude-code", model, thinkingOptionId, permissionModeId)
          ?.model,
      ),
    ).toEqual({ harnessId: "claude-code", model, thinkingOptionId, permissionModeId });
  });

  it("encodes DeepSeek Harness Model and Permission Mode in the transport carrier", () => {
    const model = harnessModelRefSchema.parse({ id: "deepseek-harness-model-v1.Zmxhc2g" });
    const permissionModeId = harnessPermissionModeIdSchema.parse("team-safe");
    const carrier = "codexhost/deepseek-harness-native@deepseek-harness-model-v1.Zmxhc2g@team-safe";

    expect(decodeDeepSeekHarnessTransportModelId(carrier)).toEqual({
      model,
      permissionModeId,
    });
    expect(
      decodeDeepSeekHarnessTransportModelId(
        "codexhost/deepseek-harness-native@deepseek-harness-model-v1.Zmxhc2g",
      ),
    ).toEqual({
      model,
    });
    expect(
      decodeHarnessPluginRoute(
        modelSelectionForAgent(null, null, "deepseek-harness", model, undefined, permissionModeId)
          ?.model,
      ),
    ).toEqual({ harnessId: "deepseek-harness", model, permissionModeId });
  });

  it("encodes Grok Model, Permission Mode, and Thinking in the transport carrier", () => {
    const model = harnessModelRefSchema.parse({ id: "grok-4.6" });
    const thinkingOptionId = harnessThinkingOptionIdSchema.parse("high");
    const permissionModeId = harnessPermissionModeIdSchema.parse("auto");
    const carrier = "codexhost/grok-native@grok-4.6@auto@high";

    expect(isGrokTransportModelId(carrier)).toBe(true);
    expect(decodeGrokTransportModelId(carrier)).toEqual({
      model,
      thinkingOptionId,
      permissionModeId,
    });
    expect(
      decodeHarnessPluginRoute(
        modelSelectionForAgent(null, null, "grok", model, thinkingOptionId, permissionModeId)
          ?.model,
      ),
    ).toEqual({ harnessId: "grok", model, thinkingOptionId, permissionModeId });
    expect(
      decodeGrokTransportModelId(`${GROK_TRANSPORT_MODEL_ID}@${model.id}@@${thinkingOptionId}`),
    ).toEqual({ model, thinkingOptionId });
  });

  it("encodes OpenCode Model, Permission Mode, and Thinking", () => {
    const model = harnessModelRefSchema.parse({
      id: "opencode-model-v1.WyJwcm92aWRlci0xIiwibW9kZWwtMSJd",
    });
    const permissionModeId = harnessPermissionModeIdSchema.parse("ask");
    const thinkingOptionId = harnessThinkingOptionIdSchema.parse("ocv.aGlnaA");
    const carrier =
      "codexhost/opencode-native@opencode-model-v1.WyJwcm92aWRlci0xIiwibW9kZWwtMSJd@ask@ocv.aGlnaA";

    expect(isOpenCodeTransportModelId(carrier)).toBe(true);
    expect(decodeOpenCodeTransportModelId(carrier)).toEqual({
      model,
      permissionModeId,
      thinkingOptionId,
    });
    expect(
      decodeHarnessPluginRoute(
        modelSelectionForAgent(null, null, "opencode", model, thinkingOptionId, permissionModeId)
          ?.model,
      ),
    ).toEqual({ harnessId: "opencode", model, thinkingOptionId, permissionModeId });
  });

  it("encodes Hermes Model and Permission Mode through the shared plugin route", () => {
    const model = harnessModelRefSchema.parse({ id: "hermes-model-v1.emFpOmdsbS01LXR1cmJv" });
    const permissionModeId = harnessPermissionModeIdSchema.parse("accept_edits");
    const carrier = hermesTransportModelId(model, permissionModeId);

    expect(decodeHarnessPluginRoute(carrier)).toEqual({
      harnessId: "hermes",
      model,
      permissionModeId,
    });
    expect(
      modelSelectionForAgent(null, null, "hermes", model, undefined, permissionModeId)?.model,
    ).toBe(carrier);
  });

  it("round-trips an Antigravity carrier carrying Permission Mode and effort", () => {
    const model = harnessModelRefSchema.parse({ id: "gemini-3.1-pro" });
    const thinkingOptionId = harnessThinkingOptionIdSchema.parse("low");
    const permissionModeId = harnessPermissionModeIdSchema.parse("configured");
    const carrier = "codexhost/antigravity-native@gemini-3.1-pro@configured@low";
    expect(isAntigravityTransportModelId(carrier)).toBe(true);
    expect(decodeAntigravityTransportModelId(carrier)).toEqual({
      model,
      permissionModeId,
      thinkingOptionId,
    });
    expect(
      decodeHarnessPluginRoute(
        modelSelectionForAgent(null, null, "antigravity", model, thinkingOptionId, permissionModeId)
          ?.model,
      ),
    ).toEqual({ harnessId: "antigravity", model, thinkingOptionId, permissionModeId });
    expect(
      decodeAntigravityTransportModelId(
        `${ANTIGRAVITY_TRANSPORT_MODEL_ID}@${model.id}@@${thinkingOptionId}`,
      ),
    ).toEqual({ model, thinkingOptionId });
  });

  it("still accepts Antigravity carriers written before efforts existed", () => {
    const model = harnessModelRefSchema.parse({ id: "gemini-3.7-flash-high" });
    expect(
      decodeAntigravityTransportModelId(`${ANTIGRAVITY_TRANSPORT_MODEL_ID}@${model.id}@configured`),
    ).toEqual({ model, permissionModeId: "configured" });
    expect(
      decodeAntigravityTransportModelId(`${ANTIGRAVITY_TRANSPORT_MODEL_ID}@${model.id}`),
    ).toEqual({ model });
  });

  it("extracts only a validated conversation Thread identity", () => {
    expect(threadIdFromComposerModelTarget(["conversation", "thread-1"])).toBe("thread-1");
    expect(threadIdFromComposerModelTarget(["default", "thread-1"])).toBeNull();
    expect(threadIdFromComposerModelTarget(["conversation", ""])).toBeNull();
  });
});
