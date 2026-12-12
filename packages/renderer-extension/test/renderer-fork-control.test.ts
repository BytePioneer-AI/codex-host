import {
  hostThreadIdSchema,
  hostTurnIdSchema,
  type ThreadInspection,
} from "@codexhost/shared-contracts";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  inspectRendererForkContract,
  installRendererForkControl,
  openRendererThread,
  rendererForkTargetFromButton,
  type RendererForkDom,
  type RendererForkTarget,
} from "../src/renderer-fork-control.js";
import type { RendererModelClient } from "../src/renderer-model-client.js";

class FakeForkDom implements RendererForkDom {
  listener: ((target: RendererForkTarget) => boolean) | null = null;
  readonly openThread = vi.fn(async () => undefined);
  readonly replay = vi.fn();

  listen(onFork: (target: RendererForkTarget) => boolean): () => void {
    this.listener = onFork;
    return () => {
      this.listener = null;
    };
  }

  emit(target: RendererForkTarget): boolean {
    return this.listener?.(target) ?? false;
  }
}

function clientWith(inspection: ThreadInspection): RendererModelClient {
  return {
    forkThread: vi.fn(async () => ({ threadId: hostThreadIdSchema.parse("derived-thread") })),
    handoffThread: vi.fn(),
    inspectHarness: vi.fn(),
    inspectThread: vi.fn(async () => inspection),
    inspectHarnessCommands: vi.fn(),
    inspectThreadCommands: vi.fn(),
    executeThreadCommand: vi.fn(),
    inspectThreadUsage: vi.fn(),
    listThreadOwnership: vi.fn(),
    selectThreadModel: vi.fn(),
    selectThreadThinking: vi.fn(),
    selectThreadPermissionMode: vi.fn(),
    checkUpdate: vi.fn(),
    startUpdate: vi.fn(),
    readUpdateStatus: vi.fn(),
    listCodexAccounts: vi.fn(),
    refreshCodexAccounts: vi.fn(),
  };
}

function target(isProjectlessConversation = true): RendererForkTarget {
  return {
    control: {},
    isProjectlessConversation,
    threadId: hostThreadIdSchema.parse("source-thread"),
    turnId: hostTurnIdSchema.parse("source-turn"),
  };
}

