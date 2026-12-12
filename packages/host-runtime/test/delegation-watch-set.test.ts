import { expect, it, vi, afterEach, beforeEach } from "vitest";
import { DelegationWatchService } from "../src/delegation-watch.js";
import { watchSetRecord } from "../src/delegation-watch-set.js";
import { DelegationControlError } from "../src/delegation-types.js";
import type { PersistedWatchSet } from "../src/delegation-watch-set-store.js";
import type {
  DelegationThreadSnapshot,
  DelegationThreadStatus,
  ThreadWatchAllInput,
  ThreadSendInput,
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
  const send = vi.fn(async (_input: ThreadSendInput) => ({}));
  const service = new DelegationWatchService(
    { read, send } as Pick<DelegationControlApi, "read" | "send">,
    { pollIntervalMs: 20, ...options },
  );
  const register = (input: ThreadWatchAllInput) => service.watchAll(watchSetRecord(input));
  return { pages, read, send, register, service };
}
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
it("hands back a running watch-all once per receiver and sends one summary to each", async () => {
  const saved = new Map<string, PersistedWatchSet>();
  const setStore = {
    adopt: async () => structuredClone([...saved.values()]),
    save: async (record: PersistedWatchSet) => {
      saved.set(record.watchSetId, structuredClone(record));
    },
    remove: async (id: string) => {
      saved.delete(id);
    },
  };
  let runtime = setup({ setStore, restoreGraceMs: 0 });
  try {
    const members = [{ threadId: "c" }, { threadId: "d" }];
    const original = await runtime.register({ notifyThreadId: "b", members, timeoutMs: 1_000 });
    await Promise.all([
      runtime.service.handoffNotifications("b", "a", ["c", "d"]),
      runtime.service.handoffNotifications("b", "a", ["c", "d"]),
    ]);
    await runtime.service.handoffNotifications("a", "b", ["c", "d"]);
    const copies = (await runtime.service.watches("a")).watchSets ?? [];
    expect(copies).toHaveLength(1);
    expect(copies[0]!.watchSetId).not.toBe(original.watchSetId);
    expect((await runtime.service.watches("b")).watchSets?.map((s) => s.watchSetId)).toEqual([
      original.watchSetId,
    ]);

    runtime.service.close();
    runtime = setup({ setStore, restoreGraceMs: 0 });
    await runtime.service.handoffNotifications("b", "a", ["c", "d"]);
    expect((await runtime.service.watches("a")).watchSets?.map((set) => set.watchSetId)).toEqual([
      copies[0]!.watchSetId,
    ]);
    await vi.advanceTimersByTimeAsync(25);
    const { pages, send } = runtime;
    pages.set("c", state("c", "completed"));
    await vi.advanceTimersByTimeAsync(25);
    expect(send).not.toHaveBeenCalled();
    pages.set("d", state("d", "completed"));
    await vi.advanceTimersByTimeAsync(65);
    expect(send.mock.calls.map(([input]) => input)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          threadId: "b",
          message: expect.stringContaining(
            `Watch set ${original.watchSetId}: allCompleted (2/2 completed)`,
          ),
        }),
        expect.objectContaining({
          threadId: "a",
          message: expect.stringContaining(
            `Watch set ${copies[0]!.watchSetId}: allCompleted (2/2 completed)`,
          ),
        }),
      ]),
    );
    expect(send).toHaveBeenCalledTimes(2);
  } finally {
    runtime.service.close();
  }
});

it.each([
  [
    "clears the suppressed member fallback when the handback copy delivers and the original expires",
    "delivered",
  ],
  [
    "restores the suppressed member once when the handback copy fails and the original expires",
    "undeliverable",
  ],
] as const)("%s", async (_name, copyState) => {
  const { service, register, pages, send } = setup();
  const notify = vi.fn();
  try {
    const original = await register({
      notifyThreadId: "b",
      members: [{ threadId: "c" }, { threadId: "d" }],
    });
    expect(service.suppressesTurnNotification("c", "t", "completed", notify)).toBe(true);
    pages.set("c", state("c", "completed"));
    await vi.advanceTimersByTimeAsync(25);
    await service.handoffNotifications("b", "a", ["d"]);
    const copy = (await service.watches("a")).watchSets![0]!;

    send.mockImplementation(async ({ threadId }) => {
      if (threadId === "b") throw new DelegationControlError("THREAD_BUSY", "Receiver is busy");
      if (copyState === "undeliverable")
        throw new DelegationControlError("THREAD_NOT_FOUND", "Receiver is unavailable");
      return {};
    });
    pages.set("d", state("d", "completed"));
    await vi.advanceTimersByTimeAsync(65);
    expect(await service.getWatchSetSnapshot(copy)).toMatchObject({
      deliveryState: copyState,
      reason: "allCompleted",
    });
    const pending = await service.getWatchSetSnapshot(original);
    expect(pending.deliveryState).toBe("pendingDelivery");
    expect(notify).not.toHaveBeenCalled();

    vi.setSystemTime(pending.deliveryDeadline!);
    await vi.advanceTimersByTimeAsync(25);
    expect(await service.getWatchSetSnapshot(original)).toMatchObject({
      deliveryState: "undeliverable",
    });
    expect(notify.mock.calls).toEqual(copyState === "delivered" ? [] : [["c", "t", "completed"]]);
  } finally {
    service.close();
  }
});

