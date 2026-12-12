import { expect, it, vi, afterEach, beforeEach } from "vitest";
import { DelegationWatchService } from "../src/delegation-watch.js";
import { watchSetRecord } from "../src/delegation-watch-set.js";
import { DelegationControlError } from "../src/delegation-types.js";
import type { PersistedWatchSet } from "../src/delegation-watch-set-store.js";
import type {
  DelegationThreadSnapshot,
  DelegationThreadStatus,
  ThreadWatchAllInput,
  DelegationControlApi,
} from "../src/delegation-types.js";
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

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());
function setup(options: ConstructorParameters<typeof DelegationWatchService>[1] = {}) {
  const pages = new Map<string, DelegationThreadSnapshot>();
  const read = vi.fn(
    async ({ threadId }: { threadId: string }) => pages.get(threadId) ?? state(threadId),
  );
  const send = vi.fn(async (_input: { message: string }) => ({}));
  const service = new DelegationWatchService(
    { read, send } as Pick<DelegationControlApi, "read" | "send">,
    { pollIntervalMs: 20, ...options },
  );
  const register = (input: ThreadWatchAllInput) => service.watchAll(watchSetRecord(input));
  return { pages, read, send, register, service };
}
it("publishes only registered receiver progress and expires retained results without sending", async () => {
  const { service, register, read, pages, send } = setup();
  const changes: string[] = [];
  const startedAt = Date.now();
  const preflight = Promise.withResolvers<DelegationThreadSnapshot>();
  read.mockReturnValueOnce(preflight.promise);
  service.onWatchSetChanged(() => {
    throw new Error("broken subscriber");
  });
  const stop = service.onWatchSetChanged((id) => changes.push(id));
  try {
    const registration = register({
      notifyThreadId: "lead",
      requestId: "private",
      members: [{ threadId: "a", turnId: "t" }, { threadId: "b" }],
    });
    await vi.advanceTimersByTimeAsync(1);
    expect(await service.listWatchSets("lead")).toEqual([]);
    expect(changes).toEqual([]);
    preflight.resolve(state("lead"));
    const { watchSetId } = await registration;
    expect(changes).toEqual(["lead"]);
    const reads = read.mock.calls.length;
    for (const id of [watchSetId, "a", "b", "other", "client:lead", "peer:lead"])
      expect(await service.listWatchSets(id)).toEqual([]);
    const [first] = await service.listWatchSets("lead");
    expect(first).toMatchObject({
      watchSetId,
      startedAt,
      completedCount: 0,
      deliveryState: "watching",
    });
    expect(first).not.toHaveProperty("requestId");
    expect(first?.members[0]).toEqual({
      threadId: "a",
      label: "a",
      state: "running",
      startedAt: Date.now(),
      lastObservedAt: new Date().toISOString(),
    });
    expect(read.mock.calls).toHaveLength(reads);
    pages.set("a", state("a", "completed"));
    await vi.advanceTimersByTimeAsync(21);
    const [next] = await service.listWatchSets("lead");
    expect(next?.completedCount).toBe(1);
    expect(next?.updatedAt).toBeGreaterThan(first!.updatedAt);
    expect(next?.members[0]?.startedAt).toBe(first?.members[0]?.startedAt);
    expect(first?.members[0]?.state).toBe("running");
    await service.unwatchAll({ notifyThreadId: "lead", watchSetId });
    await vi.advanceTimersByTimeAsync(299_999);
    expect(await service.listWatchSets("lead")).toMatchObject([{ deliveryState: "revoked" }]);
    expect(changes).toEqual(["lead", "lead", "lead"]);
    await vi.advanceTimersByTimeAsync(1);
    expect(await service.listWatchSets("lead")).toEqual([]);
    expect(changes).toEqual(["lead", "lead", "lead", "lead"]);
    stop();
    await register({ notifyThreadId: "other", members: [{ threadId: "a" }] });
    expect(await service.listWatchSets("other")).toMatchObject([
      { deliveryState: "settled", reason: "allCompleted" },
    ]);
    service.onWatchSetChanged((id) => changes.push(id));
    service.close();
    await vi.advanceTimersByTimeAsync(300_000);
    expect(changes).toHaveLength(4);
    expect(send).not.toHaveBeenCalled();
  } finally {
    service.close();
  }
});

