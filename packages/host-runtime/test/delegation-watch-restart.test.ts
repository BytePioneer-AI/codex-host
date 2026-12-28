import { parseThreadWatchNotice } from "@codexhost/shared-contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  DelegationControlError,
  type DelegationPendingQuestion,
  type DelegationThreadSnapshot,
  type DelegationThreadStatus,
  type ThreadSendInput,
} from "../src/delegation-types.js";
import { DelegationWatchService } from "../src/delegation-watch.js";
import type {
  DelegationWatchSetStore,
  PersistedWatchSet,
} from "../src/delegation-watch-set-store.js";
import type { UpdateRecoveryStatusProbe } from "../src/delegation-watch-notifications.js";
import type { DelegationWatchStore, PersistedWatch } from "../src/delegation-watch-store.js";

const POLL_MS = 1_000;
const GRACE_MS = 120_000;

/** Records shared by successive Runtimes, as the file store shares a directory. */
function memoryStore(): DelegationWatchStore & { records: Map<string, PersistedWatch> } {
  const records = new Map<string, PersistedWatch>();
  return {
    records,
    adopt: async () => [...records.values()].map((record) => structuredClone(record)),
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

  it("merges skips into the existing watch and restores them after restart", async () => {
    const store = memoryStore();
    const pending: Record<string, DelegationPendingQuestion[]> = {
      child: [
        { kind: "requestUserInput", interactionId: "question", turnId: "turn-child", request: {} },
      ],
    };
    const before = runtime(
      { child: { status: "running" }, parent: { status: "completed" } },
      pending,
    );
    const first = service(before, store);
    const input = { threadId: "child", notifyThreadId: "parent", timeoutMs: 60_000 };
    await expect(first.watch({ ...input, skipQuestions: ["question"] })).resolves.toMatchObject({
      state: "watching",
      skipQuestions: ["question"],
    });
    const [original] = [...store.records.values()];
    expect(original).toMatchObject({ skipQuestions: ["question"] });
    pending.child!.push({ ...pending.child![0]!, interactionId: "another-question" });
    const result = await first.watch({
      ...input,
      timeoutMs: 30_000,
      skipQuestions: ["question", "another-question"],
    });
    expect([...store.records.values()]).toMatchObject([
      { id: original!.id, skipQuestions: ["question", "another-question"] },
    ]);
    expect(result).toMatchObject({
      state: "watching",
      timeoutMs: 60_000,
      skipQuestions: ["question", "another-question"],
    });
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(before.sent).toEqual([]);
    const listed = await first.watches();
    first.close();

    const after = runtime(
      { child: { status: "running" }, parent: { status: "completed" } },
      pending,
    );
    const second = service(after, store);
    await expect(second.watches()).resolves.toEqual(listed);
    await expect(
      second.watch({ ...input, skipQuestions: ["question", "another-question"] }),
    ).resolves.toMatchObject({
      state: "watching",
      skipQuestions: ["question", "another-question"],
    });

    // The Turn survived the restart (its Thread is held elsewhere), then finished.
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(after.sent).toEqual([]);
    delete pending.child;
    await expect(
      second.watch({ ...input, skipQuestions: ["another-question", "future-question"] }),
    ).resolves.toMatchObject({
      state: "watching",
      skipQuestions: ["question", "another-question", "future-question"],
    });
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

  it("keeps a send with an unknown outcome undeliverable across a restart", async () => {
    const store = memoryStore();
    const before = runtime({ child: { status: "running" }, parent: { status: "completed" } });
    before.send.mockRejectedValue(new Error("Official app-server request timed out"));
    const first = service(before, store);
    await first.watch({ threadId: "child", notifyThreadId: "parent", timeoutMs: 60_000 });
    before.update("child", { status: "completed" });
    await vi.advanceTimersByTimeAsync(POLL_MS);
    first.close();

    const after = runtime({ child: { status: "completed" }, parent: { status: "completed" } });
    const second = service(after, store);
    await vi.advanceTimersByTimeAsync(5 * POLL_MS);
    expect(after.send).not.toHaveBeenCalled();
    await expect(second.watches()).resolves.toMatchObject({
      watches: [
        { state: "undeliverable", reason: expect.stringContaining("Delivery outcome unknown") },
      ],
    });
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

  it("defers interrupted reporting while update recovery auto-resumes a watched child, then reports real completion", async () => {
    const store = memoryStore();
    const fake = runtime({
      child: { status: "running", turnId: "turn-1" },
      parent: { status: "idle" },
    });
    const first = service(fake, store);
    await first.watch({ threadId: "child", notifyThreadId: "parent", timeoutMs: 60_000 });
    first.close();

    // After update restart, the child initially reads as terminal before auto-resume starts it.
    fake.update("child", { status: "completed", turnId: "turn-1" });
    let recoveryStatus: "pending" | "resuming" | "resumed" | "failed" | "manual" | null = "pending";
    const restarted = new DelegationWatchService(fake, {
      pollIntervalMs: POLL_MS,
      restoreGraceMs: GRACE_MS,
      store,
      updateRecoveryProbe: (threadId) => (threadId === "child" ? recoveryStatus : null),
    });
    try {
      await vi.advanceTimersByTimeAsync(POLL_MS * 2);
      expect(fake.sent).toEqual([]);

      // Auto-resume is actively starting the child; still no premature interrupted notice.
      recoveryStatus = "resuming";
      await vi.advanceTimersByTimeAsync(POLL_MS * 2);
      expect(fake.sent).toEqual([]);

      // Auto-resume starts a new turn on the child and finishes with status "resumed".
      fake.update("child", { status: "running", turnId: "turn-2" });
      recoveryStatus = "resumed";
      await vi.advanceTimersByTimeAsync(POLL_MS * 2);
      expect(fake.sent).toEqual([]);

      // When the auto-resumed turn finishes, the parent receives the real completed outcome.
      fake.update("child", { status: "completed", turnId: "turn-2" });
      await vi.advanceTimersByTimeAsync(POLL_MS * 2);
      expect(fake.sent).toHaveLength(1);
      const parsed = parseThreadWatchNotice(fake.sent[0]!.message);
      expect(parsed).toMatchObject([{ threadId: "child", outcome: "completed" }]);
    } finally {
      restarted.close();
    }
  });

  it("still reports interrupted when update recovery marks the watched child as failed or manual", async () => {
    const store = memoryStore();
    const fake = runtime({
      child: { status: "running", turnId: "turn-1" },
      parent: { status: "idle" },
    });
    const first = service(fake, store);
    await first.watch({ threadId: "child", notifyThreadId: "parent", timeoutMs: 60_000 });
    first.close();

    fake.update("child", { status: "completed", turnId: "turn-1" });
    const restarted = new DelegationWatchService(fake, {
      pollIntervalMs: POLL_MS,
      restoreGraceMs: GRACE_MS,
      store,
      updateRecoveryProbe: (threadId) => (threadId === "child" ? "manual" : null),
    });
    try {
      await vi.advanceTimersByTimeAsync(POLL_MS * 2);
      expect(fake.sent).toHaveLength(1);
      const parsed = parseThreadWatchNotice(fake.sent[0]!.message);
      expect(parsed).toMatchObject([{ threadId: "child", outcome: "interrupted" }]);
    } finally {
      restarted.close();
    }
  });

  it("redirects a pinned watch-set member to resumedTurnId instead of trusting the old pre-restart turn", async () => {
    const setRecords = new Map<string, PersistedWatchSet>();
    const setStore: DelegationWatchSetStore = {
      adopt: async () => [...setRecords.values()].map((record) => structuredClone(record)),
      save: async (record) => {
        setRecords.set(record.watchSetId, structuredClone(record));
      },
      remove: async (id) => {
        setRecords.delete(id);
      },
    };
    const watchSetId = "ws-redirect-1";
    await setStore.save({
      watchSetId,
      notifyThreadId: "parent",
      revision: 1,
      deliveryState: "watching",
      deadline: Date.now() + 60_000,
      members: [
        {
          threadId: "child",
          requestedTurnId: "turn-old",
          label: "child",
          state: "running",
          lastObservedAt: new Date().toISOString(),
        },
      ],
    });

    const turnStates: Record<string, DelegationThreadStatus> = {
      "turn-old": "completed",
      "turn-new": "running",
    };
    const fake = runtime({
      child: { status: "running", turnId: "turn-new" },
      parent: { status: "idle" },
    });
    fake.read.mockImplementation(async (input: { threadId: string; watchTurnIds?: string[] }) => {
      if (input.threadId === "parent") {
        return {
          threadId: "parent",
          harnessId: "codex",
          status: "idle",
          progress: [],
          result: { availability: "pending" },
        } as DelegationThreadSnapshot;
      }
      const matchedTurns = (input.watchTurnIds ?? []).flatMap((id) =>
        turnStates[id] ? [{ turnId: id, status: turnStates[id] }] : [],
      );
      return {
        threadId: "child",
        harnessId: "pi",
        status: turnStates["turn-new"] === "completed" ? "completed" : "running",
        turn: { turnId: "turn-old", status: turnStates["turn-old"]! },
        matchedTurns,
        progress: [],
        result: { availability: "pending" },
      } as DelegationThreadSnapshot;
    });

    let probeValue: ReturnType<UpdateRecoveryStatusProbe> = { status: "pending" };
    const restarted = new DelegationWatchService(fake, {
      pollIntervalMs: POLL_MS,
      restoreGraceMs: GRACE_MS,
      setStore,
      updateRecoveryProbe: (threadId) => (threadId === "child" ? probeValue : null),
    });
    try {
      await vi.advanceTimersByTimeAsync(POLL_MS * 2);
      expect(fake.sent).toEqual([]);

      probeValue = { status: "resuming" };
      await vi.advanceTimersByTimeAsync(POLL_MS * 2);
      expect(fake.sent).toEqual([]);

      // Auto-resume started turn-new; old turn-old is terminal and must NOT complete the watch set.
      probeValue = { status: "resumed", resumedTurnId: "turn-new" };
      await vi.advanceTimersByTimeAsync(POLL_MS * 2);
      expect(fake.sent).toEqual([]);
      expect(setRecords.get(watchSetId)?.members[0]?.requestedTurnId).toBe("turn-new");

      // Only when turn-new finishes should the watch set report completion with turnId turn-new.
      turnStates["turn-new"] = "completed";
      await vi.advanceTimersByTimeAsync(POLL_MS * 2);
      expect(fake.sent).toHaveLength(1);
      expect(fake.sent[0]!.message).toContain("allCompleted");
      expect(fake.sent[0]!.message).toContain("child");
      expect(fake.sent[0]!.message).toContain("completed");
      expect(setRecords.size).toBe(0);
    } finally {
      restarted.close();
    }
  });

  it("reports interrupted instead of false completion when a pinned watch-set member resumes without resumedTurnId", async () => {
    const setRecords = new Map<string, PersistedWatchSet>();
    const setStore: DelegationWatchSetStore = {
      adopt: async () => [...setRecords.values()].map((record) => structuredClone(record)),
      save: async (record) => {
        setRecords.set(record.watchSetId, structuredClone(record));
      },
      remove: async (id) => {
        setRecords.delete(id);
      },
    };
    await setStore.save({
      watchSetId: "ws-no-turn-id",
      notifyThreadId: "parent",
      revision: 1,
      deliveryState: "watching",
      deadline: Date.now() + 60_000,
      members: [
        {
          threadId: "child",
          requestedTurnId: "turn-old",
          label: "child",
          state: "running",
          lastObservedAt: new Date().toISOString(),
        },
      ],
    });
    const fake = runtime({
      child: { status: "completed", turnId: "turn-old" },
      parent: { status: "idle" },
    });
    const restarted = new DelegationWatchService(fake, {
      pollIntervalMs: POLL_MS,
      restoreGraceMs: GRACE_MS,
      setStore,
      updateRecoveryProbe: (threadId) => (threadId === "child" ? { status: "resumed" } : null),
    });
    try {
      await vi.advanceTimersByTimeAsync(POLL_MS * 2);
      expect(fake.sent).toHaveLength(1);
      expect(fake.sent[0]!.message).toContain("memberInterrupted");
      expect(fake.sent[0]!.message).toContain("without returning its ID");
    } finally {
      restarted.close();
    }
  });

  it("defers a stale pre-restart terminal read for a single watch until resumedTurnId is observed", async () => {
    const store = memoryStore();
    const fake = runtime({
      child: { status: "running", turnId: "turn-old" },
      parent: { status: "idle" },
    });
    const first = service(fake, store);
    await first.watch({ threadId: "child", notifyThreadId: "parent", timeoutMs: 60_000 });
    first.close();

    fake.update("child", { status: "completed", turnId: "turn-old" });
    const restarted = new DelegationWatchService(fake, {
      pollIntervalMs: POLL_MS,
      restoreGraceMs: GRACE_MS,
      store,
      updateRecoveryProbe: (threadId) =>
        threadId === "child" ? { status: "resumed", resumedTurnId: "turn-new" } : null,
    });
    try {
      await vi.advanceTimersByTimeAsync(POLL_MS * 2);
      expect(fake.sent).toEqual([]);

      fake.update("child", { status: "completed", turnId: "turn-new" });
      await vi.advanceTimersByTimeAsync(POLL_MS * 2);
      expect(fake.sent).toHaveLength(1);
      expect(parseThreadWatchNotice(fake.sent[0]!.message)).toMatchObject([
        { threadId: "child", outcome: "completed" },
      ]);
    } finally {
      restarted.close();
    }
  });

  it("reads the resumedTurnId from history when a later turn already completed on a single watch", async () => {
    const store = memoryStore();
    const fake = runtime({
      child: { status: "running", turnId: "turn-old" },
      parent: { status: "idle" },
    });
    const first = service(fake, store);
    await first.watch({ threadId: "child", notifyThreadId: "parent", timeoutMs: 60_000 });
    first.close();

    fake.read.mockImplementation(async (input: { threadId: string; view?: string }) => {
      if (input.threadId === "parent") {
        return {
          threadId: "parent",
          harnessId: "codex",
          status: "idle",
          progress: [],
          result: { availability: "pending" },
        } as DelegationThreadSnapshot;
      }
      if (input.view === "messages") {
        return {
          threadId: "child",
          harnessId: "pi",
          status: "completed",
          from: 1,
          to: 3,
          turns: [
            { turnNumber: 1, turnId: "turn-old", status: "completed" },
            { turnNumber: 2, turnId: "turn-R", status: "failed" },
            { turnNumber: 3, turnId: "turn-Q", status: "completed" },
          ],
          progress: [],
          result: { availability: "ready" },
        } as DelegationThreadSnapshot;
      }
      return {
        threadId: "child",
        harnessId: "pi",
        status: "completed",
        turn: { turnId: "turn-Q", status: "completed" },
        progress: [],
        result: { availability: "ready" },
      } as DelegationThreadSnapshot;
    });

    const restarted = new DelegationWatchService(fake, {
      pollIntervalMs: POLL_MS,
      restoreGraceMs: GRACE_MS,
      store,
      updateRecoveryProbe: (threadId) =>
        threadId === "child" ? { status: "resumed", resumedTurnId: "turn-R" } : null,
    });
    try {
      await vi.advanceTimersByTimeAsync(POLL_MS * 2);
      expect(fake.sent).toHaveLength(1);
      expect(parseThreadWatchNotice(fake.sent[0]!.message)).toMatchObject([
        { threadId: "child", outcome: "failed" },
      ]);
      expect(store.records.size).toBe(0);
    } finally {
      restarted.close();
    }
  });

  it("times out a single watch at its deadline when resumedTurnId never appears", async () => {
    const store = memoryStore();
    const fake = runtime({
      child: { status: "running", turnId: "turn-old" },
      parent: { status: "idle" },
    });
    const first = service(fake, store);
    await first.watch({ threadId: "child", notifyThreadId: "parent", timeoutMs: 5_000 });
    first.close();

    fake.update("child", { status: "completed", turnId: "turn-Q" });
    const restarted = new DelegationWatchService(fake, {
      pollIntervalMs: POLL_MS,
      restoreGraceMs: GRACE_MS,
      store,
      updateRecoveryProbe: (threadId) =>
        threadId === "child" ? { status: "resumed", resumedTurnId: "turn-missing" } : null,
    });
    try {
      await vi.advanceTimersByTimeAsync(POLL_MS * 2);
      expect(fake.sent).toEqual([]);

      await vi.advanceTimersByTimeAsync(5_000);
      expect(fake.sent).toHaveLength(1);
      expect(parseThreadWatchNotice(fake.sent[0]!.message)).toMatchObject([
        { threadId: "child", outcome: "timedOut" },
      ]);
    } finally {
      restarted.close();
    }
  });
});
