import { act, createElement, useSyncExternalStore } from "react";
import { createRoot, type Root } from "react-dom/client";
import { JSDOM } from "jsdom";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ISessions, SessionReference } from "@deepseek-ai/dsh-api-session-controller/client";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import { ConversationPanel } from "../src/client/skeleton/ConversationPanel.tsx";
import {
  ConversationWidthControls,
  applyInitialConversationWidths,
  publishConversationWidths,
} from "../src/client/skeleton/ConversationWidthControls.tsx";
import { shouldAutoFocusSplitPane } from "../src/client/split/context.ts";
import { SplitPaneController } from "../src/client/split/controller.ts";
import {
  MIN_SPLIT_PANE_WIDTH,
  MULTI_PANE_EDGE_MAX_PX,
  MULTI_PANE_EDGE_MIN_PX,
  SINGLE_PANE_EDGE_MAX_PX,
  SINGLE_PANE_EDGE_MIN_PX,
  canExecuteSplitDrop,
  closePane,
  createInitialSplitState,
  equalizePaneWeights,
  focusPane,
  maxPanesForWidth,
  openInSplit,
  pruneInvalidPanes,
  resizeAdjacentPanes,
  resolveSplitDropZone,
  selectVisiblePanes,
  splitEdgeZoneWidth,
  syncMainSession,
  type RectLike,
} from "../src/client/split/state.ts";
import { THREAD_REFERENCE_MIME } from "../src/client/thread-reference.ts";

const S1 = "session-1" as SessionId;
const S2 = "session-2" as SessionId;
const S3 = "session-3" as SessionId;
const S4 = "session-4" as SessionId;

function rect(left: number, top: number, width: number, height: number): RectLike {
  return { left, top, right: left + width, bottom: top + height, width, height };
}

