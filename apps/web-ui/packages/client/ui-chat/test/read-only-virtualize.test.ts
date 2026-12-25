import { JSDOM } from "jsdom";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { GroupKey, UiConversation } from "@deepseek-ai/dsh-client-ui-conversation/client";
import type { TurnNavigationItem } from "../src/client/contract/snapshot.ts";
import {
  buildReadOnlyRowIndex,
  findReadOnlyAnchorRowIndex,
  findReadOnlyTurnRowIndex,
  isBoundedScrollElement,
  READ_ONLY_VIRTUALIZE_THRESHOLD,
  readOnlyRowAnchorKey,
  resolveReadOnlyVisibleTurn,
  shouldVirtualizeReadOnlyRows,
  type ReadOnlyRowIndex,
  type ReadOnlyVisibleRowSnapshot,
} from "../src/client/chat/use-read-only-virtualizer.ts";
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

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("use-read-only-virtualizer data index and bounded host gating", () => {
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
