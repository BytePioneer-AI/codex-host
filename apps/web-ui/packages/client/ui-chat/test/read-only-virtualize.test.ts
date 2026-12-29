import { act, createElement, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { JSDOM } from "jsdom";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  ConversationGroupedView,
  GroupKey,
  NodeKey,
  UiConversation,
} from "@deepseek-ai/dsh-client-ui-conversation/client";
import type { ChatNode } from "../src/client/contract/chat-nodes.ts";
import type { ChatNodeStore, TurnNavigationItem } from "../src/client/contract/snapshot.ts";
import {
  buildReadOnlyRowIndex,
  extractReadOnlyVirtualRange,
  findReadOnlyAnchorRowIndex,
  findReadOnlyTurnRowIndex,
  isBoundedScrollElement,
  matchesReadOnlyTargetElement,
  READ_ONLY_VIRTUALIZE_THRESHOLD,
  readOnlyRowAnchorKey,
  resolveReadOnlyFindTarget,
  resolveReadOnlySelectionRowRange,
  resolveReadOnlyVisibleTurn,
  resolveReadOnlyScrollWriteCause,
  searchReadOnlyRows,
  selectReadOnlyActiveDomMatch,
  shouldHandleReadOnlyFindKeyEvent,
  shouldVirtualizeReadOnlyRows,
  useReadOnlyVirtualizer,
  type ReadOnlyRowIndex,
  type ReadOnlyScrollController,
  type ReadOnlyVisibleRowSnapshot,
} from "../src/client/chat/use-read-only-virtualizer.ts";
import { findMountedReadOnlyRowElement } from "../src/client/chat/read-only-row-index.ts";
import { useReadOnlyFind } from "../src/client/chat/ReadOnlyChatView.tsx";
import type { ChatFindState } from "../src/client/chat/find/ChatFindBar.tsx";
import { ChatVirtualUiState } from "../src/client/chat/virtual-state-context.tsx";
import {
  captureReadOnlyReadingPosition,
  readSavedReadOnlyPosition,
  restoreReadOnlyReadingPosition,
  saveReadOnlyPosition,
  type ReadOnlyScrollTarget,
} from "../src/client/chat/use-read-only-scroll.ts";
import {
  readSideChatVisibleTurn,
  scrollSideChatToTurn,
  type SideChatTurnScrollController,
} from "../src/client/chat/SideChatTurnNavigator.tsx";
import type { ChatVirtualRow } from "../src/client/chat/virtual-rows.ts";

function makeNodeRow(
  nodeKey: string,
  turn: number | null,
  groupPart?: "reasoning" | "response",
): ChatVirtualRow {
  return {
    kind: "node",
    key: JSON.stringify(["node", nodeKey, groupPart ?? null]),
    nodeKey,
    ...(groupPart === undefined ? {} : { groupPart }),
    nodeKind: groupPart ? "assistant-step" : "user",
    compactAnswer: false,
    gapBefore: 0,
    turn,
    isLatestUserInput: false,
    estimatedSize: 120,
  };
}

function makeGroupRow(groupKey: string, turn: number): ChatVirtualRow {
  return {
    kind: "group",
    key: JSON.stringify(["group", groupKey]),
    groupKey: groupKey as GroupKey,
    groupKind: "process",
    gapBefore: 0,
    turn,
    isLatestUserInput: false,
    estimatedSize: 40,
  };
}

function makeRunningRow(): ChatVirtualRow {
  return {
    kind: "running",
    key: "status:running",
    showRunningDivider: true,
    gapBefore: 12,
    turn: null,
    isLatestUserInput: false,
    estimatedSize: 44,
  };
}

type NonVirtualizedHarnessProps = {
  readonly rows: ChatVirtualRow[];
  readonly onController: (controller: ReadOnlyScrollController) => void;
  readonly onListElement: (element: HTMLDivElement | null) => void;
  readonly onScrollWrite: (target: number, cause: "follow" | "navigate" | "reflow") => void;
};

