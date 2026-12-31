import { describe, expect, it } from "vitest";

import { DesktopRequestQueue } from "../src/desktop-request-queue.js";

describe("DesktopRequestQueue", () => {
  it("orders each Thread independently and drains admitted work", async () => {
    const queue = new DesktopRequestQueue();
    const release = Promise.withResolvers<undefined>();
    const calls: string[] = [];
    const first = queue.run("thread-a", async () => {
      calls.push("first");
      await release.promise;
    });
    const second = queue.run("thread-a", async () => {
      calls.push("second");
    });
    await Promise.all([
      queue.run("thread-b", async () => {
        calls.push("other");
      }),
      queue.run(undefined, async () => {
        calls.push("unkeyed");
      }),
    ]);
    expect(calls).toEqual(["first", "other", "unkeyed"]);
    let drained = false;
    const draining = queue.drain().then(() => {
      drained = true;
    });
    await Promise.resolve();
    expect(drained).toBe(false);
    release.resolve(undefined);
    await Promise.all([first, second, draining]);
    expect(calls).toEqual(["first", "other", "unkeyed", "second"]);
    expect(drained).toBe(true);
  });

  it("routes an exact interrupt past a queued steer before it starts and bypasses passive reads only while the steer is active", async () => {
    const queue = new DesktopRequestQueue();
    const gate = Promise.withResolvers<void>();
    const steerStarted = Promise.withResolvers<void>();
    const steerGate = Promise.withResolvers<void>();
    const preceding = queue.run("a", () => gate.promise);
    const pending = queue.groupSteer("a", "target", async () => {
      steerStarted.resolve();
      await steerGate.promise;
    });
    const key = (turnId: string, threadId = "a") =>
      queue.routingKey({ id: 7, method: "turn/interrupt", params: { threadId, turnId } }, threadId);
    const readKey = (method: string, threadId = "a") =>
      queue.routingKey({ id: 8, method, params: { threadId } }, threadId);
    try {
      expect(key("wrong")).toBe("a");
      expect(key("target", "b")).toBe("b");
      expect(key("target")).toBeUndefined();
      // While preceding Thread work is still ahead of groupSteer, passive reads stay ordered.
      expect(readKey("thread/read")).toBe("a");
      expect(readKey("thread/turns/list")).toBe("a");
      expect(readKey("thread/items/list")).toBe("a");

      gate.resolve();
      await steerStarted.promise;

      // Once groupSteer is actively waiting for confirmation, passive reads bypass it
      // while mutations keep per-Thread ordering.
      expect(readKey("thread/read")).toBeUndefined();
      expect(readKey("thread/turns/list")).toBeUndefined();
      expect(readKey("thread/items/list")).toBeUndefined();
      expect(readKey("thread/read", "b")).toBe("b");
      expect(readKey("turn/steer")).toBe("a");
      expect(readKey("thread/queue/add")).toBe("a");
      expect(key("target")).toBeUndefined();
    } finally {
      gate.resolve();
      steerGate.resolve();
      await Promise.all([preceding, pending]);
    }
    expect(key("target")).toBe("a");
    expect(readKey("thread/read")).toBe("a");

    // Direct Desktop turn/steer (e.g. forwarded through a shared Host) also lets matching
    // turn/interrupt bypass the Thread queue while keeping passive reads ordered normally.
    const directGate = Promise.withResolvers<void>();
    const directPending = queue.directSteer("a", "direct-turn", () => directGate.promise);
    try {
      expect(key("direct-turn")).toBeUndefined();
      expect(key("other-turn")).toBe("a");
      expect(readKey("thread/read")).toBe("a");
    } finally {
      directGate.resolve();
      await directPending;
    }
    expect(key("direct-turn")).toBe("a");
  });

  it("returns failures to the caller without poisoning subsequent routing or drain", async () => {
    const queue = new DesktopRequestQueue();
    const failure = new Error("routing failed");
    const failed = queue.run("thread", async () => {
      throw failure;
    });
    let ran = false;
    const next = queue.run("thread", async () => {
      ran = true;
    });
    await expect(failed).rejects.toBe(failure);
    await next;
    await queue.drain();
    expect(ran).toBe(true);
  });
});
