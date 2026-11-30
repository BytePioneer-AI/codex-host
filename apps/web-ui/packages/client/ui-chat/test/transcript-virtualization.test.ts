// @vitest-environment jsdom

import React, { act, createElement, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createSnapshotStore } from "@deepseek-ai/dsh-client-store";
import type {
  GroupKey,
  GroupSnapshot,
  NodeKey,
  RenderEntry,
} from "@deepseek-ai/dsh-client-ui-conversation/client";
import type { ChatPresentationPolicy } from "../src/client/presentation-policy.ts";
import type { ChatConversationViewNode } from "../src/client/contract/chat-nodes.ts";
import type { ChatSnapshot, ChatTurnProcessPresentation } from "../src/client/contract/snapshot.ts";
import type { ChatViewSlotProps } from "../src/client/contract/slots.ts";
import type { ChatStoreState } from "../src/client/contract/store.ts";
import type { ProcessGroupData } from "../src/client/contract/process-groups.ts";
import { ChatNodeSeat } from "../src/client/chat/ChatNodeSeat.tsx";
import { ChatGroupSeat } from "../src/client/chat/ChatGroupSeat.tsx";
import { ChatViewport } from "../src/client/chat/use-chat-viewport.ts";
import {
  ESTIMATED_NODE_HEIGHT,
  FIND_LEASE_MAX_DURATION_MS,
  FIND_LEASE_MAX_MOUNTED_ROWS,
  FIND_LEASE_TIMEOUT_MS,
  INITIAL_MOUNT_WEIGHT_BUDGET,
  MIN_PIN_TAIL_ENTRIES,
  PIN_TAIL,
  PIN_TAIL_MAX_WEIGHT,
  VIRTUALIZE_OVERSCAN_MARGIN,
  VIRTUALIZE_THRESHOLD,
  computeFindLeaseWindow,
  computeInitialLandingWindow,
  computeOverscanMargin,
  computeTailStartIndex,
  entryFlowKey,
  flowKeyForAnswerKey,
  resolveRevealTargetFlowKey,
  resolveSelectionFlowRange,
  shouldActivateVirtualization,
  useTranscriptVirtualization,
  type GroupedChatLookup,
  type NavigationPinTarget,
  type TranscriptVirtualization,
} from "../src/client/chat/use-transcript-virtualization.ts";
import { computeNearViewportMarginPx } from "../src/client/chat/near-viewport.ts";
import {
  MessageImage,
  type ImageLoader,
  type MessageImageLabels,
} from "@deepseek-ai/dsh-client-ui-attachment/src/MessageImage.tsx";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

interface MockIOInstance {
  readonly callback: IntersectionObserverCallback;
  readonly options: IntersectionObserverInit | undefined;
  readonly observed: Set<Element>;
  emit: (entries: Array<{ target: Element; isIntersecting: boolean; height?: number }>) => void;
}

function installMockIntersectionObserver(): {
  instances: MockIOInstance[];
  restore: () => void;
} {
  const original = globalThis.IntersectionObserver;
  const instances: MockIOInstance[] = [];

  class MockIntersectionObserver implements IntersectionObserver {
    readonly root: Element | Document | null;
    readonly rootMargin: string;
    readonly thresholds: ReadonlyArray<number> = [0];
    readonly observed = new Set<Element>();
    readonly callback: IntersectionObserverCallback;
    readonly options: IntersectionObserverInit | undefined;

    constructor(callback: IntersectionObserverCallback, options?: IntersectionObserverInit) {
      this.callback = callback;
      this.options = options;
      this.root = options?.root ?? null;
      this.rootMargin = options?.rootMargin ?? "0px";
      instances.push(this);
    }

    observe(target: Element): void {
      this.observed.add(target);
    }

    unobserve(target: Element): void {
      this.observed.delete(target);
    }

    disconnect(): void {
      this.observed.clear();
    }

    takeRecords(): IntersectionObserverEntry[] {
      return [];
    }

    emit(items: Array<{ target: Element; isIntersecting: boolean; height?: number }>): void {
      const entries = items.map((item) => {
        const height = item.height ?? 0;
        const rect = {
          x: 0,
          y: 0,
          top: 0,
          left: 0,
          bottom: height,
          right: 600,
          width: 600,
          height,
          toJSON: () => ({}),
        } as DOMRectReadOnly;
        return {
          target: item.target,
          isIntersecting: item.isIntersecting,
          intersectionRatio: item.isIntersecting ? 1 : 0,
          boundingClientRect: rect,
          intersectionRect: rect,
          rootBounds: null,
          time: Date.now(),
        } as IntersectionObserverEntry;
      });
      this.callback(entries, this);
    }
  }

  globalThis.IntersectionObserver =
    MockIntersectionObserver as unknown as typeof IntersectionObserver;
  return {
    instances,
    restore: () => {
      globalThis.IntersectionObserver = original;
    },
  };
}

function mockRowHeight(element: HTMLElement, height: number): void {
  Object.defineProperty(element, "getBoundingClientRect", {
    configurable: true,
    value: () =>
      ({
        x: 0,
        y: 0,
        top: 0,
        left: 0,
        bottom: height,
        right: 600,
        width: 600,
        height,
        toJSON: () => ({}),
      }) as DOMRect,
  });
}

function makeUserNode(index: number, turn = index + 1): ChatConversationViewNode {
  const key = `node-${index}` as NodeKey;
  return {
    id: key,
    key,
    kind: "user",
    anchorSeq: index + 1,
    location: {
      kind: "turn",
      turn: {
        turn,
        status: "closed",
        data: createSnapshotStore({}),
      },
    },
    data: {
      seq: index + 1,
      content: [{ type: "text", text: `Message ${index}` }],
    },
  } as unknown as ChatConversationViewNode;
}

function makeAssistantProcessNode(
  keyStr: string,
  turn: number,
  seq: number,
  step: number,
): ChatConversationViewNode {
  const key = keyStr as NodeKey;
  return {
    id: key,
    key,
    kind: "assistant-step",
    anchorSeq: seq,
    location: {
      kind: "step",
      turn: {
        turn,
        status: "closed",
        data: createSnapshotStore({}),
      },
    },
    data: {
      step,
      status: "done",
      blocks: [{ kind: "text", text: `Step ${step}` }],
    },
  } as unknown as ChatConversationViewNode;
}

function createFakeSeatEnvironment(
  nodes: ReadonlyMap<string, ChatConversationViewNode>,
  options?: {
    processes?: ReadonlyMap<string, ChatTurnProcessPresentation>;
    groups?: ReadonlyMap<string, GroupSnapshot<ProcessGroupData>>;
    foldCompletedTurns?: boolean;
  },
) {
  const emptyUsers = createSnapshotStore<readonly unknown[]>([]);
  const nodeStore: ChatSnapshot["nodes"] = {
    get: (key: string) => nodes.get(key),
    turnDataSource: () => emptyUsers,
  } as unknown as ChatSnapshot["nodes"];

  const policy: ChatPresentationPolicy = {
    foldCompletedTurns: options?.foldCompletedTurns ?? false,
    stepGrouping: "collapsed",
    liveProcessDetail: false,
  } as unknown as ChatPresentationPolicy;

  const storeState: ChatStoreState = {
    turnProcesses: [],
  } as unknown as ChatStoreState;

  const useChatNode: ChatViewSlotProps["useChatNode"] = ((
    key: string,
    selector?: (node: ChatConversationViewNode | undefined) => unknown,
  ) => {
    const node = nodes.get(key);
    return selector ? selector(node) : node;
  }) as ChatViewSlotProps["useChatNode"];

  const useChatNodeProcess: ChatViewSlotProps["useChatNodeProcess"] = ((
    key: string,
    selector?: (p: ChatTurnProcessPresentation | undefined) => unknown,
  ) => {
    const proc = options?.processes?.get(key);
    return selector ? selector(proc) : proc;
  }) as ChatViewSlotProps["useChatNodeProcess"];

  const useChatGroup: ChatViewSlotProps["useChatGroup"] = ((
    key: string,
    selector?: (g: GroupSnapshot<ProcessGroupData> | undefined) => unknown,
  ) => {
    const group = options?.groups?.get(key);
    return selector ? selector(group) : group;
  }) as ChatViewSlotProps["useChatGroup"];

  const usePresentation: ChatViewSlotProps["usePresentation"] = ((
    selector: (p: ChatPresentationPolicy) => unknown,
  ) => selector(policy)) as ChatViewSlotProps["usePresentation"];

  const useStore: ChatViewSlotProps["useStore"] = ((
    selector: (s: Readonly<ChatStoreState>) => unknown,
  ) => selector(storeState)) as ChatViewSlotProps["useStore"];

  const renderSlot: ChatViewSlotProps["renderSlot"] = ((
    _slot: string,
    owner: { node: ChatConversationViewNode },
  ) =>
    createElement(
      "div",
      { "data-rendered-body": owner.node.key },
      createElement("p", null, `Body of ${owner.node.key}`),
      createElement("button", { type: "button", "data-focus-target": owner.node.key }, "Focus"),
    )) as unknown as ChatViewSlotProps["renderSlot"];

  const seatProps = {
    nodeStore,
    useChatNode,
    useChatNodeProcess,
    useChatGroup,
    usePresentation,
    useStore,
    actions: { setTurnProcessOpen: vi.fn() } as unknown as ChatViewSlotProps["actions"],
    openFile: vi.fn(),
    openSkill: vi.fn(),
    inspectCall: undefined,
    forkAt: vi.fn(),
    loadImage: vi.fn(),
    renderMessageImages: vi.fn(() => null),
    fileMentions: vi.fn(() => undefined),
    renderSlot,
    t: ((key: string) => key) as unknown as ChatViewSlotProps["t"],
  };

  return { nodeStore, seatProps };
}

interface HarnessProps {
  sessionId: string;
  entries: readonly RenderEntry[];
  nodes: ReadonlyMap<string, ChatConversationViewNode>;
  processes?: ReadonlyMap<string, ChatTurnProcessPresentation>;
  groups?: ReadonlyMap<string, GroupSnapshot<ProcessGroupData>>;
  foldCompletedTurns?: boolean;
  editingFlowKey?: string | null;
  revealTargetFlowKey?: string | null;
  savedAnchorFlowKey?: string | null;
  busyTurn?: number | null;
  findLeaseTimeoutMs?: number;
  findLeaseMaxDurationMs?: number;
  findLeaseMaxMountedRows?: number;
  overscanMargin?: string;
  withConversationScroll?: boolean;
  followingTail?: boolean;
  onTailScrollClamp?: () => void;
  onScrollCompensated?: (delta: number) => void;
  onHandle?: (handle: TranscriptVirtualization) => void;
}

