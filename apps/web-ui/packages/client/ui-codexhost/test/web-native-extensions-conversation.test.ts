// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Context as ClientContext } from "@deepseek-ai/cordis";
import type {
  HostExtensionRuntimeEntry,
  WebExtensionObservedMessage,
} from "@codexhost/shared-contracts";
import { createWebExtensionApi } from "../src/client/native-extensions/api.ts";
import { startWebNativeExtensionHost } from "../src/client/native-extensions/host.ts";
import type { WebNativeExtensionRpcClient } from "../src/client/native-extensions/rpc.ts";

interface Store<T> {
  getSnapshot(): T;
  subscribe(listener: () => void): () => void;
  set(next: T): void;
}

function createStore<T>(initial: T): Store<T> {
  let state = initial;
  const listeners = new Set<() => void>();
  return {
    getSnapshot: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    set(next) {
      state = next;
      for (const listener of [...listeners]) listener();
    },
  };
}

function createEntry(
  id = "sample-ext",
  activationId = "00000000-0000-4000-8000-000000000001",
): HostExtensionRuntimeEntry {
  return {
    id,
    activationId,
    digest: "a".repeat(64),
    installedAt: "2026-12-17T00:00:00.000Z",
    settingsRevision: 1,
    manifest: {
      manifestVersion: 2,
      id,
      name: { en: id, "zh-CN": id },
      version: "1.0.0",
      description: { en: id, "zh-CN": id },
      web: { apiVersion: 1, entry: "web/index.mjs" },
    },
  };
}

function createMockRpc(): WebNativeExtensionRpcClient {
  return {
    snapshot: vi.fn(),
    settingsGet: vi.fn(),
    settingsSet: vi.fn(),
    backendInvoke: vi.fn(),
  };
}

function createConversationCtx(sessionId = "sess-1", cwd = "/workspace/demo"): ClientContext {
  const sessionsList = createStore({
    byId: {
      [sessionId]: {
        id: sessionId,
        displayTitle: "Demo Session",
        cwd,
        running: false,
        blank: false,
        retainedBy: { mainView: 1 },
      },
    },
  });
  const workspacesList = createStore({
    items: [
      {
        workspaceId: "ws-1",
        path: cwd,
        sessionIds: [sessionId],
      },
    ],
  });
  const layoutPanelInfo = createStore({ activePanelId: null });
  const services: Record<string, unknown> = {
    sessions: { list: sessionsList },
    workspaces: { list: workspacesList },
    layout: { panelInfo: layoutPanelInfo },
    slots: { inject: () => () => undefined },
  };
  return {
    get(name: string) {
      return services[name];
    },
  } as unknown as ClientContext;
}

function flushMicrotasks(): Promise<void> {
  return new Promise((resolve) => {
    if (typeof requestAnimationFrame === "function") {
      queueMicrotask(() => requestAnimationFrame(() => resolve()));
    } else {
      setTimeout(resolve, 0);
    }
  });
}

function createConversationShell(sessionId = "sess-1"): {
  root: HTMLElement;
  flow: HTMLElement;
} {
  const region = document.createElement("div");
  region.setAttribute("data-cx-region", "conversation");
  const root = document.createElement("div");
  root.setAttribute("data-conversation-session", sessionId);
  const flow = document.createElement("div");
  flow.setAttribute("data-chat-flow", "");
  root.append(flow);
  region.append(root);
  document.body.append(region);
  return { root, flow };
}

function createUserSeat(options: {
  nodeKey: string;
  messageId: string;
  turn: number;
  text: string;
  kind?: "user" | "steering";
}): { seat: HTMLElement; bubble: HTMLElement } {
  const seat = document.createElement("div");
  seat.setAttribute("data-chat-flow-kind", options.kind ?? "user");
  seat.setAttribute("data-chat-node-key", options.nodeKey);
  seat.setAttribute("data-chat-flow-key", options.nodeKey);
  seat.setAttribute("data-message-id", options.messageId);
  seat.setAttribute("data-chat-turn", String(options.turn));

  const slot = document.createElement("div");
  slot.setAttribute("data-slot", "conversation.chat.node");
  slot.style.display = "contents";

  const row = document.createElement("div");
  const bubble = document.createElement("div");
  bubble.setAttribute("data-user-bubble", "");
  const content = document.createElement("div");
  content.textContent = options.text;
  bubble.append(content);
  row.append(bubble);
  slot.append(row);
  seat.append(slot);
  return { seat, bubble };
}

