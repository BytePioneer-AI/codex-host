import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseThreadWatchNotice } from "@codexhost/shared-contracts";
import type { DelegationThreadSnapshot, ThreadSendInput } from "../src/delegation-types.js";
import { DelegationWatchService } from "../src/delegation-watch.js";
import type { PersistedWatch } from "../src/delegation-watch-store.js";

function record(id: string, fields: Partial<PersistedWatch> = {}): PersistedWatch {
  return {
    id,
    threadId: id,
    notifyThreadId: "old",
    state: "watching",
    registeredAt: new Date().toISOString(),
    deadline: Date.now() + 60_000,
    timeoutMs: 60_000,
    ...fields,
  };
}

function pending(id: string, fields: Partial<PersistedWatch> = {}): PersistedWatch {
  return record(id, {
    state: "pendingDelivery",
    outcome: "completed",
    deliveryDeadline: Date.now() + 30_000,
    ...fields,
  });
}

function mailbox(id: string, recipient: string, afterDelivery = false): PersistedWatch {
  return record(id, {
    threadId: recipient,
    notifyThreadId: recipient,
    state: "pendingDelivery",
    deliveryDeadline: Date.now() + 30_000,
    message: id,
    from: "sender",
    ...(afterDelivery ? { watchAfterDelivery: { notifyThreadId: "old", timeoutMs: 12345 } } : {}),
  });
}

function memoryStore(initial: PersistedWatch[]) {
  const records = new Map(initial.map((r) => [r.id, structuredClone(r)]));
  return {
    records,
    adopt: async () => structuredClone([...records.values()]),
    save: vi.fn(async (r: PersistedWatch) => {
      records.set(r.id, structuredClone(r));
    }),
    remove: async (id: string) => {
      records.delete(id);
    },
  };
}

function runtime() {
  const completed = new Set<string>();
  const read = vi.fn(
    async ({ threadId }: { threadId: string }): Promise<DelegationThreadSnapshot> => ({
      threadId,
      harnessId: "pi",
      status: completed.has(threadId) ? "completed" : "running",
      turn: null,
      progress: [],
      result: { availability: "pending" },
    }),
  );
  const send = vi.fn(async (input: ThreadSendInput) => ({
    threadId: input.threadId,
    turnId: "sent",
    harnessId: "codex" as const,
    status: "running" as const,
    next: { read: "read", wait: "wait" },
  }));
  return { read, send, completed };
}

