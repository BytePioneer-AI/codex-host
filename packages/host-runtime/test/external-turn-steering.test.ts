import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  HarnessResult,
  HarnessSession,
  TurnCancelAccepted,
  TurnCancelCommand,
  TurnSteerAccepted,
} from "@codexhost/harness-adapter";

import { FakeHarnessSession } from "@codexhost/harness-adapter/testing";
import {
  THREAD_STEER_DELIVERY_PARAM,
  THREAD_STEER_STRICT_TARGET_PARAM,
  harnessIdSchema,
  hostTurnIdSchema,
} from "@codexhost/shared-contracts";

import { DesktopRequestQueue } from "../src/desktop-request-queue.js";
import {
  ExternalSteerError,
  ExternalSteerNotTakenError,
  ExternalSteerOutcomeUnknownError,
  ExternalTurnSteering,
  externalSteeringDelivery,
  insertNativeSteer,
} from "../src/external-turn-steering.js";

type Cancel = (command: TurnCancelCommand) => Promise<HarnessResult<TurnCancelAccepted>>;

function fixture() {
  const coordinator = new ExternalTurnSteering(50);
  const execute = vi
    .fn<Cancel>()
    .mockResolvedValue({ ok: true, value: { cancellationRequested: true } });
  const thread = {
    id: "thread",
    running: true,
    activeTurnId: hostTurnIdSchema.parse("old") as ReturnType<typeof hostTurnIdSchema.parse> | null,
    persistenceError: null as Error | null,
    session: { capabilities: {} as { steer?: boolean }, execute },
  };
  const started = {
    turnId: hostTurnIdSchema.parse("new"),
    turn: { id: "new" },
    gate: { promise: Promise.resolve(), resolve: vi.fn() },
  };
  const start = vi
    .fn<(text: string, assertActive: () => void) => Promise<typeof started>>()
    .mockResolvedValue(started);
  const replaced = { ...started, delivery: "newTurn" };
  const insert = vi
    .fn<
      (input: {
        turnId: ReturnType<typeof hostTurnIdSchema.parse>;
        text: string;
        clientUserMessageId?: string;
      }) => Promise<typeof started>
    >()
    .mockImplementation(async ({ turnId }) => ({ ...started, turnId }));
  const params = {
    threadId: "thread",
    expectedTurnId: "old",
    clientUserMessageId: "message",
    input: [{ type: "text", text: "new input" }],
  };
  const complete = () => {
    thread.running = false;
    thread.activeTurnId = null;
    coordinator.terminal("thread", "old", { status: "cancelled" });
  };
  const succeed = () => {
    thread.running = false;
    thread.activeTurnId = null;
    coordinator.terminal("thread", "old", { status: "succeeded" });
  };
  return {
    coordinator,
    execute,
    thread,
    start,
    started,
    replaced,
    insert,
    params,
    complete,
    succeed,
  };
}

afterEach(() => vi.useRealTimers());

