import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { handOffPhonePage } from "../src/client/phone-page-handoff.ts";

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("renders after the next frame, or at once when another tap needs its turn", () => {
  let frame: FrameRequestCallback = () => {};
  vi.stubGlobal("requestAnimationFrame", (run: FrameRequestCallback) => {
    frame = run;
    return 1;
  });
  const render = vi.fn();
  handOffPhonePage(null, render);
  expect(render).not.toHaveBeenCalled();
  frame(0);
  expect(render).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1);
  expect(render).toHaveBeenCalledTimes(1);

  const hurried = vi.fn();
  handOffPhonePage(null, hurried)();
  expect(hurried).toHaveBeenCalledTimes(1);
  vi.runAllTimers();
  expect(hurried).toHaveBeenCalledTimes(1);
});

it("renders without a frame when the page is throttled", () => {
  vi.stubGlobal("requestAnimationFrame", () => 1);
  const render = vi.fn();
  handOffPhonePage(null, render);
  vi.advanceTimersByTime(200);
  expect(render).toHaveBeenCalledTimes(1);
});

interface FakeFade {
  keyframes: Array<{ opacity: number }>;
  options: { duration?: number; easing?: string; fill?: string };
  currentTime: number;
  cancel: ReturnType<typeof vi.fn>;
}

function stubFrame(): () => void {
  let frame: FrameRequestCallback = () => {};
  vi.stubGlobal("requestAnimationFrame", (run: FrameRequestCallback) => {
    frame = run;
    return 1;
  });
  return () => {
    frame(0);
  };
}

function pageDouble(tokens: Record<string, string> | null): {
  page: HTMLElement;
  fades: FakeFade[];
  reads: ReturnType<typeof vi.fn>;
} {
  const fades: FakeFade[] = [];
  const reads = vi.fn(() => ({
    getPropertyValue: (name: string) => tokens?.[name] ?? "",
  }));
  const page = {
    isConnected: true,
    ownerDocument: {
      documentElement: {},
      defaultView: tokens === null ? null : { getComputedStyle: reads },
    },
    animate(keyframes: Array<{ opacity: number }>, options: FakeFade["options"]) {
      const fade: FakeFade = { keyframes, options, currentTime: 0, cancel: vi.fn() };
      fades.push(fade);
      return fade;
    },
  };
  return { page: page as unknown as HTMLElement, fades, reads };
}

it("fades with the shared motion tokens and reuses the parsed document", () => {
  const easeIn = "cubic-bezier(0.4, 0, 1, 1)";
  const easeOut = "cubic-bezier(0.3, 1, 0.4, 1)";
  const first = pageDouble({
    "--dsw-duration-instant": "0.12s",
    "--dsw-duration-fast": "140ms",
    "--dsw-ease-in": easeIn,
    "--dsw-ease-out": easeOut,
  });
  const frame = stubFrame();
  const render = vi.fn();
  handOffPhonePage(first.page, render);
  expect(first.fades[0]?.options).toEqual({ duration: 120, easing: easeIn, fill: "forwards" });
  first.fades[0]!.currentTime = 30;
  frame();
  vi.advanceTimersByTime(1);
  expect(render).toHaveBeenCalledTimes(1);
  frame();
  expect(first.fades[1]?.keyframes).toEqual([{ opacity: 0.75 }, { opacity: 1 }]);
  expect(first.fades[1]?.options).toEqual({ duration: 140, easing: easeOut });
  expect(first.fades[0]?.cancel).toHaveBeenCalledTimes(1);

  handOffPhonePage(first.page, vi.fn());
  expect(first.reads).toHaveBeenCalledTimes(1);

  const seconds = pageDouble({
    "--dsw-duration-instant": "90ms",
    "--dsw-duration-fast": "0.14s",
    "--dsw-ease-in": easeIn,
    "--dsw-ease-out": "cubic-bezier(0.22, 1, 0.36, 1)",
  });
  const secondFrame = stubFrame();
  handOffPhonePage(seconds.page, vi.fn());
  expect(seconds.fades[0]?.options.duration).toBe(90);
  expect(seconds.fades[0]?.options.easing).toBe(easeIn);
  seconds.fades[0]!.currentTime = 45;
  secondFrame();
  vi.advanceTimersByTime(1);
  secondFrame();
  expect(seconds.fades[1]?.keyframes).toEqual([{ opacity: 0.5 }, { opacity: 1 }]);
  expect(seconds.fades[1]?.options.duration).toBe(140);
});

it("falls back when motion tokens are missing or unparsable", () => {
  const easeIn = "cubic-bezier(0.4, 0, 1, 1)";
  const easeOut = "cubic-bezier(0.22, 1, 0.36, 1)";
  const missing = pageDouble(null);
  const frame = stubFrame();
  handOffPhonePage(missing.page, vi.fn());
  expect(missing.reads).not.toHaveBeenCalled();
  expect(missing.fades[0]?.options).toEqual({
    duration: 90,
    easing: easeIn,
    fill: "forwards",
  });
  missing.fades[0]!.currentTime = 90;
  frame();
  vi.advanceTimersByTime(1);
  frame();
  expect(missing.fades[1]?.keyframes).toEqual([{ opacity: 0 }, { opacity: 1 }]);
  expect(missing.fades[1]?.options).toEqual({ duration: 140, easing: easeOut });

  const broken = pageDouble({
    "--dsw-duration-instant": "nope",
    "--dsw-duration-fast": "fast",
    "--dsw-ease-in": "ease-in",
    "--dsw-ease-out": "ease-out",
  });
  handOffPhonePage(broken.page, vi.fn());
  handOffPhonePage(broken.page, vi.fn());
  expect(broken.reads).toHaveBeenCalledTimes(1);
  expect(broken.fades[0]?.options).toEqual({ duration: 90, easing: easeIn, fill: "forwards" });
  expect(broken.fades[1]?.options).toEqual({ duration: 90, easing: easeIn, fill: "forwards" });
});