function createAssistantSeat(options: {
  nodeKey: string;
  turn: number;
  text: string;
  streaming: boolean;
  messageId?: string;
  groupPart?: "response" | "reasoning";
}): { seat: HTMLElement; answer: HTMLElement; markdownRoot: HTMLElement } {
  const seat = document.createElement("div");
  seat.setAttribute("data-chat-flow-kind", "assistant-step");
  seat.setAttribute("data-chat-node-key", options.nodeKey);
  seat.setAttribute("data-chat-flow-key", options.nodeKey);
  seat.setAttribute("data-chat-turn", String(options.turn));
  if (options.messageId !== undefined) {
    seat.setAttribute("data-message-id", options.messageId);
  }
  if (options.groupPart !== undefined) {
    seat.setAttribute("data-chat-group-part", options.groupPart);
  }

  const slot = document.createElement("div");
  slot.setAttribute("data-slot", "conversation.chat.node");
  slot.style.display = "contents";

  const answer = document.createElement("div");
  answer.setAttribute("data-selection-answer", JSON.stringify([options.nodeKey, null]));
  if (options.streaming) {
    answer.setAttribute("data-selection-answer-streaming", "true");
  }

  const markdownRoot = document.createElement("div");
  if (options.streaming) {
    markdownRoot.setAttribute("data-streaming", "true");
  }
  const p = document.createElement("p");
  p.textContent = options.text;
  markdownRoot.append(p);
  answer.append(markdownRoot);
  slot.append(answer);
  seat.append(slot);
  return { seat, answer, markdownRoot };
}