function VirtualizedTranscriptHarness({
  sessionId,
  entries,
  nodes,
  processes,
  groups,
  foldCompletedTurns,
  editingFlowKey = null,
  revealTargetFlowKey = null,
  savedAnchorFlowKey = null,
  busyTurn = null,
  findLeaseTimeoutMs,
  findLeaseMaxDurationMs,
  findLeaseMaxMountedRows,
  overscanMargin,
  withConversationScroll = true,
  followingTail = false,
  onTailScrollClamp,
  onScrollCompensated,
  onHandle,
}: HarnessProps) {
  const listRef = useRef<HTMLDivElement>(null);
  const columnRef = useRef<HTMLDivElement>(null);
  const { nodeStore, seatProps } = createFakeSeatEnvironment(nodes, {
    processes,
    groups,
    foldCompletedTurns,
  });
  const groupedView: GroupedChatLookup | undefined =
    groups === undefined
      ? undefined
      : {
          groupSource: (key) => ({
            getSnapshot: () => groups.get(key),
          }),
        };

  const virtualization = useTranscriptVirtualization({
    sessionId,
    entries,
    nodeStore,
    groupedView,
    listRef,
    columnRef,
    followingTail,
    editingFlowKey,
    revealTargetFlowKey,
    savedAnchorFlowKey,
    busyTurn,
    findLeaseTimeoutMs,
    findLeaseMaxDurationMs,
    findLeaseMaxMountedRows,
    overscanMargin,
    onTailScrollClamp,
    onScrollCompensated,
  });
  onHandle?.(virtualization);

  const registerRow = virtualization.active ? virtualization.registerRow : undefined;

  return createElement(
    "div",
    withConversationScroll ? { "data-conversation-scroll": "" } : null,
    createElement(
      "div",
      followingTail ? { "data-chat-following-tail": "" } : null,
      createElement(
        "div",
        { ref: listRef },
        createElement(
          "div",
          { ref: columnRef, "data-chat-flow": "" },
          entries.map((entry, index) => {
            const flowKey = entryFlowKey(entry);
            const mounted = virtualization.isMounted(index, flowKey);
            const placeholderHeight = mounted
              ? undefined
              : virtualization.placeholderHeight(flowKey, entry.kind);
            if (entry.kind === "group") {
              return createElement(ChatGroupSeat, {
                ...seatProps,
                key: `group:${entry.key}`,
                groupKey: entry.key,
                mounted,
                placeholderHeight,
                registerRow,
              });
            }
            return createElement(ChatNodeSeat, {
              ...seatProps,
              key: `node:${entry.key}:${entry.groupPart ?? ""}`,
              nodeKey: entry.key,
              groupPart: entry.groupPart,
              mounted,
              placeholderHeight,
              registerRow,
            });
          }),
        ),
      ),
    ),
  );
}

function buildEntries(count: number): {
  entries: RenderEntry[];
  nodes: Map<string, ChatConversationViewNode>;
} {
  const entries: RenderEntry[] = [];
  const nodes = new Map<string, ChatConversationViewNode>();
  for (let i = 0; i < count; i += 1) {
    const node = makeUserNode(i, i + 1);
    nodes.set(node.key, node);
    entries.push({ kind: "node", key: node.key as NodeKey });
  }
  return { entries, nodes };
}

function findVirtualizationIO(instances: MockIOInstance[]): MockIOInstance | undefined {
  const nearDefaultMargin = `${computeNearViewportMarginPx(0)}px 0px`;
  return instances.findLast(
    (instance) =>
      instance.options?.rootMargin?.endsWith("px 0px") &&
      instance.options.rootMargin !== nearDefaultMargin &&
      instance.options.rootMargin !== "600px 0px",
  );
}