describe("split conversation state reducer", () => {
  it("splits left and right cleanly from a single pane and balances weights", () => {
    const initial = createInitialSplitState(S1);
    const rightSplit = openInSplit(initial, {
      sessionId: S2,
      targetPaneId: "pane-1",
      intent: "split-right",
      maxPanes: 3,
    });
    expect(rightSplit.panes.map((p) => p.sessionId)).toEqual([S1, S2]);
    expect(rightSplit.focusedPaneId).toBe("pane-2");
    expect(rightSplit.panes.map((p) => p.weight)).toEqual([0.5, 0.5]);

    const leftSplit = openInSplit(rightSplit, {
      sessionId: S3,
      targetPaneId: "pane-1",
      intent: "split-left",
      maxPanes: 3,
    });
    expect(leftSplit.panes.map((p) => p.sessionId)).toEqual([S3, S1, S2]);
    expect(leftSplit.focusedPaneId).toBe("pane-3");
    expect(leftSplit.panes.reduce((sum, p) => sum + p.weight, 0)).toBeCloseTo(1, 5);
  });

  it("deduplicates already-open sessions instead of creating duplicate panes", () => {
    const initial = createInitialSplitState(S1);
    // Dropping the sole open session onto itself is a clean no-op.
    const selfDrop = openInSplit(initial, {
      sessionId: S1,
      targetPaneId: "pane-1",
      intent: "split-right",
      maxPanes: 2,
    });
    expect(selfDrop.panes.map((p) => p.sessionId)).toEqual([S1]);

    // When [S1, S2] are open, dropping S1 on the right of pane-2 reorders to [S2, S1] and focuses S1.
    const twoPanes = openInSplit(initial, {
      sessionId: S2,
      targetPaneId: "pane-1",
      intent: "split-right",
      maxPanes: 2,
    });
    const reordered = openInSplit(twoPanes, {
      sessionId: S1,
      targetPaneId: "pane-2",
      intent: "split-right",
      maxPanes: 2,
    });
    expect(reordered.panes.map((p) => p.sessionId)).toEqual([S2, S1]);
    expect(reordered.focusedPaneId).toBe("pane-1");

    // Replacing pane-2 with S1 focuses existing S1 pane instead of duplicating S1.
    const replacedDup = openInSplit(twoPanes, {
      sessionId: S1,
      targetPaneId: "pane-2",
      intent: "replace",
      maxPanes: 2,
    });
    expect(replacedDup.panes.map((p) => p.sessionId)).toEqual([S1, S2]);
    expect(replacedDup.focusedPaneId).toBe("pane-1");
  });

  it("respects maxPanes cap by replacing the target pane when already at capacity", () => {
    const initial = createInitialSplitState(S1);
    const twoPanes = openInSplit(initial, {
      sessionId: S2,
      targetPaneId: "pane-1",
      intent: "split-right",
      maxPanes: 2,
    });
    const capped = openInSplit(twoPanes, {
      sessionId: S3,
      targetPaneId: "pane-2",
      intent: "split-right",
      maxPanes: 2,
    });
    expect(capped.panes.map((p) => p.sessionId)).toEqual([S1, S3]);
    expect(capped.focusedPaneId).toBe("pane-2");
  });

  it("focuses an existing pane on sidebar navigation or updates the focused pane for a new session", () => {
    const twoPanes = openInSplit(createInitialSplitState(S1), {
      sessionId: S2,
      targetPaneId: "pane-1",
      intent: "split-right",
      maxPanes: 2,
    });
    expect(twoPanes.focusedPaneId).toBe("pane-2");

    // Clicking S1 in sidebar focuses pane-1 without duplicating S1.
    const focusedExisting = syncMainSession(twoPanes, S1);
    expect(focusedExisting.panes.map((p) => p.sessionId)).toEqual([S1, S2]);
    expect(focusedExisting.focusedPaneId).toBe("pane-1");

    // Clicking S3 replaces the currently focused pane (pane-1).
    const navigated = syncMainSession(focusedExisting, S3);
    expect(navigated.panes.map((p) => p.sessionId)).toEqual([S3, S2]);
    expect(navigated.focusedPaneId).toBe("pane-1");
  });

  it("closes panes cleanly, promotes adjacent focus, and never closes the final pane", () => {
    let state = createInitialSplitState(S1);
    state = openInSplit(state, {
      sessionId: S2,
      targetPaneId: "pane-1",
      intent: "split-right",
      maxPanes: 3,
    });
    state = openInSplit(state, {
      sessionId: S3,
      targetPaneId: "pane-2",
      intent: "split-right",
      maxPanes: 3,
    });
    // Closing focused pane-3 promotes left neighbor pane-2.
    const afterCloseFocused = closePane(state, "pane-3");
    expect(afterCloseFocused.panes.map((p) => p.id)).toEqual(["pane-1", "pane-2"]);
    expect(afterCloseFocused.focusedPaneId).toBe("pane-2");
    expect(afterCloseFocused.panes.reduce((sum, p) => sum + p.weight, 0)).toBeCloseTo(1, 5);

    // Closing focused first pane promotes remaining pane-2.
    const focusFirst = focusPane(afterCloseFocused, "pane-1");
    const single = closePane(focusFirst, "pane-1");
    expect(single.panes.map((p) => p.id)).toEqual(["pane-2"]);
    expect(single.focusedPaneId).toBe("pane-2");

    // Final pane cannot be closed.
    expect(closePane(single, "pane-2")).toBe(single);
  });

  it("clamps divider resizing to minimum pane width and resets cleanly on equalize", () => {
    const twoPanes = openInSplit(createInitialSplitState(S1), {
      sessionId: S2,
      targetPaneId: "pane-1",
      intent: "split-right",
      maxPanes: 2,
    });
    const containerWidth = 1000;
    const resized = resizeAdjacentPanes(twoPanes, 0, 500, containerWidth, MIN_SPLIT_PANE_WIDTH);
    expect(resized.panes[0]!.weight * containerWidth).toBeCloseTo(1000 - MIN_SPLIT_PANE_WIDTH, 3);
    expect(resized.panes[1]!.weight * containerWidth).toBeCloseTo(MIN_SPLIT_PANE_WIDTH, 3);

    const reset = equalizePaneWeights(resized);
    expect(reset.panes[0]!.weight).toBeCloseTo(0.5, 5);
    expect(reset.panes[1]!.weight).toBeCloseTo(0.5, 5);
  });

  it("resizes collapsed 2-of-3 visible panes accurately on 1000px without breaching 380px minimum", () => {
    let threePanes = createInitialSplitState(S1);
    threePanes = openInSplit(threePanes, {
      sessionId: S2,
      targetPaneId: "pane-1",
      intent: "split-right",
      maxPanes: 3,
    });
    threePanes = openInSplit(threePanes, {
      sessionId: S3,
      targetPaneId: "pane-2",
      intent: "split-right",
      maxPanes: 3,
    });

    const containerWidth = 1000;
    const visibleBefore = selectVisiblePanes(threePanes.panes, "pane-3", 2);
    const visibleIds = visibleBefore.map((pane) => pane.id);
    expect(visibleIds).toEqual(["pane-2", "pane-3"]);

    // Dragging +100px moves the 2 visible panes 1:1 from 500/500px to 600/400px while keeping pane-1 untouched.
    const nudged = resizeAdjacentPanes(
      threePanes,
      1,
      100,
      containerWidth,
      MIN_SPLIT_PANE_WIDTH,
      visibleIds,
    );
    const visibleNudged = selectVisiblePanes(nudged.panes, "pane-3", 2);
    expect(visibleNudged[0]!.weight * containerWidth).toBeCloseTo(600, 3);
    expect(visibleNudged[1]!.weight * containerWidth).toBeCloseTo(400, 3);
    expect(nudged.panes[0]!.weight).toBeCloseTo(1 / 3, 5);

    // Dragging far right clamps cleanly at 620px / 380px without shrinking below MIN_SPLIT_PANE_WIDTH.
    const clamped = resizeAdjacentPanes(
      nudged,
      1,
      500,
      containerWidth,
      MIN_SPLIT_PANE_WIDTH,
      visibleIds,
    );
    const visibleClamped = selectVisiblePanes(clamped.panes, "pane-3", 2);
    expect(visibleClamped[0]!.weight * containerWidth).toBeCloseTo(
      containerWidth - MIN_SPLIT_PANE_WIDTH,
      3,
    );
    expect(visibleClamped[1]!.weight * containerWidth).toBeCloseTo(MIN_SPLIT_PANE_WIDTH, 3);
    expect(clamped.panes.reduce((sum, pane) => sum + pane.weight, 0)).toBeCloseTo(1, 5);
  });

  it("computes maxPanesForWidth and prunes invalid sessions", () => {
    expect(maxPanesForWidth(640)).toBe(1);
    expect(maxPanesForWidth(779)).toBe(1);
    expect(maxPanesForWidth(780)).toBe(2);
    expect(maxPanesForWidth(1140)).toBe(3);
    expect(maxPanesForWidth(2400)).toBe(3);

    let state = createInitialSplitState(S1);
    state = openInSplit(state, {
      sessionId: S2,
      targetPaneId: "pane-1",
      intent: "split-right",
      maxPanes: 3,
    });
    state = openInSplit(state, {
      sessionId: S4,
      targetPaneId: "pane-2",
      intent: "split-right",
      maxPanes: 3,
    });
    const pruned = pruneInvalidPanes(state, (id) => id !== S4);
    expect(pruned.panes.map((p) => p.sessionId)).toEqual([S1, S2]);
    expect(pruned.focusedPaneId).toBe("pane-2");
  });

  it("caps visible panes to current maxPanes while always keeping the focused pane visible", () => {
    let state = createInitialSplitState(S1);
    state = openInSplit(state, {
      sessionId: S2,
      targetPaneId: "pane-1",
      intent: "split-right",
      maxPanes: 3,
    });
    state = openInSplit(state, {
      sessionId: S3,
      targetPaneId: "pane-2",
      intent: "split-right",
      maxPanes: 3,
    });

    // At 780-1139px (maxPanes=2), 3 panes collapse to 2 panes containing the focused pane.
    const focusedRight = selectVisiblePanes(state.panes, "pane-3", 2);
    expect(focusedRight.map((p) => p.id)).toEqual(["pane-2", "pane-3"]);
    expect(focusedRight.reduce((sum, p) => sum + p.weight, 0)).toBeCloseTo(1, 5);

    const focusedLeft = selectVisiblePanes(state.panes, "pane-1", 2);
    expect(focusedLeft.map((p) => p.id)).toEqual(["pane-1", "pane-2"]);
    expect(focusedLeft.reduce((sum, p) => sum + p.weight, 0)).toBeCloseTo(1, 5);

    const focusedMiddle = selectVisiblePanes(state.panes, "pane-2", 2);
    expect(focusedMiddle.map((p) => p.id)).toContain("pane-2");
    expect(focusedMiddle).toHaveLength(2);

    // At < 780px (maxPanes=1), collapses to only the focused pane with full weight.
    const narrow = selectVisiblePanes(state.panes, "pane-2", 1);
    expect(narrow.map((p) => p.id)).toEqual(["pane-2"]);
    expect(narrow[0]!.weight).toBe(1);
  });

  it("gates composer autofocus to single-pane mode or the focused split pane only", () => {
    expect(shouldAutoFocusSplitPane({ isSplit: false, isFocused: false })).toBe(true);
    expect(shouldAutoFocusSplitPane({ isSplit: false, isFocused: true })).toBe(true);
    expect(shouldAutoFocusSplitPane({ isSplit: true, isFocused: true })).toBe(true);
    expect(shouldAutoFocusSplitPane({ isSplit: true, isFocused: false })).toBe(false);

    // Splitting left from [S1] marks only the new left pane focused so the right sibling cannot steal DOM focus.
    const leftSplit = openInSplit(createInitialSplitState(S1), {
      sessionId: S2,
      targetPaneId: "pane-1",
      intent: "split-left",
      maxPanes: 2,
    });
    expect(leftSplit.panes.map((p) => p.sessionId)).toEqual([S2, S1]);
    expect(
      leftSplit.panes.map((p) =>
        shouldAutoFocusSplitPane({ isSplit: true, isFocused: p.id === leftSplit.focusedPaneId }),
      ),
    ).toEqual([true, false]);
  });
});