function NonVirtualizedHarness({
  rows,
  onController,
  onListElement,
  onScrollWrite,
}: NonVirtualizedHarnessProps) {
  const listRef = useRef<HTMLDivElement>(null);
  const columnRef = useRef<HTMLDivElement>(null);
  const topChromeRef = useRef<HTMLDivElement>(null);
  const controller = useReadOnlyVirtualizer({
    readOnlyId: "ro-non-virtual",
    rows,
    listRef,
    columnRef,
    topChromeRef,
    hasTopChrome: false,
    onScrollWrite,
  });
  onController(controller);
  return createElement(
    "div",
    {
      ref: (element: HTMLDivElement | null) => {
        listRef.current = element;
        onListElement(element);
      },
    },
    createElement("div", { ref: topChromeRef }),
    createElement("div", { ref: columnRef }),
  );
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("use-read-only-virtualizer data index and bounded host gating", () => {
  it("does not classify an unspecified virtualizer behavior as reflow", () => {
    expect(resolveReadOnlyScrollWriteCause({}, null, true)).toBe("follow");
    expect(resolveReadOnlyScrollWriteCause({}, null, false)).toBe("navigate");
    expect(resolveReadOnlyScrollWriteCause({ behavior: "auto" }, "follow", false)).toBe("follow");
    expect(resolveReadOnlyScrollWriteCause({ adjustments: 1 }, "follow", true)).toBe("reflow");
  });

  it("maps canonical DOM anchor keys, row keys, and multi-row turn ranges in O(1)", () => {
    const rows: ChatVirtualRow[] = [
      makeNodeRow("u1", 1),
      makeGroupRow("g1", 1),
      makeNodeRow("a1", 1, "reasoning"),
      makeNodeRow("a1", 1, "response"),
      makeNodeRow("u2", 2),
      makeNodeRow("a2", 2, "response"),
      makeRunningRow(),
    ];

    expect(readOnlyRowAnchorKey(rows[0]!)).toBe("u1");
    expect(readOnlyRowAnchorKey(rows[1]!)).toBe("group:g1");
    expect(readOnlyRowAnchorKey(rows[2]!)).toBe('["a1","reasoning"]');
    expect(readOnlyRowAnchorKey(rows[3]!)).toBe("a1");
    expect(readOnlyRowAnchorKey(rows[6]!)).toBe("status:running");

    const index = buildReadOnlyRowIndex(rows);
    expect(findReadOnlyAnchorRowIndex(index, "u1")).toBe(0);
    expect(findReadOnlyAnchorRowIndex(index, "group:g1")).toBe(1);
    expect(findReadOnlyAnchorRowIndex(index, '["a1","reasoning"]')).toBe(2);
    expect(findReadOnlyAnchorRowIndex(index, "a1")).toBe(3);
    expect(findReadOnlyAnchorRowIndex(index, rows[4]!.key)).toBe(4);
    expect(findReadOnlyAnchorRowIndex(index, "missing")).toBe(-1);

    expect(index.turnRanges.get(1)).toEqual({ turn: 1, firstIndex: 0, lastIndex: 3 });
    expect(index.turnRanges.get(2)).toEqual({ turn: 2, firstIndex: 4, lastIndex: 5 });
    expect(findReadOnlyTurnRowIndex(index, 1)).toBe(0);
    expect(findReadOnlyTurnRowIndex(index, 2)).toBe(4);
    expect(findReadOnlyTurnRowIndex(index, 3)).toBe(-1);

    // `atOrAfter` resolves the nearest later turn when a turn has no visible rows.
    const sparseIndex = buildReadOnlyRowIndex([makeNodeRow("u1", 1), makeNodeRow("u4", 4)]);
    expect(findReadOnlyTurnRowIndex(sparseIndex, 2, false)).toBe(-1);
    expect(findReadOnlyTurnRowIndex(sparseIndex, 2, true)).toBe(1);
  });

  it("never substitutes a mounted sibling row from the same turn when the target row is unmounted", () => {
    const firstRow = makeNodeRow("u1", 1);
    const secondRow = makeNodeRow("a1", 1, "response");
    const dom = new JSDOM(`
      <div id="col">
        <div data-index="1"><div data-chat-anchor-key="a1" data-chat-turn="1">Reply</div></div>
      </div>
    `);
    const column = dom.window.document.getElementById("col") as HTMLElement;
    const fakeVirtualizer = {
      options: { getItemKey: (idx: number) => `k:${idx}` },
      elementsCache: new Map<string, HTMLDivElement>(),
    } as never;

    expect(findMountedReadOnlyRowElement(column, fakeVirtualizer, true, 0, firstRow)).toBeNull();
    expect(
      findMountedReadOnlyRowElement(column, fakeVirtualizer, true, 1, secondRow),
    ).not.toBeNull();
    dom.window.close();
  });

  it("keeps small transcripts and unbounded scroll hosts in direct flow without height collapse", () => {
    expect(shouldVirtualizeReadOnlyRows(0, true)).toBe(false);
    expect(shouldVirtualizeReadOnlyRows(READ_ONLY_VIRTUALIZE_THRESHOLD, true)).toBe(false);
    expect(shouldVirtualizeReadOnlyRows(READ_ONLY_VIRTUALIZE_THRESHOLD + 1, true)).toBe(true);
    expect(shouldVirtualizeReadOnlyRows(200, false)).toBe(false);

    const dom = new JSDOM(`<div id="auto"></div><div id="vis"></div><div id="clip"></div>`);
    vi.stubGlobal("getComputedStyle", dom.window.getComputedStyle.bind(dom.window));
    const autoEl = dom.window.document.getElementById("auto") as HTMLElement;
    const visEl = dom.window.document.getElementById("vis") as HTMLElement;
    const clipEl = dom.window.document.getElementById("clip") as HTMLElement;
    autoEl.style.overflowY = "auto";
    visEl.style.overflowY = "visible";
    clipEl.style.overflowY = "clip";

    expect(isBoundedScrollElement(autoEl)).toBe(true);
    expect(isBoundedScrollElement(visEl)).toBe(false);
    expect(isBoundedScrollElement(clipEl)).toBe(false);
    dom.window.close();
  });
});

describe("SideChatTurnNavigator virtualized turn navigation", () => {
  it("jumps accurately to first, middle, last, and currently unmounted turns with post-mount alignment", () => {
    const totalTurns = 100;
    const rows: ChatVirtualRow[] = [];
    const turns: TurnNavigationItem[] = [];
    for (let t = 1; t <= totalTurns; t += 1) {
      rows.push(makeNodeRow(`u-${t}`, t));
      rows.push(makeNodeRow(`a-${t}`, t, "response"));
      turns.push({ turn: t, anchorKey: `u-${t}`, prompt: `Prompt ${t}`, response: `Reply ${t}` });
    }
    const rowIndex: ReadOnlyRowIndex = buildReadOnlyRowIndex(rows);

    const dom = new JSDOM(`<div id="scroll"><div id="column"></div></div>`);
    const scroller = dom.window.document.getElementById("scroll") as HTMLElement;
    const column = dom.window.document.getElementById("column") as HTMLElement;

    const rowHeight = 150;
    const clientHeight = 400;
    const scrollHeight = rows.length * rowHeight;
    let scrollTop = scrollHeight - clientHeight; // Start at bottom (only turns ~95..100 mounted).
    Object.defineProperty(scroller, "clientHeight", {
      configurable: true,
      get: () => clientHeight,
    });
    Object.defineProperty(scroller, "scrollHeight", {
      configurable: true,
      get: () => scrollHeight,
    });
    Object.defineProperty(scroller, "scrollTop", {
      configurable: true,
      get: () => scrollTop,
      set: (value: number) => {
        scrollTop = Math.max(0, Math.min(value, scrollHeight - clientHeight));
      },
    });

    // Simulate a virtualized controller whose DOM mounts only rows around `scrollTop`.
    const mountedRange = () => {
      const start = Math.max(0, Math.floor(scrollTop / rowHeight) - 2);
      const end = Math.min(rows.length - 1, Math.ceil((scrollTop + clientHeight) / rowHeight) + 2);
      return { start, end };
    };

    const virtualizerStub = {
      get scrollOffset() {
        return scrollTop;
      },
      getVirtualItemForOffset(offset: number) {
        const index = Math.max(0, Math.min(rows.length - 1, Math.floor(offset / rowHeight)));
        return { index, start: index * rowHeight, end: (index + 1) * rowHeight, size: rowHeight };
      },
    };

    const alignedCalls: number[] = [];
    const controller: SideChatTurnScrollController = {
      virtualized: true,
      getVisibleTurn(turnItems) {
        return resolveReadOnlyVisibleTurn({
          scroller,
          column,
          turns: turnItems,
          rowIndex,
          virtualized: true,
          virtualizer: virtualizerStub as never,
        });
      },
      scrollToTurn(turn, options) {
        const idx = findReadOnlyTurnRowIndex(rowIndex, turn);
        if (idx < 0) return false;
        const inset = options?.insetPx ?? 24;
        scroller.scrollTop = idx * rowHeight - inset;
        alignedCalls.push(turn);
        options?.onAligned?.();
        return true;
      },
      cancelPendingAlign: vi.fn(),
    };

    // Starting at floor -> Turn 100 is active, Turn 1 and Turn 50 are NOT mounted.
    expect(readSideChatVisibleTurn(scroller, column, turns, controller)).toBe(100);
    expect(mountedRange().start).toBeGreaterThan(150);

    // Jump to unmounted FIRST turn (Turn 1 -> row 0, clamped to scrollTop = 0).
    const onAlignedFirst = vi.fn();
    expect(
      scrollSideChatToTurn(scroller, column, 1, { controller, onAligned: onAlignedFirst }),
    ).toBe(true);
    expect(scroller.scrollTop).toBe(0);
    expect(onAlignedFirst).toHaveBeenCalledTimes(1);
    expect(readSideChatVisibleTurn(scroller, column, turns, controller)).toBe(1);

    // Jump to unmounted MIDDLE turn (Turn 50 -> row 98 -> 98 * 150 - 24 = 14676).
    const onAlignedMid = vi.fn();
    expect(
      scrollSideChatToTurn(scroller, column, 50, { controller, onAligned: onAlignedMid }),
    ).toBe(true);
    expect(scroller.scrollTop).toBe(98 * rowHeight - 24);
    expect(onAlignedMid).toHaveBeenCalledTimes(1);
    expect(readSideChatVisibleTurn(scroller, column, turns, controller)).toBe(50);

    // Jump to unmounted LAST turn (Turn 100 -> row 198 -> clamped to floor = 29600).
    const onAlignedLast = vi.fn();
    expect(
      scrollSideChatToTurn(scroller, column, 100, { controller, onAligned: onAlignedLast }),
    ).toBe(true);
    expect(scroller.scrollTop).toBe(scrollHeight - clientHeight);
    expect(onAlignedLast).toHaveBeenCalledTimes(1);
    expect(readSideChatVisibleTurn(scroller, column, turns, controller)).toBe(100);
    expect(alignedCalls).toEqual([1, 50, 100]);

    dom.window.close();
  });

  it("supports virtualized wrapper DOM ([data-index] > [data-chat-turn]) in direct-DOM fallback", () => {
    const dom = new JSDOM(`
      <div id="scroll">
        <div id="column">
          <div data-index="0"><div data-chat-turn="1">Turn 1</div></div>
          <div data-index="1"><div data-chat-turn="2">Turn 2</div></div>
        </div>
      </div>
    `);
    vi.stubGlobal("HTMLElement", dom.window.HTMLElement);
    const scroller = dom.window.document.getElementById("scroll") as HTMLElement;
    const column = dom.window.document.getElementById("column") as HTMLElement;
    const turnEls = Array.from(column.querySelectorAll<HTMLElement>("[data-chat-turn]"));

    Object.defineProperty(scroller, "clientHeight", { value: 400, configurable: true });
    Object.defineProperty(scroller, "scrollHeight", { value: 1200, configurable: true });
    scroller.scrollTop = 100;
    scroller.getBoundingClientRect = () =>
      ({ top: 0, bottom: 400, left: 0, right: 400, width: 400, height: 400 }) as DOMRect;
    turnEls[0]!.getBoundingClientRect = () =>
      ({ top: -100, bottom: 200, left: 0, right: 400, width: 400, height: 300 }) as DOMRect;
    turnEls[1]!.getBoundingClientRect = () =>
      ({ top: 200, bottom: 900, left: 0, right: 400, width: 400, height: 700 }) as DOMRect;

    const turns: TurnNavigationItem[] = [
      { turn: 1, anchorKey: "u1", prompt: "One", response: "" },
      { turn: 2, anchorKey: "u2", prompt: "Two", response: "" },
    ];
    expect(readSideChatVisibleTurn(scroller, column, turns)).toBe(1);
    expect(scrollSideChatToTurn(scroller, column, 2)).toBe(true);
    expect(scroller.scrollTop).toBe(276); // 100 + (200 - 0 - 24)
    dom.window.close();
  });
});

describe("use-read-only-scroll virtualized reading position persistence", () => {
  it("saves and restores reading position across switches, shifted turnIds, and folded turns", () => {
    const scope = {} as UiConversation;
    const key = '["sidechat:c1",1]';
    const initialTurnIds = ["tid-1", "tid-2", "tid-3"];
    const rows = [
      makeNodeRow("u1", 1),
      makeNodeRow("a1", 1, "response"),
      makeNodeRow("u2", 2),
      makeNodeRow("a2", 2, "response"),
      makeNodeRow("u3", 3),
    ];
    const rowIndex = buildReadOnlyRowIndex(rows);

    const scrollEl = { clientHeight: 500, scrollTop: 360 } as unknown as HTMLElement;
    const visible: ReadOnlyVisibleRowSnapshot = {
      index: 3,
      row: rows[3]!,
      anchorKey: "a2",
      turn: 2,
      offsetFromViewportTop: -40,
      turnOffsetFromViewportTop: -160,
    };

    const scrollToAnchorKey = vi.fn(() => true);
    const scrollToTurn = vi.fn(() => true);
    const controller: ReadOnlyScrollTarget = {
      rowIndex,
      getVisibleRowAtOffset: () => visible,
      scrollToAnchorKey,
      scrollToTurn,
    };

    const captured = captureReadOnlyReadingPosition(scrollEl, controller, initialTurnIds);
    expect(captured).toEqual({
      turnId: "tid-2",
      anchorKey: "a2",
      anchorOffset: -40,
      offset: -160,
    });

    saveReadOnlyPosition(scope, key, captured);
    expect(readSavedReadOnlyPosition(scope, key)).toEqual(captured);

    // 1. Reopening with unchanged turnIds restores exact row anchorKey + anchorOffset.
    expect(
      restoreReadOnlyReadingPosition(
        controller,
        initialTurnIds,
        readSavedReadOnlyPosition(scope, key),
      ),
    ).toBe(true);
    expect(scrollToAnchorKey).toHaveBeenCalledWith("a2", -40);
    expect(scrollToTurn).not.toHaveBeenCalled();

    // 2. Reopening after older history prepended (display turn numbers shifted, seq/anchorKey shifted)
    // falls back cleanly to turnId -> shifted turn number with offsetInTurnPx = 160.
    scrollToAnchorKey.mockClear();
    const shiftedTurnIds = ["tid-old-1", "tid-old-2", "tid-1", "tid-2", "tid-3"];
    const shiftedRows = [
      makeNodeRow("u-old-1", 1),
      makeNodeRow("u-old-2", 2),
      makeNodeRow("u1-newseq", 3),
      makeNodeRow("u2-newseq", 4),
      makeNodeRow("a2-newseq", 4, "response"),
      makeNodeRow("u3-newseq", 5),
    ];
    const shiftedController: ReadOnlyScrollTarget = {
      rowIndex: buildReadOnlyRowIndex(shiftedRows),
      getVisibleRowAtOffset: () => null,
      scrollToAnchorKey,
      scrollToTurn,
    };

    expect(
      restoreReadOnlyReadingPosition(
        shiftedController,
        shiftedTurnIds,
        readSavedReadOnlyPosition(scope, key),
      ),
    ).toBe(true);
    expect(scrollToAnchorKey).not.toHaveBeenCalled();
    expect(scrollToTurn).toHaveBeenCalledWith(4, { offsetInTurnPx: 160 });

    // 3. Leaving at scrollTop === 0 captures null and clears saved position.
    expect(
      captureReadOnlyReadingPosition(
        { clientHeight: 500, scrollTop: 0 } as unknown as HTMLElement,
        controller,
        initialTurnIds,
      ),
    ).toBeNull();
    saveReadOnlyPosition(scope, key, null);
    expect(readSavedReadOnlyPosition(scope, key)).toBeUndefined();
  });

  it("evicts oldest saved reading positions past the 64-entry LRU cap", () => {
    const scope = {} as UiConversation;
    for (let i = 0; i < 65; i += 1) {
      saveReadOnlyPosition(scope, `key-${i}`, { turnId: `tid-${i}`, offset: -i });
    }
    expect(readSavedReadOnlyPosition(scope, "key-0")).toBeUndefined();
    expect(readSavedReadOnlyPosition(scope, "key-1")).toEqual({ turnId: "tid-1", offset: -1 });
    expect(readSavedReadOnlyPosition(scope, "key-64")).toEqual({ turnId: "tid-64", offset: -64 });
  });
});

function installDomGlobals(dom: JSDOM): void {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.stubGlobal("window", dom.window);
  vi.stubGlobal("document", dom.window.document);
  vi.stubGlobal("HTMLElement", dom.window.HTMLElement);
  vi.stubGlobal("Element", dom.window.Element);
  vi.stubGlobal("Node", dom.window.Node);
  vi.stubGlobal("Event", dom.window.Event);
  vi.stubGlobal("KeyboardEvent", dom.window.KeyboardEvent);
  vi.stubGlobal("navigator", { platform: "MacIntel", userAgent: "Mac" });
  vi.stubGlobal("getComputedStyle", dom.window.getComputedStyle.bind(dom.window));
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  const raf = (cb: FrameRequestCallback) => {
    cb(0);
    return 1;
  };
  Object.defineProperty(dom.window, "requestAnimationFrame", { configurable: true, value: raf });
  Object.defineProperty(dom.window, "cancelAnimationFrame", {
    configurable: true,
    value: () => {},
  });
  dom.window.Element.prototype.scrollIntoView = () => {};
  vi.stubGlobal("requestAnimationFrame", raf);
  vi.stubGlobal("cancelAnimationFrame", () => {});
}

describe("ReadOnlyChatView cross-viewport selection row pinning", () => {
  it("pins selection anchor and range across viewport scrolls and releases immediately on collapse", () => {
    const dom = new JSDOM(
      `<div id="column">
        <div data-index="2"><span id="start">Row 2 text</span></div>
        <div data-index="50"><span id="end">Row 50 text</span></div>
      </div>`,
    );
    const doc = dom.window.document;
    const column = doc.getElementById("column") as HTMLElement;
    const startText = doc.getElementById("start")!.firstChild!;
    const endText = doc.getElementById("end")!.firstChild!;

    // 1. Anchored at row 2, viewport scrolled to rows 45..55 -> row 2 remains in rangeExtractor.
    const singleRowRange = doc.createRange();
    singleRowRange.setStart(startText, 0);
    singleRowRange.setEnd(startText, 5);
    const anchoredSelection = {
      isCollapsed: false,
      rangeCount: 1,
      anchorNode: startText,
      focusNode: startText,
      getRangeAt: () => singleRowRange,
    };
    const pinnedSingle = resolveReadOnlySelectionRowRange(anchoredSelection, column, 100);
    expect(pinnedSingle).toEqual({ start: 2, end: 2, anchorIndex: 2 });
    const baseViewport = [45, 46, 47, 48, 49, 50, 51, 52, 53, 54, 55];
    expect(extractReadOnlyVirtualRange(baseViewport, pinnedSingle, 100)).toEqual([
      2, 45, 46, 47, 48, 49, 50, 51, 52, 53, 54, 55,
    ]);

    // 2. Cross-viewport drag from row 2 to row 50 -> continuous 2..50 stays pinned.
    const spanningRange = doc.createRange();
    spanningRange.setStart(startText, 0);
    spanningRange.setEnd(endText, 5);
    const spanningSelection = {
      isCollapsed: false,
      rangeCount: 1,
      anchorNode: startText,
      focusNode: endText,
      getRangeAt: () => spanningRange,
    };
    const pinnedSpan = resolveReadOnlySelectionRowRange(spanningSelection, column, 100);
    expect(pinnedSpan).toEqual({ start: 2, end: 50, anchorIndex: 2 });
    const mergedSpan = extractReadOnlyVirtualRange(baseViewport, pinnedSpan, 100);
    expect(mergedSpan[0]).toBe(2);
    expect(mergedSpan).toContain(25);
    expect(mergedSpan).toContain(50);
    expect(mergedSpan.at(-1)).toBe(55);

    // 3. Huge cross-viewport spans (>200 rows) remain 100% contiguous so native Cmd+C never drops middle text.
    const fullSpan = extractReadOnlyVirtualRange(
      [295, 296, 297, 298, 299],
      { start: 2, end: 299, anchorIndex: 2 },
      300,
    );
    expect(fullSpan).toEqual(Array.from({ length: 298 }, (_, idx) => idx + 2));

    // 4. Collapsed selection releases all 298 pinned rows immediately back to viewport only.
    expect(extractReadOnlyVirtualRange([295, 296, 297, 298, 299], null, 300)).toEqual([
      295, 296, 297, 298, 299,
    ]);

    // 4. Collapsed selection releases pinned rows immediately.
    const collapsed = resolveReadOnlySelectionRowRange(
      { ...spanningSelection, isCollapsed: true },
      column,
      100,
    );
    expect(collapsed).toBeNull();
    expect(extractReadOnlyVirtualRange(baseViewport, collapsed, 100)).toEqual(baseViewport);

    dom.window.close();
  });

  it("reacts to document selectionchange inside useReadOnlyVirtualizer and releases row 2 on collapse", async () => {
    const dom = new JSDOM(`<!doctype html><html><body><div id="host"></div></body></html>`);
    installDomGlobals(dom);
    const doc = dom.window.document;
    const host = doc.getElementById("host") as HTMLDivElement;

    const rows: ChatVirtualRow[] = Array.from({ length: 80 }, (_, index) =>
      makeNodeRow(`node-${index}`, Math.floor(index / 2) + 1),
    );
    const rowHeight = 100;
    const clientHeight = 400;
    let scrollTop = 0;
    let controllerRefValue: ReadOnlyScrollController | null = null;
    let listEl: HTMLDivElement | null = null;
    let columnEl: HTMLDivElement | null = null;

    function Harness() {
      const listRef = useRef<HTMLDivElement>(null);
      const columnRef = useRef<HTMLDivElement>(null);
      const topChromeRef = useRef<HTMLDivElement>(null);
      const controller = useReadOnlyVirtualizer({
        readOnlyId: "ro:selection-test",
        rows,
        listRef,
        columnRef,
        topChromeRef,
        hasTopChrome: false,
      });
      controllerRefValue = controller;
      const items = controller.virtualizer.getVirtualItems();
      return createElement(
        "div",
        {
          ref: (node: HTMLDivElement | null) => {
            listRef.current = node;
            listEl = node;
            if (node !== null) {
              node.style.overflowY = "auto";
              Object.defineProperty(node, "clientHeight", {
                configurable: true,
                get: () => clientHeight,
              });
              Object.defineProperty(node, "scrollHeight", {
                configurable: true,
                get: () => rows.length * rowHeight,
              });
              Object.defineProperty(node, "scrollTop", {
                configurable: true,
                get: () => scrollTop,
                set: (value: number) => {
                  scrollTop = Math.max(0, value);
                },
              });
              node.getBoundingClientRect = () =>
                ({
                  top: 0,
                  bottom: clientHeight,
                  left: 0,
                  right: 500,
                  width: 500,
                  height: clientHeight,
                }) as DOMRect;
            }
          },
        },
        createElement(
          "div",
          {
            ref: (node: HTMLDivElement | null) => {
              columnRef.current = node;
              columnEl = node;
            },
          },
          createElement("div", { ref: topChromeRef }),
          ...items.map((item) =>
            createElement(
              "div",
              { key: item.key, "data-index": item.index },
              createElement("span", null, `Row ${item.index}`),
            ),
          ),
        ),
      );
    }

    const root: Root = createRoot(host);
    await act(async () => {
      root.render(createElement(Harness));
    });

    expect(controllerRefValue?.virtualized).toBe(true);
    const row2Span = columnEl!.querySelector<HTMLElement>('[data-index="2"] span')!;
    expect(row2Span).not.toBeNull();

    // Anchor a non-collapsed selection inside row 2.
    const range = doc.createRange();
    range.setStart(row2Span.firstChild!, 0);
    range.setEnd(row2Span.firstChild!, 4);
    let currentSelection: {
      isCollapsed: boolean;
      rangeCount: number;
      anchorNode: Node | null;
      focusNode: Node | null;
      getRangeAt: () => Range;
    } = {
      isCollapsed: false,
      rangeCount: 1,
      anchorNode: row2Span.firstChild,
      focusNode: row2Span.firstChild,
      getRangeAt: () => range,
    };
    Object.defineProperty(doc, "getSelection", {
      configurable: true,
      value: () => currentSelection,
    });

    await act(async () => {
      doc.dispatchEvent(new dom.window.Event("selectionchange"));
    });

    // Scroll far down to row 50 (scrollTop = 5000).
    await act(async () => {
      scrollTop = 5000;
      listEl!.dispatchEvent(new dom.window.Event("scroll"));
    });

    const mountedAfterScroll = controllerRefValue!.virtualizer
      .getVirtualItems()
      .map((item) => item.index);
    expect(mountedAfterScroll).toContain(2);
    expect(mountedAfterScroll.some((index) => index >= 45)).toBe(true);

    // Collapse selection -> row 2 is released immediately.
    currentSelection = { ...currentSelection, isCollapsed: true };
    await act(async () => {
      doc.dispatchEvent(new dom.window.Event("selectionchange"));
    });

    const mountedAfterCollapse = controllerRefValue!.virtualizer
      .getVirtualItems()
      .map((item) => item.index);
    expect(mountedAfterCollapse).not.toContain(2);

    await act(async () => {
      root.unmount();
    });
    dom.window.close();
  });
});

describe("ReadOnlyChatView virtualized in-view find (unmounted history)", () => {
  function makeMockModel(turnCount: number) {
    const rows: ChatVirtualRow[] = [];
    const nodes = new Map<string, ChatNode>();
    const groups = new Map<
      GroupKey,
      { readonly members: readonly { readonly kind: "node"; readonly key: NodeKey }[] }
    >();

    for (let turn = 1; turn <= turnCount; turn += 1) {
      const userKey = `u-${turn}`;
      const assistantKey = `a-${turn}`;
      rows.push(makeNodeRow(userKey, turn));
      nodes.set(userKey, {
        key: userKey,
        kind: "user",
        id: userKey,
        anchorSeq: turn * 10,
        location: { kind: "turn", turn: { turn, status: "closed", data: undefined as never } },
        data: {
          seq: turn * 10,
          content: [{ type: "text", text: `User prompt for turn ${turn}` }],
        },
      } as unknown as ChatNode);

      if (turn === 80) {
        const groupKey = "g-80" as GroupKey;
        const stepKey = "step-80-secret" as NodeKey;
        rows.push(makeGroupRow(groupKey, turn));
        groups.set(groupKey, { members: [{ kind: "node", key: stepKey }] });
        nodes.set(stepKey, {
          key: stepKey,
          kind: "assistant-step",
          id: stepKey,
          anchorSeq: turn * 10 + 1,
          location: { kind: "turn", turn: { turn, status: "closed", data: undefined as never } },
          data: {
            blocks: [{ kind: "text", text: "Collapsed process needle inside turn 80" }],
          },
        } as unknown as ChatNode);
      }

      rows.push(makeNodeRow(assistantKey, turn, "response"));
      nodes.set(assistantKey, {
        key: assistantKey,
        kind: "assistant-step",
        id: assistantKey,
        anchorSeq: turn * 10 + 2,
        location: { kind: "turn", turn: { turn, status: "closed", data: undefined as never } },
        data: {
          blocks: [
            {
              kind: "text",
              text:
                turn === 80
                  ? "Unmounted answer needle-turn-80 with details"
                  : `Standard assistant reply ${turn}`,
            },
          ],
        },
      } as unknown as ChatNode);
    }

    const nodeStore = {
      get: (key: string) => nodes.get(key) as never,
    } as unknown as ChatNodeStore;

    const groupedView = {
      groupSource: (groupKey: GroupKey) => {
        const entry = groups.get(groupKey);
        return entry === undefined
          ? undefined
          : { getSnapshot: () => entry, subscribe: () => () => {} };
      },
    } as unknown as ConversationGroupedView<"chat">;

    return { rows, nodeStore, groupedView };
  }

  it("matches unmounted turn 80 messages and collapsed group members without hijacking main ChatView shortcuts", () => {
    const { rows, nodeStore, groupedView } = makeMockModel(100);

    const directResult = searchReadOnlyRows({
      rows,
      groupedView,
      nodeStore,
      query: "needle-turn-80",
    });
    expect(directResult.totalMatches).toBe(1);
    const directTarget = resolveReadOnlyFindTarget(directResult.hits, 0);
    expect(directTarget).not.toBeNull();
    expect(directTarget!.nodeKey).toBe("a-80");
    expect(directTarget!.rowIndex).toBe(
      rows.findIndex((row) => row.kind === "node" && row.nodeKey === "a-80"),
    );

    const groupedResult = searchReadOnlyRows({
      rows,
      groupedView,
      nodeStore,
      query: "Collapsed process needle",
    });
    expect(groupedResult.totalMatches).toBe(1);
    const groupedTarget = resolveReadOnlyFindTarget(groupedResult.hits, 0);
    expect(groupedTarget).not.toBeNull();
    expect(groupedTarget!.nodeKey).toBe("step-80-secret");
    expect(groupedTarget!.groupKeyToExpand).toBe("g-80");

    // Verify shortcut scoping never hijacks main ChatView when focus is outside frameEl.
    const dom = new JSDOM(`
      <div id="main-chat" data-chat-find-scope><textarea id="composer"></textarea><div id="main-text">Main</div></div>
      <div id="readonly-frame"><button id="ro-btn">Inside</button><span id="ro-text">Selected read-only text</span></div>
    `);
    const doc = dom.window.document;
    const composer = doc.getElementById("composer") as HTMLElement;
    const mainText = doc.getElementById("main-text") as HTMLElement;
    const frame = doc.getElementById("readonly-frame") as HTMLElement;
    const roBtn = doc.getElementById("ro-btn") as HTMLElement;
    const roText = doc.getElementById("ro-text")!.firstChild!;
    const roSelection = { isCollapsed: false, anchorNode: roText };

    composer.focus();
    expect(
      shouldHandleReadOnlyFindKeyEvent({
        event: { target: composer },
        doc,
        frameEl: frame,
        lastPointerInside: false,
      }),
    ).toBe(false);

    // Even when a non-collapsed selection lingers inside the read-only view, focus in main ChatView
    // input or another [data-chat-find-scope] must NOT be hijacked.
    expect(
      shouldHandleReadOnlyFindKeyEvent({
        event: { target: composer },
        doc,
        frameEl: frame,
        lastPointerInside: true,
        selection: roSelection,
      }),
    ).toBe(false);
    expect(
      shouldHandleReadOnlyFindKeyEvent({
        event: { target: mainText },
        doc,
        frameEl: frame,
        lastPointerInside: true,
        selection: roSelection,
      }),
    ).toBe(false);

    // When focus is on document.body (not another control or scope), selection still owns shortcuts.
    composer.blur();
    expect(
      shouldHandleReadOnlyFindKeyEvent({
        event: { target: doc.body },
        doc,
        frameEl: frame,
        lastPointerInside: false,
        selection: roSelection,
      }),
    ).toBe(true);

    roBtn.focus();
    expect(
      shouldHandleReadOnlyFindKeyEvent({
        event: { target: roBtn },
        doc,
        frameEl: frame,
        lastPointerInside: true,
      }),
    ).toBe(true);

    dom.window.close();
  });

  it("searches reasoning rows/members without double counting and covers tool-call, turn-error, compaction, and plan nodes", () => {
    const splitNodeKey = "a-split" as NodeKey;
    const toolKey = "t-bash" as NodeKey;
    const errorKey = "e-turn" as NodeKey;
    const compactKey = "c-summary" as NodeKey;
    const planKey = "p-plan" as NodeKey;
    const groupKey = "g-proc" as GroupKey;

    const rows: ChatVirtualRow[] = [
      makeGroupRow(groupKey, 1),
      makeNodeRow(splitNodeKey, 1, "response"),
      makeNodeRow(errorKey, 1),
      makeNodeRow(compactKey, 2),
      makeNodeRow(planKey, 2),
    ];
    const nodes = new Map<string, ChatNode>([
      [
        splitNodeKey,
        {
          key: splitNodeKey,
          kind: "assistant-step",
          id: splitNodeKey,
          anchorSeq: 10,
          location: { kind: "turn", turn: { turn: 1, status: "closed", data: undefined as never } },
          data: {
            blocks: [
              { kind: "reasoning", text: "Internal reasoning needle-alpha checking bounds" },
              { kind: "text", text: "Final answer needle-beta confirmed" },
            ],
          },
        } as unknown as ChatNode,
      ],
      [
        toolKey,
        {
          key: toolKey,
          kind: "tool-call",
          id: toolKey,
          anchorSeq: 11,
          location: { kind: "turn", turn: { turn: 1, status: "closed", data: undefined as never } },
          data: {
            root: {
              kind: "tool-result",
              name: "exec_command",
              call: { name: "exec_command", argsRaw: '{"cmd":"rg needle-cmd src/"}' },
              output: "matched tool-output-needle in main.ts",
            },
          },
        } as unknown as ChatNode,
      ],
      [
        errorKey,
        {
          key: errorKey,
          kind: "turn-error",
          id: errorKey,
          anchorSeq: 12,
          location: { kind: "turn", turn: { turn: 1, status: "closed", data: undefined as never } },
          data: { message: "Fatal turn-error-needle timeout" },
        } as unknown as ChatNode,
      ],
      [
        compactKey,
        {
          key: compactKey,
          kind: "compaction",
          id: compactKey,
          anchorSeq: 20,
          location: { kind: "turn", turn: { turn: 2, status: "closed", data: undefined as never } },
          data: { summary: "Compacted compaction-needle summary" },
        } as unknown as ChatNode,
      ],
      [
        planKey,
        {
          key: planKey,
          kind: "submitted-plan",
          id: planKey,
          anchorSeq: 21,
          location: { kind: "turn", turn: { turn: 2, status: "closed", data: undefined as never } },
          data: { title: "Migration Plan", markdown: "Step 1: plan-needle-gamma" },
        } as unknown as ChatNode,
      ],
    ]);

    const groupedView = {
      groupSource: (key: GroupKey) =>
        key === groupKey
          ? {
              getSnapshot: () => ({
                members: [
                  { kind: "node", key: splitNodeKey, groupPart: "reasoning" },
                  { kind: "node", key: toolKey },
                ],
              }),
              subscribe: () => () => {},
            }
          : undefined,
    } as unknown as ConversationGroupedView<"chat">;
    const nodeStore = { get: (key: string) => nodes.get(key) as never } as unknown as ChatNodeStore;

    // 1. Reasoning member inside collapsed group is found once (never matched by answer row).
    const rRes = searchReadOnlyRows({ rows, groupedView, nodeStore, query: "needle-alpha" });
    expect(rRes.totalMatches).toBe(1);
    expect(rRes.hits[0]?.groupKeyToExpand).toBe(groupKey);
    expect(rRes.hits[0]?.nodeKey).toBe(splitNodeKey);

    // 2. Answer row is found once (never double-counted by reasoning member).
    const aRes = searchReadOnlyRows({ rows, groupedView, nodeStore, query: "needle-beta" });
    expect(aRes.totalMatches).toBe(1);
    expect(aRes.hits[0]?.groupKeyToExpand).toBeUndefined();
    expect(aRes.hits[0]?.nodeKey).toBe(splitNodeKey);

    // 3. Tool command args & tool output are both searchable inside process groups.
    expect(
      searchReadOnlyRows({ rows, groupedView, nodeStore, query: "needle-cmd" }).totalMatches,
    ).toBe(1);
    expect(
      searchReadOnlyRows({ rows, groupedView, nodeStore, query: "tool-output-needle" })
        .totalMatches,
    ).toBe(1);

    // 4. Turn error, compaction summary, and submitted plan are searchable.
    expect(
      searchReadOnlyRows({ rows, groupedView, nodeStore, query: "turn-error-needle" }).totalMatches,
    ).toBe(1);
    expect(
      searchReadOnlyRows({ rows, groupedView, nodeStore, query: "compaction-needle" }).totalMatches,
    ).toBe(1);
    expect(
      searchReadOnlyRows({ rows, groupedView, nodeStore, query: "plan-needle-gamma" }).totalMatches,
    ).toBe(1);

    // 5. Shared keyword across split reasoning + response preserves distinct (nodeKey, groupPart)
    // identity for hit 1/2 (reasoning) and hit 2/2 (response) and never falls back across parts.
    const sharedRes = searchReadOnlyRows({ rows, groupedView, nodeStore, query: "needle" });
    const splitHits = sharedRes.hits.filter((h) => h.nodeKey === splitNodeKey);
    expect(splitHits).toHaveLength(2);
    expect(splitHits[0]?.groupPart).toBe("reasoning");
    expect(splitHits[1]?.groupPart).toBe("response");

    const targetReasoning = resolveReadOnlyFindTarget(splitHits, 0)!;
    const targetResponse = resolveReadOnlyFindTarget(splitHits, 1)!;
    expect(targetReasoning.groupPart).toBe("reasoning");
    expect(targetResponse.groupPart).toBe("response");
    expect(targetReasoning.occurrenceInMessage).toBe(0);
    expect(targetResponse.occurrenceInMessage).toBe(0);

    const dom = new JSDOM(`
      <div id="col">
        <div data-chat-node-key="a-split" data-chat-group-part="reasoning" data-chat-seq="10">Internal reasoning needle-alpha</div>
        <div data-chat-node-key="a-split" data-chat-group-part="response" data-chat-seq="10">Final answer needle-beta</div>
      </div>
    `);
    const reasoningEl = dom.window.document.querySelector('[data-chat-group-part="reasoning"]')!;
    const responseEl = dom.window.document.querySelector('[data-chat-group-part="response"]')!;
    expect(matchesReadOnlyTargetElement(reasoningEl, targetReasoning)).toBe(true);
    expect(matchesReadOnlyTargetElement(responseEl, targetReasoning)).toBe(false);
    expect(matchesReadOnlyTargetElement(responseEl, targetResponse)).toBe(true);
    expect(matchesReadOnlyTargetElement(reasoningEl, targetResponse)).toBe(false);

    const domMatches = [
      { messageEl: reasoningEl, seq: 10, occurrenceInMessage: 0 },
      { messageEl: responseEl, seq: 10, occurrenceInMessage: 0 },
    ];
    expect(selectReadOnlyActiveDomMatch(domMatches, targetReasoning)?.messageEl).toBe(reasoningEl);
    expect(selectReadOnlyActiveDomMatch(domMatches, targetResponse)?.messageEl).toBe(responseEl);

    // If reasoning is still unmounted while response is mounted, targetReasoning must NOT fall back to response!
    const responseOnlyMatches = [{ messageEl: responseEl, seq: 10, occurrenceInMessage: 0 }];
    expect(selectReadOnlyActiveDomMatch(responseOnlyMatches, targetReasoning)).toBeNull();

    dom.window.close();
  });

  it("opens on scoped Cmd+F, scrolls to unmounted Turn 80 via scrollToRowIndex, and mounts the target row", async () => {
    const dom = new JSDOM(
      `<!doctype html><html><body><div id="main-chat"><input id="main-input" /></div><div id="host"></div></body></html>`,
    );
    installDomGlobals(dom);
    const doc = dom.window.document;
    const host = doc.getElementById("host") as HTMLDivElement;
    const mainInput = doc.getElementById("main-input") as HTMLInputElement;

    const { rows, nodeStore, groupedView } = makeMockModel(100);
    const expectedTurn80RowIndex = rows.findIndex(
      (row) => row.kind === "node" && row.nodeKey === "a-80",
    );
    const expectedGroup80RowIndex = rows.findIndex(
      (row) => row.kind === "group" && row.groupKey === "g-80",
    );
    const virtualUiState = new ChatVirtualUiState();
    const mountedIndexes = new Set<number>([0, 1, 2, 3, 4]);
    const scrollToRowIndex = vi.fn((index: number) => {
      mountedIndexes.clear();
      mountedIndexes.add(index);
      return true;
    });

    let findState: ChatFindState | null = null;
    let revealedKey: string | undefined;

    function FindHarness() {
      const frameRef = useRef<HTMLDivElement>(null);
      const columnRef = useRef<HTMLDivElement>(null);
      const scrollControllerRef = useRef({ scrollToRowIndex });
      const find = useReadOnlyFind({
        readOnlyId: "ro:find-test",
        enabled: true,
        rows,
        groupedView,
        nodeStore,
        frameRef,
        columnRef,
        scrollControllerRef,
        virtualUiState,
        virtualWindowKey: Array.from(mountedIndexes).join(","),
        onRevealNodeKey: (key) => {
          revealedKey = key;
        },
      });
      findState = find;
      return createElement(
        "div",
        { ref: frameRef, id: "ro-frame" },
        createElement("button", { id: "ro-focus", type: "button" }, "Focus"),
        createElement(
          "div",
          { ref: columnRef },
          ...Array.from(mountedIndexes).map((idx) => {
            const row = rows[idx];
            return createElement(
              "div",
              { key: idx, "data-index": idx },
              row?.kind === "node"
                ? createElement("div", {
                    "data-chat-node-key": row.nodeKey,
                    "data-chat-flow-kind": row.nodeKind,
                  })
                : null,
            );
          }),
        ),
      );
    }

    const root: Root = createRoot(host);
    await act(async () => {
      root.render(createElement(FindHarness));
    });

    // Cmd+F while main ChatView input has focus must NOT open ReadOnly find bar.
    mainInput.focus();
    await act(async () => {
      dom.window.dispatchEvent(
        new dom.window.KeyboardEvent("keydown", {
          key: "f",
          code: "KeyF",
          metaKey: true,
          cancelable: true,
        }),
      );
    });
    expect(findState!.open).toBe(false);

    // Cmd+F while ReadOnly frame has focus opens ReadOnly find bar.
    const roFocusBtn = doc.getElementById("ro-focus") as HTMLButtonElement;
    roFocusBtn.focus();
    await act(async () => {
      dom.window.dispatchEvent(
        new dom.window.KeyboardEvent("keydown", {
          key: "f",
          code: "KeyF",
          metaKey: true,
          cancelable: true,
        }),
      );
    });
    expect(findState!.open).toBe(true);

    // Query targeting unmounted Turn 80 triggers scrollToRowIndex(expectedTurn80RowIndex).
    await act(async () => {
      findState!.setQuery("needle-turn-80");
    });
    expect(findState!.totalMatches).toBe(1);
    expect(findState!.activeIndex).toBe(0);
    expect(scrollToRowIndex).toHaveBeenCalledWith(expectedTurn80RowIndex, { align: "center" });
    expect(mountedIndexes.has(expectedTurn80RowIndex)).toBe(true);

    // Query targeting collapsed process group inside Turn 80 opens the group, sets revealNodeKey, and scrolls.
    scrollToRowIndex.mockClear();
    await act(async () => {
      findState!.setQuery("Collapsed process needle");
    });
    expect(findState!.totalMatches).toBe(1);
    expect(virtualUiState.isGroupOpen("g-80")).toBe(true);
    expect(revealedKey).toBe("step-80-secret");
    expect(scrollToRowIndex).toHaveBeenCalledWith(expectedGroup80RowIndex, { align: "center" });

    await act(async () => {
      root.unmount();
    });
    dom.window.close();
  });

  it("reports onScrollWrite when scrollToBottom runs in non-virtualized mode", async () => {
    const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>");
    vi.stubGlobal("window", dom.window);
    vi.stubGlobal("document", dom.window.document);
    vi.stubGlobal("HTMLElement", dom.window.HTMLElement);
    vi.stubGlobal("Node", dom.window.Node);
    vi.stubGlobal("Element", dom.window.Element);

    const host = dom.window.document.getElementById("root") as HTMLElement;
    const rows = [makeNodeRow("u1", 1), makeNodeRow("a1", 1, "response")];
    const writes: Array<{ target: number; cause: string }> = [];
    let controller: ReadOnlyScrollController | null = null;
    let listEl: HTMLDivElement | null = null;

    const root: Root = createRoot(host);
    await act(async () => {
      root.render(
        createElement(NonVirtualizedHarness, {
          rows,
          onController: (value) => {
            controller = value;
          },
          onListElement: (value) => {
            listEl = value;
          },
          onScrollWrite: (target, cause) => {
            writes.push({ target, cause });
          },
        }),
      );
    });

    expect(controller!.virtualized).toBe(false);
    Object.defineProperty(listEl!, "scrollHeight", { value: 1200, configurable: true });
    Object.defineProperty(listEl!, "clientHeight", { value: 300, configurable: true });

    controller!.scrollToBottom();
    expect(listEl!.scrollTop).toBe(900);
    expect(writes).toEqual([{ target: 900, cause: "follow" }]);

    await act(async () => {
      root.unmount();
    });
    dom.window.close();
  });
});
