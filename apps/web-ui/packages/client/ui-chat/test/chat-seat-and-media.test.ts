// @vitest-environment jsdom

import { Fragment, act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  MessageImage,
  type ImageLoader,
  type MessageImageLabels,
} from "../../ui-attachment/src/MessageImage.tsx";
import type { NodeKey } from "@deepseek-ai/dsh-client-ui-conversation/client";
import { ChatNodeSeat } from "../src/client/chat/ChatNodeSeat.tsx";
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

  beforeEach(() => {
    mockIO = installMockIO();
  });

  afterEach(() => {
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
});