describe("resolveSplitDropZone", () => {
  const paneRect = rect(200, 0, 1000, 800);
  const headerRect = rect(200, 0, 1000, 52);
  const composerRect = rect(350, 640, 700, 140);

  it("clamps narrow edge band width for single-pane and multi-pane layouts", () => {
    expect(splitEdgeZoneWidth(400, 1)).toBe(SINGLE_PANE_EDGE_MIN_PX);
    expect(splitEdgeZoneWidth(750, 1)).toBeCloseTo(120, 5);
    expect(splitEdgeZoneWidth(1400, 1)).toBe(SINGLE_PANE_EDGE_MAX_PX);

    expect(splitEdgeZoneWidth(400, 2)).toBe(MULTI_PANE_EDGE_MIN_PX);
    expect(splitEdgeZoneWidth(600, 2)).toBeCloseTo(96, 5);
    expect(splitEdgeZoneWidth(1200, 2)).toBe(MULTI_PANE_EDGE_MAX_PX);
  });

  it("excludes drops inside the Composer so drag-to-reference runs untouched", () => {
    expect(
      resolveSplitDropZone({
        clientX: 1180,
        clientY: 700,
        paneRect,
        composerRect: rect(350, 640, 850, 140),
        targetPaneId: "pane-1",
        paneCount: 1,
        maxPanes: 2,
      }),
    ).toBeNull();

    expect(
      resolveSplitDropZone({
        clientX: 1150,
        clientY: 200,
        paneRect,
        composerRect: null,
        targetPaneId: "pane-1",
        paneCount: 1,
        maxPanes: 2,
        insideComposerElement: true,
      }),
    ).toBeNull();
  });

  it("keeps single-pane center, left edge, and header as null (reference/sidebar safe) and triggers split-right only in the right narrow band", () => {
    // 1px inside left edge (right beside sidebar) must NEVER trigger split.
    expect(
      resolveSplitDropZone({
        clientX: 201,
        clientY: 300,
        paneRect,
        composerRect,
        headerRect,
        targetPaneId: "pane-1",
        paneCount: 1,
        maxPanes: 2,
        isFirstPane: true,
      }),
    ).toBeNull();

    // Center transcript returns null so ThreadReferenceDropTarget owns it.
    expect(
      resolveSplitDropZone({
        clientX: 700,
        clientY: 300,
        paneRect,
        composerRect,
        headerRect,
        targetPaneId: "pane-1",
        paneCount: 1,
        maxPanes: 2,
        isFirstPane: true,
      }),
    ).toBeNull();

    // Just outside right narrow band (1000px * 0.16 = 160 -> clamped to 148px -> starts at 1052px).
    expect(
      resolveSplitDropZone({
        clientX: 1050,
        clientY: 300,
        paneRect,
        composerRect,
        headerRect,
        targetPaneId: "pane-1",
        paneCount: 1,
        maxPanes: 2,
        isFirstPane: true,
      }),
    ).toBeNull();

    // Header in single pane returns null even near right corner controls.
    expect(
      resolveSplitDropZone({
        clientX: 1150,
        clientY: 24,
        paneRect,
        composerRect,
        headerRect,
        targetPaneId: "pane-1",
        paneCount: 1,
        maxPanes: 2,
        isFirstPane: true,
      }),
    ).toBeNull();

    // Inside right narrow band below header triggers split-right.
    expect(
      resolveSplitDropZone({
        clientX: 1100,
        clientY: 300,
        paneRect,
        composerRect,
        headerRect,
        targetPaneId: "pane-1",
        paneCount: 1,
        maxPanes: 2,
        isFirstPane: true,
      }),
    ).toEqual({ targetPaneId: "pane-1", intent: "split-right" });
  });

  it("handles multi-pane below cap: protects first-pane left edge, allows non-first left/right bands, header replace, and returns center body to reference", () => {
    const firstPane = rect(200, 0, 500, 800);
    const firstHeader = rect(200, 0, 500, 52);
    const secondPane = rect(700, 0, 500, 800);
    const secondHeader = rect(700, 0, 500, 52);

    // First pane left edge never triggers split-left.
    expect(
      resolveSplitDropZone({
        clientX: 210,
        clientY: 300,
        paneRect: firstPane,
        composerRect: null,
        headerRect: firstHeader,
        targetPaneId: "pane-1",
        paneCount: 2,
        maxPanes: 3,
        isFirstPane: true,
      }),
    ).toBeNull();

    // First pane right narrow band triggers split-right.
    expect(
      resolveSplitDropZone({
        clientX: 660,
        clientY: 300,
        paneRect: firstPane,
        composerRect: null,
        headerRect: firstHeader,
        targetPaneId: "pane-1",
        paneCount: 2,
        maxPanes: 3,
        isFirstPane: true,
      }),
    ).toEqual({ targetPaneId: "pane-1", intent: "split-right" });

    // Non-first pane left narrow band (500 * 0.16 = 80px) triggers split-left.
    expect(
      resolveSplitDropZone({
        clientX: 740,
        clientY: 300,
        paneRect: secondPane,
        composerRect: null,
        headerRect: secondHeader,
        targetPaneId: "pane-2",
        paneCount: 2,
        maxPanes: 3,
        isFirstPane: false,
      }),
    ).toEqual({ targetPaneId: "pane-2", intent: "split-left" });

    // Non-first pane center body returns null (returns to reference drop!).
    expect(
      resolveSplitDropZone({
        clientX: 950,
        clientY: 300,
        paneRect: secondPane,
        composerRect: null,
        headerRect: secondHeader,
        targetPaneId: "pane-2",
        paneCount: 2,
        maxPanes: 3,
        isFirstPane: false,
      }),
    ).toBeNull();

    // Non-first pane right narrow band triggers split-right.
    expect(
      resolveSplitDropZone({
        clientX: 1160,
        clientY: 300,
        paneRect: secondPane,
        composerRect: null,
        headerRect: secondHeader,
        targetPaneId: "pane-2",
        paneCount: 2,
        maxPanes: 3,
        isFirstPane: false,
      }),
    ).toEqual({ targetPaneId: "pane-2", intent: "split-right" });

    // Multi-pane Header triggers replace.
    expect(
      resolveSplitDropZone({
        clientX: 950,
        clientY: 24,
        paneRect: secondPane,
        composerRect: null,
        headerRect: secondHeader,
        targetPaneId: "pane-2",
        paneCount: 2,
        maxPanes: 3,
        isFirstPane: false,
      }),
    ).toEqual({ targetPaneId: "pane-2", intent: "replace" });
  });

  it("at maxPanes cap replaces only on Header or right narrow band and keeps center body for reference", () => {
    const secondPane = rect(700, 0, 500, 800);
    const secondHeader = rect(700, 0, 500, 52);

    // Center body still returns null for reference drop.
    expect(
      resolveSplitDropZone({
        clientX: 950,
        clientY: 300,
        paneRect: secondPane,
        composerRect: null,
        headerRect: secondHeader,
        targetPaneId: "pane-2",
        paneCount: 2,
        maxPanes: 2,
        isFirstPane: false,
      }),
    ).toBeNull();

    // Header replaces.
    expect(
      resolveSplitDropZone({
        clientX: 950,
        clientY: 24,
        paneRect: secondPane,
        composerRect: null,
        headerRect: secondHeader,
        targetPaneId: "pane-2",
        paneCount: 2,
        maxPanes: 2,
        isFirstPane: false,
      }),
    ).toEqual({ targetPaneId: "pane-2", intent: "replace" });

    // Right narrow band replaces.
    expect(
      resolveSplitDropZone({
        clientX: 1170,
        clientY: 300,
        paneRect: secondPane,
        composerRect: null,
        headerRect: secondHeader,
        targetPaneId: "pane-2",
        paneCount: 2,
        maxPanes: 2,
        isFirstPane: false,
      }),
    ).toEqual({ targetPaneId: "pane-2", intent: "replace" });

    // Narrow single-pane viewport returns null everywhere.
    expect(
      resolveSplitDropZone({
        clientX: 1170,
        clientY: 300,
        paneRect,
        composerRect,
        headerRect,
        targetPaneId: "pane-1",
        paneCount: 1,
        maxPanes: 1,
        isFirstPane: true,
      }),
    ).toBeNull();
  });
});