it("notifies both old and new receivers when a watch set is rebound across handoff", async () => {
  const { service, register } = setup();
  const changes: string[] = [];
  service.onWatchSetChanged((id) => changes.push(id));
  try {
    const { watchSetId } = await register({ notifyThreadId: "lead", members: [{ threadId: "a" }] });
    changes.length = 0;
    const hold = await service.beginWatchRebind("lead");
    await hold.apply("successor");
    hold.release();
    expect(changes).toEqual(["lead", "successor"]);
    expect(await service.listWatchSets("lead")).toEqual([]);
    expect(await service.listWatchSets("successor")).toMatchObject([{ watchSetId }]);
  } finally {
    service.close();
  }
});

it.each(["watch", "watch-all"])(
  "keeps the receiver's final turn visible during %s delivery",
  async (kind) => {
    const { service, register, pages, send } = setup();
    const delivery = Promise.withResolvers<object>();
    send.mockReturnValueOnce(delivery.promise);
    try {
      if (kind === "watch")
        await service.watch({ threadId: "a", notifyThreadId: "lead", timeoutMs: 500 });
      else await register({ notifyThreadId: "lead", members: [{ threadId: "a" }] });
      pages.set("a", state("a", "completed"));
      await vi.advanceTimersByTimeAsync(25);
      expect(send).toHaveBeenCalledOnce();
      expect(service.suppressesTurnNotification("a", "t", "completed")).toBe(true);
      expect(service.suppressesTurnNotification("lead", "final", "completed")).toBe(false);
      await service.watch({ threadId: "other", notifyThreadId: "lead", timeoutMs: 500 });
      expect(service.suppressesTurnNotification("lead", "final", "completed")).toBe(true);
    } finally {
      delivery.resolve({});
      service.close();
    }
  },
);

it("releases only suppressed member turns when a watch set cannot be delivered", async () => {
  const { service, register, pages, send } = setup();
  const notify = vi.fn();
  try {
    await register({
      notifyThreadId: "lead",
      members: [{ threadId: "a" }, { threadId: "b" }, { threadId: "c" }],
    });
    expect(service.suppressesTurnNotification("a", "t", "completed", notify)).toBe(true);
    pages.set("a", state("a", "completed"));
    pages.set("b", state("b", "completed"));
    await vi.advanceTimersByTimeAsync(25);
    expect(service.suppressesTurnNotification("a", "t", "completed", notify)).toBe(true);
    expect(service.suppressesTurnNotification("c", "t", "failed", notify)).toBe(true);
    pages.set("c", state("c", "failed"));
    send.mockRejectedValueOnce(
      new DelegationControlError("THREAD_NOT_FOUND", "Receiver was deleted"),
    );
    await vi.advanceTimersByTimeAsync(65);
    expect(notify.mock.calls).toEqual([
      ["a", "t", "completed"],
      ["c", "t", "failed"],
    ]);
  } finally {
    service.close();
  }
});

it.each(["delivered", "unknown", "permanent"])(
  "waits for overlapping watch deliveries (%s)",
  async (outcome) => {
    const { service, register, pages, send } = setup();
    const notify = vi.fn();
    try {
      await service.watch({ threadId: "a", notifyThreadId: "first", timeoutMs: 500 });
      await register({ notifyThreadId: "second", members: [{ threadId: "a" }, { threadId: "b" }] });
      expect(service.suppressesTurnNotification("a", "t", "completed", notify)).toBe(true);
      const missing = new DelegationControlError("THREAD_NOT_FOUND", "Missing receiver");
      send.mockRejectedValueOnce(missing);
      pages.set("a", state("a", "completed"));
      await vi.advanceTimersByTimeAsync(25);
      expect(notify.mock.calls).toEqual([]);
      if (outcome !== "delivered")
        send.mockRejectedValueOnce(
          outcome === "unknown" ? new Error("No acknowledgement") : missing,
        );
      pages.set("b", state("b", "completed"));
      await vi.advanceTimersByTimeAsync(65);
      expect(notify.mock.calls).toEqual(outcome === "permanent" ? [["a", "t", "completed"]] : []);
    } finally {
      service.close();
    }
  },
);

