import { describe, expect, it, vi } from "vitest";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import {
  minSplitCenterWidthForPanes,
  planSplitPaneRightbarToggle,
  shouldUseSplitRightbarTrack,
  SPLIT_TRACK_HYSTERESIS_PX,
  SPLIT_TRACK_SAFETY_PX,
  SplitSidebarContinuity,
} from "../src/client/split-sidebar-model.ts";

const S1 = "session-1" as SessionId;
const S2 = "session-2" as SessionId;
const S3 = "session-3" as SessionId;

describe("planSplitPaneRightbarToggle", () => {
  it("expands the clicked pane directly when it is already mounted and collapsed", () => {
    expect(
      planSplitPaneRightbarToggle({
        targetSessionId: S1,
        mountedSessionId: S1,
        rightbarShown: false,
      }),
    ).toEqual({ kind: "expand-mounted" });
  });

  it("collapses when clicking the pane whose right sidebar is already open", () => {
    expect(
      planSplitPaneRightbarToggle({
        targetSessionId: S1,
        mountedSessionId: S1,
        rightbarShown: true,
      }),
    ).toEqual({ kind: "collapse" });
  });

  it("focuses and expands the clicked pane when another pane is mounted (open or collapsed)", () => {
    expect(
      planSplitPaneRightbarToggle({
        targetSessionId: S2,
        mountedSessionId: S1,
        rightbarShown: false,
      }),
    ).toEqual({ kind: "focus-and-expand", sessionId: S2 });

    expect(
      planSplitPaneRightbarToggle({
        targetSessionId: S2,
        mountedSessionId: S1,
        rightbarShown: true,
      }),
    ).toEqual({ kind: "focus-and-expand", sessionId: S2 });
  });
});

describe("shouldUseSplitRightbarTrack (narrow-screen anti-collapse overlay)", () => {
  it("preserves single-pane push track behavior unchanged", () => {
    expect(
      shouldUseSplitRightbarTrack({
        shown: true,
        autoFullscreen: false,
        visiblePaneCount: 1,
        trackedCenterWidth: 420,
      }),
    ).toBe(true);
    expect(
      shouldUseSplitRightbarTrack({
        shown: false,
        autoFullscreen: false,
        visiblePaneCount: 1,
        trackedCenterWidth: 1600,
      }),
    ).toBe(false);
    expect(
      shouldUseSplitRightbarTrack({
        shown: true,
        autoFullscreen: true,
        visiblePaneCount: 1,
        trackedCenterWidth: 500,
      }),
    ).toBe(false);
  });

  it("switches to overlay (track: false) when reserving a track would collapse 2 or 3 panes", () => {
    expect(minSplitCenterWidthForPanes(2)).toBe(780);
    expect(minSplitCenterWidthForPanes(3)).toBe(1140);

    // 1440px screen with 280px left sidebar + 500px rightbar -> trackedCenterWidth = 660 < 788 -> overlay.
    expect(
      shouldUseSplitRightbarTrack({
        shown: true,
        autoFullscreen: false,
        visiblePaneCount: 2,
        trackedCenterWidth: 660,
      }),
    ).toBe(false);

    // Wide screen (e.g. 1680px -> trackedCenterWidth = 840 >= 788) -> push track.
    expect(
      shouldUseSplitRightbarTrack({
        shown: true,
        autoFullscreen: false,
        visiblePaneCount: 2,
        trackedCenterWidth: 840,
      }),
    ).toBe(true);

    // 3 panes on medium-wide screen (trackedCenterWidth = 1040 < 1148) -> overlay.
    expect(
      shouldUseSplitRightbarTrack({
        shown: true,
        autoFullscreen: false,
        visiblePaneCount: 3,
        trackedCenterWidth: 1040,
      }),
    ).toBe(false);

    // 3 panes on ultrawide screen (trackedCenterWidth = 1680 >= 1148) -> push track.
    expect(
      shouldUseSplitRightbarTrack({
        shown: true,
        autoFullscreen: false,
        visiblePaneCount: 3,
        trackedCenterWidth: 1680,
      }),
    ).toBe(true);
  });

  it("applies hysteresis when returning from overlay to push track to avoid boundary chatter", () => {
    const base = minSplitCenterWidthForPanes(2) + SPLIT_TRACK_SAFETY_PX;
    // Currently in push mode: stays push at base threshold.
    expect(
      shouldUseSplitRightbarTrack({
        shown: true,
        autoFullscreen: false,
        visiblePaneCount: 2,
        trackedCenterWidth: base,
        previousTrack: true,
      }),
    ).toBe(true);

    // Drops below base -> enters overlay.
    expect(
      shouldUseSplitRightbarTrack({
        shown: true,
        autoFullscreen: false,
        visiblePaneCount: 2,
        trackedCenterWidth: base - 1,
        previousTrack: true,
      }),
    ).toBe(false);

    // While in overlay, crossing only `base` stays overlay until `base + hysteresis`.
    expect(
      shouldUseSplitRightbarTrack({
        shown: true,
        autoFullscreen: false,
        visiblePaneCount: 2,
        trackedCenterWidth: base + SPLIT_TRACK_HYSTERESIS_PX - 1,
        previousTrack: false,
      }),
    ).toBe(false);
    expect(
      shouldUseSplitRightbarTrack({
        shown: true,
        autoFullscreen: false,
        visiblePaneCount: 2,
        trackedCenterWidth: base + SPLIT_TRACK_HYSTERESIS_PX,
        previousTrack: false,
      }),
    ).toBe(true);
  });
});

