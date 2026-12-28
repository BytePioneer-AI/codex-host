import { parseThreadWatchNotice } from "@codexhost/shared-contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  DelegationControlError,
  type DelegationPendingQuestion,
  type DelegationThreadSnapshot,
  type DelegationThreadStatus,
  type ThreadSendInput,
} from "../src/delegation-types.js";
import {
  DelegationWatchService,
  MAX_MAILBOX_BYTES_PER_THREAD,
  MAX_MAILBOX_MESSAGES_PER_THREAD,
} from "../src/delegation-watch.js";

const POLL_MS = 1_000;

/** A fake Runtime whose Threads are driven by the test. */
function runtime(
  threads: Record<string, { status: DelegationThreadStatus; turnId?: string; title?: string }>,
  pending: Record<string, DelegationPendingQuestion[]> = {},
) {
  const sent: ThreadSendInput[] = [];
  const sendFailures: DelegationControlError[] = [];
  const readFailure: { current?: DelegationControlError } = {};
  const read = vi.fn(async ({ threadId }: { threadId: string }) => {
    if (readFailure.current) throw readFailure.current;
    const thread = threads[threadId];
    if (!thread) throw new DelegationControlError("THREAD_NOT_FOUND", "Thread was not found");
    const turnId = thread.turnId ?? `turn-${threadId}`;
    return {
      threadId,
      harnessId: "pi",
      status: thread.status,
      ...(thread.title ? { title: thread.title } : {}),
      turn: { turnId, status: thread.status },
      progress: [],
      result: { availability: "pending" },
      ...(pending[threadId] ? { pendingQuestions: pending[threadId] } : {}),
    } as DelegationThreadSnapshot;
  });
  const send = vi.fn(async (input: ThreadSendInput) => {
    const failure = sendFailures.shift();
    if (failure) throw failure;
    sent.push(input);
    return {
      threadId: input.threadId,
      turnId: "notified-turn",
      harnessId: "codex" as const,
      status: "running" as const,
      next: { read: "read", wait: "wait" },
    };
  });
  const update = (
    threadId: string,
    patch: { status?: DelegationThreadStatus; turnId?: string; title?: string },
  ) => Object.assign(threads[threadId] ?? {}, patch);
  return { threads, sent, sendFailures, readFailure, read, send, update };
}

const busy = () => new DelegationControlError("THREAD_BUSY", "Thread already has an active Turn");

