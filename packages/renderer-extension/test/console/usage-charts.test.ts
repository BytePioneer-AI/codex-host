// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  hourlyChart,
  trendChart,
  type Bucket,
  type ChartPointer,
} from "../../src/console/usage/charts.js";
import { emptyTotals } from "../../src/console/usage/format.js";

function makeBuckets(count: number): Bucket[] {
  return Array.from({ length: count }, (_, index) => {
    const day = String(index + 1).padStart(2, "0");
    const totals = { ...emptyTotals(), requests: index + 1, costUsd: index + 1, outputTokens: 100 };
    return {
      key: `2026-12-${day}`,
      short: `Dec ${day}`,
      long: `Dec ${day}, 2026`,
      totals,
      series: new Map([["all", totals]]),
    };
  });
}

describe("usage trendChart pointermove optimization", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    document.body.innerHTML = "";
  });

  it("coalesces pointermove via rAF and moves tooltip without rebuilding content or re-measuring layout on same bar", () => {
    const rafQueue: FrameRequestCallback[] = [];
    let nextRafId = 1;
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      rafQueue.push(cb);
      return nextRafId++;
    });
    vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => undefined);

    const controller = new AbortController();
    const pointer: ChartPointer = { index: -1, x: 0 };
    const element = trendChart(document, {
      key: "trend",
      locale: "en",
      buckets: makeBuckets(4),
      series: [{ key: "all", label: "Claude", color: "var(--usage-series-1)" }],
      measure: "cost",
      labels: { cost: "Cost", tokens: "Tokens", hint: "Hint" },
      selected: null,
      pointer,
      signal: controller.signal,
    });
    document.body.append(element);

    const wrapper = element.querySelector<HTMLElement>(".console-usage-chart-wrap")!;
    const svg = element.querySelector<SVGSVGElement>("svg")!;
    const tooltip = wrapper.querySelector<HTMLElement>(".console-usage-tooltip")!;

    const box = {
      x: 0,
      y: 0,
      left: 0,
      top: 0,
      right: 720,
      bottom: 190,
      width: 720,
      height: 190,
      toJSON: () => ({}),
    } as DOMRect;
    const svgRectSpy = vi.spyOn(svg, "getBoundingClientRect").mockReturnValue(box);
    const wrapRectSpy = vi.spyOn(wrapper, "getBoundingClientRect").mockReturnValue(box);
    let offsetWidthReads = 0;
    Object.defineProperty(tooltip, "offsetWidth", {
      configurable: true,
      get: () => {
        offsetWidthReads += 1;
        return 180;
      },
    });
    Object.defineProperty(tooltip, "offsetHeight", {
      configurable: true,
      get: () => 80,
    });

    // Three pointermove events in the same animation frame coalesce into one rAF callback.
    wrapper.dispatchEvent(new MouseEvent("pointermove", { clientX: 60 }));
    wrapper.dispatchEvent(new MouseEvent("pointermove", { clientX: 70 }));
    wrapper.dispatchEvent(new MouseEvent("pointermove", { clientX: 80 }));
    expect(rafQueue).toHaveLength(1);

    const replaceSpy = vi.spyOn(tooltip, "replaceChildren");
    rafQueue.shift()!(16);
    expect(tooltip.hidden).toBe(false);
    expect(pointer.index).toBe(0);
    expect(replaceSpy).toHaveBeenCalledTimes(1);
    const firstTransform = tooltip.style.transform;
    expect(firstTransform).toContain("translate3d(");

    // Clear measurement counters; subsequent moves within the SAME bar must NOT rebuild content
    // or trigger getBoundingClientRect / offsetWidth reads, while still updating transform.
    svgRectSpy.mockClear();
    wrapRectSpy.mockClear();
    replaceSpy.mockClear();
    offsetWidthReads = 0;

    wrapper.dispatchEvent(new MouseEvent("pointermove", { clientX: 95 }));
    rafQueue.shift()!(32);
    wrapper.dispatchEvent(new MouseEvent("pointermove", { clientX: 110 }));
    rafQueue.shift()!(48);

    expect(pointer.index).toBe(0);
    expect(replaceSpy).not.toHaveBeenCalled();
    expect(svgRectSpy).not.toHaveBeenCalled();
    expect(wrapRectSpy).not.toHaveBeenCalled();
    expect(offsetWidthReads).toBe(0);
    expect(tooltip.style.transform).not.toBe(firstTransform);

    // Moving to a different bar rebuilds tooltip content once for the new bucket.
    wrapper.dispatchEvent(new MouseEvent("pointermove", { clientX: 400 }));
    rafQueue.shift()!(64);
    expect(pointer.index).toBe(2);
    expect(replaceSpy).toHaveBeenCalledTimes(1);
    expect(tooltip.textContent).toContain("Dec 03, 2026");

    controller.abort();
  });

  it("hides hourly heatmap tooltip when leaving a cell onto labels/gaps and re-reads coordinates on cell switch", () => {
    const controller = new AbortController();
    const element = hourlyChart(document, {
      cells: [
        {
          weekday: 1,
          hour: 9,
          totals: { ...emptyTotals(), requests: 2, costUsd: 1.25, outputTokens: 100 },
        },
        {
          weekday: 1,
          hour: 10,
          totals: { ...emptyTotals(), requests: 3, costUsd: 2.5, outputTokens: 200 },
        },
      ],
      measure: "cost",
      singleDay: false,
      locale: "en",
      weekStartsOnMonday: true,
      labels: { cost: "Cost", tokens: "Tokens" },
      signal: controller.signal,
    });
    document.body.append(element);

    const tooltip = element.querySelector<HTMLElement>(".console-usage-tooltip")!;
    const cells = element.querySelectorAll<HTMLElement>(".console-usage-heatmap__cell");
    const dayLabel = element.querySelector<HTMLElement>(".console-usage-heatmap__day")!;
    const cellA = cells[9]!;
    const cellB = cells[10]!;

    let wrapTop = 100;
    vi.spyOn(element, "getBoundingClientRect").mockImplementation(
      () =>
        ({
          x: 0,
          y: wrapTop,
          left: 0,
          top: wrapTop,
          right: 500,
          bottom: wrapTop + 220,
          width: 500,
          height: 220,
          toJSON: () => ({}),
        }) as DOMRect,
    );
    vi.spyOn(cellA, "getBoundingClientRect").mockImplementation(
      () =>
        ({
          x: 60,
          y: wrapTop + 20,
          left: 60,
          top: wrapTop + 20,
          right: 80,
          bottom: wrapTop + 40,
          width: 20,
          height: 20,
          toJSON: () => ({}),
        }) as DOMRect,
    );
    vi.spyOn(cellB, "getBoundingClientRect").mockImplementation(
      () =>
        ({
          x: 84,
          y: wrapTop + 50,
          left: 84,
          top: wrapTop + 50,
          right: 104,
          bottom: wrapTop + 70,
          width: 20,
          height: 20,
          toJSON: () => ({}),
        }) as DOMRect,
    );

    cellA.dispatchEvent(new MouseEvent("pointerover", { bubbles: true }));
    expect(tooltip.hidden).toBe(false);
    expect(tooltip.textContent).toContain("$1.25");

    // Moving onto a non-cell label hides the tooltip immediately.
    cellA.dispatchEvent(new MouseEvent("pointerout", { bubbles: true, relatedTarget: dayLabel }));
    expect(tooltip.hidden).toBe(true);

    // Simulate page scroll shifting wrapper's viewport top; switching to cellB reads fresh rects.
    wrapTop = 20;
    cellB.dispatchEvent(new MouseEvent("pointerover", { bubbles: true }));
    expect(tooltip.hidden).toBe(false);
    expect(tooltip.textContent).toContain("$2.50");
    expect(tooltip.style.transform).toBe("translate3d(108px, 74px, 0)");

    // Moving onto grid gap (non-cell target) also hides tooltip.
    dayLabel.dispatchEvent(new MouseEvent("pointerover", { bubbles: true }));
    expect(tooltip.hidden).toBe(true);

    controller.abort();
  });
});