describe("canExecuteSplitDrop", () => {
  it("rejects lying previews on blank/hero single panes, same-session drops, and no-op reorders", () => {
    const emptySingle = createInitialSplitState(undefined);
    expect(
      canExecuteSplitDrop(emptySingle, {
        sessionId: S2,
        targetPaneId: "pane-1",
        intent: "split-right",
        maxPanes: 2,
      }),
    ).toBe(false);

    const blankSingle = createInitialSplitState(S1);
    expect(
      canExecuteSplitDrop(blankSingle, {
        sessionId: S2,
        targetPaneId: "pane-1",
        intent: "split-right",
        maxPanes: 2,
        isTargetBlank: true,
      }),
    ).toBe(false);

    // Same session in single pane -> false.
    expect(
      canExecuteSplitDrop(blankSingle, {
        sessionId: S1,
        targetPaneId: "pane-1",
        intent: "split-right",
        maxPanes: 2,
        isTargetBlank: false,
      }),
    ).toBe(false);

    // Different active session in non-blank single pane -> true.
    expect(
      canExecuteSplitDrop(blankSingle, {
        sessionId: S2,
        targetPaneId: "pane-1",
        intent: "split-right",
        maxPanes: 2,
        isTargetBlank: false,
      }),
    ).toBe(true);

    // Multi-pane [S1, S2]:
    const twoPanes = openInSplit(blankSingle, {
      sessionId: S2,
      targetPaneId: "pane-1",
      intent: "split-right",
      maxPanes: 3,
    });
    // Dropping S2 on its own pane -> false.
    expect(
      canExecuteSplitDrop(twoPanes, {
        sessionId: S2,
        targetPaneId: "pane-2",
        intent: "split-right",
        maxPanes: 3,
      }),
    ).toBe(false);
    // Dropping already-open S1 onto pane-2 header (replace) would not replace pane-2 -> false.
    expect(
      canExecuteSplitDrop(twoPanes, {
        sessionId: S1,
        targetPaneId: "pane-2",
        intent: "replace",
        maxPanes: 3,
      }),
    ).toBe(false);
    // Dropping already-open S1 onto pane-2 left edge keeps order [S1, S2] (no-op) -> false.
    expect(
      canExecuteSplitDrop(twoPanes, {
        sessionId: S1,
        targetPaneId: "pane-2",
        intent: "split-left",
        maxPanes: 3,
      }),
    ).toBe(false);
    // Dropping already-open S1 onto pane-2 right edge reorders to [S2, S1] -> true.
    expect(
      canExecuteSplitDrop(twoPanes, {
        sessionId: S1,
        targetPaneId: "pane-2",
        intent: "split-right",
        maxPanes: 3,
      }),
    ).toBe(true);
    // Dropping new session S3 onto pane-2 header -> true.
    expect(
      canExecuteSplitDrop(twoPanes, {
        sessionId: S3,
        targetPaneId: "pane-2",
        intent: "replace",
        maxPanes: 3,
      }),
    ).toBe(true);
  });
});