describe("WebExtensionApi conversation.observeMessages", () => {
  const cleanupHandles: Array<() => void> = [];

  afterEach(() => {
    for (const cleanup of cleanupHandles.splice(0).reverse()) {
      cleanup();
    }
    document.body.innerHTML = "";
    vi.restoreAllMocks();
  });

  it("incurs zero MutationObserver overhead when no extension subscribes and disconnects on last unsubscribe", async () => {
    const observeSpy = vi.spyOn(MutationObserver.prototype, "observe");
    const disconnectSpy = vi.spyOn(MutationObserver.prototype, "disconnect");

    createConversationShell("sess-1");
    const managedA = createWebExtensionApi({
      ctx: createConversationCtx("sess-1"),
      document,
      entry: createEntry("ext-a"),
      rpc: createMockRpc(),
      onSettingsRevisionObserved: () => undefined,
    });
    const managedB = createWebExtensionApi({
      ctx: createConversationCtx("sess-1"),
      document,
      entry: createEntry("ext-b"),
      rpc: createMockRpc(),
      onSettingsRevisionObserved: () => undefined,
    });
    cleanupHandles.push(
      () => managedA.reclaim(),
      () => managedB.reclaim(),
    );

    expect(typeof managedA.api.conversation?.observeMessages).toBe("function");
    expect(observeSpy).not.toHaveBeenCalled();

    const unsubA = managedA.api.conversation!.observeMessages(() => undefined);
    expect(observeSpy).toHaveBeenCalledTimes(1);

    // Second subscriber shares the existing document MutationObserver.
    const unsubB = managedB.api.conversation!.observeMessages(() => undefined);
    expect(observeSpy).toHaveBeenCalledTimes(1);
    expect(disconnectSpy).not.toHaveBeenCalled();

    unsubA();
    expect(disconnectSpy).not.toHaveBeenCalled();

    unsubB();
    expect(disconnectSpy).toHaveBeenCalledTimes(1);

    // Re-subscribing after zero subscribers restarts cleanly.
    const unsubA2 = managedA.api.conversation!.observeMessages(() => undefined);
    expect(observeSpy).toHaveBeenCalledTimes(2);
    unsubA2();
    expect(disconnectSpy).toHaveBeenCalledTimes(2);
  });

  it("also incurs zero MutationObserver overhead in startWebNativeExtensionHost when unsubscribed", async () => {
    const observeSpy = vi.spyOn(MutationObserver.prototype, "observe");
    const rpc: WebNativeExtensionRpcClient = {
      snapshot: vi.fn().mockResolvedValue({
        revision: 1,
        extensions: [createEntry("idle-ext")],
      }),
      settingsGet: vi.fn(),
      settingsSet: vi.fn(),
      backendInvoke: vi.fn(),
    };
    let activateCalls = 0;
    const host = startWebNativeExtensionHost({
      ctx: createConversationCtx("sess-1"),
      document,
      rpc,
      subscribeEvents: () => () => undefined,
      importModule: async () => ({
        activate() {
          activateCalls += 1;
          return () => undefined;
        },
      }),
    });
    cleanupHandles.push(() => host.dispose());

    await flushMicrotasks();
    expect(activateCalls).toBe(1);
    expect(observeSpy).not.toHaveBeenCalled();
  });

  it("gates out streaming messages by default and delivers once settled, while includeStreaming tracks both phases", async () => {
    const { flow } = createConversationShell("sess-1");
    const { seat, answer, markdownRoot } = createAssistantSeat({
      nodeKey: "turn-1:step-1",
      turn: 1,
      text: "Working...",
      streaming: true,
    });
    flow.append(seat);

    const managed = createWebExtensionApi({
      ctx: createConversationCtx("sess-1", "/repo/project"),
      document,
      entry: createEntry("stream-ext"),
      rpc: createMockRpc(),
      onSettingsRevisionObserved: () => undefined,
    });
    cleanupHandles.push(() => managed.reclaim());

    const defaultEvents: Array<{
      messageId: string | null;
      isStreaming: boolean;
      aborted: boolean;
    }> = [];
    const streamingEvents: Array<{
      messageId: string | null;
      isStreaming: boolean;
      signal: AbortSignal;
      mountDisposeCount: number;
    }> = [];

    managed.api.conversation!.observeMessages((msg) => {
      const record = {
        messageId: msg.messageId,
        isStreaming: msg.isStreaming,
        aborted: false,
      };
      msg.signal.addEventListener("abort", () => {
        record.aborted = true;
      });
      defaultEvents.push(record);
      const mounted = msg.mount();
      mounted.container.textContent = "settled-badge";
    });

    const streamRecordDisposers: number[] = [];
    managed.api.conversation!.observeMessages(
      (msg) => {
        const entry = {
          messageId: msg.messageId,
          isStreaming: msg.isStreaming,
          signal: msg.signal,
          mountDisposeCount: 0,
        };
        streamingEvents.push(entry);
        const mounted = msg.mount();
        mounted.container.textContent = msg.isStreaming ? "live" : "done";
        return () => {
          streamRecordDisposers.push(streamingEvents.indexOf(entry));
          entry.mountDisposeCount += 1;
        };
      },
      { includeStreaming: true },
    );

    // Default subscriber received nothing while streaming.
    expect(defaultEvents).toEqual([]);
    // includeStreaming subscriber received the streaming snapshot once.
    expect(streamingEvents).toHaveLength(1);
    expect(streamingEvents[0]?.isStreaming).toBe(true);
    expect(streamingEvents[0]?.messageId).toBeNull();
    expect(streamingEvents[0]?.signal.aborted).toBe(false);

    // Token append while still streaming must NOT re-fire either subscriber.
    const p2 = document.createElement("p");
    p2.textContent = "More tokens";
    markdownRoot.append(p2);
    await flushMicrotasks();

    expect(defaultEvents).toEqual([]);
    expect(streamingEvents).toHaveLength(1);

    // Now finish streaming (React removes streaming attributes and sets data-message-id).
    answer.removeAttribute("data-selection-answer-streaming");
    markdownRoot.removeAttribute("data-streaming");
    seat.setAttribute("data-message-id", "msg-assistant-1");
    await flushMicrotasks();

    expect(defaultEvents).toHaveLength(1);
    expect(defaultEvents[0]).toEqual({
      messageId: "msg-assistant-1",
      isStreaming: false,
      aborted: false,
    });

    expect(streamingEvents).toHaveLength(2);
    expect(streamingEvents[0]?.signal.aborted).toBe(true);
    expect(streamRecordDisposers).toEqual([0]);
    expect(streamingEvents[1]?.isStreaming).toBe(false);
    expect(streamingEvents[1]?.messageId).toBe("msg-assistant-1");
    expect(streamingEvents[1]?.signal.aborted).toBe(false);
    expect(seat.querySelectorAll('[data-cx-web-ext-message-mount="stream-ext"]')).toHaveLength(2);
  });

  it("provides stable metadata, safe isolated mount slots, and skips hidden/reasoning/editing/outside nodes", async () => {
    const { flow } = createConversationShell("sess-42");

    const user = createUserSeat({
      nodeKey: "u-1",
      messageId: "msg-u-1",
      turn: 1,
      text: "Hello",
    });
    const steering = createUserSeat({
      nodeKey: "s-1",
      messageId: "msg-s-1",
      turn: 1,
      text: "Wait",
      kind: "steering",
    });
    const reasoning = createAssistantSeat({
      nodeKey: "a-1",
      turn: 1,
      text: "Internal thought",
      streaming: false,
      groupPart: "reasoning",
    });
    const hiddenStep = createAssistantSeat({
      nodeKey: "a-hidden",
      turn: 1,
      text: "Collapsed step",
      streaming: false,
    });
    hiddenStep.seat.setAttribute("hidden", "until-found");
    const response = createAssistantSeat({
      nodeKey: "a-1",
      turn: 1,
      text: "Final answer",
      streaming: false,
      messageId: "msg-a-1",
      groupPart: "response",
    });

    // Pending submission echo without ChatNodeSeat.
    const pendingEcho = document.createElement("div");
    pendingEcho.setAttribute("data-submission-echo", "true");
    pendingEcho.textContent = "echo";

    // Sidebar read-only chat outside [data-conversation-session] / [data-cx-region="conversation"].
    const outsideFlow = document.createElement("div");
    outsideFlow.setAttribute("data-chat-flow", "");
    const outsideSeat = createUserSeat({
      nodeKey: "outside-1",
      messageId: "msg-outside",
      turn: 1,
      text: "ReadOnly",
    });
    outsideFlow.append(outsideSeat.seat);
    document.body.append(outsideFlow);

    flow.append(
      user.seat,
      steering.seat,
      reasoning.seat,
      hiddenStep.seat,
      response.seat,
      pendingEcho,
    );

    const managed = createWebExtensionApi({
      ctx: createConversationCtx("sess-42", "/Users/dev/app"),
      document,
      entry: createEntry("meta-ext"),
      rpc: createMockRpc(),
      onSettingsRevisionObserved: () => undefined,
    });
    cleanupHandles.push(() => managed.reclaim());

    const observed: WebExtensionObservedMessage[] = [];
    managed.api.conversation!.observeMessages((msg) => {
      observed.push(msg);
      const after = msg.mount();
      after.container.textContent = `after:${msg.nodeKey}`;
      if (msg.role === "assistant") {
        const before = msg.mount({ position: "prepend" });
        before.container.textContent = `before:${msg.nodeKey}`;
      }
    });

    expect(observed).toHaveLength(3);
    expect(
      observed.map((m) => ({
        sessionId: m.sessionId,
        messageId: m.messageId,
        nodeKey: m.nodeKey,
        turn: m.turn,
        role: m.role,
        kind: m.kind,
        isStreaming: m.isStreaming,
        cwd: m.cwd,
      })),
    ).toEqual([
      {
        sessionId: "sess-42",
        messageId: "msg-u-1",
        nodeKey: "u-1",
        turn: 1,
        role: "user",
        kind: "user",
        isStreaming: false,
        cwd: "/Users/dev/app",
      },
      {
        sessionId: "sess-42",
        messageId: "msg-s-1",
        nodeKey: "s-1",
        turn: 1,
        role: "user",
        kind: "steering",
        isStreaming: false,
        cwd: "/Users/dev/app",
      },
      {
        sessionId: "sess-42",
        messageId: "msg-a-1",
        nodeKey: "a-1",
        turn: 1,
        role: "assistant",
        kind: "assistant-step",
        isStreaming: false,
        cwd: "/Users/dev/app",
      },
    ]);

    // Mounts sit in isolated host trays outside React-managed bubble/answer elements.
    expect(observed[0]?.element).toBe(user.bubble);
    expect(observed[2]?.element).toBe(response.answer);
    expect(user.bubble.querySelector("[data-cx-web-ext-mount]")).toBeNull();
    expect(response.answer.querySelector("[data-cx-web-ext-mount]")).toBeNull();

    // Check prepend/append tray placement relative to React's [data-slot="conversation.chat.node"].
    const children = [...response.seat.children];
    expect(
      children.map(
        (c) => c.getAttribute("data-cx-web-ext-message-slot") ?? c.getAttribute("data-slot"),
      ),
    ).toEqual(["prepend", "conversation.chat.node", "append"]);
    expect(children[0]?.getAttribute("data-cx-web-ext-role")).toBe("assistant");
    expect(
      user.seat
        .querySelector('[data-cx-web-ext-message-slot="append"]')
        ?.getAttribute("data-cx-web-ext-role"),
    ).toBe("user");
    expect(Object.isFrozen(observed[2])).toBe(true);
  });

  it("aborts message signals and cleans up mounts on annotation mark, rebuild, unmount, session switch, and extension unload", async () => {
    const { root, flow } = createConversationShell("sess-1");
    const response = createAssistantSeat({
      nodeKey: "a-1",
      turn: 1,
      text: "Hello world",
      streaming: false,
      messageId: "msg-a-1",
    });
    flow.append(response.seat);

    const managed = createWebExtensionApi({
      ctx: createConversationCtx("sess-1", "/repo"),
      document,
      entry: createEntry("lifecycle-ext"),
      rpc: createMockRpc(),
      onSettingsRevisionObserved: () => undefined,
    });
    cleanupHandles.push(() => managed.reclaim());

    const deliveries: Array<{ signal: AbortSignal; cleaned: boolean }> = [];
    managed.api.conversation!.observeMessages((msg) => {
      const entry = { signal: msg.signal, cleaned: false };
      deliveries.push(entry);
      const mounted = msg.mount();
      mounted.container.textContent = "widget";
      return () => {
        entry.cleaned = true;
      };
    });

    expect(deliveries).toHaveLength(1);
    expect(deliveries[0]?.signal.aborted).toBe(false);

    // Non-rebuilding child change (e.g. adding an annotation <mark> inside answer) does NOT teardown.
    const mark = document.createElement("mark");
    mark.textContent = "Hello";
    response.answer.append(mark);
    await flushMicrotasks();
    expect(deliveries).toHaveLength(1);
    expect(deliveries[0]?.signal.aborted).toBe(false);

    // Rebuilding message content (replacing markdownRoot) tears down old signal and re-delivers.
    const nextMarkdownRoot = document.createElement("div");
    const p = document.createElement("p");
    p.textContent = "Rebuilt content";
    nextMarkdownRoot.append(p);
    response.markdownRoot.replaceWith(nextMarkdownRoot);
    await flushMicrotasks();

    expect(deliveries).toHaveLength(2);
    expect(deliveries[0]?.signal.aborted).toBe(true);
    expect(deliveries[0]?.cleaned).toBe(true);
    expect(deliveries[1]?.signal.aborted).toBe(false);
    expect(response.seat.querySelectorAll('[data-cx-web-ext-mount="lifecycle-ext"]')).toHaveLength(
      1,
    );

    // Switching session attribute on ConversationContent triggers cleanup and fresh delivery.
    root.setAttribute("data-conversation-session", "sess-2");
    await flushMicrotasks();
    expect(deliveries).toHaveLength(3);
    expect(deliveries[1]?.signal.aborted).toBe(true);
    expect(deliveries[1]?.cleaned).toBe(true);

    // Removing the message seat aborts and cleans up DOM/trays.
    response.seat.remove();
    await flushMicrotasks();
    expect(deliveries[2]?.signal.aborted).toBe(true);
    expect(deliveries[2]?.cleaned).toBe(true);

    // Mounting another message and unloading the extension removes all extension DOM and empty trays.
    const user = createUserSeat({
      nodeKey: "u-2",
      messageId: "msg-u-2",
      turn: 2,
      text: "Next",
    });
    flow.append(user.seat);
    await flushMicrotasks();
    expect(deliveries).toHaveLength(4);
    expect(user.seat.querySelector('[data-cx-web-ext-message-slot="append"]')).not.toBeNull();

    managed.reclaim();
    expect(deliveries[3]?.signal.aborted).toBe(true);
    expect(deliveries[3]?.cleaned).toBe(true);
    expect(user.seat.querySelector("[data-cx-web-ext-mount]")).toBeNull();
    expect(user.seat.querySelector("[data-cx-web-ext-message-slot]")).toBeNull();
    expect(() => managed.api.conversation!.observeMessages(() => undefined)).toThrow(
      /unloading|abort/iu,
    );
  });

  it("cleans up async observer disposers that resolve after message abort or extension unload", async () => {
    const { flow } = createConversationShell("sess-1");
    const response = createAssistantSeat({
      nodeKey: "a-1",
      turn: 1,
      text: "Async test",
      streaming: false,
      messageId: "msg-a-1",
    });
    flow.append(response.seat);

    const managed = createWebExtensionApi({
      ctx: createConversationCtx("sess-1"),
      document,
      entry: createEntry("async-ext"),
      rpc: createMockRpc(),
      onSettingsRevisionObserved: () => undefined,
    });
    cleanupHandles.push(() => managed.reclaim());

    let resolveObserver!: (dispose: () => void) => void;
    const lateDisposer = vi.fn();

    managed.api.conversation!.observeMessages((msg) => {
      msg.mount().container.textContent = "pending-async";
      return new Promise<() => void>((resolve) => {
        resolveObserver = resolve;
      });
    });

    managed.reclaim();
    expect(response.seat.querySelector("[data-cx-web-ext-mount]")).toBeNull();

    resolveObserver(lateDisposer);
    await flushMicrotasks();
    expect(lateDisposer).toHaveBeenCalledTimes(1);
    expect(response.seat.querySelector("[data-cx-web-ext-mount]")).toBeNull();
  });

  it("isolates callback and cleanup exceptions per extension and does not interfere with other extensions", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { flow } = createConversationShell("sess-1");
    const msg1 = createAssistantSeat({
      nodeKey: "a-1",
      turn: 1,
      text: "First",
      streaming: false,
      messageId: "msg-1",
    });
    const msg2 = createAssistantSeat({
      nodeKey: "a-2",
      turn: 2,
      text: "Second",
      streaming: false,
      messageId: "msg-2",
    });
    flow.append(msg1.seat, msg2.seat);

    const faulty = createWebExtensionApi({
      ctx: createConversationCtx("sess-1"),
      document,
      entry: createEntry("faulty-ext"),
      rpc: createMockRpc(),
      onSettingsRevisionObserved: () => undefined,
    });
    const healthy = createWebExtensionApi({
      ctx: createConversationCtx("sess-1"),
      document,
      entry: createEntry("healthy-ext"),
      rpc: createMockRpc(),
      onSettingsRevisionObserved: () => undefined,
    });
    cleanupHandles.push(
      () => faulty.reclaim(),
      () => healthy.reclaim(),
    );

    const faultySeen: string[] = [];
    faulty.api.conversation!.observeMessages((msg) => {
      faultySeen.push(msg.nodeKey);
      // Partial mount before throwing should be cleaned up automatically.
      msg.mount().container.textContent = "broken-partial";
      if (msg.nodeKey === "a-1") {
        throw new Error("sync boom");
      }
      return () => {
        throw new Error("cleanup boom");
      };
    });

    const healthySeen: string[] = [];
    const healthySignals: AbortSignal[] = [];
    healthy.api.conversation!.observeMessages((msg) => {
      healthySeen.push(msg.nodeKey);
      healthySignals.push(msg.signal);
      msg.mount().container.textContent = `ok:${msg.nodeKey}`;
    });

    // Both messages still delivered to faulty (second message unaffected by first) and healthy.
    expect(faultySeen).toEqual(["a-1", "a-2"]);
    expect(healthySeen).toEqual(["a-1", "a-2"]);
    expect(errorSpy).toHaveBeenCalledTimes(1);

    // Partial mount from crashed callback on msg1 was removed; healthy mount remains.
    expect(msg1.seat.querySelector('[data-cx-web-ext-mount="faulty-ext"]')).toBeNull();
    expect(msg1.seat.querySelector('[data-cx-web-ext-mount="healthy-ext"]')?.textContent).toBe(
      "ok:a-1",
    );

    // Unrelated DOM mutation does NOT retry the crashed callback on msg1.
    const msg3 = createUserSeat({
      nodeKey: "u-3",
      messageId: "msg-3",
      turn: 3,
      text: "Third",
    });
    flow.append(msg3.seat);
    await flushMicrotasks();
    expect(faultySeen).toEqual(["a-1", "a-2", "u-3"]);

    // Unloading faulty extension logs its throwing cleanup, removes only faulty DOM, and leaves healthy intact.
    faulty.reclaim();
    expect(msg2.seat.querySelector('[data-cx-web-ext-mount="faulty-ext"]')).toBeNull();
    expect(msg2.seat.querySelector('[data-cx-web-ext-mount="healthy-ext"]')?.textContent).toBe(
      "ok:a-2",
    );
    expect(healthySignals.every((s) => !s.aborted)).toBe(true);
  });

  it("supports generation replacement via startWebNativeExtensionHost and cleans up previous generation mounts", async () => {
    const { flow } = createConversationShell("sess-1");
    const msg = createAssistantSeat({
      nodeKey: "a-1",
      turn: 1,
      text: "Hello",
      streaming: false,
      messageId: "msg-1",
    });
    flow.append(msg.seat);

    const ACT_1 = "00000000-0000-4000-8000-000000000001";
    const ACT_2 = "00000000-0000-4000-8000-000000000002";
    let generation = 1;
    let triggerChanged: (() => void) | undefined;
    const rpc: WebNativeExtensionRpcClient = {
      snapshot: vi.fn(async () => ({
        revision: generation,
        extensions: [createEntry("genui-ext", generation === 1 ? ACT_1 : ACT_2)],
      })),
      settingsGet: vi.fn(),
      settingsSet: vi.fn(),
      backendInvoke: vi.fn(),
    };

    const host = startWebNativeExtensionHost({
      ctx: createConversationCtx("sess-1"),
      document,
      rpc,
      subscribeEvents: (onChanged) => {
        triggerChanged = onChanged;
        return () => undefined;
      },
      importModule: async (url) => ({
        activate(api: {
          conversation?: {
            observeMessages: (cb: (m: WebExtensionObservedMessage) => void) => () => void;
          };
        }) {
          const genTag = url.includes(ACT_1) ? "v1" : "v2";
          api.conversation?.observeMessages((m) => {
            m.mount().container.textContent = genTag;
          });
        },
      }),
    });
    cleanupHandles.push(() => host.dispose());

    await flushMicrotasks();
    expect(msg.seat.querySelector('[data-cx-web-ext-mount="genui-ext"]')?.textContent).toBe("v1");

    // Hot-reload generation v1 -> v2.
    generation = 2;
    triggerChanged?.();
    await flushMicrotasks();

    const mounts = msg.seat.querySelectorAll('[data-cx-web-ext-mount="genui-ext"]');
    expect(mounts).toHaveLength(1);
    expect(mounts[0]?.textContent).toBe("v2");

    // Disposing host cleans up everything.
    host.dispose();
    expect(msg.seat.querySelector("[data-cx-web-ext-mount]")).toBeNull();
    expect(msg.seat.querySelector("[data-cx-web-ext-message-slot]")).toBeNull();
  });

  it("delivers hidden-document mutations by microtask and cancels queued microtasks on teardown", async () => {
    const raf = vi.fn(() => 1);
    vi.stubGlobal("requestAnimationFrame", raf);
    const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
    const queued: Array<() => void> = [];
    const queue = vi.spyOn(globalThis, "queueMicrotask").mockImplementation((callback) => {
      queued.push(() => callback());
    });
    try {
      const { flow } = createConversationShell("sess-1");
      const managed = createWebExtensionApi({
        ctx: createConversationCtx("sess-1"),
        document,
        entry: createEntry("hidden-ext"),
        rpc: createMockRpc(),
        onSettingsRevisionObserved: () => undefined,
      });
      cleanupHandles.push(() => managed.reclaim());
      const seen: string[] = [];
      managed.api.conversation!.observeMessages((msg) => {
        seen.push(msg.nodeKey);
        msg.mount().container.textContent = msg.nodeKey;
      });
      queued.length = 0;

      const first = createAssistantSeat({
        nodeKey: "a-hidden-1",
        turn: 1,
        text: "Hidden delivery",
        streaming: false,
        messageId: "msg-hidden-1",
      });
      flow.append(first.seat);
      const extra = document.createElement("p");
      extra.textContent = "coalesced hidden mutation";
      first.markdownRoot.append(extra);
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(queued).toHaveLength(1);
      expect(seen).toEqual([]);
      queued.splice(0).forEach((task) => task());
      expect(seen).toEqual(["a-hidden-1"]);
      expect(raf).not.toHaveBeenCalled();

      const second = createAssistantSeat({
        nodeKey: "a-hidden-2",
        turn: 2,
        text: "Cancelled hidden delivery",
        streaming: false,
        messageId: "msg-hidden-2",
      });
      flow.append(second.seat);
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(queued).toHaveLength(1);
      managed.reclaim();
      queued.splice(0).forEach((task) => task());
      expect(seen).toEqual(["a-hidden-1"]);
      expect(raf).not.toHaveBeenCalled();
    } finally {
      hidden.mockRestore();
      queue.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it("migrates a pending animation frame to a microtask when the page becomes hidden", async () => {
    const frames = new Map<number, FrameRequestCallback>();
    let nextFrame = 1;
    const raf = vi.fn((callback: FrameRequestCallback) => {
      const id = nextFrame++;
      frames.set(id, callback);
      return id;
    });
    const cancel = vi.fn((id: number) => {
      frames.delete(id);
    });
    vi.stubGlobal("requestAnimationFrame", raf);
    vi.stubGlobal("cancelAnimationFrame", cancel);
    let pageHidden = false;
    const visibility = vi
      .spyOn(document, "visibilityState", "get")
      .mockImplementation(() => (pageHidden ? "hidden" : "visible"));
    const hidden = vi.spyOn(document, "hidden", "get").mockImplementation(() => pageHidden);
    try {
      const { flow } = createConversationShell("sess-1");
      const managed = createWebExtensionApi({
        ctx: createConversationCtx("sess-1"),
        document,
        entry: createEntry("migrate-ext"),
        rpc: createMockRpc(),
        onSettingsRevisionObserved: () => undefined,
      });
      cleanupHandles.push(() => managed.reclaim());
      const seen: string[] = [];
      managed.api.conversation!.observeMessages((msg) => {
        seen.push(msg.nodeKey);
        msg.mount().container.textContent = msg.nodeKey;
      });

      const seat = createAssistantSeat({
        nodeKey: "a-migrated-1",
        turn: 1,
        text: "Migrated delivery",
        streaming: false,
        messageId: "msg-migrated-1",
      });
      flow.append(seat.seat);
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(raf).toHaveBeenCalledTimes(1);
      expect(frames.size).toBe(1);
      expect(seen).toEqual([]);

      pageHidden = true;
      document.dispatchEvent(new Event("visibilitychange"));
      expect(cancel).toHaveBeenCalledTimes(1);
      expect(frames.size).toBe(0);
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(seen).toEqual(["a-migrated-1"]);
      expect(raf).toHaveBeenCalledTimes(1);
    } finally {
      visibility.mockRestore();
      hidden.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it("coalesces rapid mutations into one animation frame and cancels pending frames on cleanup", async () => {
    const frames = new Map<number, FrameRequestCallback>();
    let nextFrame = 1;
    const raf = vi.fn((callback: FrameRequestCallback) => {
      const id = nextFrame++;
      frames.set(id, callback);
      return id;
    });
    const cancel = vi.fn((id: number) => {
      frames.delete(id);
    });
    vi.stubGlobal("requestAnimationFrame", raf);
    vi.stubGlobal("cancelAnimationFrame", cancel);
    try {
      const { flow } = createConversationShell("sess-1");
      const managed = createWebExtensionApi({
        ctx: createConversationCtx("sess-1"),
        document,
        entry: createEntry("coalesce-ext"),
        rpc: createMockRpc(),
        onSettingsRevisionObserved: () => undefined,
      });
      cleanupHandles.push(() => managed.reclaim());
      const seen: string[] = [];
      managed.api.conversation!.observeMessages((msg) => {
        seen.push(msg.nodeKey);
        msg.mount().container.textContent = msg.nodeKey;
      });
      expect(seen).toEqual([]);

      const seat = createAssistantSeat({
        nodeKey: "a-1",
        turn: 1,
        text: "First",
        streaming: false,
        messageId: "msg-1",
      });
      flow.append(seat.seat);
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(raf).toHaveBeenCalledTimes(1);
      expect(seen).toEqual([]);
      const secondParagraph = document.createElement("p");
      secondParagraph.textContent = "second independent mutation";
      seat.markdownRoot.append(secondParagraph);
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(raf).toHaveBeenCalledTimes(1);
      expect(seen).toEqual([]);

      const firstFrame = frames.entries().next().value as [number, FrameRequestCallback];
      frames.delete(firstFrame[0]);
      firstFrame[1](performance.now());
      expect(seen).toEqual(["a-1"]);

      await new Promise((resolve) => setTimeout(resolve, 0));
      managed.reclaim();
      expect(cancel).toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