it("shares only covered member fallbacks that fit the remaining ownership budget", async () => {
  const { service, register, pages, send } = setup();
  const notifyReceiver = vi.fn();
  try {
    await register({ notifyThreadId: "b", members: [{ threadId: "c" }] });
    await service.watch({ threadId: "b", notifyThreadId: "observer", timeoutMs: 1_000 });
    expect(service.suppressesTurnNotification("b", "t", "completed", notifyReceiver)).toBe(true);

    let restored = 0;
    const journals = Array.from({ length: 1024 }, () => () => {
      restored++;
    });
    const held = journals.filter((notify) =>
      service.suppressesTurnNotification("c", "t", "completed", notify),
    );
    expect(held.length).toBeGreaterThan(1);
    expect(held.length).toBeLessThan(journals.length);
    // Removing the independent watch frees one slot. B's own Turn is not in A's summary.
    await service.unwatch({ threadId: "b", notifyThreadId: "observer" });
    await service.handoffNotifications("b", "a", ["c"]);
    send.mockImplementation(async ({ threadId }) => {
      if (threadId === "b")
        throw new DelegationControlError("THREAD_NOT_FOUND", "Receiver is unavailable");
      return {};
    });
    pages.set("c", state("c", "completed"));
    await vi.advanceTimersByTimeAsync(65);
    expect(notifyReceiver.mock.calls).toEqual([["b", "t", "completed"]]);
    expect(restored).toBe(held.length - 1);
  } finally {
    service.close();
  }
});

it("preserves completed members, the pinned Turn and the original deadline on handback", async () => {
  const { service, register, pages, send } = setup();
  try {
    pages.set("c", state("c", "completed", "finished"));
    pages.set("d", state("d", "running", "pinned"));
    const original = await register({
      notifyThreadId: "b",
      timeoutMs: 800,
      members: [{ threadId: "c" }, { threadId: "d", turnId: "pinned" }],
    });
    await vi.advanceTimersByTimeAsync(40);
    pages.set("c", state("c", "running", "later"));
    pages.set("d", { ...state("d", "completed", "other"), matchedTurns: [] });
    await service.handoffNotifications("b", "a", ["d"]);
    const copy = (await service.watches("a")).watchSets?.[0];
    expect(copy).toMatchObject({
      deadline: original.deadline,
      completedCount: 1,
      members: [
        { threadId: "c", state: "completed", turnId: "finished" },
        { threadId: "d", requestedTurnId: "pinned" },
      ],
    });
    await vi.advanceTimersByTimeAsync(60);
    expect(send).not.toHaveBeenCalled();
    pages.set("d", {
      ...state("d", "running", "later"),
      matchedTurns: [{ turnId: "pinned", status: "completed" }],
    });
    await vi.advanceTimersByTimeAsync(65);
    expect(await service.getWatchSetSnapshot(copy!)).toMatchObject({
      deliveryState: "delivered",
      reason: "allCompleted",
      members: [{ turnId: "finished" }, { turnId: "pinned" }],
    });
    expect(send).toHaveBeenCalledTimes(2);
  } finally {
    service.close();
  }
});

it("keeps restart reconciliation when a watch-all is handed back before its first read", async () => {
  const original: PersistedWatchSet = {
    watchSetId: "restored-set",
    notifyThreadId: "b",
    members: [
      {
        threadId: "c",
        label: "child",
        state: "running",
        turnId: "pinned",
        requestedTurnId: "pinned",
        lastObservedAt: new Date().toISOString(),
      },
    ],
    deadline: Date.now() + 1_000,
    revision: 2,
    deliveryState: "watching",
  };
  const { service, pages } = setup({
    setStore: { adopt: async () => [original], save: async () => {}, remove: async () => {} },
  });
  try {
    pages.set("c", state("c", "completed", "pinned"));
    await service.handoffNotifications("b", "a", ["c"]);
    const copy = (await service.watches("a")).watchSets![0]!;
    await vi.advanceTimersByTimeAsync(65);
    for (const set of [original, copy]) {
      expect(await service.getWatchSetSnapshot(set)).toMatchObject({
        reason: "memberInterrupted",
        members: [{ state: "interrupted", turnId: "pinned" }],
      });
    }
  } finally {
    service.close();
  }
});

it("copies only live watch sets and skips expired, settled and self-watching sets on handback", async () => {
  const { service, register, pages } = setup();
  try {
    const add = (id: string, timeoutMs: number) =>
      register({ notifyThreadId: "b", members: [{ threadId: id }], timeoutMs });
    const expired = await add("expired", 50);
    pages.set("settled", state("settled", "completed"));
    expect((await add("settled", 500)).deliveryState).toBe("settled");
    await add("a", 500);
    const live = await add("live", 500);
    vi.setSystemTime(expired.deadline);
    await service.handoffNotifications("b", "a", ["live", "expired", "settled", "a"]);
    const copies = (await service.watches("a")).watchSets ?? [];
    expect(copies.map((set) => set.members)).toEqual([live.members]);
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
    members: [{ threadId: "a", label: "A", state: "completed", lastObservedAt: null }],
    revision: 2,
    deadline: Date.now() - 20,
    deliveryDeadline: Date.now() + 60000,
    deliveryState: "pendingDelivery",
    reason: "allCompleted",
  };
  const { service, send } = setup({
    setStore: {
      adopt: async () => [
        { ...record, watchSetId: "uncertain", deliveryState: "inFlight" },
        record,
      ],
      save: async () => {},
      remove: async () => {},
    },
  });
  try {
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
    await service.getWatchSetSnapshot(record);
    await vi.advanceTimersByTimeAsync(100);
    expect(send.mock.calls.map(([q]) => q.message)).toEqual([
      expect.stringContaining("Watch set good"),
    ]);
    expect(await service.getWatchSetSnapshot(record)).toMatchObject({
      deliveryState: "pendingDelivery",
    });
    expect(diagnose).toHaveBeenCalledWith(expect.objectContaining({ message: "EIO" }));
    failing = false;
    await vi.advanceTimersByTimeAsync(100);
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