describe("DelegationWatchService", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it.each(["completed", "failed", "interrupted"] as const)(
    "notifies the subscriber once when the watched Turn is %s",
    async (status) => {
      const fake = runtime({ child: { status: "running" }, parent: { status: "completed" } });
      const service = new DelegationWatchService(fake, { pollIntervalMs: POLL_MS });
      await expect(
        service.watch({ threadId: "child", notifyThreadId: "parent", timeoutMs: 60_000 }),
      ).resolves.toMatchObject({ state: "watching", status: "running" });

      await vi.advanceTimersByTimeAsync(POLL_MS);
      expect(fake.sent).toEqual([]);

      fake.update("child", { status: status });
      await vi.advanceTimersByTimeAsync(POLL_MS);
      expect(fake.sent).toHaveLength(1);
      expect(fake.sent[0]?.threadId).toBe("parent");
      expect(parseThreadWatchNotice(fake.sent[0]?.message ?? "")).toEqual([
        { threadId: "child", label: "child", outcome: status },
      ]);
      expect(fake.sent[0]?.message).toContain("Read each Thread's result, then continue your task");

      // The terminal state stays readable, but the one-shot watch is gone.
      await vi.advanceTimersByTimeAsync(POLL_MS * 10);
      expect(fake.sent).toHaveLength(1);
      await expect(service.watches()).resolves.toEqual({ watches: [] });
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it.each(["审查最近PR · 委派", undefined])(
    "uses the observed title as the link label, falling back to the Thread id (%s)",
    async (title) => {
      const fake = runtime({ child: { status: "running" }, parent: { status: "completed" } });
      const service = new DelegationWatchService(fake, { pollIntervalMs: POLL_MS });
      await service.watch({ threadId: "child", notifyThreadId: "parent", timeoutMs: 60_000 });
      fake.update("child", { status: "completed", ...(title ? { title } : {}) });

      await vi.advanceTimersByTimeAsync(POLL_MS);
      expect(parseThreadWatchNotice(fake.sent[0]?.message ?? "")).toEqual([
        { threadId: "child", label: title ?? "child", outcome: "completed" },
      ]);
      expect(fake.sent[0]?.message).toContain(`- [${title ?? "child"}](thread://child): completed`);
    },
  );

  it("shortens a historical title only in the notification, without changing the Thread", async () => {
    const title = "summary-row · " + "父会话首条消息".repeat(10);
    const fake = runtime({ child: { status: "running", title }, parent: { status: "completed" } });
    const service = new DelegationWatchService(fake, { pollIntervalMs: POLL_MS });
    await service.watch({ threadId: "child", notifyThreadId: "parent", timeoutMs: 60_000 });
    fake.update("child", { status: "completed" });

    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(parseThreadWatchNotice(fake.sent[0]?.message ?? "")).toEqual([
      {
        threadId: "child",
        label: "summary-row · " + "父会话首条消息".repeat(3).slice(0, 20) + "…",
        outcome: "completed",
      },
    ]);
    expect(fake.threads.child?.title).toBe(title);
  });

  it("keeps a notification pending while the subscriber is busy", async () => {
    const fake = runtime({ child: { status: "running" }, parent: { status: "running" } });
    const service = new DelegationWatchService(fake, { pollIntervalMs: POLL_MS });
    await service.watch({ threadId: "child", notifyThreadId: "parent", timeoutMs: 60_000 });
    expect(service.suppressesTurnNotification("parent", "draft", "completed")).toBe(true);
    expect(service.suppressesTurnNotification("parent", "draft", "failed")).toBe(false);
    expect(service.suppressesTurnNotification("child", "turn-child", "failed")).toBe(true);
    fake.update("child", { status: "failed" });
    fake.sendFailures.push(busy(), busy());

    await vi.advanceTimersByTimeAsync(POLL_MS * 2);
    expect(fake.sent).toEqual([]);
    await expect(service.watches()).resolves.toMatchObject({
      watches: [{ threadId: "child", state: "pendingDelivery", outcome: "failed" }],
    });
    expect(service.suppressesTurnNotification("parent", "draft", "completed")).toBe(true);
    expect(service.suppressesTurnNotification("child", "turn-child", "failed")).toBe(true);
    expect(service.suppressesTurnNotification("child", "later", "completed")).toBe(false);

    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(fake.sent).toHaveLength(1);
    await expect(service.watches()).resolves.toEqual({ watches: [] });
    // The completion event can arrive after the poll has both observed and delivered the failure.
    expect(service.suppressesTurnNotification("child", "turn-child", "failed")).toBe(true);
    expect(service.suppressesTurnNotification("child", "later", "failed")).toBe(false);
    expect(service.suppressesTurnNotification("parent", "final", "completed")).toBe(false);
  });

  it("does not register a watch for a Thread that is not running", async () => {
    const fake = runtime({ child: { status: "failed" }, parent: { status: "completed" } });
    const service = new DelegationWatchService(fake, { pollIntervalMs: POLL_MS });
    await expect(
      service.watch({ threadId: "child", notifyThreadId: "parent", timeoutMs: 60_000 }),
    ).resolves.toMatchObject({ state: "alreadyTerminal", status: "failed" });
    await vi.advanceTimersByTimeAsync(POLL_MS * 5);
    expect(fake.send).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("reports an existing Question immediately and preserves a watch that skips it", async () => {
    const question: DelegationPendingQuestion = {
      kind: "requestUserInput",
      interactionId: "interaction-1",
      turnId: "turn-child",
      request: {
        questions: [{ id: "decision", question: "Continue?", options: [{ label: "Continue" }] }],
      },
    };
    const fake = runtime(
      { child: { status: "running" }, parent: { status: "running" } },
      {
        child: [question],
      },
    );
    const service = new DelegationWatchService(fake, { pollIntervalMs: POLL_MS });
    const input = { threadId: "child", notifyThreadId: "parent", timeoutMs: 60_000 };
    await expect(service.watch(input)).resolves.toMatchObject({
      state: "alreadyNeedsInput",
      status: "running",
      pendingQuestions: [question],
    });
    await vi.advanceTimersByTimeAsync(POLL_MS * 5);
    expect(fake.send).not.toHaveBeenCalled();
    await expect(service.watches()).resolves.toEqual({ watches: [] });
    expect(vi.getTimerCount()).toBe(0);

    await expect(
      service.watch({ ...input, skipQuestions: [question.interactionId] }),
    ).resolves.toMatchObject({
      state: "watching",
    });
    const registered = await service.watches();
    await expect(service.watch(input)).resolves.toMatchObject({ state: "alreadyNeedsInput" });
    await expect(service.watches()).resolves.toEqual(registered);

    fake.update("parent", { status: "completed" });
    fake.update("child", { status: "completed" });
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(fake.sent).toHaveLength(1);
    expect(parseThreadWatchNotice(fake.sent[0]!.message)?.[0]).toMatchObject({
      outcome: "completed",
    });
  });

  it.each(["completed", "needsInput", "timedOut"] as const)(
    "skips known pending Questions and notifies once for %s",
    async (outcome) => {
      const question: DelegationPendingQuestion = {
        kind: "requestUserInputAsync",
        interactionId: "known-1",
        turnId: "turn-child",
        request: { title: "Continue?" },
      };
      const pending = { child: [question, { ...question, interactionId: "known-2" }] };
      const fake = runtime(
        { child: { status: "running" }, parent: { status: "completed" } },
        pending,
      );
      const service = new DelegationWatchService(fake, { pollIntervalMs: POLL_MS });
      const input = { threadId: "child", notifyThreadId: "parent", timeoutMs: POLL_MS * 2 };
      await expect(service.watch({ ...input, skipQuestions: ["known-1"] })).resolves.toMatchObject({
        state: "alreadyNeedsInput",
        pendingQuestions: pending.child,
      });
      if (outcome === "needsInput") pending.child.pop();
      await expect(
        service.watch({ ...input, skipQuestions: pending.child.map((q) => q.interactionId) }),
      ).resolves.toMatchObject({ state: "watching" });
      await vi.advanceTimersByTimeAsync(POLL_MS);
      expect(fake.sent).toEqual([]);

      if (outcome === "completed") fake.update("child", { status: "completed" });
      if (outcome === "needsInput") pending.child.push({ ...question, interactionId: "known-2" });
      await vi.advanceTimersByTimeAsync(POLL_MS);
      expect(fake.sent).toHaveLength(1);
      const notice = parseThreadWatchNotice(fake.sent[0]!.message)?.[0];
      expect(notice).toMatchObject({ threadId: "child", outcome });
      if (outcome === "needsInput") {
        expect
          .soft(notice?.note)
          .toContain("`codexhost thread watch child --skip-question known-1`");
        expect
          .soft(notice?.note)
          .toContain(
            "`codexhost thread watch child --skip-question known-1 --skip-question known-2`",
          );
      }
      await expect(service.watches()).resolves.toEqual({ watches: [] });
    },
  );

  it.each(["requestUserInput", "requestUserInputAsync"] as const)(
    "notifies %s once with the request and Turn identity",
    async (kind) => {
      const pending: Record<string, DelegationPendingQuestion[]> = { child: [] };
      const fake = runtime(
        { child: { status: "running" }, parent: { status: "running" } },
        pending,
      );
      const service = new DelegationWatchService(fake, { pollIntervalMs: POLL_MS });
      await expect(
        service.watch({ threadId: "child", notifyThreadId: "parent", timeoutMs: 60_000 }),
      ).resolves.toMatchObject({ state: "watching" });
      await vi.advanceTimersByTimeAsync(POLL_MS);
      expect(fake.sent).toEqual([]);

      // The Question arrives while the watch is already registered.
      pending.child = [
        {
          kind,
          interactionId: "interaction-1",
          turnId: "turn-child",
          request:
            kind === "requestUserInputAsync"
              ? { title: "Continue?", options: ["Continue"] }
              : {
                  questions: [
                    { id: "decision", question: "Continue?", options: [{ label: "Continue" }] },
                  ],
                },
        },
      ];
      await vi.advanceTimersByTimeAsync(POLL_MS);
      expect(fake.sent).toHaveLength(1);
      expect(fake.sent[0]?.message).toContain("request interaction-1, Turn turn-child");
      expect(fake.sent[0]?.message).toContain("codexhost thread answer");
      expect(fake.sent[0]?.message).toContain("do not ask the user the same Question");
      expect(fake.sent[0]?.message).toContain(
        "`codexhost thread watch child --skip-question interaction-1`",
      );
      expect(fake.sent[0]?.message).toContain("Add `--skip-question <id>` for each other Question");
      await expect(service.watches()).resolves.toEqual({ watches: [] });
      expect(service.suppressesTurnNotification("child", "turn-child", "completed")).toBe(false);
      expect(service.suppressesTurnNotification("parent", "final", "completed")).toBe(false);

      // One-shot: the same Question does not notify twice.
      await vi.advanceTimersByTimeAsync(POLL_MS * 5);
      expect(fake.sent).toHaveLength(1);
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it("reports timedOut when the Thread never reaches a terminal state", async () => {
    const fake = runtime({ child: { status: "running" }, parent: { status: "completed" } });
    const service = new DelegationWatchService(fake, { pollIntervalMs: POLL_MS });
    await service.watch({ threadId: "child", notifyThreadId: "parent", timeoutMs: 29 * 60_000 });

    await vi.advanceTimersByTimeAsync(28 * 60_000);
    expect(fake.sent).toEqual([]);
    await vi.advanceTimersByTimeAsync(60_000 + POLL_MS);
    expect(fake.sent).toHaveLength(1);
    expect(parseThreadWatchNotice(fake.sent[0]?.message ?? "")).toEqual([
      {
        threadId: "child",
        label: "child",
        outcome: "timedOut",
        note: "Not stopped after 29 min; run 'codexhost thread watch' again to keep waiting.",
      },
    ]);
  });

  it("states a timeout shorter than a minute in seconds", async () => {
    const fake = runtime({ child: { status: "running" }, parent: { status: "completed" } });
    const service = new DelegationWatchService(fake, { pollIntervalMs: POLL_MS });
    await service.watch({ threadId: "child", notifyThreadId: "parent", timeoutMs: 15_000 });

    await vi.advanceTimersByTimeAsync(15_000 + POLL_MS);
    expect(parseThreadWatchNotice(fake.sent[0]?.message ?? "")).toEqual([
      {
        threadId: "child",
        label: "child",
        outcome: "timedOut",
        note: "Not stopped after 15 s; run 'codexhost thread watch' again to keep waiting.",
      },
    ]);
  });

  it("waits out a replacement Turn and notifies once when the Thread stops", async () => {
    const fake = runtime({
      child: { status: "running", turnId: "turn-1" },
      parent: { status: "completed" },
    });
    const service = new DelegationWatchService(fake, { pollIntervalMs: POLL_MS });
    await service.watch({ threadId: "child", notifyThreadId: "parent", timeoutMs: 60_000 });
    fake.update("child", { turnId: "turn-2" });
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(fake.sent).toEqual([]);

    fake.update("child", { status: "completed" });
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(fake.sent).toHaveLength(1);
    expect(parseThreadWatchNotice(fake.sent[0]?.message ?? "")).toEqual([
      { threadId: "child", label: "child", outcome: "completed" },
    ]);
  });

  it("notifies once when the same pair is registered again for a new Turn", async () => {
    const fake = runtime({
      child: { status: "running", turnId: "turn-1" },
      parent: { status: "completed" },
    });
    const service = new DelegationWatchService(fake, { pollIntervalMs: POLL_MS });
    await service.watch({ threadId: "child", notifyThreadId: "parent", timeoutMs: 60_000 });
    fake.update("child", { turnId: "turn-2" });
    await expect(
      service.watch({ threadId: "child", notifyThreadId: "parent", timeoutMs: 5_000 }),
    ).resolves.toMatchObject({ state: "watching", status: "running", timeoutMs: 60_000 });
    await expect(service.watches()).resolves.toMatchObject({
      watches: [{ threadId: "child", notifyThreadId: "parent", state: "watching" }],
    });

    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(fake.sent).toEqual([]);
    fake.update("child", { status: "completed" });
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(fake.sent).toHaveLength(1);
    expect(parseThreadWatchNotice(fake.sent[0]?.message ?? "")).toEqual([
      { threadId: "child", label: "child", outcome: "completed" },
    ]);
  });

  it("merges notifications due together for one subscriber into one Turn", async () => {
    const fake = runtime({
      a: { status: "running" },
      b: { status: "running" },
      parent: { status: "completed" },
    });
    const service = new DelegationWatchService(fake, { pollIntervalMs: POLL_MS });
    await service.watch({ threadId: "a", notifyThreadId: "parent", timeoutMs: 60_000 });
    await service.watch({ threadId: "b", notifyThreadId: "parent", timeoutMs: 60_000 });
    fake.update("a", { status: "completed" });
    fake.update("b", { status: "failed" });
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(fake.sent).toHaveLength(1);
    expect(parseThreadWatchNotice(fake.sent[0]?.message ?? "")).toEqual([
      { threadId: "a", label: "a", outcome: "completed" },
      { threadId: "b", label: "b", outcome: "failed" },
    ]);
  });

  it("sends a mailbox message at once when the Thread is free", async () => {
    const fake = runtime({ coord: { status: "completed" } });
    const service = new DelegationWatchService(fake, { pollIntervalMs: POLL_MS });
    await expect(
      service.mail({ threadId: "coord", message: "progress", from: "line" }),
    ).resolves.toMatchObject({ delivery: "started", turnId: "notified-turn" });
    expect(fake.sent).toEqual([{ threadId: "coord", message: "progress" }]);
    await expect(service.watches()).resolves.toEqual({ watches: [] });
  });

  it("keeps mailbox messages for a busy Thread and delivers them with due notices as one Turn", async () => {
    const senderId = "line）%";
    const fake = runtime({
      coord: { status: "running" },
      [senderId]: { status: "running", title: "权限主包" },
      child: { status: "running" },
    });
    const service = new DelegationWatchService(fake, { pollIntervalMs: POLL_MS });
    await service.watch({ threadId: "child", notifyThreadId: "coord", timeoutMs: 60_000 });
    fake.sendFailures.push(busy());
    await expect(
      service.mail({ threadId: "coord", message: "first", from: senderId }),
    ).resolves.toMatchObject({ delivery: "mailbox", status: "running" });
    // Something is already waiting, so the second message joins it without a send attempt.
    await service.mail({ threadId: "coord", message: "second\nline two" });
    await expect(service.watches()).resolves.toMatchObject({
      watches: [
        { threadId: "child", state: "watching" },
        { threadId: "coord", state: "pendingDelivery", message: "first", from: senderId },
        { threadId: "coord", state: "pendingDelivery", message: "second\nline two" },
      ],
    });

    fake.update("child", { status: "completed" });
    fake.sendFailures.push(busy(), busy());
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(fake.sent).toEqual([]);

    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(fake.sent).toHaveLength(1);
    expect(fake.sent[0]?.threadId).toBe("coord");
    expect(fake.sent[0]?.message).toBe(
      [
        "[codexhost mailbox] Messages sent to you while you were busy, oldest first:",
        "",
        "--- From [权限主包](thread://line%EF%BC%89%25), sent 2 s ago ---",
        "first",
        "",
        "--- From an unidentified sender, sent 2 s ago ---",
        "second",
        "line two",
        "",
        "[codexhost thread watch] Read each Thread's result, then continue your task:",
        "",
        "- [child](thread://child): completed",
      ].join("\n"),
    );
    await expect(service.watches()).resolves.toEqual({ watches: [] });
  });

  it("watches the Turn that delivers a kept message, even one that ends at once", async () => {
    const fake = runtime({ coord: { status: "running" }, line: { status: "running" } });
    const service = new DelegationWatchService(fake, { pollIntervalMs: POLL_MS });
    fake.sendFailures.push(busy());
    await expect(
      service.mail({
        threadId: "coord",
        message: "please decide",
        from: "line",
        watch: { notifyThreadId: "line", timeoutMs: 60_000 },
      }),
    ).resolves.toMatchObject({
      delivery: "mailbox",
      watch: { state: "afterDelivery", notifyThreadId: "line", timeoutMs: 60_000 },
    });
    expect(service.suppressesTurnNotification("coord", "previous", "completed")).toBe(true);
    expect(service.suppressesTurnNotification("coord", "previous", "failed")).toBe(false);
    // Delivered once the running Turn ends; the delivered Turn is over before anything reads it.
    fake.update("coord", { status: "completed" });
    await vi.advanceTimersByTimeAsync(POLL_MS * 2);
    expect(fake.sent.map(({ threadId }) => threadId)).toEqual(["coord", "line"]);
    expect(parseThreadWatchNotice(fake.sent[1]?.message ?? "")).toEqual([
      { threadId: "coord", label: "coord", outcome: "completed" },
    ]);
  });

  it("stops notifying a Thread whose work was handed over, keeping its mailbox and the watched work", async () => {
    const fake = runtime({
      old: { status: "running" },
      new: { status: "completed" },
      coord: { status: "running" },
      child1: { status: "running" },
      child2: { status: "running" },
      child3: { status: "running" },
    });
    const service = new DelegationWatchService(fake, { pollIntervalMs: POLL_MS });
    for (const [threadId, notifyThreadId] of [
      ["child1", "old"],
      ["child2", "old"],
      ["child3", "old"],
      ["child1", "new"],
    ] as const)
      await service.watch({ threadId, notifyThreadId, timeoutMs: 60_000 });
    fake.sendFailures.push(busy());
    await service.mail({ threadId: "old", message: "for old", from: "coord" });
    fake.sendFailures.push(busy());
    await service.mail({
      threadId: "coord",
      message: "from old",
      from: "old",
      watch: { notifyThreadId: "old", timeoutMs: 60_000 },
    });
    // child2's notification is due but waits while old is busy.
    fake.update("child2", { status: "completed" });
    fake.sendFailures.push(...Array.from({ length: 8 }, busy));
    await vi.advanceTimersByTimeAsync(POLL_MS);
    fake.sendFailures.length = 0;

    await expect(service.unwatch({ notifyThreadId: "old", threadId: "child3" })).resolves.toEqual({
      notifyThreadId: "old",
      threadId: "child3",
      removed: [{ threadId: "child3", state: "watching" }],
      inFlight: [],
    });
    await expect(service.unwatch({ notifyThreadId: "old" })).resolves.toEqual({
      notifyThreadId: "old",
      removed: [
        { threadId: "child1", state: "watching" },
        { threadId: "child2", state: "pendingDelivery" },
        { threadId: "coord", state: "afterDelivery" },
      ],
      inFlight: [],
    });

    for (const threadId of ["child1", "child3", "coord"])
      fake.update(threadId, { status: "completed" });
    await vi.advanceTimersByTimeAsync(POLL_MS * 3);
    const byThread = Object.fromEntries(
      fake.sent.map(({ threadId, message }) => [threadId, message]),
    );
    expect(Object.keys(byThread).sort()).toEqual(["coord", "new", "old"]);
    expect(byThread.old).toContain("for old");
    expect(parseThreadWatchNotice(byThread.old ?? "")).toBeUndefined();
    expect(byThread.coord).toContain("from old");
    expect(parseThreadWatchNotice(byThread.new ?? "")).toEqual([
      { threadId: "child1", label: "child1", outcome: "completed" },
    ]);
    await expect(service.watches()).resolves.toEqual({ watches: [] });
  });

  it("reports client event appends as inFlight during unwatch and clears delivering on failure", async () => {
    const fake = runtime({ child: { status: "running" } });
    const appendStarted = Promise.withResolvers<void>();
    const appendFinish = Promise.withResolvers<void>();
    const append = vi.fn(async () => {
      appendStarted.resolve();
      await appendFinish.promise;
    });
    const service = new DelegationWatchService(fake, {
      pollIntervalMs: POLL_MS,
      clientEvents: { append },
    });
    try {
      await service.watch({ threadId: "child", notifyThreadId: "client:bot", timeoutMs: 60_000 });
      expect(service.suppressesTurnNotification("child", "turn-child", "completed")).toBe(false);
      fake.update("child", { status: "completed" });
      const tick = vi.advanceTimersByTimeAsync(POLL_MS);
      await appendStarted.promise;

      await expect(service.unwatch({ notifyThreadId: "client:bot" })).resolves.toEqual({
        notifyThreadId: "client:bot",
        removed: [],
        inFlight: [{ threadId: "child" }],
      });

      appendFinish.reject(new Error("log write failed"));
      await tick;

      await expect(service.unwatch({ notifyThreadId: "client:bot" })).resolves.toEqual({
        notifyThreadId: "client:bot",
        removed: [{ threadId: "child", state: "pendingDelivery" }],
        inFlight: [],
      });
      await expect(service.watches()).resolves.toEqual({ watches: [] });
    } finally {
      service.close();
    }
  });

  it("reuses the existing watch timeoutMs when a direct mailbox send already has an active watch", async () => {
    const fake = runtime({ coord: { status: "running" }, line: { status: "running" } });
    const service = new DelegationWatchService(fake, { pollIntervalMs: POLL_MS });
    await service.watch({ threadId: "coord", notifyThreadId: "line", timeoutMs: 60_000 });
    await expect(
      service.mail({
        threadId: "coord",
        message: "follow up",
        from: "line",
        watch: { notifyThreadId: "line", timeoutMs: 5_000 },
      }),
    ).resolves.toMatchObject({
      delivery: "started",
      watch: { state: "watching", notifyThreadId: "line", timeoutMs: 60_000 },
    });
  });

  it("reports a mailbox watch that cannot be registered without holding the message", async () => {
    const fake = runtime({ coord: { status: "completed" } });
    const service = new DelegationWatchService(fake, { pollIntervalMs: POLL_MS });
    await expect(
      service.mail({
        threadId: "coord",
        message: "hi",
        watch: { notifyThreadId: "", timeoutMs: 60_000 },
      }),
    ).resolves.toMatchObject({
      delivery: "started",
      watch: { state: "notRegistered", reason: expect.stringContaining("Notified Thread") },
    });
    expect(fake.sent).toHaveLength(1);
  });

  it("keeps a mailbox message while an interrupt has stopped the Thread but not resent yet", async () => {
    const fake = runtime({ coord: { status: "completed" } });
    const service = new DelegationWatchService(fake, { pollIntervalMs: POLL_MS });
    await service.holdNotifications("coord", async () => {
      await expect(service.mail({ threadId: "coord", message: "late" })).resolves.toMatchObject({
        delivery: "mailbox",
      });
      await vi.advanceTimersByTimeAsync(POLL_MS);
      expect(fake.sent).toEqual([]);
    });
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(fake.sent).toHaveLength(1);
  });

  it("returns send failures other than THREAD_BUSY instead of keeping the message", async () => {
    const fake = runtime({ coord: { status: "running" } });
    const service = new DelegationWatchService(fake, { pollIntervalMs: POLL_MS });
    fake.sendFailures.push(new DelegationControlError("DELEGATION_FAILED", "Thread is read-only"));
    await expect(service.mail({ threadId: "coord", message: "hi" })).rejects.toMatchObject({
      code: "DELEGATION_FAILED",
    });
    await expect(service.watches()).resolves.toEqual({ watches: [] });
  });

  it("rejects mailbox writes once a recipient reaches the pending message count limit", async () => {
    const fake = runtime({ coord: { status: "running" }, other: { status: "running" } });
    const service = new DelegationWatchService(fake, { pollIntervalMs: POLL_MS });
    fake.sendFailures.push(busy());
    for (let index = 0; index < MAX_MAILBOX_MESSAGES_PER_THREAD; index += 1) {
      await expect(
        service.mail({ threadId: "coord", message: `msg-${index}` }),
      ).resolves.toMatchObject({ delivery: "mailbox" });
    }
    await expect(service.mail({ threadId: "coord", message: "overflow" })).rejects.toMatchObject({
      code: "MAILBOX_FULL",
    });
    // Another recipient has its own mailbox quota.
    fake.sendFailures.push(busy());
    await expect(service.mail({ threadId: "other", message: "ok" })).resolves.toMatchObject({
      delivery: "mailbox",
    });
    // Once delivered, the recipient accepts new mailbox messages again.
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(fake.sent.map(({ threadId }) => threadId)).toEqual(["coord", "other"]);
    fake.sendFailures.push(busy());
    await expect(service.mail({ threadId: "coord", message: "fresh" })).resolves.toMatchObject({
      delivery: "mailbox",
    });
  });

  it("rejects mailbox writes that would exceed the per-recipient UTF-8 byte limit", async () => {
    const fake = runtime({ coord: { status: "running" } });
    const service = new DelegationWatchService(fake, { pollIntervalMs: POLL_MS });
    fake.sendFailures.push(busy());
    // Multi-byte UTF-8 characters count by encoded byte length, not UTF-16 code units.
    const filler = "你".repeat(Math.floor(MAX_MAILBOX_BYTES_PER_THREAD / 3) - 1);
    await expect(service.mail({ threadId: "coord", message: filler })).resolves.toMatchObject({
      delivery: "mailbox",
    });
    await expect(service.mail({ threadId: "coord", message: "123456" })).rejects.toMatchObject({
      code: "MAILBOX_FULL",
    });
    const { watches } = await service.watches();
    expect(watches).toHaveLength(1);
    expect(watches[0]?.message).toBe(filler);
  });

  it("marks expired pending deliveries undeliverable before sending", async () => {
    const fake = runtime({ coord: { status: "running" } });
    const service = new DelegationWatchService(fake, { pollIntervalMs: POLL_MS });
    fake.sendFailures.push(busy(), busy());
    await expect(service.mail({ threadId: "coord", message: "stale" })).resolves.toMatchObject({
      delivery: "mailbox",
    });
    // Drain the immediate nudge while busy so only the regular poll remains.
    await vi.advanceTimersByTimeAsync(0);
    expect(fake.sent).toEqual([]);

    // Advance just shy of 6 hours, reject once more while busy, then add a fresh message.
    fake.sendFailures.push(busy(), busy());
    vi.setSystemTime(Date.now() + 6 * 60 * 60_000 - 1_500);
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(fake.sent).toEqual([]);
    await expect(service.mail({ threadId: "coord", message: "fresh" })).resolves.toMatchObject({
      delivery: "mailbox",
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(fake.sent).toEqual([]);

    // Cross the first message's 6-hour deadline before the Thread becomes free.
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(fake.sent).toHaveLength(1);
    expect(fake.sent[0]?.message).toContain("fresh");
    expect(fake.sent[0]?.message).not.toContain("stale");
    await expect(service.watches()).resolves.toMatchObject({
      watches: [
        {
          threadId: "coord",
          state: "undeliverable",
          message: "stale",
          reason: expect.stringContaining("delivery window ended"),
        },
      ],
    });
  });

  it("treats a repeated registration as the same watch", async () => {
    const fake = runtime({ child: { status: "running" }, parent: { status: "completed" } });
    const service = new DelegationWatchService(fake, { pollIntervalMs: POLL_MS });
    await service.watch({ threadId: "child", notifyThreadId: "parent", timeoutMs: 60_000 });
    await expect(
      service.watch({ threadId: "child", notifyThreadId: "parent", timeoutMs: 5_000 }),
    ).resolves.toMatchObject({ state: "watching", timeoutMs: 60_000 });
    await expect(service.watches()).resolves.toMatchObject({ watches: [{ threadId: "child" }] });
    fake.update("child", { status: "completed" });
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(fake.sent).toHaveLength(1);
  });

  it("delivers each registration when the pair is watched again after a stop", async () => {
    const fake = runtime({
      child: { status: "running", turnId: "turn-1" },
      parent: { status: "running" },
    });
    const service = new DelegationWatchService(fake, { pollIntervalMs: POLL_MS });
    await service.watch({ threadId: "child", notifyThreadId: "parent", timeoutMs: 60_000 });
    fake.update("child", { status: "failed" });
    fake.sendFailures.push(busy());
    await vi.advanceTimersByTimeAsync(POLL_MS);
    await expect(service.watches()).resolves.toMatchObject({
      watches: [{ state: "pendingDelivery", outcome: "failed" }],
    });

    // A new run starts while the first notification still waits for the busy subscriber.
    fake.update("child", { status: "running", turnId: "turn-2" });
    fake.sendFailures.push(busy());
    await expect(
      service.watch({ threadId: "child", notifyThreadId: "parent", timeoutMs: 60_000 }),
    ).resolves.toMatchObject({ state: "watching" });
    await vi.advanceTimersByTimeAsync(POLL_MS);
    await expect(service.watches()).resolves.toMatchObject({
      watches: [{ state: "pendingDelivery", outcome: "failed" }, { state: "watching" }],
    });

    fake.update("child", { status: "completed" });
    await vi.advanceTimersByTimeAsync(POLL_MS);
    // Both stops arrive in one message and name their Turns; neither replaces the other.
    expect(fake.sent).toHaveLength(1);
    expect(parseThreadWatchNotice(fake.sent[0]?.message ?? "")).toEqual([
      { threadId: "child", label: "child", outcome: "failed" },
      { threadId: "child", label: "child", outcome: "completed" },
    ]);
    await expect(service.watches()).resolves.toEqual({ watches: [] });
  });

  it("rejects a watch whose target or subscriber does not exist", async () => {
    const fake = runtime({ child: { status: "running" } });
    const service = new DelegationWatchService(fake, { pollIntervalMs: POLL_MS });
    await expect(
      service.watch({ threadId: "missing", notifyThreadId: "child", timeoutMs: 60_000 }),
    ).rejects.toMatchObject({ code: "THREAD_NOT_FOUND" });
    await expect(
      service.watch({ threadId: "child", notifyThreadId: "missing", timeoutMs: 60_000 }),
    ).rejects.toMatchObject({ code: "THREAD_NOT_FOUND" });
    await expect(
      service.watch({ threadId: "child", notifyThreadId: "child", timeoutMs: 60_000 }),
    ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    await expect(
      service.watch({ threadId: "child", notifyThreadId: "other", timeoutMs: 0 }),
    ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    await expect(
      service.watch({ threadId: "child", notifyThreadId: "", timeoutMs: 60_000 }),
    ).rejects.toMatchObject({
      code: "INVALID_ARGUMENT",
      message: expect.stringContaining("--notify"),
    });
    await expect(service.watches()).resolves.toEqual({ watches: [] });
  });

  it("keeps an undeliverable notification visible instead of reporting delivery", async () => {
    const fake = runtime({ child: { status: "running" }, parent: { status: "completed" } });
    const service = new DelegationWatchService(fake, { pollIntervalMs: POLL_MS });
    await service.watch({ threadId: "child", notifyThreadId: "parent", timeoutMs: 60_000 });
    const notify = vi.fn();
    expect(service.suppressesTurnNotification("child", "turn-child", "completed", notify)).toBe(
      true,
    );
    fake.update("child", { status: "completed" });
    fake.sendFailures.push(
      new DelegationControlError("DELEGATION_FAILED", "Thread is read-only", { readOnly: true }),
    );
    await vi.advanceTimersByTimeAsync(POLL_MS);
    await expect(service.watches()).resolves.toMatchObject({
      watches: [{ state: "undeliverable", outcome: "completed", reason: "Thread is read-only" }],
    });
    // Nothing left to poll or retry.
    expect(vi.getTimerCount()).toBe(0);
    expect(fake.sent).toEqual([]);
    expect(notify.mock.calls).toEqual([["child", "turn-child", "completed"]]);
  });

  it.each(["before retry", "while rejected", "while unknown"])(
    "handles a suppressed turn when delivery expires %s",
    async (when) => {
      const fake = runtime({ child: { status: "running" }, parent: { status: "completed" } });
      const service = new DelegationWatchService(fake, { pollIntervalMs: POLL_MS });
      const notify = vi.fn();
      const expire = () => vi.setSystemTime(Date.now() + 6 * 60 * 60_000);
      await service.watch({ threadId: "child", notifyThreadId: "parent", timeoutMs: 60_000 });
      expect(service.suppressesTurnNotification("child", "turn-child", "failed", notify)).toBe(
        true,
      );
      fake.update("child", { status: "failed" });
      fake.send.mockImplementationOnce(async () => {
        if (when !== "before retry") expire();
        if (when === "while unknown") throw new Error("Lost acknowledgement");
        throw busy();
      });
      await vi.advanceTimersByTimeAsync(POLL_MS);
      if (when === "before retry") expire();
      await vi.advanceTimersByTimeAsync(POLL_MS * 2);
      expect(fake.send).toHaveBeenCalledOnce();
      expect(notify.mock.calls).toEqual(
        when === "while unknown" ? [] : [["child", "turn-child", "failed"]],
      );
    },
  );

  it("keeps the original notification visible when fallback capacity is exhausted", async () => {
    const fake = runtime({ child: { status: "running" }, parent: { status: "completed" } });
    const service = new DelegationWatchService(fake, { pollIntervalMs: POLL_MS });
    const notify = vi.fn();
    await service.watch({ threadId: "child", notifyThreadId: "parent", timeoutMs: 60_000 });
    const turns = Array.from({ length: 1024 }, (_, index) => `turn-${index}`);
    const suppressed = turns.filter((turn) =>
      service.suppressesTurnNotification("child", turn, "completed", notify),
    );
    expect(suppressed.length).toBeGreaterThan(0);
    expect(suppressed.length).toBeLessThan(turns.length);
    fake.update("child", { status: "completed" });
    fake.sendFailures.push(new DelegationControlError("THREAD_NOT_FOUND", "Missing receiver"));
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(notify.mock.calls.map(([, turn]) => turn)).toEqual(suppressed);
  });

  it("reports a watched Thread that was deleted", async () => {
    const fake = runtime({ child: { status: "running" }, parent: { status: "completed" } });
    const service = new DelegationWatchService(fake, { pollIntervalMs: POLL_MS });
    await service.watch({ threadId: "child", notifyThreadId: "parent", timeoutMs: 60_000 });
    delete fake.threads.child;
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(parseThreadWatchNotice(fake.sent[0]?.message ?? "")).toEqual([
      {
        threadId: "child",
        label: "child",
        outcome: "notFound",
        note: "The Thread no longer exists.",
      },
    ]);
  });

  it("reports unreadable only after reads keep failing", async () => {
    const fake = runtime({ child: { status: "running" }, parent: { status: "completed" } });
    const service = new DelegationWatchService(fake, { pollIntervalMs: POLL_MS });
    await service.watch({ threadId: "child", notifyThreadId: "parent", timeoutMs: 29 * 60_000 });

    // A short outage is not reported.
    fake.readFailure.current = new DelegationControlError("INTERNAL_ERROR", "read failed");
    await vi.advanceTimersByTimeAsync(30_000);
    delete fake.readFailure.current;
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(fake.sent).toEqual([]);

    fake.readFailure.current = new DelegationControlError("INTERNAL_ERROR", "Harness is gone");
    await vi.advanceTimersByTimeAsync(59_000);
    expect(fake.sent).toEqual([]);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(fake.sent).toHaveLength(1);
    expect(parseThreadWatchNotice(fake.sent[0]?.message ?? "")).toEqual([
      {
        threadId: "child",
        label: "child",
        outcome: "unreadable",
        note: "Could not be read for 60 s, so its state is unknown (Harness is gone).",
      },
    ]);
  });

  it("retries a send the Host rejected before starting a Turn", async () => {
    const fake = runtime({ child: { status: "running" }, parent: { status: "completed" } });
    const service = new DelegationWatchService(fake, { pollIntervalMs: POLL_MS });
    await service.watch({ threadId: "child", notifyThreadId: "parent", timeoutMs: 60_000 });
    fake.update("child", { status: "completed" });
    fake.sendFailures.push(
      new DelegationControlError("DELEGATION_FAILED", "turn/start refused", { notStarted: true }),
    );
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(fake.sent).toEqual([]);
    await expect(service.watches()).resolves.toMatchObject({
      watches: [{ state: "pendingDelivery", outcome: "completed" }],
    });

    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(fake.sent).toHaveLength(1);
    await expect(service.watches()).resolves.toEqual({ watches: [] });
  });

  it("does not retry a structured failure that does not prove the Turn never started", async () => {
    const fake = runtime({ child: { status: "running" }, parent: { status: "completed" } });
    const service = new DelegationWatchService(fake, { pollIntervalMs: POLL_MS });
    await service.watch({ threadId: "child", notifyThreadId: "parent", timeoutMs: 60_000 });
    fake.update("child", { status: "completed" });
    // An adapter start whose acknowledgement timed out is wrapped like this.
    fake.sendFailures.push(
      new DelegationControlError(
        "DELEGATION_FAILED",
        "Aqua Harness broker session.execute timed out",
      ),
    );
    await vi.advanceTimersByTimeAsync(POLL_MS * 5);
    expect(fake.send).toHaveBeenCalledOnce();
    const { watches } = await service.watches();
    expect(watches).toMatchObject([{ state: "undeliverable", outcome: "completed" }]);
    expect(watches[0]?.reason).toContain("Delivery outcome unknown");
  });

  it("does not retry a send whose outcome is unknown", async () => {
    const fake = runtime({ child: { status: "running" }, parent: { status: "completed" } });
    const service = new DelegationWatchService(fake, { pollIntervalMs: POLL_MS });
    await service.watch({ threadId: "child", notifyThreadId: "parent", timeoutMs: 60_000 });
    fake.update("child", { status: "completed" });
    fake.send.mockImplementationOnce(async () => {
      throw new Error("Official app-server request timed out");
    });
    await vi.advanceTimersByTimeAsync(POLL_MS * 5);
    expect(fake.send).toHaveBeenCalledOnce();
    const { watches } = await service.watches();
    expect(watches).toMatchObject([{ state: "undeliverable", outcome: "completed" }]);
    expect(watches[0]?.reason).toContain("Delivery outcome unknown");
    expect(watches[0]?.reason).toContain("timed out");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("stops all work when closed", async () => {
    const fake = runtime({ child: { status: "running" }, parent: { status: "completed" } });
    const service = new DelegationWatchService(fake, { pollIntervalMs: POLL_MS });
    await service.watch({ threadId: "child", notifyThreadId: "parent", timeoutMs: 60_000 });
    service.close();
    fake.update("child", { status: "completed" });
    await vi.advanceTimersByTimeAsync(POLL_MS * 5);
    expect(fake.send).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    await expect(
      service.watch({ threadId: "child", notifyThreadId: "parent", timeoutMs: 60_000 }),
    ).rejects.toMatchObject({ code: "INTERNAL_ERROR" });
  });

  it("nudges observation and delivery immediately when a watched or notified Thread becomes idle", async () => {
    const fake = runtime({ child: { status: "running" }, parent: { status: "running" } });
    const service = new DelegationWatchService(fake, { pollIntervalMs: 30_000 });
    await service.watch({ threadId: "child", notifyThreadId: "parent", timeoutMs: 60_000 });
    fake.sendFailures.push(busy());

    fake.update("child", { status: "completed" });
    service.nudge("child");
    await vi.advanceTimersByTimeAsync(1);
    expect(fake.send).toHaveBeenCalledTimes(1);
    expect(fake.sent).toEqual([]);
    await expect(service.watches()).resolves.toMatchObject({
      watches: [{ threadId: "child", state: "pendingDelivery", outcome: "completed" }],
    });

    fake.update("parent", { status: "completed" });
    service.nudge("parent");
    await vi.advanceTimersByTimeAsync(1);
    expect(fake.sent).toHaveLength(1);
    await expect(service.watches()).resolves.toEqual({ watches: [] });
  });

  it("nudges only the matching local watched Thread without re-reading unrelated watched Threads", async () => {
    const fake = runtime({
      childA: { status: "running" },
      childB: { status: "running" },
      parent: { status: "completed" },
    });
    const service = new DelegationWatchService(fake, { pollIntervalMs: 30_000 });
    await service.watch({ threadId: "childA", notifyThreadId: "parent", timeoutMs: 60_000 });
    await service.watch({ threadId: "childB", notifyThreadId: "parent", timeoutMs: 60_000 });
    fake.read.mockClear();

    fake.update("childA", { status: "completed" });
    service.nudge("childA");
    await vi.advanceTimersByTimeAsync(1);
    const readIds = fake.read.mock.calls.map(([input]) => input.threadId);
    expect(readIds).toEqual(["childA"]);
    expect(fake.sent).toHaveLength(1);
    service.close();
  });
});