describe("Host stop-then-start coordination", () => {
  it("preserves local image references when steering must stop and restart", async () => {
    const f = fixture();
    const input = [...f.params.input, { type: "localImage", path: "C:\\images\\second.png" }];
    const result = f.coordinator.run(f.thread, { ...f.params, input }, f.start, f.insert);
    await Promise.resolve();
    f.complete();
    await expect(result).resolves.toEqual(f.replaced);
    expect(f.start).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining("C:\\images\\second.png\nImage attachment: true"),
      expect.any(Function),
    );
    expect(f.insert).not.toHaveBeenCalled();
  });

  it("deduplicates image steers using the original input, not only its text", async () => {
    const f = fixture();
    f.thread.session.capabilities.steer = true;
    const params = {
      ...f.params,
      input: [...f.params.input, { type: "localImage", path: "/tmp/one.png" }],
    };
    await f.coordinator.run(f.thread, params, f.start, f.insert);
    await f.coordinator.run(f.thread, params, f.start, f.insert);
    expect(f.insert).toHaveBeenCalledOnce();
    await expect(
      f.coordinator.run(
        f.thread,
        { ...params, input: [...f.params.input, { type: "localImage", path: "/tmp/two.png" }] },
        f.start,
        f.insert,
      ),
    ).rejects.toMatchObject({ code: -32602 });
    expect(f.insert).toHaveBeenCalledOnce();
    expect(f.execute).not.toHaveBeenCalled();
  });

  it("waits for terminal projection, not cancel acknowledgement, and coalesces delivery retries", async () => {
    const f = fixture();
    const first = f.coordinator.run(f.thread, f.params, f.start, f.insert);
    const duplicate = f.coordinator.run(f.thread, f.params, f.start, f.insert);
    await Promise.resolve();
    expect(f.coordinator.hasPending("thread")).toBe(true);
    expect(f.start).not.toHaveBeenCalled();
    f.coordinator.terminal("thread", "other", { status: "cancelled" });
    await Promise.resolve();
    expect(f.start).not.toHaveBeenCalled();
    f.complete();
    await expect(first).resolves.toEqual(f.replaced);
    await expect(duplicate).resolves.toEqual(f.replaced);
    await expect(f.coordinator.run(f.thread, f.params, f.start, f.insert)).resolves.toEqual(
      f.replaced,
    );
    expect(f.execute).toHaveBeenCalledOnce();
    expect(f.start).toHaveBeenCalledExactlyOnceWith("new input", expect.any(Function));
    expect(f.coordinator.hasPending()).toBe(false);
  });

  it("also waits for acknowledgement when the old terminal arrives first", async () => {
    const f = fixture();
    const ack = Promise.withResolvers<Awaited<ReturnType<Cancel>>>();
    f.execute.mockReturnValue(ack.promise);
    const result = f.coordinator.run(f.thread, f.params, f.start, f.insert);
    f.complete();
    await Promise.resolve();
    expect(f.start).not.toHaveBeenCalled();
    ack.resolve({ ok: true, value: { cancellationRequested: true } });
    await expect(result).resolves.toEqual(f.replaced);
  });

  it("registers the waiter before synchronous cancellation completion", async () => {
    const f = fixture();
    f.execute.mockImplementation(async () => {
      f.complete();
      return { ok: true, value: { cancellationRequested: true } };
    });
    await expect(f.coordinator.run(f.thread, f.params, f.start, f.insert)).resolves.toEqual(
      f.replaced,
    );
  });

  it("rejects stale identities and invalid input without stopping anything", async () => {
    const f = fixture();
    await expect(
      f.coordinator.run(f.thread, { ...f.params, expectedTurnId: "wrong" }, f.start, f.insert),
    ).rejects.toMatchObject({ code: -32074 });
    for (const input of [
      [],
      [{ type: "text", text: " " }],
      [{ type: "localImage", path: "relative.png" }],
      [
        { type: "text", text: "/compact" },
        { type: "localImage", path: "/tmp/image.png" },
      ],
      [
        { type: "text", text: "valid" },
        { type: "image", url: "x" },
      ],
    ]) {
      await expect(
        f.coordinator.run(f.thread, { ...f.params, input }, f.start, f.insert),
      ).rejects.toMatchObject({ code: -32602 });
    }
    expect(f.execute).not.toHaveBeenCalled();
  });

  it("rejects concurrent replacements and conflicting message-id reuse", async () => {
    const f = fixture();
    const first = f.coordinator.run(f.thread, f.params, f.start, f.insert);
    await expect(
      f.coordinator.run(f.thread, { ...f.params, clientUserMessageId: "other" }, f.start, f.insert),
    ).rejects.toMatchObject({ code: -32072 });
    await expect(
      f.coordinator.run(
        f.thread,
        { ...f.params, input: [{ type: "text", text: "different" }] },
        f.start,
        f.insert,
      ),
    ).rejects.toMatchObject({ code: -32602 });
    f.complete();
    await first;
  });

  it.each(["acknowledgement", "terminal"])(
    "never starts after timing out on %s, even if it arrives later",
    async (waitingFor) => {
      vi.useFakeTimers();
      const f = fixture();
      const ack = Promise.withResolvers<Awaited<ReturnType<Cancel>>>();
      if (waitingFor === "acknowledgement") f.execute.mockReturnValue(ack.promise);
      const result = f.coordinator.run(f.thread, f.params, f.start, f.insert);
      const rejected = expect(result).rejects.toMatchObject({
        message: expect.stringContaining("Timed out"),
        notStarted: true,
      });
      await vi.advanceTimersByTimeAsync(50);
      await rejected;
      f.complete();
      ack.resolve({ ok: true, value: { cancellationRequested: true } });
      await Promise.resolve();
      expect(f.start).not.toHaveBeenCalled();
      expect(f.coordinator.hasPending()).toBe(false);
    },
  );

  it("keeps the input retryable when explicitly stopped before replacement starts", async () => {
    const f = fixture();
    const result = f.coordinator.run(f.thread, f.params, f.start, f.insert);
    f.coordinator.interrupt("thread", "old");
    await expect(result).rejects.toMatchObject({
      message: expect.stringContaining("stopped before starting"),
      notStarted: true,
    });
    expect(f.start).not.toHaveBeenCalled();
  });

  it.each(["close", "fault", "failed", "persistence", "autonomous", "interrupt"])(
    "does not replace after %s",
    async (reason) => {
      const f = fixture();
      const result = f.coordinator.run(f.thread, f.params, f.start, f.insert);
      const rejected = expect(result).rejects.toBeInstanceOf(Error);
      if (reason === "close") f.coordinator.close();
      else if (reason === "interrupt") f.coordinator.interrupt("thread", "old");
      else if (reason === "fault") f.coordinator.fault("thread", new Error("session fault"));
      else if (reason === "failed") {
        f.coordinator.terminal("thread", "old", {
          status: "failed",
          error: { code: "nativeFailure", message: "cancel failed", retryable: false },
        });
      } else {
        f.complete();
        if (reason === "persistence") f.thread.persistenceError = new Error("disk failure");
        else {
          f.thread.activeTurnId = hostTurnIdSchema.parse("autonomous");
          f.thread.running = true;
        }
      }
      await rejected;
      expect(f.start).not.toHaveBeenCalled();
    },
  );

  it.each(["interrupt", "fault"])(
    "honors %s after terminal resolution but before replacement admission",
    async (reason) => {
      const f = fixture();
      const result = f.coordinator.run(f.thread, f.params, f.start, f.insert);
      f.complete();
      if (reason === "interrupt") f.coordinator.interrupt("thread", "old");
      else f.coordinator.fault("thread", new Error("late fault"));
      await expect(result).rejects.toBeInstanceOf(Error);
      expect(f.start).not.toHaveBeenCalled();
    },
  );

  it.each(["interrupt", "close", "fault"])(
    "rechecks %s after asynchronous replacement preparation",
    async (reason) => {
      const f = fixture();
      const preparing = Promise.withResolvers<undefined>();
      const prepared = Promise.withResolvers<undefined>();
      f.start.mockImplementation(async (_text, assertActive) => {
        preparing.resolve(undefined);
        await prepared.promise;
        assertActive();
        return f.started;
      });
      const result = f.coordinator.run(f.thread, f.params, f.start, f.insert);
      f.complete();
      await preparing.promise;
      if (reason === "interrupt") f.coordinator.interrupt("thread", "old");
      else if (reason === "close") f.coordinator.close();
      else f.coordinator.fault("thread", new Error("preparation fault"));
      prepared.resolve(undefined);
      await expect(result).rejects.toBeInstanceOf(Error);
      expect(f.coordinator.hasPending()).toBe(false);
    },
  );

  it("propagates cancellation rejection and new-start failure without retrying", async () => {
    const f = fixture();
    f.execute.mockResolvedValueOnce({
      ok: false,
      error: { code: "nativeFailure", message: "stop rejected", retryable: false },
    });
    await expect(f.coordinator.run(f.thread, f.params, f.start, f.insert)).rejects.toThrow(
      "stop rejected",
    );
    expect(f.start).not.toHaveBeenCalled();
    const result = f.coordinator.run(f.thread, f.params, f.start, f.insert);
    f.start.mockRejectedValueOnce(new Error("start rejected"));
    f.complete();
    await expect(result).rejects.toThrow("start rejected");
    expect(f.start).toHaveBeenCalledOnce();
  });

  it("reports hasActiveReplacement only during live stop-then-start replacement, not capability reads or after failure", async () => {
    const f = fixture();
    const read =
      Promise.withResolvers<Awaited<ReturnType<NonNullable<HarnessSession["readCapabilities"]>>>>();
    const thread = Object.assign(f.thread, {
      session: { ...f.thread.session, readCapabilities: () => read.promise },
    });
    const replacing = Promise.withResolvers<undefined>();
    const releaseStart = Promise.withResolvers<undefined>();
    f.start.mockImplementation(async (_text, assertActive) => {
      replacing.resolve(undefined);
      await releaseStart.promise;
      assertActive();
      return f.started;
    });
    const run = f.coordinator.run(thread, f.params, f.start, f.insert);
    expect(f.coordinator.hasPending("thread")).toBe(true);
    expect(f.coordinator.hasActiveReplacement("thread")).toBe(false);

    read.resolve({
      ...new FakeHarnessSession(harnessIdSchema.parse("pi")).capabilities,
      steer: false,
    });
    await vi.waitFor(() => expect(f.execute).toHaveBeenCalledOnce());
    expect(f.coordinator.hasActiveReplacement("thread")).toBe(true);

    f.complete();
    await replacing.promise;
    expect(f.coordinator.hasActiveReplacement("thread")).toBe(true);

    f.coordinator.interrupt("thread", "old");
    expect(f.coordinator.hasActiveReplacement("thread")).toBe(false);

    releaseStart.resolve(undefined);
    await expect(run).rejects.toMatchObject({ code: -32074 });
    expect(f.coordinator.hasActiveReplacement("thread")).toBe(false);
  });
});