describe("ConversationPanel drag non-interception and edge affordance", () => {
  let root: Root | null = null;
  let dom: JSDOM | null = null;

  afterEach(() => {
    if (root !== null) {
      act(() => {
        root!.unmount();
      });
      root = null;
    }
    dom?.window.close();
    dom = null;
    vi.unstubAllGlobals();
  });

  function mountPanel(options: { readonly paneSessionId: SessionId; readonly blank?: boolean }) {
    dom = new JSDOM("<!doctype html><html><body><div id='host'></div></body></html>", {
      url: "http://localhost",
    });
    vi.stubGlobal("window", dom.window);
    vi.stubGlobal("document", dom.window.document);
    vi.stubGlobal("Element", dom.window.Element);
    vi.stubGlobal("HTMLElement", dom.window.HTMLElement);
    vi.stubGlobal("Node", dom.window.Node);
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe() {}
        disconnect() {}
      },
    );
    Object.defineProperty(dom.window, "innerWidth", { value: 1200, configurable: true });
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);

    const openInSplitSpy = vi.fn();
    const sessionsById = {
      [S1]: {
        id: S1,
        displayTitle: "Session One",
        title: "Session One",
        blank: options.blank === true,
        retainedBy: { mainView: 1 },
        projectionValues: { threadReference: { hostId: "local", threadId: S1 } },
      },
      [S2]: {
        id: S2,
        displayTitle: "Session Two",
        title: "Session Two",
        blank: false,
        retainedBy: {},
        projectionValues: { threadReference: { hostId: "local", threadId: S2 } },
      },
    };
    const workspaceSnapshot = {
      focusedPaneId: "pane-1",
      panes: [
        {
          id: "pane-1",
          sessionId: options.paneSessionId,
          weight: 1,
          focused: true,
          reference: undefined,
        },
      ],
    };

    const host = dom.window.document.getElementById("host")!;
    root = createRoot(host);
    act(() => {
      root!.render(
        createElement(ConversationPanel as never, {
          SessionProvider: ({ children }: { children: unknown }) => children,
          renderSlot: () =>
            createElement(
              "div",
              { "data-phase": options.blank ? "hero" : "active" },
              createElement("header", { "data-conversation-header": "" }),
              createElement("div", { "data-conversation-content": "" }),
            ),
          useSessions: (selector: (list: unknown) => unknown) => selector({ byId: sessionsById }),
          useWorkspaces: (selector: (list: unknown) => unknown) =>
            selector({ archivedSessionIds: [] }),
          useSplitWorkspace: (selector: (snap: unknown) => unknown) => selector(workspaceSnapshot),
          splitActions: {
            focusPane: vi.fn(),
            openInSplit: openInSplitSpy,
            closePane: vi.fn(),
            resizeAdjacent: vi.fn(),
            equalizeWeights: vi.fn(),
            setMaxPanes: vi.fn(),
            mountReference: () => () => {},
            isReferenceAlive: () => true,
          },
          t: (key: string) => key,
        }),
      );
    });

    const workspaceEl = host.querySelector<HTMLElement>("[data-split-workspace]")!;
    Object.defineProperty(workspaceEl, "clientWidth", { value: 1000, configurable: true });
    const paneEl = host.querySelector<HTMLElement>("[data-split-pane-id='pane-1']")!;
    paneEl.getBoundingClientRect = () => rect(200, 0, 1000, 800) as DOMRect;
    const headerEl = host.querySelector<HTMLElement>("[data-conversation-header]")!;
    headerEl.getBoundingClientRect = () => rect(200, 0, 1000, 50) as DOMRect;

    return { dom, host, paneEl, openInSplitSpy };
  }

  function dispatchThreadDrag(
    domInstance: JSDOM,
    target: EventTarget,
    type: "dragover" | "drop",
    clientX: number,
    clientY: number,
    sessionId: SessionId,
  ) {
    const payload = JSON.stringify({
      threadId: sessionId,
      hostId: "local",
      title: "Dragged Session",
    });
    const dataTransfer = {
      types: [THREAD_REFERENCE_MIME],
      dropEffect: "move",
      getData: (mime: string) => (mime === THREAD_REFERENCE_MIME ? payload : ""),
    };
    const event = new domInstance.window.Event(type, { bubbles: true, cancelable: true });
    Object.defineProperties(event, {
      clientX: { value: clientX },
      clientY: { value: clientY },
      dataTransfer: { value: dataTransfer },
    });
    target.dispatchEvent(event);
    return { event, dataTransfer };
  }

  it("does not preventDefault or mutate dropEffect in center/left zones, and activates split preview only in the right narrow band", () => {
    const { dom: domInstance, host, paneEl } = mountPanel({ paneSessionId: S1, blank: false });
    const bodyEl = host.querySelector<HTMLElement>("[data-conversation-content]")!;

    // 1px inside left edge (sidebar slip): must NOT intercept or alter dropEffect.
    let leftResult!: ReturnType<typeof dispatchThreadDrag>;
    act(() => {
      leftResult = dispatchThreadDrag(domInstance, bodyEl, "dragover", 201, 300, S2);
    });
    expect(leftResult.event.defaultPrevented).toBe(false);
    expect(leftResult.dataTransfer.dropEffect).toBe("move");
    expect(host.querySelector("[data-split-drop-preview]")).toBeNull();
    expect(host.querySelector("[data-split-edge-hint='right']")).not.toBeNull();

    // Center transcript: must NOT intercept (leaves event for ThreadReferenceDropTarget).
    let centerResult!: ReturnType<typeof dispatchThreadDrag>;
    act(() => {
      centerResult = dispatchThreadDrag(domInstance, bodyEl, "dragover", 700, 300, S2);
    });
    expect(centerResult.event.defaultPrevented).toBe(false);
    expect(centerResult.dataTransfer.dropEffect).toBe("move");
    expect(host.querySelector("[data-split-drop-preview]")).toBeNull();
    expect(host.querySelector("[data-split-edge-hint='right']")).not.toBeNull();

    // Right narrow band: intercepts, sets dropEffect = "copy", shows split-right preview, hides edge hint.
    let rightResult!: ReturnType<typeof dispatchThreadDrag>;
    act(() => {
      rightResult = dispatchThreadDrag(domInstance, paneEl, "dragover", 1120, 300, S2);
    });
    expect(rightResult.event.defaultPrevented).toBe(true);
    expect(rightResult.dataTransfer.dropEffect).toBe("copy");
    expect(host.querySelector("[data-split-drop-preview='split-right']")).not.toBeNull();
    expect(host.querySelector("[data-split-edge-hint]")).toBeNull();

    // Same already-open session (S1) over right narrow band: must NOT show lying preview or intercept.
    let selfResult!: ReturnType<typeof dispatchThreadDrag>;
    act(() => {
      selfResult = dispatchThreadDrag(domInstance, paneEl, "dragover", 1120, 300, S1);
    });
    expect(selfResult.event.defaultPrevented).toBe(false);
    expect(selfResult.dataTransfer.dropEffect).toBe("move");
    expect(host.querySelector("[data-split-drop-preview]")).toBeNull();
    expect(host.querySelector("[data-split-edge-hint]")).toBeNull();
  });

  it("never shows a lying split preview on a blank/hero single pane", () => {
    const { dom: domInstance, host, paneEl } = mountPanel({ paneSessionId: S1, blank: true });
    let result!: ReturnType<typeof dispatchThreadDrag>;
    act(() => {
      result = dispatchThreadDrag(domInstance, paneEl, "dragover", 1120, 300, S2);
    });
    expect(result.event.defaultPrevented).toBe(false);
    expect(result.dataTransfer.dropEffect).toBe("move");
    expect(host.querySelector("[data-split-drop-preview]")).toBeNull();
    expect(host.querySelector("[data-split-edge-hint]")).toBeNull();
  });

  it("isolates session/workspace catalog updates from ConversationPanel renders while keeping drag resolution fresh", () => {
    dom = new JSDOM("<!doctype html><html><body><div id='host'></div></body></html>", {
      url: "http://localhost",
    });
    vi.stubGlobal("window", dom.window);
    vi.stubGlobal("document", dom.window.document);
    vi.stubGlobal("Element", dom.window.Element);
    vi.stubGlobal("HTMLElement", dom.window.HTMLElement);
    vi.stubGlobal("Node", dom.window.Node);
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe() {}
        disconnect() {}
      },
    );
    Object.defineProperty(dom.window, "innerWidth", { value: 1200, configurable: true });
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);

    const listeners = new Set<() => void>();
    let sessionsSnapshot: { byId: Record<string, unknown> } = {
      byId: {
        [S1]: {
          id: S1,
          displayTitle: "Session One",
          title: "Session One",
          blank: false,
          retainedBy: { mainView: 1 },
          projectionValues: { threadReference: { hostId: "local", threadId: S1 } },
        },
      },
    };
    const workspaceSnapshot = {
      focusedPaneId: "pane-1",
      panes: [
        {
          id: "pane-1",
          sessionId: S1,
          weight: 1,
          focused: true,
          reference: undefined,
        },
      ],
    };
    const renderSlotSpy = vi.fn(() =>
      createElement(
        "div",
        { "data-phase": "active" },
        createElement("header", { "data-conversation-header": "" }),
        createElement("div", { "data-conversation-content": "" }),
      ),
    );
    const useSessionsStore = <T>(selector: (list: typeof sessionsSnapshot) => T): T =>
      selector(
        useSyncExternalStore(
          (cb) => {
            listeners.add(cb);
            return () => listeners.delete(cb);
          },
          () => sessionsSnapshot,
        ),
      );

    const host = dom.window.document.getElementById("host")!;
    root = createRoot(host);
    act(() => {
      root!.render(
        createElement(ConversationPanel as never, {
          SessionProvider: ({ children }: { children: unknown }) => children,
          renderSlot: renderSlotSpy,
          useSessions: useSessionsStore,
          useWorkspaces: (selector: (list: unknown) => unknown) =>
            selector({ archivedSessionIds: [] }),
          useSplitWorkspace: (selector: (snap: unknown) => unknown) => selector(workspaceSnapshot),
          splitActions: {
            focusPane: vi.fn(),
            openInSplit: vi.fn(),
            closePane: vi.fn(),
            resizeAdjacent: vi.fn(),
            equalizeWeights: vi.fn(),
            setMaxPanes: vi.fn(),
            mountReference: () => () => {},
            isReferenceAlive: () => true,
          },
          t: (key: string) => key,
        }),
      );
    });

    const rendersAfterMount = renderSlotSpy.mock.calls.length;
    const workspaceEl = host.querySelector<HTMLElement>("[data-split-workspace]")!;
    Object.defineProperty(workspaceEl, "clientWidth", { value: 1000, configurable: true });
    const paneEl = host.querySelector<HTMLElement>("[data-split-pane-id='pane-1']")!;
    paneEl.getBoundingClientRect = () => rect(200, 0, 1000, 800) as DOMRect;
    const headerEl = host.querySelector<HTMLElement>("[data-conversation-header]")!;
    headerEl.getBoundingClientRect = () => rect(200, 0, 1000, 50) as DOMRect;

    // Publishing a new session into the catalog must not re-render ConversationPanel or its slot.
    act(() => {
      sessionsSnapshot = {
        byId: {
          ...sessionsSnapshot.byId,
          [S2]: {
            id: S2,
            displayTitle: "Session Two",
            title: "Session Two",
            blank: false,
            retainedBy: {},
            projectionValues: { threadReference: { hostId: "local", threadId: S2 } },
          },
        },
      };
      for (const listener of listeners) listener();
    });
    expect(renderSlotSpy).toHaveBeenCalledTimes(rendersAfterMount);

    // Drag resolution still sees the newly published session via the isolated bridge.
    let rightResult!: ReturnType<typeof dispatchThreadDrag>;
    act(() => {
      rightResult = dispatchThreadDrag(dom!, paneEl, "dragover", 1120, 300, S2);
    });
    expect(rightResult.event.defaultPrevented).toBe(true);
    expect(host.querySelector("[data-split-drop-preview='split-right']")).not.toBeNull();
  });

  it("seeds remounted Conversation column width from cache without reading offsetWidth when ResizeObserver is present", () => {
    dom = new JSDOM("<!doctype html><html><body><div id='host'></div></body></html>", {
      url: "http://localhost",
    });
    vi.stubGlobal("window", dom.window);
    vi.stubGlobal("document", dom.window.document);
    vi.stubGlobal("localStorage", dom.window.localStorage);
    vi.stubGlobal("HTMLElement", dom.window.HTMLElement);
    vi.stubGlobal("HTMLDivElement", dom.window.HTMLDivElement);
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe() {}
        disconnect() {}
      },
    );
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);

    const firstBody = dom.window.document.createElement("div");
    publishConversationWidths(firstBody, 1180);

    // Fresh remounted body: cache seeds --dsh-conversation-column-width without reading offsetWidth.
    const remountBody = dom.window.document.createElement("div");
    const offsetWidthSpy = vi.fn(() => 900);
    Object.defineProperty(remountBody, "offsetWidth", {
      configurable: true,
      get: offsetWidthSpy,
    });
    dom.window.document.body.append(remountBody);
    const host = dom.window.document.getElementById("host")!;
    root = createRoot(host);
    act(() => {
      root!.render(
        createElement(ConversationWidthControls as never, {
          container: remountBody,
          containerRef: { current: remountBody },
          phase: "active",
          t: (key: string) => key,
        }),
      );
    });
    expect(offsetWidthSpy).not.toHaveBeenCalled();
    expect(remountBody.style.getPropertyValue("--dsh-conversation-column-width")).toBe("1180px");

    // Without ResizeObserver, applyInitialConversationWidths declines the cache so caller re-measures.
    vi.stubGlobal("ResizeObserver", undefined);
    const unobservableBody = dom.window.document.createElement("div");
    expect(applyInitialConversationWidths(unobservableBody)).toBe(false);
    expect(unobservableBody.style.getPropertyValue("--dsh-conversation-column-width")).toBe("");
  });
});

