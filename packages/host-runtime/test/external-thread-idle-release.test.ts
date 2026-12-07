import { FakeHarnessAdapter, FakeHarnessSession } from "@codexhost/harness-adapter/testing";
import type { StoredThreadRecordV1 } from "@codexhost/mapping-store";
import { harnessIdSchema, hostThreadIdSchema, hostTurnIdSchema } from "@codexhost/shared-contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DesktopRequestQueue } from "../src/desktop-request-queue.js";
import type { ExternalThreadRepository } from "../src/external-thread-repository.js";
import { ExternalThreadRuntime } from "../src/external-thread-runtime.js";

const MINUTE = 60_000;
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function fixture() {
  const adapter = new FakeHarnessAdapter(harnessIdSchema.parse("pi"));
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
  const runtime = new ExternalThreadRuntime({
    adapters: new Map([["pi", adapter]]),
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
  return { runtime, thread, id, idle, close, open, queue, diagnose, canRelease, onClosed };
}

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
    for (const timeoutMinutes of [0, 4, 1441, 10.5, NaN, Infinity]) {
      expect(() => f.idle.configure({ enabled: true, timeoutMinutes })).toThrow();
    }
    for (const maxIdleSessions of [0, -1, 2.5, NaN, Infinity]) {
      expect(() =>
        f.idle.configure({ enabled: true, timeoutMinutes: 10, maxIdleSessions }),
      ).toThrow();
    }
    expect(vi.getTimerCount()).toBe(0);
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
    if (reason === "creating") f.thread.record = { ...f.thread.record, state: "creating" };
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
      expect(f.close).toHaveBeenCalledTimes(1);
      expect(f.runtime.get(f.id)).toBe(f.thread);
      f.idle.stop();
    },
  );

  it.each(["confirmed", "persistence failure"] as const)(
    "rechecks the original idle release on a later request after timeout (%s)",
    async (outcome) => {
      const f = await fixture();
      const late = deferred();
      const cleanup = deferred();
      const blocked = { kind: "error", error: { code: -32075 } };
      f.close.mockImplementation(async () => {
        await late.promise;
        if (outcome === "persistence failure")
          f.thread.persistenceError = new Error("Store failed");
        await FakeHarnessSession.prototype.close.call(f.thread.session);
      });
      f.onClosed.mockImplementation(async () => {
        await cleanup.promise;
        return undefined;
      });
      f.idle.configure({ enabled: true, timeoutMinutes: 10 });
      try {
        await vi.advanceTimersByTimeAsync(11 * MINUTE);
        expect(await f.runtime.resolve(f.id)).toMatchObject(blocked);

        late.resolve();
        await vi.advanceTimersByTimeAsync(0);
        expect(f.onClosed).toHaveBeenCalledWith(f.thread);
        expect(await f.runtime.locate(f.id)).toMatchObject(blocked);
        expect(f.open).not.toHaveBeenCalled();

        cleanup.resolve();
        await vi.advanceTimersByTimeAsync(0);
        // A late close may record its result, but only a new request can retire its owner.
        expect(f.runtime.get(f.id)).toBe(f.thread);
        const [first, second] = await Promise.all([
          f.runtime.resolve(f.id),
          f.runtime.resolve(f.id),
        ]);
        if (outcome === "persistence failure") {
          expect(first).toMatchObject(blocked);
          expect(second).toMatchObject(blocked);
          expect(f.open).not.toHaveBeenCalled();
          return;
        }
        if (first.kind !== "external" || second.kind !== "external") {
          throw new Error(
            `Expected recovery after confirmed shutdown, got ${first.kind} and ${second.kind}`,
          );
        }
        expect(first.thread).toBe(second.thread);
        expect(first.thread).not.toBe(f.thread);
        expect(f.open).toHaveBeenCalledTimes(1);
        expect(f.open).toHaveBeenCalledWith(
          expect.objectContaining({ kind: "resume", nativeRef: f.thread.record.nativeSessionRef }),
        );
        await first.thread.session.close();
      } finally {
        f.idle.stop();
      }
    },
  );

  it("does not remove a replacement when an old close completes late", async () => {
    const f = await fixture();
    const late = deferred();
    f.close.mockImplementation(() => late.promise);
    f.thread.outputTask = Promise.resolve();
    f.idle.configure({ enabled: true, timeoutMinutes: 10 });
    await vi.advanceTimersByTimeAsync(10 * MINUTE);
    const replacement = f.runtime.register({
      record: f.thread.record,
      session: new FakeHarnessSession(harnessIdSchema.parse(f.thread.harnessId)),
      sessionId: f.id,
      thread: { id: f.id },
      turns: [],
    });
    late.resolve();
    await f.queue.drain();
    expect(f.runtime.get(f.id)).toBe(replacement);
    expect(f.diagnose).toHaveBeenCalled();
    f.idle.stop();
  });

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

    // Explicit enabled: false never evicts even when idle count exceeds maxIdleSessions.
    runtime.idleRelease.configure({ enabled: false, timeoutMinutes: 30, maxIdleSessions: 3 });
    runtime.idleRelease.check();
    await queue.drain();
    expect(agySessions.every((entry) => runtime.get(entry.id) !== undefined)).toBe(true);

    // Default maxIdleSessions (6) with 8 idle-evictable antigravity sessions (agy-2..agy-9)
    // evicts the 2 oldest evictable ones (agy-2, agy-3) and keeps agy-0 (running), agy-1 (background),
    // agy-4..agy-9 (6 newest idle), and all 4 pi sessions (separate Harness bucket).
    runtime.idleRelease.configure({ enabled: true, timeoutMinutes: 30 });
    expect(
      runtime.idleRelease
        .list()
        .filter((row) => row.harnessId === "antigravity" && row.reason === "none")
        .map((row) => row.threadId),
    ).toEqual(["agy-2", "agy-3"]);

    await vi.advanceTimersByTimeAsync(MINUTE);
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

    // Touch agy-4 so it becomes the MRU idle session, then tighten maxIdleSessions to 4:
    // agy-5 and agy-6 (now the oldest idle) are evicted while agy-4, agy-7, agy-8, agy-9 survive.
    runtime.idleRelease.touch(agySessions[4]!.thread);
    runtime.idleRelease.configure({ enabled: true, timeoutMinutes: 30, maxIdleSessions: 4 });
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
});
