import { describe, expect, it } from "vitest";
import { Virtualizer } from "@tanstack/virtual-core";
import {
  canWriteFollow,
  computeDistanceFromBottom,
  computePreSubmitDistanceFromBottom,
  computeShowReturnButton,
  createFollowPolicyState,
  didVirtualizerAnchorOffsetChange,
  hasUnseenScrollWrite,
  MAX_PROGRAMMATIC_MARKS,
  OWN_INPUT_FOLLOW_THRESHOLD_PX,
  ProgrammaticScrollMarks,
  REATTACH_DISTANCE_PX,
  recordPassiveClampReflow,
  reduceFollowPolicy,
  shouldAdjustForRowResize,
  shouldAdjustVirtualizerItemSizeChange,
  shouldSuppressVirtualizerAnchorWrite,
  SHOW_RETURN_BUTTON_DISTANCE_PX,
  type FollowMetrics,
} from "../src/client/chat/follow-policy.ts";

function metrics(top: number, floor: number, height = 600): FollowMetrics {
  return { top, floor, height };
}

describe("follow-policy pure state machine", () => {
  it("exports agreed threshold constants and preserves independent 300px active-send threshold", () => {
    expect(REATTACH_DISTANCE_PX).toBe(4);
    expect(SHOW_RETURN_BUTTON_DISTANCE_PX).toBe(48);
    expect(OWN_INPUT_FOLLOW_THRESHOLD_PX).toBe(300);

    // 299px vs 301px pre-submit distance against the 300px active-send rule.
    const dist299 = computePreSubmitDistanceFromBottom(metrics(3701, 4000), metrics(3701, 4120));
    const dist301 = computePreSubmitDistanceFromBottom(metrics(3699, 4000), metrics(3699, 4120));
    expect(dist299).toBe(299);
    expect(dist299! <= OWN_INPUT_FOLLOW_THRESHOLD_PX).toBe(true);
    expect(dist301).toBe(301);
    expect(dist301! <= OWN_INPUT_FOLLOW_THRESHOLD_PX).toBe(false);
  });

  it("synchronously releases follow ownership on upward reader-release and increments generation", () => {
    const initial = createFollowPolicyState({ initialMode: "following" });
    expect(initial.mode).toBe("following");
    expect(canWriteFollow(initial)).toBe(true);

    const released = reduceFollowPolicy(initial, {
      type: "reader-release",
      metrics: metrics(4000, 4000),
    });
    expect(released.mode).toBe("released");
    expect(released.generation).toBeGreaterThan(initial.generation);
    expect(canWriteFollow(released)).toBe(false);
    expect(released.showReturnButton).toBe(false);

    // Non-scrollable content (floor <= 0.5) does not spuriously detach tail follow.
    const shallow = reduceFollowPolicy(initial, {
      type: "reader-release",
      metrics: metrics(0, 0),
    });
    expect(shallow.mode).toBe("following");
  });

  it("pauses writes during input hold while preserving follow mode across a plain tap", () => {
    const initial = createFollowPolicyState({ initialMode: "following" });
    const held = reduceFollowPolicy(initial, { type: "input-hold-start" });
    expect(held.mode).toBe("following");
    expect(held.inputHeld).toBe(true);
    expect(canWriteFollow(held)).toBe(false);

    const duringGrowth = reduceFollowPolicy(held, {
      type: "layout-metrics",
      metrics: metrics(4000, 4200),
    });
    expect(duringGrowth.mode).toBe("following");
    expect(canWriteFollow(duringGrowth)).toBe(false);

    const afterTap = reduceFollowPolicy(duringGrowth, { type: "input-hold-end" });
    expect(afterTap.mode).toBe("following");
    expect(afterTap.inputHeld).toBe(false);
    expect(canWriteFollow(afterTap)).toBe(true);
  });

  it("only re-attaches on downward reader scroll within 4px and decouples return-to-bottom button at 48px", () => {
    let state = createFollowPolicyState({ initialMode: "released", distanceFromBottom: 200 });
    expect(state.showReturnButton).toBe(true);

    state = reduceFollowPolicy(state, {
      type: "scroll",
      cause: "reader",
      direction: "down",
      metrics: metrics(3951, 4000),
    });
    expect(state.mode).toBe("released");
    expect(state.distanceFromBottom).toBe(49);
    expect(state.showReturnButton).toBe(true);

    for (const distance of [48, 20, 15, 5]) {
      state = reduceFollowPolicy(state, {
        type: "scroll",
        cause: "reader",
        direction: "down",
        metrics: metrics(4000 - distance, 4000),
      });
      expect(state.mode).toBe("released");
      expect(state.distanceFromBottom).toBe(distance);
      expect(state.showReturnButton).toBe(false);
    }

    state = reduceFollowPolicy(state, {
      type: "scroll",
      cause: "reader",
      direction: "down",
      metrics: metrics(3996, 4000),
    });
    expect(state.mode).toBe("following");
    expect(state.showReturnButton).toBe(false);
    expect(canWriteFollow(state)).toBe(true);
  });

  it("never re-attaches on passive shrink to 0px, reflow, prepend, restore, or navigate", () => {
    const released = createFollowPolicyState({ initialMode: "released", distanceFromBottom: 120 });

    const afterLayoutShrink = reduceFollowPolicy(released, {
      type: "layout-metrics",
      metrics: metrics(3500, 3500),
    });
    expect(afterLayoutShrink.mode).toBe("released");
    expect(afterLayoutShrink.distanceFromBottom).toBe(0);
    expect(afterLayoutShrink.showReturnButton).toBe(false);

    for (const cause of ["reflow", "prepend", "restore", "navigate", "follow"] as const) {
      const next = reduceFollowPolicy(released, {
        type: "scroll",
        cause,
        direction: "none",
        metrics: metrics(4000, 4000),
      });
      expect(next.mode).toBe("released");
    }

    const stationaryReader = reduceFollowPolicy(released, {
      type: "scroll",
      cause: "reader",
      direction: "none",
      metrics: metrics(4000, 4000),
    });
    expect(stationaryReader.mode).toBe("released");

    // Stationary scroll event when floor grows (e.g. mobile row measurement on initial open)
    // must NOT falsely detach an active tail-follow.
    const following = createFollowPolicyState({ initialMode: "following" });
    const stationaryGrowth = reduceFollowPolicy(following, {
      type: "scroll",
      cause: "reader",
      direction: "none",
      metrics: metrics(4000, 4240),
    });
    expect(stationaryGrowth.mode).toBe("following");
  });

  it("blocks automatic writes while navigation owns position and allows explicit follow acquisition", () => {
    let state = createFollowPolicyState({ initialMode: "following" });
    state = reduceFollowPolicy(state, { type: "set-navigation-owns", owns: true });
    expect(state.mode).toBe("following");
    expect(canWriteFollow(state)).toBe(false);

    state = reduceFollowPolicy(state, { type: "navigate-start" });
    expect(state.mode).toBe("released");
    expect(state.navigationOwnsPosition).toBe(true);

    state = reduceFollowPolicy(state, {
      type: "navigate-landed",
      metrics: metrics(4000, 4000),
    });
    expect(state.mode).toBe("released");
    expect(state.navigationOwnsPosition).toBe(false);

    state = reduceFollowPolicy(state, {
      type: "follow-explicit",
      metrics: metrics(4000, 4000),
    });
    expect(state.mode).toBe("following");
    expect(canWriteFollow(state)).toBe(true);
  });

  it("ignores bottom rubber-band overscroll contraction while preserving upward release below floor", () => {
    const following = createFollowPolicyState({ initialMode: "following" });

    const rebound = reduceFollowPolicy(following, {
      type: "scroll",
      cause: "reader",
      direction: "up",
      metrics: metrics(4010, 4000),
    });
    expect(rebound.mode).toBe("following");
    expect(computeDistanceFromBottom(metrics(4010, 4000))).toBe(0);

    const detached = reduceFollowPolicy(following, {
      type: "scroll",
      cause: "reader",
      direction: "up",
      metrics: metrics(3999, 4000),
    });
    expect(detached.mode).toBe("released");
    expect(computeShowReturnButton("released", 1)).toBe(false);
  });
});