describe("SplitSidebarContinuity", () => {
  it("keeps the right sidebar expanded across split-pane switches (immediate and deferred store adoption)", () => {
    const continuity = new SplitSidebarContinuity();
    const expandedBySession = new Map<SessionId, boolean>([
      [S1, true],
      [S2, false],
    ]);
    const applyExpanded = vi.fn((sessionId: SessionId, expanded: boolean): boolean => {
      if (!expandedBySession.has(sessionId)) return false;
      expandedBySession.set(sessionId, expanded);
      return true;
    });

    // Initial selection on S1.
    continuity.onSessionChange({
      nextSessionId: S1,
      isSplit: true,
      isPreviousExpanded: false,
      applyExpanded,
    });
    expect(applyExpanded).not.toHaveBeenCalled();

    // Switch S1 (expanded) -> S2 (store already adopted): S2 becomes expanded immediately.
    continuity.onSessionChange({
      nextSessionId: S2,
      isSplit: true,
      isPreviousExpanded: true,
      applyExpanded,
    });
    expect(expandedBySession.get(S2)).toBe(true);

    // Switch S2 (expanded) -> S3 (store not yet adopted): deferred until onStoreAdopted(S3).
    continuity.onSessionChange({
      nextSessionId: S3,
      isSplit: true,
      isPreviousExpanded: true,
      applyExpanded,
    });
    expect(expandedBySession.has(S3)).toBe(false);

    const adoptedApply = vi.fn((expanded: boolean) => {
      expandedBySession.set(S3, expanded);
    });
    continuity.onStoreAdopted(S3, adoptedApply);
    expect(adoptedApply).toHaveBeenCalledWith(true);
    expect(expandedBySession.get(S3)).toBe(true);
  });

  it("stays collapsed across split-pane switches after the user actively collapses the sidebar", () => {
    const continuity = new SplitSidebarContinuity();
    const expandedBySession = new Map<SessionId, boolean>([
      [S1, false],
      [S2, true], // stale expanded state from earlier
    ]);
    const applyExpanded = (sessionId: SessionId, expanded: boolean): boolean => {
      expandedBySession.set(sessionId, expanded);
      return true;
    };

    continuity.onSessionChange({
      nextSessionId: S1,
      isSplit: true,
      isPreviousExpanded: false,
      applyExpanded,
    });
    continuity.noteManualExpandedChange(S1, false);

    // Switching from collapsed S1 to S2 keeps the sidebar collapsed instead of popping back open.
    continuity.onSessionChange({
      nextSessionId: S2,
      isSplit: true,
      isPreviousExpanded: false,
      applyExpanded,
    });
    expect(expandedBySession.get(S2)).toBe(false);
  });

  it("honors an explicit expand-button click on an inactive split pane even while the previous pane was collapsed", () => {
    const continuity = new SplitSidebarContinuity();
    const expandedBySession = new Map<SessionId, boolean>([
      [S1, false],
      [S2, false],
    ]);
    const applyExpanded = (sessionId: SessionId, expanded: boolean): boolean => {
      expandedBySession.set(sessionId, expanded);
      return true;
    };

    continuity.onSessionChange({
      nextSessionId: S1,
      isSplit: true,
      isPreviousExpanded: false,
      applyExpanded,
    });

    continuity.requestExpandSession(S2);
    continuity.onSessionChange({
      nextSessionId: S2,
      isSplit: true,
      isPreviousExpanded: false,
      applyExpanded,
    });
    expect(expandedBySession.get(S2)).toBe(true);
  });

  it("never alters per-session expanded state in single-pane mode", () => {
    const continuity = new SplitSidebarContinuity();
    const applyExpanded = vi.fn(() => true);

    continuity.onSessionChange({
      nextSessionId: S1,
      isSplit: false,
      isPreviousExpanded: true,
      applyExpanded,
    });
    continuity.onSessionChange({
      nextSessionId: S2,
      isSplit: false,
      isPreviousExpanded: true,
      applyExpanded,
    });
    expect(applyExpanded).not.toHaveBeenCalled();
  });
});
