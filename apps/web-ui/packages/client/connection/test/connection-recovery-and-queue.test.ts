import { Context } from "@deepseek-ai/cordis";
import type { StateVector } from "@codexhost/shared-contracts/constants";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  installConnection,
  type ConnectionHandle,
  type ConnectionHostInfo,
} from "../src/client/index.ts";
import type { ClientConnectionRpc, ConnectionRpcResult } from "../src/rpc.ts";

class FakeTarget extends EventTarget {
  visibilityState = "visible";
}

function createFakeBrowser() {
  const win = new EventTarget() as EventTarget & {
    navigator: { onLine: boolean };
    document: FakeTarget;
  };
  const doc = new FakeTarget();
  win.navigator = { onLine: true };
  win.document = doc;
  return { win, doc };
}

function createControllableSource() {
  let activeAbort: AbortSignal | undefined;
  let endGeneration: (() => void) | undefined;
  let reportReady: ((host: ConnectionHostInfo) => void) | undefined;
  let startedCount = 0;

  const source = (
    signal: AbortSignal,
    ready: (host: ConnectionHostInfo) => void,
  ): Promise<void> => {
    startedCount += 1;
    activeAbort = signal;
    reportReady = ready;
    return new Promise<void>((resolve) => {
      endGeneration = resolve;
      signal.addEventListener("abort", () => resolve(), { once: true });
    });
  };

  return {
    source,
    get startedCount() {
      return startedCount;
    },
    get activeAbort() {
      return activeAbort;
    },
    emitReady(host: ConnectionHostInfo) {
      reportReady?.(host);
    },
    dropGeneration() {
      endGeneration?.();
    },
  };
}

const BASE_VECTOR: StateVector = {
  catalogRev: 3,
  workspaceRev: 2,
  settingsRev: 1,
  modelsRev: 4,
  extensionsRev: 1,
  groupsRev: 2,
  permissionsRev: 1,
};

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

