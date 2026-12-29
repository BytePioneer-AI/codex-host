import { describe, expect, it, vi, afterEach, beforeEach } from "vitest";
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
  const send = vi.fn(async (_input: { message: string }) => ({ turnId: "delivery-turn" }));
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

it("keeps observed member durations across a watch-set restart without dating unseen work", async () => {
  let saved: PersistedWatchSet;
  const f = setup({
    setStore: {
      adopt: async () => [],
      save: async (record) => {
        saved = structuredClone(record);
      },
      remove: async () => {},
    },
  });
  let restored: ReturnType<typeof setup> | undefined;
  try {
    const start = Date.now();
    f.pages.set("already-done", state("already-done", "completed"));
    await f.register({
      notifyThreadId: "lead",
      members: ["quick", "slow", "already-done", "active"].map((threadId) => ({ threadId })),
    });
    f.pages.set("quick", state("quick", "completed"));
    await vi.advanceTimersByTimeAsync(2_000);
    f.pages.set("slow", state("slow", "completed"));
    await vi.advanceTimersByTimeAsync(20);
    const [before] = await f.service.listWatchSets("lead");
    expect(before!.members[2]).not.toHaveProperty("startedAt");
    f.service.close();
    restored = setup({
      setStore: {
        adopt: async () => [structuredClone(saved!)],
        save: async () => {},
        remove: async () => {},
      },
    });
    const [after] = await restored.service.listWatchSets("lead");
    expect(after!.members.slice(0, 3)).toEqual(before!.members.slice(0, 3));
    expect(after!.members.map((m) => m.startedAt)).toEqual([start, start, undefined, start]);
    expect(Date.parse(after!.members[0]!.lastObservedAt!) - start).toBe(20);
    expect(Date.parse(after!.members[1]!.lastObservedAt!) - start).toBe(2_020);
  } finally {
    f.service.close();
    restored?.service.close();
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

describe.each(["watch", "watch-all"])("%s receiver notifications", (kind) => {
  async function completeChild(f: ReturnType<typeof setup>) {
    if (kind === "watch")
      await f.service.watch({ threadId: "a", notifyThreadId: "lead", timeoutMs: 500 });
    else await f.register({ notifyThreadId: "lead", members: [{ threadId: "a" }] });
    f.pages.set("a", state("a", "completed"));
    await vi.advanceTimersByTimeAsync(25);
  }

  function setupWithPausedSave() {
    const saving = Promise.withResolvers<void>();
    const saved = Promise.withResolvers<void>();
    const pause = async () => {
      saving.resolve();
      await saved.promise;
    };
    const f = setup({
      store: {
        adopt: async () => [],
        save: async (w) => {
          if (w.delivering) await pause();
        },
        remove: async () => {},
      },
      setStore: {
        adopt: async () => [],
        save: async (s) => {
          if (s.deliveryState === "inFlight") await pause();
        },
        remove: async () => {},
      },
    });
    return { ...f, saving: saving.promise, finishSave: saved.resolve };
  }

  it("holds the previous turn during persistence and releases only the turn returned by send", async () => {
    const f = setupWithPausedSave();
    const started = Promise.withResolvers<void>();
    const ack = Promise.withResolvers<{ turnId: string }>();
    f.send.mockImplementationOnce(() => {
      started.resolve();
      return ack.promise;
    });
    const notify = vi.fn();
    try {
      await completeChild(f);
      await f.saving;
      expect(f.send).not.toHaveBeenCalled();
      expect(f.service.suppressesTurnNotification("lead", "previous", "completed", notify)).toBe(
        true,
      );
      f.finishSave();
      await started.promise;
      expect(f.service.suppressesTurnNotification("a", "t", "completed", notify)).toBe(true);
      expect(f.service.suppressesTurnNotification("lead", "early", "completed", notify)).toBe(true);
      expect(notify.mock.calls).toEqual([]);
      ack.resolve({ turnId: "early" });
      await vi.advanceTimersByTimeAsync(0);
      expect(notify.mock.calls).toEqual([["lead", "early", "completed"]]);
      expect(f.service.suppressesTurnNotification("lead", "early", "completed", notify)).toBe(
        false,
      );
    } finally {
      f.finishSave();
      ack.resolve({ turnId: "early" });
      f.service.close();
    }
  });

  it.each(["upstream watch", "receiver only", "rebound receiver"])(
    "preserves the checkpoint owner roles (%s)",
    async (scenario) => {
      const f = setupWithPausedSave();
      const notify = vi.fn();
      const watchLead = () =>
        f.service.watch({ threadId: "lead", notifyThreadId: "upper", timeoutMs: 500 });
      const receiver = scenario === "rebound receiver" ? "successor" : "lead";
      try {
        f.pages.set("lead", state("lead", "running", "T1"));
        if (scenario !== "receiver only") await watchLead();
        await completeChild(f);
        await f.saving;
        expect(f.send).not.toHaveBeenCalled();
        f.pages.set("lead", state("lead", "completed", "T1"));
        expect(f.service.suppressesTurnNotification("lead", "T1", "completed", notify)).toBe(true);

        f.send.mockImplementationOnce(async () => {
          f.pages.set(receiver, state(receiver, "running", "T2"));
          return { turnId: "T2" };
        });
        if (scenario === "rebound receiver") {
          const handoff = await f.service.beginWatchRebind("lead");
          const applying = handoff.apply(receiver);
          f.finishSave();
          try {
            await expect(applying).resolves.toMatchObject({
              reboundWatches: [{ status: "rebound" }],
            });
          } finally {
            handoff.release();
          }
        } else f.finishSave();
        await vi.advanceTimersByTimeAsync(0);
        expect(f.send).toHaveBeenCalledWith(expect.objectContaining({ threadId: receiver }));
        expect(notify.mock.calls).toEqual([]);

        if (scenario === "receiver only") await watchLead();
        f.send.mockRejectedValueOnce(
          new DelegationControlError("THREAD_NOT_FOUND", "Missing upper"),
        );
        if (receiver === "lead") f.pages.set("lead", state("lead", "completed", "T2"));
        await vi.advanceTimersByTimeAsync(50);
        expect((await f.service.watches()).watches).toMatchObject([
          {
            threadId: "lead",
            notifyThreadId: "upper",
            state: "undeliverable",
            reason: "Missing upper",
          },
        ]);
        expect(notify.mock.calls).toEqual(
          scenario === "receiver only" ? [] : [["lead", "T1", "completed"]],
        );
      } finally {
        f.finishSave();
        f.service.close();
      }
    },
  );

  it("checks for new waits before releasing an acknowledged turn", async () => {
    const f = setup();
    const ack = Promise.withResolvers<{ turnId: string }>();
    f.send.mockReturnValueOnce(ack.promise);
    const notify = vi.fn();
    try {
      await completeChild(f);
      expect(f.service.suppressesTurnNotification("lead", "early", "completed", notify)).toBe(true);
      await f.service.watch({ threadId: "other", notifyThreadId: "lead", timeoutMs: 500 });
      ack.resolve({ turnId: "early" });
      await vi.advanceTimersByTimeAsync(0);
      expect(notify.mock.calls).toEqual([]);
      expect(f.service.suppressesTurnNotification("lead", "early", "completed", notify)).toBe(true);
    } finally {
      ack.resolve({ turnId: "early" });
      f.service.close();
    }
  });

  it.each(["success", "permanent"])(
    "keeps the busy receiver silent through a retry (%s)",
    async (outcome) => {
      const f = setup();
      const attempt = Promise.withResolvers<{ turnId: string }>();
      f.send.mockReturnValueOnce(attempt.promise);
      const notify = vi.fn();
      try {
        await completeChild(f);
        expect(f.service.suppressesTurnNotification("lead", "previous", "completed", notify)).toBe(
          true,
        );
        expect(f.service.suppressesTurnNotification("a", "t", "completed", notify)).toBe(true);
        attempt.reject(new DelegationControlError("THREAD_BUSY", "Busy"));
        if (outcome === "permanent")
          f.send.mockRejectedValueOnce(
            new DelegationControlError("THREAD_NOT_FOUND", "Missing receiver"),
          );
        await vi.advanceTimersByTimeAsync(50);
        expect(f.send).toHaveBeenCalledTimes(2);
        expect(notify.mock.calls).toEqual(outcome === "permanent" ? [["a", "t", "completed"]] : []);
        expect(
          f.service.suppressesTurnNotification("lead", "delivery-turn", "completed", notify),
        ).toBe(false);
      } finally {
        f.service.close();
      }
    },
  );

  it.each(["permanent", "unknown"])(
    "settles an in-flight receiver completion on %s failure",
    async (outcome) => {
      const f = setup();
      const attempt = Promise.withResolvers<{ turnId: string }>();
      f.send.mockReturnValueOnce(attempt.promise);
      const notify = vi.fn();
      try {
        await completeChild(f);
        expect(f.service.suppressesTurnNotification("lead", "previous", "completed", notify)).toBe(
          true,
        );
        attempt.reject(
          outcome === "permanent"
            ? new DelegationControlError("THREAD_NOT_FOUND", "Missing receiver")
            : new Error("Lost acknowledgement"),
        );
        await vi.advanceTimersByTimeAsync(50);
        expect(f.send).toHaveBeenCalledOnce();
        expect(notify.mock.calls).toEqual(
          outcome === "permanent" ? [["lead", "previous", "completed"]] : [],
        );
      } finally {
        f.service.close();
      }
    },
  );
});

it.each([
  {
    name: "restores the old receiver turn when its upstream watch permanently fails",
    watchesT1: true,
    lostAck: false,
  },
  {
    name: "discards the old receiver turn when delivery was its only owner",
    watchesT1: false,
    lostAck: false,
  },
  {
    name: "unknown receiver delivery preserves the upstream fallback",
    watchesT1: true,
    lostAck: true,
  },
  {
    name: "unknown receiver delivery alone leaves the old turn silent",
    watchesT1: false,
    lostAck: true,
  },
])("$name", async ({ watchesT1, lostAck }) => {
  const { service, pages, send } = setup();
  const notify = vi.fn();
  const watchLead = () =>
    service.watch({ threadId: "lead", notifyThreadId: "upper", timeoutMs: 500 });
  let suppressed: boolean | undefined;
  try {
    pages.set("lead", state("lead", "running", "T1"));
    if (watchesT1) await watchLead();
    await service.watch({ threadId: "child", notifyThreadId: "lead", timeoutMs: 500 });
    send.mockImplementationOnce(async () => {
      pages.set("lead", state("lead", "completed", "T1"));
      suppressed = service.suppressesTurnNotification("lead", "T1", "completed", notify);
      pages.set("lead", state("lead", "running", "T2"));
      if (lostAck) throw new Error("Receiver acknowledgement lost");
      return { turnId: "T2" };
    });
    pages.set("child", state("child", "completed"));
    await vi.advanceTimersByTimeAsync(25);
    expect(suppressed).toBe(true);
    expect(notify.mock.calls).toEqual([]);

    if (!watchesT1) await watchLead();
    send.mockRejectedValueOnce(new DelegationControlError("THREAD_NOT_FOUND", "Missing upper"));
    pages.set("lead", state("lead", "completed", "T2"));
    await vi.advanceTimersByTimeAsync(25);
    const { watches } = await service.watches();
    expect(watches).toHaveLength(lostAck ? 2 : 1);
    expect(watches.filter((w) => w.notifyThreadId === "upper")).toMatchObject([
      { threadId: "lead", state: "undeliverable", reason: "Missing upper" },
    ]);
    if (lostAck)
      expect(watches.filter((w) => w.notifyThreadId === "lead")).toMatchObject([
        {
          threadId: "child",
          state: "undeliverable",
          reason: expect.stringContaining("Delivery outcome unknown"),
        },
      ]);
    expect(notify.mock.calls).toEqual(watchesT1 ? [["lead", "T1", "completed"]] : []);
  } finally {
    service.close();
  }
});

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
    const notify = vi.fn();
    send.mockImplementationOnce(async () => {
      service.suppressesTurnNotification("lead", "batch-turn", "completed", notify);
      return { turnId: "batch-turn" };
    });
    await vi.advanceTimersByTimeAsync(65);
    expect(notify.mock.calls).toEqual([["lead", "batch-turn", "completed"]]);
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

it.each([undefined, "remote-peer:peer"])(
  "reports the first question once, including commands and the roster (host=%s)",
  async (hostId) => {
    const { service, register, pages, send } = setup();
    const target = hostId ? `a --host ${hostId}` : "a";
    const ref = hostId ? `thread://a?hostId=${encodeURIComponent(hostId)}` : "thread://a";
    try {
      await register({
        notifyThreadId: "lead",
        members: [{ threadId: "a", turnId: "t", ...(hostId ? { hostId } : {}) }, { threadId: "b" }],
      });
      pages.set("a", {
        ...state("a"),
        pendingQuestions: [{ turnId: "t", interactionId: "q" } as never],
      });
      if (hostId) service.nudge("a", hostId);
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
        `(${ref}): needsInput`,
        "(thread://b): running",
        `thread answer ${target} --interaction q --answers-file`,
        "do not ask the user the same Question",
        `\`codexhost thread watch ${target} --skip-question q\``,
        "Add `--skip-question <id>` for each other Question",
      ])
        expect(message).toContain(line);
      expect(message).not.toContain("{");
    } finally {
      service.close();
    }
  },
);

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
    const [restored] = await service.listWatchSets("lead");
    expect(restored).toMatchObject({ watchSetId: "previous", startedAt: Date.now() });
    expect(restored!.members[0]).not.toHaveProperty("startedAt");
    await vi.advanceTimersByTimeAsync(21);
    expect((await service.listWatchSets("lead"))[0]!.members[0]).not.toHaveProperty("startedAt");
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
    expect(sets[0]?.startedAt).toBe(Date.now() - 100);
    expect(sets[0]?.members[0]).not.toHaveProperty("startedAt");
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