describe("delegation watch handoff", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("rebinds the mixed snapshot and preserves identities, outcomes and mailbox destinations", async () => {
    const flight = pending("sent");
    const question = pending("question", {
      outcome: "needsInput",
      interactionId: "q1",
      turnId: "turn-q",
    });
    const queued = pending("queued", {
      hostId: "remote-peer:other",
      refs: ["result"],
      title: "Queued task",
    });
    const running = record("running", { harnessId: "pi" });
    const mail = mailbox("follow-up", "recipient", true);
    const history = record("failed", { state: "undeliverable", reason: "unknown send outcome" });
    const ordinary = mailbox("personal mail", "old");
    const client = pending("client-event", { notifyThreadId: "client:dashboard" });
    const store = memoryStore([flight, ordinary, question, queued, running, mail, history, client]);
    const api = runtime();
    const events = { append: vi.fn(async () => undefined) };
    const service = new DelegationWatchService(api, {
      store,
      clientEvents: events,
      pollIntervalMs: 100,
    });
    const sending = Promise.withResolvers<void>();
    const completeSend = Promise.withResolvers<void>();
    const unblock = Promise.withResolvers<void>();
    const send = api.send.getMockImplementation()!;
    api.send.mockImplementationOnce(async (input) => {
      sending.resolve();
      await completeSend.promise;
      return send(input);
    });
    try {
      await service.watches();
      const held = [
        service.holdNotifications(question.threadId, () => unblock.promise),
        service.holdNotifications(queued.threadId, () => unblock.promise, queued.hostId),
        service.holdNotifications(mail.threadId, () => unblock.promise),
      ];
      await vi.advanceTimersByTimeAsync(100);
      await sending.promise;
      const handoff = await service.beginWatchRebind("old");
      expect(
        handoff.items.map(({ id, ...item }) => [id, "outcome" in item ? item.outcome : undefined]),
      ).toEqual([
        [question.id, "needsInput"],
        [queued.id, "completed"],
        [running.id, undefined],
        [mail.id, undefined],
      ]);
      completeSend.resolve();
      await vi.advanceTimersByTimeAsync(0);
      expect(store.records.has(flight.id)).toBe(false);
      const result = await handoff.apply("new");
      expect(result.watchRebindFailures).toEqual([]);
      expect(result.inFlightWatches).toEqual([
        {
          id: flight.id,
          threadId: flight.threadId,
          provider: "thread-watch",
          kind: "watch",
          reason: expect.any(String),
        },
      ]);
      expect(result.reboundWatches).toEqual(
        [question, queued, running, mail].map((r) => ({
          id: r.id,
          threadId: r.threadId,
          provider: "thread-watch",
          status: "rebound",
          kind: r === mail ? "watchAfterDelivery" : "watch",
          previousState: r === mail ? "afterDelivery" : r.state,
          ...(r.hostId ? { hostId: r.hostId } : {}),
        })),
      );
      for (const r of [question, queued, running])
        expect(store.records.get(r.id)).toEqual({ ...r, notifyThreadId: "new" });
      expect(store.records.get(mail.id)).toEqual({
        ...mail,
        watchAfterDelivery: { ...mail.watchAfterDelivery, notifyThreadId: "new" },
      });
      expect(store.records.get(history.id)).toEqual(history);
      handoff.release();
      unblock.resolve();
      await Promise.all(held);
      api.completed.add("running");
      await vi.advanceTimersByTimeAsync(200);
      const to = (id: string) =>
        api.send.mock.calls.map(([input]) => input).filter((input) => input.threadId === id);
      expect(to("old")).toHaveLength(1);
      expect(to("old")[0]?.message).toContain(ordinary.message);
      expect(to("recipient")).toHaveLength(1);
      expect(to("recipient")[0]?.message).toContain(mail.message);
      const notices = to("new").flatMap((input) => parseThreadWatchNotice(input.message) ?? []);
      expect(notices.map((n) => [n.threadId, n.outcome]).sort()).toEqual([
        ["question", "needsInput"],
        ["queued", "completed"],
        ["running", "completed"],
      ]);
      expect(events.append).toHaveBeenCalledWith("dashboard", [
        expect.objectContaining({ threadId: client.threadId }),
      ]);
      expect([...store.records.values()].sort((a, b) => a.id.localeCompare(b.id))).toEqual([
        history,
        expect.objectContaining({
          threadId: "recipient",
          notifyThreadId: "new",
          state: "watching",
          timeoutMs: 12345,
        }),
      ]);
      api.completed.add("recipient");
      await vi.advanceTimersByTimeAsync(100);
      expect(parseThreadWatchNotice(to("new").at(-1)!.message)).toMatchObject([
        { threadId: "recipient", outcome: "completed" },
      ]);
    } finally {
      completeSend.resolve();
      unblock.resolve();
      service.close();
    }
  });

  it("migrates a notification while the pre-send checkpoint is pending", async () => {
    const store = memoryStore([pending("child")]);
    const api = runtime();
    const service = new DelegationWatchService(api, { store, pollIntervalMs: 100 });
    const gate = Promise.withResolvers<void>();
    try {
      await service.watches();
      store.save.mockImplementationOnce(async () => gate.promise);
      await vi.advanceTimersByTimeAsync(100);
      expect(api.send).not.toHaveBeenCalled();
      const hold = await service.beginWatchRebind("old");
      await expect(service.beginWatchRebind("old")).rejects.toThrow(/busy/);
      gate.resolve();
      await vi.advanceTimersByTimeAsync(100);
      expect(api.send).not.toHaveBeenCalled();
      await service.watch({ threadId: "late-child", notifyThreadId: "old", timeoutMs: 5000 });
      await expect(hold.apply("new")).resolves.toMatchObject({
        reboundWatches: [{ threadId: "child" }, { threadId: "late-child" }],
      });
      hold.release();
      await vi.advanceTimersByTimeAsync(100);
      expect(api.send.mock.calls.map(([input]) => input.threadId)).toEqual(["new"]);
    } finally {
      gate.resolve();
      service.close();
    }
  });

  it("checks the current subscriber after an overlapping readiness read", async () => {
    const store = memoryStore([pending("child")]);
    const api = runtime();
    const read = api.read.getMockImplementation()!;
    const releaseRead = Promise.withResolvers<void>();
    const service = new DelegationWatchService(api, { store, pollIntervalMs: 100 });
    try {
      await service.watches();
      api.read.mockImplementationOnce(async (input) => {
        await releaseRead.promise;
        return read(input);
      });
      await vi.advanceTimersByTimeAsync(100);
      expect(api.read).toHaveBeenCalledWith({ threadId: "old", view: "result" });
      const hold = await service.beginWatchRebind("old");
      await hold.apply("new");
      hold.release();
      releaseRead.resolve();
      await vi.advanceTimersByTimeAsync(100);
      expect(api.send.mock.calls.map(([input]) => input.threadId)).toEqual(["new"]);
    } finally {
      releaseRead.resolve();
      service.close();
    }
  });

  it("excludes an expired queued notification but reports a send crossing its deadline", async () => {
    const deadline = Date.now() + 150;
    const store = memoryStore([
      pending("sending", { deliveryDeadline: deadline }),
      pending("waiting", { deliveryDeadline: deadline }),
    ]);
    const api = runtime();
    const service = new DelegationWatchService(api, { store, pollIntervalMs: 100 });
    const unblock = Promise.withResolvers<void>();
    const send = api.send.getMockImplementation()!;
    api.send.mockImplementationOnce(async (input) => {
      await unblock.promise;
      return send(input);
    });
    try {
      await service.watches();
      const held = service.holdNotifications("waiting", () => unblock.promise);
      await vi.advanceTimersByTimeAsync(150);
      expect(store.records.get("waiting")?.state).toBe("pendingDelivery");
      const hold = await service.beginWatchRebind("old");
      expect(await hold.apply("new")).toMatchObject({
        reboundWatches: [],
        inFlightWatches: [{ id: "sending" }],
      });
      hold.release();
      unblock.resolve();
      await held;
    } finally {
      unblock.resolve();
      service.close();
    }
  });

  it.each(["watch", "watchAfterDelivery"])(
    "rechecks the source owner when unwatch overlaps a %s migration write",
    async (kind) => {
      const recordToMove = kind === "watch" ? record("child") : mailbox("mail", "child", true);
      const store = memoryStore([recordToMove]);
      const service = new DelegationWatchService(runtime(), { store });
      const saving = Promise.withResolvers<void>();
      const finish = Promise.withResolvers<void>();
      try {
        await service.watches();
        const hold = await service.beginWatchRebind("old");
        const save = store.save.getMockImplementation()!;
        store.save.mockImplementationOnce(async (r) => {
          saving.resolve();
          await finish.promise;
          await save(r);
        });
        const applying = hold.apply("new");
        await saving.promise;
        const removing = service.unwatch({ notifyThreadId: "old" });
        finish.resolve();
        await expect(applying).resolves.toMatchObject({ reboundWatches: [{ status: "rebound" }] });
        hold.release();
        await expect(removing).resolves.toEqual({
          notifyThreadId: "old",
          removed: [],
          inFlight: [],
        });
        expect(store.records.get(recordToMove.id)).toEqual(
          kind === "watch"
            ? { ...recordToMove, notifyThreadId: "new" }
            : {
                ...recordToMove,
                watchAfterDelivery: { ...recordToMove.watchAfterDelivery, notifyThreadId: "new" },
              },
        );
      } finally {
        finish.resolve();
        service.close();
      }
    },
  );

  it("serializes unwatch and materialization of a delivered receipt across write failures", async () => {
    const mail = mailbox("receipt", "child", true);
    mail.mailDelivered = true;
    mail.watchAfterDelivery!.deadline = Date.now() + mail.watchAfterDelivery!.timeoutMs;
    const store = memoryStore([mail]);
    const api = runtime();
    const service = new DelegationWatchService(api, { store, pollIntervalMs: 100 });
    const writing = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    try {
      await service.watches();
      store.save.mockImplementationOnce(async () => {
        writing.resolve();
        await finish.promise;
        throw new Error("cannot clear promise");
      });
      const removal = expect(service.unwatch({ notifyThreadId: "old" })).rejects.toThrow(
        "cannot clear promise",
      );
      await writing.promise;
      await vi.advanceTimersByTimeAsync(100);
      store.save.mockRejectedValueOnce(new Error("cannot materialize receipt"));
      finish.resolve();
      await removal;
      await vi.advanceTimersByTimeAsync(0);
      expect(store.records.get(mail.id)).toEqual(mail);
      expect((await service.watches()).watches).toMatchObject([{ message: "receipt" }]);
      await expect(service.unwatch({ notifyThreadId: "old" })).resolves.toMatchObject({
        removed: [{ state: "afterDelivery" }],
      });
      expect(store.records.get(mail.id)?.watchAfterDelivery).toBeUndefined();
      await vi.advanceTimersByTimeAsync(100);
      expect(store.records.size).toBe(0);
      expect(api.send).not.toHaveBeenCalled();
    } finally {
      finish.resolve();
      service.close();
    }
  });

  it("keeps the acknowledgement deadline across a held mailbox and a failed receipt write", async () => {
    const mail = mailbox("mail", "recipient", true);
    const store = memoryStore([mail]);
    const api = runtime();
    const service = new DelegationWatchService(api, { store, pollIntervalMs: 100 });
    const ack = Promise.withResolvers<void>();
    const send = api.send.getMockImplementation()!;
    api.send.mockImplementationOnce(async (input) => {
      await ack.promise;
      return send(input);
    });
    try {
      const hold = await service.beginWatchRebind("old");
      await vi.advanceTimersByTimeAsync(100);
      const deadline = Date.now() + mail.watchAfterDelivery!.timeoutMs;
      store.save.mockRejectedValueOnce(new Error("receipt write failed"));
      ack.resolve();
      await vi.advanceTimersByTimeAsync(1000);
      expect(store.records.get(mail.id)).toMatchObject({
        mailDelivered: true,
        watchAfterDelivery: { deadline },
      });
      expect(await hold.apply("new")).toMatchObject({ reboundWatches: [{ id: mail.id }] });
      hold.release();
      await vi.advanceTimersByTimeAsync(100);
      expect(store.records.get(mail.id)).toMatchObject({
        state: "watching",
        notifyThreadId: "new",
        deadline,
      });
      expect(api.send.mock.calls.map(([message]) => message.threadId)).toEqual(["recipient"]);
    } finally {
      ack.resolve();
      service.close();
    }
  });

  it("unwatches the promised watch materialized when a mailbox handoff aborts", async () => {
    const store = memoryStore([mailbox("mail", "recipient", true)]);
    const api = runtime();
    const service = new DelegationWatchService(api, { store, pollIntervalMs: 100 });
    try {
      await service.watches();
      const hold = await service.beginWatchRebind("old");
      await vi.advanceTimersByTimeAsync(100);
      expect(api.send.mock.calls.map(([input]) => input.threadId)).toEqual(["recipient"]);
      const removing = service.unwatch({ notifyThreadId: "old" });
      await vi.advanceTimersByTimeAsync(0);
      hold.release();
      await expect(removing).resolves.toMatchObject({
        removed: [{ threadId: "recipient" }],
        inFlight: [],
      });
      await vi.advanceTimersByTimeAsync(100);
      expect([...store.records.values()]).toEqual([]);
    } finally {
      service.close();
    }
  });

  it("triggers an immediate tick on release when a watch was registered during an initially empty hold", async () => {
    const store = memoryStore([]);
    const api = runtime();
    const service = new DelegationWatchService(api, { store, pollIntervalMs: 10_000 });
    try {
      const hold = await service.beginWatchRebind("old");
      expect(hold.items).toEqual([]);
      await service.watch({ threadId: "child", notifyThreadId: "old", timeoutMs: 60_000 });
      api.completed.add("child");
      await vi.advanceTimersByTimeAsync(10_000);
      expect(api.send).not.toHaveBeenCalled();

      expect(await hold.apply("new")).toMatchObject({
        reboundWatches: [
          { threadId: "child", previousState: "pendingDelivery", status: "rebound" },
        ],
        inFlightWatches: [],
        watchRebindFailures: [],
      });
      hold.release();
      await vi.advanceTimersByTimeAsync(0);
      expect(api.send).toHaveBeenCalledTimes(1);
      expect(api.send.mock.calls[0]?.[0]).toMatchObject({ threadId: "new" });
    } finally {
      service.close();
    }
  });
});