describe("Host native steering", () => {
  it("takes input into the active Turn without cancelling, once per message identity", async () => {
    const f = fixture();
    f.thread.session.capabilities.steer = true;
    const first = f.coordinator.run(f.thread, f.params, f.start, f.insert);
    const duplicate = f.coordinator.run(f.thread, f.params, f.start, f.insert);
    await expect(first).resolves.toEqual({ ...f.started, turnId: "old", delivery: "activeTurn" });
    await expect(duplicate).resolves.toEqual({
      ...f.started,
      turnId: "old",
      delivery: "activeTurn",
    });
    expect(f.insert).toHaveBeenCalledExactlyOnceWith({
      turnId: "old",
      text: "new input",
      clientUserMessageId: "message",
    });
    expect(f.execute).not.toHaveBeenCalled();
    expect(f.start).not.toHaveBeenCalled();
    expect(f.coordinator.hasPending()).toBe(false);
  });

  it("keeps the active-Turn check and releases a failed message identity for retry", async () => {
    const f = fixture();
    f.thread.session.capabilities.steer = true;
    await expect(
      f.coordinator.run(f.thread, { ...f.params, expectedTurnId: "stale" }, f.start, f.insert),
    ).rejects.toMatchObject({ code: -32074 });
    f.insert.mockRejectedValueOnce(new Error("native rejected"));
    await expect(f.coordinator.run(f.thread, f.params, f.start, f.insert)).rejects.toThrow(
      "native rejected",
    );
    await expect(f.coordinator.run(f.thread, f.params, f.start, f.insert)).resolves.toMatchObject({
      delivery: "activeTurn",
    });
    expect(f.insert).toHaveBeenCalledTimes(2);
  });
  it("waits for persistence and releases a failed steering reservation", async () => {
    const f = fixture();
    f.thread.session.capabilities.steer = true;
    const saved = Promise.withResolvers<void>();
    const send = () =>
      f.coordinator.run(f.thread, f.params, f.start, f.insert, undefined, () => saved.promise);
    const first = send();
    expect(send()).toBe(first);
    await Promise.resolve();
    expect(f.insert).not.toHaveBeenCalled();
    saved.reject(new Error("private queue path"));
    await expect(first).rejects.toMatchObject({
      code: -32074,
      message: "Cannot save queued input before steering",
      notStarted: true,
    });
    expect(f.coordinator.hasPending()).toBe(false);
    expect(f.insert).not.toHaveBeenCalled();
    expect(f.execute).not.toHaveBeenCalled();
    await expect(
      f.coordinator.run(f.thread, f.params, f.start, f.insert, undefined, async () => {}),
    ).resolves.toMatchObject({ delivery: "activeTurn" });
    expect(f.insert).toHaveBeenCalledOnce();
  });

  it("retains an unknown receipt so retrying the same identity cannot send it twice", async () => {
    const f = fixture();
    f.thread.session.capabilities.steer = true;
    const unknown = new ExternalSteerOutcomeUnknownError(new Error("native reply lost"));
    f.insert.mockRejectedValueOnce(unknown);
    const first = f.coordinator.run(f.thread, f.params, f.start, f.insert);
    await expect(first).rejects.toBe(unknown);
    const retry = f.coordinator.run(f.thread, f.params, f.start, f.insert);
    expect(retry).toBe(first);
    await expect(retry).rejects.toBe(unknown);
    expect(f.insert).toHaveBeenCalledOnce();
    expect(f.start).not.toHaveBeenCalled();
    expect(f.execute).not.toHaveBeenCalled();
  });

  it("rejects a disabled Harness after rewriting without delivering new input", async () => {
    const rewritten = Promise.withResolvers<string>();
    const delivered: unknown[] = [];
    let enabled = true;
    const thread = {
      pendingSteerProjections: new Set<Promise<void>>(),
      steeredTurnIds: new Set<ReturnType<typeof hostTurnIdSchema.parse>>(),
      session: {
        async execute(command: unknown) {
          delivered.push(command);
          throw new Error("Disabled Harness received input");
        },
      },
    };
    const insertion = insertNativeSteer(
      thread,
      { turnId: hostTurnIdSchema.parse("active"), text: "Ask the reviewer" },
      {
        rewriteMentions: () => rewritten.promise,
        beforeExecute: () => {
          if (!enabled) throw new ExternalSteerError(-32070, "Harness is unavailable");
        },
        project: async () => {},
        diagnose: () => {},
      },
    );
    enabled = false;
    rewritten.resolve("Ask the reviewer for feedback");
    await expect(insertion).rejects.toMatchObject({ code: -32070 });
    expect(delivered).toEqual([]);
  });

  it("classifies an execute exception as an unknown outcome and releases projection ordering", async () => {
    const thread = {
      pendingSteerProjections: new Set<Promise<void>>(),
      steeredTurnIds: new Set<ReturnType<typeof hostTurnIdSchema.parse>>(),
      session: { execute: vi.fn().mockRejectedValue(new Error("native reply lost")) },
    };
    const host = { project: vi.fn(), diagnose: vi.fn() };
    await expect(
      insertNativeSteer(thread, { turnId: hostTurnIdSchema.parse("old"), text: "input" }, host),
    ).rejects.toBeInstanceOf(ExternalSteerOutcomeUnknownError);
    expect(thread.pendingSteerProjections.size).toBe(0);
    expect(thread.steeredTurnIds.size).toBe(0);
    expect(host.project).not.toHaveBeenCalled();
  });

  it("unblocks in-flight steer confirmation on Host shutdown so DesktopRequestQueue.drain() cannot deadlock", async () => {
    const queue = new DesktopRequestQueue();
    const shutdown = new AbortController();
    const started = Promise.withResolvers<void>();
    const neverSettled = Promise.withResolvers<HarnessResult<TurnSteerAccepted>>();
    const thread = {
      pendingSteerProjections: new Set<Promise<void>>(),
      steeredTurnIds: new Set<ReturnType<typeof hostTurnIdSchema.parse>>(),
      session: {
        execute: vi.fn(() => {
          started.resolve();
          return neverSettled.promise;
        }),
      },
    };
    const host = { project: vi.fn(), diagnose: vi.fn(), signal: shutdown.signal };
    const steered = queue.groupSteer("thread-1", "turn-1", () =>
      insertNativeSteer(
        thread,
        { turnId: hostTurnIdSchema.parse("turn-1"), text: "group steer", group: {} },
        host,
      ),
    );
    await started.promise;
    const drained = queue.drain();
    shutdown.abort();
    await expect(steered).rejects.toBeInstanceOf(ExternalSteerOutcomeUnknownError);
    await expect(drained).resolves.toBeUndefined();
    expect(thread.pendingSteerProjections.size).toBe(0);
    expect(host.project).not.toHaveBeenCalled();
    // Late adapter rejection after session.close() settleAll must stay harmless.
    neverSettled.reject(new Error("session closed"));

    // Pre-handoff abort rejects as not-taken without invoking native execute.
    const executeAfterClose = vi.fn();
    await expect(
      insertNativeSteer(
        {
          pendingSteerProjections: new Set(),
          steeredTurnIds: new Set(),
          session: { execute: executeAfterClose },
        },
        { turnId: hostTurnIdSchema.parse("turn-2"), text: "after close", group: {} },
        host,
      ),
    ).rejects.toBeInstanceOf(ExternalSteerNotTakenError);
    expect(executeAfterClose).not.toHaveBeenCalled();
  });

  it.each([true, false])(
    "honors the strict target policy (%s) when the Harness refuses an ended Turn",
    async (strictTarget) => {
      const f = fixture();
      f.thread.session.capabilities.steer = true;
      f.insert.mockImplementationOnce(async () => {
        f.thread.running = false;
        f.thread.activeTurnId = null;
        throw new ExternalSteerNotTakenError("Turn ended first");
      });
      const result = f.coordinator.run(
        f.thread,
        { ...f.params, ...(strictTarget ? { [THREAD_STEER_STRICT_TARGET_PARAM]: true } : {}) },
        f.start,
        f.insert,
      );
      if (strictTarget) {
        await expect(result).rejects.toMatchObject({
          code: -32074,
          message: "External steering target is no longer active",
        });
        expect(f.start).not.toHaveBeenCalled();
      } else {
        await expect(result).resolves.toEqual(f.replaced);
        expect(f.start).toHaveBeenCalledOnce();
      }
      expect(f.execute).not.toHaveBeenCalled();
    },
  );

  it("does not cancel a different Turn when native refusal arrives late", async () => {
    const f = fixture();
    f.thread.session.capabilities.steer = true;
    f.insert.mockImplementationOnce(async () => {
      f.thread.activeTurnId = hostTurnIdSchema.parse("autonomous");
      throw new ExternalSteerNotTakenError("requested Turn ended");
    });
    await expect(f.coordinator.run(f.thread, f.params, f.start, f.insert)).rejects.toMatchObject({
      code: -32074,
    });
    expect(f.execute).not.toHaveBeenCalled();
    expect(f.start).not.toHaveBeenCalled();
  });

  it("waits out a presented same-Turn steer without cancelling, then starts it", async () => {
    const f = fixture();
    f.thread.session.capabilities.steer = true;
    f.insert.mockRejectedValueOnce(new ExternalSteerNotTakenError("no step boundary"));
    const result = f.coordinator.run(
      f.thread,
      { ...f.params, [THREAD_STEER_DELIVERY_PARAM]: "activeTurn" },
      f.start,
      f.insert,
    );
    await vi.waitFor(() => expect(f.insert).toHaveBeenCalledOnce());
    await vi.waitFor(() => expect(f.coordinator.hasPending("thread")).toBe(true));
    // The Turn must keep running: stopping it is the interruption the steer was meant to avoid.
    expect(f.execute).not.toHaveBeenCalled();
    expect(f.start).not.toHaveBeenCalled();
    // A natural end lets the presented input start; only stop/cancel rejects it.
    f.succeed();
    await expect(result).resolves.toEqual(f.replaced);
    expect(f.start).toHaveBeenCalledExactlyOnceWith("new input", expect.any(Function));
  });

  it.each([
    { presented: true, ended: true },
    { presented: false, ended: true },
    { presented: false, ended: false },
  ])(
    "honors Stop for every late steer refusal (presented=$presented, ended=$ended)",
    async ({ presented, ended }) => {
      const f = fixture();
      f.thread.session.capabilities.steer = true;
      const refusal = Promise.withResolvers<never>();
      f.insert.mockReturnValue(refusal.promise);
      const params = presented
        ? { ...f.params, [THREAD_STEER_DELIVERY_PARAM]: "activeTurn" }
        : f.params;
      const steer = (clientUserMessageId: string) =>
        f.coordinator.run(f.thread, { ...params, clientUserMessageId }, f.start, f.insert);
      const attempts = [steer("first"), steer("second")];
      f.coordinator.interrupt("thread", "old");
      if (ended) f.complete();
      refusal.reject(new ExternalSteerNotTakenError("no step boundary"));
      for (const result of await Promise.allSettled(attempts)) {
        expect(result).toMatchObject({
          status: "rejected",
          reason: { code: -32074, message: expect.stringContaining("stopped"), notStarted: true },
        });
      }
      expect(f.execute).not.toHaveBeenCalled();
      expect(f.start).not.toHaveBeenCalled();
    },
  );

  it("does not start a presented steer when the waited Turn ends cancelled", async () => {
    const f = fixture();
    f.thread.session.capabilities.steer = true;
    f.insert.mockRejectedValueOnce(new ExternalSteerNotTakenError("no step boundary"));
    const result = f.coordinator.run(
      f.thread,
      { ...f.params, [THREAD_STEER_DELIVERY_PARAM]: "activeTurn" },
      f.start,
      f.insert,
    );
    await vi.waitFor(() => expect(f.coordinator.hasPending("thread")).toBe(true));
    f.thread.running = false;
    f.thread.activeTurnId = null;
    expect(f.coordinator.terminal("thread", "old", { status: "cancelled" })).toBe(true);
    await expect(result).rejects.toMatchObject({
      code: -32074,
      message: expect.stringContaining("stopped"),
    });
    expect(f.start).not.toHaveBeenCalled();
  });

  it("does not start a presented steer after its Turn identity failed to persist", async () => {
    const f = fixture();
    f.thread.session.capabilities.steer = true;
    f.insert.mockRejectedValueOnce(new ExternalSteerNotTakenError("no step boundary"));
    const result = f.coordinator.run(
      f.thread,
      { ...f.params, [THREAD_STEER_DELIVERY_PARAM]: "activeTurn" },
      f.start,
      f.insert,
    );
    await vi.waitFor(() => expect(f.coordinator.hasPending("thread")).toBe(true));
    f.thread.running = false;
    f.thread.activeTurnId = null;
    f.thread.persistenceError = new Error("disk full");
    expect(f.coordinator.terminal("thread", "old", { status: "succeeded" })).toBe(true);
    await expect(result).rejects.toMatchObject({
      code: -32074,
      message: "Previous External Turn identity could not be persisted",
    });
    expect(f.start).not.toHaveBeenCalled();
  });

  it("starts a presented same-Turn steer at once when that Turn already ended", async () => {
    const f = fixture();
    f.thread.session.capabilities.steer = true;
    f.insert.mockImplementationOnce(async () => {
      f.thread.running = false;
      f.thread.activeTurnId = null;
      throw new ExternalSteerNotTakenError("Turn ended first");
    });
    await expect(
      f.coordinator.run(
        f.thread,
        { ...f.params, [THREAD_STEER_DELIVERY_PARAM]: "activeTurn" },
        f.start,
        f.insert,
      ),
    ).resolves.toEqual(f.replaced);
    expect(f.execute).not.toHaveBeenCalled();
    expect(f.start).toHaveBeenCalledOnce();
  });

  it("rejects a strict presented same-Turn steer instead of waiting for its Turn", async () => {
    const f = fixture();
    f.thread.session.capabilities.steer = true;
    f.insert.mockRejectedValueOnce(new ExternalSteerNotTakenError("no step boundary"));
    await expect(
      f.coordinator.run(
        f.thread,
        {
          ...f.params,
          [THREAD_STEER_DELIVERY_PARAM]: "activeTurn",
          [THREAD_STEER_STRICT_TARGET_PARAM]: true,
        },
        f.start,
        f.insert,
      ),
    ).rejects.toMatchObject({ code: -32074 });
    expect(f.execute).not.toHaveBeenCalled();
    expect(f.start).not.toHaveBeenCalled();
  });

  it("gives up waiting for a presented same-Turn steer without cancelling it", async () => {
    const f = fixture();
    f.thread.session.capabilities.steer = true;
    f.insert.mockRejectedValueOnce(new ExternalSteerNotTakenError("no step boundary"));
    await expect(
      f.coordinator.run(
        f.thread,
        { ...f.params, [THREAD_STEER_DELIVERY_PARAM]: "activeTurn" },
        f.start,
        f.insert,
      ),
    ).rejects.toMatchObject({
      code: -32074,
      message: expect.stringContaining("Timed out waiting for the active External Turn"),
    });
    expect(f.execute).not.toHaveBeenCalled();
    expect(f.start).not.toHaveBeenCalled();
  });

  it("leaves the queue transition to normal completion if a strict target finishes naturally", async () => {
    const f = fixture();
    const result = f.coordinator.run(
      f.thread,
      { ...f.params, [THREAD_STEER_STRICT_TARGET_PARAM]: true },
      f.start,
      f.insert,
    );
    await vi.waitFor(() => expect(f.execute).toHaveBeenCalledOnce());
    f.thread.running = false;
    f.thread.activeTurnId = null;
    expect(f.coordinator.terminal("thread", "old", { status: "succeeded" })).toBe(false);
    await expect(result).rejects.toMatchObject({
      code: -32074,
      message: "External steering target is no longer active",
    });
    expect(f.start).not.toHaveBeenCalled();
  });

  it("waits for an ending Turn whose cancel is refused as inactive", async () => {
    const f = fixture();
    f.thread.session.capabilities.steer = true;
    f.insert.mockRejectedValueOnce(new ExternalSteerNotTakenError("no tool running"));
    f.execute.mockResolvedValueOnce({
      ok: false,
      error: { code: "invalidState", message: "Turn is not active", retryable: false },
    });
    const result = f.coordinator.run(f.thread, f.params, f.start, f.insert);
    await vi.waitFor(() => expect(f.execute).toHaveBeenCalledOnce());
    f.complete();
    await expect(result).resolves.toEqual(f.replaced);
  });

  it("reads remote capabilities without trusting the open-time snapshot", async () => {
    const f = fixture();
    const capabilities = {
      ...new FakeHarnessSession(harnessIdSchema.parse("pi")).capabilities,
      steer: true,
    };
    const readCapabilities = vi.fn(async () => capabilities);
    const thread = { ...f.thread, session: { ...f.thread.session, readCapabilities } };
    await expect(externalSteeringDelivery(thread)).resolves.toBe("activeTurn");
    await expect(f.coordinator.run(thread, f.params, f.start, f.insert)).resolves.toMatchObject({
      delivery: "activeTurn",
    });
    expect(readCapabilities).toHaveBeenCalledTimes(2);
    expect(f.execute).not.toHaveBeenCalled();
    capabilities.steer = false;
    await expect(externalSteeringDelivery(thread)).resolves.toBe("newTurn");
  });

  it.each(["ended", "changed", "closed", "failed", "interrupt", "fault"])(
    "does not deliver after capability read %s",
    async (reason) => {
      const f = fixture();
      const read =
        Promise.withResolvers<
          Awaited<ReturnType<NonNullable<HarnessSession["readCapabilities"]>>>
        >();
      const thread = Object.assign(f.thread, {
        session: { ...f.thread.session, readCapabilities: () => read.promise },
      });
      const result = f.coordinator.run(thread, f.params, f.start, f.insert);
      const rejected = expect(result).rejects.toBeInstanceOf(Error);
      if (reason === "ended") f.complete();
      if (reason === "changed") f.thread.activeTurnId = hostTurnIdSchema.parse("other");
      if (reason === "closed") f.coordinator.close();
      if (reason === "interrupt") f.coordinator.interrupt("thread", "old");
      if (reason === "fault") f.coordinator.fault("thread", new Error("session fault"));
      if (reason === "failed") read.reject(new Error("broker disconnected"));
      else
        read.resolve({
          ...new FakeHarnessSession(harnessIdSchema.parse("pi")).capabilities,
          steer: true,
        });
      await rejected;
      expect(f.insert).not.toHaveBeenCalled();
      expect(f.execute).not.toHaveBeenCalled();
      expect(f.start).not.toHaveBeenCalled();
      expect(f.coordinator.hasPending()).toBe(false);
    },
  );

  it("rejects replacement without cancelling if the Harness is disabled during the capability read", async () => {
    const f = fixture();
    const session = new FakeHarnessSession(harnessIdSchema.parse("pi"));
    const read = Promise.withResolvers<typeof session.capabilities>();
    const cancelled: TurnCancelCommand[] = [];
    const thread = {
      ...f.thread,
      session: {
        capabilities: session.capabilities,
        readCapabilities: () => read.promise,
        execute: async (command: TurnCancelCommand) => {
          cancelled.push(command);
          throw new Error("Unexpected cancel");
        },
      },
    };
    let enabled = true;
    const steering = new ExternalTurnSteering(50, {
      sharedHarnessDisabled: async () => false,
      hasActiveAdapter: () => enabled,
    });
    const result = steering.run(thread, f.params, f.start, f.insert);
    enabled = false;
    read.resolve({ ...session.capabilities, steer: false });
    await expect(result).rejects.toMatchObject({ code: -32070 });
    expect(cancelled).toEqual([]);
  });

  it("does not replace an active Turn interrupted during the enablement check", async () => {
    const f = fixture();
    const checking = Promise.withResolvers<void>();
    const enabled = Promise.withResolvers<boolean>();
    const steering = new ExternalTurnSteering(50, {
      sharedHarnessDisabled: () => {
        checking.resolve();
        return enabled.promise;
      },
      hasActiveAdapter: () => true,
    });
    const cancelled: TurnCancelCommand[] = [];
    const thread = {
      ...f.thread,
      session: {
        ...f.thread.session,
        execute: async (command: TurnCancelCommand) => {
          cancelled.push(command);
          throw new Error("Unexpected replacement cancellation");
        },
      },
    };
    const result = steering.run(thread, f.params, f.start, f.insert);
    await checking.promise;
    steering.interrupt(thread.id, "old");
    enabled.resolve(false);
    await expect(result).rejects.toMatchObject({
      code: -32074,
      message: "External replacement was stopped before starting",
    });
    expect(cancelled).toEqual([]);
  });

  it("reserves the Thread during remote capability reads and coalesces retries", async () => {
    const f = fixture();
    const read =
      Promise.withResolvers<Awaited<ReturnType<NonNullable<HarnessSession["readCapabilities"]>>>>();
    const readCapabilities = vi.fn(() => read.promise);
    const thread = Object.assign(f.thread, { session: { ...f.thread.session, readCapabilities } });
    const first = f.coordinator.run(thread, f.params, f.start, f.insert);
    const retry = f.coordinator.run(thread, f.params, f.start, f.insert);
    expect(f.coordinator.hasPending("thread")).toBe(true);
    await expect(
      f.coordinator.run(thread, { ...f.params, clientUserMessageId: "another" }, f.start, f.insert),
    ).rejects.toMatchObject({ code: -32072 });
    read.resolve({
      ...new FakeHarnessSession(harnessIdSchema.parse("pi")).capabilities,
      steer: true,
    });
    await expect(first).resolves.toMatchObject({ delivery: "activeTurn" });
    await expect(retry).resolves.toMatchObject({ delivery: "activeTurn" });
    expect(readCapabilities).toHaveBeenCalledOnce();
    expect(f.insert).toHaveBeenCalledOnce();
    expect(f.coordinator.hasPending()).toBe(false);
  });

  it("decides delivery from the live capability, and always restarts for commands", () => {
    const f = fixture();
    expect(externalSteeringDelivery(f.thread, "go")).toBe("newTurn");
    f.thread.session.capabilities.steer = true;
    expect(externalSteeringDelivery(f.thread, "go")).toBe("activeTurn");
    const withCommands = {
      ...f.thread,
      session: {
        ...f.thread.session,
        commands: {
          list: async () => ({ ok: true, value: { commands: [] } }),
          execute: async () => ({ ok: true, value: { turnId: hostTurnIdSchema.parse("x") } }),
        } satisfies NonNullable<HarnessSession["commands"]>,
      },
    };
    expect(externalSteeringDelivery(withCommands, "/compact now")).toBe("newTurn");
    expect(externalSteeringDelivery(withCommands, "compact now")).toBe("activeTurn");
  });
});
