import { parseThreadWatchNotice } from "@codexhost/shared-contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  AUTOMATIC_THREAD_DELIVERY,
  DelegationControlError,
  type DelegationPendingQuestion,
  type DelegationThreadSnapshot,
  type DelegationThreadStatus,
  type ThreadSendInput,
} from "../src/delegation-types.js";
import { DelegationWatchService } from "../src/delegation-watch.js";
import { HandoffNotices } from "../src/handoff-notices.js";
import { watchSetRecord } from "../src/delegation-watch-set.js";
import type { PersistedWatchSet } from "../src/delegation-watch-set-store.js";
import type { DelegationWatchStore, PersistedWatch } from "../src/delegation-watch-store.js";

const POLL_MS = 1_000;
const GRACE_MS = 120_000;

/** Records shared by successive Runtimes, as the file store shares a directory. */
function memoryStore(): DelegationWatchStore & { records: Map<string, PersistedWatch> } {
  const records = new Map<string, PersistedWatch>();
  return {
    records,
    adopt: async () => [...records.values()].map((record) => structuredClone(record)),
    read: async (id: string) => structuredClone(records.get(id)),
    save: async (watch) => {
      records.set(watch.id, structuredClone(watch));
    },
    remove: async (id) => {
      records.delete(id);
    },
  };
}

/** A fake Runtime whose Threads are driven by the test; `offline` models sessions not yet registered. */
function runtime(
  threads: Record<string, { status: DelegationThreadStatus; turnId?: string; title?: string }>,
  pending: Record<string, DelegationPendingQuestion[]> = {},
) {
  const sent: ThreadSendInput[] = [];
  const state = { offline: false };
  const read = vi.fn(async ({ threadId }: { threadId: string }) => {
    if (state.offline)
      throw new DelegationControlError(
        "PARENT_THREAD_AMBIGUOUS",
        "Thread is not owned by exactly one active Host Runtime session",
      );
    const thread = threads[threadId];
    if (!thread) throw new DelegationControlError("THREAD_NOT_FOUND", "Thread was not found");
    return {
      threadId,
      harnessId: "pi",
      status: thread.status,
      ...(thread.title ? { title: thread.title } : {}),
      turn: { turnId: thread.turnId ?? `turn-${threadId}`, status: thread.status },
      progress: [],
      result: { availability: "pending" },
      ...(pending[threadId] ? { pendingQuestions: pending[threadId] } : {}),
    } as DelegationThreadSnapshot;
  });
  const send = vi.fn(async (input: ThreadSendInput) => {
    sent.push(input);
    return {
      threadId: input.threadId,
      turnId: "notified-turn",
      harnessId: "codex" as const,
      status: "running" as const,
      next: { read: "read", wait: "wait" },
    };
  });
  const update = (threadId: string, patch: { status: DelegationThreadStatus; turnId?: string }) =>
    Object.assign(threads[threadId] ?? {}, patch);
  return { threads, sent, state, read, send, update };
}

function service(
  fake: ReturnType<typeof runtime>,
  store: DelegationWatchStore,
): DelegationWatchService {
  return new DelegationWatchService(fake, {
    pollIntervalMs: POLL_MS,
    restoreGraceMs: GRACE_MS,
    store,
  });
}