it("shares a target read and delivers staggered completions together with a single watch", async () => {
  const { service, register, pages, read, send } = setup();
  try {
    const set = await register({
      notifyThreadId: "lead",
      members: [{ threadId: "a", turnId: "t" }, { threadId: "b" }],
    });
    expect(service.suppressesTurnNotification("lead", "draft", "completed")).toBe(true);
    expect(service.suppressesTurnNotification("a", "t", "completed")).toBe(true);
    expect(service.suppressesTurnNotification("a", "other", "completed")).toBe(false);
    pages.set("a", state("a", "completed"));
    await vi.advanceTimersByTimeAsync(21);
    expect(send).not.toHaveBeenCalled();
    expect(service.suppressesTurnNotification("a", "t", "completed")).toBe(true);
    await service.watch({ threadId: "b", notifyThreadId: "lead", timeoutMs: 500 });
    read.mockClear();
    pages.set("b", state("b", "completed"));
    await vi.advanceTimersByTimeAsync(65);
    expect(read.mock.calls.filter(([q]) => q.threadId === "b")).toHaveLength(1);
    expect(send.mock.calls.map(([q]) => q.message)).toEqual([
      expect.stringContaining(set.watchSetId),
    ]);
    expect(send.mock.calls[0]![0].message).toContain("2/2 completed");
    expect(service.suppressesTurnNotification("a", "t", "completed")).toBe(true);
    expect(service.suppressesTurnNotification("a", "later", "completed")).toBe(false);
    expect(service.suppressesTurnNotification("lead", "final", "completed")).toBe(false);
    expect(send.mock.calls[0]![0].message.match(/thread:\/\/b/g)).toHaveLength(2);
  } finally {
    service.close();
  }
});
it("keeps local notifications for client-only sets and same-id Peer members", async () => {
  const { service, register, pages } = setup({ clientEvents: { append: async () => [] } });
  try {
    await register({ notifyThreadId: "client:observer", members: [{ threadId: "child" }] });
    await register({
      notifyThreadId: "lead",
      members: [{ threadId: "child", hostId: "remote-peer:peer" }],
    });
    expect(service.suppressesTurnNotification("child", "t", "completed")).toBe(false);
    expect(service.suppressesTurnNotification("lead", "draft", "completed")).toBe(true);
    pages.set("child", state("child", "failed"));
    service.nudge("child", "remote-peer:peer");
    await vi.advanceTimersByTimeAsync(65);
    expect(service.suppressesTurnNotification("child", "t", "failed")).toBe(false);
  } finally {
    service.close();
  }
});

it.each([true, false])("ignores late completion during registration=%s", async (initial) => {
  const { service, register, read, send } = setup();
  const late = Promise.withResolvers<DelegationThreadSnapshot>();
  const q = { notifyThreadId: "lead", members: [{ threadId: "a" }], timeoutMs: 100 };
  try {
    if (initial)
      read
        .mockResolvedValueOnce(state("lead"))
        .mockResolvedValueOnce(state("a", "completed"))
        .mockReturnValueOnce(late.promise);
    const registration = register(q);
    if (!initial) {
      await registration;
      read.mockReturnValueOnce(late.promise);
    }
    await vi.advanceTimersByTimeAsync(105);
    late.resolve(state("a", "completed"));
    await vi.advanceTimersByTimeAsync(25);
    const { watchSetId } = await registration;
    expect(await service.getWatchSetSnapshot({ notifyThreadId: "lead", watchSetId })).toMatchObject(
      { reason: "watchTimedOut", completedCount: 0 },
    );
    expect(send).toHaveBeenCalledTimes(initial ? 0 : 1);
  } finally {
    service.close();
  }
});

