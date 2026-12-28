import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import test from "node:test";
import type { Page } from "playwright-core";
import { waitForStableBrowserFrame } from "../src/sidebar-browser-lifecycle.ts";

function fakePage(evaluate: () => Promise<void>): Page {
  return {
    isClosed: () => false,
    evaluate,
  } as unknown as Page;
}

test("waitForStableBrowserFrame removes abort listener and clears timer when evaluate resolves quickly", async () => {
  const controller = new AbortController();
  const clearTimeoutSpy = globalThis.clearTimeout;
  const cleared: unknown[] = [];
  globalThis.clearTimeout = ((id: ReturnType<typeof setTimeout>) => {
    cleared.push(id);
    return clearTimeoutSpy(id);
  }) as typeof clearTimeout;
  try {
    await waitForStableBrowserFrame({
      page: fakePage(async () => undefined),
      hasPendingDialog: false,
      needsFrameStabilization: false,
      clearFrameStabilization: () => undefined,
      signal: controller.signal,
    });
  } finally {
    globalThis.clearTimeout = clearTimeoutSpy;
  }

  assert.equal(getEventListeners(controller.signal, "abort").length, 0);
  assert.ok(cleared.length >= 1);
});

test("waitForStableBrowserFrame resolves promptly on abort during frame wait and cleans listeners", async () => {
  const controller = new AbortController();
  const started = Date.now();
  const promise = waitForStableBrowserFrame({
    page: fakePage(() => new Promise<void>(() => undefined)),
    hasPendingDialog: false,
    needsFrameStabilization: true,
    clearFrameStabilization: () => {
      assert.fail("should not clear stabilization after abort");
    },
    signal: controller.signal,
  });

  setTimeout(() => controller.abort(), 10);
  await promise;

  assert.ok(Date.now() - started < 500);
  assert.equal(getEventListeners(controller.signal, "abort").length, 0);
});

test("waitForStableBrowserFrame aborts promptly during 40ms stabilization wait without leaking listeners", async () => {
  const controller = new AbortController();
  const origSetTimeout = globalThis.setTimeout;
  const origClearTimeout = globalThis.clearTimeout;
  let stabilizationTimer: ReturnType<typeof setTimeout> | undefined;
  let timerCallbackRan = false;
  const cleared: unknown[] = [];
  let clearedCount = 0;

  globalThis.setTimeout = ((...args: Parameters<typeof setTimeout>) => {
    const [callback, delay, ...rest] = args;
    if (delay === 40 && typeof callback === "function") {
      const wrapped = (...cbArgs: unknown[]) => {
        timerCallbackRan = true;
        return (callback as (...inner: unknown[]) => unknown)(...cbArgs);
      };
      const id = origSetTimeout(wrapped, delay, ...rest);
      stabilizationTimer = id;
      return id;
    }
    return origSetTimeout(...args);
  }) as typeof setTimeout;
  globalThis.clearTimeout = ((id: ReturnType<typeof setTimeout>) => {
    cleared.push(id);
    return origClearTimeout(id);
  }) as typeof clearTimeout;

  try {
    await waitForStableBrowserFrame({
      page: fakePage(async () => undefined),
      hasPendingDialog: false,
      needsFrameStabilization: true,
      clearFrameStabilization: () => {
        clearedCount += 1;
        queueMicrotask(() => controller.abort());
      },
      signal: controller.signal,
    });
  } finally {
    globalThis.setTimeout = origSetTimeout;
    globalThis.clearTimeout = origClearTimeout;
  }

  assert.equal(clearedCount, 1);
  assert.notEqual(stabilizationTimer, undefined);
  assert.equal(timerCallbackRan, false);
  assert.ok(cleared.includes(stabilizationTimer));
  assert.equal(getEventListeners(controller.signal, "abort").length, 0);
});
