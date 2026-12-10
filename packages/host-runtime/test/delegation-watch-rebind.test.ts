import { spawn } from "node:child_process";
import { once } from "node:events";
import fs, { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { DatabaseSync } from "node:sqlite";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseThreadWatchNotice } from "@codexhost/shared-contracts";
import type { DelegationThreadSnapshot, ThreadSendInput } from "../src/delegation-types.js";
import { DelegationControlRegistry } from "../src/delegation-control-registry.js";
import { DelegationWatchService } from "../src/delegation-watch.js";
import { FileDelegationWatchStore, type PersistedWatch } from "../src/delegation-watch-store.js";
import { WatchRebindCoordinator } from "../src/watch-rebind.js";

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

  it.each([517, 6])("cancels adoption lock contention with SQLite code %i", async (errcode) => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "watch-lock-"));
    const coord = new WatchRebindCoordinator(directory);
    const waiting = Promise.withResolvers<void>();
    const restore = vi.fn(async () => {});
    const busy = vi.spyOn(DatabaseSync.prototype, "exec").mockImplementation(() => {
      waiting.resolve();
      throw Object.assign(new Error("locked"), { errcode });
    });
    try {
      const outcome = coord.restoreUnderLock(restore).catch((error: Error) => error);
      await waiting.promise;
      coord.close();
      await expect(outcome).resolves.toMatchObject({ name: "AbortError" });
      busy.mockRestore();
      const next = new WatchRebindCoordinator(directory);
      await next.restoreUnderLock(async () => {});
      expect(restore).not.toHaveBeenCalled();
      next.close();
    } finally {
      busy.mockRestore();
      coord.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("retains a committed intent when temporary file removal is unavailable", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "watch-rename-"));
    const coord = new WatchRebindCoordinator(directory);
    const fault = vi.spyOn(fs, "rm").mockRejectedValue(new Error("temporary file cleanup failed"));
    syncBuiltinESMExports();
    try {
      const transaction = await coord.begin("old");
      expect((await coord.read(transaction.handoffId))?.phase).toBe("preparing");
      await transaction.close();
      expect((await coord.read(transaction.handoffId))?.phase).toBe("aborted");
    } finally {
      fault.mockRestore();
      syncBuiltinESMExports();
      coord.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("retries startup reads and holds only possible members of an unreadable intent", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "watch-unreadable-"));
    const intents = path.join(directory, "handoff-intents");
    const file = path.join(intents, "d37c968e-3e17-47b1-885a-78b10e436996.json");
    await mkdir(intents);
    await writeFile(file, "{");
    const api = runtime();
    const store = memoryStore([pending("inherited")]);
    vi.spyOn(store, "adopt").mockRejectedValueOnce(new Error("volume unavailable"));
    const diagnose = vi.fn();
    const coord = new WatchRebindCoordinator(directory, { diagnose });
    const service = new DelegationWatchService(api, {
      store,
      diagnose,
      pollIntervalMs: 100,
      recoverRebind: () => coord.recover(),
    });
    coord.register(service);
    try {
      await service.ready();
      await service.watch({ threadId: "fresh", notifyThreadId: "other", timeoutMs: 60000 });
      api.completed.add("fresh");
      await vi.advanceTimersByTimeAsync(5100);
      await vi.waitFor(() =>
        expect(diagnose.mock.calls.map(([reason]) => String(reason)).join(" ")).toContain(
          path.basename(file, ".json"),
        ),
      );
      expect(api.send.mock.calls.map(([input]) => input.threadId)).toEqual(["other"]);
      await service.watch({ threadId: "fresh2", notifyThreadId: "other", timeoutMs: 60000 });
      api.completed.add("fresh2");
      await vi.advanceTimersByTimeAsync(200);
      expect(api.send.mock.calls.map(([input]) => input.threadId)).toEqual(["other", "other"]);
      await rm(file);
      await vi.advanceTimersByTimeAsync(5100);
      await vi.waitFor(async () => {
        await vi.advanceTimersByTimeAsync(100);
        expect(api.send.mock.calls.map(([input]) => input.threadId)).toEqual([
          "other",
          "other",
          "old",
        ]);
      });
    } finally {
      coord.close();
      service.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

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
    const coord = new WatchRebindCoordinator();
    coord.register(service);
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
      await service.ready();
      const held = [
        service.holdNotifications(question.threadId, () => unblock.promise),
        service.holdNotifications(queued.threadId, () => unblock.promise, queued.hostId),
        service.holdNotifications(mail.threadId, () => unblock.promise),
      ];
      await vi.advanceTimersByTimeAsync(100);
      await sending.promise;
      const handoff = await coord.begin("old");
      expect(
        handoff.items.map(({ id, ...item }) => [id, "outcome" in item ? item.outcome : undefined]),
      ).toEqual([
        [flight.id, "completed"],
        [question.id, "needsInput"],
        [queued.id, "completed"],
        [running.id, undefined],
        [mail.id, undefined],
      ]);
      completeSend.resolve();
      await vi.advanceTimersByTimeAsync(0);
      expect(store.records.has(flight.id)).toBe(false);
      await handoff.targetCreated("new");
      const result = await handoff.apply();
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
      await handoff.close();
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

  it("keeps pending deliveries held after a checkpoint failure and resumes the original handoff", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "watch-checkpoint-"));
    const store = memoryStore([pending("a"), pending("b")]);
    const api = runtime();
    const service = new DelegationWatchService(api, { store, pollIntervalMs: 50 });
    const coordinator = new WatchRebindCoordinator(directory);
    coordinator.register(service);
    try {
      await service.ready();
      const handoff = await coordinator.begin("old");
      const journal = path.join(directory, "handoff-intents", handoff.handoffId + ".json");
      await handoff.targetCreated("new");
      store.save.mockImplementationOnce(async (record) => {
        store.records.set(record.id, structuredClone(record));
        // Make only the next atomic journal replacement fail.
        await rename(journal, journal + ".before");
        await mkdir(journal);
      });
      expect(await handoff.apply()).toMatchObject({
        reboundWatches: [{ id: "a" }],
        watchRebindFailures: [{ code: "INTENT_WRITE_FAILED" }],
      });
      await handoff.close();
      await rm(journal, { recursive: true });
      await rename(journal + ".before", journal);
      expect((await coordinator.read(handoff.handoffId))?.phase).toBe("applying");
      await vi.advanceTimersByTimeAsync(150);
      expect(api.send.mock.calls.map(([input]) => input.threadId)).not.toContain("old");
      await expect(coordinator.begin("old")).rejects.toThrow(/busy/i);
      await expect(coordinator.begin("new")).rejects.toThrow(/busy/i);
      await Promise.all([
        coordinator.resume(handoff.handoffId),
        coordinator.resume(handoff.handoffId),
      ]);
      expect(await coordinator.read(handoff.handoffId)).toMatchObject({
        phase: "completed",
        results: { reboundWatches: [{ id: "a" }, { id: "b" }], watchRebindFailures: [] },
      });
      await vi.advanceTimersByTimeAsync(100);
      expect(api.send.mock.calls.map(([input]) => input.threadId)).toEqual(["new"]);
      expect(
        parseThreadWatchNotice(api.send.mock.calls[0]![0].message)?.map((n) => n.threadId),
      ).toEqual(["a", "b"]);
      await (await coordinator.begin("old")).close();
    } finally {
      service.close();
      coordinator.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it.each(["restart", "automatic retry"])(
    "keeps a failed replay write protected until %s succeeds",
    async (recovery) => {
      const directory = await mkdtemp(path.join(os.tmpdir(), "watch-replay-write-"));
      const handoffId = "d37c968e-3e17-47b1-885a-78b10e436996";
      const intents = path.join(directory, "handoff-intents");
      await mkdir(intents);
      const item = (id: string) => ({
        id,
        threadId: id,
        provider: "thread-watch",
        kind: "watch",
        previousState: "pendingDelivery",
      });
      await writeFile(
        path.join(intents, handoffId + ".json"),
        JSON.stringify({
          formatVersion: 1,
          handoffId,
          sourceThreadId: "old",
          targetThreadId: "new",
          phase: "target_created",
          items: [item("consumed"), item("pending")],
          results: { reboundWatches: [], inFlightWatches: [], watchRebindFailures: [] },
        }),
      );
      const store = memoryStore([pending("pending")]);
      const api = runtime();
      const restart = () => {
        const coordinator = new WatchRebindCoordinator(directory);
        const service = new DelegationWatchService(api, {
          store,
          pollIntervalMs: 50,
          recoverRebind: () => coordinator.recover(),
        });
        coordinator.register(service);
        return { coordinator, service };
      };
      store.save.mockRejectedValueOnce(new Error("watch volume unavailable"));
      let host = restart();
      try {
        await host.service.ready();
        expect(await host.coordinator.read(handoffId)).toMatchObject({
          phase: "applying",
          results: {
            watchRebindFailures: [
              { id: "consumed" },
              { id: "pending", code: "WATCH_REBIND_RETRYABLE" },
            ],
          },
        });
        await vi.advanceTimersByTimeAsync(150);
        expect(api.send).not.toHaveBeenCalled();
        expect(store.records.get("pending")?.notifyThreadId).toBe("old");
        if (recovery === "restart") {
          host.service.close();
          host.coordinator.close();
          host = restart();
          await host.service.ready();
        } else {
          await vi.advanceTimersByTimeAsync(5_000);
          await vi.waitFor(async () => {
            expect((await host.coordinator.read(handoffId))?.phase).toBe("completed");
          });
        }
        expect(await host.coordinator.read(handoffId)).toMatchObject({
          phase: "completed",
          results: {
            reboundWatches: [{ id: "pending", status: "rebound" }],
            watchRebindFailures: [{ id: "consumed" }],
          },
        });
        await vi.advanceTimersByTimeAsync(150);
        expect(api.send.mock.calls.map(([input]) => input.threadId)).toEqual(["new"]);
        expect(store.records.size).toBe(0);
      } finally {
        host.service.close();
        host.coordinator.close();
        await rm(directory, { recursive: true, force: true });
      }
    },
  );

  it("stops an in-flight retry before shutdown can turn the second pending delivery into a conflict", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "watch-retry-close-"));
    const store = { ...memoryStore([pending("a"), pending("b")]), directory };
    const registry = new DelegationControlRegistry({ watchStore: store });
    const saving = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const api = runtime();
    const recovery = new WatchRebindCoordinator(directory);
    vi.spyOn(registry, "read").mockImplementation((input) => api.read(input));
    let service: DelegationWatchService | undefined;
    try {
      const handoff = await registry.beginWatchRebind("old");
      await handoff.targetCreated("new");
      store.save
        .mockRejectedValueOnce(new Error("offline"))
        .mockRejectedValueOnce(new Error("offline"));
      expect((await handoff.apply()).watchRebindFailures).toHaveLength(2);
      await handoff.close();
      const save = store.save.getMockImplementation()!;
      store.save.mockImplementationOnce(async (record) => {
        saving.resolve();
        await finish.promise;
        await save(record);
      });
      const retry = registry.resumeWatchRebind(handoff.handoffId);
      await saving.promise;
      registry.close();
      finish.resolve();
      await retry;
      expect(await registry.readWatchRebind(handoff.handoffId)).toMatchObject({
        phase: "applying",
      });
      expect(store.records.get("b")?.notifyThreadId).toBe("old");
      service = new DelegationWatchService(api, {
        store,
        pollIntervalMs: 50,
        recoverRebind: () => recovery.recover(),
      });
      recovery.register(service);
      await service.ready();
      expect(await recovery.read(handoff.handoffId)).toMatchObject({
        phase: "completed",
        results: { watchRebindFailures: [] },
      });
      await vi.advanceTimersByTimeAsync(100);
      expect(api.send.mock.calls.map(([input]) => input.threadId)).toEqual(["new"]);
      expect(
        parseThreadWatchNotice(api.send.mock.calls[0]![0].message)?.map((n) => n.threadId),
      ).toEqual(["a", "b"]);
    } finally {
      finish.resolve();
      registry.close();
      recovery.close();
      service?.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("delivers unrelated notifications while a sent mailbox waits for rebind, then fulfills its watch after restart", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "mailbox-rebind-"));
    const mail = mailbox("mail", "recipient", true);
    const store = memoryStore([mail, record("other-child", { notifyThreadId: "other-lead" })]);
    const save = store.save.getMockImplementation()!;
    let diskFault = true;
    store.save.mockImplementation(async (record) => {
      if (
        diskFault &&
        record.id === mail.id &&
        (record.watchAfterDelivery?.notifyThreadId === "new" || record.notifyThreadId === "new")
      )
        throw new Error("rebind write unavailable");
      await save(record);
    });
    const api = runtime();
    const start = () => {
      const coord = new WatchRebindCoordinator(directory);
      const service = new DelegationWatchService(api, {
        store,
        pollIntervalMs: 50,
        restoreUnderLock: (restore) => coord.restoreUnderLock(restore),
        recoverRebind: () => coord.recover(),
      });
      coord.register(service);
      return { coord, service };
    };
    let host = start();
    try {
      await host.service.ready();
      const handoff = await host.coord.begin("old");
      await handoff.targetCreated("new");
      expect((await handoff.apply()).watchRebindFailures).toHaveLength(1);
      await handoff.close();
      await vi.advanceTimersByTimeAsync(50);
      const recipients = () => api.send.mock.calls.map(([input]) => input.threadId);
      expect(recipients()).toEqual(["recipient"]);
      api.completed.add("other-child");
      await vi.advanceTimersByTimeAsync(150);
      expect(recipients()).toEqual(["recipient", "other-lead"]);
      host.coord.close();
      host.service.close();
      host = start();
      await host.service.ready();
      await vi.advanceTimersByTimeAsync(100);
      expect(recipients()).toEqual(["recipient", "other-lead"]);
      diskFault = false;
      await host.coord.resume(handoff.handoffId);
      api.completed.add("recipient");
      await vi.advanceTimersByTimeAsync(200);
      expect(recipients()).toEqual(["recipient", "other-lead", "new"]);
      expect(parseThreadWatchNotice(api.send.mock.calls.at(-1)![0].message)).toMatchObject([
        { threadId: "recipient" },
      ]);
      expect(store.records.size).toBe(0);
    } finally {
      host.coord.close();
      host.service.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("holds a sent mailbox's promised watch through a failed write and a retry", async () => {
    const mail = mailbox("message", "recipient", true);
    const store = memoryStore([mail]);
    const api = runtime();
    const service = new DelegationWatchService(api, { store, pollIntervalMs: 100 });
    const sent = Promise.withResolvers<void>();
    const send = api.send.getMockImplementation()!;
    api.send.mockImplementationOnce(async (input) => {
      await sent.promise;
      return send(input);
    });
    try {
      await service.ready();
      await vi.advanceTimersByTimeAsync(100);
      expect(api.send.mock.calls.map(([input]) => input.threadId)).toEqual(["recipient"]);
      const [item] = service.snapshotForSource("old");
      expect(item).toMatchObject({ id: mail.id, kind: "watchAfterDelivery" });
      const deadline = Date.now() + mail.watchAfterDelivery!.timeoutMs;
      store.save.mockRejectedValueOnce(new Error("receipt checkpoint unavailable"));
      sent.resolve();
      await vi.advanceTimersByTimeAsync(0);
      expect(store.records.get(mail.id)?.mailDelivered).toBeUndefined();
      await vi.advanceTimersByTimeAsync(100);
      expect(api.send.mock.calls.map(([input]) => input.threadId)).toEqual(["recipient"]);
      store.save.mockRejectedValueOnce(new Error("disk full"));
      await expect(service.applyItem(item!, "old", "new", "handoff")).rejects.toThrow("disk full");
      expect(store.records.get(mail.id)).toEqual({
        ...mail,
        mailDelivered: true,
        watchAfterDelivery: { ...mail.watchAfterDelivery, deadline },
      });
      await vi.advanceTimersByTimeAsync(1000);
      await expect(service.applyItem(item!, "old", "new", "handoff")).resolves.toBe("rebound");
      service.releaseSource("old");
      await vi.advanceTimersByTimeAsync(100);
      expect([...store.records.values()]).toEqual([
        expect.objectContaining({
          state: "watching",
          threadId: "recipient",
          notifyThreadId: "new",
          deadline,
        }),
      ]);
      expect(api.send).toHaveBeenCalledTimes(1);
    } finally {
      sent.resolve();
      service.close();
    }
  });

  it("migrates a notification while the pre-send checkpoint is pending", async () => {
    const store = memoryStore([pending("child")]);
    const api = runtime();
    const service = new DelegationWatchService(api, { store, pollIntervalMs: 100 });
    const gate = Promise.withResolvers<void>();
    try {
      await service.ready();
      store.save.mockImplementationOnce(async () => gate.promise);
      await vi.advanceTimersByTimeAsync(100);
      expect(api.send).not.toHaveBeenCalled();
      const [item] = service.snapshotForSource("old", "first");
      expect(item?.inFlight).toBeUndefined();
      service.snapshotForSource("old", "second");
      service.releaseSource("old", "second");
      gate.resolve();
      await vi.advanceTimersByTimeAsync(100);
      expect(api.send).not.toHaveBeenCalled();
      await expect(service.applyItem(item!, "old", "new", "handoff")).resolves.toBe("rebound");
      service.releaseSource("old", "first");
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
    api.read.mockImplementationOnce(async (input) => {
      await releaseRead.promise;
      return read(input);
    });
    const service = new DelegationWatchService(api, { store, pollIntervalMs: 100 });
    try {
      await service.ready();
      await vi.advanceTimersByTimeAsync(100);
      expect(api.read).toHaveBeenCalledWith({ threadId: "old", view: "result" });
      const [item] = service.snapshotForSource("old");
      await service.applyItem(item!, "old", "new", "handoff");
      service.releaseSource("old");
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
      await service.ready();
      const held = service.holdNotifications("waiting", () => unblock.promise);
      await vi.advanceTimersByTimeAsync(150);
      expect(store.records.get("waiting")?.state).toBe("pendingDelivery");
      expect(service.snapshotForSource("old")).toEqual([
        {
          id: "sending",
          provider: "thread-watch",
          kind: "watch",
          threadId: "sending",
          previousState: "pendingDelivery",
          outcome: "completed",
          inFlight: true,
        },
      ]);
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
        await service.ready();
        const [item] = service.snapshotForSource("old");
        const save = store.save.getMockImplementation()!;
        store.save.mockImplementationOnce(async (r) => {
          saving.resolve();
          await finish.promise;
          await save(r);
        });
        const applying = service.applyItem(item!, "old", "new", "handoff");
        await saving.promise;
        const removing = service.unwatch({ notifyThreadId: "old" });
        finish.resolve();
        await expect(applying).resolves.toBe("rebound");
        service.releaseSource("old");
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
      await service.ready();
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

  it("unwatches the promised watch materialized when a mailbox handoff aborts", async () => {
    const store = memoryStore([mailbox("mail", "recipient", true)]);
    const api = runtime();
    const service = new DelegationWatchService(api, { store, pollIntervalMs: 100 });
    try {
      await service.ready();
      service.snapshotForSource("old");
      await vi.advanceTimersByTimeAsync(100);
      expect(api.send.mock.calls.map(([input]) => input.threadId)).toEqual(["recipient"]);
      const removing = service.unwatch({ notifyThreadId: "old" });
      await vi.advanceTimersByTimeAsync(0);
      service.releaseSource("old");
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

  it("takes over applying only after both the source lock and the live watch owner are gone", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "watch-takeover-"));
    const processOwner = spawn(process.execPath, ["-e", "process.stdin.resume()"], {
      stdio: ["pipe", "ignore", "ignore"],
    });
    const exited = once(processOwner, "exit");
    const owner = new WatchRebindCoordinator(directory);
    const contender = new WatchRebindCoordinator(directory);
    const api = runtime();
    const store = new FileDelegationWatchStore(directory);
    let service: DelegationWatchService | undefined;
    try {
      const recordOwner = {
        pid: processOwner.pid,
        boot: Math.round(Date.now() / 1000 - os.uptime()),
      };
      await writeFile(
        path.join(directory, "child.json"),
        JSON.stringify({ formatVersion: 1, owner: recordOwner, watch: pending("child") }),
      );
      owner.register({
        providerId: "thread-watch",
        snapshotForSource: () =>
          ["child", "deleted"].map((id) => ({
            id,
            threadId: id,
            provider: "thread-watch",
            kind: "watch",
            previousState: "pendingDelivery",
          })),
        applyItem: async () => {
          throw new Error("owner is stopping");
        },
      });
      const transaction = await owner.begin("old");
      await transaction.targetCreated("new");
      await transaction.apply();
      service = new DelegationWatchService(api, {
        store,
        pollIntervalMs: 100,
        recoverRebind: () => contender.recover(),
        restoreUnderLock: (restore) => contender.restoreUnderLock(restore),
      });
      contender.register(service);
      await service.ready();
      expect((await contender.read(transaction.handoffId))?.phase).toBe("applying");
      owner.close();
      await vi.advanceTimersByTimeAsync(5000);
      await vi.waitFor(async () => {
        expect((await contender.read(transaction.handoffId))?.results.watchRebindFailures).toEqual([
          expect.objectContaining({
            id: "child",
            code: "WATCH_REBIND_RETRYABLE",
            message: expect.stringContaining("adoption"),
          }),
          expect.objectContaining({
            id: "deleted",
            message: expect.stringContaining("no longer matches"),
          }),
        ]);
      });
      expect(api.send).not.toHaveBeenCalled();
      processOwner.stdin.end();
      await exited;
      await vi.advanceTimersByTimeAsync(5100);
      await vi.waitFor(async () =>
        expect(await contender.read(transaction.handoffId)).toMatchObject({
          phase: "completed",
          results: { reboundWatches: [{ id: "child" }], watchRebindFailures: [{ id: "deleted" }] },
        }),
      );
      await vi.waitFor(async () => {
        await vi.advanceTimersByTimeAsync(100);
        expect(api.send.mock.calls.map(([input]) => input.threadId)).toEqual(["new"]);
      });
    } finally {
      processOwner.stdin.end();
      await exited;
      service?.close();
      owner.close();
      contender.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("adopts only missing replay IDs after a live record and claim owner exits during startup", async () => {
    vi.useRealTimers();
    const directory = await mkdtemp(path.join(os.tmpdir(), "codexhost-replay-"));
    const owner = spawn(process.execPath, ["-e", "process.stdin.resume()"], {
      stdio: ["pipe", "ignore", "ignore"],
    });
    const exited = once(owner, "exit");
    let service: DelegationWatchService | undefined;
    try {
      const store = new FileDelegationWatchStore(directory);
      const diskOwner = { pid: owner.pid, boot: Math.round(Date.now() / 1000 - os.uptime()) };
      for (const id of ["record", "claim", "journaled", "unrelated"]) {
        const name = id === "claim" ? `claim.json.claim-${owner.pid}.abcd` : id + ".json";
        await writeFile(
          path.join(directory, name),
          JSON.stringify({
            formatVersion: 1,
            owner: diskOwner,
            watch: id === "journaled" ? pending(id, { notifyThreadId: "new" }) : record(id),
          }),
        );
      }
      const item = (id: string) => ({
        id,
        threadId: id,
        kind: "watch",
        provider: "thread-watch",
        previousState: "watching",
      });
      const api = runtime();
      service = new DelegationWatchService(api, {
        store,
        recoverRebind: async (participant) => {
          expect(participant.snapshotForSource("old")).toEqual([]);
          owner.stdin.end();
          await exited;
          await participant.adoptForReplay!(["record", "claim", "journaled"].map(item));
          for (const id of ["record", "claim"])
            await expect(participant.applyItem(item(id), "old", "new", "handoff")).resolves.toBe(
              "rebound",
            );
        },
      });
      await service.ready();
      expect(
        (await service.watches()).watches.map((w) => [w.threadId, w.notifyThreadId]).sort(),
      ).toEqual([
        ["claim", "new"],
        ["journaled", "new"],
        ["record", "new"],
      ]);
      await service.adoptForReplay([item("unrelated")]);
      await expect(service.applyItem(item("unrelated"), "old", "new", "handoff")).rejects.toThrow(
        /unrelated/,
      );
      for (const id of ["record", "claim", "journaled", "unrelated"]) {
        const disk = JSON.parse(await readFile(path.join(directory, id + ".json"), "utf8"));
        expect(disk.owner.pid).toBe(id === "unrelated" ? owner.pid : process.pid);
        expect(disk.watch.notifyThreadId).toBe(id === "unrelated" ? "old" : "new");
      }
      service.nudge("new");
      await vi.waitFor(() => {
        const sends = api.send.mock.calls.map(([input]) => input);
        expect(sends.map((input) => input.threadId)).toEqual(["new"]);
        expect(parseThreadWatchNotice(sends[0]!.message)).toMatchObject([
          { threadId: "journaled", outcome: "completed" },
        ]);
      });
    } finally {
      service?.close();
      owner.stdin.end();
      await exited;
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("replays adopted records under the lock before clearing delivering or starting polling", async () => {
    const store = memoryStore([
      pending("flight", { delivering: true }),
      pending("applied", { notifyThreadId: "new" }),
    ]);
    const api = runtime();
    const entered = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    let locked = false;
    const service = new DelegationWatchService(api, {
      store,
      pollIntervalMs: 50,
      restoreUnderLock: async (restore) => {
        locked = true;
        try {
          await restore();
        } finally {
          locked = false;
        }
      },
      recoverRebind: async (participant) => {
        expect(locked).toBe(true);
        const snapshot = participant.snapshotForSource("old", "startup");
        expect(snapshot.map(({ id, inFlight }) => [id, inFlight])).toEqual([["flight", undefined]]);
        participant.releaseSource?.("old", "startup");
        const item = {
          id: "applied",
          threadId: "applied",
          provider: "thread-watch",
          kind: "watch",
          previousState: "pendingDelivery",
        };
        await expect(participant.applyItem(item, "old", "new", "handoff")).resolves.toBe(
          "alreadyRebound",
        );
        entered.resolve();
        await resume.promise;
      },
    });
    try {
      await entered.promise;
      service.nudge();
      await vi.advanceTimersByTimeAsync(200);
      expect(api.read).not.toHaveBeenCalled();
      expect(store.records.get("flight")?.delivering).toBe(true);
      resume.resolve();
      await service.ready();
      expect(locked).toBe(false);
      await vi.advanceTimersByTimeAsync(50);
      expect(api.send.mock.calls.map(([input]) => input.threadId)).toEqual(["old", "new"]);
    } finally {
      resume.resolve();
      service.close();
    }
  });
});
