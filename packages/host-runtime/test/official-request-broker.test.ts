import type { JsonObject } from "@codexhost/protocol-core";
import { describe, expect, it, vi } from "vitest";

import { OfficialRequestBroker } from "../src/official-request-broker.js";

describe("OfficialRequestBroker", () => {
  it("correlates only its isolated internal response", async () => {
    const sent: JsonObject[] = [];
    const broker = new OfficialRequestBroker({
      send(request) {
        sent.push(request);
        return Promise.resolve();
      },
      nextId: () => "codexhost:official:one",
    });
    const response = broker.request("thread/list", { limit: 2 });
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    expect(broker.handle({ id: 99, result: {} })).toBe(false);
    expect(broker.handle({ id: "codexhost:official:one", result: { data: [] } })).toBe(true);
    await expect(response).resolves.toEqual({
      id: "codexhost:official:one",
      result: { data: [] },
    });
    expect(broker.pendingCount).toBe(0);
  });

  it("rejects duplicate internal IDs and consumes a late retired response", async () => {
    const broker = new OfficialRequestBroker({
      send: () => Promise.resolve(),
      nextId: () => "codexhost:official:duplicate",
    });
    const first = broker.request("thread/list", {});
    await expect(broker.request("thread/list", {})).rejects.toThrow("duplicated");
    broker.handle({ id: "codexhost:official:duplicate", result: { data: [] } });
    await expect(first).resolves.toBeDefined();
    expect(broker.handle({ id: "codexhost:official:duplicate", result: { data: [] } })).toBe(true);
  });

  it("settles pending requests on timeout, send failure, and shutdown", async () => {
    const timedOut = new OfficialRequestBroker({
      send: () => Promise.resolve(),
      timeoutMs: 5,
      nextId: () => "codexhost:official:timeout",
    });
    await expect(timedOut.request("thread/list", {})).rejects.toThrow("timed out");

    const failedSend = new OfficialRequestBroker({
      send: () => Promise.reject(new Error("write failed")),
      nextId: () => "codexhost:official:write",
    });
    await expect(failedSend.request("thread/list", {})).rejects.toThrow("write failed");

    const closed = new OfficialRequestBroker({
      send: () => Promise.resolve(),
      nextId: () => "codexhost:official:close",
    });
    const pending = closed.request("thread/list", {});
    closed.failAll(new Error("official closed"));
    await expect(pending).rejects.toThrow("official closed");
    expect(closed.pendingCount).toBe(0);
  });

  it("bounds large history resume without forwarding the local hint or changing other deadlines", async () => {
    vi.useFakeTimers();
    try {
      const sent: JsonObject[] = [];
      const broker = new OfficialRequestBroker({
        send: async (rpc) => {
          sent.push(rpc);
        },
      });
      const params = { threadId: "large", excludeTurns: true };
      const large = expect(
        broker.request("thread/resume", {
          ...params,
          codexhostLargeHistory: true,
        }),
      ).rejects.toThrow("timed out");
      const ordinary = expect(broker.request("thread/resume", params)).rejects.toThrow("timed out");
      expect(sent[0]?.params).toEqual(params);
      await vi.advanceTimersByTimeAsync(30_001);
      await ordinary;
      expect(broker.pendingCount).toBe(1);
      await vi.advanceTimersByTimeAsync(60_000);
      await large;
      expect(broker.pendingCount).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("retains idle unsubscribe responses past the normal deadline until reply or connection close", async () => {
    vi.useFakeTimers();
    try {
      let next = 0;
      const broker = new OfficialRequestBroker({
        send: async () => {},
        timeoutMs: 30,
        nextId: () => `codexhost:official:${++next}`,
      });
      const ordinary = expect(
        broker.request("thread/unsubscribe", { threadId: "ordinary" }),
      ).rejects.toThrow("timed out");
      const replied = broker.request("thread/unsubscribe", { threadId: "late" }, true);
      const disconnected = broker.request("thread/unsubscribe", { threadId: "closing" }, true);
      await vi.advanceTimersByTimeAsync(31);
      await ordinary;
      expect(broker.pendingCount).toBe(2);
      const reply = { id: "codexhost:official:2", result: { status: "unsubscribed" } };
      expect(broker.handle(reply)).toBe(true);
      await expect(replied).resolves.toEqual(reply);
      broker.failAll(new Error("official connection closed"));
      await expect(disconnected).rejects.toThrow("official connection closed");
      expect(broker.pendingCount).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});
