import { FakeHarnessAdapter, FakeHarnessSession } from "@codexhost/harness-adapter/testing";
import type { StoredThreadRecordV1 } from "@codexhost/mapping-store";
import {
  harnessIdSchema,
  hostThreadIdSchema,
  hostTurnIdSchema,
  type LoadedSession,
} from "@codexhost/shared-contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DesktopRequestQueue } from "../src/desktop-request-queue.js";
import { ExternalThreadIdleRelease } from "../src/external-thread-idle-release.js";
import type { ExternalThreadRepository } from "../src/external-thread-repository.js";
import { type ExternalThread, ExternalThreadRuntime } from "../src/external-thread-runtime.js";

const MINUTE = 60_000;
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function fixture(options: { otherHarness?: boolean } = {}) {
  const adapter = new FakeHarnessAdapter(harnessIdSchema.parse("pi"));
  const otherAdapter = options.otherHarness
    ? new FakeHarnessAdapter(harnessIdSchema.parse("antigravity"))
    : undefined;
  const opened = await adapter.open({ kind: "create", cwd: "/synthetic" });
  if (!opened.ok) throw new Error(opened.error.message);
  const session = opened.value;
  const nativeSessionRef = session.initialState.nativeRef;
  if (!nativeSessionRef) throw new Error("Missing native identity");
  const id = hostThreadIdSchema.parse("idle-thread");
  const record: StoredThreadRecordV1 = {
    formatVersion: 1,
    revision: 1,
    hostThreadId: id,
    createRequestId: "create-idle",
    harnessId: adapter.harnessId,
    state: "ready",
    nativeSessionRef,
    cwd: "/synthetic",
    title: "Idle",
    archived: false,
    transportModelId: "codexhost/pi-native",
    ephemeral: false,
    historyMode: "legacy",
    turnMappings: [],
    createdAt: "2026-09-15T00:00:00.000Z",
    updatedAt: "2026-09-15T00:00:00.000Z",
  } as StoredThreadRecordV1;
  const repository = {
    find: async () => record,
    alignSnapshot: async () => ({ record, turns: [] }),
    sessionTreeId: async () => id,
  } as unknown as ExternalThreadRepository;
  const queue = new DesktopRequestQueue();
  const canRelease = vi.fn(() => true);
  const diagnose = vi.fn();
  const onClosed = vi.fn(async () => undefined);
  const adapters = new Map([["pi", adapter]]);
  if (otherAdapter) adapters.set("antigravity", otherAdapter);
  const runtime = new ExternalThreadRuntime({
    adapters,
    repository,
    consumeOutputs: async (thread) => {
      for await (const output of thread.session.outputs) void output;
    },
    diagnose,
    idleRelease: { queue, canRelease, onClosed },
  });
  const thread = runtime.register({ record, session, sessionId: id, thread: { id }, turns: [] });
  const close = vi.spyOn(session, "close");
  const nativeOpen = adapter.open.bind(adapter);
  // The shared Fake Adapter resumes the same object, unlike a native persisted session.
  const open = vi.spyOn(adapter, "open").mockImplementation(async (input) =>
    input.kind === "resume"
      ? {
          ok: true,
          value: new FakeHarnessSession(
            adapter.harnessId,
            adapter.catalog,
            undefined,
            input.nativeRef,
          ),
        }
      : nativeOpen(input),
  );
  const idle = runtime.idleRelease;
  // A second idle Session of another Harness, registered after the first one.
  const other = otherAdapter
    ? await (async () => {
        const openedOther = await otherAdapter.open({ kind: "create", cwd: "/synthetic" });
        if (!openedOther.ok) throw new Error(openedOther.error.message);
        const otherId = hostThreadIdSchema.parse("other-idle-thread");
        const otherRecord = {
          ...record,
          hostThreadId: otherId,
          createRequestId: "create-other-idle",
          harnessId: otherAdapter.harnessId,
          nativeSessionRef: openedOther.value.initialState.nativeRef,
          transportModelId: "codexhost/antigravity-native",
          title: "Other",
        } as StoredThreadRecordV1;
        const otherThread = runtime.register({
          record: otherRecord,
          session: openedOther.value,
          sessionId: otherId,
          thread: { id: otherId },
          turns: [],
        });
        return { id: otherId, thread: otherThread, close: vi.spyOn(openedOther.value, "close") };
      })()
    : undefined;
  return { runtime, thread, id, idle, close, open, queue, diagnose, canRelease, onClosed, other };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(0);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("external Thread idle release", () => {
  it("keeps a brokered Session while its native Harness still has background work", async () => {
    const f = await fixture();
    let running = true;
    Object.assign(f.thread.session, { readBackgroundWork: async () => running });
    f.idle.configure({ enabled: true, timeoutMinutes: 30 });
    await vi.advanceTimersByTimeAsync(30 * MINUTE);
    await f.queue.drain();
    expect(f.close).not.toHaveBeenCalled();
    running = false;
    f.idle.check();
    await f.queue.drain();
    expect(f.close).toHaveBeenCalledTimes(1);
    f.idle.stop();
  });

  it("is disabled until configured; validates settings before applying them", async () => {
    const f = await fixture();
    await vi.advanceTimersByTimeAsync(31 * MINUTE);
    f.idle.check();
    await f.queue.drain();
    expect(f.close).not.toHaveBeenCalled();
    for (const timeoutMinutes of [0, 4, -1, 1441, 10.5, NaN, Infinity]) {
      expect(() => f.idle.configure({ enabled: true, timeoutMinutes })).toThrow();
    }
    expect(f.idle.configure({ enabled: false, timeoutMinutes: 5 })).toEqual({
      enabled: false,
      timeoutMinutes: 5,
    });
    for (const maxIdleSessions of [0, -1, 2.5, NaN, Infinity]) {
      expect(() =>
        f.idle.configure({ enabled: true, timeoutMinutes: 10, maxIdleSessions }),
      ).toThrow();
    }
    expect(vi.getTimerCount()).toBe(0);
    f.idle.stop();
  });

  it("lists loaded status without refreshing activity or restoring released sessions", async () => {
    const f = await fixture();
    expect(f.idle.list()[0]).toMatchObject({
      threadId: f.id,
      state: "idle",
      reason: "disabled",
      inactiveMs: 0,
    });
    f.idle.configure({ enabled: true, timeoutMinutes: 10 });
    await vi.advanceTimersByTimeAsync(9 * MINUTE);
    expect(f.idle.list()[0]).toMatchObject({
      state: "idle",
      reason: "timeout",
      inactiveMs: 9 * MINUTE,
    });
    f.thread.running = true;
    expect(f.idle.list()[0]).toMatchObject({ state: "running", reason: "operation" });
    f.thread.running = false;
    f.canRelease.mockReturnValue(false);
    expect(f.idle.list()[0]).toMatchObject({ state: "busy", reason: "background" });
    f.canRelease.mockReturnValue(true);
    f.thread.persistenceError = new Error("Store failed");
    expect(f.idle.list()[0]).toMatchObject({ state: "blocked", reason: "persistence" });
    f.thread.persistenceError = null;
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(f.close).toHaveBeenCalledTimes(1);
    expect(f.idle.list()).toEqual([]);
    expect(f.open).not.toHaveBeenCalled();
    f.idle.stop();
  });

  it("closes only at the configured threshold, then resumes the same identity once", async () => {
    const f = await fixture();
    f.idle.configure({ enabled: true, timeoutMinutes: 30 });
    await vi.advanceTimersByTimeAsync(29 * MINUTE);
    expect(f.close).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(f.close).toHaveBeenCalledTimes(1);
    expect(f.onClosed).toHaveBeenCalledWith(f.thread);
    expect(f.runtime.get(f.id)).toBeUndefined();
    const [first, second] = await Promise.all([f.runtime.resolve(f.id), f.runtime.resolve(f.id)]);
    expect(first.kind).toBe("external");
    expect(second.kind).toBe("external");
    if (first.kind !== "external" || second.kind !== "external") throw new Error("Not restored");
    expect(first.thread).toBe(second.thread);
    expect(first.thread).not.toBe(f.thread);
    expect(f.open).toHaveBeenCalledTimes(1);
    expect(f.open).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "resume", nativeRef: f.thread.record.nativeSessionRef }),
    );
    f.idle.stop();
    await first.thread.session.close();
  });

  it("releases only the archived Thread after its current operation, even when automatic release is off", async () => {
    const f = await fixture({ otherHarness: true });
    const other = f.other;
    if (!other) throw new Error("Missing second Harness");
    f.idle.configure({ enabled: false, timeoutMinutes: 30 });
    const active = deferred();
    const operation = f.queue.run(f.id, () => f.idle.runOperation(f.id, () => active.promise));
    f.thread.record = { ...f.thread.record, archived: true };
    f.idle.releaseArchived(f.thread);
    await vi.runAllTimersAsync();
    expect(f.close).not.toHaveBeenCalled();

    active.resolve();
    await operation;
    await f.queue.drain();
    expect(f.close).toHaveBeenCalledTimes(1);
    expect(other.close).not.toHaveBeenCalled();
    expect(f.runtime.get(f.id)).toBeUndefined();
    expect(f.runtime.get(other.id)).toBe(other.thread);
    f.idle.stop();
  });

  it.each([
    {
      label: "running Turn",
      block: (f: Fixture) => {
        f.thread.running = true;
      },
    },
    {
      label: "native background work",
      block: (f: Fixture) => {
        Object.assign(f.thread.session, { readBackgroundWork: async () => true });
      },
    },
  ])("skips an archived %s once without deferring another release", async ({ block }) => {
    const f = await fixture();
    f.thread.record = { ...f.thread.record, archived: true };
    block(f);
    f.idle.releaseArchived(f.thread);
    await vi.runAllTimersAsync();
    await f.queue.drain();
    expect(f.close).not.toHaveBeenCalled();
    expect(f.runtime.get(f.id)).toBe(f.thread);

    f.thread.running = false;
    Object.assign(f.thread.session, { readBackgroundWork: undefined });
    await vi.runAllTimersAsync();
    await f.queue.drain();
    expect(f.close).not.toHaveBeenCalled();
    expect(f.runtime.get(f.id)).toBe(f.thread);
    f.idle.stop();
  });

  it("cancels an archive release on unarchive, then lazily resumes the native identity", async () => {
    const f = await fixture();
    const nativeRef = f.thread.record.nativeSessionRef;
    f.thread.record = { ...f.thread.record, archived: true };
    f.idle.releaseArchived(f.thread);
    f.thread.record = { ...f.thread.record, archived: false };
    f.idle.cancelArchivedRelease(f.id);
    await vi.runAllTimersAsync();
    await f.queue.drain();
    expect(f.close).not.toHaveBeenCalled();
    expect(f.runtime.get(f.id)).toBe(f.thread);

    f.thread.record = { ...f.thread.record, archived: true };
    f.idle.releaseArchived(f.thread);
    await vi.runAllTimersAsync();
    await f.queue.drain();
    expect(f.close).toHaveBeenCalledTimes(1);
    expect(f.runtime.get(f.id)).toBeUndefined();

    const restored = await f.runtime.resolve(f.id);
    if (restored.kind !== "external") throw new Error(`Expected restore, got ${restored.kind}`);
    expect(restored.thread).not.toBe(f.thread);
    expect(f.open).toHaveBeenCalledWith(expect.objectContaining({ kind: "resume", nativeRef }));
    f.idle.stop();
    await restored.thread.session.close();
  });

  it("retains the archived Thread and its Session handle when archive release fails", async () => {
    const f = await fixture();
    f.thread.record = { ...f.thread.record, archived: true };
    f.close.mockRejectedValue(new Error("close failed"));
    f.idle.releaseArchived(f.thread);
    await vi.runAllTimersAsync();
    await f.queue.drain();

    expect(f.runtime.get(f.id)).toBe(f.thread);
    expect(f.thread.session).toBeDefined();
    expect(f.thread.record.archived).toBe(true);
    expect(f.idle.list()).toMatchObject([
      { threadId: f.id, state: "failed", reason: "closeFailed" },
    ]);
    expect(f.diagnose).toHaveBeenCalled();
    expect(await f.runtime.resolve(f.id)).toMatchObject({ kind: "error", error: { code: -32075 } });
    expect(f.open).not.toHaveBeenCalled();
    f.idle.stop();
  });

  it("preserves unread steer markers across idle release and Session restore", async () => {
    const f = await fixture();
    const turnId = hostTurnIdSchema.parse("steered-turn");
    f.thread.steeredTurnIds.add(turnId);
    f.idle.configure({ enabled: true, timeoutMinutes: 10 });

    await vi.advanceTimersByTimeAsync(10 * MINUTE);
    expect(f.runtime.get(f.id)).toBeUndefined();
    const restored = await f.runtime.resolve(f.id);

    expect(restored.kind).toBe("external");
    if (restored.kind !== "external") throw new Error("Not restored");
    expect(restored.thread.steeredTurnIds).toEqual(new Set([turnId]));
    f.idle.stop();
    await restored.thread.session.close();
  });

  it.each([
    "running",
    "activeTurn",
    "creating",
    "identity",
    "persistence",
    "output",
    "subagent",
    "hostBusy",
  ])("does not release when blocked by %s", async (reason) => {
    const f = await fixture();
    if (reason === "running") f.thread.running = true;
    if (reason === "activeTurn") f.thread.activeTurnId = "turn" as typeof f.thread.activeTurnId;
    if (reason === "creating")
      f.thread.record = {
        ...f.thread.record,
        state: "creating",
        turnMappings: [{ hostTurnId: hostTurnIdSchema.parse("draft-turn") }],
      } as StoredThreadRecordV1;
    if (reason === "identity")
      f.thread.record = { ...f.thread.record, nativeSessionRef: undefined } as StoredThreadRecordV1;
    if (reason === "persistence") f.thread.persistenceError = new Error("Store failed");
    if (reason === "output") f.idle.outputFailed(f.thread);
    if (reason === "subagent")
      f.thread.record = { ...f.thread.record, subagent: {} } as StoredThreadRecordV1;
    if (reason === "hostBusy") f.canRelease.mockReturnValue(false);
    f.idle.configure({ enabled: true, timeoutMinutes: 10 });
    await vi.advanceTimersByTimeAsync(11 * MINUTE);
    expect(f.close).not.toHaveBeenCalled();
    f.idle.stop();
    await f.thread.session.close();
  });

  it("protects detached operations and restarts the idle period after completion", async () => {
    const f = await fixture();
    f.idle.configure({ enabled: true, timeoutMinutes: 10 });
    const gate = deferred();
    const operation = f.idle.runOperation(f.id, async () => {
      await f.runtime.resolve(f.id);
      await gate.promise;
    });
    await vi.advanceTimersByTimeAsync(20 * MINUTE);
    expect(f.close).not.toHaveBeenCalled();
    gate.resolve();
    await operation;
    await vi.advanceTimersByTimeAsync(9 * MINUTE);
    expect(f.close).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(f.close).toHaveBeenCalledTimes(1);
    f.idle.stop();
  });

  it("protects touch:false operations without extending lastActivity or losing overlapping activity", async () => {
    const f = await fixture();
    f.idle.configure({ enabled: true, timeoutMinutes: 10 });
    const passiveGate = deferred();
    const passive = f.idle.runOperation(f.id, () => passiveGate.promise, { touch: false });
    await vi.advanceTimersByTimeAsync(11 * MINUTE);
    expect(f.close).not.toHaveBeenCalled();
    expect(f.idle.list()[0]).toMatchObject({ state: "busy", reason: "operation" });
    passiveGate.resolve();
    await passive;
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(f.close).toHaveBeenCalledTimes(1);
    f.idle.stop();

    const overlap = await fixture();
    overlap.idle.configure({ enabled: true, timeoutMinutes: 10 });
    const activeGate = deferred();
    const passiveOverlapGate = deferred();
    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    const activeOp = overlap.idle.runOperation(overlap.id, () => activeGate.promise);
    const passiveOp = overlap.idle.runOperation(overlap.id, () => passiveOverlapGate.promise, {
      touch: false,
    });
    await vi.advanceTimersByTimeAsync(MINUTE);
    activeGate.resolve();
    await activeOp;
    await vi.advanceTimersByTimeAsync(2 * MINUTE);
    passiveOverlapGate.resolve();
    await passiveOp;
    await vi.advanceTimersByTimeAsync(7 * MINUTE);
    expect(overlap.close).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(overlap.close).toHaveBeenCalledTimes(1);
    overlap.idle.stop();
  });

  it("holds occupancy for touch:false consumeOutput without extending lastActivity, while default consumeOutput touches", async () => {
    const f = await fixture();
    f.idle.configure({ enabled: true, timeoutMinutes: 10 });
    await vi.advanceTimersByTimeAsync(9 * MINUTE);
    const gate = deferred();
    const passive = f.idle.consumeOutput(f.thread, () => gate.promise, { touch: false });
    await vi.advanceTimersByTimeAsync(2 * MINUTE);
    expect(f.close).not.toHaveBeenCalled();
    expect(f.idle.list()[0]).toMatchObject({ state: "busy", reason: "operation" });
    gate.resolve();
    await passive;
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(f.close).toHaveBeenCalledTimes(1);
    f.idle.stop();

    const active = await fixture();
    active.idle.configure({ enabled: true, timeoutMinutes: 10 });
    await vi.advanceTimersByTimeAsync(9 * MINUTE);
    await active.idle.consumeOutput(active.thread, async () => undefined);
    await vi.advanceTimersByTimeAsync(9 * MINUTE);
    expect(active.close).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(active.close).toHaveBeenCalledTimes(1);
    active.idle.stop();
  });

  it("releases occupancy in finally after a failed operation", async () => {
    const f = await fixture();
    f.idle.configure({ enabled: true, timeoutMinutes: 10 });
    await expect(
      f.idle.runOperation(f.id, async () => {
        throw new Error("operation");
      }),
    ).rejects.toThrow("operation");
    await vi.advanceTimersByTimeAsync(10 * MINUTE);
    expect(f.close).toHaveBeenCalledTimes(1);
    f.idle.stop();
  });

  it("rechecks candidates after queueing and when the setting is disabled", async () => {
    const f = await fixture();
    f.idle.configure({ enabled: true, timeoutMinutes: 10 });
    const gate = deferred();
    const queued = f.queue.run(f.id, () => gate.promise);
    await vi.advanceTimersByTimeAsync(10 * MINUTE);
    f.idle.configure({ enabled: false, timeoutMinutes: 10 });
    gate.resolve();
    await queued;
    await f.queue.drain();
    expect(f.close).not.toHaveBeenCalled();
    f.idle.stop();
  });

  it("waits for close AND output drain before admitting a new request", async () => {
    const f = await fixture();
    const drain = deferred();
    f.thread.outputTask = drain.promise;
    f.idle.configure({ enabled: true, timeoutMinutes: 10 });
    await vi.advanceTimersByTimeAsync(10 * MINUTE);
    expect(f.idle.list()[0]).toMatchObject({ state: "closing" });
    const admitted = vi.fn(async () => f.runtime.resolve(f.id));
    const request = f.idle.runOperation(f.id, admitted);
    await Promise.resolve();
    expect(admitted).not.toHaveBeenCalled();
    expect(f.open).not.toHaveBeenCalled();
    drain.resolve();
    const result = await request;
    expect(result.kind).toBe("external");
    expect(f.open).toHaveBeenCalledTimes(1);
    f.idle.stop();
    if (result.kind === "external") await result.thread.session.close();
  });

  it.each(["reject", "timeout", "persistence", "output"])(
    "retains and blocks the instance after %s",
    async (failure) => {
      const f = await fixture();
      const late = deferred();
      if (failure === "reject") f.close.mockRejectedValue(new Error("close failed"));
      if (failure === "timeout") f.close.mockImplementation(() => late.promise);
      if (failure === "persistence")
        f.close.mockImplementation(async () => {
          f.thread.persistenceError = new Error("Store failed during close");
          f.thread.outputTask = Promise.resolve();
        });
      if (failure === "output")
        f.close.mockImplementation(async () => {
          f.idle.outputFailed(f.thread);
          f.thread.outputTask = Promise.resolve();
        });
      f.idle.configure({ enabled: true, timeoutMinutes: 10 });
      await vi.advanceTimersByTimeAsync(11 * MINUTE);
      const result = await f.runtime.resolve(f.id);
      expect(result).toMatchObject({ kind: "error", error: { code: -32075 } });
      expect(f.idle.list()[0]).toMatchObject({ state: "failed", reason: "closeFailed" });
      expect(f.runtime.get(f.id)).toBe(f.thread);
      expect(f.open).not.toHaveBeenCalled();
      expect(f.diagnose).toHaveBeenCalled();
      late.resolve();
      await vi.advanceTimersByTimeAsync(30 * MINUTE);
      if (failure === "reject") {
        // Initial close, 1m retry, immediate retry via resolve(), and backed-off retries (4m, 8m, 15m).
        expect(f.close).toHaveBeenCalledTimes(6);
      } else {
        expect(f.close).toHaveBeenCalledTimes(1);
      }
      expect(f.runtime.get(f.id)).toBe(f.thread);
      f.idle.stop();
    },
  );

  it("recovers a closeFailed Thread once a backed-off retry succeeds", async () => {
    const f = await fixture();
    let attempts = 0;
    f.close.mockImplementation(async () => {
      attempts += 1;
      if (attempts <= 2) throw new Error("transient close lock");
      await FakeHarnessSession.prototype.close.call(f.thread.session);
    });
    f.idle.configure({ enabled: true, timeoutMinutes: 10 });
    await vi.advanceTimersByTimeAsync(10 * MINUTE);
    expect(f.close).toHaveBeenCalledTimes(1);
    expect(f.idle.list()[0]).toMatchObject({ state: "failed", reason: "closeFailed" });

    // First retry fires after 1 min backoff and fails again -> next backoff is 2 min.
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(f.close).toHaveBeenCalledTimes(2);
    expect(f.runtime.get(f.id)).toBe(f.thread);
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(f.close).toHaveBeenCalledTimes(2);

    // Second retry fires after 2 min backoff and succeeds -> Thread cleanly released.
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(f.close).toHaveBeenCalledTimes(3);
    expect(f.runtime.get(f.id)).toBeUndefined();
    expect(f.idle.list()).toEqual([]);
    f.idle.stop();
  });

  it("reclaims idle unsubmitted prewarm and empty creating drafts after 2 minutes", async () => {
    const f = await fixture();
    let draftRuntime!: ExternalThreadRuntime;
    const removeDraft = vi.fn(async (thread) => {
      draftRuntime.remove(thread.id);
    });
    draftRuntime = new ExternalThreadRuntime({
      adapters: new Map([["pi", new FakeHarnessAdapter(harnessIdSchema.parse("pi"))]]),
      repository: {
        find: async () => null,
        alignSnapshot: async (record: StoredThreadRecordV1) => ({ record, turns: [] }),
        sessionTreeId: async (id: string) => id,
      } as unknown as ExternalThreadRepository,
      consumeOutputs: async (thread) => {
        for await (const output of thread.session.outputs) void output;
      },
      diagnose: vi.fn(),
      idleRelease: {
        queue: f.queue,
        canRelease: () => true,
        removeDraft,
      },
    });
    const draftSession = new FakeHarnessSession(harnessIdSchema.parse("pi"));
    const draftClose = vi.spyOn(draftSession, "close");
    const draftId = hostThreadIdSchema.parse("draft-idle");
    draftRuntime.register({
      record: {
        ...f.thread.record,
        hostThreadId: draftId,
        state: "creating",
        nativeSessionRef: undefined,
      } as StoredThreadRecordV1,
      session: draftSession,
      sessionId: draftId,
      thread: { id: draftId },
      turns: [],
      unsubmittedPrewarm: true,
    });
    draftRuntime.idleRelease.configure({ enabled: false, timeoutMinutes: 30 });
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(draftClose).not.toHaveBeenCalled();
    expect(draftRuntime.idleRelease.list()[0]).toMatchObject({
      threadId: draftId,
      state: "blocked",
      reason: "identity",
    });

    await vi.advanceTimersByTimeAsync(MINUTE);
    await f.queue.drain();
    expect(draftClose).toHaveBeenCalledTimes(1);
    expect(removeDraft).toHaveBeenCalledTimes(1);
    expect(draftRuntime.get(draftId)).toBeUndefined();
    draftRuntime.idleRelease.stop();
    f.idle.stop();
  });

  it.each(["locate", "resolve", "refresh", "releaseIdle"] as const)(
    "retries a rejected idle close through %s before lazily restoring the Session",
    async (entry) => {
      const f = await fixture();
      const finishRetry = deferred();
      f.close.mockRejectedValueOnce(new Error("close failed")).mockImplementationOnce(async () => {
        await finishRetry.promise;
        await FakeHarnessSession.prototype.close.call(f.thread.session);
      });
      const released = { threadId: f.id, harnessId: "pi" };
      try {
        expect(await f.idle.releaseIdle()).toEqual({
          released: [],
          skipped: [{ ...released, reason: "closeFailed" }],
        });
        const retry = {
          locate: () => f.runtime.locate(f.id),
          resolve: () => f.runtime.resolve(f.id),
          refresh: () => f.runtime.refresh(f.thread),
          releaseIdle: () => f.idle.releaseIdle(),
        }[entry]();
        const peers = entry === "resolve" ? [f.runtime.resolve(f.id), f.runtime.resolve(f.id)] : [];
        await vi.advanceTimersByTimeAsync(0);
        expect(f.close).toHaveBeenCalledTimes(2);
        expect(f.runtime.get(f.id)).toBe(f.thread);
        expect(f.open).not.toHaveBeenCalled();

        finishRetry.resolve();
        const reply = await retry;
        if (entry === "locate") expect(reply).toMatchObject({ kind: "external", thread: null });
        if (entry === "refresh") expect(reply).toMatchObject({ code: -32076 });
        if (entry === "releaseIdle") expect(reply).toEqual({ released: [released], skipped: [] });
        if (entry !== "resolve") {
          expect(f.runtime.get(f.id)).toBeUndefined();
          expect(f.open).not.toHaveBeenCalled();
        }

        const results = await Promise.all([...peers, f.runtime.resolve(f.id)]);
        const restored = f.runtime.get(f.id);
        expect(restored).toBeDefined();
        expect(restored).not.toBe(f.thread);
        if (entry === "resolve")
          expect(reply).toMatchObject({ kind: "external", thread: restored });
        for (const result of results) {
          if (result.kind !== "external") throw new Error(`Expected recovery, got ${result.kind}`);
          expect(result.thread).toBe(restored);
        }
        expect(f.close).toHaveBeenCalledTimes(2);
        expect(f.open).toHaveBeenCalledTimes(1);
        expect(f.open).toHaveBeenCalledWith(
          expect.objectContaining({ kind: "resume", nativeRef: f.thread.record.nativeSessionRef }),
        );
      } finally {
        finishRetry.resolve();
        f.idle.stop();
        await f.runtime.get(f.id)?.session.close();
      }
    },
  );

  it.each([
    { pending: "close", outcome: "confirmed" },
    { pending: "outputTask", outcome: "confirmed" },
    { pending: "onClosed", outcome: "confirmed" },
    { pending: "onClosed", outcome: "persistence failure" },
  ] as const)(
    "keeps the original release after timeout in $pending ($outcome)",
    async ({ pending, outcome }) => {
      const f = await fixture();
      const late = deferred();
      const released = { threadId: f.id, harnessId: "pi" };
      const failedRelease = { released: [], skipped: [{ ...released, reason: "closeFailed" }] };
      const blocked = { kind: "error", error: { code: -32075 } };
      if (pending === "close") {
        f.close.mockImplementation(async () => {
          await late.promise;
          await FakeHarnessSession.prototype.close.call(f.thread.session);
        });
      }
      if (pending === "outputTask") f.thread.outputTask = late.promise;
      if (pending === "onClosed") {
        f.onClosed.mockImplementation(async () => {
          await late.promise;
          if (outcome === "persistence failure")
            f.thread.persistenceError = new Error("Store failed");
          return undefined;
        });
      }

      try {
        const initial = f.idle.releaseIdle();
        await vi.advanceTimersByTimeAsync(MINUTE);
        expect(await initial).toEqual(failedRelease);
        let shutdownSettled = false;
        const shutdown = f.idle.closeForShutdown(f.thread).then(() => {
          shutdownSettled = true;
        });
        await vi.advanceTimersByTimeAsync(0);
        expect(shutdownSettled).toBe(false);
        expect(await f.runtime.locate(f.id)).toMatchObject(blocked);
        expect(await f.runtime.resolve(f.id)).toMatchObject(blocked);
        expect(await f.idle.releaseIdle()).toEqual(failedRelease);
        expect(f.close).toHaveBeenCalledOnce();
        expect(f.open).not.toHaveBeenCalled();

        late.resolve();
        await shutdown;
        expect(shutdownSettled).toBe(true);
        await vi.advanceTimersByTimeAsync(0);
        expect(f.runtime.get(f.id)).toBe(f.thread);
        if (outcome === "persistence failure") {
          expect(await f.runtime.resolve(f.id)).toMatchObject(blocked);
          expect(f.open).not.toHaveBeenCalled();
        } else {
          if (pending === "onClosed") {
            expect(await f.idle.releaseIdle()).toEqual({ released: [released], skipped: [] });
            expect(f.runtime.get(f.id)).toBeUndefined();
            expect(f.open).not.toHaveBeenCalled();
          }
          expect(await f.runtime.resolve(f.id)).toMatchObject({ kind: "external" });
          expect(f.open).toHaveBeenCalledOnce();
        }
        expect(f.close).toHaveBeenCalledOnce();
      } finally {
        late.resolve();
        f.idle.stop();
        const restored = f.runtime.get(f.id);
        if (restored && restored !== f.thread) await restored.session.close();
      }
    },
  );

  it.each(["outputTask", "onClosed", "identity"] as const)(
    "blocks recovery with failed release evidence from %s",
    async (failure) => {
      const f = await fixture();
      const error = new Error(`${failure} failed during close`);
      f.close.mockImplementationOnce(async () => {
        if (failure === "outputTask") f.thread.outputTask = Promise.reject(error);
        if (failure === "identity") {
          f.thread.record = {
            ...f.thread.record,
            nativeSessionRef: undefined,
          } as StoredThreadRecordV1;
        }
        await FakeHarnessSession.prototype.close.call(f.thread.session);
      });
      if (failure === "onClosed") f.onClosed.mockRejectedValue(error);

      expect(await f.idle.releaseIdle()).toMatchObject({
        released: [],
        skipped: [{ threadId: f.id, reason: "closeFailed" }],
      });
      expect(await f.runtime.resolve(f.id)).toMatchObject({
        kind: "error",
        error: { code: -32075 },
      });
      expect(f.runtime.get(f.id)).toBe(f.thread);
      expect(f.open).not.toHaveBeenCalled();
      f.idle.stop();
    },
  );

  it.each(["initial", "retried"] as const)(
    "does not remove a replacement when the %s idle close completes late",
    async (attempt) => {
      const f = await fixture();
      const late = deferred();
      if (attempt === "retried") f.close.mockRejectedValueOnce(new Error("close failed"));
      f.close.mockImplementation(async () => {
        await late.promise;
        await FakeHarnessSession.prototype.close.call(f.thread.session);
      });
      const initial = f.idle.releaseIdle();
      let retry;
      if (attempt === "retried") {
        expect(await initial).toMatchObject({ skipped: [{ reason: "closeFailed" }] });
        retry = f.runtime.resolve(f.id);
      }
      await vi.advanceTimersByTimeAsync(0);
      expect(f.close).toHaveBeenCalledTimes(attempt === "retried" ? 2 : 1);
      const replacement = f.runtime.register({
        record: f.thread.record,
        session: new FakeHarnessSession(harnessIdSchema.parse(f.thread.harnessId)),
        sessionId: f.id,
        thread: { id: f.id },
        turns: [],
      });
      late.resolve();
      if (retry) expect(await retry).toMatchObject({ kind: "error", error: { code: -32075 } });
      else
        expect(await initial).toMatchObject({ released: [], skipped: [{ reason: "closeFailed" }] });
      expect(f.runtime.get(f.id)).toBe(replacement);
      expect(f.open).not.toHaveBeenCalled();
      expect(f.diagnose).toHaveBeenCalled();
      f.idle.stop();
      await replacement.session.close();
    },
  );

  it("drains an in-flight close on shutdown without cancelling or starting another writer", async () => {
    const f = await fixture();
    const gate = deferred();
    f.close.mockImplementation(async () => {
      await gate.promise;
      await f.idle.consumeOutput(f.thread, async () => undefined);
      await FakeHarnessSession.prototype.close.call(f.thread.session);
    });
    f.idle.configure({ enabled: true, timeoutMinutes: 10 });
    await vi.advanceTimersByTimeAsync(10 * MINUTE);
    f.idle.stop();
    let drained = false;
    const draining = f.idle.drain().then(() => {
      drained = true;
    });
    await Promise.resolve();
    expect(drained).toBe(false);
    gate.resolve();
    await draining;
    expect(f.close).toHaveBeenCalledTimes(1);
    expect(f.open).not.toHaveBeenCalled();
    expect(f.runtime.get(f.id)).toBeUndefined();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("repeated release/resume cycles retain only the current instance and one scheduler", async () => {
    const f = await fixture();
    f.idle.configure({ enabled: true, timeoutMinutes: 10 });
    for (let index = 0; index < 3; index += 1) {
      const previous = f.runtime.get(f.id);
      await vi.advanceTimersByTimeAsync(10 * MINUTE);
      expect(f.runtime.values()).toHaveLength(0);
      const result = await f.runtime.resolve(f.id);
      if (result.kind !== "external") throw new Error("Resume failed");
      expect(result.thread).not.toBe(previous);
      expect(f.runtime.values()).toEqual([result.thread]);
      expect(vi.getTimerCount()).toBe(1);
    }
    expect(f.open).toHaveBeenCalledTimes(3);
    f.idle.stop();
    await f.runtime.get(f.id)?.session.close();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("activity and repeated settings do not reset each other; shortening applies at the next check", async () => {
    const f = await fixture();
    f.idle.configure({ enabled: true, timeoutMinutes: 30 });
    await vi.advanceTimersByTimeAsync(15 * MINUTE);
    await f.runtime.resolve(f.id);
    await vi.advanceTimersByTimeAsync(15 * MINUTE);
    expect(f.close).not.toHaveBeenCalled();
    f.idle.configure({ enabled: true, timeoutMinutes: 10 });
    f.idle.configure({ enabled: true, timeoutMinutes: 10 });
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(f.close).toHaveBeenCalledTimes(1);
    f.idle.stop();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("retires loaded child subagents when their parent is idle-released and serves idle subagents via stateless cold reads", async () => {
    const adapter = new FakeHarnessAdapter(harnessIdSchema.parse("pi"));
    const readSubagentSnapshot = vi.fn(async () => ({
      ok: true as const,
      value: { turns: [] },
    }));
    adapter.subagents = {
      readSnapshot: readSubagentSnapshot,
    };
    const opened = await adapter.open({ kind: "create", cwd: "/synthetic" });
    if (!opened.ok) throw new Error(opened.error.message);
    const parentSession = opened.value;
    const nativeSessionRef = parentSession.initialState.nativeRef!;
    const parentId = hostThreadIdSchema.parse("parent-idle-sub");
    const childId = hostThreadIdSchema.parse("child-idle-sub");
    const parentRecord: StoredThreadRecordV1 = {
      formatVersion: 1,
      revision: 1,
      hostThreadId: parentId,
      createRequestId: "create-parent-idle-sub",
      harnessId: adapter.harnessId,
      state: "ready",
      nativeSessionRef,
      cwd: "/synthetic",
      title: "Parent",
      archived: false,
      transportModelId: "codexhost/pi-native",
      ephemeral: false,
      historyMode: "legacy",
      turnMappings: [],
      createdAt: "2026-09-15T00:00:00.000Z",
      updatedAt: "2026-09-15T00:00:00.000Z",
    } as StoredThreadRecordV1;
    const childRecord: StoredThreadRecordV1 = {
      ...parentRecord,
      hostThreadId: childId,
      createRequestId: "create-child-idle-sub",
      title: "Child",
      subagent: { parentHostThreadId: parentId, nativeSubagentId: "sub-1" },
    };
    const records = new Map<string, StoredThreadRecordV1>([
      [parentId, parentRecord],
      [childId, childRecord],
    ]);
    const repository = {
      find: async (id: string) => records.get(id) ?? null,
      alignSnapshot: async (record: StoredThreadRecordV1) => ({
        record,
        turns: [],
        historicalPlans: new Map(),
      }),
      sessionTreeId: async () => parentId,
    } as unknown as ExternalThreadRepository;
    const runtime = new ExternalThreadRuntime({
      adapters: new Map([["pi", adapter]]),
      repository,
      consumeOutputs: async (thread) => {
        for await (const output of thread.session.outputs) void output;
      },
      diagnose: vi.fn(),
      idleRelease: {
        queue: new DesktopRequestQueue(),
        canRelease: () => true,
      },
    });
    runtime.register({
      record: parentRecord,
      session: parentSession,
      sessionId: parentId,
      thread: { id: parentId },
      turns: [],
    });

    // Cold read on an unloaded idle subagent must not retain a session in runtime.
    const cold = await runtime.readCold(childId);
    expect(cold.kind).toBe("cold");
    expect(runtime.get(childId)).toBeUndefined();
    expect(readSubagentSnapshot).toHaveBeenCalledTimes(1);

    // Resolving the subagent loads it; idle-releasing the parent retires the child too.
    const resolvedChild = await runtime.resolve(childId);
    expect(resolvedChild.kind).toBe("external");
    expect(runtime.get(childId)).toBeDefined();

    runtime.idleRelease.configure({ enabled: true, timeoutMinutes: 10 });
    await vi.advanceTimersByTimeAsync(10 * MINUTE);
    expect(runtime.get(parentId)).toBeUndefined();
    expect(runtime.get(childId)).toBeUndefined();
    runtime.idleRelease.stop();
  });

  it("evicts oldest idle sessions per Harness via LRU when exceeding maxIdleSessions while protecting busy or disabled sessions", async () => {
    const agyAdapter = new FakeHarnessAdapter(harnessIdSchema.parse("antigravity"));
    const piAdapter = new FakeHarnessAdapter(harnessIdSchema.parse("pi"));
    const records = new Map<string, StoredThreadRecordV1>();
    const canReleaseMap = new Map<string, boolean>();
    const queue = new DesktopRequestQueue();
    const repository = {
      find: async (id: string) => records.get(id) ?? null,
      alignSnapshot: async (record: StoredThreadRecordV1) => ({ record, turns: [] }),
      sessionTreeId: async (id: string) => id,
    } as unknown as ExternalThreadRepository;
    const runtime = new ExternalThreadRuntime({
      adapters: new Map([
        ["antigravity", agyAdapter],
        ["pi", piAdapter],
      ]),
      repository,
      consumeOutputs: async (thread) => {
        for await (const output of thread.session.outputs) void output;
      },
      diagnose: vi.fn(),
      idleRelease: {
        queue,
        canRelease: (thread) => canReleaseMap.get(thread.id) ?? true,
      },
    });

    const addSession = async (adapter: FakeHarnessAdapter, rawId: string) => {
      const opened = await adapter.open({ kind: "create", cwd: "/synthetic" });
      if (!opened.ok) throw new Error(opened.error.message);
      const session = opened.value;
      const id = hostThreadIdSchema.parse(rawId);
      const record: StoredThreadRecordV1 = {
        formatVersion: 1,
        revision: 1,
        hostThreadId: id,
        createRequestId: `create-${rawId}`,
        harnessId: adapter.harnessId,
        state: "ready",
        nativeSessionRef: session.initialState.nativeRef!,
        cwd: "/synthetic",
        title: rawId,
        archived: false,
        transportModelId: `codexhost/${adapter.harnessId}-native`,
        ephemeral: false,
        historyMode: "legacy",
        turnMappings: [],
        createdAt: "2026-09-15T00:00:00.000Z",
        updatedAt: "2026-09-15T00:00:00.000Z",
      } as StoredThreadRecordV1;
      records.set(id, record);
      const thread = runtime.register({
        record,
        session,
        sessionId: id,
        thread: { id },
        turns: [],
      });
      const close = vi.spyOn(session, "close");
      return { id, thread, close };
    };

    // Register 10 antigravity sessions and 4 pi sessions staggered 1 second apart (well below 30 min timeout).
    const agySessions = [];
    for (let index = 0; index < 10; index += 1) {
      agySessions.push(await addSession(agyAdapter, `agy-${index}`));
      await vi.advanceTimersByTimeAsync(1_000);
    }
    const piSessions = [];
    for (let index = 0; index < 4; index += 1) {
      piSessions.push(await addSession(piAdapter, `pi-${index}`));
      await vi.advanceTimersByTimeAsync(1_000);
    }

    // Mark the 2 oldest antigravity sessions as busy (one running, one awaiting interaction/background work).
    agySessions[0]!.thread.running = true;
    canReleaseMap.set(agySessions[1]!.id, false);

    // Even with timeout-based release disabled (enabled: false), the per-Harness safety hard cap
    // still evicts excess idle sessions via LRU while protecting busy sessions and keeping <= cap alive.
    runtime.idleRelease.configure({ enabled: false, timeoutMinutes: 30, maxIdleSessions: 6 });
    expect(
      runtime.idleRelease
        .list()
        .filter((row) => row.harnessId === "antigravity" && row.reason === "none")
        .map((row) => row.threadId),
    ).toEqual(["agy-2", "agy-3"]);
    runtime.idleRelease.check();
    await queue.drain();
    expect(agySessions[0]!.close).not.toHaveBeenCalled();
    expect(agySessions[1]!.close).not.toHaveBeenCalled();
    expect(agySessions[2]!.close).toHaveBeenCalledTimes(1);
    expect(agySessions[3]!.close).toHaveBeenCalledTimes(1);
    for (let index = 4; index < 10; index += 1) {
      expect(agySessions[index]!.close).not.toHaveBeenCalled();
      expect(runtime.get(agySessions[index]!.id)).toBeDefined();
    }
    for (const pi of piSessions) {
      expect(pi.close).not.toHaveBeenCalled();
      expect(runtime.get(pi.id)).toBeDefined();
    }

    // With enabled: false and idle count within maxIdleSessions, timeout alone does not evict.
    await vi.advanceTimersByTimeAsync(60 * MINUTE);
    runtime.idleRelease.check();
    await queue.drain();
    for (let index = 4; index < 10; index += 1) {
      expect(agySessions[index]!.close).not.toHaveBeenCalled();
    }

    // Touch agy-4 so it becomes the MRU idle session, then tighten maxIdleSessions to 4:
    // agy-5 and agy-6 (now the oldest idle) are evicted while agy-4, agy-7, agy-8, agy-9 survive.
    runtime.idleRelease.touch(agySessions[4]!.thread);
    runtime.idleRelease.configure({ enabled: true, timeoutMinutes: 120, maxIdleSessions: 4 });
    runtime.idleRelease.check();
    await queue.drain();
    expect(agySessions[4]!.close).not.toHaveBeenCalled();
    expect(agySessions[5]!.close).toHaveBeenCalledTimes(1);
    expect(agySessions[6]!.close).toHaveBeenCalledTimes(1);
    expect(agySessions[7]!.close).not.toHaveBeenCalled();
    expect(agySessions[8]!.close).not.toHaveBeenCalled();
    expect(agySessions[9]!.close).not.toHaveBeenCalled();

    runtime.idleRelease.stop();
  });

  it("releases idle Sessions on demand while automatic release is off, limited to one Harness", async () => {
    const f = await fixture({ otherHarness: true });
    const other = f.other;
    if (!other) throw new Error("Missing second Harness");
    f.idle.configure({ enabled: false, timeoutMinutes: 30 });
    await vi.advanceTimersByTimeAsync(MINUTE);
    f.idle.check();
    await f.queue.drain();
    expect(f.close).not.toHaveBeenCalled();
    expect(other.close).not.toHaveBeenCalled();

    expect(await f.idle.releaseIdle({ harnessId: f.thread.harnessId })).toEqual({
      released: [{ threadId: f.id, harnessId: "pi" }],
      skipped: [],
    });
    expect(f.close).toHaveBeenCalledTimes(1);
    expect(f.runtime.get(f.id)).toBeUndefined();
    expect(other.close).not.toHaveBeenCalled();
    expect(f.runtime.get(other.id)).toBe(other.thread);

    // The automatic path stays off: the remaining Session closes only when asked again.
    await vi.advanceTimersByTimeAsync(31 * MINUTE);
    f.idle.check();
    await f.queue.drain();
    expect(other.close).not.toHaveBeenCalled();
    expect(await f.idle.releaseIdle()).toEqual({
      released: [{ threadId: other.id, harnessId: "antigravity" }],
      skipped: [],
    });
    expect(f.runtime.values()).toHaveLength(0);
    f.idle.stop();
  });

  it.each<{
    label: string;
    reason: LoadedSession["reason"];
    block: (f: Fixture) => void | Promise<void>;
    diagnosed?: boolean;
  }>([
    {
      label: "a running Turn",
      reason: "operation",
      block: (f) => {
        f.thread.running = true;
      },
    },
    {
      label: "an active Turn",
      reason: "operation",
      block: (f) => {
        f.thread.activeTurnId = hostTurnIdSchema.parse("active-turn");
      },
    },
    {
      label: "a Turn being admitted",
      reason: "operation",
      block: (f) => {
        f.thread.admittingTurnId = hostTurnIdSchema.parse("admitted-turn");
      },
    },
    {
      label: "an in-flight Host operation",
      reason: "operation",
      block: (f) => {
        void f.idle.runOperation(f.id, () => new Promise<undefined>(() => undefined));
      },
    },
    {
      label: "native background work",
      reason: "background",
      block: (f) => {
        f.canRelease.mockReturnValue(false);
      },
    },
    {
      label: "background work reported by the native read",
      reason: "background",
      block: (f) => {
        Object.assign(f.thread.session, { readBackgroundWork: async () => true });
      },
    },
    {
      label: "a failing native background read",
      reason: "background",
      diagnosed: true,
      block: (f) => {
        Object.assign(f.thread.session, {
          readBackgroundWork: async () => {
            throw new Error("native background read failed");
          },
        });
      },
    },
    {
      label: "a Turn that starts during the native background read",
      reason: "operation",
      block: (f) => {
        Object.assign(f.thread.session, {
          readBackgroundWork: async () => {
            f.thread.running = true;
            return false;
          },
        });
      },
    },
    {
      label: "a subagent",
      reason: "identity",
      block: (f) => {
        f.thread.record = { ...f.thread.record, subagent: {} } as StoredThreadRecordV1;
      },
    },
    {
      label: "a draft without persisted identity",
      reason: "identity",
      block: (f) => {
        f.thread.record = { ...f.thread.record, state: "creating" } as StoredThreadRecordV1;
      },
    },
    {
      label: "pending Turn identities awaiting reconciliation",
      reason: "identity",
      block: (f) => {
        f.thread.pendingIdentityTurns.push({
          hostTurnId: hostTurnIdSchema.parse("pending-turn"),
        });
      },
    },
    {
      label: "a persistence failure",
      reason: "persistence",
      block: (f) => {
        f.thread.persistenceError = new Error("Store failed");
      },
    },
    {
      label: "a failed output",
      reason: "persistence",
      block: (f) => {
        f.idle.outputFailed(f.thread);
      },
    },
  ])(
    "keeps a Session with $label open and reports skipped/$reason",
    async ({ block, reason, diagnosed }) => {
      const f = await fixture();
      await block(f);
      expect(await f.idle.releaseIdle()).toEqual({
        released: [],
        skipped: [{ threadId: f.id, harnessId: "pi", reason }],
      });
      expect(f.close).not.toHaveBeenCalled();
      expect(f.runtime.get(f.id)).toBe(f.thread);
      expect(f.diagnose).toHaveBeenCalledTimes(diagnosed ? 1 : 0);
      f.idle.stop();
    },
  );

  it("closes an idle Session once when two explicit releases overlap, and drains afterwards", async () => {
    const f = await fixture();
    const gate = deferred();
    f.close.mockImplementation(async () => {
      await gate.promise;
      await FakeHarnessSession.prototype.close.call(f.thread.session);
    });
    const first = f.idle.releaseIdle();
    const second = f.idle.releaseIdle();
    gate.resolve();
    expect(await first).toEqual({
      released: [{ threadId: f.id, harnessId: "pi" }],
      skipped: [],
    });
    expect(await second).toEqual({
      released: [],
      skipped: [{ threadId: f.id, harnessId: "pi", reason: "operation" }],
    });
    expect(f.close).toHaveBeenCalledTimes(1);
    expect(f.runtime.get(f.id)).toBeUndefined();
    await f.idle.drain();
    expect(vi.getTimerCount()).toBe(0);
    f.idle.stop();
  });

  it("reports a failed close as skipped/closeFailed, keeps its Thread, and still releases the other idle Sessions", async () => {
    const f = await fixture({ otherHarness: true });
    const other = f.other;
    if (!other) throw new Error("Missing second Harness");
    f.close.mockRejectedValue(new Error("close failed"));

    expect(await f.idle.releaseIdle()).toEqual({
      released: [{ threadId: other.id, harnessId: "antigravity" }],
      skipped: [{ threadId: f.id, harnessId: "pi", reason: "closeFailed" }],
    });
    expect(f.runtime.get(f.id)).toBe(f.thread);
    expect(f.runtime.get(other.id)).toBeUndefined();
    expect(f.close).toHaveBeenCalledTimes(1);
    expect(other.close).toHaveBeenCalledTimes(1);
    expect(f.idle.list()).toMatchObject([
      { threadId: f.id, state: "failed", reason: "closeFailed" },
    ]);
    expect(f.diagnose).toHaveBeenCalled();
    f.idle.stop();
  });

  it("keeps a failed close out of a read-only projection while an ordinary read still retries it", async () => {
    const f = await fixture();
    f.close.mockRejectedValue(new Error("close failed"));
    await f.idle.releaseIdle();
    expect(f.idle.list()).toMatchObject([
      { threadId: f.id, state: "failed", reason: "closeFailed" },
    ]);
    const failedCloses = f.close.mock.calls.length;

    expect(await f.runtime.readCold(f.id, { readOnlyProjection: true })).toEqual({
      kind: "unsupported",
    });
    expect(f.close).toHaveBeenCalledTimes(failedCloses);
    expect(f.onClosed).not.toHaveBeenCalled();
    expect(f.runtime.get(f.id)).toBe(f.thread);

    expect(await f.runtime.readCold(f.id)).toMatchObject({
      kind: "error",
      error: { code: -32075 },
    });
    expect(f.close).toHaveBeenCalledTimes(failedCloses + 1);
    f.idle.stop();
  });

  it("keeps list() blocker precedence: running over persistence, identity, operation and background", async () => {
    const f = await fixture();
    f.canRelease.mockReturnValue(false);
    expect(f.idle.list()[0]).toMatchObject({ state: "busy", reason: "background" });

    const gate = deferred();
    void f.idle.runOperation(f.id, () => gate.promise, { touch: false });
    expect(f.idle.list()[0]).toMatchObject({ state: "busy", reason: "operation" });

    f.thread.record = { ...f.thread.record, state: "creating" } as StoredThreadRecordV1;
    expect(f.idle.list()[0]).toMatchObject({ state: "blocked", reason: "identity" });

    f.thread.persistenceError = new Error("Store failed");
    expect(f.idle.list()[0]).toMatchObject({ state: "blocked", reason: "persistence" });

    f.thread.running = true;
    expect(f.idle.list()[0]).toMatchObject({ state: "running", reason: "operation" });
    gate.resolve();
    f.idle.stop();
  });

  it("ranks closing above a Turn that starts during the close, and a failed close above every later blocker", async () => {
    const closing = await fixture();
    const gate = deferred();
    closing.close.mockImplementation(() => gate.promise);
    closing.thread.outputTask = Promise.resolve();
    const releasing = closing.idle.releaseIdle();
    await vi.advanceTimersByTimeAsync(0);
    closing.thread.running = true;
    expect(closing.idle.list()[0]).toMatchObject({ state: "closing", reason: "none" });
    gate.resolve();
    await releasing;
    expect(closing.idle.list()).toEqual([]);
    closing.idle.stop();

    const failed = await fixture();
    failed.close.mockRejectedValue(new Error("close failed"));
    await failed.idle.releaseIdle();
    failed.thread.running = true;
    failed.thread.persistenceError = new Error("Store failed later");
    failed.canRelease.mockReturnValue(false);
    expect(failed.idle.list()[0]).toMatchObject({ state: "failed", reason: "closeFailed" });
    failed.idle.stop();
  });

  it("hides a failed-startup Thread from list() only while it keeps failed-Turn history and nothing else holds it", async () => {
    const f = await fixture();
    Object.assign(f.thread.session, { failedStartupReleased: true });
    const failedTurns = [
      { hostTurnId: hostTurnIdSchema.parse("failed-turn"), error: "executionFailed" as const },
    ];
    const withoutIdentity = {
      ...f.thread.record,
      nativeSessionRef: undefined,
      failedTurns,
    } as StoredThreadRecordV1;
    f.thread.record = withoutIdentity;
    expect(f.idle.list()).toEqual([]);

    // Without history there is nothing to keep for retries.
    f.thread.record = { ...f.thread.record, failedTurns: [] } as StoredThreadRecordV1;
    expect(f.idle.list()[0]).toMatchObject({ state: "blocked", reason: "identity" });

    f.thread.record = withoutIdentity;
    f.canRelease.mockReturnValue(false);
    expect(f.idle.list()[0]).toMatchObject({ state: "blocked", reason: "identity" });
    f.canRelease.mockReturnValue(true);

    const gate = deferred();
    const operation = f.idle.runOperation(f.id, () => gate.promise, { touch: false });
    expect(f.idle.list()[0]).toMatchObject({ state: "blocked", reason: "identity" });
    gate.resolve();
    await operation;

    Object.assign(f.thread.session, { failedStartupReleased: false });
    expect(f.idle.list()[0]).toMatchObject({ state: "blocked", reason: "identity" });
    f.idle.stop();
  });

  it("does not spin at 0ms for an expired blocked draft and retries confirmed draft cleanup after storage failure", async () => {
    const f = await fixture();
    let failRemoveDraft = true;
    const removeDraft = vi.fn(async (thread: ExternalThread) => {
      if (failRemoveDraft) throw new Error("transient store failure");
      f.runtime.remove(thread.id);
    });
    const idle = new ExternalThreadIdleRelease({
      threads: () => f.runtime.values(),
      get: (id) => f.runtime.get(id),
      remove: (id) => f.runtime.remove(id),
      removeDraft,
      canRelease: () => f.canRelease(),
      queue: f.queue,
      diagnose: f.diagnose,
    });
    f.thread.record = {
      ...f.thread.record,
      state: "creating",
      nativeSessionRef: undefined,
    } as StoredThreadRecordV1;
    f.thread.unsubmittedPrewarm = true;
    idle.touch(f.thread);
    idle.configure({ enabled: false, timeoutMinutes: 10 });

    // Block release past the 2-minute draft timeout: check() must back off to the 60s interval
    // instead of rescheduling 0ms timers in a tight loop.
    f.canRelease.mockReturnValue(false);
    const checkSpy = vi.spyOn(idle, "check");
    await vi.advanceTimersByTimeAsync(2 * MINUTE + 5_000);
    expect(checkSpy.mock.calls.length).toBeLessThanOrEqual(2);
    expect(f.close).not.toHaveBeenCalled();

    // Once unblocked, the first removeDraft fails after closeConfirmed; retry backs off and
    // skips re-closing the session once storage recovers.
    f.canRelease.mockReturnValue(true);
    await vi.advanceTimersByTimeAsync(MINUTE);
    await f.queue.drain();
    expect(f.close).toHaveBeenCalledTimes(1);
    expect(removeDraft).toHaveBeenCalledTimes(1);
    expect(f.runtime.get(f.id)).toBe(f.thread);

    failRemoveDraft = false;
    await vi.advanceTimersByTimeAsync(MINUTE);
    await f.queue.drain();
    expect(f.close).toHaveBeenCalledTimes(1);
    expect(removeDraft).toHaveBeenCalledTimes(2);
    expect(f.runtime.get(f.id)).toBeUndefined();
    idle.stop();
    f.idle.stop();
  });

  it("keeps the scheduled over-cap safety deadline even while another active Thread keeps calling touch()", async () => {
    const adapter = new FakeHarnessAdapter(harnessIdSchema.parse("pi"));
    const records = new Map<string, StoredThreadRecordV1>();
    const queue = new DesktopRequestQueue();
    const repository = {
      find: async (id: string) => records.get(id) ?? null,
      alignSnapshot: async (record: StoredThreadRecordV1) => ({ record, turns: [] }),
      sessionTreeId: async (id: string) => id,
    } as unknown as ExternalThreadRepository;
    const runtime = new ExternalThreadRuntime({
      adapters: new Map([["pi", adapter]]),
      repository,
      consumeOutputs: async (thread) => {
        for await (const output of thread.session.outputs) void output;
      },
      diagnose: vi.fn(),
      idleRelease: { queue, canRelease: () => true },
    });
    const threads: Array<{
      id: string;
      thread: ExternalThread;
      close: ReturnType<typeof vi.spyOn>;
    }> = [];
    for (let index = 0; index < 8; index += 1) {
      const opened = await adapter.open({ kind: "create", cwd: "/synthetic" });
      if (!opened.ok) throw new Error(opened.error.message);
      const id = hostThreadIdSchema.parse(`cap-${index}`);
      const record: StoredThreadRecordV1 = {
        formatVersion: 1,
        revision: 1,
        hostThreadId: id,
        createRequestId: `create-${id}`,
        harnessId: adapter.harnessId,
        state: "ready",
        nativeSessionRef: opened.value.initialState.nativeRef!,
        cwd: "/synthetic",
        title: id,
        archived: false,
        transportModelId: "codexhost/pi-native",
        ephemeral: false,
        historyMode: "legacy",
        turnMappings: [],
        createdAt: "2026-09-15T00:00:00.000Z",
        updatedAt: "2026-09-15T00:00:00.000Z",
      } as StoredThreadRecordV1;
      records.set(id, record);
      const thread = runtime.register({
        record,
        session: opened.value,
        sessionId: id,
        thread: { id },
        turns: [],
      });
      threads.push({ id, thread, close: vi.spyOn(opened.value, "close") });
      await vi.advanceTimersByTimeAsync(1_000);
    }
    const active = threads[7]!.thread;
    active.running = true;
    runtime.idleRelease.configure({ enabled: false, timeoutMinutes: 30, maxIdleSessions: 6 });

    // Frequent touch() on the running Thread must not indefinitely defer the 60s safety check.
    for (let step = 0; step < 7; step += 1) {
      await vi.advanceTimersByTimeAsync(10_000);
      runtime.idleRelease.touch(active);
    }
    await queue.drain();
    expect(threads[0]!.close).toHaveBeenCalledTimes(1);
    expect(runtime.get(threads[0]!.id)).toBeUndefined();
    runtime.idleRelease.stop();
  });

  it("evicts an over-cap ready prewarm before 2 minutes without deleting its draft record", async () => {
    const adapter = new FakeHarnessAdapter(harnessIdSchema.parse("antigravity"));
    const records = new Map<string, StoredThreadRecordV1>();
    const queue = new DesktopRequestQueue();
    const removeDraft = vi.fn();
    const repository = {
      find: async (id: string) => records.get(id) ?? null,
      alignSnapshot: async (record: StoredThreadRecordV1) => ({ record, turns: [] }),
      sessionTreeId: async (id: string) => id,
    } as unknown as ExternalThreadRepository;
    const runtime = new ExternalThreadRuntime({
      adapters: new Map([["antigravity", adapter]]),
      repository,
      consumeOutputs: async (thread) => {
        for await (const output of thread.session.outputs) void output;
      },
      diagnose: vi.fn(),
      idleRelease: {
        queue,
        canRelease: () => true,
        removeDraft,
      },
    });

    const add = async (rawId: string, unsubmittedPrewarm: boolean) => {
      const opened = await adapter.open({ kind: "create", cwd: "/synthetic" });
      if (!opened.ok) throw new Error(opened.error.message);
      const id = hostThreadIdSchema.parse(rawId);
      const record: StoredThreadRecordV1 = {
        formatVersion: 1,
        revision: 1,
        hostThreadId: id,
        createRequestId: `create-${rawId}`,
        harnessId: adapter.harnessId,
        state: "ready",
        nativeSessionRef: opened.value.initialState.nativeRef!,
        cwd: "/synthetic",
        title: rawId,
        archived: false,
        transportModelId: "codexhost/antigravity-native",
        ephemeral: false,
        historyMode: "legacy",
        turnMappings: [],
        createdAt: "2026-09-15T00:00:00.000Z",
        updatedAt: "2026-09-15T00:00:00.000Z",
      } as StoredThreadRecordV1;
      records.set(id, record);
      const thread = runtime.register({
        record,
        session: opened.value,
        sessionId: id,
        thread: { id },
        turns: [],
        unsubmittedPrewarm,
      });
      return { id, thread, close: vi.spyOn(opened.value, "close") };
    };

    const prewarm = await add("ready-prewarm", true);
    await vi.advanceTimersByTimeAsync(1_000);
    await add("newer-ready", false);

    // Trigger over-cap (maxIdleSessions=1) well before the 2-minute draft deletion threshold.
    runtime.idleRelease.configure({ enabled: false, timeoutMinutes: 30, maxIdleSessions: 1 });
    runtime.idleRelease.check();
    await queue.drain();

    expect(prewarm.close).toHaveBeenCalledTimes(1);
    expect(runtime.get(prewarm.id)).toBeUndefined();
    expect(removeDraft).not.toHaveBeenCalled();
    runtime.idleRelease.stop();
  });

  it("does not reclaim an ordinary non-prewarm deferred-identity Thread after 2 minutes", async () => {
    const adapter = new FakeHarnessAdapter(harnessIdSchema.parse("pi"));
    const records = new Map<string, StoredThreadRecordV1>();
    const queue = new DesktopRequestQueue();
    const removeDraft = vi.fn();
    const repository = {
      find: async (id: string) => records.get(id) ?? null,
      alignSnapshot: async (record: StoredThreadRecordV1) => ({ record, turns: [] }),
      sessionTreeId: async (id: string) => id,
    } as unknown as ExternalThreadRepository;
    const runtime = new ExternalThreadRuntime({
      adapters: new Map([["pi", adapter]]),
      repository,
      consumeOutputs: async (thread) => {
        for await (const output of thread.session.outputs) void output;
      },
      diagnose: vi.fn(),
      idleRelease: {
        queue,
        canRelease: () => true,
        removeDraft,
      },
    });
    const opened = await adapter.open({ kind: "create", cwd: "/synthetic" });
    if (!opened.ok) throw new Error(opened.error.message);
    const id = hostThreadIdSchema.parse("ordinary-deferred-thread");
    const record: StoredThreadRecordV1 = {
      formatVersion: 1,
      revision: 1,
      hostThreadId: id,
      createRequestId: "create-ordinary-deferred",
      harnessId: adapter.harnessId,
      state: "creating",
      cwd: "/synthetic",
      title: "ordinary",
      archived: false,
      transportModelId: "codexhost/pi-native",
      ephemeral: false,
      historyMode: "legacy",
      turnMappings: [],
      createdAt: "2026-09-15T00:00:00.000Z",
      updatedAt: "2026-09-15T00:00:00.000Z",
    } as StoredThreadRecordV1;
    records.set(id, record);
    const close = vi.spyOn(opened.value, "close");
    runtime.register({
      record,
      session: opened.value,
      sessionId: id,
      thread: { id },
      turns: [],
      unsubmittedPrewarm: false,
    });
    runtime.idleRelease.configure({ enabled: false, timeoutMinutes: 30 });

    await vi.advanceTimersByTimeAsync(10 * MINUTE);
    await queue.drain();

    expect(close).not.toHaveBeenCalled();
    expect(removeDraft).not.toHaveBeenCalled();
    expect(runtime.get(id)).toBeDefined();
    expect(runtime.idleRelease.list()[0]).toMatchObject({
      threadId: id,
      state: "blocked",
      reason: "identity",
    });
    runtime.idleRelease.stop();
  });

  it("arms the safety timer when sequentially registering 2 sessions under maxIdleSessions=1 with enabled=false, including after runOperation ends", async () => {
    const adapter = new FakeHarnessAdapter(harnessIdSchema.parse("pi"));
    const records = new Map<string, StoredThreadRecordV1>();
    const queue = new DesktopRequestQueue();
    const repository = {
      find: async (id: string) => records.get(id) ?? null,
      alignSnapshot: async (record: StoredThreadRecordV1) => ({ record, turns: [] }),
      sessionTreeId: async (id: string) => id,
    } as unknown as ExternalThreadRepository;
    const runtime = new ExternalThreadRuntime({
      adapters: new Map([["pi", adapter]]),
      repository,
      consumeOutputs: async (thread) => {
        for await (const output of thread.session.outputs) void output;
      },
      diagnose: vi.fn(),
      idleRelease: {
        queue,
        canRelease: () => true,
      },
    });
    // Configure BEFORE registering any Threads so register() and runOperation() must arm the timer.
    runtime.idleRelease.configure({ enabled: false, timeoutMinutes: 30, maxIdleSessions: 1 });

    const addReady = async (rawId: string, insideOperation = false) => {
      const opened = await adapter.open({ kind: "create", cwd: "/synthetic" });
      if (!opened.ok) throw new Error(opened.error.message);
      const id = hostThreadIdSchema.parse(rawId);
      const record: StoredThreadRecordV1 = {
        formatVersion: 1,
        revision: 1,
        hostThreadId: id,
        createRequestId: `create-${rawId}`,
        harnessId: adapter.harnessId,
        state: "ready",
        nativeSessionRef: opened.value.initialState.nativeRef!,
        cwd: "/synthetic",
        title: rawId,
        archived: false,
        transportModelId: "codexhost/pi-native",
        ephemeral: false,
        historyMode: "legacy",
        turnMappings: [],
        createdAt: "2026-09-15T00:00:00.000Z",
        updatedAt: "2026-09-15T00:00:00.000Z",
      } as StoredThreadRecordV1;
      records.set(id, record);
      const register = () =>
        runtime.register({
          record,
          session: opened.value,
          sessionId: id,
          thread: { id },
          turns: [],
        });
      const thread = insideOperation
        ? await runtime.idleRelease.runOperation(id, async () => register())
        : register();
      return { id, thread, close: vi.spyOn(opened.value, "close") };
    };

    const first = await addReady("seq-1");
    await vi.advanceTimersByTimeAsync(1_000);
    const second = await addReady("seq-2");

    // No manual check(): registering the 2nd session armed the safety timer automatically.
    await vi.advanceTimersByTimeAsync(MINUTE);
    await queue.drain();
    expect(first.close).toHaveBeenCalledTimes(1);
    expect(runtime.get(first.id)).toBeUndefined();
    expect(runtime.get(second.id)).toBeDefined();

    // Registering a 3rd session inside runOperation (as AppServerHost.#startExternalThread does)
    // must arm the safety timer once the operation count drops to 0.
    await vi.advanceTimersByTimeAsync(1_000);
    const third = await addReady("seq-3", true);
    await vi.advanceTimersByTimeAsync(MINUTE);
    await queue.drain();
    expect(second.close).toHaveBeenCalledTimes(1);
    expect(runtime.get(second.id)).toBeUndefined();
    expect(runtime.get(third.id)).toBeDefined();
    runtime.idleRelease.stop();
  });

  it.each(["resolve", "reject"] as const)(
    "reschedules safety check after a close timeout settles late (%s) with enabled=false",
    async (lateOutcome) => {
      const f = await fixture();
      const firstClose = Promise.withResolvers<void>();
      let closeAttempt = 0;
      f.close.mockImplementation(async () => {
        closeAttempt += 1;
        if (closeAttempt === 1) {
          await firstClose.promise;
          await FakeHarnessSession.prototype.close.call(f.thread.session);
          return;
        }
        await FakeHarnessSession.prototype.close.call(f.thread.session);
      });
      f.idle.configure({ enabled: false, timeoutMinutes: 30 });

      // Trigger release via explicit releaseIdle() while enabled=false, then let it time out at 60s.
      const releasePromise = f.idle.releaseIdle();
      await vi.advanceTimersByTimeAsync(MINUTE);
      const firstResult = await releasePromise;
      expect(firstResult.skipped).toEqual([
        { threadId: f.id, harnessId: "pi", reason: "closeFailed" },
      ]);
      expect(f.runtime.get(f.id)).toBeDefined();

      // Advance past the 60s backoff while the first close is STILL in flight: no retry yet.
      await vi.advanceTimersByTimeAsync(2 * MINUTE);
      await f.queue.drain();
      expect(closeAttempt).toBe(1);

      if (lateOutcome === "resolve") {
        // Late resolve confirms the first close and wakes the safety check to retire immediately.
        firstClose.resolve();
        await vi.advanceTimersByTimeAsync(0);
        await f.queue.drain();
        expect(closeAttempt).toBe(1);
        expect(f.runtime.get(f.id)).toBeUndefined();
      } else {
        // Late reject clears closeInFlight and wakes the safety check to run the scheduled retry.
        firstClose.reject(new Error("late close failure"));
        await vi.advanceTimersByTimeAsync(0);
        await f.queue.drain();
        expect(closeAttempt).toBe(2);
        expect(f.runtime.get(f.id)).toBeUndefined();
      }
      f.idle.stop();
    },
  );
});
