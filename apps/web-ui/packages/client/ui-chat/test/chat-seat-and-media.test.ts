// @vitest-environment jsdom

import { Fragment, act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  MessageImage,
  type ImageLoader,
  type MessageImageLabels,
} from "../../ui-attachment/src/MessageImage.tsx";
import type {
  GroupKey,
  NodeKey,
  RenderEntry,
} from "@deepseek-ai/dsh-client-ui-conversation/client";
import { ChatGroupSeat } from "../src/client/chat/ChatGroupSeat.tsx";
import { ChatNodeSeat } from "../src/client/chat/ChatNodeSeat.tsx";
import {
  SEARCHABLE_HYDRATION_CHUNK_SIZE,
  SEARCHABLE_HYDRATION_DELAY_MS,
  isSearchableHiddenSupported,
  setSearchableHiddenSupportedForTest,
  useDeferredSearchableMount,
} from "../src/client/chat/searchable-hidden.ts";
import {
  TAIL_HYDRATION_ANCHOR_AFTER,
  TAIL_HYDRATION_ANCHOR_BEFORE,
  TAIL_HYDRATION_BATCH_SIZE,
  computeInitialHydrationWindow,
  computeInitialTailStartIndex,
  findSavedAnchorIndex,
  useTailFirstHydration,
} from "../src/client/chat/tail-hydration.ts";
import { ChatNavigation } from "../src/client/chat/use-chat-navigation.ts";
import { ChatReading } from "../src/client/chat/use-chat-reading.ts";
import { ChatViewport } from "../src/client/chat/use-chat-viewport.ts";
import { ScrollFollow } from "../src/client/chat/use-scroll-follow.ts";
import type { ChatNode } from "../src/client/contract/chat-nodes.ts";
import type { ChatViewSlotProps } from "../src/client/contract/slots.ts";
import type { ChatNodeStore } from "../src/client/contract/snapshot.ts";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

interface MockIOInstance {
  readonly callback: IntersectionObserverCallback;
  readonly options: IntersectionObserverInit | undefined;
  readonly targets: Set<Element>;
  emit(items: Array<{ target: Element; isIntersecting: boolean }>): void;
}

function installMockIO() {
  const instances: MockIOInstance[] = [];
  const OriginalIO = globalThis.IntersectionObserver;
  class MockIntersectionObserver implements IntersectionObserver {
    readonly root: Element | Document | null;
    readonly rootMargin: string;
    readonly thresholds: ReadonlyArray<number> = [0];
    readonly targets = new Set<Element>();
    constructor(
      private readonly callback: IntersectionObserverCallback,
      readonly options?: IntersectionObserverInit,
    ) {
      this.root = options?.root ?? null;
      this.rootMargin = options?.rootMargin ?? "0px";
      instances.push({
        callback,
        options,
        targets: this.targets,
        emit: (items) => {
          const entries = items.map(
            (item) =>
              ({
                target: item.target,
                isIntersecting: item.isIntersecting,
                intersectionRatio: item.isIntersecting ? 1 : 0,
                boundingClientRect: item.target.getBoundingClientRect(),
                intersectionRect: item.target.getBoundingClientRect(),
                rootBounds: null,
                time: performance.now(),
              }) as IntersectionObserverEntry,
          );
          this.callback(entries, this);
        },
      });
    }
    observe(target: Element): void {
      this.targets.add(target);
    }
    unobserve(target: Element): void {
      this.targets.delete(target);
    }
    disconnect(): void {
      this.targets.clear();
    }
    takeRecords(): IntersectionObserverEntry[] {
      return [];
    }
  }
  globalThis.IntersectionObserver =
    MockIntersectionObserver as unknown as typeof IntersectionObserver;
  return {
    instances,
    restore() {
      globalThis.IntersectionObserver = OriginalIO;
    },
  };
}

function createSeatFixture(count: number) {
  const keys: NodeKey[] = [];
  const nodes = new Map<string, ChatNode>();
  for (let i = 0; i < count; i += 1) {
    const key = `node-${i}` as NodeKey;
    keys.push(key);
    nodes.set(key, {
      key,
      kind: "assistant",
      anchorSeq: i + 1,
      location: { kind: "standalone" },
      data: { seq: i + 1 },
    } as unknown as ChatNode);
  }
  const nodeStore: ChatNodeStore = {
    get: (k) => nodes.get(k),
    subscribe: () => () => {},
  } as unknown as ChatNodeStore;
  const seatProps = {
    nodeStore,
    useChatNode: (<T>(key: string, selector?: (node: ChatNode | undefined) => T) =>
      selector ? selector(nodes.get(key)) : nodes.get(key)) as ChatViewSlotProps["useChatNode"],
    useChatNodeProcess: (() => undefined) as ChatViewSlotProps["useChatNodeProcess"],
    usePresentation: (<T>(selector: (policy: { foldCompletedTurns: boolean }) => T) =>
      selector({ foldCompletedTurns: false })) as ChatViewSlotProps["usePresentation"],
    useStore: (() => undefined) as ChatViewSlotProps["useStore"],
    actions: { setTurnProcessOpen: vi.fn() } as unknown as ChatViewSlotProps["actions"],
    cwd: "/workspace",
    openFile: vi.fn(),
    openSkill: vi.fn(),
    inspectCall: vi.fn(),
    forkAt: vi.fn(),
    handoffAt: undefined,
    loadTurnDiffs: undefined,
    messageEditing: { draft: null } as unknown as ChatViewSlotProps["messageEditing"],
    loadImage: vi.fn() as unknown as ChatViewSlotProps["loadImage"],
    renderMessageImages: vi.fn(),
    fileMentions: undefined,
    t: ((key: string) => key) as ChatViewSlotProps["t"],
  };
  return { keys, seatProps };
}