describe("ProgrammaticScrollMarks bounded gateway", () => {
  it("matches exact and clamped targets within 1.5px, respects MAX_PROGRAMMATIC_MARKS, and clears follow marks", () => {
    const marks = new ProgrammaticScrollMarks();

    // TanStack offset + adjustments recorded once (e.g. offset=500, adjustments=42 => 542).
    marks.record(500 + 42, "reflow", 1);
    expect(marks.consume(542.8, 2000)).toBe("reflow");
    expect(marks.size).toBe(0);

    // Target beyond current floor matches clamped floor.
    marks.record(3000, "follow", 2);
    expect(marks.consume(2400, 2400)).toBe("follow");

    // Bounded to MAX_PROGRAMMATIC_MARKS (8).
    for (let i = 0; i < MAX_PROGRAMMATIC_MARKS + 4; i += 1) {
      marks.record(100 * i, "navigate", i);
    }
    expect(marks.size).toBe(MAX_PROGRAMMATIC_MARKS);
    // Earliest evicted entries no longer match; latest entry matches.
    expect(marks.consume(0, 5000)).toBeNull();
    expect(marks.consume(100 * (MAX_PROGRAMMATIC_MARKS + 3), 5000)).toBe("navigate");
    expect(marks.size).toBe(0);

    // clearFollowMarks drops follow targets while preserving structural reflow marks.
    marks.record(800, "reflow", 5);
    marks.record(1200, "follow", 5);
    marks.clearFollowMarks();
    expect(marks.consume(1200, 5000)).toBeNull();
    expect(marks.consume(800, 5000)).toBe("reflow");
  });
});

