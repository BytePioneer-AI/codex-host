import { mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseThreadWatchNotice } from "@codexhost/shared-contracts";
import type { DelegationThreadSnapshot, ThreadSendInput } from "../src/delegation-types.js";
import { DelegationWatchService } from "../src/delegation-watch.js";
import type { PersistedWatch } from "../src/delegation-watch-store.js";

import { watchSetRecord } from "../src/delegation-watch-set.js";
import {
  FileDelegationWatchSetStore,
  type PersistedWatchSet,
} from "../src/delegation-watch-set-store.js";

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
      expect(await service.previewWatchRebind("old")).toEqual(handoff.items);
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
      expect(handoff.inFlightWatches).toMatchObject([{ id: flight.id }]);
      const cut = handoff.snapshotForReturn();
      expect(cut.watchIds).toContain(flight.id);
      expect(cut.inFlightWatches).toEqual(handoff.inFlightWatches);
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

  it("reports incompatible subscriptions at an existing receiver without losing either identity", async () => {
    const oldChild = record("from-source", { threadId: "child" });
    const currentChild = record("at-target", { threadId: "child", notifyThreadId: "new" });
    const store = memoryStore([
      oldChild,
      currentChild,
      record("self", { threadId: "new" }),
      mailbox("self-promise", "new", true),
      mailbox("matching-promise", "child", true),
      pending("pending-source", { threadId: "pending-child", turnId: "completed-turn" }),
      pending("pending-target", {
        threadId: "pending-child",
        turnId: "completed-turn",
        notifyThreadId: "new",
      }),
      record("movable"),
    ]);
    const service = new DelegationWatchService(runtime(), { store });
    const set = (notifyThreadId: string, member: string, requestId?: string) =>
      service.watchAll(
        watchSetRecord({
          notifyThreadId,
          members: [{ threadId: member }],
          ...(requestId ? { requestId } : {}),
        }),
      );
    try {
      const self = await set("old", "new");
      const occupied = await set("new", "new-child", "review");
      const collision = await set("old", "old-child", "review");
      const independent = await set("old", "new-child");
      const source = await service.beginWatchRebind("old");
      const target = await service.beginWatchRebind("new");
      try {
        const result = await source.apply("new");
        expect(result.watchRebindFailures.map((w) => [w.id, w.code])).toEqual([
          [oldChild.id, "CONFLICT"],
          ["self", "CONFLICT"],
          ["self-promise", "CONFLICT"],
          ["matching-promise", "CONFLICT"],
          ["pending-source", "CONFLICT"],
          [self.watchSetId, "CONFLICT"],
          [collision.watchSetId, "CONFLICT"],
        ]);
        expect(result.reboundWatches.map((w) => w.id)).toEqual(["movable", independent.watchSetId]);
        expect(store.records.get(oldChild.id)).toEqual(oldChild);
        expect(store.records.get(currentChild.id)).toEqual(currentChild);
        expect(store.records.get("self-promise")?.watchAfterDelivery?.notifyThreadId).toBe("old");
        expect(store.records.get("matching-promise")?.watchAfterDelivery?.notifyThreadId).toBe(
          "old",
        );
        expect((await service.watches("new")).watchSets?.map((w) => w.watchSetId)).toEqual([
          occupied.watchSetId,
          independent.watchSetId,
        ]);
        expect((await service.watches("old")).watchSets?.map((w) => w.watchSetId)).toEqual([
          self.watchSetId,
          collision.watchSetId,
        ]);
      } finally {
        target.release();
        source.release();
      }
    } finally {
      service.close();
    }
  });

  it.each(["watch", "watchAfterDelivery"])(
    "retains a %s when the target already owns an independent mailbox promise",
    async (kind) => {
      const candidate =
        kind === "watch"
          ? record("source-id", { threadId: "child", timeoutMs: 3000 })
          : mailbox("source-id", "child", true);
      const targetMail = {
        ...mailbox("target-mail", "child"),
        watchAfterDelivery: { notifyThreadId: "new", timeoutMs: 60_000 },
      };
      const relatedPromise = mailbox("moving-mail", "other-child", true);
      const relatedWatch = record("moving-watch", { threadId: "other-child" });
      const store = memoryStore([candidate, targetMail, relatedPromise, relatedWatch]);
      const service = new DelegationWatchService(runtime(), { store });
      try {
        const guard = await service.beginWatchRebind("old");
        const result = await guard.apply("new");
        guard.release();
        expect(result.watchRebindFailures).toMatchObject([{ id: candidate.id, code: "CONFLICT" }]);
        expect(result.reboundWatches.map(({ id }) => id)).toEqual([
          relatedPromise.id,
          relatedWatch.id,
        ]);
        expect(store.records.get(candidate.id)).toEqual(candidate);
        expect(store.records.get(targetMail.id)).toEqual(targetMail);
        expect(store.records.get(relatedPromise.id)).toEqual({
          ...relatedPromise,
          watchAfterDelivery: { ...relatedPromise.watchAfterDelivery, notifyThreadId: "new" },
        });
      } finally {
        service.close();
      }
    },
  );

  it("reports a consumed watch without resending it when replaying the recorded IDs", async () => {
    const store = memoryStore([record("first"), record("second"), pending("consumed")]);
    const api = runtime();
    let service = new DelegationWatchService(api, { store, pollIntervalMs: 100 });
    try {
      const first = await service.beginWatchRebind("old");
      const ids = first.watchIds;
      expect(ids).toEqual(["first", "second", "consumed"]);
      await first.apply("new", ["first", "consumed"]);
      first.release();
      await vi.advanceTimersByTimeAsync(100);
      expect(api.send.mock.calls.map(([input]) => input.threadId)).toEqual(["new"]);
      expect(store.records.has("consumed")).toBe(false);
      service.close();

      service = new DelegationWatchService(api, { store, pollIntervalMs: 100 });
      await service.watch({ threadId: "later", notifyThreadId: "old", timeoutMs: 5000 });
      const retry = await service.beginWatchRebind("old");
      const result = await retry.apply("new", ids);
      retry.release();
      expect(result.reboundWatches.map(({ id }) => id).sort()).toEqual(["first", "second"]);
      expect(result.watchRebindFailures).toMatchObject([
        {
          id: "consumed",
          provider: "thread-watch",
          code: "OUTCOME_UNKNOWN",
          message: expect.stringMatching(/could not verify/i),
        },
      ]);
      expect((await service.watches()).watches.filter((w) => w.threadId === "later")).toMatchObject(
        [{ notifyThreadId: "old" }],
      );
      await vi.advanceTimersByTimeAsync(100);
      expect(store.records.has("consumed")).toBe(false);
      expect(api.send.mock.calls.map(([input]) => input.threadId)).toEqual(["new"]);
    } finally {
      service.close();
    }
  });

  it("stops a recovered watch move when the chain changes before publication", async () => {
    const backing = memoryStore([record("first"), record("second"), record("third")]);
    let current = true;
    const service = new DelegationWatchService(runtime(), {
      store: {
        ...backing,
        async save(record, beforePublish) {
          if (record.id === "second" && record.notifyThreadId === "new") current = false;
          beforePublish?.();
          await backing.save(record);
        },
      },
    });
    try {
      const hold = await service.beginWatchRebind("old");
      await expect(
        hold.apply("new", hold.watchIds, () => {
          if (!current) throw new Error("chain changed");
        }),
      ).rejects.toThrow("chain changed");
      expect([...backing.records.values()].map((record) => record.notifyThreadId)).toEqual([
        "new",
        "old",
        "old",
      ]);
      hold.release();
    } finally {
      service.close();
    }
  });

  it("migrates a notification while the pre-send checkpoint is pending", async () => {
    const store = memoryStore([pending("child", { turnId: "child-turn" })]);
    const api = runtime();
    const service = new DelegationWatchService(api, { store, pollIntervalMs: 100 });
    const gate = Promise.withResolvers<void>();
    try {
      await service.watches();
      store.save.mockImplementationOnce(async () => gate.promise);
      await vi.advanceTimersByTimeAsync(100);
      expect(api.send).not.toHaveBeenCalled();
      const hold = await service.beginWatchRebind("old");
      await expect(service.beginWatchRebind("old")).rejects.toMatchObject({
        code: "THREAD_BUSY",
        message: expect.stringMatching(/busy/i),
      });
      gate.resolve();
      await vi.advanceTimersByTimeAsync(100);
      expect(api.send).not.toHaveBeenCalled();
      await service.watch({ threadId: "late-child", notifyThreadId: "old", timeoutMs: 5000 });
      expect(hold.watchIds).toEqual(["child"]);
      expect(hold.snapshotForReturn()).toEqual({
        watchIds: [...store.records.keys()],
        inFlightWatches: [],
      });
      await expect(hold.apply("new")).resolves.toMatchObject({
        reboundWatches: [{ threadId: "child" }, { threadId: "late-child" }],
      });
      hold.release();
      await vi.advanceTimersByTimeAsync(100);
      expect(api.send.mock.calls.map(([input]) => input.threadId)).toEqual(["new"]);
      expect(service.suppressesTurnNotification("child", "child-turn", "completed")).toBe(true);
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
    const notify = vi.fn();
    const ack = Promise.withResolvers<void>();
    const send = api.send.getMockImplementation()!;
    api.send.mockImplementationOnce(async (input) => {
      await ack.promise;
      return send(input);
    });
    try {
      const hold = await service.beginWatchRebind("old");
      await vi.advanceTimersByTimeAsync(100);
      expect(service.suppressesTurnNotification("recipient", "sent", "completed", notify)).toBe(
        true,
      );
      const deadline = Date.now() + mail.watchAfterDelivery!.timeoutMs;
      store.save.mockRejectedValueOnce(new Error("receipt write failed"));
      ack.resolve();
      await vi.advanceTimersByTimeAsync(1000);
      expect(store.records.get(mail.id)).toMatchObject({
        mailDelivered: true,
        watchAfterDelivery: { deadline },
      });
      expect(notify.mock.calls).toEqual([["recipient", "sent", "completed"]]);
      expect(service.suppressesTurnNotification("recipient", "delivered", "completed")).toBe(false);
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

  it.each(["retry", "new"])(
    "rebinds a %s watch-all request made during target creation",
    async (request) => {
      const service = new DelegationWatchService(runtime());
      const input = { notifyThreadId: "old", requestId: "review", members: [{ threadId: "a" }] };
      try {
        const existing =
          request === "retry" ? await service.watchAll(watchSetRecord(input)) : undefined;
        const hold = await service.beginWatchRebind("old");
        const record = watchSetRecord(input);
        const registration = service.watchAll(record);
        const result = await hold.apply("new");
        hold.release();

        const watchSetId = existing?.watchSetId ?? record.watchSetId;
        expect((await registration).watchSetId).toBe(watchSetId);
        expect(result.reboundWatches.map((item) => item.id)).toEqual([watchSetId]);
        expect((await service.watches("old")).watchSets).toBeUndefined();
        expect((await service.watches("new")).watchSets).toMatchObject([{ watchSetId }]);
      } finally {
        service.close();
      }
    },
  );

  it.each(["watching", "pendingDelivery", "settlesDuringHandoff"])(
    "delivers one multi-member aggregate to the successor for %s",
    async (state) => {
      const api = runtime();
      const service = new DelegationWatchService(api, { pollIntervalMs: 1000 });
      const record = watchSetRecord({
        notifyThreadId: "old",
        members: [{ threadId: "a" }, { threadId: "b" }],
      });
      const { watchSetId } = record;
      try {
        await service.watchAll(record);
        const finish = async () => {
          api.completed.add("a");
          api.completed.add("b");
          service.nudge();
          await vi.advanceTimersByTimeAsync(2);
        };
        const gate = Promise.withResolvers<void>();
        const blocking = service.holdNotifications("old", () => gate.promise);
        if (state === "pendingDelivery") await finish();
        const hold = await service.beginWatchRebind("old");
        gate.resolve();
        await blocking;
        const identity = {
          provider: "thread-watch",
          kind: "watchSet",
          id: watchSetId,
          memberCount: 2,
        };
        expect(hold.items).toEqual([
          { ...identity, previousState: state === "pendingDelivery" ? state : "watching" },
        ]);
        if (state === "settlesDuringHandoff") await finish();
        const previousState = state === "watching" ? state : "pendingDelivery";
        expect(await hold.apply("new")).toEqual({
          reboundWatches: [{ ...identity, previousState, status: "rebound" }],
          watchRebindFailures: [],
          inFlightWatches: [],
        });
        expect((await service.watches("old")).watchSets).toBeUndefined();
        expect((await service.watches("new")).watchSets).toMatchObject([{ watchSetId }]);
        if (state === "watching") await finish();
        await vi.advanceTimersByTimeAsync(1000);
        expect(api.send).not.toHaveBeenCalled();
        hold.release();
        await vi.advanceTimersByTimeAsync(0);
        expect(api.send.mock.calls.map(([input]) => [input.threadId, input.message])).toEqual([
          ["new", expect.stringContaining("2/2 completed")],
        ]);
        const next = await service.beginWatchRebind("new");
        expect(next.items).toEqual([]);
        expect((await next.apply("another")).reboundWatches).toEqual([]);
        next.release();
      } finally {
        service.close();
      }
    },
  );

  it("reports a set already sending and preserves its receiver", async () => {
    const api = runtime(),
      ack = Promise.withResolvers<void>();
    const service = new DelegationWatchService(api, { pollIntervalMs: 100 });
    const send = api.send.getMockImplementation()!;
    api.send.mockImplementationOnce(async (input) => {
      await ack.promise;
      return send(input);
    });
    try {
      const { watchSetId } = await service.watchAll(
        watchSetRecord({ notifyThreadId: "old", members: [{ threadId: "a" }] }),
      );
      api.completed.add("a");
      await vi.advanceTimersByTimeAsync(101);
      expect(api.send.mock.calls.map(([q]) => q.threadId)).toEqual(["old"]);
      const hold = await service.beginWatchRebind("old");
      expect(hold.items).toEqual([]);
      expect(await hold.apply("new")).toEqual({
        reboundWatches: [],
        watchRebindFailures: [],
        inFlightWatches: [
          {
            provider: "thread-watch",
            kind: "watchSet",
            id: watchSetId,
            memberCount: 1,
            reason: expect.any(String),
          },
        ],
      });
      hold.release();
      ack.resolve();
      await vi.advanceTimersByTimeAsync(101);
      expect(
        await service.getWatchSetSnapshot({ watchSetId, notifyThreadId: "old" }),
      ).toMatchObject({ deliveryState: "delivered" });
    } finally {
      ack.resolve();
      service.close();
    }
  });

  it("finishes an overlapping registration before rebind and retains its owner on shutdown before publish", async () => {
    const registered = Promise.withResolvers<void>(),
      publishRegistration = Promise.withResolvers<void>();
    const closing = Promise.withResolvers<void>(),
      publishRebind = Promise.withResolvers<void>();
    let savedOwner: string | undefined;
    const service = new DelegationWatchService(runtime(), {
      setStore: {
        adopt: async () => [],
        remove: async () => {},
        save: async (record, beforePublish) => {
          if (!savedOwner) {
            registered.resolve();
            await publishRegistration.promise;
          } else if (record.notifyThreadId === "final") {
            closing.resolve();
            await publishRebind.promise;
          }
          beforePublish?.();
          savedOwner = record.notifyThreadId;
        },
      },
    });
    try {
      const record = watchSetRecord({ notifyThreadId: "old", members: [{ threadId: "a" }] });
      const registration = service.watchAll(record);
      await registered.promise;
      const hold = await service.beginWatchRebind("old");
      const applying = hold.apply("new");
      publishRegistration.resolve();
      await registration;
      expect((await applying).reboundWatches.map((w) => w.id)).toEqual([record.watchSetId]);
      hold.release();
      const next = await service.beginWatchRebind("new");
      const aborted = next.apply("final");
      await closing.promise;
      service.close();
      publishRebind.resolve();
      expect((await aborted).watchRebindFailures).toMatchObject([
        { id: record.watchSetId, message: "Host Runtime is closing" },
      ]);
      expect(savedOwner).toBe("new");
      expect(
        await service.getWatchSetSnapshot({ notifyThreadId: "new", watchSetId: record.watchSetId }),
      ).toMatchObject({ notifyThreadId: "new" });
      next.release();
    } finally {
      publishRegistration.resolve();
      publishRebind.resolve();
      service.close();
    }
  });

  it("leaves an aggregate that expires during target creation at the source", async () => {
    const record = watchSetRecord({ notifyThreadId: "old", members: [{ threadId: "a" }] });
    const deadline = Date.now() + 1000;
    const service = new DelegationWatchService(runtime(), {
      setStore: {
        adopt: async () => [
          {
            ...record,
            deliveryState: "pendingDelivery",
            reason: "watchTimedOut",
            deliveryDeadline: deadline,
          },
        ],
        save: async () => {},
        remove: async () => {},
      },
    });
    try {
      const hold = await service.beginWatchRebind("old");
      expect(hold.items).toMatchObject([{ id: record.watchSetId }]);
      vi.setSystemTime(deadline);
      expect(await hold.apply("new")).toEqual({
        reboundWatches: [],
        inFlightWatches: [],
        watchRebindFailures: [],
      });
      expect(
        await service.getWatchSetSnapshot({ notifyThreadId: "old", watchSetId: record.watchSetId }),
      ).toMatchObject({ notifyThreadId: "old" });
      hold.release();
    } finally {
      service.close();
    }
  });

  it("restores each set with its committed owner after a partial rebind", async () => {
    const api = runtime(),
      store = memoryStore([record("single")]);
    const directory = await mkdtemp(path.join(os.tmpdir(), "watch-set-rebind-"));
    const files = new FileDelegationWatchSetStore(directory);
    const first = watchSetRecord({ notifyThreadId: "old", members: [{ threadId: "a" }] });
    const second = watchSetRecord({ notifyThreadId: "old", members: [{ threadId: "b" }] });
    const setStore = {
      adopt: () => files.adopt(),
      save: async (r: PersistedWatchSet, beforePublish?: () => void) => {
        if (r.watchSetId === first.watchSetId && r.notifyThreadId === "new")
          throw new Error("disk full");
        await files.save(r, beforePublish);
      },
      remove: (id: string) => files.remove(id),
    };
    const diagnose = vi.fn();
    let service = new DelegationWatchService(api, { store, setStore, diagnose });
    try {
      await service.watchAll(first);
      await service.watchAll(second);
      const hold = await service.beginWatchRebind("old");
      const result = await hold.apply("new");
      expect(diagnose).toHaveBeenCalledWith(expect.objectContaining({ message: "disk full" }));
      expect(result.watchRebindFailures).toEqual([
        {
          provider: "thread-watch",
          kind: "watchSet",
          id: first.watchSetId,
          memberCount: 1,
          message: "disk full",
        },
      ]);
      expect(result.reboundWatches.map((r) => r.id)).toEqual(["single", second.watchSetId]);
      expect([...store.records.keys()]).toEqual(["single"]);
      hold.release();
      service.close();
      for (const { watchSetId } of [first, second]) {
        const file = path.join(directory, watchSetId + ".json");
        const saved = JSON.parse(await readFile(file, "utf8"));
        saved.owner.boot = 1;
        await writeFile(file, JSON.stringify(saved));
      }
      service = new DelegationWatchService(api, {
        store,
        setStore: new FileDelegationWatchSetStore(directory),
      });
      for (const [owner, set] of [
        ["old", first],
        ["new", second],
      ] as const) {
        expect((await service.watches(owner)).watchSets).toMatchObject([
          { watchSetId: set.watchSetId, notifyThreadId: owner },
        ]);
      }
      const lookup = { watchSetId: second.watchSetId, notifyThreadId: "old" };
      await expect(service.getWatchSetSnapshot(lookup)).rejects.toMatchObject({
        code: "FORBIDDEN",
      });
      await expect(service.unwatchAll(lookup)).rejects.toMatchObject({ code: "FORBIDDEN" });
      expect(await service.unwatchAll({ ...lookup, notifyThreadId: "new" })).toMatchObject({
        removed: true,
      });
    } finally {
      service.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("rebinds a watch-all set paused in pre-send persistence instead of treating it as inFlight", async () => {
    const api = runtime();
    const records = new Map<string, PersistedWatchSet>();
    const savedStatesForNew: string[] = [];
    const preSendStarted = Promise.withResolvers<void>();
    const releasePreSend = Promise.withResolvers<void>();
    let pausedOnce = false;
    const setStore = {
      adopt: async () => [],
      save: async (r: PersistedWatchSet, beforePublish?: () => void) => {
        if (!pausedOnce && r.deliveryState === "inFlight") {
          pausedOnce = true;
          preSendStarted.resolve();
          await releasePreSend.promise;
        }
        beforePublish?.();
        if (r.notifyThreadId === "new") savedStatesForNew.push(r.deliveryState);
        records.set(r.watchSetId, structuredClone(r));
      },
      remove: async (id: string) => {
        records.delete(id);
      },
    };
    const service = new DelegationWatchService(api, { setStore, pollIntervalMs: 100 });
    const notify = vi.fn();
    const send = api.send.getMockImplementation()!;
    api.send.mockImplementationOnce(async (input) => {
      const result = await send(input);
      service.suppressesTurnNotification(input.threadId, result.turnId, "completed", notify);
      return result;
    });
    const set = watchSetRecord({ notifyThreadId: "old", members: [{ threadId: "a" }] });
    try {
      await service.watchAll(set);
      api.completed.add("a");
      service.nudge();
      await vi.advanceTimersByTimeAsync(2);
      await preSendStarted.promise;
      expect(service.suppressesTurnNotification("old", "previous", "completed", notify)).toBe(true);

      const hold = await service.beginWatchRebind("old");
      expect(hold.items).toMatchObject([
        { id: set.watchSetId, kind: "watchSet", previousState: "pendingDelivery" },
      ]);
      const applying = hold.apply("new");
      releasePreSend.resolve();
      const result = await applying;
      expect(result).toMatchObject({
        reboundWatches: [
          {
            id: set.watchSetId,
            kind: "watchSet",
            previousState: "pendingDelivery",
            status: "rebound",
          },
        ],
        inFlightWatches: [],
        watchRebindFailures: [],
      });
      expect(records.get(set.watchSetId)).toMatchObject({
        notifyThreadId: "new",
        deliveryState: "pendingDelivery",
      });
      expect(new Set(savedStatesForNew)).toEqual(new Set(["pendingDelivery"]));
      expect(api.send).not.toHaveBeenCalled();

      hold.release();
      await vi.advanceTimersByTimeAsync(0);
      expect(api.send).toHaveBeenCalledTimes(1);
      expect(api.send.mock.calls[0]?.[0]).toMatchObject({ threadId: "new" });
      expect(notify.mock.calls).toEqual([["new", "sent", "completed"]]);
    } finally {
      releasePreSend.resolve();
      service.close();
    }
  });

  it.each(["before", "after"] as const)(
    "retains the committed watch-all owner when the delivery window ends %s publication",
    async (when) => {
      const api = runtime();
      const records = new Map<string, PersistedWatchSet>();
      const saveStarted = Promise.withResolvers<void>();
      const releaseSave = Promise.withResolvers<void>();
      const setStore = {
        adopt: async () => [],
        save: async (r: PersistedWatchSet, beforePublish?: () => void) => {
          async function pause() {
            saveStarted.resolve();
            await releaseSave.promise;
          }
          if (r.notifyThreadId === "new" && when === "before") await pause();
          beforePublish?.();
          records.set(r.watchSetId, structuredClone(r));
          if (r.notifyThreadId === "new" && when === "after") await pause();
        },
        remove: async (id: string) => {
          records.delete(id);
        },
      };
      const service = new DelegationWatchService(api, { setStore, pollIntervalMs: 100 });
      const set = watchSetRecord({ notifyThreadId: "old", members: [{ threadId: "a" }] });
      try {
        await service.watchAll(set);
        const gate = Promise.withResolvers<void>();
        const blocking = service.holdNotifications("old", () => gate.promise);
        api.completed.add("a");
        service.nudge();
        await vi.advanceTimersByTimeAsync(2);

        const hold = await service.beginWatchRebind("old");
        gate.resolve();
        await blocking;
        const applying = hold.apply("new");
        await saveStarted.promise;

        const deadline = records.get(set.watchSetId)?.deliveryDeadline;
        expect(deadline).toBeDefined();
        vi.setSystemTime(deadline!);
        releaseSave.resolve();
        const result = await applying;
        expect(result.inFlightWatches).toEqual([]);
        expect(result.watchRebindFailures).toEqual([]);
        expect(result.reboundWatches.map(({ id }) => id)).toEqual(
          when === "after" ? [set.watchSetId] : [],
        );
        const owner = when === "after" ? "new" : "old";
        expect(records.get(set.watchSetId)?.notifyThreadId).toBe(owner);
        expect(
          await service.getWatchSetSnapshot({ notifyThreadId: owner, watchSetId: set.watchSetId }),
        ).toMatchObject({ notifyThreadId: owner });
        await expect(
          service.getWatchSetSnapshot({
            notifyThreadId: when === "after" ? "old" : "new",
            watchSetId: set.watchSetId,
          }),
        ).rejects.toMatchObject({ code: "FORBIDDEN" });
        hold.release();
      } finally {
        releaseSave.resolve();
        service.close();
      }
    },
  );
});
