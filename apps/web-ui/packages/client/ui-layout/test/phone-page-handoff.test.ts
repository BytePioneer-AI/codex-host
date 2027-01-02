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