describe("chat seat empty observer and lazy image reads", () => {
  let mockIO: ReturnType<typeof installMockIO>;

  let originalBeforeMatchDesc: PropertyDescriptor | undefined;

  beforeEach(() => {
    originalBeforeMatchDesc = Object.getOwnPropertyDescriptor(
      HTMLElement.prototype,
      "onbeforematch",
    );
    mockIO = installMockIO();
  });

  afterEach(() => {
    setSearchableHiddenSupportedForTest(undefined);
    delete (document.body as { onbeforematch?: unknown }).onbeforematch;
    if (originalBeforeMatchDesc !== undefined) {
      Object.defineProperty(HTMLElement.prototype, "onbeforematch", originalBeforeMatchDesc);
    } else {
      delete (HTMLElement.prototype as { onbeforematch?: unknown }).onbeforematch;
    }
    mockIO.restore();
    vi.restoreAllMocks();
  });

  it("shares one MutationObserver across ChatNodeSeat rows and preserves pending mutations across compaction", async () => {
    const OriginalMO = globalThis.MutationObserver;
    let observerConstructions = 0;
    let disconnectCount = 0;
    let takeRecordsCount = 0;
    class TrackingMutationObserver extends OriginalMO {
      constructor(callback: MutationCallback) {
        super(callback);
        observerConstructions += 1;
      }
      override takeRecords(): MutationRecord[] {
        takeRecordsCount += 1;
        return super.takeRecords();
      }
      override disconnect(): void {
        disconnectCount += 1;
        super.disconnect();
      }
    }
    globalThis.MutationObserver = TrackingMutationObserver as typeof MutationObserver;

    const localDoc = document.implementation.createHTMLDocument("seat-observer-test");
    const host = localDoc.createElement("div");
    localDoc.body.appendChild(host);
    const localRoot = createRoot(host);

    try {
      const { keys, seatProps } = createSeatFixture(66);
      const renderRows = (count: number, firstPopulated: boolean, cwd = "/workspace-a") =>
        createElement(
          "div",
          null,
          keys.slice(0, count).map((key, idx) =>
            createElement(ChatNodeSeat, {
              ...seatProps,
              cwd,
              key,
              nodeKey: key,
              renderSlot: (() =>
                createElement(
                  "div",
                  { "data-slot": "conversation.chat.node" },
                  idx === 0 && !firstPopulated ? null : createElement("span", null, key),
                )) as unknown as ChatViewSlotProps["renderSlot"],
            }),
          ),
        );

      await act(async () => {
        localRoot.render(renderRows(66, false));
      });
      expect(observerConstructions).toBe(1);
      const firstWrapper = host.querySelector<HTMLElement>('[data-chat-flow-key="node-0"]')!;
      expect(firstWrapper.hasAttribute("data-chat-empty")).toBe(true);

      const setAttrSpy = vi.spyOn(firstWrapper, "setAttribute");
      await act(async () => {
        localRoot.render(renderRows(66, false, "/workspace-b"));
      });
      expect(setAttrSpy).not.toHaveBeenCalledWith("data-chat-empty", expect.anything());
      expect(disconnectCount).toBe(0);

      // Unmount 65 seats while populating the surviving seat in the same commit.
      await act(async () => {
        localRoot.render(renderRows(1, true));
      });
      expect(disconnectCount).toBe(1);
      expect(takeRecordsCount).toBe(1);
      expect(firstWrapper.hasAttribute("data-chat-empty")).toBe(false);

      await act(async () => {
        localRoot.render(renderRows(1, false));
      });
      expect(firstWrapper.hasAttribute("data-chat-empty")).toBe(true);

      await act(async () => {
        localRoot.unmount();
      });
    } finally {
      host.remove();
      globalThis.MutationObserver = OriginalMO;
    }
  });

  it("defers historical MessageImage attachment reads until near the scrollport while serving cached images immediately", async () => {
    const labels: MessageImageLabels = {
      image: "Image",
      open: "Open",
      openNamed: (name) => `Open ${name}`,
      loading: "Loading",
      loadFailed: "Retry",
      tooLarge: "Too large",
      lightbox: { close: "Close", zoomIn: "+", zoomOut: "-", resetZoom: "1:1" },
    };
    const attachmentOffscreen = {
      attachmentId: "att-offscreen",
      mediaType: "image/png",
      bytes: 1024,
      width: 800,
      height: 600,
    };
    const attachmentCached = {
      attachmentId: "att-cached",
      mediaType: "image/png",
      bytes: 1024,
      width: 400,
      height: 300,
    };
    const loadCalls: string[] = [];
    const loader = Object.assign(
      vi.fn(async (att: { attachmentId: string }) => {
        loadCalls.push(att.attachmentId);
        return `blob:${att.attachmentId}`;
      }),
      {
        peek: (att: { attachmentId: string }) =>
          att.attachmentId === "att-cached" ? "blob:cached-ready" : undefined,
      },
    ) as unknown as ImageLoader;

    const scrollHost = document.createElement("div");
    scrollHost.setAttribute("data-conversation-scroll", "");
    Object.defineProperty(scrollHost, "clientHeight", { configurable: true, value: 600 });
    Object.defineProperty(scrollHost, "getBoundingClientRect", {
      configurable: true,
      value: () => ({ top: 0, bottom: 600, height: 600, left: 0, right: 800, width: 800 }),
    });
    document.body.appendChild(scrollHost);

    const origButtonGBR = HTMLButtonElement.prototype.getBoundingClientRect;
    HTMLButtonElement.prototype.getBoundingClientRect = function () {
      if (this.closest("[data-test-offscreen]") !== null) {
        return { top: 2400, bottom: 2640, height: 240, left: 0, right: 240, width: 240 } as DOMRect;
      }
      return { top: 100, bottom: 340, height: 240, left: 0, right: 240, width: 240 } as DOMRect;
    };

    const imgRoot = createRoot(scrollHost);
    try {
      await act(async () => {
        imgRoot.render(
          createElement(
            Fragment,
            null,
            createElement(
              "div",
              { "data-test-offscreen": "" },
              createElement(MessageImage, {
                image: { attachment: attachmentOffscreen as never },
                load: loader,
                variant: "single",
                labels,
              }),
            ),
            createElement(
              "div",
              { "data-test-cached": "" },
              createElement(MessageImage, {
                image: { attachment: attachmentCached as never },
                load: loader,
                variant: "single",
                labels,
              }),
            ),
          ),
        );
      });

      const offscreenWrap = scrollHost.querySelector("[data-test-offscreen]")!;
      const cachedWrap = scrollHost.querySelector("[data-test-cached]")!;
      expect(loadCalls).toEqual([]);
      expect(cachedWrap.querySelector("img")?.getAttribute("src")).toBe("blob:cached-ready");
      expect(offscreenWrap.querySelector("img")).toBeNull();

      const imageIo = mockIO.instances.find((inst) => inst.options?.rootMargin === "600px 0px");
      expect(imageIo).toBeDefined();
      const frameBtn = offscreenWrap.querySelector("button")!;
      await act(async () => {
        imageIo!.emit([{ target: frameBtn, isIntersecting: true }]);
      });
      expect(loadCalls).toEqual(["att-offscreen"]);
      expect(offscreenWrap.querySelector("img")?.getAttribute("src")).toBe("blob:att-offscreen");
    } finally {
      HTMLButtonElement.prototype.getBoundingClientRect = origButtonGBR;
      await act(async () => {
        imgRoot.unmount();
      });
      scrollHost.remove();
    }
  });

  it("lazy-mounts collapsed ChatGroupSeat and folded ChatNodeSeat when onbeforematch is unsupported, retains everOpened groups, and preserves beforematch when supported", async () => {
    delete (document.body as { onbeforematch?: unknown }).onbeforematch;
    delete (HTMLElement.prototype as { onbeforematch?: unknown }).onbeforematch;
    expect(isSearchableHiddenSupported()).toBe(false);

    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);

    const closedTurn = {
      turn: 2,
      status: "closed",
      end: { seq: 10, data: { reason: { kind: "completed" }, finalAssistantStep: 2 } },
      data: { get: () => undefined },
    };
    const memberKey = "tool-member-1" as NodeKey;
    const standaloneMemberKey = "tool-member-2" as NodeKey;
    const nodes = new Map<string, ChatNode>([
      [
        memberKey,
        {
          key: memberKey,
          kind: "tool-call",
          anchorSeq: 5,
          location: { kind: "step", turn: closedTurn },
          data: { root: { name: "bash" } },
        } as unknown as ChatNode,
      ],
      [
        standaloneMemberKey,
        {
          key: standaloneMemberKey,
          kind: "tool-call",
          anchorSeq: 6,
          location: { kind: "step", turn: closedTurn },
          data: { root: { name: "grep" } },
        } as unknown as ChatNode,
      ],
    ]);
    const processInfo = {
      turn: 2,
      turnStarted: true,
      turnClosed: true,
      hasInterleavedInput: false,
      hasExternalProcess: true,
      compactAnswer: false,
      spec: {
        turn: 2,
        processStartSeq: 4,
        answerStep: 2,
        answerSteps: [2],
        inlineReasoning: false,
      },
    };
    const groupData = {
      turn: 2,
      closed: true,
      summary: {
        counts: [{ kind: "commands" as const, count: 1 }],
        running: undefined,
        runningDetail: undefined,
        preparing: false,
      },
    };
    const groupRecord = {
      members: [{ kind: "node" as const, key: memberKey }],
      data: groupData,
    };

    let turnOpen = false;
    const setTurnProcessOpen = vi.fn((_turn: number, _step: number, open: boolean) => {
      turnOpen = open;
    });
    const renderedKeys: string[] = [];

    const makeProps = (isTurnOpen: boolean) => ({
      nodeStore: {
        get: (k: string) => nodes.get(k),
        subscribe: () => () => {},
        turnDataSource: () => ({ getSnapshot: () => [], subscribe: () => () => {} }),
      } as unknown as ChatNodeStore,
      useChatNode: (<T>(key: string, selector?: (node: ChatNode | undefined) => T) =>
        selector ? selector(nodes.get(key)) : nodes.get(key)) as ChatViewSlotProps["useChatNode"],
      useChatNodeProcess: (() => processInfo) as unknown as ChatViewSlotProps["useChatNodeProcess"],
      usePresentation: (<T>(
        selector: (policy: {
          foldCompletedTurns: boolean;
          stepGrouping: "history";
          liveProcessDetail: boolean;
        }) => T,
      ) =>
        selector({
          foldCompletedTurns: true,
          stepGrouping: "history",
          liveProcessDetail: false,
        })) as unknown as ChatViewSlotProps["usePresentation"],
      useStore: (<T>(selector: (state: unknown) => T) =>
        selector({
          turnProcesses: isTurnOpen ? [{ turn: 2, answerStep: 2 }] : [],
        })) as ChatViewSlotProps["useStore"],
      actions: { setTurnProcessOpen } as unknown as ChatViewSlotProps["actions"],
      cwd: "/workspace",
      openFile: vi.fn(),
      openSkill: vi.fn(),
      inspectCall: vi.fn(),
      forkAt: vi.fn(),
      handoffAt: undefined,
      loadTurnDiffs: undefined,
      messageEditing: { draft: null } as unknown as ChatViewSlotProps["messageEditing"],
      loadImage: vi.fn() as unknown as ChatViewSlotProps["loadImage"],
      renderMessageImages: vi.fn(),
      fileMentions: (() => undefined) as unknown as ChatViewSlotProps["fileMentions"],
      renderSlot: ((_slot: string, owner: { node: ChatNode }) => {
        renderedKeys.push(owner.node.key);
        return createElement(
          "div",
          { "data-slot": "conversation.chat.node" },
          createElement(
            "button",
            { type: "button", "data-member-btn": owner.node.key },
            owner.node.key,
          ),
        );
      }) as unknown as ChatViewSlotProps["renderSlot"],
      t: ((key: string) => key) as ChatViewSlotProps["t"],
    });

    const useChatGroup = (<T>(
      _key: GroupKey,
      selector: (group: typeof groupRecord | undefined) => T,
    ) => selector(groupRecord)) as unknown as ChatViewSlotProps["useChatGroup"];

    try {
      // 1. Unsupported onbeforematch: collapsed group + folded node seat mount 0 slot children.
      await act(async () => {
        root.render(
          createElement(
            Fragment,
            null,
            createElement(ChatGroupSeat, {
              ...makeProps(true),
              groupKey: "grp-1" as GroupKey,
              useChatGroup,
            }),
            createElement(ChatNodeSeat, {
              ...makeProps(false),
              nodeKey: standaloneMemberKey,
            }),
          ),
        );
      });

      const groupHeaderBtn = host.querySelector<HTMLButtonElement>("[data-step-process] button")!;
      const bodyId = groupHeaderBtn.getAttribute("aria-controls")!;
      const groupBody = host.querySelector<HTMLElement>(`[id="${CSS.escape(bodyId)}"]`)!;
      const foldedSeat = host.querySelector<HTMLElement>(
        `[data-chat-node-key="${standaloneMemberKey}"]`,
      )!;

      expect(groupHeaderBtn.getAttribute("aria-expanded")).toBe("false");
      expect(groupBody).not.toBeNull();
      expect(groupBody.hasAttribute("hidden")).toBe(true);
      expect(groupBody.children.length).toBe(0);
      expect(foldedSeat.getAttribute("data-chat-flow-key")).toBe(standaloneMemberKey);
      expect(foldedSeat.getAttribute("data-chat-anchor-key")).toBe(standaloneMemberKey);
      expect(foldedSeat.getAttribute("data-chat-turn")).toBe("2");
      expect(foldedSeat.getAttribute("data-turn-process-hidden")).toBe("true");
      expect(foldedSeat.children.length).toBe(0);
      expect(renderedKeys).toEqual([]);

      // 2. Expand group -> mounts member; collapse -> everOpened retains DOM; re-open -> same DOM node.
      await act(async () => {
        groupHeaderBtn.click();
      });
      expect(groupHeaderBtn.getAttribute("aria-expanded")).toBe("true");
      expect(groupBody.hasAttribute("hidden")).toBe(false);
      const mountedBtn = groupBody.querySelector<HTMLButtonElement>(
        `[data-member-btn="${memberKey}"]`,
      )!;
      expect(mountedBtn).not.toBeNull();

      await act(async () => {
        groupHeaderBtn.click();
      });
      expect(groupHeaderBtn.getAttribute("aria-expanded")).toBe("false");
      expect(groupBody.hasAttribute("hidden")).toBe(true);
      // everOpened keeps GroupMembers mounted inside the hidden body
      expect(groupBody.querySelector(`[data-member-btn="${memberKey}"]`)).toBe(mountedBtn);

      await act(async () => {
        groupHeaderBtn.click();
      });
      expect(groupBody.querySelector(`[data-member-btn="${memberKey}"]`)).toBe(mountedBtn);

      // 3. Supported onbeforematch (Chromium Web): defers folded DOM on Frame 1,
      //    hydrates into hidden="until-found" after idle (~150ms) or synchronously on Cmd/Ctrl+F,
      //    and reveals on beforematch.
      await act(async () => {
        root.unmount();
      });
      vi.useFakeTimers();
      const webRoot = createRoot(host);
      (document.body as { onbeforematch?: unknown }).onbeforematch = null;
      expect(isSearchableHiddenSupported()).toBe(true);
      renderedKeys.length = 0;
      turnOpen = false;

      try {
        await act(async () => {
          const props = makeProps(false);
          webRoot.render(
            createElement(
              Fragment,
              null,
              createElement(ChatGroupSeat, {
                ...props,
                groupKey: "grp-web" as GroupKey,
                useChatGroup,
              }),
              createElement(ChatNodeSeat, {
                ...props,
                nodeKey: standaloneMemberKey,
              }),
            ),
          );
        });

        const webSeat = host.querySelector<HTMLElement>(
          `[data-chat-node-key="${standaloneMemberKey}"]`,
        )!;
        expect(webSeat.getAttribute("hidden")).toBe("until-found");
        // Frame 1 skips mounting collapsed subtrees even in Chromium!
        expect(webSeat.children.length).toBe(0);
        expect(host.querySelector("[data-step-process-body]")).toBeNull();

        // Advancing idle delay hydrates into hidden="until-found" and preserves beforematch reveal.
        await act(async () => {
          vi.advanceTimersByTime(SEARCHABLE_HYDRATION_DELAY_MS + 60);
        });
        expect(webSeat.querySelector(`[data-member-btn="${standaloneMemberKey}"]`)).not.toBeNull();
        const webGroupBody = host.querySelector<HTMLElement>("[data-step-process-body]")!;
        expect(webGroupBody.querySelector(`[data-member-btn="${memberKey}"]`)).not.toBeNull();

        await act(async () => {
          webSeat.dispatchEvent(new Event("beforematch"));
        });
        expect(setTurnProcessOpen).toHaveBeenCalledWith(2, 2, true);

        // Fresh mount + Cmd/Ctrl+F flushes all deferred searchable seats synchronously before idle timer!
        await act(async () => {
          webRoot.unmount();
        });
        const cmdFRoot = createRoot(host);
        await act(async () => {
          const props = makeProps(false);
          cmdFRoot.render(
            createElement(
              Fragment,
              null,
              createElement(ChatGroupSeat, {
                ...props,
                groupKey: "grp-cmdf" as GroupKey,
                useChatGroup,
              }),
              createElement(ChatNodeSeat, {
                ...props,
                nodeKey: standaloneMemberKey,
              }),
            ),
          );
        });
        expect(host.querySelector(`[data-member-btn="${standaloneMemberKey}"]`)).toBeNull();
        expect(host.querySelector(`[data-member-btn="${memberKey}"]`)).toBeNull();

        window.dispatchEvent(
          new KeyboardEvent("keydown", { key: "f", metaKey: true, bubbles: true }),
        );
        expect(host.querySelector(`[data-member-btn="${standaloneMemberKey}"]`)).not.toBeNull();
        expect(host.querySelector(`[data-member-btn="${memberKey}"]`)).not.toBeNull();

        await act(async () => {
          cmdFRoot.unmount();
        });
      } finally {
        vi.useRealTimers();
      }
    } finally {
      host.remove();
    }
  });

  it("preserves focus reveal(), unmounts non-focused seats on fold, and auto-expands lazy seats on annotation/turn navigation", async () => {
    setSearchableHiddenSupportedForTest(false);

    const scroller = document.createElement("div");
    scroller.setAttribute("data-conversation-scroll", "");
    const list = document.createElement("div");
    const column = document.createElement("div");
    list.appendChild(column);
    scroller.appendChild(list);
    document.body.appendChild(scroller);

    let scrollTop = 0;
    Object.defineProperty(scroller, "clientHeight", { configurable: true, value: 500 });
    Object.defineProperty(scroller, "scrollHeight", { configurable: true, value: 2000 });
    Object.defineProperty(scroller, "scrollTop", {
      configurable: true,
      get: () => scrollTop,
      set: (v: number) => {
        scrollTop = v;
      },
    });
    Object.defineProperty(scroller, "getBoundingClientRect", {
      configurable: true,
      value: () =>
        ({ top: 0, bottom: 500, left: 0, right: 800, width: 800, height: 500 }) as DOMRect,
    });

    const closedTurn = {
      turn: 1,
      status: "closed",
      end: { seq: 10, data: { reason: { kind: "completed" }, finalAssistantStep: 2 } },
      data: { get: () => undefined },
    };
    const userKey = "user-1" as NodeKey;
    const groupedAnswerKey = "step-1" as NodeKey;
    const standaloneToolKey = "tool-1" as NodeKey;
    const nodes = new Map<string, ChatNode>([
      [
        userKey,
        {
          key: userKey,
          kind: "user",
          anchorSeq: 1,
          location: { kind: "turn", turn: closedTurn },
          data: { seq: 1 },
        } as unknown as ChatNode,
      ],
      [
        groupedAnswerKey,
        {
          key: groupedAnswerKey,
          kind: "assistant-step",
          anchorSeq: 3,
          location: { kind: "step", turn: closedTurn },
          data: { step: 1 },
        } as unknown as ChatNode,
      ],
      [
        standaloneToolKey,
        {
          key: standaloneToolKey,
          kind: "tool-call",
          anchorSeq: 4,
          location: { kind: "step", turn: closedTurn },
          data: { root: { name: "bash" } },
        } as unknown as ChatNode,
      ],
    ]);
    const processInfo = {
      turn: 1,
      turnStarted: true,
      turnClosed: true,
      hasInterleavedInput: false,
      hasExternalProcess: true,
      compactAnswer: false,
      spec: {
        turn: 1,
        processStartSeq: 2,
        answerStep: 2,
        answerSteps: [2],
        inlineReasoning: false,
      },
    };
    const groupRecord = {
      members: [{ kind: "node" as const, key: groupedAnswerKey }],
      data: {
        turn: 1,
        closed: true,
        summary: {
          counts: [{ kind: "thinking" as const, count: 1 }],
          running: undefined,
          runningDetail: undefined,
          preparing: false,
        },
      },
    };

    let turnOpen = true;
    const setTurnProcessOpen = vi.fn((_t: number, _s: number, open: boolean) => {
      turnOpen = open;
    });

    const renderScene = (revealNodeKey?: string) => {
      const seatProps = {
        nodeStore: {
          get: (k: string) => nodes.get(k),
          subscribe: () => () => {},
          turnDataSource: () => ({ getSnapshot: () => [], subscribe: () => () => {} }),
        } as unknown as ChatNodeStore,
        useChatNode: (<T>(key: string, selector?: (node: ChatNode | undefined) => T) =>
          selector ? selector(nodes.get(key)) : nodes.get(key)) as ChatViewSlotProps["useChatNode"],
        useChatNodeProcess: ((key: string) =>
          key === userKey
            ? undefined
            : processInfo) as unknown as ChatViewSlotProps["useChatNodeProcess"],
        usePresentation: (<T>(
          selector: (policy: {
            foldCompletedTurns: boolean;
            stepGrouping: "history";
            liveProcessDetail: boolean;
          }) => T,
        ) =>
          selector({
            foldCompletedTurns: true,
            stepGrouping: "history",
            liveProcessDetail: false,
          })) as unknown as ChatViewSlotProps["usePresentation"],
        useStore: (<T>(selector: (state: unknown) => T) =>
          selector({
            turnProcesses: turnOpen ? [{ turn: 1, answerStep: 2 }] : [],
          })) as ChatViewSlotProps["useStore"],
        actions: { setTurnProcessOpen } as unknown as ChatViewSlotProps["actions"],
        cwd: "/workspace",
        openFile: vi.fn(),
        openSkill: vi.fn(),
        inspectCall: vi.fn(),
        forkAt: vi.fn(),
        handoffAt: undefined,
        loadTurnDiffs: undefined,
        messageEditing: { draft: null } as unknown as ChatViewSlotProps["messageEditing"],
        loadImage: vi.fn() as unknown as ChatViewSlotProps["loadImage"],
        renderMessageImages: vi.fn(),
        fileMentions: (() => undefined) as unknown as ChatViewSlotProps["fileMentions"],
        renderSlot: ((_slot: string, owner: { node: ChatNode }) =>
          createElement(
            "div",
            {
              "data-slot": "conversation.chat.node",
              "data-selection-answer":
                owner.node.key === groupedAnswerKey
                  ? JSON.stringify([groupedAnswerKey, null])
                  : undefined,
            },
            createElement(
              "button",
              { type: "button", "data-focus-target": owner.node.key },
              `Annotated text for ${owner.node.key}`,
            ),
          )) as unknown as ChatViewSlotProps["renderSlot"],
        t: ((key: string) => key) as ChatViewSlotProps["t"],
        revealNodeKey,
      };
      return createElement(
        Fragment,
        null,
        createElement(ChatNodeSeat, { ...seatProps, nodeKey: userKey }),
        createElement(ChatGroupSeat, {
          ...seatProps,
          groupKey: "grp-nav" as GroupKey,
          useChatGroup: (<T>(_k: GroupKey, sel: (g: typeof groupRecord | undefined) => T) =>
            sel(groupRecord)) as unknown as ChatViewSlotProps["useChatGroup"],
        }),
        createElement(ChatNodeSeat, { ...seatProps, nodeKey: standaloneToolKey }),
      );
    };

    const root = createRoot(column);
    try {
      // 1. Focus inside open ChatNodeSeat when turn folds -> triggers reveal() without losing focus!
      await act(async () => {
        root.render(renderScene());
      });
      const focusBtn = column.querySelector<HTMLButtonElement>(
        `[data-focus-target="${standaloneToolKey}"]`,
      )!;
      focusBtn.focus();
      expect(document.activeElement).toBe(focusBtn);

      turnOpen = false;
      setTurnProcessOpen.mockClear();
      await act(async () => {
        root.render(renderScene());
      });
      expect(setTurnProcessOpen).toHaveBeenCalledWith(1, 2, true);
      expect(document.activeElement).toBe(focusBtn);

      // 2. Blur focus and fold -> standalone ChatNodeSeat unmounts its slot cleanly; group stays unmounted.
      focusBtn.blur();
      turnOpen = false;
      await act(async () => {
        root.render(renderScene());
      });
      const toolWrapper = column.querySelector<HTMLElement>(
        `[data-chat-node-key="${standaloneToolKey}"]`,
      )!;
      expect(toolWrapper.children.length).toBe(0);
      expect(column.querySelector(`[data-focus-target="${groupedAnswerKey}"]`)).toBeNull();

      // 3. navigateToTurn lands cleanly on Turn 1 even while process seats are lazy-unmounted.
      const userRow = column.querySelector<HTMLElement>(`[data-chat-node-key="${userKey}"]`)!;
      Object.defineProperty(userRow, "getBoundingClientRect", {
        configurable: true,
        value: () =>
          ({ top: 320, bottom: 380, left: 0, right: 800, width: 800, height: 60 }) as DOMRect,
      });
      const viewport = new ChatViewport();
      viewport.attach(list, column);
      viewport.updateTurns([
        { turn: 1, anchorKey: userKey, preview: "User 1", anchor: { kind: "loaded" } } as never,
      ]);
      const reading = new ChatReading(
        viewport,
        { read: () => null, save: () => {} },
        { initialized: true, followingTail: false, activeTurn: null },
        () => {},
        new ScrollFollow(false, 25),
      );
      const nav = new ChatNavigation(
        viewport,
        reading,
        {
          historyReady: true,
          firstSeq: 1,
          hasMore: false,
          loadingOlder: false,
          olderFailed: false,
          loadOlder: () => {},
          loadThrough: async () => {},
        },
        () => {},
      );
      nav.navigateToTurn({
        turn: 1,
        anchorKey: userKey,
        preview: "User 1",
        anchor: { kind: "loaded" },
      } as never);
      expect(scrollTop).toBe(296); // 320 - 24 offset

      // 4. Annotation reveal targeting a lazy-unmounted member inside folded Turn + collapsed ChatGroupSeat
      //    first triggers setTurnProcessOpen + expands ChatGroupSeat, mounting the annotated text!
      setTurnProcessOpen.mockClear();
      await act(async () => {
        root.render(renderScene(groupedAnswerKey));
      });
      expect(setTurnProcessOpen).toHaveBeenCalledWith(1, 2, true);
      await act(async () => {
        root.render(renderScene(groupedAnswerKey));
      });
      const revealedTarget = column.querySelector<HTMLElement>(
        `[data-focus-target="${groupedAnswerKey}"]`,
      );
      expect(revealedTarget).not.toBeNull();

      // 5. Focus inside an expanded ChatGroupSeat when outerHidden flips true -> preserves focus and
      //    calls revealOuter() instead of unmounting GroupMembers synchronously before useLayoutEffect;
      //    after blur + fold, GroupMembers unmounts cleanly.
      revealedTarget!.focus();
      expect(document.activeElement).toBe(revealedTarget);

      turnOpen = false;
      setTurnProcessOpen.mockClear();
      await act(async () => {
        root.render(renderScene());
      });
      expect(setTurnProcessOpen).toHaveBeenCalledWith(1, 2, true);
      expect(document.activeElement).toBe(revealedTarget);

      revealedTarget!.blur();
      turnOpen = false;
      await act(async () => {
        root.render(renderScene());
      });
      expect(column.querySelector("[data-step-process-content]")).toBeNull();

      nav.dispose();
      reading.dispose();
      viewport.detach();
    } finally {
      await act(async () => {
        root.unmount();
      });
      scroller.remove();
    }
  });

  it("mounts tail slice on Frame 1 for bottom-open long sessions, prepends over rAFs, bypasses on saved scroll/viewRequest, and flushes synchronously on Cmd+F or upward intent", async () => {
    const entries = Array.from({ length: 48 }, (_, index) => ({
      kind: "node" as const,
      key: `n-${index}` as NodeKey,
    }));
    const nodes = new Map<string, ChatNode>(
      entries.map((entry, index) => [
        entry.key,
        {
          key: entry.key,
          kind: index % 4 === 0 ? "user" : "assistant-step",
          anchorSeq: index + 1,
          location: { kind: "turn", turn: { turn: Math.floor(index / 4) + 1, status: "closed" } },
          data: { seq: index + 1 },
        } as unknown as ChatNode,
      ]),
    );
    const nodeStore = {
      get: (key: string) => nodes.get(key),
      subscribe: () => () => {},
    } as unknown as ChatNodeStore;

    // Bypasses completely when saved scroll anchor or chat viewRequest is present.
    expect(
      computeInitialTailStartIndex(entries, nodeStore, {
        hasSavedScroll: true,
        hasChatViewRequest: false,
      }),
    ).toBe(0);
    expect(
      computeInitialTailStartIndex(entries, nodeStore, {
        hasSavedScroll: false,
        hasChatViewRequest: true,
      }),
    ).toBe(0);

    const startIdx = computeInitialTailStartIndex(entries, nodeStore, {
      hasSavedScroll: false,
      hasChatViewRequest: false,
    });
    expect(startIdx).toBe(32); // Last 16 entries (turns 9..12) mounted on Frame 1.

    const rafQueue: FrameRequestCallback[] = [];
    const origRaf = globalThis.requestAnimationFrame;
    const origCaf = globalThis.cancelAnimationFrame;
    globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => {
      rafQueue.push(cb);
      return rafQueue.length;
    }) as typeof requestAnimationFrame;
    globalThis.cancelAnimationFrame = vi.fn();

    function DeferredFoldedProbe({ id }: { id: string }) {
      const ready = useDeferredSearchableMount(true);
      return createElement("span", {
        "data-deferred-id": id,
        "data-deferred-ready": String(ready),
      });
    }

    let latestFlush: (() => void) | undefined;
    function Probe({ sessionId }: { sessionId: string }) {
      const { visibleEntries, tailHydrating, flushTailHydration } = useTailFirstHydration({
        sessionId,
        entries,
        nodeStore,
        chatScroll: { read: () => null, save: () => {} },
        viewRequest: null,
      });
      latestFlush = flushTailHydration;
      return createElement(
        "div",
        {
          "data-hydrating": String(tailHydrating),
          "data-count": String(visibleEntries.length),
          "data-first": visibleEntries[0]?.key ?? "",
        },
        visibleEntries.map((entry) =>
          createElement(DeferredFoldedProbe, { key: entry.key, id: entry.key }),
        ),
      );
    }

    setSearchableHiddenSupportedForTest(true);
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    try {
      await act(async () => {
        root.render(createElement(Probe, { sessionId: "s-1" }));
      });
      const el = host.firstElementChild!;
      expect(el.getAttribute("data-hydrating")).toBe("true");
      expect(el.getAttribute("data-count")).toBe("16");
      expect(el.getAttribute("data-first")).toBe("n-32");
      expect(el.querySelectorAll('[data-deferred-ready="true"]').length).toBe(0);

      // Step through rAF batches -> monotonically prepends to 48 without unmounting.
      while (rafQueue.length > 0) {
        const next = rafQueue.shift()!;
        await act(async () => {
          next(16);
        });
      }
      expect(el.getAttribute("data-hydrating")).toBe("false");
      expect(el.getAttribute("data-count")).toBe("48");
      expect(el.getAttribute("data-first")).toBe("n-0");

      // Switch to s-2 and verify synchronous Cmd+F flush before any rAF runs hydrates ALL
      // 48 deferred searchable children (both initial 16 tail entries and newly mounted 32 earlier entries)!
      rafQueue.length = 0;
      await act(async () => {
        root.render(createElement(Probe, { sessionId: "s-2" }));
      });
      expect(el.getAttribute("data-count")).toBe("16");
      expect(el.querySelectorAll('[data-deferred-ready="true"]').length).toBe(0);
      window.dispatchEvent(
        new KeyboardEvent("keydown", { key: "f", ctrlKey: true, bubbles: true }),
      );
      expect(el.getAttribute("data-hydrating")).toBe("false");
      expect(el.getAttribute("data-count")).toBe("48");
      expect(el.querySelectorAll('[data-deferred-ready="true"]').length).toBe(48);

      // Switch to s-3 and verify imperative flush guard (upward scroll / TurnNavigator click).
      rafQueue.length = 0;
      await act(async () => {
        root.render(createElement(Probe, { sessionId: "s-3" }));
      });
      expect(el.getAttribute("data-count")).toBe("16");
      latestFlush?.();
      expect(el.getAttribute("data-hydrating")).toBe("false");
      expect(el.getAttribute("data-count")).toBe("48");
    } finally {
      setSearchableHiddenSupportedForTest(undefined);
      globalThis.requestAnimationFrame = origRaf;
      globalThis.cancelAnimationFrame = origCaf;
      await act(async () => {
        root.unmount();
      });
      host.remove();
    }
  });

  it("mounts a bounded bidirectional window around a saved mid-history anchor and expands in fixed-size rAF batches", async () => {
    const entries = Array.from({ length: 120 }, (_, index) =>
      index === 60
        ? { kind: "group" as const, key: "grp-60" as GroupKey }
        : { kind: "node" as const, key: `n-${index}` as NodeKey },
    );
    const nodes = new Map<string, ChatNode>(
      entries
        .filter((entry): entry is { kind: "node"; key: NodeKey } => entry.kind === "node")
        .map((entry, index) => [
          entry.key,
          {
            key: entry.key,
            kind: index % 4 === 0 ? "user" : "assistant-step",
            anchorSeq: index + 1,
            location: { kind: "turn", turn: { turn: Math.floor(index / 4) + 1, status: "closed" } },
            data: { seq: index + 1 },
          } as unknown as ChatNode,
        ]),
    );
    const nodeStore = {
      get: (key: string) => nodes.get(key),
      subscribe: () => () => {},
    } as unknown as ChatNodeStore;
    // Top-level visible group headers use a bounded bidirectional window, whereas
    // collapsed-by-default group member anchors and missing anchors fall back to full mount
    // so raw full-layout scrollTop is never applied to a sliced transcript.
    expect(
      computeInitialHydrationWindow(entries, nodeStore, {
        savedScroll: { anchorKey: "group:grp-60", anchorTop: 12, scrollTop: 3200 },
        hasChatViewRequest: false,
      }),
    ).toEqual({
      startIndex: 60 - TAIL_HYDRATION_ANCHOR_BEFORE,
      endIndex: 60 + TAIL_HYDRATION_ANCHOR_AFTER,
    });
    expect(
      computeInitialHydrationWindow(entries, nodeStore, {
        savedScroll: { anchorKey: "member-inside-60", anchorTop: 12, scrollTop: 3200 },
        hasChatViewRequest: false,
      }),
    ).toEqual({ startIndex: 0, endIndex: null });
    expect(
      computeInitialHydrationWindow(entries, nodeStore, {
        savedScroll: { anchorKey: "missing-anchor", anchorTop: 0, scrollTop: 1000 },
        hasChatViewRequest: false,
      }),
    ).toEqual({ startIndex: 0, endIndex: null });

    const rafQueue: FrameRequestCallback[] = [];
    const origRaf = globalThis.requestAnimationFrame;
    const origCaf = globalThis.cancelAnimationFrame;
    globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => {
      rafQueue.push(cb);
      return rafQueue.length;
    }) as typeof requestAnimationFrame;
    globalThis.cancelAnimationFrame = vi.fn();

    const beforePrepend = vi.fn();
    function WindowProbe({
      sessionId,
      releaseTailBound = false,
    }: {
      sessionId: string;
      releaseTailBound?: boolean;
    }) {
      const { visibleEntries, tailStartIndex, tailEndIndex, tailHydrating } = useTailFirstHydration(
        {
          sessionId,
          entries,
          nodeStore,
          chatScroll: {
            read: () => ({ anchorKey: "n-50", anchorTop: 24, scrollTop: 2800 }),
            save: () => {},
          },
          viewRequest: null,
          onBeforePrepend: beforePrepend,
          releaseTailBound,
        },
      );
      return createElement("div", {
        "data-start": String(tailStartIndex),
        "data-end": tailEndIndex === null ? "null" : String(tailEndIndex),
        "data-count": String(visibleEntries.length),
        "data-hydrating": String(tailHydrating),
      });
    }

    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    try {
      await act(async () => {
        root.render(createElement(WindowProbe, { sessionId: "mid-1" }));
      });
      const el = host.firstElementChild!;
      expect(el.getAttribute("data-start")).toBe(String(50 - TAIL_HYDRATION_ANCHOR_BEFORE));
      expect(el.getAttribute("data-end")).toBe(String(50 + TAIL_HYDRATION_ANCHOR_AFTER));
      expect(el.getAttribute("data-count")).toBe(
        String(TAIL_HYDRATION_ANCHOR_BEFORE + TAIL_HYDRATION_ANCHOR_AFTER),
      );
      expect(el.getAttribute("data-hydrating")).toBe("true");

      // Step 1: expands upward by exactly TAIL_HYDRATION_BATCH_SIZE and notifies beforePrepend.
      const firstTick = rafQueue.shift()!;
      await act(async () => {
        firstTick(16);
      });
      expect(beforePrepend).toHaveBeenCalledTimes(1);
      expect(el.getAttribute("data-start")).toBe(
        String(50 - TAIL_HYDRATION_ANCHOR_BEFORE - TAIL_HYDRATION_BATCH_SIZE),
      );
      expect(el.getAttribute("data-end")).toBe(String(50 + TAIL_HYDRATION_ANCHOR_AFTER));

      // Drain all remaining frames: expands upward to 0 first, then downward by fixed batches to 120.
      let steps = 1;
      while (rafQueue.length > 0) {
        const next = rafQueue.shift()!;
        steps += 1;
        await act(async () => {
          next(steps * 16);
        });
      }
      expect(el.getAttribute("data-start")).toBe("0");
      expect(el.getAttribute("data-end")).toBe("null");
      expect(el.getAttribute("data-count")).toBe("120");
      expect(el.getAttribute("data-hydrating")).toBe("false");
      // 42 above -> 3 prepend frames, 58 below -> 4 append frames => 7 bounded frames total.
      expect(steps).toBe(7);

      // Releasing the lower tail bound (e.g. user submits new input) exposes the live tail immediately.
      rafQueue.length = 0;
      await act(async () => {
        root.render(createElement(WindowProbe, { sessionId: "mid-2", releaseTailBound: false }));
      });
      expect(el.getAttribute("data-end")).toBe(String(50 + TAIL_HYDRATION_ANCHOR_AFTER));
      await act(async () => {
        root.render(createElement(WindowProbe, { sessionId: "mid-2", releaseTailBound: true }));
      });
      expect(el.getAttribute("data-end")).toBe("null");

      // Exact anchor matching prefers a node's response entry over an earlier reasoning entry sharing the same key.
      const splitEntries: RenderEntry[] = [
        { kind: "node", key: "split-node" as NodeKey, groupPart: "reasoning" },
        { kind: "node", key: "split-node" as NodeKey, groupPart: "response" },
      ];
      expect(findSavedAnchorIndex(splitEntries, "split-node")).toBe(1);
      expect(findSavedAnchorIndex(splitEntries, JSON.stringify(["split-node", "reasoning"]))).toBe(
        0,
      );

      // History prepend while a bounded mid-history window is open shifts [start, end) by the prepend delta
      // so the saved reading anchor stays mounted, hydrationPriorityRef controls "end" vs "all" priority,
      // and a directly appended durable user node releases the lower bound without local submissions.
      const hydrationPriorityRef: { current: "end" | "all" | null } = { current: "end" };
      const DynamicWindowProbe = ({
        sid,
        currentEntries,
        lastKey = "n-119",
        lastIsUser = false,
      }: {
        readonly sid: string;
        readonly currentEntries: readonly RenderEntry[];
        readonly lastKey?: string | null;
        readonly lastIsUser?: boolean;
      }) => {
        const res = useTailFirstHydration({
          sessionId: sid,
          entries: currentEntries,
          nodeStore,
          chatScroll: {
            read: () => ({ anchorKey: "n-50", anchorTop: 0, scrollTop: 2500 }),
            save: () => {},
          },
          viewRequest: null,
          hydrationPriorityRef,
          lastKey,
          lastIsUser,
        });
        return createElement("div", {
          "data-dyn-probe": "",
          "data-start": String(res.tailStartIndex),
          "data-end": res.tailEndIndex === null ? "null" : String(res.tailEndIndex),
          "data-has-anchor": String(
            res.visibleEntries.some((entry) => entry.kind === "node" && entry.key === "n-50"),
          ),
        });
      };
      rafQueue.length = 0;
      await act(async () => {
        root.render(
          createElement(DynamicWindowProbe, { sid: "mid-prepend", currentEntries: entries }),
        );
      });
      const dynEl = host.querySelector("[data-dyn-probe]")!;
      expect(dynEl.getAttribute("data-start")).toBe(String(50 - TAIL_HYDRATION_ANCHOR_BEFORE));
      expect(dynEl.getAttribute("data-end")).toBe(String(50 + TAIL_HYDRATION_ANCHOR_AFTER));
      expect(dynEl.getAttribute("data-has-anchor")).toBe("true");

      // Prepend 20 older entries before mid-0 while bounded hydration is active.
      const prependedEntries: RenderEntry[] = [
        ...Array.from({ length: 20 }, (_, i) => ({
          kind: "node" as const,
          key: `older-${i}` as NodeKey,
        })),
        ...entries,
      ];
      await act(async () => {
        root.render(
          createElement(DynamicWindowProbe, {
            sid: "mid-prepend",
            currentEntries: prependedEntries,
          }),
        );
      });
      expect(dynEl.getAttribute("data-start")).toBe(String(70 - TAIL_HYDRATION_ANCHOR_BEFORE));
      expect(dynEl.getAttribute("data-end")).toBe(String(70 + TAIL_HYDRATION_ANCHOR_AFTER));
      expect(dynEl.getAttribute("data-has-anchor")).toBe("true");

      // While hydrationPriorityRef.current === "end", the next rAF expands endIndex instead of startIndex.
      const prioritizedFrame = rafQueue.shift()!;
      await act(async () => {
        prioritizedFrame(16);
      });
      expect(dynEl.getAttribute("data-start")).toBe(String(70 - TAIL_HYDRATION_ANCHOR_BEFORE));
      expect(dynEl.getAttribute("data-end")).toBe(
        String(70 + TAIL_HYDRATION_ANCHOR_AFTER + TAIL_HYDRATION_BATCH_SIZE),
      );
      // Clearing hydrationPriorityRef resumes normal startIndex prepends on the next frame.
      hydrationPriorityRef.current = null;
      const normalFrame = rafQueue.shift()!;
      await act(async () => {
        normalFrame(32);
      });
      expect(dynEl.getAttribute("data-start")).toBe(
        String(70 - TAIL_HYDRATION_ANCHOR_BEFORE - TAIL_HYDRATION_BATCH_SIZE),
      );

      // Direct append of a durable user node (e.g. submitted from another client) immediately
      // releases the bounded tail on render without needing visibleSubmissions or steeringId.
      const withDirectUser: RenderEntry[] = [
        ...prependedEntries,
        { kind: "node" as const, key: "u-remote" as NodeKey },
      ];
      await act(async () => {
        root.render(
          createElement(DynamicWindowProbe, {
            sid: "mid-prepend",
            currentEntries: withDirectUser,
            lastKey: "u-remote",
            lastIsUser: true,
          }),
        );
      });
      expect(dynEl.getAttribute("data-end")).toBe("null");

      // Requesting "all" priority releases the full window in one rAF for hidden-anchor fallback.
      rafQueue.length = 0;
      hydrationPriorityRef.current = "all";
      await act(async () => {
        root.render(createElement(DynamicWindowProbe, { sid: "mid-all", currentEntries: entries }));
      });
      expect(dynEl.getAttribute("data-start")).toBe(String(50 - TAIL_HYDRATION_ANCHOR_BEFORE));
      expect(dynEl.getAttribute("data-end")).toBe(String(50 + TAIL_HYDRATION_ANCHOR_AFTER));
      const releaseAllFrame = rafQueue.shift()!;
      await act(async () => {
        releaseAllFrame(16);
      });
      expect(dynEl.getAttribute("data-start")).toBe("0");
      expect(dynEl.getAttribute("data-end")).toBe("null");
    } finally {
      globalThis.requestAnimationFrame = origRaf;
      globalThis.cancelAnimationFrame = origCaf;
      await act(async () => {
        root.unmount();
      });
      host.remove();
    }
  });

  it("caps collapsed multi-member ChatGroupSeat idle hydration per slice instead of mounting all members at once, while still flushing all members on Cmd+F", async () => {
    vi.useFakeTimers();
    (document.body as { onbeforematch?: unknown }).onbeforematch = null;
    expect(isSearchableHiddenSupported()).toBe(true);

    const closedTurn = {
      turn: 3,
      status: "closed",
      end: { seq: 40, data: { reason: { kind: "completed" }, finalAssistantStep: 2 } },
      data: { get: () => undefined },
    };
    const memberKeys = Array.from({ length: 12 }, (_, idx) => `bulk-tool-${idx}` as NodeKey);
    const nodes = new Map<string, ChatNode>(
      memberKeys.map((key, idx) => [
        key,
        {
          key,
          kind: "tool-call",
          anchorSeq: 10 + idx,
          location: { kind: "step", turn: closedTurn },
          data: { root: { name: "bash" } },
        } as unknown as ChatNode,
      ]),
    );
    const processInfo = {
      turn: 3,
      turnStarted: true,
      turnClosed: true,
      hasInterleavedInput: false,
      hasExternalProcess: true,
      compactAnswer: false,
      spec: {
        turn: 3,
        processStartSeq: 9,
        answerStep: 2,
        answerSteps: [2],
        inlineReasoning: false,
      },
    };
    const groupRecord = {
      members: memberKeys.map((key) => ({ kind: "node" as const, key })),
      data: {
        turn: 3,
        closed: true,
        summary: {
          counts: [{ kind: "commands" as const, count: memberKeys.length }],
          running: undefined,
          runningDetail: undefined,
          preparing: false,
        },
      },
    };
    const seatProps = {
      nodeStore: {
        get: (k: string) => nodes.get(k),
        subscribe: () => () => {},
        turnDataSource: () => ({ getSnapshot: () => [], subscribe: () => () => {} }),
      } as unknown as ChatNodeStore,
      useChatNode: (<T>(key: string, selector?: (node: ChatNode | undefined) => T) =>
        selector ? selector(nodes.get(key)) : nodes.get(key)) as ChatViewSlotProps["useChatNode"],
      useChatNodeProcess: (() => processInfo) as unknown as ChatViewSlotProps["useChatNodeProcess"],
      usePresentation: (<T>(
        selector: (policy: {
          foldCompletedTurns: boolean;
          stepGrouping: "history";
          liveProcessDetail: boolean;
        }) => T,
      ) =>
        selector({
          foldCompletedTurns: true,
          stepGrouping: "history",
          liveProcessDetail: false,
        })) as unknown as ChatViewSlotProps["usePresentation"],
      useStore: (<T>(selector: (state: unknown) => T) =>
        selector({ turnProcesses: [] })) as unknown as ChatViewSlotProps["useStore"],
      actions: { setTurnProcessOpen: vi.fn() } as unknown as ChatViewSlotProps["actions"],
      cwd: "/workspace",
      openFile: vi.fn(),
      openSkill: vi.fn(),
      inspectCall: vi.fn(),
      forkAt: vi.fn(),
      handoffAt: undefined,
      loadTurnDiffs: undefined,
      messageEditing: { draft: null } as unknown as ChatViewSlotProps["messageEditing"],
      loadImage: vi.fn() as unknown as ChatViewSlotProps["loadImage"],
      renderMessageImages: vi.fn(),
      fileMentions: (() => undefined) as unknown as ChatViewSlotProps["fileMentions"],
      renderSlot: ((_slot: string, owner: { node: ChatNode }) =>
        createElement(
          "div",
          { "data-slot": "conversation.chat.node" },
          createElement("span", { "data-bulk-rendered": owner.node.key }, owner.node.key),
        )) as unknown as ChatViewSlotProps["renderSlot"],
      t: ((key: string) => key) as ChatViewSlotProps["t"],
    };
    const useChatGroup = (<T>(
      _key: GroupKey,
      selector: (group: typeof groupRecord | undefined) => T,
    ) => selector(groupRecord)) as unknown as ChatViewSlotProps["useChatGroup"];

    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    try {
      await act(async () => {
        root.render(
          createElement(ChatGroupSeat, {
            ...seatProps,
            groupKey: "grp-bulk" as GroupKey,
            useChatGroup,
          }),
        );
      });
      expect(host.querySelectorAll("[data-bulk-rendered]").length).toBe(0);

      // First idle wave hydrates the group shell + at most 1 lead member (never all 12 at once).
      await act(async () => {
        vi.advanceTimersByTime(SEARCHABLE_HYDRATION_DELAY_MS + 20);
      });
      expect(host.querySelectorAll("[data-bulk-rendered]").length).toBe(1);

      // Next idle slice hydrates at most SEARCHABLE_HYDRATION_CHUNK_SIZE additional members.
      await act(async () => {
        vi.advanceTimersByTime(20);
      });
      expect(host.querySelectorAll("[data-bulk-rendered]").length).toBe(
        1 + SEARCHABLE_HYDRATION_CHUNK_SIZE,
      );

      // Cmd+F synchronously hydrates every remaining member immediately.
      window.dispatchEvent(
        new KeyboardEvent("keydown", { key: "f", metaKey: true, bubbles: true }),
      );
      expect(host.querySelectorAll("[data-bulk-rendered]").length).toBe(12);
    } finally {
      vi.useRealTimers();
      await act(async () => {
        root.unmount();
      });
      host.remove();
    }
  });
});
