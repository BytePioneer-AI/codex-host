import { afterEach, beforeEach, describe, it, expect, vi } from "vitest";
import { parseThreadWatchAllNotice } from "@codexhost/shared-contracts";
import { DelegationWatchSetService } from "../src/delegation-watch-set.js";
import {
  DelegationControlError,
  type DelegationThreadSnapshot,
  type DelegationThreadStatus,
} from "../src/delegation-types.js";
import { type PersistedWatchSet } from "../src/delegation-watch-set-store.js";
import { type WatchSetMember } from "../src/delegation-watch-set-observation.js";

function state(
  threadId: string,
  status: DelegationThreadStatus = "running",
  turnId = "t",
): DelegationThreadSnapshot {
  return {
    threadId,
    status,
    turn: { turnId, status },
    title: threadId,
    harnessId: "pi",
    progress: [],
    result: { availability: "pending" },
  };
}
function harness(pollMs = 20) {
  const data = new Map<string, PersistedWatchSet>();
  const threads = new Map<string, DelegationThreadSnapshot>();
  const read = vi.fn(
    async (m: WatchSetMember) => threads.get((m.hostId ?? "") + m.threadId) ?? state(m.threadId),
  );
  const send = vi.fn(async (_to: string, _text: string) => {});
  const append = vi.fn(async () => {});
  const save = vi.fn(async (r: PersistedWatchSet) => {
    data.set(r.watchSetId, structuredClone(r));
  });
  const store = {
    adopt: async () => structuredClone([...data.values()]),
    save,
    remove: async (id: string) => {
      data.delete(id);
    },
  };
  const options = {
    store,
    read,
    send,
    append,
    checkReceiver: async (id: string) => {
      if (id === "missing") throw new Error("missing receiver");
    },
    pollMs,
    retentionMs: 300,
  };
  const service = new DelegationWatchSetService(options);
  const watch = (...ids: string[]) =>
    service.watchAll({ notifyThreadId: "lead", members: ids.map((threadId) => ({ threadId })) });
  return { service, watch, data, threads, send, read, append, save, options };
}
const tick = (ms = 21) => vi.advanceTimersByTimeAsync(ms);
const lookup = (id: string, notifyThreadId = "lead") => ({ watchSetId: id, notifyThreadId });
beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());
describe("fixed one-shot watch sets", () => {
  it("sends a single summary for six staggered completions", async () => {
    const h = harness(),
      ids = ["a", "b", "c", "d", "e", "f"];
    const result = await h.watch(...ids);
    for (const id of ids) {
      expect(h.send.mock.calls).toEqual([]);
      h.threads.set(id, state(id, "completed"));
      await tick();
    }
    await tick(80);
    expect(h.send.mock.calls).toHaveLength(1);
    expect(parseThreadWatchAllNotice(h.send.mock.calls[0]![1])).toMatchObject({
      watchSetId: result.watchSetId,
      reason: "allCompleted",
      completedCount: 6,
    });
    expect(h.data.size).toBe(0);
  });
  it.each(["completed", "failed", "needsInput"] as const)(
    "returns initial %s without a wake",
    async (outcome) => {
      const h = harness(),
        s = state("a", outcome === "needsInput" ? "running" : outcome);
      if (outcome === "needsInput")
        s.pendingQuestions = [{ interactionId: "q", turnId: "t" } as never];
      h.threads.set("a", s);
      const result = await h.watch("a");
      expect(result).toMatchObject({
        deliveryState: "settled",
        completedCount: outcome === "completed" ? 1 : 0,
        members: [
          {
            state: outcome,
            ...(outcome === "needsInput" ? { turnId: "t", interactionId: "q" } : {}),
          },
        ],
      });
      expect(h.data.size).toBe(0);
      await tick(100);
      expect(h.send.mock.calls).toEqual([]);
    },
  );
  it("settles concurrent failures once and never sends a tail report", async () => {
    const h = harness();
    await h.watch("a", "b", "c");
    h.threads.set("a", state("a", "failed"));
    h.threads.set("b", state("b", "failed"));
    await tick();
    h.threads.set("c", state("c", "completed"));
    await tick(100);
    expect(h.send.mock.calls).toHaveLength(1);
    expect(parseThreadWatchAllNotice(h.send.mock.calls[0]![1])).toMatchObject({
      reason: "memberFailed",
      completedCount: 0,
      members: [{ threadId: "a" }, { threadId: "b" }, { threadId: "c", state: "running" }],
    });
  });
  it("reads the whole roster again after saving", async () => {
    const h = harness();
    h.save.mockImplementationOnce(async (r) => {
      h.data.set(r.watchSetId, structuredClone(r));
      h.threads.set("b", state("b", "failed"));
    });
    const result = await h.watch("a", "b");
    expect(result).toMatchObject({
      deliveryState: "settled",
      reason: "memberFailed",
      members: [{ state: "running" }, { state: "failed" }],
    });
    await tick();
    expect(h.send.mock.calls).toEqual([]);
  });
  it("holds a stale observation across cancellation and records the accepted cancel", async () => {
    const h = harness();
    h.threads.set("a", state("a", "running", "first"));
    const r = await h.watch("a");
    const late = Promise.withResolvers<DelegationThreadSnapshot>();
    h.read.mockReturnValueOnce(late.promise);
    await tick(1);
    const cancel = Promise.withResolvers<{ turnId: string }>();
    const held = h.service.holdTarget(
      "a",
      undefined,
      () => cancel.promise,
      (result) => result,
    );
    late.resolve(state("a", "completed"));
    await tick();
    expect(h.send.mock.calls).toEqual([]);
    cancel.resolve({ turnId: "second" });
    await held;
    await tick();
    expect(await h.service.getWatchSetSnapshot(lookup(r.watchSetId))).toMatchObject({
      reason: "memberCancelled",
      members: [{ state: "cancelled", turnId: "second" }],
    });
    expect(h.send.mock.calls).toHaveLength(1);
  });
  it("separates matching local/Peer identifiers and waits for a particular Turn", async () => {
    const h = harness(),
      hostId = "remote-peer:other";
    h.threads.set(hostId + "same", {
      ...state("same", "running", "new"),
      turns: [{ turnId: "old", status: "completed", turnNumber: 1, messages: [] }],
    });
    const input = {
      notifyThreadId: "lead",
      members: [{ threadId: "same" }, { threadId: "same", hostId, turnId: "old" }],
    };
    const result = await h.service.watchAll(input);
    expect(result.members).toMatchObject([
      { state: "running" },
      { state: "completed", turnId: "old", hostId },
    ]);
    h.threads.set("same", state("same", "completed"));
    await tick();
    expect(parseThreadWatchAllNotice(h.send.mock.calls[0]![1])?.completedCount).toBe(2);
  });
  it("joins concurrent and lost-response retries, rejects roster changes and scopes by receiver", async () => {
    const h = harness(),
      input = { notifyThreadId: "lead", members: [{ threadId: "a" }], requestId: "req" };
    const [r, b] = await Promise.all([h.service.watchAll(input), h.service.watchAll(input)]);
    expect(r).toEqual(b);
    h.threads.set("a", state("a", "failed"));
    await tick();
    expect(await h.service.watchAll(input)).toMatchObject({
      watchSetId: r.watchSetId,
      deliveryState: "delivered",
    });
    await expect(
      h.service.watchAll({ ...input, members: [{ threadId: "b" }] }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    expect((await h.service.watchAll({ ...input, notifyThreadId: "lead2" })).watchSetId).not.toBe(
      r.watchSetId,
    );
    expect(h.send.mock.calls).toHaveLength(1);
  });
  it("authorizes subscribers, increments revisions, moves busy deliveries and expires final snapshots", async () => {
    const h = harness(),
      r = await h.watch("a"),
      own = lookup(r.watchSetId),
      other = lookup(r.watchSetId, "next");
    const listener = vi.fn();
    await expect(h.service.getWatchSetSnapshot(other)).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(h.service.subscribeWatchSet(other, listener)).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
    await expect(h.service.unwatchAll(other)).rejects.toMatchObject({ code: "FORBIDDEN" });
    await h.service.subscribeWatchSet(own, listener);
    h.threads.set("a", state("a", "completed"));
    h.send.mockImplementation(async (to) => {
      if (to === "lead") throw new DelegationControlError("THREAD_BUSY", "busy");
    });
    await tick();
    expect(h.data.get(r.watchSetId)?.deliveryState).toBe("pendingDelivery");
    await expect(
      h.service.rebindNotifyThread({ fromNotifyThreadId: "lead", toNotifyThreadId: "a" }),
    ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    await h.service.rebindNotifyThread({ fromNotifyThreadId: "lead", toNotifyThreadId: "next" });
    expect(listener.mock.calls.at(-1)).toEqual([undefined]);
    await expect(h.service.getWatchSetSnapshot(own)).rejects.toMatchObject({ code: "FORBIDDEN" });
    await tick();
    const final = await h.service.getWatchSetSnapshot(other);
    expect(final.revision).toBeGreaterThan(r.revision);
    expect(final.deliveryState).toBe("delivered");
    expect(h.send.mock.calls.filter(([to]) => to === "next")).toHaveLength(1);
    expect(await h.service.listWatchSetSnapshots("lead")).toEqual([]);
    await tick(301);
    await expect(h.service.getWatchSetSnapshot(other)).rejects.toMatchObject({ code: "FORBIDDEN" });
  });
  it.each(["watching", "pendingDelivery", "deliveryUnknown", "inFlight", "delivered"] as const)(
    "restores %s at the durable delivery boundary",
    async (phase) => {
      const h = harness(),
        r = await h.watch("a");
      if (phase === "pendingDelivery")
        h.send.mockRejectedValue(new DelegationControlError("THREAD_BUSY", "busy"));
      if (phase === "deliveryUnknown") h.send.mockRejectedValue(new Error("transport lost"));
      if (phase === "inFlight") h.send.mockReturnValue(new Promise(() => {}));
      h.threads.set("a", state("a", "completed"));
      if (phase !== "watching") await tick();
      expect(h.data.get(r.watchSetId)?.deliveryState).toBe(
        phase === "delivered" ? undefined : phase,
      );
      if (phase === "inFlight") {
        expect(await h.service.unwatchAll(lookup(r.watchSetId))).toMatchObject({
          inFlight: true,
          removed: false,
        });
        expect(
          (
            await h.service.rebindNotifyThread({
              fromNotifyThreadId: "lead",
              toNotifyThreadId: "next",
            })
          ).inFlight,
        ).toEqual([r.watchSetId]);
      }
      h.service.close();
      const sent = vi.fn(async () => {});
      const restored = new DelegationWatchSetService({ ...h.options, send: sent });
      await tick(100);
      expect(sent.mock.calls).toHaveLength(
        phase === "watching" || phase === "pendingDelivery" ? 1 : 0,
      );
      if (phase === "inFlight" || phase === "deliveryUnknown")
        expect((await restored.getWatchSetSnapshot(lookup(r.watchSetId))).deliveryState).toBe(
          "deliveryUnknown",
        );
      restored.close();
    },
  );
  it("appends a structured needsInput event to the receiver's log", async () => {
    const h = harness();
    await h.service.watchAll({ notifyThreadId: "client:agent", members: [{ threadId: "a" }] });
    h.threads.set("a", {
      ...state("a"),
      pendingQuestions: [{ turnId: "t", interactionId: "q" } as never],
    });
    await tick();
    expect(h.append.mock.calls).toMatchObject([
      [
        "agent",
        {
          reason: "memberNeedsInput",
          completedCount: 0,
          members: [{ turnId: "t", interactionId: "q", state: "needsInput" }],
        },
      ],
    ]);
    expect(h.send.mock.calls).toEqual([]);
  });
  it("rejects invalid rosters and conflicting Turn selections", async () => {
    const h = harness();
    for (const members of [
      [],
      Array(65).fill({ threadId: "a" }),
      [{ threadId: "lead" }],
      [
        { threadId: "a", turnId: "t" },
        { threadId: "a", hostId: "local", turnId: "u" },
      ],
    ]) {
      await expect(h.service.watchAll({ members, notifyThreadId: "lead" })).rejects.toMatchObject({
        code: "INVALID_ARGUMENT",
      });
    }
    expect(h.data.size).toBe(0);
  });
});

it("settles a missing member immediately", async () => {
  const h = harness();
  h.read.mockRejectedValue(new DelegationControlError("THREAD_NOT_FOUND", "gone"));
  const r = await h.watch("a");
  expect(r).toMatchObject({
    reason: "memberNotFound",
    deliveryState: "settled",
    members: [{ state: "notFound" }],
  });
  expect(h.data.size).toBe(0);
});

it.each([
  { hostId: undefined, grace: 60_000, error: new Error("temporarily offline") },
  {
    hostId: "remote-peer:other",
    grace: 90_000,
    error: new DelegationControlError("RUNTIME_UNREACHABLE", "read timed out", { timedOut: true }),
  },
])(
  "waits for continuous read failures for $grace ms and resets on recovery",
  async ({ hostId, grace, error }) => {
    const h = harness(2000);
    let offline = true;
    h.read.mockResolvedValueOnce(state("a", "completed")).mockImplementation(async (member) => {
      if (member.threadId === "healthy") return state("healthy");
      if (offline) throw error;
      return state("a", "running", "recovered");
    });
    const r = await h.service.watchAll({
      notifyThreadId: "lead",
      members: [{ threadId: "a", ...(hostId ? { hostId } : {}) }, { threadId: "healthy" }],
    });
    expect(r.deliveryState).toBe("watching");
    const current = () => h.service.getWatchSetSnapshot(lookup(r.watchSetId));
    await tick(grace - 5000);
    offline = false;
    h.service.nudge("a", hostId);
    await tick(0);
    expect(await current()).toMatchObject({
      deliveryState: "watching",
      members: [
        { state: "running", turnId: "recovered" },
        { threadId: "healthy", state: "running" },
      ],
    });

    await tick(1000);
    offline = true;
    h.service.nudge("a", hostId);
    await tick(grace - 1);
    h.service.nudge("a", hostId);
    await tick(0);
    expect((await current()).deliveryState).toBe("watching");
    await tick(1);
    h.service.nudge("a", hostId);
    await tick(2);
    expect(await current()).toMatchObject({
      reason: "memberUnreadable",
      members: [
        { state: "unreadable", note: error.message },
        { threadId: "healthy", state: "running" },
      ],
    });
    expect(h.send.mock.calls).toHaveLength(1);
  },
);

it("rereads a recovered Peer when a nudged in-flight read times out after grace", async () => {
  const h = harness(2000);
  const hostId = "remote-peer:other";
  const timeout = new DelegationControlError("RUNTIME_UNREACHABLE", "timeout", { timedOut: true });
  h.read.mockRejectedValue(timeout);
  await h.service.watchAll({ notifyThreadId: "lead", members: [{ threadId: "a", hostId }] });

  await tick(83_999);
  const stale = Promise.withResolvers<DelegationThreadSnapshot>();
  h.read.mockReturnValueOnce(stale.promise).mockResolvedValue(state("a", "completed"));
  // The 84s fallback read spans the end of the 90s unreadable window.
  await tick(6_002);
  h.service.nudge("a", hostId);
  await tick(1);
  stale.reject(timeout);
  await tick(5);

  expect(h.send.mock.calls).toHaveLength(1);
  expect(parseThreadWatchAllNotice(h.send.mock.calls[0]![1])).toMatchObject({
    reason: "allCompleted",
    members: [{ threadId: "a", hostId, state: "completed" }],
  });
});

it("settles at the set deadline when a remote read timeout is still inside its grace period", async () => {
  const h = harness(2000);
  h.read.mockRejectedValue(
    new DelegationControlError("RUNTIME_UNREACHABLE", "timeout", { timedOut: true }),
  );
  const r = await h.service.watchAll({
    notifyThreadId: "lead",
    members: [{ threadId: "a", hostId: "remote-peer:other" }],
    timeoutMs: 14_000,
  });
  expect(r.deliveryState).toBe("watching");
  await tick(14_002);
  expect(await h.service.getWatchSetSnapshot(lookup(r.watchSetId))).toMatchObject({
    reason: "watchTimedOut",
  });
});

it("keeps creating Threads and unseen requested Turns pending", async () => {
  const h = harness();
  h.threads.set("starting", state("starting", "creating"));
  expect(
    (
      await h.service.watchAll({
        notifyThreadId: "lead",
        members: [{ threadId: "starting" }, { threadId: "a", turnId: "future" }],
      })
    ).members,
  ).toMatchObject([{ state: "pending" }, { state: "pending" }]);
});

it("polls local members every 2s, Peers every 12s, and wakes only the nudged remote target", async () => {
  const h = harness(2000);
  const peer = "remote-peer:one",
    other = "remote-peer:two";
  await h.service.watchAll({
    notifyThreadId: "lead",
    members: [
      { threadId: "a" },
      { threadId: "a", hostId: peer },
      { threadId: "b", hostId: peer },
      { threadId: "a", hostId: other },
    ],
  });
  const targets = () => h.read.mock.calls.map(([m]) => [m.hostId ?? "local", m.threadId]);
  const peers = () => targets().filter(([host]) => host !== "local");
  h.read.mockClear();
  await tick(0);
  expect(peers()).toEqual([]);
  h.read.mockClear();
  await tick(2000);
  expect(targets()).toEqual([["local", "a"]]);
  await tick(9999);
  expect(peers()).toEqual([]);
  await tick(1);
  expect(peers()).toEqual([
    [peer, "a"],
    [peer, "b"],
    [other, "a"],
  ]);
  h.read.mockClear();
  h.service.nudge("a", peer);
  await tick(0);
  expect(peers()).toEqual([[peer, "a"]]);
  h.read.mockClear();
  h.service.nudge(undefined, other);
  await tick(0);
  expect(peers()).toEqual([[other, "a"]]);
});

it("keeps running members in the overall timeout summary", async () => {
  const h = harness();
  await h.service.watchAll({ notifyThreadId: "lead", members: [{ threadId: "a" }], timeoutMs: 20 });
  await tick(100);
  expect(parseThreadWatchAllNotice(h.send.mock.calls[0]![1])).toMatchObject({
    reason: "watchTimedOut",
    members: [{ state: "running" }],
  });
});

it("retries a failed receipt write without submitting a second Turn", async () => {
  const h = harness();
  const service = new DelegationWatchSetService({
    ...h.options,
    store: {
      ...h.options.store,
      remove: vi.fn(h.options.store.remove).mockRejectedValueOnce(new Error("disk busy")),
    },
  });
  const r = await service.watchAll({ notifyThreadId: "lead", members: [{ threadId: "a" }] });
  h.threads.set("a", state("a", "completed"));
  await tick(100);
  expect(h.send.mock.calls).toHaveLength(1);
  expect(h.data.size).toBe(0);
  expect((await service.getWatchSetSnapshot(lookup(r.watchSetId))).deliveryState).toBe("delivered");
});

it("preserves both receiver bindings when a migration cannot be persisted", async () => {
  const h = harness();
  const first = await h.watch("a"),
    second = await h.watch("b");
  h.save.mockImplementation(async (record) => {
    if (record.watchSetId === second.watchSetId && record.notifyThreadId === "next")
      throw new Error("disk full");
    h.data.set(record.watchSetId, structuredClone(record));
  });
  await expect(
    h.service.rebindNotifyThread({ fromNotifyThreadId: "lead", toNotifyThreadId: "next" }),
  ).rejects.toThrow("disk full");
  expect(await h.service.listWatchSetSnapshots("next")).toEqual([]);
  expect([first, second].map((r) => h.data.get(r.watchSetId)?.notifyThreadId)).toEqual([
    "lead",
    "lead",
  ]);
});

it("retries a refused start on receiver idle and does not wake it for a refused cancel", async () => {
  const h = harness(),
    r = await h.watch("a");
  await h.service.holdTarget(
    "a",
    undefined,
    async () => false,
    () => undefined,
  );
  await tick();
  expect(await h.service.getWatchSetSnapshot(lookup(r.watchSetId))).toMatchObject({
    deliveryState: "watching",
  });
  h.send.mockRejectedValueOnce(
    new DelegationControlError("DELEGATION_FAILED", "start refused", { notStarted: true }),
  );
  h.threads.set("a", state("a", "interrupted"));
  await tick(20);
  expect(h.data.get(r.watchSetId)?.deliveryState).toBe("pendingDelivery");
  h.service.nudge("lead");
  await tick(1);
  expect((await h.service.getWatchSetSnapshot(lookup(r.watchSetId))).deliveryState).toBe(
    "delivered",
  );
  expect(h.send.mock.calls).toHaveLength(2);
});

it.each(["receiver check", "member read"] as const)(
  "includes a cancellation accepted during the registration %s in the synchronous result",
  async (stage) => {
    const h = harness(),
      started = Promise.withResolvers<void>(),
      read = Promise.withResolvers<DelegationThreadSnapshot>();
    h.threads.set("a", state("a", "completed"));
    if (stage === "receiver check") {
      vi.spyOn(h.options, "checkReceiver").mockImplementationOnce(async () => {
        started.resolve();
        await read.promise;
      });
    } else {
      h.read.mockImplementationOnce(() => {
        started.resolve();
        return read.promise;
      });
    }
    const registering = h.watch("a");
    await started.promise;
    await h.service.holdTarget(
      "a",
      undefined,
      async () => ({ turnId: "t" }),
      (r) => r,
    );
    read.resolve(state("a", "completed"));
    expect(await registering).toMatchObject({
      deliveryState: "settled",
      reason: "memberCancelled",
      members: [{ state: "cancelled" }],
    });
    await tick();
    expect(h.send.mock.calls).toEqual([]);
  },
);

it("persists an accepted cancel while the post-save registration read is still in flight", async () => {
  const h = harness(),
    started = Promise.withResolvers<void>(),
    late = Promise.withResolvers<DelegationThreadSnapshot>();
  h.read.mockResolvedValueOnce(state("a")).mockImplementationOnce(() => {
    started.resolve();
    return late.promise;
  });
  const allowRemoval = Promise.withResolvers<void>();
  const remove = h.options.store.remove;
  h.options.store.remove = async (id) => {
    await allowRemoval.promise;
    await remove(id);
  };
  const registration = h.watch("a");
  await started.promise;
  await h.service.holdTarget(
    "a",
    undefined,
    async () => ({ turnId: "t" }),
    (r) => r,
  );
  expect([...h.data.values()][0]?.members[0]?.state).toBe("cancelled");
  allowRemoval.resolve();
  expect(await registration).toMatchObject({ deliveryState: "settled", reason: "memberCancelled" });
  expect(h.data.size).toBe(0);
  late.resolve(state("a", "completed"));
});

it("distinguishes interrupted local work from completed and remote members after adoption", async () => {
  const h = harness();
  const peer = "remote-peer:other";
  h.threads.set("done", state("done", "completed"));
  await h.service.watchAll({
    notifyThreadId: "lead",
    members: [{ threadId: "done" }, { threadId: "child" }, { threadId: "child", hostId: peer }],
  });
  h.service.close();
  h.threads.set("child", state("child", "completed", "reopened-turn"));
  h.threads.set(peer + "child", state("child", "completed"));
  const restored = new DelegationWatchSetService(h.options);
  try {
    await tick(100);
    expect(h.send.mock.calls).toHaveLength(1);
    expect(parseThreadWatchAllNotice(h.send.mock.calls[0]![1])).toMatchObject({
      reason: "memberInterrupted",
      completedCount: 2,
      members: [
        { threadId: "done", state: "completed" },
        { threadId: "child", state: "interrupted", note: expect.stringMatching(/restart/i) },
        { threadId: "child", hostId: peer, state: "completed" },
      ],
    });
  } finally {
    restored.close();
  }
});

it("accepts a later completion after a restored local Turn has been observed running", async () => {
  const h = harness();
  await h.watch("a");
  h.service.close();
  const restored = new DelegationWatchSetService(h.options);
  try {
    await tick();
    expect(h.send.mock.calls).toHaveLength(0);
    h.threads.set("a", state("a", "completed"));
    await tick(100);
    expect(parseThreadWatchAllNotice(h.send.mock.calls[0]![1])?.reason).toBe("allCompleted");
  } finally {
    restored.close();
  }
});

it.each(["deadline", "failed", "needsInput", "cancelled"] as const)(
  "finishes the registering reread on %s while a member read is stuck",
  async (stop) => {
    const h = harness();
    const late = Promise.withResolvers<DelegationThreadSnapshot>();
    const input = {
      notifyThreadId: "lead",
      requestId: "req",
      members: ["a", "b", "c"].map((threadId) => ({ threadId })),
      timeoutMs: 50,
    };
    let saved = false;
    const saving = Promise.withResolvers<void>();
    const saveStarted = Promise.withResolvers<void>();
    h.save.mockImplementation(async (r) => {
      saveStarted.resolve();
      await saving.promise;
      h.data.set(r.watchSetId, structuredClone(r));
      saved = true;
    });
    h.read.mockImplementation(async ({ threadId }) => {
      if (!saved) return state(threadId);
      if (threadId === "c") return late.promise;
      if (threadId === "a") return state(threadId, "completed");
      if (stop === "needsInput")
        return {
          ...state(threadId),
          pendingQuestions: [{ turnId: "t", interactionId: "q" } as never],
        };
      return state(threadId, stop === "failed" ? "failed" : "running");
    });
    const responses = Promise.all([h.service.watchAll(input), h.service.watchAll(input)]);
    await saveStarted.promise;
    await tick(20);
    saving.resolve();
    await tick(0);
    if (stop === "cancelled")
      await h.service.holdTarget(
        "b",
        undefined,
        async () => ({ turnId: "t" }),
        (r) => r,
      );
    if (stop === "deadline") {
      await tick(29);
      expect(await Promise.race([responses, Promise.resolve("pending")])).toBe("pending");
      await tick(1);
    } else await tick(0);
    const reason = {
      deadline: "watchTimedOut",
      failed: "memberFailed",
      needsInput: "memberNeedsInput",
      cancelled: "memberCancelled",
    }[stop];
    try {
      const summary = {
        deliveryState: "settled",
        reason,
        completedCount: 1,
        members: [
          { threadId: "a", state: "completed" },
          {
            threadId: "b",
            state: stop === "deadline" ? "running" : stop,
            ...(stop === "needsInput" ? { interactionId: "q", turnId: "t" } : {}),
          },
          { threadId: "c", state: "running", turnId: "t" },
        ],
      };
      expect(await Promise.race([responses, Promise.resolve("pending")])).toMatchObject([
        summary,
        summary,
      ]);
      const [first, retry] = await responses;
      expect(retry).toEqual(first);
      late.resolve(state("c", "failed"));
      await tick(100);
      expect(await h.service.getWatchSetSnapshot(lookup(first.watchSetId))).toEqual(first);
      expect(h.data.size).toBe(0);
      expect(h.send.mock.calls).toHaveLength(0);
    } finally {
      late.resolve(state("c", "failed"));
      h.service.close();
    }
  },
);

it("reports a pinned local Turn missing from restored history as interrupted", async () => {
  const h = harness();
  const registered = await h.service.watchAll({
    members: [{ threadId: "child", turnId: "t" }],
    notifyThreadId: "lead",
  });
  expect(registered.members[0]).toMatchObject({ state: "running", turnId: "t" });
  h.service.close();
  h.threads.set("child", {
    ...state("child", "completed", "replacement"),
    turns: [{ turnId: "replacement", status: "completed", turnNumber: 1, messages: [] }],
  });
  const restored = new DelegationWatchSetService(h.options);
  try {
    await tick();
    expect(h.send.mock.calls).toHaveLength(1);
    expect(parseThreadWatchAllNotice(h.send.mock.calls[0]![1])).toMatchObject({
      reason: "memberInterrupted",
      completedCount: 0,
      members: [{ state: "interrupted", turnId: "t", note: expect.stringMatching(/restart/i) }],
    });
  } finally {
    restored.close();
  }
});

it("rereads a preflight-completed Peer after a crash before the registration reread", async () => {
  const h = harness();
  const hostId = "remote-peer:other";
  const saved = Promise.withResolvers<void>();
  h.threads.set(hostId + "child", state("child", "completed", "first"));
  h.save.mockImplementationOnce((record) => {
    h.data.set(record.watchSetId, structuredClone(record));
    saved.resolve();
    // The record is durable, but the registering process never resumes after this write.
    return new Promise<void>(() => {});
  });
  void h.service.watchAll({ notifyThreadId: "lead", members: [{ threadId: "child", hostId }] });
  await saved.promise;
  h.service.close();

  h.threads.set(hostId + "child", state("child", "failed", "second"));
  const restored = new DelegationWatchSetService(h.options);
  try {
    await tick();
    expect(h.send.mock.calls).toHaveLength(1);
    expect(parseThreadWatchAllNotice(h.send.mock.calls[0]![1])).toMatchObject({
      reason: "memberFailed",
      completedCount: 0,
      members: [{ threadId: "child", hostId, state: "failed", turnId: "second" }],
    });
  } finally {
    restored.close();
  }
});

it("accepts cancellation of a preflight-completed member during the registration reread", async () => {
  const h = harness();
  const rereading = Promise.withResolvers<void>();
  const late = Promise.withResolvers<DelegationThreadSnapshot>();
  h.read.mockResolvedValueOnce(state("a", "completed", "first")).mockImplementationOnce(() => {
    rereading.resolve();
    return late.promise;
  });
  const registration = h.watch("a");
  await rereading.promise;
  await h.service.holdTarget(
    "a",
    undefined,
    async () => ({ turnId: "second" }),
    (result) => result,
  );
  late.resolve(state("a", "completed", "first"));
  expect(await registration).toMatchObject({
    deliveryState: "settled",
    reason: "memberCancelled",
    completedCount: 0,
    members: [{ state: "cancelled" }],
  });
});

it("counts a previously completed member when another reread fails before its 25ms reread returns", async () => {
  const h = harness();
  h.threads.set("done", state("done", "completed"));
  const rereading = Promise.withResolvers<void>();
  h.save.mockImplementationOnce(async (record) => {
    h.data.set(record.watchSetId, structuredClone(record));
    h.read.mockImplementation(async ({ threadId }) => {
      if (threadId === "done") {
        rereading.resolve();
        await new Promise((resolve) => setTimeout(resolve, 25));
        return state(threadId, "completed");
      }
      return state(threadId, "failed");
    });
  });
  const registration = h.watch("worker", "done");
  await rereading.promise;
  await tick(0);
  expect(await Promise.race([registration, Promise.resolve("still waiting")])).toMatchObject({
    deliveryState: "settled",
    reason: "memberFailed",
    completedCount: 1,
    members: [
      { state: "failed" },
      { state: "completed", turnId: "t", lastObservedAt: expect.any(String) },
    ],
  });
  await tick(25);
  expect(h.send.mock.calls).toHaveLength(0);
});

it("uses a fresh reread when a Thread started another Turn during registration", async () => {
  const h = harness();
  h.threads.set("a", state("a", "completed", "old"));
  h.save.mockImplementationOnce(async (record) => {
    h.data.set(record.watchSetId, structuredClone(record));
    h.threads.set("a", state("a", "running", "new"));
  });
  expect(await h.watch("a")).toMatchObject({
    deliveryState: "watching",
    completedCount: 0,
    members: [{ state: "running", turnId: "new" }],
  });
});

it.each(["receiver", "member"] as const)(
  "times out a stuck first %s check and releases the request ID",
  async (stage) => {
    const h = harness();
    const late = Promise.withResolvers<void>();
    if (stage === "receiver")
      vi.spyOn(h.options, "checkReceiver").mockImplementationOnce(() => late.promise);
    else
      h.read.mockImplementationOnce(async () => {
        await late.promise;
        return state("a", "failed");
      });
    const input = {
      notifyThreadId: "lead",
      members: [{ threadId: "a" }],
      requestId: "request",
      timeoutMs: 20,
    };
    const results = Promise.allSettled([h.service.watchAll(input), h.service.watchAll(input)]);
    try {
      await tick(19);
      expect(await Promise.race([results, Promise.resolve("pending")])).toBe("pending");
      await tick(1);
      const rejection = {
        status: "rejected",
        reason: expect.objectContaining({
          code: "RUNTIME_UNREACHABLE",
          details: { timedOut: true },
        }),
      };
      expect(await Promise.race([results, Promise.resolve("pending")])).toMatchObject([
        rejection,
        rejection,
      ]);
      expect(await h.service.listWatchSetSnapshots("lead")).toEqual([]);
      expect(h.data.size).toBe(0);
      h.threads.set("a", state("a", "completed"));
      const retry = await h.service.watchAll(input);
      expect(retry).toMatchObject({ deliveryState: "settled", reason: "allCompleted" });
      late.resolve();
      await tick(100);
      expect(await h.service.listWatchSetSnapshots("lead")).toEqual([retry]);
      expect(h.data.size).toBe(0);
      expect(h.send.mock.calls).toHaveLength(0);
    } finally {
      late.resolve();
      h.service.close();
    }
  },
);

it("rejects registration while its initial save is pending and cleans up a late write", async () => {
  const h = harness();
  const save = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  h.save.mockImplementationOnce(async (record) => {
    entered.resolve();
    await save.promise;
    h.data.set(record.watchSetId, record);
  });
  const registration = Promise.allSettled([
    h.service.watchAll({ notifyThreadId: "lead", members: [{ threadId: "a" }], timeoutMs: 10 }),
  ]);
  await entered.promise;
  await tick(10);
  try {
    expect(await Promise.race([registration, Promise.resolve("pending")])).toMatchObject([
      { status: "rejected", reason: { details: { timedOut: true } } },
    ]);
  } finally {
    save.resolve();
  }
  await tick();
  expect(await h.options.store.adopt()).toEqual([]);
  expect(await h.service.listWatchSetSnapshots("lead")).toEqual([]);
  expect(h.send.mock.calls).toEqual([]);
});

it.each(["registration", "poll"] as const)(
  "ignores completion evidence outside the %s deadline",
  async (phase) => {
    const h = harness(100);
    const late = Promise.withResolvers<DelegationThreadSnapshot>();
    if (phase === "registration")
      h.read.mockResolvedValueOnce(state("a", "completed")).mockReturnValueOnce(late.promise);
    const result = h.service.watchAll({
      notifyThreadId: "lead",
      members: [{ threadId: "a" }],
      timeoutMs: 10,
    });
    if (phase === "poll") {
      await result;
      h.read.mockReturnValueOnce(late.promise);
    }
    await tick(11);
    late.resolve(state("a", "completed"));
    await tick(100);
    const row = await h.service.getWatchSetSnapshot(lookup((await result).watchSetId));
    expect(row.reason).toBe("watchTimedOut");
  },
);

it("keeps an uncertain delivery queryable while retrying its recovery write", async () => {
  const h = harness();
  const a = await h.watch("a");
  const b = await h.watch("b");
  h.service.close();
  h.data.set(a.watchSetId, {
    ...a,
    deliveryState: "inFlight",
    reason: "allCompleted",
    deliveryDeadline: Date.now() + 1000,
  });
  h.save.mockRejectedValueOnce(new Error("disk full"));
  const diagnose = vi.fn();
  const restored = new DelegationWatchSetService({ ...h.options, diagnose });
  try {
    expect(await restored.getWatchSetSnapshot(lookup(b.watchSetId))).toMatchObject({
      deliveryState: "watching",
    });
    expect(await restored.getWatchSetSnapshot(lookup(a.watchSetId))).toMatchObject({
      deliveryState: "deliveryUnknown",
    });
    expect(diagnose).toHaveBeenCalled();
    await tick();
    expect(h.data.get(a.watchSetId)?.deliveryState).toBe("deliveryUnknown");
    expect(h.send.mock.calls).toEqual([]);
  } finally {
    restored.close();
  }
});

it("rejects an unauthorized preflight and defers the observation deadline while a member is held", async () => {
  const h = harness();
  h.read.mockRejectedValueOnce(new DelegationControlError("FORBIDDEN", "denied"));
  await expect(h.watch("a")).rejects.toMatchObject({ code: "FORBIDDEN" });
  expect(h.data.size).toBe(0);
  h.read.mockRejectedValueOnce(new DelegationControlError("RUNTIME_UNREACHABLE", "offline"));
  const result = await h.service.watchAll({
    notifyThreadId: "lead",
    members: [{ threadId: "a" }],
    timeoutMs: 10,
  });
  await h.service.holdTarget("a", undefined, async () => {
    await tick(40);
    expect(await h.service.getWatchSetSnapshot(result)).toMatchObject({
      deliveryState: "watching",
    });
  });
  await tick();
  expect(await h.service.getWatchSetSnapshot(result)).toMatchObject({ reason: "watchTimedOut" });
});
