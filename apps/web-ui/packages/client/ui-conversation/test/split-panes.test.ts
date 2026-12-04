import { describe, expect, it, vi } from "vitest";
import type { ISessions, SessionReference } from "@deepseek-ai/dsh-api-session-controller/client";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import { SplitPaneController } from "../src/client/split/controller.ts";
import {
  MIN_SPLIT_PANE_WIDTH,
  closePane,
  createInitialSplitState,
  equalizePaneWeights,
  focusPane,
  maxPanesForWidth,
  openInSplit,
  pruneInvalidPanes,
  resizeAdjacentPanes,
  resolveSplitDropZone,
  syncMainSession,
  type RectLike,
} from "../src/client/split/state.ts";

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
});

describe("resolveSplitDropZone", () => {
  const paneRect = rect(200, 0, 1000, 800);
  const composerRect = rect(350, 640, 700, 140);

  it("excludes drops inside the Composer so drag-to-reference runs untouched", () => {
    expect(
      resolveSplitDropZone({
        clientX: 600,
        clientY: 700,
        paneRect,
        composerRect,
        targetPaneId: "pane-1",
        paneCount: 1,
        maxPanes: 2,
      }),
    ).toBeNull();

    expect(
      resolveSplitDropZone({
        clientX: 250,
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

  it("resolves left 35% vs right/center-right in single-pane mode", () => {
    expect(
      resolveSplitDropZone({
        clientX: 200 + 340,
        clientY: 300,
        paneRect,
        composerRect,
        targetPaneId: "pane-1",
        paneCount: 1,
        maxPanes: 2,
      }),
    ).toEqual({ targetPaneId: "pane-1", intent: "split-left" });

    expect(
      resolveSplitDropZone({
        clientX: 200 + 500,
        clientY: 300,
        paneRect,
        composerRect,
        targetPaneId: "pane-1",
        paneCount: 1,
        maxPanes: 2,
      }),
    ).toEqual({ targetPaneId: "pane-1", intent: "split-right" });
  });

  it("resolves left 35%, center 30% replace, and right 35% when already split below cap", () => {
    expect(
      resolveSplitDropZone({
        clientX: 200 + 200,
        clientY: 300,
        paneRect,
        composerRect,
        targetPaneId: "pane-2",
        paneCount: 2,
        maxPanes: 3,
      }),
    ).toEqual({ targetPaneId: "pane-2", intent: "split-left" });

    expect(
      resolveSplitDropZone({
        clientX: 200 + 500,
        clientY: 300,
        paneRect,
        composerRect,
        targetPaneId: "pane-2",
        paneCount: 2,
        maxPanes: 3,
      }),
    ).toEqual({ targetPaneId: "pane-2", intent: "replace" });

    expect(
      resolveSplitDropZone({
        clientX: 200 + 800,
        clientY: 300,
        paneRect,
        composerRect,
        targetPaneId: "pane-2",
        paneCount: 2,
        maxPanes: 3,
      }),
    ).toEqual({ targetPaneId: "pane-2", intent: "split-right" });
  });

  it("falls back to replace at maxPanes cap and returns null on narrow single-pane viewports", () => {
    expect(
      resolveSplitDropZone({
        clientX: 200 + 100,
        clientY: 300,
        paneRect,
        composerRect,
        targetPaneId: "pane-2",
        paneCount: 2,
        maxPanes: 2,
      }),
    ).toEqual({ targetPaneId: "pane-2", intent: "replace" });

    expect(
      resolveSplitDropZone({
        clientX: 200 + 500,
        clientY: 300,
        paneRect,
        composerRect,
        targetPaneId: "pane-1",
        paneCount: 1,
        maxPanes: 1,
      }),
    ).toBeNull();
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
    const unmount1 = controller.mountReference(snap.panes[0]!.reference!);
    const unmount2 = controller.mountReference(snap.panes[1]!.reference!);
    controller.closePane("pane-2");
    expect(controller.snapshot.getSnapshot().panes.map((p) => p.sessionId)).toEqual([S1]);
    expect(openMainSession).toHaveBeenLastCalledWith(S1);
    unmount1();
    unmount2();
    expect(retainedCounts.size).toBe(0);

    disposeSub();
    controller.dispose();
  });
});
