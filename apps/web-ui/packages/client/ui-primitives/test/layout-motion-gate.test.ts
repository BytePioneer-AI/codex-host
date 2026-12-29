// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  acquireMotionLease,
  createLayoutTask,
  createVerticalViewportObserver,
  layoutMotionFor,
  replaceMotionLease,
} from "../src/layout-motion-gate.ts";

function app() {
  const root = document.createElement("main");
  root.dataset.cxRegion = "app";
  root.append(document.createElement("section"));
  return root;
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("layout motion", () => {
  it("waits for independent gestures and only the newest animation release", async () => {
    const root = app();
    const motion = layoutMotionFor(root.firstElementChild!);
    const settled: string[] = [];
    motion.onSettled(() => settled.push("idle"));
    const first = acquireMotionLease(root, "drag");
    const second = acquireMotionLease(root, "drag");
    const stale = replaceMotionLease(root, "sidebar");
    replaceMotionLease(root, "sidebar");
    const latest = replaceMotionLease(root, "sidebar");
    first();
    first();
    stale();
    second();
    await Promise.resolve();
    expect(motion.active).toBe(true);
    expect(settled).toEqual([]);
    latest();
    latest();
    await Promise.resolve();
    expect(motion.active).toBe(false);
    expect(settled).toEqual(["idle"]);
  });

  it("isolates app roots and uses the owner document outside a frame", () => {
    const root = app();
    const other = document.implementation.createHTMLDocument();
    const finish = acquireMotionLease(root.firstElementChild!, "width");
    const finishOther = acquireMotionLease(other, "drag");
    expect(layoutMotionFor(root).active).toBe(true);
    expect(layoutMotionFor(app()).active).toBe(false);
    expect(layoutMotionFor(document.body).active).toBe(false);
    expect(layoutMotionFor(other.body).active).toBe(true);
    finishOther();
    finish();
  });

  it("rechecks before and during delivery, isolating a failed refresh", async () => {
    const root = app();
    const gate = layoutMotionFor(root);
    const seen: string[] = [];
    let resume: (() => void) | undefined;
    const stop = gate.onSettled(() => {
      stop();
      resume = acquireMotionLease(root, "nested");
      seen.push("nested");
    });
    vi.spyOn(console, "error").mockImplementation(() => {});
    gate.onSettled(() => {
      throw new Error("failed");
    });
    gate.onSettled(() => seen.push("done"));
    acquireMotionLease(root, "first")();
    const finish = acquireMotionLease(root, "next");
    await Promise.resolve();
    expect(seen).toEqual([]);
    finish();
    await Promise.resolve();
    expect(seen).toEqual(["nested"]);
    resume!();
    await Promise.resolve();
    expect(seen).toEqual(["nested", "done"]);
  });

  it("can cancel one refresh, coalesce the next and permanently dispose", async () => {
    const root = app();
    let count = 0;
    const task = createLayoutTask(root, () => count++);
    expect(task.deferIfMoving()).toBe(false);
    for (const action of ["cancel", "run", "dispose", "run"]) {
      const release = acquireMotionLease(root, "drag");
      task.deferIfMoving();
      task.deferIfMoving();
      release();
      if (action === "cancel") task.cancel();
      if (action === "dispose") task.dispose();
      await Promise.resolve();
      expect(count).toBe(action === "cancel" ? 0 : 1);
    }
  });

  it("publishes live height and only the final rounded width without remeasuring", async () => {
    const root = app();
    let resize!: (w: number, h: number) => void;
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(callback: ResizeObserverCallback) {
          resize = (inlineSize, blockSize) =>
            callback(
              [{ contentBoxSize: [{ inlineSize, blockSize }] } as unknown as ResizeObserverEntry],
              this as unknown as ResizeObserver,
            );
        }
        observe() {}
        disconnect() {}
      },
    );
    vi.spyOn(root, "getBoundingClientRect")
      .mockReturnValueOnce(new DOMRect(0, 0, 400.2, 599.8))
      .mockImplementation(() => {
        throw new Error("unexpected layout read");
      });
    const sizes: number[][] = [];
    const dispose = createVerticalViewportObserver(
      { scrollElement: root, targetWindow: window },
      ({ width, height }) => sizes.push([width, height]),
    );
    expect(sizes).toEqual([[400, 600]]);
    resize(400.4, 600);
    const end = acquireMotionLease(root, "drag");
    resize(390, 600);
    resize(380, 570);
    resize(375, 570);
    resize(380, 570);
    expect(sizes).toEqual([
      [400, 600],
      [380, 570],
    ]);
    end();
    await Promise.resolve();
    expect(sizes).toHaveLength(2);
    const finish = acquireMotionLease(root, "width");
    resize(370, 570);
    resize(360.8, 570);
    expect(sizes).toHaveLength(2);
    finish();
    await Promise.resolve();
    expect(sizes).toEqual([
      [400, 600],
      [380, 570],
      [361, 570],
    ]);
    const stop = acquireMotionLease(root, "drag");
    resize(200, 570);
    dispose!();
    stop();
    resize(200, 500);
    await Promise.resolve();
    expect(sizes).toHaveLength(3);
  });
});