describe("DelegationWatchService across a Host Runtime restart", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("leaves the existing receiver in place when only a handback notice is requested", async () => {
    const store = memoryStore();
    const fake = runtime({
      child: { status: "running" },
      source: { status: "completed" },
      target: { status: "completed" },
    });
    const watches = service(fake, store);
    try {
      await watches.watch({ threadId: "child", notifyThreadId: "source", timeoutMs: 60_000 });
      await watches.handoffNotifications("source", "target");
      await watches.handoffNotifications("source", "target");
      fake.update("child", { status: "completed" });
      await vi.advanceTimersByTimeAsync(POLL_MS);
      const notice =
        "This task was handed back to [the main conversation](thread://target). If you are woken again, reply only: Handed back.";
      expect(fake.sent.map((input) => input.threadId)).toEqual(["source"]);
      expect(fake.sent[0]?.message.split(notice)).toHaveLength(2);
    } finally {
      watches.close();
    }
  });

  it("keeps idle mailbox sends private and delivers the handback notice on the next automatic wake", async () => {
    const store = memoryStore();
    const fake = runtime({
      old: { status: "completed" },
      current: { status: "completed" },
      child: { status: "running" },
    });
    const first = service(fake, store);
    await first.handoffNotifications("old", "current");
    first.close();
    const next = service(fake, store);
    try {
      expect((await next.watches()).watches).toMatchObject([
        {
          threadId: "old",
          state: "pendingDelivery",
          message: expect.stringContaining("thread://current"),
        },
      ]);
      next.nudge();
      await vi.advanceTimersByTimeAsync(7 * 60 * 60_000);
      expect(fake.sent).toEqual([]);
      await next.handoffNotifications("current", "old");
      await next.mail({ threadId: "old", message: "continue" });
      expect(fake.sent.map((m) => m.message)).toEqual(["continue"]);
      const direct = await next.mail({ threadId: "current", message: "private update" });
      expect(direct.delivery).toBe("started");
      expect(fake.sent[1]?.[AUTOMATIC_THREAD_DELIVERY]).toBeUndefined();
      expect(fake.sent[1]?.message).toBe("private update");
      await next.watch({ threadId: "child", notifyThreadId: "current", timeoutMs: 60_000 });
      fake.update("child", { status: "completed" });
      await vi.advanceTimersByTimeAsync(POLL_MS);
      expect(fake.sent[2]?.[AUTOMATIC_THREAD_DELIVERY]).toBe(true);
      expect(fake.sent[2]?.message).toContain("thread://old");
      expect(fake.sent[2]?.message).not.toContain("private update");
    } finally {
      next.close();
    }
  });

  it("retries an unsaved handback operation after restart without exposing it as pending", async () => {
    const store = memoryStore();
    const fake = runtime({ source: { status: "completed" } });
    vi.spyOn(store, "save").mockRejectedValueOnce(new Error("notice storage failed"));
    const first = service(fake, store);
    await expect(first.handoffNotifications("source", "target", "return-one")).rejects.toThrow(
      "notice storage failed",
    );
    expect((await first.watches()).watches).toEqual([]);
    first.close();
    const next = service(fake, store);
    try {
      await next.handoffNotifications("source", "target", "return-one");
      await next.handoffNotifications("source", "target", "return-one");
      expect([...store.records.values()].filter((w) => w.handoffNotice)).toHaveLength(1);
      expect((await next.watches()).watches).toMatchObject([
        { threadId: "source", message: expect.stringContaining("thread://target") },
      ]);
    } finally {
      next.close();
    }
  });

  it("leaves the current passive notice intact when a queued handback loses its chain before publication", async () => {
    const store = memoryStore();
    const fake = runtime({ source: { status: "completed" } });
    const serviceInstance = service(fake, store);
    const paused = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    let current = true;
    try {
      await serviceInstance.handoffNotifications("source", "first", "initial-return");
      const save = store.save.bind(store);
      store.save = async (record, beforePublish) => {
        if (record.id === "initial-return" && record.mailDelivered) {
          paused.resolve();
          await resume.promise;
        }
        beforePublish?.();
        await save(record);
      };
      const retry = serviceInstance.handoffNotifications(
        "source",
        "other",
        "obsolete-return",
        () => {
          if (!current) throw new Error("chain changed");
        },
      );
      await paused.promise;
      current = false;
      resume.resolve();
      await expect(retry).rejects.toThrow("chain changed");
      expect((await serviceInstance.watches()).watches).toMatchObject([
        { message: expect.stringContaining("thread://first") },
      ]);
    } finally {
      resume.resolve();
      serviceInstance.close();
    }
  });

  it.each([
    {
      name: "resumes an unsent watch-all after the handback notice checkpoint fails",
      dispatch: false,
    },
    {
      name: "sends watch-all summaries alone if the final handback dispatch checkpoint fails",
      dispatch: true,
    },
  ])("$name", async ({ dispatch }) => {
    const store = memoryStore();
    const fake = runtime({ source: { status: "completed" }, child: { status: "running" } });
    const sets = new Map<string, PersistedWatchSet>();
    const setStore = {
      adopt: async () => structuredClone([...sets.values()]),
      save: async (record: PersistedWatchSet, beforePublish?: () => void) => {
        beforePublish?.();
        sets.set(record.watchSetId, structuredClone(record));
      },
      remove: async (id: string) => {
        sets.delete(id);
      },
    };
    const options = { store, setStore, pollIntervalMs: POLL_MS };
    let watches = new DelegationWatchService(fake, options);
    try {
      const watchSet = () =>
        watches.watchAll(
          watchSetRecord({ notifyThreadId: "source", members: [{ threadId: "child" }] }),
        );
      const setsBefore = [await watchSet(), await watchSet()];
      await watches.handoffNotifications("source", "target", "set-return");
      let noticePreparationFailed = false;
      const save = store.save.bind(store);
      store.save = async (record) => {
        if (record.handoffNotice && !record.mailDelivered && !!record.delivering === dispatch) {
          noticePreparationFailed = true;
          throw new Error("notice checkpoint failed");
        }
        await save(record);
      };
      fake.update("child", { status: "completed" });
      watches.nudge("child");
      await vi.advanceTimersByTimeAsync(2 * POLL_MS);
      expect(noticePreparationFailed).toBe(true);
      if (dispatch) {
        expect(fake.sent).toHaveLength(1);
        expect(fake.sent[0]?.message).not.toContain("thread://target");
        for (const set of setsBefore)
          expect(fake.sent[0]?.message).toContain(`Watch set ${set.watchSetId}:`);
      } else expect(fake.sent).toEqual([]);
      const durableStates = setsBefore.map(({ watchSetId }) => sets.get(watchSetId)?.deliveryState);
      watches.close();
      store.save = save;
      watches = new DelegationWatchService(fake, options);
      await vi.advanceTimersByTimeAsync(2 * POLL_MS);
      expect(fake.sent).toHaveLength(1);
      if (dispatch) {
        expect(durableStates).toEqual([undefined, undefined]);
        fake.update("child", { status: "running", turnId: "new" });
        await watches.watch({ threadId: "child", notifyThreadId: "source", timeoutMs: 60_000 });
        fake.update("child", { status: "completed" });
        await vi.advanceTimersByTimeAsync(2 * POLL_MS);
        expect(fake.sent).toHaveLength(2);
      } else {
        for (const set of setsBefore)
          expect(fake.sent[0]?.message).toContain(`Watch set ${set.watchSetId}:`);
        expect(durableStates).toEqual(["pendingDelivery", "pendingDelivery"]);
      }
      expect(fake.sent.at(-1)?.message).toContain("thread://target");
    } finally {
      watches.close();
    }
  });

  it("recovers a prepared handback notice when the Host exits during batch persistence", async () => {
    const store = memoryStore();
    const fake = runtime({ source: { status: "completed" }, child: { status: "running" } });
    let watches = service(fake, store);
    const paused = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    try {
      await watches.handoffNotifications("source", "target", "interrupted-prepare");
      await watches.watch({ threadId: "child", notifyThreadId: "source", timeoutMs: 60_000 });
      const save = store.save.bind(store);
      store.save = async (record) => {
        if (record.threadId === "child" && record.delivering) {
          paused.resolve();
          await release.promise;
        }
        await save(record);
      };
      fake.update("child", { status: "completed" });
      await vi.advanceTimersByTimeAsync(POLL_MS);
      await paused.promise;
      expect(fake.sent).toEqual([]);
      const snapshot = memoryStore();
      for (const record of store.records.values()) await snapshot.save(structuredClone(record));
      watches.close();
      release.resolve();
      watches = service(fake, snapshot);
      await vi.advanceTimersByTimeAsync(2 * POLL_MS);
      expect(fake.sent.map(({ message }) => message)).toEqual([
        expect.stringContaining("thread://target"),
      ]);
    } finally {
      release.resolve();
      watches.close();
    }
  });

  it("checkpoints other handback notices while one source's receipt cannot be saved", async () => {
    const store = memoryStore();
    const fake = runtime({
      a: { status: "completed" },
      b: { status: "completed" },
      child: { status: "running" },
    });
    const watches = service(fake, store);
    const blocked = new Set(["return-a", "return-b"]);
    const save = store.save.bind(store);
    store.save = async (record) => {
      if (record.handoffNoticeReceipt && blocked.has(record.handoffNoticeReceipt))
        throw new Error("receipt file unavailable");
      await save(record);
    };
    try {
      for (const source of ["a", "b"]) {
        await watches.handoffNotifications(source, "target", `return-${source}`);
        await watches.watch({ threadId: "child", notifyThreadId: source, timeoutMs: 60_000 });
      }
      fake.update("child", { status: "completed" });
      await vi.advanceTimersByTimeAsync(POLL_MS);
      expect(fake.sent.map((s) => s.threadId).sort()).toEqual(["a", "b"]);
      expect(store.records.get("return-a")?.mailDelivered).toBe(true);
      expect(store.records.get("return-b")?.mailDelivered).toBe(true);
      blocked.delete("return-b");
      await vi.advanceTimersByTimeAsync(POLL_MS);
      expect(store.records.has("return-b")).toBe(false);
      expect([...store.records.values()].some((r) => r.handoffNoticeReceipt === "return-b")).toBe(
        true,
      );
      expect(store.records.has("return-a")).toBe(true);
      blocked.clear();
      await vi.advanceTimersByTimeAsync(POLL_MS);
      expect(store.records.has("return-a")).toBe(false);
      expect(fake.sent).toHaveLength(2);
    } finally {
      watches.close();
    }
  });

  it.each(["split owners", "single-owner store without point reads"])(
    "recovers a rejected notice without replaying a later unacknowledged send (%s)",
    async (owners) => {
      const store = memoryStore();
      if (owners !== "split owners") delete store.read;
      const operation = "rejected-return";
      const first = runtime({ source: { status: "completed" }, child: { status: "running" } });
      let refused = false;
      let blockReset = true;
      const save = store.save.bind(store);
      store.save = async (record) => {
        if (refused && blockReset && record.id === operation && !record.delivering)
          throw new Error("notice reset failed");
        await save(record);
      };
      let watches = service(first, store);
      const releaseSend = Promise.withResolvers<void>();
      try {
        await watches.handoffNotifications("source", "target", operation);
        await watches.watch({ threadId: "child", notifyThreadId: "source", timeoutMs: 60_000 });
        first.send.mockImplementationOnce(async () => {
          refused = true;
          throw new DelegationControlError("THREAD_BUSY", "not started");
        });
        first.update("child", { status: "completed" });
        await vi.advanceTimersByTimeAsync(POLL_MS);
        expect(refused).toBe(true);
        expect(store.records.get(operation)?.delivering).toBe(true);
        watches.close();

        blockReset = false;
        const adopt = store.adopt.bind(store);
        const retrySnapshot = (await adopt()).find((r) => r.handoffNoticeRetry === operation)!;
        if (owners === "split owners") {
          const markerOwner = service(runtime({}), {
            ...store,
            adopt: async () => [structuredClone(retrySnapshot)],
          });
          expect((await markerOwner.watches()).watches).toEqual([]);
          markerOwner.close();
          store.adopt = async () => (await adopt()).filter((r) => !r.handoffNoticeRetry);
        }
        const second = runtime({ source: { status: "completed" }, child: { status: "completed" } });
        const accept = second.send.getMockImplementation()!;
        let allowCleanup = false;
        const remove = store.remove.bind(store);
        store.remove = async (id) => {
          if (!allowCleanup && store.records.get(id)?.handoffNoticeRetry === operation)
            throw new Error("retry marker still locked");
          await remove(id);
        };
        watches = service(second, store);
        await vi.advanceTimersByTimeAsync(2 * POLL_MS);
        expect(second.sent).toHaveLength(1);
        expect(second.sent[0]?.message).toContain("thread://child");
        expect(second.sent[0]?.message).not.toContain("thread://target");
        allowCleanup = true;
        await vi.advanceTimersByTimeAsync(2 * POLL_MS);
        expect(second.sent).toHaveLength(1);
        second.update("child", { status: "running", turnId: "next" });
        await watches.watch({ threadId: "child", notifyThreadId: "source", timeoutMs: 60_000 });
        second.send.mockImplementationOnce(async (input) => {
          await releaseSend.promise;
          return accept(input);
        });
        second.update("child", { status: "completed" });
        await vi.advanceTimersByTimeAsync(2 * POLL_MS);
        expect(second.send.mock.calls.at(-1)?.[0].message).toContain("thread://target");
        // The owner accepted this new attempt but has not yet acknowledged its Turn.
        expect(store.records.get(operation)?.delivering).toBe(true);
        watches.close();

        // The marker-only owner saw this older file before the payload owner cleared it.
        if (owners === "split owners")
          store.adopt = async () => [...(await adopt()), structuredClone(retrySnapshot)];
        const third = runtime({ source: { status: "completed" }, child: { status: "completed" } });
        watches = service(third, store);
        await vi.advanceTimersByTimeAsync(2 * POLL_MS);
        expect(third.sent).toHaveLength(1);
        expect(third.sent[0]?.message).not.toContain("thread://target");
        expect((await watches.watches()).watches).toMatchObject([
          { state: "undeliverable", reason: expect.stringMatching(/unknown/i) },
        ]);
      } finally {
        watches.close();
        releaseSend.resolve();
      }
    },
  );

  it.each([false, true])(
    "retries cleanup of a retired notice's rejection marker after restart (history trimmed: %s)",
    async (trimHistory) => {
      const store = memoryStore();
      const notices = new HandoffNotices(store, () => {});
      const op = "finished-after-refusal";
      await notices.register("source", "target", op);
      const note = notices.active.get("source")!;
      await notices.dispatch(note, () => true);
      const save = store.save.bind(store);
      store.save = async (record) => {
        if (record.id === op && !record.delivering) throw new Error("notice file locked");
        await save(record);
      };
      await notices.rejected(note);
      const marker = [...store.records.values()].find((r) => r.handoffNoticeRetry === op)!;
      store.save = save;
      const remove = store.remove.bind(store);
      let locked = true;
      store.remove = async (id) => {
        if (id === marker.id && locked) throw new Error("retry marker locked");
        await remove(id);
      };
      // The terminal payload and receipt survive the failure to remove their older refusal marker.
      await notices.settle(note, "Terminal delivery outcome");
      expect(store.records.get(op)?.state).toBe("undeliverable");
      expect([...store.records.values()].some((r) => r.handoffNoticeReceipt === op)).toBe(true);
      expect(store.records.has(marker.id)).toBe(true);
      const children = Array.from({ length: trimHistory ? 50 : 0 }, (_, i) => `history-${i}`);
      const fake = runtime({
        source: { status: "completed" },
        ...Object.fromEntries(children.map((id) => [id, { status: "running" }])),
      });
      let watches = service(fake, store);
      try {
        if (trimHistory) {
          for (const id of children)
            await watches.watch({ threadId: id, notifyThreadId: "source", timeoutMs: 60_000 });
          fake.send.mockRejectedValue(new Error("Acknowledgement lost"));
          for (const id of children) fake.update(id, { status: "completed" });
          watches.nudge();
          await vi.advanceTimersByTimeAsync(1);
          const recent = (await watches.watches()).watches;
          expect(recent.map((w) => w.threadId).sort()).toEqual([...children].sort());
          expect(recent.every((w) => w.state === "undeliverable")).toBe(true);
          watches.close();
          watches = service(fake, store);
        }
        await vi.advanceTimersByTimeAsync(POLL_MS);
        if (trimHistory) {
          expect(store.records.get(op)).toMatchObject({
            state: "undeliverable",
            handoffNotice: true,
          });
          expect(store.records.get(op)).not.toHaveProperty("message");
          expect((await watches.watches()).watches).toHaveLength(50);
        }
        locked = false;
        await vi.advanceTimersByTimeAsync(2 * POLL_MS);
        expect(store.records.has(marker.id)).toBe(false);
        if (trimHistory) {
          expect(store.records.has(op)).toBe(false);
          expect((await watches.watches()).watches.map((w) => w.threadId).sort()).toEqual(
            [...children].sort(),
          );
          expect(
            fake.send.mock.calls.every(([input]) => !input.message.includes("thread://target")),
          ).toBe(true);
        } else expect(store.records.get(op)?.state).toBe("undeliverable");
        expect(fake.sent).toEqual([]);
      } finally {
        watches.close();
      }
    },
  );

  it("uses a terminal receipt held by another Runtime when a handback is restored or registered again", async () => {
    const store = memoryStore();
    const operation = "finished-return";
    const fake = runtime({ source: { status: "completed" }, child: { status: "running" } });
    let watches = service(fake, store);
    try {
      await watches.handoffNotifications("source", "target", operation);
      const oldPayload = structuredClone(store.records.get(operation)!);
      await watches.watch({ threadId: "child", notifyThreadId: "source", timeoutMs: 60_000 });
      fake.update("child", { status: "completed" });
      await vi.advanceTimersByTimeAsync(POLL_MS);
      expect(fake.sent[0]?.message).toContain("thread://target");
      expect(store.records.has(operation)).toBe(false);
      watches.close();
      const split = { ...store, adopt: async () => [oldPayload] };
      watches = service(fake, split);
      expect(
        (await watches.watches()).watches.filter((r) => r.state === "pendingDelivery"),
      ).toEqual([]);
      watches.close();
      watches = service(fake, { ...store, adopt: async () => [] });
      await watches.handoffNotifications("source", "target", operation);
      expect((await watches.watches()).watches).toEqual([]);
      expect(store.records.has(operation)).toBe(false);
    } finally {
      watches.close();
    }
  });

  it.each(["receipt", "retry"] as const)(
    "defers a never-sent notice while its %s evidence is unreadable",
    async (fault) => {
      const store = memoryStore();
      const fake = runtime({ source: { status: "completed" }, child: { status: "running" } });
      const first = service(fake, store);
      await first.handoffNotifications("source", "original", "never-sent");
      first.close();
      let blocked = true;
      const read = store.read!;
      const next = service(fake, {
        ...store,
        read: async (id) => {
          const retry = id.startsWith("handback-retry-");
          if (blocked && (fault === "retry" ? retry : !retry))
            throw new Error("temporarily unavailable");
          return read(id);
        },
      });
      try {
        await next.watch({ threadId: "child", notifyThreadId: "source", timeoutMs: 60_000 });
        fake.update("child", { status: "completed" });
        await vi.advanceTimersByTimeAsync(2 * POLL_MS);
        expect(fake.sent).toHaveLength(1);
        expect(fake.sent[0]?.message).not.toContain("thread://original");
        expect(store.records.get("never-sent")).toMatchObject({ state: "pendingDelivery" });
        if (fault === "retry")
          await expect(
            next.handoffNotifications("new-source", "source", "later-op"),
          ).rejects.toThrow();
        blocked = false;
        await vi.advanceTimersByTimeAsync(2 * POLL_MS);
        expect((await next.watches()).watches).toMatchObject([
          { message: expect.stringContaining("thread://original") },
        ]);
        if (fault === "retry") await next.handoffNotifications("source", "replacement", "later-op");
        fake.update("child", { status: "running", turnId: "later" });
        await next.watch({ threadId: "child", notifyThreadId: "source", timeoutMs: 60_000 });
        fake.update("child", { status: "completed" });
        await vi.advanceTimersByTimeAsync(2 * POLL_MS);
        expect(fake.sent).toHaveLength(2);
        expect(fake.sent[1]?.message).toContain(
          fault === "retry" ? "thread://replacement" : "thread://original",
        );
        if (fault === "retry") expect(fake.sent[1]?.message).not.toContain("thread://original");
      } finally {
        next.close();
      }
    },
  );

  it.each(["unreadable", "wrong owner"] as const)(
    "stays silent when the live refusal record is %s",
    async (fault) => {
      const store = memoryStore();
      const fake = runtime({ source: { status: "completed" }, child: { status: "running" } });
      const first = service(fake, store);
      await first.handoffNotifications("source", "target", "uncertain");
      const payload = store.records.get("uncertain")!;
      payload.delivering = true;
      first.close();

      const stale = {
        ...payload,
        id: "old-marker",
        state: "undeliverable" as const,
        handoffNoticeRetry: payload.id,
      };
      delete stale.handoffNotice;
      delete stale.message;
      let readable = false;
      const next = service(fake, {
        ...store,
        adopt: async () => [structuredClone(payload), stale],
        read: async (id) => {
          if (!id.startsWith("handback-retry-")) return store.read!(id);
          if (fault === "unreadable") {
            if (!readable) throw new Error("refusal record inaccessible");
            return store.read!(id);
          }
          return { ...stale, id, threadId: "another-source" };
        },
      });
      try {
        const visible = (await next.watches()).watches;
        if (fault === "unreadable") expect(visible).toEqual([]);
        else
          expect(visible).toMatchObject([
            { state: "undeliverable", reason: expect.stringMatching(/unknown/i) },
          ]);
        await next.watch({ threadId: "child", notifyThreadId: "source", timeoutMs: 60_000 });
        fake.update("child", { status: "completed" });
        await vi.advanceTimersByTimeAsync(POLL_MS);
        expect(fake.sent).toHaveLength(1);
        expect(fake.sent[0]?.message).not.toContain("thread://target");
        readable = true;
        await vi.advanceTimersByTimeAsync(2 * POLL_MS);
        expect((await next.watches()).watches).toMatchObject([
          { state: "undeliverable", reason: expect.stringMatching(/unknown/i) },
        ]);
      } finally {
        next.close();
      }
    },
  );

  it("retains a rejected handback notice and never delivers its acknowledged operation again after cleanup fails", async () => {
    const store = memoryStore();
    const fake = runtime({ source: { status: "completed" }, child: { status: "running" } });
    const first = service(fake, store);
    const operation = "return-once";
    await first.handoffNotifications("source", "target", operation);
    const noticeId = [...store.records.values()].find((w) => w.handoffNotice)!.id;
    const remove = store.remove.bind(store);
    store.remove = async (id) => {
      if (id === noticeId) throw new Error("notice file is busy");
      await remove(id);
    };
    await first.watch({ threadId: "child", notifyThreadId: "source", timeoutMs: 60_000 });
    fake.update("child", { status: "completed" });
    fake.send.mockRejectedValueOnce(new DelegationControlError("THREAD_BUSY", "busy"));
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(fake.sent).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(fake.sent[0]?.message).toContain("thread://target");
    first.close();
    const next = service(fake, store);
    try {
      await next.handoffNotifications("source", "target", operation);
      fake.update("child", { status: "running", turnId: "another" });
      await next.watch({ threadId: "child", notifyThreadId: "source", timeoutMs: 60_000 });
      fake.update("child", { status: "completed" });
      await vi.advanceTimersByTimeAsync(POLL_MS);
      expect(fake.sent).toHaveLength(2);
      expect(fake.sent[1]?.message).not.toContain("thread://target");
      await next.handoffNotifications("source", "another-target", "return-next");
      expect((await next.watches()).watches).toMatchObject([
        { message: expect.stringContaining("thread://another-target") },
      ]);
    } finally {
      next.close();
    }
  });

  it("removes a superseded watching record from memory and storage even during observation", async () => {
    const store = memoryStore();
    const pending: Record<string, DelegationPendingQuestion[]> = {};
    const fake = runtime(
      { child: { status: "running" }, parent: { status: "running" }, other: { status: "running" } },
      pending,
    );
    const watches = service(fake, store);
    try {
      const input = { threadId: "child", notifyThreadId: "parent", timeoutMs: 60_000 };
      await watches.watch(input);
      const oldId = [...store.records.keys()][0];
      if (!oldId) throw new Error("Missing stored watch");
      await watches.watch({ ...input, notifyThreadId: "other" });
      const observing = Promise.withResolvers<DelegationThreadSnapshot>();
      fake.read.mockImplementationOnce(() => observing.promise);
      await vi.advanceTimersByTimeAsync(POLL_MS);
      pending.child = [
        { kind: "requestUserInput", interactionId: "question", turnId: "turn-child", request: {} },
      ];
      await expect(watches.watch(input)).resolves.toMatchObject({
        state: "alreadyNeedsInput",
        pendingQuestions: pending.child,
      });
      expect(store.records.has(oldId)).toBe(false);
      expect([...store.records.values()]).toMatchObject([
        { notifyThreadId: "other", state: "watching" },
      ]);
      await expect(watches.watches()).resolves.toMatchObject({
        watches: [{ notifyThreadId: "other", state: "watching" }],
      });
      observing.resolve(await fake.read({ threadId: "child" }));
      await vi.advanceTimersByTimeAsync(POLL_MS * 3);
      expect(fake.sent.map(({ threadId }) => threadId)).toEqual(["other"]);
      expect(store.records.size).toBe(0);
      await expect(watches.watches()).resolves.toEqual({ watches: [] });
    } finally {
      watches.close();
    }
  });

  it("preserves pendingDelivery when a repeated watch reports alreadyNeedsInput", async () => {
    const store = memoryStore();
    const pending: Record<string, DelegationPendingQuestion[]> = {};
    const fake = runtime({ child: { status: "running" }, parent: { status: "running" } }, pending);
    const watches = service(fake, store);
    try {
      const input = { threadId: "child", notifyThreadId: "parent", timeoutMs: 60_000 };
      await watches.watch(input);
      pending.child = [
        {
          kind: "requestUserInputAsync",
          interactionId: "question",
          turnId: "turn-child",
          request: {},
        },
      ];
      fake.send.mockRejectedValueOnce(new DelegationControlError("THREAD_BUSY", "busy"));
      await vi.advanceTimersByTimeAsync(POLL_MS);
      const records = [...store.records.values()];
      expect(records).toMatchObject([{ state: "pendingDelivery", outcome: "needsInput" }]);
      await expect(watches.watch(input)).resolves.toMatchObject({ state: "alreadyNeedsInput" });
      expect([...store.records.values()]).toEqual(records);
      await expect(watches.watches()).resolves.toMatchObject({
        watches: [{ state: "pendingDelivery" }],
      });
      await vi.advanceTimersByTimeAsync(POLL_MS);
      expect(fake.sent).toHaveLength(1);
      expect(store.records.size).toBe(0);
    } finally {
      watches.close();
    }
  });

  it("stores a watch while it is pending and removes it once delivered", async () => {
    const store = memoryStore();
    const fake = runtime({ child: { status: "running" }, parent: { status: "completed" } });
    const watches = service(fake, store);
    await watches.watch({ threadId: "child", notifyThreadId: "parent", timeoutMs: 60_000 });
    expect([...store.records.values()]).toMatchObject([
      { threadId: "child", notifyThreadId: "parent", state: "watching", timeoutMs: 60_000 },
    ]);

    fake.update("child", { status: "completed" });
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(fake.sent).toHaveLength(1);
    expect(store.records.size).toBe(0);
  });

  it("resumes watching after a restart and notifies once", async () => {
    const store = memoryStore();
    const before = runtime({ child: { status: "running" }, parent: { status: "completed" } });
    const first = service(before, store);
    await first.watch({ threadId: "child", notifyThreadId: "parent", timeoutMs: 60_000 });
    const listed = await first.watches();
    first.close();

    const after = runtime({ child: { status: "running" }, parent: { status: "completed" } });
    const second = service(after, store);
    await expect(second.watches()).resolves.toEqual(listed);

    // The Turn survived the restart (its Thread is held elsewhere), then finished.
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(after.sent).toEqual([]);
    after.update("child", { status: "completed" });
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(after.sent).toHaveLength(1);
    expect(parseThreadWatchNotice(after.sent[0]?.message ?? "")).toEqual([
      { threadId: "child", label: "child", outcome: "completed" },
    ]);
    expect(before.sent).toEqual([]);
    expect(store.records.size).toBe(0);
  });

  it.each([
    { title: "审查最近PR · 委派", label: "审查最近PR · 委派" },
    { title: "summary-row · " + "🐙".repeat(50), label: "summary-row · " + "🐙".repeat(20) + "…" },
    { title: undefined, label: "child" },
  ])(
    "preserves the saved title and shortens only the restored notification ($title)",
    async ({ title, label }) => {
      const store = memoryStore();
      const before = runtime({
        child: { status: "running", ...(title ? { title } : {}) },
        parent: { status: "running" },
      });
      before.send.mockRejectedValue(new DelegationControlError("THREAD_BUSY", "busy"));
      const first = service(before, store);
      await first.watch({ threadId: "child", notifyThreadId: "parent", timeoutMs: 60_000 });
      before.update("child", { status: "completed" });
      await vi.advanceTimersByTimeAsync(POLL_MS);
      const [record] = [...store.records.values()];
      expect(record).toMatchObject({ state: "pendingDelivery", outcome: "completed" });
      if (title) expect(record).toHaveProperty("title", title);
      else expect(record).not.toHaveProperty("title");
      expect((await first.watches()).watches[0]).not.toHaveProperty("title");
      first.close();

      // No title is available from the new Runtime; delivery must use the stored record.
      const after = runtime({ child: { status: "completed" }, parent: { status: "completed" } });
      service(after, store);
      await vi.advanceTimersByTimeAsync(POLL_MS);
      expect(parseThreadWatchNotice(after.sent[0]?.message ?? "")).toEqual([
        { threadId: "child", label, outcome: "completed" },
      ]);
      expect(store.records.size).toBe(0);
    },
  );

  it("reports a Thread that is terminal right after a restart as interrupted, even past its deadline", async () => {
    const store = memoryStore();
    const first = service(
      runtime({ child: { status: "running" }, parent: { status: "completed" } }),
      store,
    );
    await first.watch({ threadId: "child", notifyThreadId: "parent", timeoutMs: 10_000 });
    first.close();

    vi.setSystemTime(Date.now() + 60_000);
    const after = runtime({
      child: { status: "failed", turnId: "turn-2" },
      parent: { status: "completed" },
    });
    service(after, store);
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(parseThreadWatchNotice(after.sent[0]?.message ?? "")).toEqual([
      {
        threadId: "child",
        label: "child",
        outcome: "interrupted",
        note: "The Host Runtime restarted while this Thread was running; afterwards it read as failed, so the work most likely did not finish. Read it, then continue it or start it again.",
      },
    ]);
  });

  it("reports the Turn a restart cut off as interrupted even when it comes back under a new id", async () => {
    const store = memoryStore();
    const first = service(
      runtime({
        child: { status: "running", turnId: "286abb61" },
        parent: { status: "completed" },
      }),
      store,
    );
    await first.watch({ threadId: "child", notifyThreadId: "parent", timeoutMs: 60_000 });
    first.close();

    // As claude-code did on macOS: the restored history names the cut-off Turn differently.
    const after = runtime({
      child: { status: "completed", turnId: "909565f8" },
      parent: { status: "completed" },
    });
    service(after, store);
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(after.sent).toHaveLength(1);
    expect(parseThreadWatchNotice(after.sent[0]?.message ?? "")).toEqual([
      {
        threadId: "child",
        label: "child",
        outcome: "interrupted",
        note: "The Host Runtime restarted while this Thread was running; afterwards it read as completed, so the work most likely did not finish. Read it, then continue it or start it again.",
      },
    ]);
  });

  it("reports a Thread that cannot be reopened after a restart as interrupted, not notFound", async () => {
    const store = memoryStore();
    const first = service(
      runtime({ child: { status: "running" }, parent: { status: "completed" } }),
      store,
    );
    await first.watch({ threadId: "child", notifyThreadId: "parent", timeoutMs: 60 * 60_000 });
    first.close();

    // As cursor-cli did on macOS: the Harness cannot reopen the session the restart cut off.
    const after = runtime({ parent: { status: "completed" } });
    service(after, store);
    await vi.advanceTimersByTimeAsync(GRACE_MS - POLL_MS);
    expect(after.sent).toEqual([]);
    await vi.advanceTimersByTimeAsync(2 * POLL_MS);
    expect(after.sent).toHaveLength(1);
    expect(parseThreadWatchNotice(after.sent[0]?.message ?? "")).toEqual([
      {
        threadId: "child",
        label: "child",
        outcome: "interrupted",
        note: "The Host Runtime restarted while this Thread was running, and the Thread could not be opened again (Thread was not found).",
      },
    ]);
  });

  it("keeps the restart explanation when the Runtime restarts again before delivery", async () => {
    const store = memoryStore();
    const first = service(
      runtime({ child: { status: "running" }, parent: { status: "running" } }),
      store,
    );
    await first.watch({ threadId: "child", notifyThreadId: "parent", timeoutMs: 60_000 });
    first.close();
    const second = runtime({ child: { status: "completed" }, parent: { status: "running" } });
    second.send.mockRejectedValue(new DelegationControlError("THREAD_BUSY", "busy"));
    const restored = service(second, store);
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect([...store.records.values()]).toMatchObject([
      {
        state: "pendingDelivery",
        outcome: "interrupted",
        restartNote: expect.stringContaining("restarted"),
      },
    ]);
    restored.close();

    const third = runtime({ child: { status: "completed" }, parent: { status: "completed" } });
    service(third, store);
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(parseThreadWatchNotice(third.sent[0]?.message ?? "")).toEqual([
      {
        threadId: "child",
        label: "child",
        outcome: "interrupted",
        note: "The Host Runtime restarted while this Thread was running; afterwards it read as completed, so the work most likely did not finish. Read it, then continue it or start it again.",
      },
    ]);
  });

  it("reports timedOut when the deadline passed during downtime and the Thread still runs", async () => {
    const store = memoryStore();
    const first = service(
      runtime({ child: { status: "running" }, parent: { status: "completed" } }),
      store,
    );
    await first.watch({ threadId: "child", notifyThreadId: "parent", timeoutMs: 10_000 });
    first.close();

    vi.setSystemTime(Date.now() + 60_000);
    const after = runtime({ child: { status: "running" }, parent: { status: "completed" } });
    service(after, store);
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(parseThreadWatchNotice(after.sent[0]?.message ?? "")).toEqual([
      {
        threadId: "child",
        label: "child",
        outcome: "timedOut",
        note: "Not stopped after 10 s; run 'codexhost thread watch' again to keep waiting.",
      },
    ]);
  });

  it("does not count reads before the sessions register again toward unreadable", async () => {
    const store = memoryStore();
    const first = service(
      runtime({ child: { status: "running" }, parent: { status: "completed" } }),
      store,
    );
    await first.watch({ threadId: "child", notifyThreadId: "parent", timeoutMs: 60 * 60_000 });
    first.close();

    const after = runtime({ child: { status: "running" }, parent: { status: "completed" } });
    after.state.offline = true;
    service(after, store);
    // Longer than the 60 s unreadable window, but within the restore grace.
    await vi.advanceTimersByTimeAsync(90_000);
    expect(after.sent).toEqual([]);

    // The session is back and the Thread survived (it is held elsewhere); it finishes later.
    after.state.offline = false;
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(after.sent).toEqual([]);
    after.update("child", { status: "completed", turnId: "turn-2" });
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(after.sent).toHaveLength(1);
    expect(parseThreadWatchNotice(after.sent[0]?.message ?? "")).toEqual([
      { threadId: "child", label: "child", outcome: "completed" },
    ]);
  });

  it("starts the unreadable window once the restore grace ends", async () => {
    const store = memoryStore();
    const first = service(
      runtime({ child: { status: "running" }, parent: { status: "completed" } }),
      store,
    );
    await first.watch({ threadId: "child", notifyThreadId: "parent", timeoutMs: 60 * 60_000 });
    first.close();

    const after = runtime({ child: { status: "running" }, parent: { status: "completed" } });
    after.state.offline = true;
    const second = service(after, store);
    await vi.advanceTimersByTimeAsync(GRACE_MS + 59_000);
    expect(after.sent).toEqual([]);
    // The session for the notified Thread is back; the watched one is still unreadable.
    after.read.mockImplementation(async ({ threadId }: { threadId: string }) => {
      if (threadId === "child") throw new DelegationControlError("INTERNAL_ERROR", "gone");
      return { threadId, harnessId: "pi", status: "completed" } as DelegationThreadSnapshot;
    });
    await vi.advanceTimersByTimeAsync(3 * POLL_MS);
    expect(after.sent).toHaveLength(1);
    expect(parseThreadWatchNotice(after.sent[0]?.message ?? "")).toEqual([
      {
        threadId: "child",
        label: "child",
        outcome: "unreadable",
        note: "Could not be read for 60 s, so its state is unknown (gone).",
      },
    ]);
    await expect(second.watches()).resolves.toEqual({ watches: [] });
  });

  it("delivers again a notification whose send was interrupted by the restart", async () => {
    const store = memoryStore();
    const before = runtime({ child: { status: "running" }, parent: { status: "completed" } });
    // The send never settles: the Runtime exits while it is in flight.
    before.send.mockImplementation(() => new Promise(() => undefined));
    const first = service(before, store);
    await first.watch({ threadId: "child", notifyThreadId: "parent", timeoutMs: 60_000 });
    before.update("child", { status: "completed" });
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(before.send).toHaveBeenCalledOnce();
    expect([...store.records.values()]).toMatchObject([
      { state: "pendingDelivery", outcome: "completed", delivering: true },
    ]);
    first.close();

    const after = runtime({ child: { status: "completed" }, parent: { status: "completed" } });
    service(after, store);
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(after.sent).toHaveLength(1);
    expect(parseThreadWatchNotice(after.sent[0]?.message ?? "")).toEqual([
      { threadId: "child", label: "child", outcome: "completed" },
    ]);
    expect(store.records.size).toBe(0);
  });

  it("keeps a mailbox message across a restart and delivers it with its sender", async () => {
    const store = memoryStore();
    const before = runtime({ coord: { status: "running" } });
    before.send.mockRejectedValue(
      new DelegationControlError("THREAD_BUSY", "Thread already has an active Turn"),
    );
    const first = service(before, store);
    await first.mail({ threadId: "coord", message: "合入了", from: "line" });
    expect([...store.records.values()]).toMatchObject([
      { threadId: "coord", state: "pendingDelivery", message: "合入了", from: "line" },
    ]);
    first.close();

    const after = runtime({ coord: { status: "completed" }, line: { status: "completed" } });
    service(after, store);
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(after.sent).toHaveLength(1);
    expect(after.sent[0]?.message).toContain("--- From [line](thread://line), sent ");
    expect(after.sent[0]?.message).toContain("合入了");
    expect(store.records.size).toBe(0);
  });

  it("restores a delivered receipt with the local watch restart grace and its original deadline", async () => {
    const store = memoryStore();
    const deadline = Date.now() - POLL_MS;
    await store.save({
      id: "receipt",
      state: "pendingDelivery",
      threadId: "child",
      notifyThreadId: "child",
      message: "work",
      mailDelivered: true,
      registeredAt: new Date(deadline - 60_000).toISOString(),
      timeoutMs: 60_000,
      deadline,
      watchAfterDelivery: { notifyThreadId: "parent", timeoutMs: 60_000, deadline },
    });
    const after = runtime({});
    const restored = service(after, store);
    try {
      await vi.advanceTimersByTimeAsync(3 * POLL_MS);
      expect(after.sent).toEqual([]);
      expect(store.records.get("receipt")).toMatchObject({ state: "watching", deadline });

      after.threads.child = { status: "completed" };
      await vi.advanceTimersByTimeAsync(POLL_MS);
      expect(store.records.get("receipt")).toMatchObject({
        state: "pendingDelivery",
        outcome: "interrupted",
      });
      expect(after.sent).toEqual([]);

      after.threads.parent = { status: "completed" };
      await vi.advanceTimersByTimeAsync(POLL_MS);
      expect(after.sent.map(({ threadId }) => threadId)).toEqual(["parent"]);
      expect(parseThreadWatchNotice(after.sent[0]!.message)).toMatchObject([
        { threadId: "child", outcome: "interrupted" },
      ]);
      expect(store.records.size).toBe(0);
    } finally {
      restored.close();
    }
  });

  it("holds a restored notification until the notified Thread is reachable", async () => {
    const store = memoryStore();
    const before = runtime({ child: { status: "running" }, parent: { status: "running" } });
    before.send.mockRejectedValue(new DelegationControlError("THREAD_BUSY", "busy"));
    const first = service(before, store);
    await first.watch({ threadId: "child", notifyThreadId: "parent", timeoutMs: 60_000 });
    before.update("child", { status: "completed" });
    await vi.advanceTimersByTimeAsync(POLL_MS);
    first.close();

    const after = runtime({ child: { status: "completed" }, parent: { status: "completed" } });
    after.state.offline = true;
    const second = service(after, store);
    await vi.advanceTimersByTimeAsync(5 * POLL_MS);
    expect(after.send).not.toHaveBeenCalled();
    await expect(second.watches()).resolves.toMatchObject({
      watches: [{ state: "pendingDelivery", outcome: "completed" }],
    });

    after.state.offline = false;
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(after.sent).toHaveLength(1);
  });

  it("marks a notification undeliverable when its delivery window ended during downtime", async () => {
    const store = memoryStore();
    const before = runtime({ child: { status: "running" }, parent: { status: "running" } });
    before.send.mockRejectedValue(new DelegationControlError("THREAD_BUSY", "busy"));
    const first = service(before, store);
    await first.watch({ threadId: "child", notifyThreadId: "parent", timeoutMs: 60_000 });
    before.update("child", { status: "completed" });
    await vi.advanceTimersByTimeAsync(POLL_MS);
    first.close();

    vi.setSystemTime(Date.now() + 7 * 60 * 60_000);
    const after = runtime({ child: { status: "completed" }, parent: { status: "completed" } });
    const second = service(after, store);
    await expect(second.watches()).resolves.toMatchObject({
      watches: [
        { state: "undeliverable", reason: expect.stringContaining("Host Runtime was stopped") },
      ],
    });
    await vi.advanceTimersByTimeAsync(5 * POLL_MS);
    expect(after.send).not.toHaveBeenCalled();
    expect([...store.records.values()]).toMatchObject([{ state: "undeliverable" }]);
  });

  it("keeps the entire batch including the handback notice undeliverable after an unknown send", async () => {
    const store = memoryStore();
    const before = runtime({ child: { status: "running" }, parent: { status: "completed" } });
    before.send.mockRejectedValue(new Error("Official app-server request timed out"));
    const first = service(before, store);
    await first.watch({ threadId: "child", notifyThreadId: "parent", timeoutMs: 60_000 });
    await first.handoffNotifications("parent", "returned");
    before.update("child", { status: "completed" });
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(before.send.mock.calls[0]?.[0].message).toContain("thread://returned");
    first.close();

    const after = runtime({ child: { status: "completed" }, parent: { status: "completed" } });
    const second = service(after, store);
    await vi.advanceTimersByTimeAsync(5 * POLL_MS);
    expect(after.send).not.toHaveBeenCalled();
    const { watches } = await second.watches();
    expect(watches).toHaveLength(2);
    for (const notice of watches) {
      expect(notice).toMatchObject({
        state: "undeliverable",
        reason: expect.stringContaining("Delivery outcome unknown"),
      });
    }
    after.update("child", { status: "running", turnId: "next" });
    await second.watch({ threadId: "child", notifyThreadId: "parent", timeoutMs: 60_000 });
    after.update("child", { status: "completed" });
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(after.sent).toHaveLength(1);
    expect(after.sent[0]?.message).not.toContain("thread://returned");
    second.close();
  });

  it("rejects an unsaved watch and allows registration to be retried", async () => {
    const store = memoryStore();
    const save = vi.spyOn(store, "save").mockRejectedValueOnce(new Error("disk full"));
    const fake = runtime({ child: { status: "running" }, parent: { status: "completed" } });
    const watches = service(fake, store);
    const input = { threadId: "child", notifyThreadId: "parent", timeoutMs: 60_000 };

    await expect(watches.watch(input)).rejects.toMatchObject({
      code: "INTERNAL_ERROR",
      message: expect.stringContaining("disk full"),
    });
    await expect(watches.watches()).resolves.toEqual({ watches: [] });
    expect(store.records.size).toBe(0);
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(fake.sent).toEqual([]);

    await expect(watches.watch(input)).resolves.toMatchObject({ state: "watching" });
    expect(save).toHaveBeenCalledTimes(2);
    expect(store.records.size).toBe(1);
    fake.update("child", { status: "completed" });
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(fake.sent).toHaveLength(1);
    expect(store.records.size).toBe(0);
  });

  it("keeps an already registered watch working when later store writes fail", async () => {
    const diagnose = vi.fn();
    const failing: DelegationWatchStore = {
      adopt: async () => {
        throw new Error("disk unavailable");
      },
      save: vi
        .fn<DelegationWatchStore["save"]>()
        .mockResolvedValueOnce(undefined)
        .mockRejectedValue(new Error("disk full")),
      remove: async () => undefined,
    };
    const fake = runtime({ child: { status: "running" }, parent: { status: "completed" } });
    const watches = new DelegationWatchService(fake, {
      pollIntervalMs: POLL_MS,
      store: failing,
      diagnose,
    });
    await expect(
      watches.watch({ threadId: "child", notifyThreadId: "parent", timeoutMs: 60_000 }),
    ).resolves.toMatchObject({ state: "watching" });
    fake.update("child", { status: "completed" });
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(fake.sent).toHaveLength(1);
    expect(diagnose).toHaveBeenCalled();
  });

  it("keeps an afterDelivery watch working without re-sending the mailbox message when watch persistence fails", async () => {
    const diagnose = vi.fn();
    const store = memoryStore();
    const fake = runtime({ child: { status: "running" }, parent: { status: "completed" } });
    const watches = new DelegationWatchService(fake, {
      pollIntervalMs: POLL_MS,
      store,
      diagnose,
    });
    try {
      fake.send.mockRejectedValueOnce(new DelegationControlError("THREAD_BUSY", "busy"));
      await expect(
        watches.mail({
          threadId: "child",
          message: "check the result",
          from: "parent",
          watch: { notifyThreadId: "parent", timeoutMs: 60_000 },
        }),
      ).resolves.toMatchObject({
        delivery: "mailbox",
        watch: { state: "afterDelivery", notifyThreadId: "parent" },
      });

      const originalSave = store.save.bind(store);
      let failedWatchSave = false;
      vi.spyOn(store, "save").mockImplementation(async (record) => {
        if (!failedWatchSave && record.state === "watching") {
          failedWatchSave = true;
          throw new Error("disk full");
        }
        return originalSave(record);
      });

      await vi.advanceTimersByTimeAsync(POLL_MS);
      expect(failedWatchSave).toBe(true);
      expect(diagnose).toHaveBeenCalled();
      expect(fake.sent).toHaveLength(1);
      expect(fake.sent[0]?.threadId).toBe("child");
      await expect(watches.watches()).resolves.toMatchObject({
        watches: [{ threadId: "child", notifyThreadId: "parent", state: "watching" }],
      });

      fake.update("child", { status: "completed" });
      await vi.advanceTimersByTimeAsync(POLL_MS);
      expect(fake.sent).toHaveLength(2);
      expect(fake.sent[1]?.threadId).toBe("parent");
      expect(parseThreadWatchNotice(fake.sent[1]?.message ?? "")).toEqual([
        { threadId: "child", label: "child", outcome: "completed" },
      ]);
      await expect(watches.watches()).resolves.toEqual({ watches: [] });
    } finally {
      watches.close();
    }
  });

  it("does not leave or deliver a mailbox message after restart when polling overlaps a failed initial save", async () => {
    const diagnose = vi.fn();
    const store = memoryStore();
    const fake = runtime({
      child: { status: "running" },
      parent: { status: "completed" },
      other: { status: "running" },
      observer: { status: "completed" },
    });
    const watches = new DelegationWatchService(fake, {
      pollIntervalMs: POLL_MS,
      restoreGraceMs: GRACE_MS,
      store,
      diagnose,
    });
    let restarted: DelegationWatchService | undefined;
    try {
      // Keep polling active while the mailbox message's initial save is in flight.
      await watches.watch({ threadId: "other", notifyThreadId: "observer", timeoutMs: 60_000 });

      const originalSave = store.save.bind(store);
      const initialSaveStarted = Promise.withResolvers<void>();
      const initialSave = Promise.withResolvers<void>();
      let interceptedInitial = false;
      vi.spyOn(store, "save").mockImplementation(async (record) => {
        if (!interceptedInitial && record.message === "do not duplicate") {
          interceptedInitial = true;
          initialSaveStarted.resolve();
          return initialSave.promise;
        }
        return originalSave(record);
      });

      fake.send.mockRejectedValueOnce(new DelegationControlError("THREAD_BUSY", "busy"));
      const mailPromise = watches.mail({
        threadId: "child",
        message: "do not duplicate",
        from: "parent",
      });
      await initialSaveStarted.promise;

      // Trigger a polling tick before the initial save settles.
      await vi.advanceTimersByTimeAsync(POLL_MS);

      initialSave.reject(new Error("disk full"));
      await expect(mailPromise).rejects.toMatchObject({
        code: "INTERNAL_ERROR",
        message: expect.stringContaining("disk full"),
      });

      // Let any queued store writes finish, then restart with the same store.
      await vi.advanceTimersByTimeAsync(POLL_MS);
      expect([...store.records.values()].filter((record) => record.message !== undefined)).toEqual(
        [],
      );

      watches.close();
      restarted = service(fake, store);
      await vi.advanceTimersByTimeAsync(POLL_MS);
      expect(fake.sent).toEqual([]);
      expect([...store.records.values()].filter((record) => record.message !== undefined)).toEqual(
        [],
      );
    } finally {
      watches.close();
      restarted?.close();
    }
  });

  it("propagates store errors from unwatch without dropping memory state and allows retry", async () => {
    const store = memoryStore();
    const fake = runtime({
      old: { status: "running" },
      child: { status: "running" },
      coord: { status: "running" },
    });
    const watches = service(fake, store);
    try {
      await watches.watch({ threadId: "child", notifyThreadId: "old", timeoutMs: 60_000 });
      fake.send.mockRejectedValueOnce(new DelegationControlError("THREAD_BUSY", "busy"));
      await watches.mail({
        threadId: "coord",
        message: "keep me",
        from: "old",
        watch: { notifyThreadId: "old", timeoutMs: 60_000 },
      });

      vi.spyOn(store, "remove").mockRejectedValueOnce(new Error("remove failed"));
      await expect(
        watches.unwatch({ notifyThreadId: "old", threadId: "child" }),
      ).rejects.toMatchObject({
        code: "INTERNAL_ERROR",
        message: expect.stringContaining("remove failed"),
      });
      expect([...store.records.values()]).toHaveLength(2);
      await expect(watches.watches()).resolves.toMatchObject({
        watches: expect.arrayContaining([
          expect.objectContaining({ threadId: "child", notifyThreadId: "old", state: "watching" }),
        ]),
      });

      await expect(watches.unwatch({ notifyThreadId: "old", threadId: "child" })).resolves.toEqual({
        notifyThreadId: "old",
        threadId: "child",
        removed: [{ threadId: "child", state: "watching" }],
        inFlight: [],
      });
      expect([...store.records.values()].filter((record) => record.threadId === "child")).toEqual(
        [],
      );

      vi.spyOn(store, "save").mockRejectedValueOnce(new Error("save failed"));
      await expect(
        watches.unwatch({ notifyThreadId: "old", threadId: "coord" }),
      ).rejects.toMatchObject({
        code: "INTERNAL_ERROR",
        message: expect.stringContaining("save failed"),
      });
      expect([...store.records.values()]).toMatchObject([
        {
          threadId: "coord",
          message: "keep me",
          watchAfterDelivery: { notifyThreadId: "old", timeoutMs: 60_000 },
        },
      ]);

      await expect(watches.unwatch({ notifyThreadId: "old", threadId: "coord" })).resolves.toEqual({
        notifyThreadId: "old",
        threadId: "coord",
        removed: [{ threadId: "coord", state: "afterDelivery" }],
        inFlight: [],
      });
      const [mailRecord] = [...store.records.values()];
      expect(mailRecord).toMatchObject({ threadId: "coord", message: "keep me" });
      expect(mailRecord?.watchAfterDelivery).toBeUndefined();

      await vi.advanceTimersByTimeAsync(POLL_MS);
      expect(fake.sent).toHaveLength(1);
      expect(fake.sent[0]).toMatchObject({
        threadId: "coord",
        message: expect.stringContaining("keep me"),
      });
      await expect(watches.watches()).resolves.toEqual({ watches: [] });
    } finally {
      watches.close();
    }
  });
  it("keeps a watch removed while unwatch is still writing the removal", async () => {
    const store = memoryStore();
    const fake = runtime({ old: { status: "idle" }, child: { status: "running" } });
    let watches = service(fake, store);
    try {
      await watches.watch({ threadId: "child", notifyThreadId: "old", timeoutMs: 60_000 });
      const removal = Promise.withResolvers<void>();
      const remove = store.remove.bind(store);
      vi.spyOn(store, "remove").mockImplementationOnce(async (id) => {
        await removal.promise;
        await remove(id);
      });
      const unwatching = watches.unwatch({ notifyThreadId: "old" });
      // The child stops while the removal is pending: neither observation nor delivery may use it.
      fake.update("child", { status: "completed" });
      await vi.advanceTimersByTimeAsync(POLL_MS);
      await expect(watches.unwatch({ notifyThreadId: "old" })).resolves.toEqual({
        notifyThreadId: "old",
        removed: [],
        inFlight: [],
      });
      removal.resolve();
      await expect(unwatching).resolves.toEqual({
        notifyThreadId: "old",
        removed: [{ threadId: "child", state: "watching" }],
        inFlight: [],
      });
      await vi.advanceTimersByTimeAsync(POLL_MS);
      expect(store.records.size).toBe(0);

      watches.close();
      watches = service(fake, store);
      await vi.advanceTimersByTimeAsync(POLL_MS * 2);
      expect(fake.sent).toEqual([]);
    } finally {
      watches.close();
    }
  });

  it("drops the watch promised by a mailbox message that is already being sent", async () => {
    const store = memoryStore();
    const fake = runtime({ old: { status: "idle" }, coord: { status: "running" } });
    const watches = service(fake, store);
    try {
      fake.send.mockRejectedValueOnce(new DelegationControlError("THREAD_BUSY", "busy"));
      await watches.mail({
        threadId: "coord",
        message: "from old",
        from: "old",
        watch: { notifyThreadId: "old", timeoutMs: 60_000 },
      });
      const sending = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const send = fake.send.getMockImplementation();
      fake.send.mockImplementationOnce(async (input) => {
        sending.resolve();
        await release.promise;
        return send!(input);
      });
      const tick = vi.advanceTimersByTimeAsync(POLL_MS);
      await sending.promise;
      await expect(watches.unwatch({ notifyThreadId: "old" })).resolves.toEqual({
        notifyThreadId: "old",
        removed: [{ threadId: "coord", state: "afterDelivery" }],
        inFlight: [],
      });
      release.resolve();
      await tick;
      fake.update("coord", { status: "completed" });
      await vi.advanceTimersByTimeAsync(POLL_MS * 2);
      expect(fake.sent.map(({ threadId }) => threadId)).toEqual(["coord"]);
      await expect(watches.watches()).resolves.toEqual({ watches: [] });
    } finally {
      watches.close();
    }
  });
});