it("reports the first question once, including commands and the rest of the roster", async () => {
  const { service, register, pages, send } = setup();
  try {
    await register({
      notifyThreadId: "lead",
      members: [{ threadId: "a", turnId: "t" }, { threadId: "b" }],
    });
    pages.set("a", {
      ...state("a"),
      pendingQuestions: [{ turnId: "t", interactionId: "q" } as never],
    });
    await vi.advanceTimersByTimeAsync(21);
    pages.set("b", state("b", "completed"));
    await vi.advanceTimersByTimeAsync(100);
    expect(send.mock.calls).toHaveLength(1);
    const { message } = send.mock.calls[0]![0];
    expect(service.suppressesTurnNotification("a", "t", "completed")).toBe(false);
    expect(service.suppressesTurnNotification("b", "t", "completed")).toBe(false);
    for (const line of [
      "Read each Thread's result",
      "memberNeedsInput",
      "(thread://a): needsInput",
      "(thread://b): running",
      "thread answer a --interaction q --answers-file",
    ])
      expect(message).toContain(line);
    expect(message).not.toContain("{");
  } finally {
    service.close();
  }
});

it("rejects a denied preflight and only counts a missing member after publication", async () => {
  const save = vi.fn(async () => {});
  const { service, register, read, send } = setup({
    setStore: { adopt: async () => [], save, remove: async () => {} },
  });
  const q = { notifyThreadId: "lead", members: [{ threadId: "a" }], requestId: "same" };
  try {
    read
      .mockResolvedValueOnce(state("lead"))
      .mockRejectedValueOnce(new DelegationControlError("FORBIDDEN", "denied"));
    await expect(register(q)).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(save).not.toHaveBeenCalled();
    read
      .mockResolvedValueOnce(state("lead"))
      .mockRejectedValue(new DelegationControlError("THREAD_NOT_FOUND", "missing"));
    expect(await register(q)).toMatchObject({ reason: "memberNotFound", deliveryState: "settled" });
    expect(save.mock.calls[0]).toMatchObject([{ deliveryState: "watching" }, expect.any(Function)]);
    expect(send).not.toHaveBeenCalled();
  } finally {
    service.close();
  }
});

it("continues restoration after a bad row and accepts new registrations if a store is unavailable", async () => {
  const diagnostic = vi.fn();
  const valid: PersistedWatchSet = {
    watchSetId: "previous",
    notifyThreadId: "lead",
    members: [{ threadId: "a", label: "A", state: "running", lastObservedAt: null }],
    revision: 1,
    deliveryState: "watching",
    deadline: Date.now() + 1000,
  };
  const { service, register } = setup({
    diagnose: diagnostic,
    setStore: {
      adopt: async () => [null as never, valid],
      save: async () => {},
      remove: async () => {},
    },
    store: {
      adopt: async () => {
        throw new Error("EIO");
      },
      save: async () => {},
      remove: async () => {},
    },
  });
  try {
    expect(await service.listWatchSets("lead")).toMatchObject([
      { watchSetId: "previous", startedAt: Date.now(), members: [{ startedAt: Date.now() }] },
    ]);
    expect((await service.watches("lead")).watchSets).toMatchObject([{ watchSetId: "previous" }]);
    expect(await register({ notifyThreadId: "lead", members: [{ threadId: "b" }] })).toMatchObject({
      deliveryState: "watching",
    });
    expect(diagnostic).toHaveBeenCalledWith(expect.objectContaining({ message: "EIO" }));
  } finally {
    service.close();
  }
});

it("bounds remote reads across registrations, and aborts outstanding peer calls on close", async () => {
  let inFlight = 0,
    peak = 0;
  const signals: AbortSignal[] = [];
  let block = false;
  const { service, register } = setup({
    readRemote: async (_host, id, { signal }) => {
      signals.push(signal);
      inFlight++;
      peak = Math.max(peak, inFlight);
      try {
        if (block)
          await new Promise<void>((resolve) =>
            signal.addEventListener("abort", () => resolve(), { once: true }),
          );
        return state(id);
      } finally {
        inFlight--;
      }
    },
  });
  const hostId = "remote-peer:peer";
  const members = Array.from({ length: 12 }, (_, i) => ({ threadId: String(i), hostId }));
  try {
    await register({ notifyThreadId: "lead", members });
    block = true;
    service.nudge(undefined, hostId);
    await vi.advanceTimersByTimeAsync(1);
    expect(inFlight).toBe(8);
    expect(peak).toBeLessThanOrEqual(8);
    service.close();
    expect(signals.slice(-8).every((s) => s.aborted)).toBe(true);
  } finally {
    service.close();
  }
});