describe("Connection foreground wakeups, state-vector deduplication, and local-first prompt queue", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("triggers immediate liveness probes on repeat online, resume, pageshow, and >20s wall-clock sleep jumps", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
    const { win, doc } = createFakeBrowser();
    vi.stubGlobal("window", win);

    const ctx = new Context();
    const baseRpc: ClientConnectionRpc = {
      call: vi.fn(async () => ({ ok: true as const, value: null })),
    };
    installConnection(ctx, { transport: { rpc: baseRpc } });
    const connection = ctx.get("connection") as ConnectionHandle;
    const ctrl = createControllableSource();
    connection.registerGenerationSource(ctrl.source);

    const probeCalls: Array<{ hiddenMs?: number } | undefined> = [];
    const loop = connection.start({
      onProbeRequested: (options) => {
        probeCalls.push(options);
        return true;
      },
    });
    try {
      await flushMicrotasks();
      ctrl.emitReady({ home: "/Users/test", stateVector: BASE_VECTOR });
      await flushMicrotasks();
      expect(connection.state.getSnapshot()).toBe("connected");

      // Repeat `online` while already open must trigger an immediate liveness probe (never ignored).
      win.dispatchEvent(new Event("online"));
      expect(probeCalls).toHaveLength(1);

      // Page Lifecycle `resume` triggers foreground liveness probe.
      doc.dispatchEvent(new Event("resume"));
      await vi.advanceTimersByTimeAsync(0);
      expect(probeCalls).toHaveLength(2);

      // `pageshow` with `persisted: true` triggers foreground liveness probe.
      const pageshow = Object.assign(new Event("pageshow"), { persisted: true });
      win.dispatchEvent(pageshow);
      await vi.advanceTimersByTimeAsync(0);
      expect(probeCalls).toHaveLength(3);

      // Wall-clock sleep jump > 20s while visible triggers immediate probe with elapsed hiddenMs.
      vi.setSystemTime(Date.now() + 26_000);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(probeCalls).toHaveLength(4);
      expect((probeCalls[3]?.hiddenMs ?? 0) > 20_000).toBe(true);
    } finally {
      loop.stop();
    }
  });

  it("skips connection/reset reload storms when stateVector is unchanged and degrades cleanly when absent", async () => {
    const ctx = new Context();
    const baseRpc: ClientConnectionRpc = {
      call: vi.fn(async () => ({ ok: true as const, value: null })),
    };
    installConnection(ctx, { transport: { rpc: baseRpc } });
    const connection = ctx.get("connection") as ConnectionHandle;
    const ctrl = createControllableSource();
    connection.registerGenerationSource(ctrl.source);

    const onConnected = vi.fn();
    const loop = connection.start({ onConnected });
    try {
      // Generation 1: initial connect always fires onConnected (emits connection/reset).
      await flushMicrotasks();
      ctrl.emitReady({ home: "/Users/test", stateVector: BASE_VECTOR });
      await flushMicrotasks();
      expect(onConnected).toHaveBeenCalledTimes(1);

      // Generation 2: reconnect with identical stateVector -> 0 redundant reset reloads.
      ctrl.dropGeneration();
      await flushMicrotasks();
      ctrl.emitReady({ home: "/Users/test", stateVector: { ...BASE_VECTOR } });
      await flushMicrotasks();
      expect(connection.generation.getSnapshot()?.changedSubsystems?.size).toBe(0);
      expect(onConnected).toHaveBeenCalledTimes(1);

      // Generation 3: only catalogRev changed (handled by SessionManager) -> still skips non-catalog resets.
      ctrl.dropGeneration();
      await flushMicrotasks();
      ctrl.emitReady({
        home: "/Users/test",
        stateVector: { ...BASE_VECTOR, catalogRev: BASE_VECTOR.catalogRev + 1 },
      });
      await flushMicrotasks();
      expect(connection.generation.getSnapshot()?.changedSubsystems?.has("catalogRev")).toBe(true);
      expect(onConnected).toHaveBeenCalledTimes(1);

      // Generation 4: settingsRev changed -> emits connection/reset so settings refresh.
      ctrl.dropGeneration();
      await flushMicrotasks();
      ctrl.emitReady({
        home: "/Users/test",
        stateVector: {
          ...BASE_VECTOR,
          catalogRev: BASE_VECTOR.catalogRev + 1,
          settingsRev: BASE_VECTOR.settingsRev + 1,
        },
      });
      await flushMicrotasks();
      expect(onConnected).toHaveBeenCalledTimes(2);

      // Generation 5: older server omits stateVector -> degrades cleanly to legacy full reset.
      ctrl.dropGeneration();
      await flushMicrotasks();
      ctrl.emitReady({ home: "/Users/test" });
      await flushMicrotasks();
      expect(connection.generation.getSnapshot()?.changedSubsystems).toBeUndefined();
      expect(onConnected).toHaveBeenCalledTimes(3);
    } finally {
      loop.stop();
    }
  });

  it("queues unsent prompts during disconnect, flushes once on reconnect, and never re-sends in-flight prompts", async () => {
    const ctx = new Context();
    const calls: Array<{
      endpoint: string;
      requestId: string;
      resolve: (value: ConnectionRpcResult<unknown>) => void;
    }> = [];
    const baseRpc: ClientConnectionRpc = {
      call: vi.fn((_channel, endpoint, payload) => {
        const requestId = String(
          (payload as { args?: { requestId?: string } })?.args?.requestId ?? "",
        );
        return new Promise<ConnectionRpcResult<unknown>>((resolve) => {
          calls.push({ endpoint, requestId, resolve });
        });
      }),
    };
    installConnection(ctx, { transport: { rpc: baseRpc } });
    const connection = ctx.get("connection") as ConnectionHandle;
    const ctrl = createControllableSource();
    connection.registerGenerationSource(ctrl.source);

    const loop = connection.start({});
    try {
      await flushMicrotasks();
      ctrl.emitReady({ home: "/Users/test", stateVector: BASE_VECTOR });
      await flushMicrotasks();
      expect(connection.state.getSnapshot()).toBe("connected");

      // 1. Prompt submitted while connected leaves over the network immediately (already in-flight).
      const inflightPromise = connection.rpc.call("/api", "session/prompt", {
        args: { requestId: "req-already-sent", sessionId: "s1" },
      });
      expect(calls.map((c) => c.requestId)).toEqual(["req-already-sent"]);

      // 2. Connection drops -> gateway enters `connecting`.
      ctrl.dropGeneration();
      await flushMicrotasks();
      expect(connection.state.getSnapshot()).toBe("connecting");

      // 3. Submit two prompts while disconnected/reconnecting: neither hits the network yet.
      const queuedPromise = connection.rpc.call("/api", "session/prompt", {
        args: { requestId: "req-unsent-1", sessionId: "s1" },
      });
      const abortedController = new AbortController();
      const abortedPromise = connection.rpc.call(
        "/api",
        "session/prompt",
        { args: { requestId: "req-aborted-in-queue", sessionId: "s1" } },
        abortedController.signal,
      );
      expect(calls.map((c) => c.requestId)).toEqual(["req-already-sent"]);

      // Aborting a still-queued unsent prompt removes it cleanly without ever hitting the network.
      abortedController.abort(new Error("user cancelled"));
      await expect(abortedPromise).rejects.toThrow("user cancelled");

      // 4. Connection becomes ready -> unsent prompt flushes on the very first microtask
      // after `connected` is published, while the already-in-flight prompt is NEVER re-sent.
      const becameConnected = new Promise<void>((resolve) => {
        const stop = connection.state.subscribe(() => {
          if (connection.state.getSnapshot() === "connected") {
            stop();
            resolve();
          }
        });
      });
      ctrl.emitReady({ home: "/Users/test", stateVector: BASE_VECTOR });
      await becameConnected;
      await Promise.resolve();
      expect(calls.map((c) => c.requestId)).toEqual(["req-already-sent", "req-unsent-1"]);

      // 5. A second disconnect while `req-unsent-1` is now in-flight MUST NOT re-send it on reconnect.
      ctrl.dropGeneration();
      await flushMicrotasks();
      ctrl.emitReady({ home: "/Users/test", stateVector: BASE_VECTOR });
      await flushMicrotasks();
      expect(calls.map((c) => c.requestId)).toEqual(["req-already-sent", "req-unsent-1"]);

      calls[0]!.resolve({ ok: true, value: { accepted: true } });
      calls[1]!.resolve({ ok: true, value: { accepted: true } });
      await expect(inflightPromise).resolves.toEqual({ ok: true, value: { accepted: true } });
      await expect(queuedPromise).resolves.toEqual({ ok: true, value: { accepted: true } });
    } finally {
      loop.stop();
    }
  });
});