async function settle(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

function forkButton(
  input: {
    domThreadId?: string;
    fiberThreadId?: string;
    domTurnId?: string;
    fiberTurnId?: string;
    forkSignature?: boolean;
    isProjectlessConversation?: boolean;
    ownerDepth?: number;
    intermediateCallback?: string;
    projectlessSignature?: boolean;
  } = {},
): HTMLButtonElement {
  const domThreadId = input.domThreadId ?? "source-thread";
  const fiberThreadId = input.fiberThreadId ?? domThreadId;
  const domTurnId = input.domTurnId ?? "source-turn";
  const fiberTurnId = input.fiberTurnId ?? domTurnId;
  const annotation = {
    getAttribute: (name: string) =>
      name === "data-response-annotation-conversation" ? domThreadId : null,
  };
  const turn = {
    getAttribute: (name: string) => (name === "data-content-search-turn-key" ? domTurnId : null),
  };
  const button = {
    closest(selector: string) {
      if (selector === "[data-response-annotation-conversation]") return annotation;
      if (selector === "[data-content-search-turn-key]") return turn;
      return null;
    },
  } as unknown as HTMLButtonElement;
  const owner = {
    memoizedProps: {
      conversationId: fiberThreadId,
      turnId: fiberTurnId,
      hostId: "local",
      onFork: vi.fn(),
      ...(input.projectlessSignature === false
        ? {}
        : { isProjectlessConversation: input.isProjectlessConversation ?? false }),
    },
    return: null as unknown,
  };
  let parent: { memoizedProps: Record<string, unknown>; return: unknown } = owner;
  for (let depth = 1; depth < (input.ownerDepth ?? 1); depth += 1) {
    parent = { memoizedProps: {}, return: parent };
  }
  if (input.intermediateCallback) {
    parent = {
      type: () => null,
      memoizedProps: { [input.intermediateCallback]: vi.fn() },
      return: parent,
    } as typeof parent;
  }
  const fiber = {
    memoizedProps:
      input.forkSignature === false ? { onClick: vi.fn() } : { "aria-busy": undefined },
    return: parent,
  };
  Object.defineProperty(button, "__reactFiber$test", { value: fiber });
  return button;
}

function sidebarRow(threadId: string, hostId: string) {
  const attributes = {
    "data-app-action-sidebar-thread-row": "row-marker",
    "data-app-action-sidebar-thread-id": `${hostId}:${threadId}`,
    "data-app-action-sidebar-thread-host-id": hostId,
  } as const;
  const row = {
    click: vi.fn(),
    getAttribute: (name: string) => attributes[name as keyof typeof attributes] ?? null,
  } as unknown as HTMLElement;
  Object.defineProperty(row, "__reactFiber$test", {
    value: {
      memoizedProps: {
        conversationId: threadId,
        dataAttributes: attributes,
      },
      return: null,
    },
  });
  return row;
}

describe("Renderer external Thread Fork control", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("opens only the Host-qualified standard sidebar row", async () => {
    const local = sidebarRow("same-thread", "local");
    const remote = sidebarRow("same-thread", "remote-1");
    vi.stubGlobal("document", {
      querySelectorAll: () => [local, remote],
      documentElement: {},
    });

    await openRendererThread(hostThreadIdSchema.parse("same-thread"), { hostId: "remote-1" });

    expect(local.click).not.toHaveBeenCalled();
    expect(remote.click).toHaveBeenCalledOnce();
  });

  it("keeps the generic Fork opener compatible with a Remote Host row", async () => {
    const remote = sidebarRow("remote-thread", "remote-1");
    vi.stubGlobal("document", {
      querySelectorAll: () => [remote],
      documentElement: {},
    });

    await openRendererThread(hostThreadIdSchema.parse("remote-thread"));

    expect(remote.click).toHaveBeenCalledOnce();
  });

  it("opens a delayed Host-qualified row and releases its observer", async () => {
    const local = sidebarRow("delayed-thread", "local");
    let rows: HTMLElement[] = [];
    const callbacks: MutationCallback[] = [];
    const disconnect = vi.fn();
    class FakeMutationObserver {
      constructor(callback: MutationCallback) {
        callbacks.push(callback);
      }
      observe = vi.fn();
      disconnect = disconnect;
    }
    vi.stubGlobal("document", {
      querySelectorAll: () => rows,
      documentElement: {},
    });
    vi.stubGlobal("window", {
      setTimeout: globalThis.setTimeout,
      clearTimeout: globalThis.clearTimeout,
    });
    vi.stubGlobal("MutationObserver", FakeMutationObserver);
    const opening = openRendererThread(hostThreadIdSchema.parse("delayed-thread"), {
      hostId: "local",
      timeoutMs: 60_000,
    });

    rows = [local];
    const notify = callbacks[0];
    if (!notify) throw new Error("Sidebar observer was not installed");
    notify([], {} as MutationObserver);
    await opening;

    expect(local.click).toHaveBeenCalledOnce();
    expect(disconnect).toHaveBeenCalledOnce();
  });

  it("aborts a pending sidebar wait and releases its observer", async () => {
    const disconnect = vi.fn();
    class FakeMutationObserver {
      observe = vi.fn();
      disconnect = disconnect;
    }
    vi.stubGlobal("document", { querySelectorAll: () => [], documentElement: {} });
    vi.stubGlobal("window", {
      setTimeout: globalThis.setTimeout,
      clearTimeout: globalThis.clearTimeout,
    });
    vi.stubGlobal("MutationObserver", FakeMutationObserver);
    const abort = new AbortController();
    const opening = openRendererThread(hostThreadIdSchema.parse("pending-thread"), {
      hostId: "remote-1",
      signal: abort.signal,
      timeoutMs: 60_000,
    });

    abort.abort();

    await expect(opening).rejects.toMatchObject({ name: "AbortError" });
    expect(disconnect).toHaveBeenCalledOnce();
  });

  it("times out a missing sidebar row and releases its observer", async () => {
    vi.useFakeTimers();
    const disconnect = vi.fn();
    class FakeMutationObserver {
      observe = vi.fn();
      disconnect = disconnect;
    }
    vi.stubGlobal("document", { querySelectorAll: () => [], documentElement: {} });
    vi.stubGlobal("window", {
      setTimeout: globalThis.setTimeout,
      clearTimeout: globalThis.clearTimeout,
    });
    vi.stubGlobal("MutationObserver", FakeMutationObserver);
    const opening = openRendererThread(hostThreadIdSchema.parse("missing-thread"), {
      hostId: "local",
      timeoutMs: 5,
    });
    const rejection = expect(opening).rejects.toThrow("Thread did not appear in the sidebar");

    await vi.advanceTimersByTimeAsync(5);

    await rejection;
    expect(disconnect).toHaveBeenCalledOnce();
  });

  it("resolves a Fork button only when DOM and Fiber identities agree", () => {
    expect(rendererForkTargetFromButton(forkButton())).toMatchObject({
      isProjectlessConversation: false,
      threadId: "source-thread",
      turnId: "source-turn",
    });
    expect(
      rendererForkTargetFromButton(forkButton({ fiberThreadId: "different-thread" })),
    ).toBeNull();
    expect(rendererForkTargetFromButton(forkButton({ fiberTurnId: "different-turn" }))).toBeNull();
    expect(rendererForkTargetFromButton(forkButton({ forkSignature: false }))).toBeNull();
    expect(rendererForkTargetFromButton(forkButton({ projectlessSignature: false }))).toBeNull();
  });

  it("resolves the deeper Fork ownership path used by current Desktop", () => {
    expect(rendererForkTargetFromButton(forkButton({ ownerDepth: 26 }))).toMatchObject({
      isProjectlessConversation: false,
      threadId: "source-thread",
      turnId: "source-turn",
    });
  });

  it("does not treat a sibling Copy button under the same action owner as Fork", () => {
    // Current Desktop gives Copy the same aria-busy button primitive; it is
    // distinguished by its own onCopy owner before the shared onFork owner.
    expect(rendererForkTargetFromButton(forkButton({ intermediateCallback: "onCopy" }))).toBeNull();
    expect(
      rendererForkTargetFromButton(forkButton({ intermediateCallback: "onCopy", ownerDepth: 26 })),
    ).toBeNull();
  });

  it("intercepts a projectless external Fork and opens the derived Thread", async () => {
    const dom = new FakeForkDom();
    const client = clientWith({
      owner: "external",
      harnessId: "pi",
      transportModelId: "codexhost/pi-native",
      history: { fork: true, forkAcrossCwd: true, rollbackLastTurn: false },
      locked: true,
    });
    const control = installRendererForkControl({ getClient: () => client, dom });

    expect(dom.emit(target())).toBe(true);
    await settle();

    expect(client.forkThread).toHaveBeenCalledWith({
      threadId: "source-thread",
      lastTurnId: "source-turn",
    });
    expect(dom.openThread).toHaveBeenCalledWith("derived-thread");
    expect(dom.replay).not.toHaveBeenCalled();
    control.dispose();
  });

  it("replays the native destination flow for a project external Thread", async () => {
    const dom = new FakeForkDom();
    const client = clientWith({
      owner: "external",
      harnessId: "pi",
      transportModelId: "codexhost/pi-native",
      history: { fork: true, forkAcrossCwd: true, rollbackLastTurn: false },
      locked: true,
    });
    const source = target(false);
    const control = installRendererForkControl({ getClient: () => client, dom });

    expect(dom.emit(source)).toBe(true);
    await settle();

    expect(dom.replay).toHaveBeenCalledWith(source);
    expect(client.forkThread).not.toHaveBeenCalled();
    control.dispose();
  });

  it("replays the native destination flow for a project Thread without cross-cwd capability", async () => {
    const dom = new FakeForkDom();
    const client = clientWith({
      owner: "external",
      harnessId: "claude-code",
      transportModelId: "codexhost/claude-code-native",
      history: { fork: true, forkAcrossCwd: false, rollbackLastTurn: false },
      locked: true,
    });
    const source = target(false);
    const control = installRendererForkControl({ getClient: () => client, dom });

    expect(dom.emit(source)).toBe(true);
    await settle();

    expect(dom.replay).toHaveBeenCalledWith(source);
    expect(client.forkThread).not.toHaveBeenCalled();
    expect(dom.openThread).not.toHaveBeenCalled();
    control.dispose();
  });

  it("replays the native action for a Codex-owned Thread", async () => {
    const dom = new FakeForkDom();
    const client = clientWith({ owner: "codex", locked: true });
    const source = target();
    const control = installRendererForkControl({ getClient: () => client, dom });

    expect(dom.emit(source)).toBe(true);
    await settle();

    expect(dom.replay).toHaveBeenCalledWith(source);
    expect(client.forkThread).not.toHaveBeenCalled();
    control.dispose();
  });

  it("leaves the native action untouched when the fixed request client is unavailable", () => {
    const dom = new FakeForkDom();
    const control = installRendererForkControl({ getClient: () => null, dom });

    expect(dom.emit(target())).toBe(false);
    control.dispose();
    expect(dom.listener).toBeNull();
  });

  it("intercepts a Radix Portal Fork menuitem for projectless external Threads and replays official Threads", async () => {
    class FakeNode {}
    class FakeElement extends FakeNode {
      attributes = new Map<string, string>();
      isConnected = true;
      getAttribute(name: string): string | null {
        return this.attributes.get(name) ?? null;
      }
      closest(selector: string): FakeElement | null {
        if (
          selector
            .split(",")
            .map((part) => part.trim())
            .some(
              (part) =>
                (part === '[role="menuitem"]' && this.getAttribute("role") === "menuitem") ||
                (part === "button" && this.getAttribute("data-tag") === "button"),
            )
        ) {
          return this;
        }
        return null;
      }
    }
    class FakeHTMLElement extends FakeElement {
      onClick?: () => void;
      click(): void {
        this.onClick?.();
      }
    }

    const listeners: Array<(event: MouseEvent) => void> = [];
    const derivedRow = sidebarRow("derived-thread", "local");
    vi.stubGlobal("Node", FakeNode);
    vi.stubGlobal("Element", FakeElement);
    vi.stubGlobal("HTMLElement", FakeHTMLElement);
    vi.stubGlobal("document", {
      addEventListener: (
        type: string,
        listener: (event: MouseEvent) => void,
        capture?: boolean,
      ) => {
        if (type === "click" && capture) listeners.push(listener);
      },
      removeEventListener: (
        type: string,
        listener: (event: MouseEvent) => void,
        capture?: boolean,
      ) => {
        if (type === "click" && capture) {
          const index = listeners.indexOf(listener);
          if (index >= 0) listeners.splice(index, 1);
        }
      },
      querySelectorAll: () => [derivedRow],
      documentElement: {},
    });

    const dispatchClick = (targetElement: FakeHTMLElement) => {
      let defaultPrevented = false;
      let stopped = false;
      const event = {
        target: targetElement,
        preventDefault: () => {
          defaultPrevented = true;
        },
        stopImmediatePropagation: () => {
          stopped = true;
        },
      } as unknown as MouseEvent;
      for (const listener of [...listeners]) {
        listener(event);
        if (stopped) break;
      }
      return { defaultPrevented, stopped };
    };

    const portalMenuItem = (
      input: {
        useOwnerFork?: boolean;
        conversationId?: string | null;
        extraConversationId?: string;
        turnId?: string | null;
        hostId?: string;
        isProjectlessConversation?: boolean | null;
        extraOnFork?: boolean;
      } = {},
    ) => {
      const item = new FakeHTMLElement();
      item.attributes.set("role", "menuitem");
      const onFork = vi.fn();
      const onSelect = input.useOwnerFork === false ? vi.fn() : onFork;
      const replyOwner = {
        type: () => null,
        memoizedProps: {
          ...(input.conversationId === null
            ? {}
            : { conversationId: input.conversationId ?? "source-thread" }),
          ...(input.turnId === null ? {} : { turnId: input.turnId ?? "source-turn" }),
          hostId: input.hostId ?? "local",
          ...(input.isProjectlessConversation === null
            ? {}
            : { isProjectlessConversation: input.isProjectlessConversation ?? true }),
        },
        return: input.extraConversationId
          ? {
              type: () => null,
              memoizedProps: { conversationId: input.extraConversationId },
              return: null,
            }
          : null,
      };
      const actionMenuOwner = {
        type: () => null,
        memoizedProps: { onFork },
        return: input.extraOnFork
          ? { type: () => null, memoizedProps: { onFork: vi.fn() }, return: replyOwner }
          : replyOwner,
      };
      const radixItemWrapper = {
        type: () => null,
        memoizedProps: { onSelect, "aria-busy": undefined },
        return: {
          type: () => null,
          memoizedProps: { onOpenChange: vi.fn() },
          return: actionMenuOwner,
        },
      };
      Object.defineProperty(item, "__reactFiber$test", {
        value: {
          type: "div",
          memoizedProps: { role: "menuitem", onClick: vi.fn() },
          return: radixItemWrapper,
        },
      });
      return item;
    };

    // 1. Projectless external Thread Fork menuitem is intercepted and opens the derived Thread.
    const externalClient = clientWith({
      owner: "external",
      harnessId: "pi",
      transportModelId: "codexhost/pi-native",
      history: { fork: true, forkAcrossCwd: true, rollbackLastTurn: false },
      locked: true,
    });
    const externalControl = installRendererForkControl({ getClient: () => externalClient });
    const forkItem = portalMenuItem();
    expect(dispatchClick(forkItem)).toEqual({ defaultPrevented: true, stopped: true });
    await settle();
    expect(externalClient.forkThread).toHaveBeenCalledWith({
      threadId: "source-thread",
      lastTurnId: "source-turn",
    });
    expect(derivedRow.click).toHaveBeenCalledOnce();

    // 2. Sibling menuitems (e.g. Auto-review / Skills / Memory) and invalid/ambiguous Fibers are ignored.
    const negativeItems = [
      portalMenuItem({ useOwnerFork: false }),
      portalMenuItem({ conversationId: null }),
      portalMenuItem({ extraConversationId: "other-thread" }),
      portalMenuItem({ turnId: null }),
      portalMenuItem({ hostId: "remote-1" }),
      portalMenuItem({ isProjectlessConversation: null }),
      portalMenuItem({ extraOnFork: true }),
    ];
    for (const item of negativeItems) {
      expect(dispatchClick(item)).toEqual({ defaultPrevented: false, stopped: false });
    }
    await settle();
    expect(externalClient.forkThread).toHaveBeenCalledTimes(1);
    externalControl.dispose();

    // 3. Official Codex Thread replays the click on the menuitem without looping.
    const officialClient = clientWith({ owner: "codex", locked: true });
    const officialControl = installRendererForkControl({ getClient: () => officialClient });
    const officialItem = portalMenuItem();
    const replayOutcomes: Array<{ defaultPrevented: boolean; stopped: boolean }> = [];
    officialItem.onClick = () => {
      replayOutcomes.push(dispatchClick(officialItem));
    };
    expect(dispatchClick(officialItem)).toEqual({ defaultPrevented: true, stopped: true });
    await settle();
    expect(replayOutcomes).toEqual([{ defaultPrevented: false, stopped: false }]);
    expect(officialClient.forkThread).not.toHaveBeenCalled();
    officialControl.dispose();
  });

  it("counts the collapsed More actions menu trigger as verified in contract inspection without intercepting it", () => {
    const onFork = vi.fn();
    const replyOwner = {
      type: () => null,
      memoizedProps: {
        conversationId: "source-thread",
        turnId: "source-turn",
        hostId: "local",
        isProjectlessConversation: false,
      },
      return: null,
    };
    const actionRowOwner = {
      type: () => null,
      memoizedProps: {
        onFork,
        copyText: "reply",
        reportEntityType: "thread",
      },
      return: replyOwner,
    };
    const menuOwner = {
      type: () => null,
      memoizedProps: {
        onFork,
        forkDisabled: false,
        forkLabel: "Branch in new chat",
        isForking: false,
      },
      return: actionRowOwner,
    };
    const annotation = {
      getAttribute: (name: string) =>
        name === "data-response-annotation-conversation" ? "source-thread" : null,
    };
    const turn = {
      getAttribute: (name: string) =>
        name === "data-content-search-turn-key" ? "source-turn" : null,
    };
    const makeButton = (
      attrs: Record<string, string>,
      fiber: Record<string, unknown>,
    ): HTMLButtonElement => {
      const button = {
        getAttribute: (name: string) => attrs[name] ?? null,
        closest(selector: string) {
          if (selector === "[data-response-annotation-conversation]") return annotation;
          if (selector === "[data-content-search-turn-key]") return turn;
          return null;
        },
      } as unknown as HTMLButtonElement;
      Object.defineProperty(button, "__reactFiber$test", { value: fiber });
      return button;
    };

    const copyButton = makeButton(
      {},
      {
        type: "button",
        memoizedProps: { "aria-busy": undefined },
        return: { type: () => null, memoizedProps: { onCopy: vi.fn() }, return: menuOwner },
      },
    );
    const otherMenuTrigger = makeButton(
      { "aria-haspopup": "menu" },
      {
        type: "button",
        memoizedProps: { "aria-haspopup": "menu" },
        return: actionRowOwner,
      },
    );
    const moreActionsTrigger = makeButton(
      { "aria-haspopup": "menu" },
      {
        type: "button",
        memoizedProps: { "aria-haspopup": "menu" },
        return: {
          type: () => null,
          memoizedProps: { onOpenChange: vi.fn() },
          return: menuOwner,
        },
      },
    );

    const responseNode = {
      querySelectorAll: (selector: string) =>
        selector === "button" ? [copyButton, otherMenuTrigger, moreActionsTrigger] : [],
    };
    const root = {
      querySelectorAll: (selector: string) =>
        selector === "[data-response-annotation-conversation]" ? [responseNode] : [],
    } as unknown as ParentNode;

    // More actions trigger is not a direct Fork button, so clicking it is never intercepted as Fork.
    expect(rendererForkTargetFromButton(moreActionsTrigger)).toBeNull();
    expect(inspectRendererForkContract(root)).toEqual({
      annotatedResponseCount: 1,
      candidateButtonCount: 3,
      verifiedButtonCount: 1,
    });
  });
});