it("retries receipt cleanup without starting another Turn", async () => {
  const remove = vi.fn().mockRejectedValueOnce(new Error("EIO")).mockResolvedValue(undefined);
  const { service, register, pages, send } = setup({
    setStore: { adopt: async () => [], save: async () => {}, remove },
  });
  try {
    const r = await register({ notifyThreadId: "lead", members: [{ threadId: "a" }] });
    pages.set("a", state("a", "failed"));
    await vi.advanceTimersByTimeAsync(101);
    expect(await service.getWatchSetSnapshot(r)).toMatchObject({
      deliveryState: "delivered",
      reason: "memberFailed",
    });
    expect(remove).toHaveBeenCalledTimes(2);
    expect(send).toHaveBeenCalledTimes(1);
  } finally {
    service.close();
  }
});
it("defers the deadline while a member is paused and drops stale evidence when it resumes", async () => {
  const { service, register, pages, send } = setup();
  const r = await register({ notifyThreadId: "lead", members: [{ threadId: "a" }], timeoutMs: 50 });
  try {
    await service.holdNotifications("a", async () => {
      pages.set("a", state("a", "completed"));
      await vi.advanceTimersByTimeAsync(60);
      expect(await service.getWatchSetSnapshot(r)).toMatchObject({ deliveryState: "watching" });
    });
    await vi.advanceTimersByTimeAsync(21);
    expect(send.mock.calls.map(([q]) => q.message)).toEqual([
      expect.stringContaining("watchTimedOut"),
    ]);
  } finally {
    service.close();
  }
});
it("restores uncertain sends for inspection and delivers only pending summaries", async () => {
  const record: PersistedWatchSet = {
    watchSetId: "pending",
    notifyThreadId: "lead",
    members: [
      {
        threadId: "a",
        label: "A",
        state: "completed",
        lastObservedAt: new Date(Date.now() - 100).toISOString(),
      },
    ],
    revision: 2,
    deadline: Date.now() - 20,
    deliveryDeadline: Date.now() + 60000,
    deliveryState: "pendingDelivery",
    reason: "allCompleted",
  };
  const { service, send } = setup({
    setStore: {
      adopt: async () => [
        { ...record, watchSetId: "uncertain", deliveryState: "inFlight", deliveryError: "private" },
        record,
        ...["client:lead", "peer:lead"].map((id) => ({
          ...record,
          watchSetId: id.slice(0, 4),
          notifyThreadId: id,
          deliveryState: "undeliverable" as const,
        })),
      ],
      save: async () => {},
      remove: async () => {},
    },
  });
  try {
    const sets = await service.listWatchSets("lead");
    expect(sets.map((set) => set.watchSetId)).toEqual(["uncertain", "pending"]);
    expect(sets[0]).not.toHaveProperty("deliveryError");
    expect(sets[0]).toMatchObject({
      startedAt: Date.now() - 100,
      members: [{ startedAt: Date.now() - 100 }],
    });
    expect(await service.listWatchSets("client:lead")).toEqual([]);
    expect(await service.listWatchSets("peer:lead")).toEqual([]);
    expect(
      await service.getWatchSetSnapshot({ watchSetId: "uncertain", notifyThreadId: "lead" }),
    ).toMatchObject({ deliveryState: "deliveryUnknown" });
    await vi.advanceTimersByTimeAsync(82);
    expect(send.mock.calls.map(([q]) => q.message)).toEqual([
      expect.stringContaining("Watch set pending"),
    ]);
  } finally {
    service.close();
  }
});