describe("shouldAdjustForRowResize & TanStack Virtual scrollEndThreshold: -1 contract guard", () => {
  it("disables row-resize adjustment while following or navigating, and only adjusts rows fully above viewport when released", () => {
    const following = createFollowPolicyState({ initialMode: "following" });
    const navigating = reduceFollowPolicy(following, { type: "navigate-start" });
    const released = createFollowPolicyState({ initialMode: "released", distanceFromBottom: 400 });

    expect(shouldAdjustForRowResize(following, { end: 100 }, 500)).toBe(false);
    expect(shouldAdjustForRowResize(navigating, { end: 100 }, 500)).toBe(false);

    // Released: fully above viewport (end <= scrollOffset + 0.5) => adjust.
    expect(shouldAdjustForRowResize(released, { end: 499 }, 500)).toBe(true);
    expect(shouldAdjustForRowResize(released, { end: 500.4 }, 500)).toBe(true);

    // Released: tall partially-visible streaming row spanning the viewport top (start=300, end=800) => do NOT push reader down on re-measure.
    expect(shouldAdjustForRowResize(released, { start: 300, end: 800 }, 500)).toBe(false);
    expect(
      shouldAdjustForRowResize(released, { start: 300, end: 800 }, 500, {
        isFirstMeasure: false,
        scrollDirection: "backward",
      }),
    ).toBe(false);

    // Released: on first measurement, rows starting above the fold (`start < offset`) compensate even
    // if their estimated bottom straddles the fold; rows completely below (`start >= offset`) never compensate;
    // on re-measurement, rows completely above the viewport (`end <= offset + 0.5`) compensate even during
    // backward scroll, while rows straddling the top fold stay uncompensated.
    expect(
      shouldAdjustForRowResize(released, { start: 420, end: 540 }, 500, {
        isFirstMeasure: true,
        scrollDirection: "backward",
      }),
    ).toBe(true);
    expect(
      shouldAdjustForRowResize(released, { start: 520, end: 640 }, 500, {
        isFirstMeasure: true,
        scrollDirection: "backward",
      }),
    ).toBe(false);
    expect(
      shouldAdjustForRowResize(released, { start: 100, end: 300 }, 500, {
        isFirstMeasure: false,
        scrollDirection: "backward",
      }),
    ).toBe(true);

    // `hasUnseenScrollWrite`: detects live DOM scrollTop ahead of virtualizer scrollOffset,
    // while ignoring bottom clamping when content shrinks.
    expect(
      hasUnseenScrollWrite(500, { scrollTop: 500, scrollHeight: 2000, clientHeight: 600 }),
    ).toBe(false);
    expect(
      hasUnseenScrollWrite(500, { scrollTop: 420, scrollHeight: 2000, clientHeight: 600 }),
    ).toBe(true);
    expect(
      hasUnseenScrollWrite(1500, { scrollTop: 1400, scrollHeight: 2000, clientHeight: 600 }),
    ).toBe(false);
  });

  it("verifies TanStack Virtual with scrollEndThreshold: -1 never auto-chases bottom on resize and honors the instance predicate", () => {
    const scrollWrites: Array<{ offset: number; adjustments?: number }> = [];
    let currentScrollTop = 0;
    const fakeEl = {
      get scrollTop() {
        return currentScrollTop;
      },
      set scrollTop(v: number) {
        currentScrollTop = v;
      },
      scrollHeight: 1000,
      clientHeight: 400,
      scrollWidth: 600,
      clientWidth: 600,
    } as unknown as HTMLDivElement;

    let policy = createFollowPolicyState({ initialMode: "following" });
    const keys = ["r0", "r1", "r2", "r3", "r4", "r5", "r6", "r7", "r8", "r9"];

    const virtualizer = new Virtualizer<HTMLDivElement, HTMLDivElement>({
      count: keys.length,
      getScrollElement: () => fakeEl,
      getItemKey: (index) => keys[index]!,
      estimateSize: () => 100,
      observeElementRect: (_instance, cb) => {
        cb({ width: 600, height: 400 });
        return () => {};
      },
      observeElementOffset: (_instance, cb) => {
        cb(currentScrollTop, false);
        return () => {};
      },
      scrollToFn: (offset, options) => {
        scrollWrites.push({
          offset,
          ...(options.adjustments === undefined ? {} : { adjustments: options.adjustments }),
        });
        currentScrollTop = Math.max(0, offset + (options.adjustments ?? 0));
      },
      anchorTo: "end",
      followOnAppend: false,
      scrollEndThreshold: -1,
      useCachedMeasurements: false,
      useAnimationFrameWithResizeObserver: false,
      useScrollendEvent: false,
    });
    virtualizer.shouldAdjustScrollPositionOnItemSizeChange = (item, _delta, instance) =>
      shouldAdjustForRowResize(policy, item, instance.scrollOffset);

    const dispose = virtualizer._didMount();
    virtualizer._willUpdate();
    scrollWrites.length = 0;

    // 1. At bottom in `following` mode: resizing last item must NOT trigger TanStack auto-chase
    // because scrollEndThreshold is -1 AND predicate returns false while following.
    currentScrollTop = 600;
    virtualizer.scrollOffset = 600;
    virtualizer.resizeItem(9, 180);
    expect(scrollWrites).toHaveLength(0);

    // 2. Released at scrollOffset = 400:
    // - Resizing item 1 (end = 200 <= 400) MUST trigger a +50 adjustment.
    // - Resizing item 4 (start = 450, end = 550 > 400) MUST NOT trigger adjustment.
    policy = createFollowPolicyState({ initialMode: "released", distanceFromBottom: 200 });
    currentScrollTop = 400;
    virtualizer.scrollOffset = 400;
    virtualizer.resizeItem(1, 150);
    expect(scrollWrites).toHaveLength(1);
    expect(scrollWrites[0]).toEqual({ offset: 400, adjustments: 50 });

    virtualizer.resizeItem(4, 240);
    expect(scrollWrites).toHaveLength(1);

    // 3. Canceling an in-flight `scrollToEnd` via `cancelScroll()` ensures subsequent
    // above-viewport resize adjustments are not swallowed by a stale command read-back.
    virtualizer.scrollToEnd({ behavior: "auto" });
    virtualizer.cancelScroll();
    scrollWrites.length = 0;
    currentScrollTop = 400;
    virtualizer.scrollOffset = 400;
    virtualizer.resizeItem(0, 160);
    expect(scrollWrites).toHaveLength(1);
    expect(scrollWrites[0]).toEqual({ offset: 400, adjustments: 60 });

    dispose();
  });

  it("suppresses implicit TanStack anchorTo:end upward writes while following and prevents false detach after passive floor shrink + growth", () => {
    const marks = new ProgrammaticScrollMarks();
    let policy = createFollowPolicyState({ initialMode: "following" });

    // 1. Implicit TanStack anchor/adjustment writes are suppressed while following,
    //    whereas explicit follow writes and released-mode anchor writes remain allowed.
    expect(shouldSuppressVirtualizerAnchorWrite(policy, null, { adjustments: -120 })).toBe(true);
    expect(shouldSuppressVirtualizerAnchorWrite(policy, null, {})).toBe(true);
    expect(shouldSuppressVirtualizerAnchorWrite(policy, "follow", { behavior: "auto" })).toBe(
      false,
    );
    const released = createFollowPolicyState({ initialMode: "released", distanceFromBottom: 300 });
    expect(shouldSuppressVirtualizerAnchorWrite(released, null, { adjustments: -120 })).toBe(false);

    // 2. Passive browser floor shrink (e.g. process folding: 4234 -> 4200) followed by
    //    floor growth (4200 -> 4800) before the async scroll echo fires MUST stay `following`.
    let lastObservedTop: number | null = 4234;
    expect(recordPassiveClampReflow(marks, lastObservedTop, 4200, policy.generation)).toBe(true);
    lastObservedTop = 4200;

    // Delayed scroll event arrives at top=4200 after floor already expanded to 4800.
    const matched = marks.consume(4200, 4800);
    expect(matched).toBe("reflow");
    policy = reduceFollowPolicy(policy, {
      type: "scroll",
      cause: matched ?? "reader",
      direction: "none",
      metrics: metrics(4200, 4800),
    });
    expect(policy.mode).toBe("following");

    // 3. Genuine user upward scroll immediately after still detaches cleanly to `released`.
    const readerMatched = marks.consume(4400, 4800);
    expect(readerMatched).toBeNull();
    policy = reduceFollowPolicy(policy, {
      type: "scroll",
      cause: readerMatched ?? "reader",
      direction: "up",
      metrics: metrics(4400, 4800),
    });
    expect(policy.mode).toBe("released");

    // 4. A stale passive reflow mark from an earlier generation must not swallow a later
    //    downward reader scroll back to the same floor after detaching to `released`.
    let genPolicy = createFollowPolicyState({ initialMode: "following" });
    const genMarks = new ProgrammaticScrollMarks();
    expect(recordPassiveClampReflow(genMarks, 4234, 4200, genPolicy.generation)).toBe(true);
    // User scrolls up before the passive shrink echo dispatches.
    const upMatched = genMarks.consume(4000, 4200, genPolicy.generation);
    expect(upMatched).toBeNull();
    genPolicy = reduceFollowPolicy(genPolicy, {
      type: "scroll",
      cause: upMatched ?? "reader",
      direction: "up",
      metrics: metrics(4000, 4200),
    });
    expect(genPolicy.mode).toBe("released");
    // Returning to 4200 under the new generation ignores the stale reflow mark and re-attaches.
    const downMatched = genMarks.consume(4200, 4200, genPolicy.generation);
    expect(downMatched).toBeNull();
    genPolicy = reduceFollowPolicy(genPolicy, {
      type: "scroll",
      cause: downMatched ?? "reader",
      direction: "down",
      metrics: metrics(4200, 4200),
    });
    expect(genPolicy.mode).toBe("following");
  });

  it("compensates single and multi-row top-overscan measurements during pending anchorTo:end commit (including passive floor clamp) while still blocking real unseen user scroll", () => {
    const createScenario = (initialRows: string[], estimates: Record<string, number>) => {
      let keys = [...initialRows];
      let currentScrollTop = 0;
      let scrollHeight = 0;
      const clientHeight = 800;
      let lastObservedTop: number | null = null;
      let pendingAnchorCommit = false;
      const scrollWrites: number[] = [];

      const fakeEl = {
        get scrollTop() {
          return currentScrollTop;
        },
        set scrollTop(v: number) {
          const floor = Math.max(0, scrollHeight - clientHeight);
          currentScrollTop = Math.max(0, Math.min(floor, v));
        },
        get scrollHeight() {
          return scrollHeight;
        },
        clientHeight,
        scrollWidth: 600,
        clientWidth: 600,
        scrollTo(opts: { top?: number }) {
          if (opts.top !== undefined) {
            fakeEl.scrollTop = opts.top;
          }
        },
      } as unknown as HTMLDivElement;

      const policy = createFollowPolicyState({ initialMode: "released", distanceFromBottom: 25 });

      const baseOptions = () => ({
        count: keys.length,
        getScrollElement: () => fakeEl,
        getItemKey: (index: number) => keys[index]!,
        estimateSize: (index: number) => estimates[keys[index]!] ?? 100,
        observeElementRect: (
          _instance: unknown,
          cb: (rect: { width: number; height: number }) => void,
        ) => {
          cb({ width: 600, height: clientHeight });
          return () => {};
        },
        observeElementOffset: (
          _instance: unknown,
          cb: (offset: number, isScrolling: boolean) => void,
        ) => {
          cb(currentScrollTop, false);
          return () => {};
        },
        scrollToFn: (
          offset: number,
          options: { adjustments?: number; behavior?: "auto" | "smooth" | "instant" },
        ) => {
          const target = Math.max(0, offset + (options.adjustments ?? 0));
          scrollWrites.push(target);
          fakeEl.scrollTop = target;
          lastObservedTop = fakeEl.scrollTop;
        },
        anchorTo: "end" as const,
        followOnAppend: false,
        scrollEndThreshold: -1,
        useCachedMeasurements: false,
        useAnimationFrameWithResizeObserver: false,
        useScrollendEvent: false,
      });

      const virtualizer = new Virtualizer<HTMLDivElement, HTMLDivElement>(baseOptions());
      virtualizer.shouldAdjustScrollPositionOnItemSizeChange = (item, _delta, instance) =>
        shouldAdjustVirtualizerItemSizeChange({
          policy,
          item,
          instance,
          element: fakeEl,
          isIOSWebKit: false,
          syncMeasuringTopOverscan: false,
          pendingAnchorCommit,
          lastObservedTop,
        });

      const dispose = virtualizer._didMount();
      scrollHeight = virtualizer.getTotalSize();
      virtualizer._willUpdate();
      scrollWrites.length = 0;

      const setScrollPosition = (top: number) => {
        currentScrollTop = top;
        lastObservedTop = top;
        virtualizer.scrollOffset = top;
      };

      const renderFold = (nextKeys: string[], nextDomScrollHeight: number) => {
        const prevOffset = virtualizer.scrollOffset;
        keys = [...nextKeys];
        virtualizer.setOptions(baseOptions());
        if (didVirtualizerAnchorOffsetChange(prevOffset, virtualizer.scrollOffset)) {
          pendingAnchorCommit = true;
        }
        // Simulate DOM commit: layout updates scrollHeight and passively clamps scrollTop if floor shrank.
        scrollHeight = nextDomScrollHeight;
        const newFloor = Math.max(0, scrollHeight - clientHeight);
        if (currentScrollTop > newFloor) {
          currentScrollTop = newFloor;
        }
      };

      const flushCommit = () => {
        virtualizer._willUpdate();
        pendingAnchorCommit = false;
      };

      return {
        virtualizer,
        fakeEl,
        scrollWrites,
        setScrollPosition,
        renderFold,
        flushCommit,
        setUnseenDomTop: (top: number) => {
          currentScrollTop = top;
        },
        dispose,
      };
    };

    // Case 1: Single unmeasured top-overscan row grows by +4000px during fold commit
    // (before `_willUpdate()` writes the negative `anchorDelta`).
    {
      const rows = ["old-0", "mega-1", "proc-a", "proc-b", "proc-c", "ans-last"];
      const estimates: Record<string, number> = {
        "old-0": 2000,
        "mega-1": 1000, // Actual DOM height will be 5000 (+4000 delta)
        "proc-a": 1000,
        "proc-b": 1000,
        "proc-c": 1000,
        "ans-last": 1000,
      };
      // Initial total = 7000, floor = 6200. Reader released 25px above floor at top = 6175
      // (anchored on ans-last at start=6000, offsetInRow=175).
      const s = createScenario(rows, estimates);
      s.setScrollPosition(6175);

      // Fold removes proc-a/b/c (-3000 estimated). `setOptions` pre-writes scrollOffset = 3175.
      // Meanwhile newly mounted unmeasured mega-1 actually occupies 5000px in DOM, so real DOM
      // scrollHeight = 2000 + 5000 + 1000 = 8000 (ans-last real DOM start = 7000, target top = 7175).
      s.renderFold(["old-0", "mega-1", "ans-last"], 8000);
      expect(s.virtualizer.scrollOffset).toBe(3175);
      expect(s.fakeEl.scrollTop).toBe(6175); // Not written yet before `_willUpdate()`.

      // Child ref synchronously measures mega-1 (index 1) BEFORE `_willUpdate()`.
      s.virtualizer.resizeItem(1, 5000);
      s.flushCommit();

      // Anchor ans-last stayed at exact offsetInRow=175 (7000 + 175 = 7175), NOT dumped at 3175!
      expect(s.virtualizer.scrollOffset).toBe(7175);
      expect(s.fakeEl.scrollTop).toBe(7175);
      s.dispose();
    }

    // Case 2: Multiple consecutive top-overscan rows measured in the same commit
    // AFTER a passive browser floor clamp (`el.scrollTop` clamped down to shrunk floor).
    {
      const rows = ["old-0", "mega-1", "hist-2", "proc-a", "proc-b", "proc-c", "ans-last"];
      const estimates: Record<string, number> = {
        "old-0": 2000,
        "mega-1": 1000, // Actual 3800 (+2800)
        "hist-2": 200, // Actual 320 (+120)
        "proc-a": 1000,
        "proc-b": 1000,
        "proc-c": 1000,
        "ans-last": 1000,
      };
      // Initial total = 7200, floor = 6400. Reader at 6375 (ans-last start=6200, offsetInRow=175).
      const s = createScenario(rows, estimates);
      s.setScrollPosition(6375);

      // Fold removes proc-a/b/c (-3000), while actual mega-1 (+2800) + hist-2 (+120) = +2920.
      // Real DOM scrollHeight = 7200 - 3000 + 2920 = 7120 -> floor = 6320 (< 6375!).
      // Browser passively clamps el.scrollTop from 6375 down to 6320 before child refs run.
      s.renderFold(["old-0", "mega-1", "hist-2", "ans-last"], 7120);
      expect(s.virtualizer.scrollOffset).toBe(3375);
      expect(s.fakeEl.scrollTop).toBe(6320);

      // Both top-overscan rows measure synchronously in the same commit before `_willUpdate()`.
      s.virtualizer.resizeItem(1, 3800);
      s.virtualizer.resizeItem(2, 320);
      s.flushCommit();

      // Exact compensated target: 3375 + 2800 + 120 = 6295 (ans-last real start=6120, +175 = 6295).
      expect(s.virtualizer.scrollOffset).toBe(6295);
      expect(s.fakeEl.scrollTop).toBe(6295);

      // Once `_willUpdate()` clears the pending anchor window, a later unseen user scroll
      // is blocked again using `offset - holdOffset`.
      s.setUnseenDomTop(5800);
      s.scrollWrites.length = 0;
      s.virtualizer.resizeItem(0, 2400);
      expect(s.scrollWrites).toHaveLength(0);
      s.dispose();
    }

    // Case 3: Genuine unseen user scroll in the same pending anchor commit window
    // (`el.scrollTop` moved away from `lastObservedTop` without passive floor clamp) is STILL blocked.
    {
      const rows = ["old-0", "mega-1", "proc-a", "proc-b", "proc-c", "ans-last"];
      const estimates: Record<string, number> = {
        "old-0": 2000,
        "mega-1": 1000,
        "proc-a": 1000,
        "proc-b": 1000,
        "proc-c": 1000,
        "ans-last": 1000,
      };
      const s = createScenario(rows, estimates);
      s.setScrollPosition(6175);

      s.renderFold(["old-0", "mega-1", "ans-last"], 8000);
      // User scrolled upward to 5500 right before commit; scroll event has not yet fired.
      s.setUnseenDomTop(5500);

      s.scrollWrites.length = 0;
      s.virtualizer.resizeItem(1, 5000);

      // Compensation write must be blocked to avoid jumping back over the user's unseen scroll.
      expect(s.scrollWrites).toHaveLength(0);
      expect(s.virtualizer.scrollOffset).toBe(3175);
      s.dispose();
    }
  });
});