describe("transcript row-shell content virtualization and find lease", () => {
  let container: HTMLDivElement;
  let root: Root;
  let mockIO: ReturnType<typeof installMockIntersectionObserver>;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    mockIO = installMockIntersectionObserver();
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    mockIO.restore();
    window.getSelection()?.removeAllRanges();
    vi.useRealTimers();
  });

  it("mounts all entries without virtualization when entries.length <= VIRTUALIZE_THRESHOLD", async () => {
    const { entries, nodes } = buildEntries(VIRTUALIZE_THRESHOLD);
    let handle: TranscriptVirtualization | undefined;

    await act(async () => {
      root.render(
        createElement(VirtualizedTranscriptHarness, {
          sessionId: "s-short",
          entries,
          nodes,
          onHandle: (h) => {
            handle = h;
          },
        }),
      );
    });

    expect(handle?.active).toBe(false);
    expect(findVirtualizationIO(mockIO.instances)).toBeUndefined();
    expect(container.querySelectorAll("[data-rendered-body]")).toHaveLength(VIRTUALIZE_THRESHOLD);
    expect(container.querySelectorAll("[data-chat-virtualized]")).toHaveLength(0);
  });

  it("unmounts offscreen rows above threshold while keeping outer shells, measured heights, and zero-height hidden members", async () => {
    const total = VIRTUALIZE_THRESHOLD + 12; // 60 entries
    const { entries, nodes } = buildEntries(total);

    // Replace index 2 with a folded (hidden) turn-process member and index 3 with a folded (hidden) process group.
    const hiddenMemberKey = "node-hidden-member" as NodeKey;
    const hiddenMemberNode = makeAssistantProcessNode(hiddenMemberKey, 2, 100, 1);
    nodes.set(hiddenMemberKey, hiddenMemberNode);
    entries[2] = { kind: "node", key: hiddenMemberKey };

    const hiddenGroupMemberKey = "node-group-member" as NodeKey;
    const hiddenGroupMember = makeAssistantProcessNode(hiddenGroupMemberKey, 3, 200, 1);
    nodes.set(hiddenGroupMemberKey, hiddenGroupMember);

    const hiddenGroupKey = "group-hidden" as GroupKey;
    const visibleGroupMemberKey = "node-visible-group-member" as NodeKey;
    const visibleGroupMember = makeAssistantProcessNode(visibleGroupMemberKey, 4, 300, 1);
    nodes.set(visibleGroupMemberKey, visibleGroupMember);
    const visibleGroupKey = "group-visible" as GroupKey;

    entries[3] = { kind: "group", key: hiddenGroupKey };
    entries[4] = { kind: "group", key: visibleGroupKey };

    const processes = new Map<string, ChatTurnProcessPresentation>([
      [
        hiddenMemberKey,
        {
          turn: 2,
          turnStarted: true,
          turnClosed: true,
          hasExternalProcess: true,
          hasInterleavedInput: false,
          compactAnswer: false,
          spec: { turn: 2, answerStep: 2, processStartSeq: 1, inlineReasoning: false },
        },
      ],
      [
        hiddenGroupMemberKey,
        {
          turn: 3,
          turnStarted: true,
          turnClosed: true,
          hasExternalProcess: true,
          hasInterleavedInput: false,
          compactAnswer: false,
          spec: { turn: 3, answerStep: 2, processStartSeq: 1, inlineReasoning: false },
        },
      ],
    ]);

    const groups = new Map<string, GroupSnapshot<ProcessGroupData>>([
      [
        hiddenGroupKey,
        {
          key: hiddenGroupKey,
          members: [{ kind: "node", key: hiddenGroupMemberKey }],
          data: { turn: 3, closed: true, summary: { counts: [] } },
        },
      ],
      [
        visibleGroupKey,
        {
          key: visibleGroupKey,
          members: [{ kind: "node", key: visibleGroupMemberKey }],
          data: { turn: 4, closed: true, summary: { counts: [] } },
        },
      ],
    ]);

    await act(async () => {
      root.render(
        createElement(VirtualizedTranscriptHarness, {
          sessionId: "s-long",
          entries,
          nodes,
          processes,
          groups,
          foldCompletedTurns: true,
        }),
      );
    });

    const io = findVirtualizationIO(mockIO.instances);
    expect(io).toBeDefined();
    expect(io?.options?.rootMargin).toBe(VIRTUALIZE_OVERSCAN_MARGIN);

    // Before the first IO callback settles, rows stay mounted (no white flash) while shells register.
    const row0 = container.querySelector<HTMLElement>('[data-chat-flow-key="node-0"]')!;
    const hiddenMemberRow = container.querySelector<HTMLElement>(
      `[data-chat-flow-key="${hiddenMemberKey}"]`,
    )!;
    const hiddenGroupRow = container.querySelector<HTMLElement>(
      `[data-chat-flow-key="${hiddenGroupKey}"]`,
    )!;
    const visibleGroupRow = container.querySelector<HTMLElement>(
      `[data-chat-flow-key="${visibleGroupKey}"]`,
    )!;

    expect(row0.querySelector('[data-rendered-body="node-0"]')).not.toBeNull();
    expect(io?.observed.has(row0)).toBe(true);

    // First IO callback settles virtualization and unmounts offscreen rows.
    await act(async () => {
      io!.emit([{ target: row0, isIntersecting: false }]);
    });

    expect(row0).not.toBeNull();
    expect(row0.dataset.chatAnchorKey).toBe("node-0");
    expect(row0.dataset.chatTurn).toBe("1");
    expect(row0.querySelector("[data-rendered-body]")).toBeNull();
    expect(row0.style.minHeight).toBe(`${ESTIMATED_NODE_HEIGHT}px`);
    expect(row0.hasAttribute("data-chat-virtualized")).toBe(true);

    // Folded hidden member and folded hidden group stay hidden with NO blank placeholder height!
    expect(hiddenMemberRow.getAttribute("hidden")).toBe("until-found");
    expect(hiddenMemberRow.style.minHeight).toBe("");
    expect(hiddenMemberRow.hasAttribute("data-chat-virtualized")).toBe(false);

    expect(hiddenGroupRow.getAttribute("hidden")).toBe("until-found");
    expect(hiddenGroupRow.style.minHeight).toBe("");
    expect(hiddenGroupRow.hasAttribute("data-chat-virtualized")).toBe(false);

    // Bring row 0 and visibleGroupRow into viewport: content mounts (including nested group members).
    await act(async () => {
      io!.emit([
        { target: row0, isIntersecting: true },
        { target: visibleGroupRow, isIntersecting: true },
      ]);
    });
    expect(row0.querySelector('[data-rendered-body="node-0"]')).not.toBeNull();
    expect(row0.style.minHeight).toBe("");
    expect(
      visibleGroupRow.querySelector(`[data-rendered-body="${visibleGroupMemberKey}"]`),
    ).not.toBeNull();

    // Scroll row 0 out of viewport with measured height 216px: content unmounts and shell keeps 216px min-height.
    mockRowHeight(row0, 216);
    await act(async () => {
      io!.emit([{ target: row0, isIntersecting: false, height: 216 }]);
    });
    expect(row0.querySelector("[data-rendered-body]")).toBeNull();
    expect(row0.style.minHeight).toBe("216px");
    expect(row0.hasAttribute("data-chat-virtualized")).toBe(true);
  });

  it("pins tail entries, cross-row selections, focused rows, editing rows, and jump targets offscreen", async () => {
    const total = 60;
    const { entries, nodes } = buildEntries(total);
    let handle!: TranscriptVirtualization;

    await act(async () => {
      root.render(
        createElement(VirtualizedTranscriptHarness, {
          sessionId: "s-pins",
          entries,
          nodes,
          editingFlowKey: "node-12",
          revealTargetFlowKey: flowKeyForAnswerKey(JSON.stringify(["node-18", "response"])),
          onHandle: (h) => {
            handle = h;
          },
        }),
      );
    });

    const io = findVirtualizationIO(mockIO.instances)!;

    // 1. Tail PIN_TAIL (indices 50..59) stay mounted even when IO reports non-intersecting.
    const tailElements = Array.from({ length: PIN_TAIL }, (_, offset) => {
      const idx = total - PIN_TAIL + offset;
      return container.querySelector<HTMLElement>(`[data-chat-flow-key="node-${idx}"]`)!;
    });
    await act(async () => {
      io.emit(tailElements.map((target) => ({ target, isIntersecting: false, height: 100 })));
    });
    for (const el of tailElements) {
      expect(el.querySelector("[data-rendered-body]")).not.toBeNull();
    }

    // 2. Editing row (node-12) and viewRequest reveal target (node-18) stay mounted offscreen.
    expect(
      container.querySelector('[data-chat-flow-key="node-12"] [data-rendered-body="node-12"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('[data-chat-flow-key="node-18"] [data-rendered-body="node-18"]'),
    ).not.toBeNull();

    // 3. Explicit Turn navigation target pins the target row offscreen.
    expect(
      container.querySelector('[data-chat-flow-key="node-25"] [data-rendered-body]'),
    ).toBeNull();
    const target: NavigationPinTarget = { turn: 26, anchorKey: "node-25" };
    await act(async () => {
      handle.pinNavigationTarget(target);
    });
    expect(
      container.querySelector('[data-chat-flow-key="node-25"] [data-rendered-body="node-25"]'),
    ).not.toBeNull();

    // 4. Cross-row selection spanning rows 5..8 pins start, end, and every row in between.
    const row5 = container.querySelector<HTMLElement>('[data-chat-flow-key="node-5"]')!;
    const row6 = container.querySelector<HTMLElement>('[data-chat-flow-key="node-6"]')!;
    const row7 = container.querySelector<HTMLElement>('[data-chat-flow-key="node-7"]')!;
    const row8 = container.querySelector<HTMLElement>('[data-chat-flow-key="node-8"]')!;
    await act(async () => {
      io.emit([
        { target: row5, isIntersecting: true },
        { target: row6, isIntersecting: true },
        { target: row7, isIntersecting: true },
        { target: row8, isIntersecting: true },
      ]);
    });
    const startText = row5.querySelector("p")!.firstChild!;
    const endText = row8.querySelector("p")!.firstChild!;
    const range = document.createRange();
    range.setStart(startText, 0);
    range.setEnd(endText, endText.textContent!.length);
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
    await act(async () => {
      document.dispatchEvent(new Event("selectionchange"));
    });

    // Scroll rows 5..8 out of viewport: all four must remain mounted to keep selection intact.
    mockRowHeight(row6, 150);
    await act(async () => {
      io.emit([
        { target: row5, isIntersecting: false, height: 140 },
        { target: row6, isIntersecting: false, height: 150 },
        { target: row7, isIntersecting: false, height: 160 },
        { target: row8, isIntersecting: false, height: 170 },
      ]);
    });
    expect(row5.querySelector('[data-rendered-body="node-5"]')).not.toBeNull();
    expect(row6.querySelector('[data-rendered-body="node-6"]')).not.toBeNull();
    expect(row7.querySelector('[data-rendered-body="node-7"]')).not.toBeNull();
    expect(row8.querySelector('[data-rendered-body="node-8"]')).not.toBeNull();

    // Clearing selection unmounts offscreen rows 5..8 while retaining their measured heights.
    selection.removeAllRanges();
    await act(async () => {
      document.dispatchEvent(new Event("selectionchange"));
    });
    expect(row6.querySelector("[data-rendered-body]")).toBeNull();
    expect(row6.style.minHeight).toBe("150px");

    // 5. Focused element inside row 2 pins row 2 while offscreen, then releases on focusout.
    const row2 = container.querySelector<HTMLElement>('[data-chat-flow-key="node-2"]')!;
    await act(async () => {
      io.emit([{ target: row2, isIntersecting: true }]);
    });
    const focusButton = row2.querySelector<HTMLButtonElement>('[data-focus-target="node-2"]')!;
    await act(async () => {
      focusButton.focus();
      focusButton.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
    });
    mockRowHeight(row2, 132);
    await act(async () => {
      io.emit([{ target: row2, isIntersecting: false, height: 132 }]);
    });
    expect(row2.querySelector('[data-rendered-body="node-2"]')).not.toBeNull();

    const outsideButton = document.createElement("button");
    document.body.appendChild(outsideButton);
    try {
      await act(async () => {
        focusButton.dispatchEvent(
          new FocusEvent("focusout", { bubbles: true, relatedTarget: outsideButton }),
        );
      });
      expect(row2.querySelector("[data-rendered-body]")).toBeNull();
      expect(row2.style.minHeight).toBe("132px");
    } finally {
      outsideButton.remove();
    }
  });

  it("activates full-mount lease on Cmd+F / Ctrl+F without preventDefault and releases on Escape, timeout, or session switch", async () => {
    vi.useFakeTimers();
    const total = 56;
    const { entries, nodes } = buildEntries(total);
    let handle!: TranscriptVirtualization;

    await act(async () => {
      root.render(
        createElement(VirtualizedTranscriptHarness, {
          sessionId: "s-find-1",
          entries,
          nodes,
          onHandle: (h) => {
            handle = h;
          },
        }),
      );
    });

    const io = findVirtualizationIO(mockIO.instances)!;
    // Before first IO callback settles, only the bounded initial landing window + tail are mounted.
    expect(container.querySelectorAll("[data-rendered-body]")).toHaveLength(
      INITIAL_MOUNT_WEIGHT_BUDGET + PIN_TAIL,
    );
    await act(async () => {
      io.emit([
        {
          target: container.querySelector<HTMLElement>('[data-chat-flow-key="node-0"]')!,
          isIntersecting: false,
        },
      ]);
    });

    // After first IO callback, only tail 10 entries are mounted.
    expect(container.querySelectorAll("[data-rendered-body]")).toHaveLength(PIN_TAIL);
    expect(handle.findLeaseActive).toBe(false);

    // Cmd+F activates lease immediately and MUST NOT prevent default native find.
    const cmdF = new KeyboardEvent("keydown", {
      key: "f",
      metaKey: true,
      bubbles: true,
      cancelable: true,
    });
    await act(async () => {
      window.dispatchEvent(cmdF);
    });
    expect(cmdF.defaultPrevented).toBe(false);
    expect(handle.findLeaseActive).toBe(true);
    expect(container.querySelectorAll("[data-rendered-body]")).toHaveLength(total);

    // Measure one offscreen row before lease releases.
    const row3 = container.querySelector<HTMLElement>('[data-chat-flow-key="node-3"]')!;
    mockRowHeight(row3, 192);

    // Escape releases the lease immediately (without preventDefault) and restores virtualization.
    const esc = new KeyboardEvent("keydown", {
      key: "Escape",
      bubbles: true,
      cancelable: true,
    });
    await act(async () => {
      window.dispatchEvent(esc);
    });
    expect(esc.defaultPrevented).toBe(false);
    expect(handle.findLeaseActive).toBe(false);
    expect(container.querySelectorAll("[data-rendered-body]")).toHaveLength(PIN_TAIL);
    expect(row3.style.minHeight).toBe("192px");

    // Ctrl+F activates lease again; activity extends timeout; idle timeout releases lease.
    const ctrlF = new KeyboardEvent("keydown", {
      key: "F",
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
    });
    await act(async () => {
      window.dispatchEvent(ctrlF);
    });
    expect(ctrlF.defaultPrevented).toBe(false);
    expect(handle.findLeaseActive).toBe(true);
    expect(container.querySelectorAll("[data-rendered-body]")).toHaveLength(total);

    // Activity on find-navigation keys (e.g. non-editable Enter, Cmd+G, F3) extends the idle timer.
    await act(async () => {
      vi.advanceTimersByTime(FIND_LEASE_TIMEOUT_MS - 5_000);
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      vi.advanceTimersByTime(FIND_LEASE_TIMEOUT_MS - 5_000);
    });
    expect(handle.findLeaseActive).toBe(true);

    // Ordinary non-find keystrokes must NOT indefinitely extend the lease.
    await act(async () => {
      vi.advanceTimersByTime(Math.floor(FIND_LEASE_TIMEOUT_MS / 2));
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "a", bubbles: true }));
      vi.advanceTimersByTime(Math.ceil(FIND_LEASE_TIMEOUT_MS / 2) + 1_000);
    });
    expect(handle.findLeaseActive).toBe(false);
    expect(container.querySelectorAll("[data-rendered-body]")).toHaveLength(PIN_TAIL);

    // Focusing an editable composer input immediately releases an active find lease.
    await act(async () => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", { key: "f", metaKey: true, bubbles: true }),
      );
    });
    expect(handle.findLeaseActive).toBe(true);
    const composer = document.createElement("textarea");
    document.body.appendChild(composer);
    try {
      await act(async () => {
        composer.focus();
        composer.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
      });
      expect(handle.findLeaseActive).toBe(false);
      expect(container.querySelectorAll("[data-rendered-body]")).toHaveLength(PIN_TAIL);
    } finally {
      composer.remove();
    }

    // Switching sessionId resets lease and cached measured heights.
    await act(async () => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", { key: "f", metaKey: true, bubbles: true }),
      );
    });
    expect(handle.findLeaseActive).toBe(true);

    // Reset the reused DOM stub's live height so only a leaked heightsRef cache could return 192px.
    mockRowHeight(row3, 0);

    await act(async () => {
      root.render(
        createElement(VirtualizedTranscriptHarness, {
          sessionId: "s-find-2",
          entries,
          nodes,
          onHandle: (h) => {
            handle = h;
          },
        }),
      );
    });
    expect(handle.findLeaseActive).toBe(false);
    // Session switch resets ioSettled so the new session mounts only its bounded landing window until IO settles.
    expect(container.querySelectorAll("[data-rendered-body]")).toHaveLength(
      INITIAL_MOUNT_WEIGHT_BUDGET + PIN_TAIL,
    );
    const nextIo = findVirtualizationIO(mockIO.instances)!;
    const nextSessionRow3 = container.querySelector<HTMLElement>('[data-chat-flow-key="node-3"]')!;
    await act(async () => {
      nextIo.emit([{ target: nextSessionRow3, isIntersecting: false }]);
    });
    expect(container.querySelectorAll("[data-rendered-body]")).toHaveLength(PIN_TAIL);
    expect(nextSessionRow3.style.minHeight).toBe(`${ESTIMATED_NODE_HEIGHT}px`);
  });

  it("renews native-find lease on passive scroll and non-collapsed selectionchange up to the hard cap, and resets when disabled", async () => {
    vi.useFakeTimers();
    const total = 56;
    const { entries, nodes } = buildEntries(total);
    let handle!: TranscriptVirtualization;

    await act(async () => {
      root.render(
        createElement(VirtualizedTranscriptHarness, {
          sessionId: "s-find-renew",
          entries,
          nodes,
          findLeaseMaxDurationMs: 35_000,
          onHandle: (h) => {
            handle = h;
          },
        }),
      );
    });
    const io = findVirtualizationIO(mockIO.instances)!;
    await act(async () => {
      io.emit([
        {
          target: container.querySelector<HTMLElement>('[data-chat-flow-key="node-0"]')!,
          isIntersecting: false,
        },
      ]);
    });
    expect(container.querySelectorAll("[data-rendered-body]")).toHaveLength(PIN_TAIL);

    await act(async () => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", { key: "f", metaKey: true, bubbles: true }),
      );
    });
    expect(handle.findLeaseActive).toBe(true);

    // Passive scroll on the scrollport extends the idle window.
    const scroller = container.querySelector<HTMLElement>("[data-conversation-scroll]")!;
    await act(async () => {
      vi.advanceTimersByTime(12_000);
      scroller.dispatchEvent(new Event("scroll"));
      vi.advanceTimersByTime(10_000);
    });
    expect(handle.findLeaseActive).toBe(true);

    // Non-collapsed selectionchange renews; collapsed selectionchange does not.
    const row0Text = container.querySelector('[data-chat-flow-key="node-0"] p')!.firstChild!;
    const range = document.createRange();
    range.setStart(row0Text, 0);
    range.setEnd(row0Text, 4);
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
    await act(async () => {
      vi.advanceTimersByTime(8_000);
      document.dispatchEvent(new Event("selectionchange"));
      vi.advanceTimersByTime(3_000);
    });
    expect(handle.findLeaseActive).toBe(true);

    // Hard duration ceiling (35s from Cmd+F; 33s elapsed so far) terminates sliding renewals.
    await act(async () => {
      vi.advanceTimersByTime(3_000);
    });
    expect(handle.findLeaseActive).toBe(false);
    expect(FIND_LEASE_TIMEOUT_MS).toBe(15_000);
    expect(FIND_LEASE_MAX_DURATION_MS).toBe(60_000);
    expect(FIND_LEASE_MAX_MOUNTED_ROWS).toBe(160);
    selection.removeAllRanges();

    // Dropping below VIRTUALIZE_THRESHOLD while find lease is active resets findLeaseState.
    await act(async () => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", { key: "f", metaKey: true, bubbles: true }),
      );
    });
    expect(handle.findLeaseActive).toBe(true);

    const short = buildEntries(20);
    await act(async () => {
      root.render(
        createElement(VirtualizedTranscriptHarness, {
          sessionId: "s-find-renew",
          entries: short.entries,
          nodes: short.nodes,
          onHandle: (h) => {
            handle = h;
          },
        }),
      );
    });
    expect(handle.active).toBe(false);
    expect(handle.findLeaseActive).toBe(false);

    // Crossing the threshold again starts clean without a stuck lease and stays mounted until first IO.
    await act(async () => {
      root.render(
        createElement(VirtualizedTranscriptHarness, {
          sessionId: "s-find-renew",
          entries,
          nodes,
          onHandle: (h) => {
            handle = h;
          },
        }),
      );
    });
    expect(handle.active).toBe(true);
    expect(handle.findLeaseActive).toBe(false);
    expect(container.querySelectorAll("[data-rendered-body]")).toHaveLength(
      INITIAL_MOUNT_WEIGHT_BUDGET + PIN_TAIL,
    );
  });

  it("handles Cmd+A (selectNode(column)) and downward selection past column bottom without clamping to row 0", () => {
    const outer = document.createElement("div");
    const before = document.createElement("div");
    before.textContent = "before";
    const column = document.createElement("div");
    const after = document.createElement("div");
    after.textContent = "after";
    outer.append(before, column, after);
    document.body.append(outer);

    try {
      const flowKeys: string[] = [];
      const flowKeyToIndex = new Map<string, number>();
      for (let i = 0; i < 6; i += 1) {
        const key = `node-${i}`;
        const row = document.createElement("div");
        row.setAttribute("data-chat-flow-key", key);
        row.textContent = `Row ${i}`;
        column.append(row);
        flowKeys.push(key);
        flowKeyToIndex.set(key, i);
      }

      const selection = window.getSelection()!;

      // 1. Cmd+A / selectNode(column) selects all rows 0..5.
      const selectAll = document.createRange();
      selectAll.selectNode(column);
      selection.removeAllRanges();
      selection.addRange(selectAll);
      expect(resolveSelectionFlowRange(selection, column, flowKeys, flowKeyToIndex)).toEqual({
        startKey: "node-0",
        endKey: "node-5",
      });

      // 2. Dragging from row 3 past bottom into ancestor `outer` (after column) clamps end to row 5, NOT 0.
      const dragPastBottom = document.createRange();
      dragPastBottom.setStart(column.children[3]!.firstChild!, 0);
      dragPastBottom.setEnd(outer, 3);
      selection.removeAllRanges();
      selection.addRange(dragPastBottom);
      expect(resolveSelectionFlowRange(selection, column, flowKeys, flowKeyToIndex)).toEqual({
        startKey: "node-3",
        endKey: "node-5",
      });

      // 3. Dragging from ancestor `outer` offset 0 into row 2 clamps start to row 0.
      const dragFromTop = document.createRange();
      dragFromTop.setStart(outer, 0);
      dragFromTop.setEnd(column.children[2]!.firstChild!, 3);
      selection.removeAllRanges();
      selection.addRange(dragFromTop);
      expect(resolveSelectionFlowRange(selection, column, flowKeys, flowKeyToIndex)).toEqual({
        startKey: "node-0",
        endKey: "node-2",
      });

      // 4. Selection entirely outside column returns null.
      const outsideOnly = document.createRange();
      outsideOnly.selectNodeContents(after);
      selection.removeAllRanges();
      selection.addRange(outsideOnly);
      expect(resolveSelectionFlowRange(selection, column, flowKeys, flowKeyToIndex)).toBeNull();
    } finally {
      outer.remove();
    }
  });

  it("avoids O(N) reflow on scroll, preserves RO heights over stale IO callbacks, and computes pixel overscan from root height", async () => {
    const originalRO = globalThis.ResizeObserver;
    const roRecords: Array<{
      callback: ResizeObserverCallback;
      observed: Set<Element>;
    }> = [];
    class MockResizeObserver implements ResizeObserver {
      readonly observed = new Set<Element>();
      readonly callback: ResizeObserverCallback;
      constructor(callback: ResizeObserverCallback) {
        this.callback = callback;
        roRecords.push({ callback, observed: this.observed });
      }
      observe(target: Element): void {
        this.observed.add(target);
      }
      unobserve(target: Element): void {
        this.observed.delete(target);
      }
      disconnect(): void {
        this.observed.clear();
      }
    }
    globalThis.ResizeObserver = MockResizeObserver as unknown as typeof ResizeObserver;

    try {
      const total = 55;
      const { entries, nodes } = buildEntries(total);
      let handle!: TranscriptVirtualization;

      await act(async () => {
        root.render(
          createElement(VirtualizedTranscriptHarness, {
            sessionId: "s-perf",
            entries,
            nodes,
            onHandle: (h) => {
              handle = h;
            },
          }),
        );
      });

      // Verify pixel overscan helper and explicit overscanMargin override.
      expect(computeOverscanMargin(600)).toBe("960px 0px");
      const scroller = container.querySelector<HTMLElement>("[data-conversation-scroll]")!;
      const rootRo = roRecords.find((r) => r.observed.has(scroller));
      expect(rootRo).toBeDefined();
      await act(async () => {
        rootRo!.callback(
          [{ target: scroller, contentRect: { height: 600 } } as unknown as ResizeObserverEntry],
          {} as ResizeObserver,
        );
      });
      const resizedIo = findVirtualizationIO(mockIO.instances)!;
      expect(resizedIo.options?.rootMargin).toBe("960px 0px");

      // Settle IO with row 5 visible and row 0 offscreen.
      const row0 = container.querySelector<HTMLElement>('[data-chat-flow-key="node-0"]')!;
      const row5 = container.querySelector<HTMLElement>('[data-chat-flow-key="node-5"]')!;
      const row6 = container.querySelector<HTMLElement>('[data-chat-flow-key="node-6"]')!;
      await act(async () => {
        resizedIo.emit([
          { target: row0, isIntersecting: false },
          { target: row5, isIntersecting: true },
        ]);
      });

      // Record RO height 320px for row5, then emit stale offscreen IO height 180px: RO value must win.
      const rowRo = roRecords.find((r) => r.observed.has(row5));
      expect(rowRo).toBeDefined();
      await act(async () => {
        rowRo!.callback(
          [
            {
              target: row5,
              borderBoxSize: [{ blockSize: 320 }],
              contentRect: { height: 320 },
            } as unknown as ResizeObserverEntry,
          ],
          {} as ResizeObserver,
        );
      });
      await act(async () => {
        resizedIo.emit([{ target: row5, isIntersecting: false, height: 180 }]);
      });
      expect(row5.style.minHeight).toBe("320px");

      // While virtualizing, mounting a new row (row6) must NOT re-measure already-observed mounted rows (tail).
      const tailRow = container.querySelector<HTMLElement>('[data-chat-flow-key="node-54"]')!;
      const rectSpy = vi.fn(() => ({ height: 90, top: 0, bottom: 90 }) as DOMRect);
      Object.defineProperty(tailRow, "getBoundingClientRect", {
        configurable: true,
        value: rectSpy,
      });
      await act(async () => {
        rowRo!.callback(
          [
            {
              target: tailRow,
              borderBoxSize: [{ blockSize: 90 }],
              contentRect: { height: 90 },
            } as unknown as ResizeObserverEntry,
          ],
          {} as ResizeObserver,
        );
      });
      rectSpy.mockClear();
      await act(async () => {
        resizedIo.emit([{ target: row6, isIntersecting: true }]);
      });
      expect(rectSpy).not.toHaveBeenCalled();

      // While !virtualizing (findLeaseActive), IO visibleKeys churn keeps isMounted identity stable.
      await act(async () => {
        window.dispatchEvent(
          new KeyboardEvent("keydown", { key: "f", metaKey: true, bubbles: true }),
        );
      });
      const stableIsMounted = handle.isMounted;
      await act(async () => {
        resizedIo.emit([{ target: row0, isIntersecting: true }]);
      });
      expect(handle.isMounted).toBe(stableIsMounted);

      // Explicit overscanMargin always takes precedence over root height.
      await act(async () => {
        root.render(
          createElement(VirtualizedTranscriptHarness, {
            sessionId: "s-perf",
            entries,
            nodes,
            overscanMargin: "500px 0px",
          }),
        );
      });
      expect(findVirtualizationIO(mockIO.instances)?.options?.rootMargin).toBe("500px 0px");
    } finally {
      globalThis.ResizeObserver = originalRO;
    }
  });

  it("compensates scrollTop when above-viewport rows expand on engines without overflow-anchor, without disturbing tail-follow", async () => {
    const total = 56;
    const { entries, nodes } = buildEntries(total);
    const onScrollCompensated = vi.fn();

    await act(async () => {
      root.render(
        createElement(VirtualizedTranscriptHarness, {
          sessionId: "s-anchor-comp",
          entries,
          nodes,
          onScrollCompensated,
        }),
      );
    });

    const io = findVirtualizationIO(mockIO.instances)!;
    const scroller = container.querySelector<HTMLElement>("[data-conversation-scroll]")!;
    const row2 = container.querySelector<HTMLElement>('[data-chat-flow-key="node-2"]')!;
    const row10 = container.querySelector<HTMLElement>('[data-chat-flow-key="node-10"]')!;

    // Settle IO with row10 in viewport and row2 offscreen above.
    await act(async () => {
      io.emit([{ target: row10, isIntersecting: true }]);
    });
    expect(row2.querySelector("[data-rendered-body]")).toBeNull();
    expect(row10.querySelector("[data-rendered-body]")).not.toBeNull();

    // Configure scroller away from bottom: scrollHeight=5000, clientHeight=600, scrollTop=1000.
    Object.defineProperty(scroller, "scrollHeight", { configurable: true, value: 5000 });
    Object.defineProperty(scroller, "clientHeight", { configurable: true, value: 600 });
    let scrollTopValue = 1000;
    Object.defineProperty(scroller, "scrollTop", {
      configurable: true,
      get: () => scrollTopValue,
      set: (value: number) => {
        scrollTopValue = value;
      },
    });
    Object.defineProperty(scroller, "getBoundingClientRect", {
      configurable: true,
      value: () =>
        ({ top: 0, bottom: 600, height: 600, left: 0, right: 600, width: 600 }) as DOMRect,
    });
    // Row 2 sits above viewport (top = -200); when it mounts, row 10 shifts from top=40 -> top=240 (+200px).
    Object.defineProperty(row2, "getBoundingClientRect", {
      configurable: true,
      value: () =>
        ({ top: -200, bottom: -120, height: 80, left: 0, right: 600, width: 600 }) as DOMRect,
    });
    Object.defineProperty(row10, "getBoundingClientRect", {
      configurable: true,
      value: () => {
        const expanded = row2.querySelector("[data-rendered-body]") !== null;
        const top = expanded ? 240 : 40;
        return { top, bottom: top + 100, height: 100, left: 0, right: 600, width: 600 } as DOMRect;
      },
    });

    await act(async () => {
      io.emit([{ target: row2, isIntersecting: true }]);
    });
    expect(row2.querySelector("[data-rendered-body]")).not.toBeNull();
    expect(scrollTopValue).toBe(1200);
    expect(onScrollCompensated).toHaveBeenCalledTimes(1);
    expect(onScrollCompensated).toHaveBeenCalledWith(200);
  });

  it("exempts [data-chat-virtualized] row shells from ChatViewport :empty checks during paging and fallback capture", () => {
    const scroller = document.createElement("div");
    scroller.setAttribute("data-conversation-scroll", "");
    const list = document.createElement("div");
    const column = document.createElement("div");
    scroller.append(list);
    list.append(column);
    document.body.append(scroller);

    try {
      const emptyNonVirtualized = document.createElement("div");
      emptyNonVirtualized.setAttribute("data-chat-flow-key", "empty-hidden");
      emptyNonVirtualized.setAttribute("data-chat-anchor-key", "empty-hidden");
      emptyNonVirtualized.setAttribute("data-chat-paging-anchor", "");

      const virtualizedShell = document.createElement("div");
      virtualizedShell.setAttribute("data-chat-flow-key", "node-0");
      virtualizedShell.setAttribute("data-chat-anchor-key", "node-0");
      virtualizedShell.setAttribute("data-chat-paging-anchor", "");
      virtualizedShell.setAttribute("data-chat-virtualized", "");
      virtualizedShell.style.minHeight = "120px";

      column.append(emptyNonVirtualized, virtualizedShell);

      Object.defineProperty(scroller, "clientHeight", { configurable: true, value: 400 });
      Object.defineProperty(scroller, "scrollHeight", { configurable: true, value: 1200 });
      Object.defineProperty(scroller, "scrollTop", {
        configurable: true,
        writable: true,
        value: 200,
      });
      Object.defineProperty(scroller, "getBoundingClientRect", {
        configurable: true,
        value: () =>
          ({ top: 0, bottom: 400, left: 0, right: 600, width: 600, height: 400 }) as DOMRect,
      });
      Object.defineProperty(virtualizedShell, "getBoundingClientRect", {
        configurable: true,
        value: () =>
          ({ top: 50, bottom: 170, left: 0, right: 600, width: 600, height: 120 }) as DOMRect,
      });

      const viewport = new ChatViewport();
      viewport.attach(list, column);
      try {
        // Fallback capturePosition skips ordinary :empty rows but keeps [data-chat-virtualized] shells.
        const captured = viewport.capturePosition();
        expect(captured?.anchorKey).toBe("node-0");

        // beginPaging selects the virtualized paging anchor and preserve() does not abort on it.
        viewport.beginPaging();
        expect(viewport.preserving).toBe(true);
        Object.defineProperty(virtualizedShell, "getBoundingClientRect", {
          configurable: true,
          value: () =>
            ({ top: 150, bottom: 270, left: 0, right: 600, width: 600, height: 120 }) as DOMRect,
        });
        const landing = viewport.preserve();
        expect(landing).not.toBeNull();
        expect(scroller.scrollTop).toBe(300);
      } finally {
        viewport.detach();
      }
    } finally {
      scroller.remove();
    }
  });

  it("maps grouped inner member answerKeys to their enclosing top-level groupKey for reveal pinning", () => {
    const groupKey = "group-1" as GroupKey;
    const memberKey = "node-step-2" as NodeKey;
    const entries: RenderEntry[] = [
      { kind: "node", key: "node-0" as NodeKey },
      { kind: "group", key: groupKey },
    ];
    const groupedView = {
      groupSource: (key: GroupKey) => ({
        getSnapshot: () =>
          key === groupKey
            ? { members: [{ kind: "node" as const, key: memberKey, groupPart: "response" }] }
            : undefined,
      }),
    };

    expect(resolveRevealTargetFlowKey(JSON.stringify(["node-0", null]), entries, groupedView)).toBe(
      "node-0",
    );
    expect(
      resolveRevealTargetFlowKey(JSON.stringify([memberKey, "response"]), entries, groupedView),
    ).toBe(groupKey);
  });

  it("gracefully mounts all rows when IntersectionObserver is unavailable", async () => {
    const originalIO = globalThis.IntersectionObserver;
    // @ts-expect-error simulating environment without IntersectionObserver
    globalThis.IntersectionObserver = undefined;
    try {
      const { entries, nodes } = buildEntries(VIRTUALIZE_THRESHOLD + 10);
      let handle: TranscriptVirtualization | undefined;
      await act(async () => {
        root.render(
          createElement(VirtualizedTranscriptHarness, {
            sessionId: "s-no-io",
            entries,
            nodes,
            withConversationScroll: true,
            onHandle: (h) => {
              handle = h;
            },
          }),
        );
      });
      expect(handle?.active).toBe(false);
      expect(container.querySelectorAll("[data-rendered-body]")).toHaveLength(
        VIRTUALIZE_THRESHOLD + 10,
      );
      expect(container.querySelectorAll("[data-chat-near-viewport]")).toHaveLength(
        VIRTUALIZE_THRESHOLD + 10,
      );
    } finally {
      globalThis.IntersectionObserver = originalIO;
    }
  });

  it("tracks empty direct conversation.chat.node slots with data-chat-empty and clears it on populate or virtualization", async () => {
    const node = makeUserNode(0, 1);
    const nodes = new Map<string, ChatConversationViewNode>([[node.key, node]]);
    const { seatProps } = createFakeSeatEnvironment(nodes);
    let setInnerVisible: ((visible: boolean) => void) | undefined;
    function DynamicSlotChild() {
      const [visible, setVisible] = React.useState(false);
      setInnerVisible = setVisible;
      return visible ? createElement("span", null, "dynamic-child") : null;
    }

    const renderSeat = (
      mounted: boolean,
      slotContent: React.ReactNode,
      placeholderHeight?: number,
    ) =>
      createElement(ChatNodeSeat, {
        ...seatProps,
        renderSlot: (() =>
          createElement(
            "div",
            { "data-slot": "conversation.chat.node" },
            slotContent,
          )) as unknown as ChatViewSlotProps["renderSlot"],
        nodeKey: node.key,
        mounted,
        placeholderHeight,
      });

    const dynamicNode = createElement(DynamicSlotChild);
    await act(async () => {
      root.render(renderSeat(true, dynamicNode));
    });
    const wrapper = container.querySelector<HTMLElement>(`[data-chat-flow-key="${node.key}"]`)!;
    const slot = wrapper.querySelector<HTMLElement>('[data-slot="conversation.chat.node"]')!;
    expect(wrapper.hasAttribute("data-chat-empty")).toBe(true);

    // Comment-only slot content stays empty.
    await act(async () => {
      slot.appendChild(document.createComment("placeholder"));
      await Promise.resolve();
    });
    expect(wrapper.hasAttribute("data-chat-empty")).toBe(true);

    // Autonomous slot-child updates (without ChatNodeSeat re-rendering) toggle data-chat-empty via MutationObserver.
    await act(async () => {
      setInnerVisible?.(true);
      await Promise.resolve();
    });
    expect(wrapper.hasAttribute("data-chat-empty")).toBe(false);

    await act(async () => {
      setInnerVisible?.(false);
      await Promise.resolve();
    });
    expect(wrapper.hasAttribute("data-chat-empty")).toBe(true);

    // Synchronous ChatNodeSeat re-renders clear and restore data-chat-empty immediately.
    await act(async () => {
      root.render(renderSeat(true, createElement("div", null, "rendered")));
    });
    expect(wrapper.hasAttribute("data-chat-empty")).toBe(false);

    await act(async () => {
      root.render(renderSeat(true, null));
    });
    expect(wrapper.hasAttribute("data-chat-empty")).toBe(true);

    // Virtualizing the row clears data-chat-empty so placeholder shells keep height and gap.
    await act(async () => {
      root.render(renderSeat(false, null, 120));
    });
    expect(wrapper.hasAttribute("data-chat-empty")).toBe(false);
    expect(wrapper.hasAttribute("data-chat-virtualized")).toBe(true);
  });

  it("restores tail alignment via onTailScrollClamp when a tail-following virtualization commit clamps scrollTop", async () => {
    const total = VIRTUALIZE_THRESHOLD + 12;
    const { entries, nodes } = buildEntries(total);
    const onTailScrollClamp = vi.fn();

    await act(async () => {
      root.render(
        createElement(VirtualizedTranscriptHarness, {
          sessionId: "s-tail-clamp",
          entries,
          nodes,
          followingTail: true,
          onTailScrollClamp,
        }),
      );
    });

    const io = findVirtualizationIO(mockIO.instances)!;
    const scroller = container.querySelector<HTMLElement>("[data-conversation-scroll]")!;
    const rows = Array.from(container.querySelectorAll<HTMLElement>("[data-chat-flow-key]"));
    const row0 = rows[0]!;
    const clampTriggerRow = rows[total - PIN_TAIL - 1]!;
    expect(row0.hasAttribute("data-chat-virtualized")).toBe(true);
    expect(clampTriggerRow.hasAttribute("data-chat-virtualized")).toBe(false);

    for (const row of rows) {
      Object.defineProperty(row, "getBoundingClientRect", {
        configurable: true,
        value: () => ({ top: 0, bottom: 100, height: 100, left: 0, right: 600, width: 600 }),
      });
    }
    Object.defineProperty(scroller, "scrollHeight", { configurable: true, value: 5000 });
    Object.defineProperty(scroller, "clientHeight", { configurable: true, value: 600 });
    let scrollTopValue = 4400;
    let simulatedClamp = false;
    Object.defineProperty(scroller, "scrollTop", {
      configurable: true,
      get: () => {
        if (!simulatedClamp && clampTriggerRow.hasAttribute("data-chat-virtualized")) {
          simulatedClamp = true;
          scrollTopValue = 1800;
        }
        return scrollTopValue;
      },
      set: (value: number) => {
        scrollTopValue = value;
      },
    });
    onTailScrollClamp.mockImplementation(() => {
      scrollTopValue = 4400;
    });

    await act(async () => {
      io.emit(
        rows.map((row, index) => ({
          target: row,
          isIntersecting: index >= total - PIN_TAIL,
          height: 100,
        })),
      );
    });

    expect(row0.hasAttribute("data-chat-virtualized")).toBe(true);
    expect(onTailScrollClamp).toHaveBeenCalledTimes(1);
    expect(scrollTopValue).toBe(4400);
  });

  it("falls back to setting scrollTop to floor when onTailScrollClamp is omitted and skips clamp recovery when scrolled away", async () => {
    const total = VIRTUALIZE_THRESHOLD + 12;
    const { entries, nodes } = buildEntries(total);

    await act(async () => {
      root.render(
        createElement(VirtualizedTranscriptHarness, {
          sessionId: "s-tail-clamp-fallback",
          entries,
          nodes,
          followingTail: true,
        }),
      );
    });

    const io = findVirtualizationIO(mockIO.instances)!;
    const scroller = container.querySelector<HTMLElement>("[data-conversation-scroll]")!;
    const rows = Array.from(container.querySelectorAll<HTMLElement>("[data-chat-flow-key]"));
    const clampTriggerRow = rows[total - PIN_TAIL - 1]!;

    Object.defineProperty(scroller, "scrollHeight", { configurable: true, value: 5000 });
    Object.defineProperty(scroller, "clientHeight", { configurable: true, value: 600 });
    let scrollTopValue = 4400;
    let simulatedClamp = false;
    Object.defineProperty(scroller, "scrollTop", {
      configurable: true,
      get: () => {
        if (!simulatedClamp && clampTriggerRow.hasAttribute("data-chat-virtualized")) {
          simulatedClamp = true;
          scrollTopValue = 1200;
        }
        return scrollTopValue;
      },
      set: (value: number) => {
        scrollTopValue = value;
      },
    });

    await act(async () => {
      io.emit(
        rows.map((row, index) => ({
          target: row,
          isIntersecting: index >= total - PIN_TAIL,
          height: 100,
        })),
      );
    });
    expect(scrollTopValue).toBe(4400);

    // When scrolled away from the tail (even if followingTail attr lingers), never snap back to floor.
    const onTailScrollClamp = vi.fn();
    await act(async () => {
      root.render(
        createElement(VirtualizedTranscriptHarness, {
          sessionId: "s-tail-away",
          entries,
          nodes,
          followingTail: true,
          onTailScrollClamp,
        }),
      );
    });
    const io2 = findVirtualizationIO(mockIO.instances)!;
    const scroller2 = container.querySelector<HTMLElement>("[data-conversation-scroll]")!;
    const rows2 = Array.from(container.querySelectorAll<HTMLElement>("[data-chat-flow-key]"));
    Object.defineProperty(scroller2, "scrollHeight", { configurable: true, value: 5000 });
    Object.defineProperty(scroller2, "clientHeight", { configurable: true, value: 600 });
    let awayScrollTop = 1000;
    Object.defineProperty(scroller2, "scrollTop", {
      configurable: true,
      get: () => awayScrollTop,
      set: (value: number) => {
        awayScrollTop = value;
      },
    });

    await act(async () => {
      io2.emit(
        rows2.map((row, index) => ({
          target: row,
          isIntersecting: index >= 10 && index <= 20,
          height: 100,
        })),
      );
    });
    expect(onTailScrollClamp).not.toHaveBeenCalled();
    expect(awayScrollTop).toBe(1000);
  });

  it("samples fresh live DOM height with subpixel precision at unmount so height growth after caching never collapses the shell", async () => {
    const total = VIRTUALIZE_THRESHOLD + 12;
    const { entries, nodes } = buildEntries(total);

    await act(async () => {
      root.render(
        createElement(VirtualizedTranscriptHarness, {
          sessionId: "s-fresh-unmount",
          entries,
          nodes,
        }),
      );
    });

    const io = findVirtualizationIO(mockIO.instances)!;
    const row4 = container.querySelector<HTMLElement>('[data-chat-flow-key="node-4"]')!;

    // Initial mount height recorded as 120px when row4 first settles in viewport.
    mockRowHeight(row4, 120);
    await act(async () => {
      io.emit([{ target: row4, isIntersecting: true, height: 120 }]);
    });
    expect(row4.querySelector('[data-rendered-body="node-4"]')).not.toBeNull();

    // Row4 dynamically grows to 342.37px (e.g. image loaded or block expanded) before RO fires,
    // then leaves viewport and unmounts.
    mockRowHeight(row4, 342.37);
    await act(async () => {
      io.emit([{ target: row4, isIntersecting: false, height: 120 }]);
    });

    expect(row4.querySelector("[data-rendered-body]")).toBeNull();
    expect(row4.hasAttribute("data-chat-virtualized")).toBe(true);
    expect(row4.style.minHeight).toBe("342.37px");
  });

  it("advances scrollTop monotonically across downward unmount/mount batches and recovers from synchronous layout clamps", async () => {
    const total = 70;
    const { entries, nodes } = buildEntries(total);
    const compensatedDeltas: number[] = [];

    await act(async () => {
      root.render(
        createElement(VirtualizedTranscriptHarness, {
          sessionId: "s-monotonic-down",
          entries,
          nodes,
          onScrollCompensated: (delta) => {
            compensatedDeltas.push(delta);
          },
        }),
      );
    });

    const io = findVirtualizationIO(mockIO.instances)!;
    const scroller = container.querySelector<HTMLElement>("[data-conversation-scroll]")!;
    const rows = Array.from(container.querySelectorAll<HTMLElement>("[data-chat-flow-key]"));
    const clientHeight = 600;
    const mountedHeights = new Map<number, number>();
    for (let i = 0; i < total; i += 1) {
      mountedHeights.set(i, 180 + (i % 4) * 40);
    }

    const rowHeight = (index: number): number => {
      const row = rows[index]!;
      if (row.hasAttribute("data-chat-virtualized")) {
        const parsed = Number.parseFloat(row.style.minHeight);
        return Number.isFinite(parsed) && parsed > 0 ? parsed : ESTIMATED_NODE_HEIGHT;
      }
      return mountedHeights.get(index) ?? 180;
    };

    const rowDocTop = (index: number): number => {
      let y = 0;
      for (let i = 0; i < index; i += 1) y += rowHeight(i);
      return y;
    };

    const totalHeight = (): number => {
      let h = 0;
      for (let i = 0; i < total; i += 1) h += rowHeight(i);
      return h;
    };

    let scrollTopValue = 400;
    let pureClampFired = false;
    let mixedClampFired = false;
    let extraAboveOffset = 0;
    const pureClampRow = rows[4]!;
    const mixedClampRow = rows[12]!;
    Object.defineProperty(scroller, "clientHeight", {
      configurable: true,
      get: () => clientHeight,
    });
    Object.defineProperty(scroller, "scrollHeight", {
      configurable: true,
      get: () => totalHeight() + extraAboveOffset,
    });
    Object.defineProperty(scroller, "scrollTop", {
      configurable: true,
      get: () => {
        // Pure synchronous clamp on batch 2 (no net above-viewport height change).
        if (!pureClampFired && pureClampRow.hasAttribute("data-chat-virtualized")) {
          pureClampFired = true;
          scrollTopValue = Math.max(0, scrollTopValue - 600);
        }
        // Combined synchronous clamp (-400px) + genuine above-viewport height growth (+25px) on batch 4.
        if (!mixedClampFired && mixedClampRow.hasAttribute("data-chat-virtualized")) {
          mixedClampFired = true;
          extraAboveOffset += 25;
          scrollTopValue = Math.max(0, scrollTopValue - 400);
        }
        return scrollTopValue;
      },
      set: (value: number) => {
        const floor = Math.max(0, totalHeight() + extraAboveOffset - clientHeight);
        scrollTopValue = Math.max(0, Math.min(floor, value));
      },
    });
    Object.defineProperty(scroller, "getBoundingClientRect", {
      configurable: true,
      value: () =>
        ({
          top: 0,
          bottom: clientHeight,
          height: clientHeight,
          left: 0,
          right: 600,
          width: 600,
        }) as DOMRect,
    });
    for (let i = 0; i < total; i += 1) {
      const idx = i;
      Object.defineProperty(rows[idx]!, "getBoundingClientRect", {
        configurable: true,
        value: () => {
          const offset = idx > 12 ? extraAboveOffset : 0;
          const top = rowDocTop(idx) + offset - scrollTopValue;
          const height = rowHeight(idx);
          return { top, bottom: top + height, height, left: 0, right: 600, width: 600 } as DOMRect;
        },
      });
    }

    // Settle initial viewport window around rows 0..14.
    await act(async () => {
      io.emit(
        rows.map((row, idx) => ({
          target: row,
          isIntersecting: idx <= 14,
          height: rowHeight(idx),
        })),
      );
    });

    // Walk downward in batches, simulating wheel increments + above-viewport unmounts + below-viewport mounts,
    // including a pure synchronous clamp on batch 2 and a clamp + genuine +25px growth on batch 4.
    let previousTop = scrollTopValue;
    for (let batch = 1; batch <= 8; batch += 1) {
      const floor = totalHeight() + extraAboveOffset - clientHeight;
      scrollTopValue = Math.min(floor, scrollTopValue + 900);
      const targetBeforeCommit = scrollTopValue;
      const windowStart = Math.min(total - PIN_TAIL, batch * 4);
      const windowEnd = Math.min(total - 1, windowStart + 14);
      await act(async () => {
        io.emit(
          rows.map((row, idx) => ({
            target: row,
            isIntersecting: idx >= windowStart && idx <= windowEnd,
            height: rowHeight(idx),
          })),
        );
      });
      // scrollTop must advance monotonically and never snap backward behind previousTop or targetBeforeCommit.
      expect(scrollTopValue).toBeGreaterThanOrEqual(previousTop);
      expect(scrollTopValue).toBeGreaterThanOrEqual(targetBeforeCommit - 1);
      previousTop = scrollTopValue;
    }
    expect(pureClampFired).toBe(true);
    expect(mixedClampFired).toBe(true);
    // Pure clamp recovery (batch 2) must NOT report +600; combined clamp + 25px growth (batch 4)
    // must report only the +25px net height shift, keeping ChatViewport.observation.top unpolluted.
    expect(compensatedDeltas).toEqual([25]);
  });

  it("bounds Cmd+F mount blast radius to a sliding viewport window + tail on huge transcripts", async () => {
    expect(computeFindLeaseWindow(160, 40, 160, 10)).toBeNull();
    expect(computeFindLeaseWindow(500, 499, 160, 10)).toEqual({ start: 340, end: 489 });
    expect(computeFindLeaseWindow(500, 200, 160, 10)).toEqual({ start: 125, end: 274 });
    expect(computeFindLeaseWindow(500, 10, 160, 10)).toEqual({ start: 0, end: 149 });

    const total = 220;
    const { entries, nodes } = buildEntries(total);
    let handle!: TranscriptVirtualization;

    await act(async () => {
      root.render(
        createElement(VirtualizedTranscriptHarness, {
          sessionId: "s-find-bounded",
          entries,
          nodes,
          onHandle: (h) => {
            handle = h;
          },
        }),
      );
    });

    const io = findVirtualizationIO(mockIO.instances)!;
    const row20 = container.querySelector<HTMLElement>('[data-chat-flow-key="node-20"]')!;
    const row190 = container.querySelector<HTMLElement>('[data-chat-flow-key="node-190"]')!;

    // Settle IO around row 20.
    await act(async () => {
      io.emit([{ target: row20, isIntersecting: true }]);
    });
    expect(container.querySelectorAll("[data-rendered-body]")).toHaveLength(PIN_TAIL + 1);

    // Pressing Cmd+F mounts a bounded 150-row window around row 20 (0..149) + 10 tail rows (210..219) = 160 rows.
    await act(async () => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", { key: "f", metaKey: true, bubbles: true }),
      );
    });
    expect(handle.findLeaseActive).toBe(true);
    expect(container.querySelectorAll("[data-rendered-body]")).toHaveLength(
      FIND_LEASE_MAX_MOUNTED_ROWS,
    );
    expect(
      container.querySelector('[data-chat-flow-key="node-0"] [data-rendered-body]'),
    ).not.toBeNull();
    expect(
      container.querySelector('[data-chat-flow-key="node-149"] [data-rendered-body]'),
    ).not.toBeNull();
    expect(
      container.querySelector('[data-chat-flow-key="node-150"] [data-rendered-body]'),
    ).toBeNull();
    expect(
      container.querySelector('[data-chat-flow-key="node-210"] [data-rendered-body]'),
    ).not.toBeNull();

    // Moving the viewport down to row 190 slides the bounded window while keeping the mounted cap.
    await act(async () => {
      io.emit([
        { target: row20, isIntersecting: false },
        { target: row190, isIntersecting: true },
      ]);
    });
    expect(container.querySelectorAll("[data-rendered-body]")).toHaveLength(
      FIND_LEASE_MAX_MOUNTED_ROWS,
    );
    expect(
      container.querySelector('[data-chat-flow-key="node-0"] [data-rendered-body]'),
    ).toBeNull();
    expect(
      container.querySelector('[data-chat-flow-key="node-190"] [data-rendered-body]'),
    ).not.toBeNull();

    // Escape releases the bounded find lease back to normal virtualization.
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(handle.findLeaseActive).toBe(false);
    expect(container.querySelectorAll("[data-rendered-body]")).toHaveLength(PIN_TAIL + 1);
  });

  it("activates virtualization below VIRTUALIZE_THRESHOLD top-level rows when heavy process groups exceed weighted threshold", async () => {
    const nodes = new Map<string, ChatConversationViewNode>();
    const groups = new Map<string, GroupSnapshot<ProcessGroupData>>();
    const entries: RenderEntry[] = [];

    // 14 top-level rows (above PIN_TAIL=10, below VIRTUALIZE_THRESHOLD=48): 4 heavy groups of 12 members + 10 plain nodes = weight 58.
    let nodeIdx = 0;
    for (let g = 0; g < 4; g += 1) {
      const groupKey = `group-heavy-${g}` as GroupKey;
      const members: Array<{ kind: "node"; key: NodeKey }> = [];
      for (let m = 0; m < 12; m += 1) {
        const key = `heavy-member-${g}-${m}` as NodeKey;
        nodes.set(key, makeAssistantProcessNode(key, g + 1, nodeIdx + 1, m + 1));
        members.push({ kind: "node", key });
        nodeIdx += 1;
      }
      groups.set(groupKey, {
        key: groupKey,
        members,
        data: { turn: g + 1, closed: true, summary: { counts: [] } },
      });
      entries.push({ kind: "group", key: groupKey });
    }
    for (let i = 0; i < 10; i += 1) {
      const node = makeUserNode(100 + i, 10 + i);
      nodes.set(node.key, node);
      entries.push({ kind: "node", key: node.key as NodeKey });
    }

    const groupedView: GroupedChatLookup = {
      groupSource: (key) => ({ getSnapshot: () => groups.get(key) }),
    };
    expect(entries.length).toBeLessThan(VIRTUALIZE_THRESHOLD);
    expect(shouldActivateVirtualization(entries, groupedView)).toBe(true);
    // Transcripts with <= PIN_TAIL top-level entries stay unvirtualized even with a large group.
    expect(shouldActivateVirtualization(entries.slice(0, 4), groupedView)).toBe(false);

    let handle!: TranscriptVirtualization;
    await act(async () => {
      root.render(
        createElement(VirtualizedTranscriptHarness, {
          sessionId: "s-weighted-groups",
          entries,
          nodes,
          groups,
          onHandle: (h) => {
            handle = h;
          },
        }),
      );
    });

    expect(handle.active).toBe(true);
    const io = findVirtualizationIO(mockIO.instances)!;
    const group0 = container.querySelector<HTMLElement>('[data-chat-flow-key="group-heavy-0"]')!;
    await act(async () => {
      io.emit([{ target: group0, isIntersecting: false }]);
    });
    expect(group0.hasAttribute("data-chat-virtualized")).toBe(true);
    expect(group0.querySelector("[data-rendered-body]")).toBeNull();
  });

  it("shares one MutationObserver across ChatNodeSeat rows and skips DOM writes on unrelated re-renders", async () => {
    const OriginalMO = globalThis.MutationObserver;
    let observerConstructions = 0;
    let disconnectCount = 0;
    class CountingMutationObserver extends OriginalMO {
      constructor(callback: MutationCallback) {
        super(callback);
        observerConstructions += 1;
      }
      override disconnect(): void {
        disconnectCount += 1;
        super.disconnect();
      }
    }
    globalThis.MutationObserver = CountingMutationObserver as typeof MutationObserver;

    const localDoc = document.implementation.createHTMLDocument("seat-observer-test");
    const host = localDoc.createElement("div");
    localDoc.body.appendChild(host);
    const localRoot = createRoot(host);

    try {
      const { entries, nodes } = buildEntries(6);
      const { seatProps } = createFakeSeatEnvironment(nodes);
      const renderRows = (cwd: string) =>
        createElement(
          "div",
          null,
          entries.map((entry) =>
            createElement(ChatNodeSeat, {
              ...seatProps,
              cwd,
              key: entry.key,
              nodeKey: entry.key,
              renderSlot: (() =>
                createElement(
                  "div",
                  { "data-slot": "conversation.chat.node" },
                  createElement("span", null, entry.key),
                )) as unknown as ChatViewSlotProps["renderSlot"],
            }),
          ),
        );

      await act(async () => {
        localRoot.render(renderRows("/workspace-a"));
      });
      expect(observerConstructions).toBe(1);

      const firstWrapper = host.querySelector<HTMLElement>('[data-chat-flow-key="node-0"]')!;
      const setAttrSpy = vi.spyOn(firstWrapper, "setAttribute");
      const removeAttrSpy = vi.spyOn(firstWrapper, "removeAttribute");

      // Unrelated prop change re-renders ChatNodeSeat without touching data-chat-empty.
      await act(async () => {
        localRoot.render(renderRows("/workspace-b"));
      });
      expect(setAttrSpy).not.toHaveBeenCalledWith("data-chat-empty", expect.anything());
      expect(removeAttrSpy).not.toHaveBeenCalledWith("data-chat-empty");
      expect(observerConstructions).toBe(1);

      await act(async () => {
        localRoot.unmount();
      });
      expect(disconnectCount).toBe(1);
    } finally {
      host.remove();
      globalThis.MutationObserver = OriginalMO;
    }
  });

  it("preserves pending slot mutations on surviving seats when shared MutationObserver compacts in the same commit", async () => {
    const OriginalMO = globalThis.MutationObserver;
    let disconnectCount = 0;
    let takeRecordsCount = 0;
    class TrackingMutationObserver extends OriginalMO {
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

    const localDoc = document.implementation.createHTMLDocument("seat-compact-test");
    const host = localDoc.createElement("div");
    localDoc.body.appendChild(host);
    const localRoot = createRoot(host);

    try {
      // 66 seats x 2 observed nodes (wrapper + slot) = 132 > SEAT_OBSERVER_COMPACT_MIN_OBSERVED (128).
      const { entries, nodes } = buildEntries(66);
      const { seatProps } = createFakeSeatEnvironment(nodes);
      const renderRows = (count: number, firstPopulated: boolean) =>
        createElement(
          "div",
          null,
          entries.slice(0, count).map((entry, idx) =>
            createElement(ChatNodeSeat, {
              ...seatProps,
              key: entry.key,
              nodeKey: entry.key,
              renderSlot: (() =>
                createElement(
                  "div",
                  { "data-slot": "conversation.chat.node" },
                  idx === 0 && !firstPopulated ? null : createElement("span", null, entry.key),
                )) as unknown as ChatViewSlotProps["renderSlot"],
            }),
          ),
        );

      await act(async () => {
        localRoot.render(renderRows(66, false));
      });
      const survivingWrapper = host.querySelector<HTMLElement>('[data-chat-flow-key="node-0"]')!;
      expect(survivingWrapper.hasAttribute("data-chat-empty")).toBe(true);
      expect(disconnectCount).toBe(0);

      // In a single commit, unmount 65 seats (coalescing compaction to a single microtask)
      // while mutating the surviving seat's slot from empty to populated.
      await act(async () => {
        localRoot.render(renderRows(1, true));
      });
      expect(disconnectCount).toBe(1);
      expect(takeRecordsCount).toBe(1);
      expect(survivingWrapper.hasAttribute("data-chat-empty")).toBe(false);

      // Subsequent slot mutations on the surviving seat remain observed after compaction.
      await act(async () => {
        localRoot.render(renderRows(1, false));
      });
      expect(survivingWrapper.hasAttribute("data-chat-empty")).toBe(true);

      await act(async () => {
        localRoot.unmount();
      });
    } finally {
      host.remove();
      globalThis.MutationObserver = OriginalMO;
    }
  });

  it("bounds find-lease window by weighted process-group member count when top-level entries are <= 160", () => {
    // 80 top-level rows, each weighing 4 members (total weight = 320 > 160).
    const weights = Array.from({ length: 80 }, () => 4);
    const win = computeFindLeaseWindow(80, 40, 160, 10, weights);
    expect(win).not.toBeNull();
    // Tail (10 entries x 4 = 40 weight) leaves 120 weight budget = 30 non-tail entries around center 40.
    expect(win!.end - win!.start + 1).toBe(30);
    expect(win!.start).toBeLessThanOrEqual(40);
    expect(win!.end).toBeGreaterThanOrEqual(40);
    expect(win!.end).toBeLessThan(70);

    // When total weight fits within maxMountedRows, still returns null (full mount).
    const lightWeights = Array.from({ length: 80 }, () => 2);
    expect(computeFindLeaseWindow(80, 40, 160, 10, lightWeights)).toBeNull();
  });

  it("synchronously bounds first-render mount window across cold and warm session switches without full-mounting", async () => {
    const total = 240;
    const { entries, nodes } = buildEntries(total);

    // 1. Tail-following open mounts only the bounded tail landing window on Frame 1 (before IO settles).
    await act(async () => {
      root.render(
        createElement(VirtualizedTranscriptHarness, {
          sessionId: "s-switch-1",
          entries,
          nodes,
          followingTail: true,
        }),
      );
    });
    const firstRenderBodies = container.querySelectorAll("[data-rendered-body]");
    expect(firstRenderBodies.length).toBeLessThanOrEqual(INITIAL_MOUNT_WEIGHT_BUDGET);
    expect(
      container.querySelector('[data-chat-flow-key="node-0"] [data-rendered-body]'),
    ).toBeNull();
    expect(
      container.querySelector(`[data-chat-flow-key="node-${total - 1}"] [data-rendered-body]`),
    ).not.toBeNull();
    // Unmounted shells must NOT retain data-chat-near-viewport.
    expect(
      container
        .querySelector('[data-chat-flow-key="node-0"]')
        ?.hasAttribute("data-chat-near-viewport"),
    ).toBe(false);

    // 2. Switching to another session with a saved mid-transcript anchor mounts only the bounded window around that anchor + tail.
    await act(async () => {
      root.render(
        createElement(VirtualizedTranscriptHarness, {
          sessionId: "s-switch-2",
          entries,
          nodes,
          followingTail: false,
          savedAnchorFlowKey: "node-90",
        }),
      );
    });
    const anchorBodies = container.querySelectorAll("[data-rendered-body]");
    expect(anchorBodies.length).toBeLessThanOrEqual(INITIAL_MOUNT_WEIGHT_BUDGET + PIN_TAIL);
    expect(
      container.querySelector('[data-chat-flow-key="node-90"] [data-rendered-body]'),
    ).not.toBeNull();
    expect(
      container.querySelector('[data-chat-flow-key="node-0"] [data-rendered-body]'),
    ).toBeNull();

    // 3. Repeated rapid session switches keep mounted DOM count flat with zero cumulative growth.
    for (let round = 0; round < 10; round += 1) {
      await act(async () => {
        root.render(
          createElement(VirtualizedTranscriptHarness, {
            sessionId: `s-soak-${round}`,
            entries,
            nodes,
            followingTail: true,
          }),
        );
      });
      expect(container.querySelectorAll("[data-rendered-body]").length).toBeLessThanOrEqual(
        INITIAL_MOUNT_WEIGHT_BUDGET,
      );
    }

    // 4. Pixel near-viewport margin never uses width-relative `%` and caps heavy tail groups.
    expect(computeNearViewportMarginPx(900)).toBeGreaterThanOrEqual(240);
    expect(computeNearViewportMarginPx(900)).toBeLessThanOrEqual(720);
    const nearIo = mockIO.instances.find((inst) => inst.options?.rootMargin === "440px 0px");
    expect(nearIo).toBeDefined();

    const heavyGroups = new Map<string, GroupSnapshot<ProcessGroupData>>();
    const heavyEntries: RenderEntry[] = [];
    for (let g = 0; g < 12; g += 1) {
      const key = `g-${g}` as GroupKey;
      const members = Array.from({ length: 15 }, (_, m) => ({
        kind: "node" as const,
        key: `m-${g}-${m}` as NodeKey,
      }));
      heavyGroups.set(key, {
        key,
        members,
        data: { turn: g + 1, closed: true, summary: { counts: [] } },
      });
      heavyEntries.push({ kind: "group", key });
    }
    const heavyLookup: GroupedChatLookup = {
      groupSource: (key) => ({ getSnapshot: () => heavyGroups.get(key) }),
    };
    const tailStart = computeTailStartIndex(heavyEntries, heavyLookup);
    expect(heavyEntries.length - tailStart).toBe(MIN_PIN_TAIL_ENTRIES);
    expect(PIN_TAIL_MAX_WEIGHT).toBeGreaterThanOrEqual(PIN_TAIL);
    expect(computeInitialLandingWindow(heavyEntries, null, true, heavyLookup)).toEqual({
      start: heavyEntries.length - MIN_PIN_TAIL_ENTRIES,
      end: heavyEntries.length - 1,
    });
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
    container.appendChild(scrollHost);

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
            React.Fragment,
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

      // Offscreen image did NOT call load(); cached image rendered <img> immediately without load().
      expect(loadCalls).toEqual([]);
      expect(cachedWrap.querySelector("img")?.getAttribute("src")).toBe("blob:cached-ready");
      expect(offscreenWrap.querySelector("img")).toBeNull();

      // Scroll offscreen image into the 600px image observer margin: load() fires once and renders.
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
    }
  });

  it("mounts enclosing group for grouped-member savedAnchorFlowKey and ignores stale disconnected IO callbacks", async () => {
    const total = 60;
    const { entries: baseEntries, nodes } = buildEntries(total);
    const memberKey = "step-member-28" as NodeKey;
    const memberNode = makeAssistantProcessNode(memberKey, 29, 290, 1);
    nodes.set(memberKey, memberNode);
    const groupKey = "group-28" as GroupKey;
    const groups = new Map<string, GroupSnapshot<ProcessGroupData>>([
      [
        groupKey,
        {
          key: groupKey,
          data: { status: "closed", summary: { tools: 1, files: 0, commands: 0 } },
          members: [{ kind: "node", key: memberKey }],
        } as unknown as GroupSnapshot<ProcessGroupData>,
      ],
    ]);
    const entries: RenderEntry[] = baseEntries.map((item, idx) =>
      idx === 28 ? { kind: "group", key: groupKey } : item,
    );

    let handle!: TranscriptVirtualization;
    await act(async () => {
      root.render(
        createElement(VirtualizedTranscriptHarness, {
          sessionId: "s-group-anchor-1",
          entries,
          nodes,
          groups,
          savedAnchorFlowKey: memberKey,
          onHandle: (h) => {
            handle = h;
          },
        }),
      );
    });

    const firstIo = findVirtualizationIO(mockIO.instances)!;
    // Index 28 is outside both head (0..23) and tail (50..59), yet its enclosing group is mounted
    // synchronously on Frame 1 because savedAnchorFlowKey names its inner member.
    expect(handle.isMounted(28, groupKey)).toBe(true);
    expect(handle.isAnchorMounted(memberKey)).toBe(true);

    // Switch session without savedAnchorFlowKey, then fire a stale callback on the old disconnected IO.
    await act(async () => {
      root.render(
        createElement(VirtualizedTranscriptHarness, {
          sessionId: "s-group-anchor-2",
          entries,
          nodes,
          groups,
          followingTail: true,
          onHandle: (h) => {
            handle = h;
          },
        }),
      );
    });

    const mountedBeforeStale = container.querySelectorAll("[data-rendered-body]").length;
    const row0 = container.querySelector<HTMLElement>('[data-chat-flow-key="node-0"]')!;
    await act(async () => {
      firstIo.emit([{ target: row0, isIntersecting: true }]);
    });
    // Stale observer callback must neither settle IO nor mark node-0 visible in the new session.
    expect(handle.isMounted(0, "node-0")).toBe(false);
    expect(container.querySelectorAll("[data-rendered-body]")).toHaveLength(mountedBeforeStale);

    // Settle IO on the new session so node-0 unmounts, then fire a stale near-viewport IO callback:
    // unobserved virtualized shells must ignore queued near-viewport records.
    const secondIo = findVirtualizationIO(mockIO.instances)!;
    const nearViewportIo = mockIO.instances.find(
      (inst) => inst.options?.rootMargin === "440px 0px",
    );
    await act(async () => {
      secondIo.emit([{ target: row0, isIntersecting: false }]);
    });
    expect(row0.hasAttribute("data-chat-near-viewport")).toBe(false);
    await act(async () => {
      nearViewportIo?.emit([{ target: row0, isIntersecting: true }]);
    });
    expect(row0.hasAttribute("data-chat-near-viewport")).toBe(false);
  });

  it("aligns Cmd+F find lease window seamlessly against weight-capped pinned tail without leaving a gap", async () => {
    const nodes = new Map<string, ChatConversationViewNode>();
    const groups = new Map<string, GroupSnapshot<ProcessGroupData>>();
    const entries: RenderEntry[] = [];
    for (let i = 0; i < 50; i += 1) {
      const n = makeUserNode(i, i + 1);
      nodes.set(n.key, n);
      entries.push({ kind: "node", key: n.key });
    }
    // Append 10 heavy groups (weight 12 each -> total weight > 160, pinned tail shrinks to 2 entries: 58, 59).
    for (let g = 50; g < 60; g += 1) {
      const groupKey = `heavy-tail-${g}` as GroupKey;
      const members: NodeReference[] = [];
      for (let m = 0; m < 12; m += 1) {
        const mk = `ht-${g}-${m}` as NodeKey;
        nodes.set(mk, makeAssistantProcessNode(mk, g + 1, g * 20 + m, m + 1));
        members.push({ kind: "node", key: mk });
      }
      groups.set(groupKey, {
        key: groupKey,
        data: { status: "closed", summary: { tools: 12, files: 0, commands: 0 } },
        members,
      } as unknown as GroupSnapshot<ProcessGroupData>);
      entries.push({ kind: "group", key: groupKey });
    }

    let handle!: TranscriptVirtualization;
    await act(async () => {
      root.render(
        createElement(VirtualizedTranscriptHarness, {
          sessionId: "s-heavy-tail-find",
          entries,
          nodes,
          groups,
          followingTail: true,
          onHandle: (h) => {
            handle = h;
          },
        }),
      );
    });

    const io = findVirtualizationIO(mockIO.instances)!;
    const row57 = container.querySelector<HTMLElement>('[data-chat-flow-key="heavy-tail-57"]')!;
    await act(async () => {
      io.emit([{ target: row57, isIntersecting: true }]);
    });
    // Now emit non-intersecting for row57 while focusing row57 or keeping center at 57 via Cmd+F:
    await act(async () => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", { key: "f", metaKey: true, bubbles: true }),
      );
    });
    expect(handle.findLeaseActive).toBe(true);
    // Index 56 was never marked IO-intersecting; only a find lease aligned against the actual
    // 2-entry weighted tail (58..59) instead of fixed PIN_TAIL=10 mounts rows 50..56!
    expect(handle.isMounted(55, "heavy-tail-55")).toBe(true);
    expect(handle.isMounted(56, "heavy-tail-56")).toBe(true);
    expect(handle.isMounted(57, "heavy-tail-57")).toBe(true);
    expect(handle.isMounted(58, "heavy-tail-58")).toBe(true);
    expect(handle.isMounted(59, "heavy-tail-59")).toBe(true);
  });
});