it("isolates a receiver whose inFlight marker cannot be saved", async () => {
  let failing = true;
  const diagnose = vi.fn();
  const record: PersistedWatchSet = {
    watchSetId: "bad",
    notifyThreadId: "blocked",
    members: [{ threadId: "a", label: "A", state: "completed", lastObservedAt: null }],
    revision: 2,
    deadline: Date.now() + 2000,
    deliveryDeadline: Date.now() + 60000,
    deliveryState: "pendingDelivery",
    reason: "allCompleted",
  };
  const { service, send } = setup({
    diagnose,
    setStore: {
      adopt: async () => [record, { ...record, watchSetId: "good", notifyThreadId: "healthy" }],
      save: async (r) => {
        if (failing && r.watchSetId === "bad" && r.deliveryState === "inFlight")
          throw new Error("EIO");
      },
      remove: async () => {},
    },
  });
  try {
    const states: string[] = [];
    service.onWatchSetChanged((id) => {
      if (id === "blocked")
        void service.listWatchSets(id).then(([set]) => states.push(set!.deliveryState));
    });
    await service.getWatchSetSnapshot(record);
    await vi.advanceTimersByTimeAsync(21);
    expect(states).toEqual(["pendingDelivery"]);
    await vi.advanceTimersByTimeAsync(79);
    expect(send.mock.calls.map(([q]) => q.message)).toEqual([
      expect.stringContaining("Watch set good"),
    ]);
    expect(await service.getWatchSetSnapshot(record)).toMatchObject({
      deliveryState: "pendingDelivery",
    });
    expect(diagnose).toHaveBeenCalledWith(expect.objectContaining({ message: "EIO" }));
    failing = false;
    await vi.advanceTimersByTimeAsync(100);
    expect(states.slice(-2)).toEqual(["inFlight", "delivered"]);
    expect(send.mock.calls.map(([q]) => q.message)).toEqual([
      expect.stringContaining("Watch set good"),
      expect.stringContaining("Watch set bad"),
    ]);
  } finally {
    service.close();
  }
});

it.each(["preflight", "reread"] as const)(
  "cancels queued and outstanding Peer reads when %s expires",
  async (phase) => {
    const signals: AbortSignal[] = [];
    const hostId = "remote-peer:lab";
    let calls = 0;
    const { service, register } = setup({
      readRemote: async (_host, id, { signal }) => {
        if (id === "healthy") return state(id, "completed");
        calls++;
        if (phase === "reread" && calls <= 64) return state(id);
        signals.push(signal);
        await new Promise<void>((resolve) =>
          signal.addEventListener("abort", () => resolve(), { once: true }),
        );
        return state(id);
      },
    });
    try {
      const pending = register({
        members: Array.from({ length: 64 }, (_, i) => ({ threadId: String(i), hostId })),
        notifyThreadId: "lead",
        timeoutMs: 50,
      });
      const result =
        phase === "preflight"
          ? expect(pending).rejects.toMatchObject({ code: "RUNTIME_UNREACHABLE" })
          : expect(pending).resolves.toMatchObject({ reason: "watchTimedOut" });
      await vi.advanceTimersByTimeAsync(51);
      await result;
      expect(signals).toHaveLength(8);
      expect(signals.every((s) => s.aborted)).toBe(true);
      expect(
        await register({ members: [{ threadId: "healthy", hostId }], notifyThreadId: "lead" }),
      ).toMatchObject({ reason: "allCompleted" });
      expect(signals).toHaveLength(8);
    } finally {
      service.close();
    }
  },
);

it("aborts outstanding reads on a rejected Peer preflight", async () => {
  const denied = Promise.withResolvers<DelegationThreadSnapshot>();
  const pending: AbortSignal[] = [];
  const { service, register } = setup({
    readRemote: async (_host, id, { signal }) => {
      if (id === "denied") return denied.promise;
      pending.push(signal);
      await new Promise<void>((resolve) =>
        signal.addEventListener("abort", () => resolve(), { once: true }),
      );
      return state(id);
    },
  });
  try {
    const members = ["denied", ...Array.from({ length: 16 }, (_, i) => String(i))].map(
      (threadId) => ({ threadId, hostId: "remote-peer:lab" }),
    );
    const result = expect(register({ notifyThreadId: "lead", members })).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
    await vi.advanceTimersByTimeAsync(1);
    expect(pending).toHaveLength(7);
    denied.reject(new DelegationControlError("FORBIDDEN", "denied"));
    await result;
    expect(pending.every((s) => s.aborted)).toBe(true);
    expect(pending.length).toBeLessThan(16);
  } finally {
    service.close();
  }
});