describe("SplitPaneController lifecycle & re-entrancy", () => {
  it("handles synchronous sessions.list notifications during retain without recursion or focus drift", () => {
    const listeners = new Set<() => void>();
    let mainId: SessionId | undefined = S1;
    const retainedCounts = new Map<SessionId, number>();
    let controller: SplitPaneController;

    const notify = () => {
      for (const listener of listeners) listener();
    };

    const makeSnapshot = () => ({
      phase: "ready" as const,
      ids: [S1, S2],
      byId: {
        [S1]: {
          id: S1,
          retainedBy: {
            ...(mainId === S1 ? { mainView: 1 } : {}),
            ...(retainedCounts.get(S1) ? { splitPane: retainedCounts.get(S1)! } : {}),
          },
        },
        [S2]: {
          id: S2,
          retainedBy: {
            ...(mainId === S2 ? { mainView: 1 } : {}),
            ...(retainedCounts.get(S2) ? { splitPane: retainedCounts.get(S2)! } : {}),
          },
        },
      },
    });

    const sessions = {
      list: {
        getSnapshot: makeSnapshot,
        subscribe: (listener: () => void) => {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
      },
      binding: () => undefined,
      retain: vi.fn((target: SessionId) => {
        retainedCounts.set(target, (retainedCounts.get(target) ?? 0) + 1);
        const ref = {
          sessionId: target,
          ready: Promise.resolve(),
          release: vi.fn(() => {
            const next = Math.max(0, (retainedCounts.get(target) ?? 1) - 1);
            if (next === 0) retainedCounts.delete(target);
            else retainedCounts.set(target, next);
            notify();
          }),
        } as unknown as SessionReference;
        // Mirrors real SessionController behavior: retain synchronously notifies list subscribers.
        notify();
        return ref;
      }),
    } as unknown as ISessions;

    const openMainSession = vi.fn((sessionId: SessionId) => {
      mainId = sessionId;
      notify();
    });

    controller = new SplitPaneController({ sessions, openMainSession });
    const disposeSub = sessions.list.subscribe(() => controller.reconcileSessions());

    controller.openInSplit({
      sessionId: S2,
      targetPaneId: "pane-1",
      intent: "split-right",
      maxPanes: 2,
    });

    const snap = controller.snapshot.getSnapshot();
    expect(snap.panes.map((p) => p.sessionId)).toEqual([S1, S2]);
    expect(snap.focusedPaneId).toBe("pane-2");
    expect(snap.panes.every((p) => p.reference !== undefined)).toBe(true);
    expect(openMainSession).toHaveBeenCalledWith(S2);

    // Mount and then close pane-2: references release cleanly after unmount.
    const ref1 = snap.panes[0]!.reference!;
    const ref2 = snap.panes[1]!.reference!;
    expect(controller.isReferenceAlive(ref1)).toBe(true);
    expect(controller.isReferenceAlive(ref2)).toBe(true);
    const unmount1 = controller.mountReference(ref1);
    const unmount2 = controller.mountReference(ref2);
    controller.closePane("pane-2");
    expect(controller.snapshot.getSnapshot().panes.map((p) => p.sessionId)).toEqual([S1]);
    expect(openMainSession).toHaveBeenLastCalledWith(S1);
    unmount1();
    unmount2();
    expect(controller.isReferenceAlive(ref1)).toBe(false);
    expect(controller.isReferenceAlive(ref2)).toBe(false);
    expect(retainedCounts.size).toBe(0);

    disposeSub();
    controller.dispose();
  });

  it("preserves surviving pane and syncs mainView when archiving or removing the focused split session", () => {
    const createHarness = (initialIds: SessionId[]) => {
      const listeners = new Set<() => void>();
      let activeIds = [...initialIds];
      const archived = new Set<SessionId>();
      let mainId: SessionId | undefined = initialIds[0];
      const retainedCounts = new Map<SessionId, number>();

      const notify = () => {
        for (const listener of listeners) listener();
      };

      const sessions = {
        list: {
          getSnapshot: () => ({
            phase: "ready" as const,
            ids: activeIds,
            byId: Object.fromEntries(
              activeIds.map((id) => [
                id,
                {
                  id,
                  retainedBy: {
                    ...(mainId === id ? { mainView: 1 } : {}),
                    ...(retainedCounts.get(id) ? { splitPane: retainedCounts.get(id)! } : {}),
                  },
                },
              ]),
            ),
          }),
          subscribe: (listener: () => void) => {
            listeners.add(listener);
            return () => listeners.delete(listener);
          },
        },
        binding: () => undefined,
        retain: vi.fn((target: SessionId) => {
          retainedCounts.set(target, (retainedCounts.get(target) ?? 0) + 1);
          const ref = {
            sessionId: target,
            ready: Promise.resolve(),
            release: vi.fn(() => {
              const next = Math.max(0, (retainedCounts.get(target) ?? 1) - 1);
              if (next === 0) retainedCounts.delete(target);
              else retainedCounts.set(target, next);
              notify();
            }),
          } as unknown as SessionReference;
          notify();
          return ref;
        }),
      } as unknown as ISessions;

      const openMainSession = vi.fn((sessionId: SessionId) => {
        mainId = sessionId;
        notify();
      });

      const controller = new SplitPaneController({
        sessions,
        openMainSession,
        isArchived: (id) => archived.has(id),
      });
      controller.setMaxPanes(3);
      return {
        controller,
        archived,
        openMainSession,
        setMainId: (id: SessionId | undefined) => {
          mainId = id;
        },
        removeSession: (id: SessionId) => {
          activeIds = activeIds.filter((entry) => entry !== id);
        },
      };
    };

    // Ordering A: archived set updates BEFORE navigation clears mainView.
    const a = createHarness([S1, S2]);
    a.controller.openInSplit({
      sessionId: S2,
      targetPaneId: "pane-1",
      intent: "split-right",
      maxPanes: 2,
    });
    a.archived.add(S2);
    a.controller.reconcileSessions();
    expect(a.controller.snapshot.getSnapshot().panes.map((p) => p.sessionId)).toEqual([S1]);
    expect(a.openMainSession).toHaveBeenLastCalledWith(S1);
    a.controller.dispose();

    // Ordering B: navigation clears mainView to undefined BEFORE reconcile runs.
    const b = createHarness([S1, S2]);
    b.controller.openInSplit({
      sessionId: S2,
      targetPaneId: "pane-1",
      intent: "split-right",
      maxPanes: 2,
    });
    b.archived.add(S2);
    b.setMainId(undefined);
    b.controller.reconcileSessions();
    expect(b.controller.snapshot.getSnapshot().panes.map((p) => p.sessionId)).toEqual([S1]);
    expect(b.openMainSession).toHaveBeenLastCalledWith(S1);
    b.controller.dispose();

    // 3 panes: deleting focused middle pane S2 preserves [S1, S3] and focuses S1.
    const c = createHarness([S1, S2, S3]);
    c.controller.openInSplit({
      sessionId: S2,
      targetPaneId: "pane-1",
      intent: "split-right",
      maxPanes: 3,
    });
    c.controller.openInSplit({
      sessionId: S3,
      targetPaneId: "pane-2",
      intent: "split-right",
      maxPanes: 3,
    });
    c.controller.focusPane("pane-2");
    c.removeSession(S2);
    c.setMainId(undefined);
    c.controller.reconcileSessions();
    expect(c.controller.snapshot.getSnapshot().panes.map((p) => p.sessionId)).toEqual([S1, S3]);
    expect(c.controller.snapshot.getSnapshot().focusedPaneId).toBe("pane-1");
    expect(c.openMainSession).toHaveBeenLastCalledWith(S1);
    c.controller.dispose();
  });

  it("rejects archived sessions and enforces actual workspace maxPanes on side-by-side opens", () => {
    const archived = new Set<SessionId>([S3]);
    const retained = new Map<SessionId, number>();
    let mainId: SessionId | undefined = S1;
    const sessions = {
      list: {
        getSnapshot: () => ({
          phase: "ready" as const,
          ids: [S1, S2, S3],
          byId: Object.fromEntries(
            [S1, S2, S3].map((id) => [
              id,
              { id, retainedBy: mainId === id ? { mainView: 1 } : {} },
            ]),
          ),
        }),
        subscribe: () => () => {},
      },
      binding: () => undefined,
      retain: vi.fn((target: SessionId) => {
        retained.set(target, (retained.get(target) ?? 0) + 1);
        return {
          sessionId: target,
          ready: Promise.resolve(),
          release: vi.fn(() => {
            retained.delete(target);
          }),
        } as unknown as SessionReference;
      }),
    } as unknown as ISessions;

    const controller = new SplitPaneController({
      sessions,
      openMainSession: (id) => {
        mainId = id;
      },
      isArchived: (id) => archived.has(id),
    });

    // Narrow workspace (maxPanes = 1): openSessionSideBySide must not create a hidden second pane.
    expect(controller.maxPanesSnapshot.getSnapshot()).toBe(1);
    controller.openSessionSideBySide(S2);
    expect(controller.snapshot.getSnapshot().panes.map((p) => p.sessionId)).toEqual([S1]);

    // Wide workspace (maxPanes = 2): archived session is rejected in both drag and menu entries.
    controller.setMaxPanes(2);
    expect(controller.maxPanesSnapshot.getSnapshot()).toBe(2);
    controller.openInSplit({
      sessionId: S3,
      targetPaneId: "pane-1",
      intent: "split-right",
      maxPanes: 2,
    });
    controller.openSessionSideBySide(S3);
    expect(controller.snapshot.getSnapshot().panes.map((p) => p.sessionId)).toEqual([S1]);

    // Valid non-archived session opens cleanly up to maxPanes.
    controller.openSessionSideBySide(S2);
    expect(controller.snapshot.getSnapshot().panes.map((p) => p.sessionId)).toEqual([S1, S2]);
    controller.dispose();
  });

  it("rolls back state and partial retentions if retain throws synchronously", () => {
    const released: SessionId[] = [];
    let shouldFail = true;
    const sessions = {
      list: {
        getSnapshot: () => ({
          phase: "ready" as const,
          ids: [S1, S2],
          byId: {
            [S1]: { id: S1, retainedBy: { mainView: 1 } },
            [S2]: { id: S2, retainedBy: {} },
          },
        }),
        subscribe: () => () => {},
      },
      binding: () => undefined,
      retain: vi.fn((target: SessionId) => {
        if (target === S2 && shouldFail) {
          throw new Error("session gone");
        }
        return {
          sessionId: target,
          ready: Promise.resolve(),
          release: vi.fn(() => {
            released.push(target);
          }),
        } as unknown as SessionReference;
      }),
    } as unknown as ISessions;

    const controller = new SplitPaneController({
      sessions,
      openMainSession: () => {},
    });

    expect(() =>
      controller.openInSplit({
        sessionId: S2,
        targetPaneId: "pane-1",
        intent: "split-right",
        maxPanes: 2,
      }),
    ).toThrow("session gone");

    // State and snapshot remain at [S1], and S1's partial retention was rolled back.
    expect(controller.snapshot.getSnapshot().panes.map((p) => p.sessionId)).toEqual([S1]);
    expect(released).toEqual([S1]);

    // A subsequent retry once retain succeeds publishes cleanly.
    shouldFail = false;
    controller.openInSplit({
      sessionId: S2,
      targetPaneId: "pane-1",
      intent: "split-right",
      maxPanes: 2,
    });
    expect(controller.snapshot.getSnapshot().panes.map((p) => p.sessionId)).toEqual([S1, S2]);
    controller.dispose();
  });

  it("publishes viewport-capped visibleWorkspaceSnapshot and focuses matching pane via focusSession", () => {
    let mainId: SessionId | undefined = S1;
    const openedMain: SessionId[] = [];
    const sessions = {
      list: {
        getSnapshot: () => ({
          phase: "ready" as const,
          ids: [S1, S2, S3],
          byId: {
            [S1]: { id: S1, retainedBy: mainId === S1 ? { mainView: 1 } : {} },
            [S2]: { id: S2, retainedBy: mainId === S2 ? { mainView: 1 } : {} },
            [S3]: { id: S3, retainedBy: mainId === S3 ? { mainView: 1 } : {} },
          },
        }),
        subscribe: () => () => {},
      },
      binding: () => undefined,
      retain: vi.fn((target: SessionId) => ({
        sessionId: target,
        ready: Promise.resolve(),
        release: vi.fn(),
      })),
    } as unknown as ISessions;

    const controller = new SplitPaneController({
      sessions,
      openMainSession: (id) => {
        mainId = id;
        openedMain.push(id);
      },
    });
    controller.setMaxPanes(3);
    controller.openInSplit({
      sessionId: S2,
      targetPaneId: "pane-1",
      intent: "split-right",
      maxPanes: 3,
    });
    controller.openInSplit({
      sessionId: S3,
      targetPaneId: "pane-2",
      intent: "split-right",
      maxPanes: 3,
    });

    expect(controller.visibleWorkspaceSnapshot.getSnapshot()).toEqual({
      focusedPaneId: "pane-3",
      panes: [
        { id: "pane-1", sessionId: S1, focused: false },
        { id: "pane-2", sessionId: S2, focused: false },
        { id: "pane-3", sessionId: S3, focused: true },
      ],
    });

    // Weight-only resize must not trigger spurious visibleWorkspaceSnapshot notifications.
    const visibleListener = vi.fn();
    const unsubscribe = controller.visibleWorkspaceSnapshot.subscribe(visibleListener);
    controller.resizeAdjacent(0, 60, 1200);
    expect(visibleListener).not.toHaveBeenCalled();

    // Narrowing maxPanes to 2 updates visibleWorkspaceSnapshot to the 2 visible panes keeping focus.
    controller.setMaxPanes(2);
    expect(visibleListener).toHaveBeenCalledTimes(1);
    expect(controller.visibleWorkspaceSnapshot.getSnapshot()).toEqual({
      focusedPaneId: "pane-3",
      panes: [
        { id: "pane-2", sessionId: S2, focused: false },
        { id: "pane-3", sessionId: S3, focused: true },
      ],
    });

    // focusSession focuses the pane hosting S1 and syncs mainView; unknown session is a no-op.
    controller.focusSession("missing-session" as SessionId);
    expect(controller.visibleWorkspaceSnapshot.getSnapshot().focusedPaneId).toBe("pane-3");

    controller.focusSession(S1);
    expect(openedMain.at(-1)).toBe(S1);
    expect(controller.visibleWorkspaceSnapshot.getSnapshot()).toEqual({
      focusedPaneId: "pane-1",
      panes: [
        { id: "pane-1", sessionId: S1, focused: true },
        { id: "pane-2", sessionId: S2, focused: false },
      ],
    });

    unsubscribe();
    controller.dispose();
  });
});
