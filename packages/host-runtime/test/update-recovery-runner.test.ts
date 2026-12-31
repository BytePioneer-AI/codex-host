import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  UPDATE_RECOVERY_DISMISS_METHOD,
  UPDATE_RECOVERY_GET_METHOD,
} from "@codexhost/shared-contracts";
import {
  UPDATE_RECOVERY_MANIFEST_VERSION,
  writeUpdateRecoveryManifest,
  type UpdateRecoveryManifest,
  type UpdateRecoveryThreadSnapshot,
} from "../src/update-recovery-manifest.js";
import {
  UPDATE_RECOVERY_STALE_MANIFEST_MS,
  UpdateRecoveryRunner,
  createHostUpdateRecoveryRunner,
  type UpdateRecoveryThreadResumeOutcome,
} from "../src/update-recovery-runner.js";
import { ExternalThreadQueue } from "../src/external-thread-queue.js";
import { handleHostUpdateRequest } from "../src/update-rpc.js";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "codexhost-recovery-runner-"));
  tempDirs.push(dir);
  return dir;
}

function makeThread(
  threadId: string,
  overrides: Partial<UpdateRecoveryThreadSnapshot> = {},
): UpdateRecoveryThreadSnapshot {
  return {
    threadId,
    harnessId: "antigravity",
    title: `Task ${threadId}`,
    turnId: `turn-${threadId}`,
    parentThreadId: null,
    wasWaitingForInteraction: false,
    interruptedAtMs: 1_000_000,
    ...overrides,
  };
}

function makeManifest(overrides: Partial<UpdateRecoveryManifest> = {}): UpdateRecoveryManifest {
  return {
    version: UPDATE_RECOVERY_MANIFEST_VERSION,
    fromVersion: "1.0.0",
    toVersion: "1.1.0",
    createdAtMs: 1_000_000,
    autoResume: true,
    threads: [makeThread("t-1")],
    ...overrides,
  };
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("UpdateRecoveryRunner", () => {
  it("runs auto-resume with bounded concurrency (<= 2) and isolates per-thread failures", async () => {
    const dataDir = await makeTempDir();
    await writeUpdateRecoveryManifest(
      dataDir,
      makeManifest({
        threads: [
          makeThread("t-1"),
          makeThread("t-2"),
          makeThread("t-3"),
          makeThread("t-4"),
          makeThread("t-5"),
        ],
      }),
    );

    let inFlight = 0;
    let peakConcurrency = 0;
    const resumedOrder: string[] = [];
    const runner = new UpdateRecoveryRunner({
      dataDirectory: dataDir,
      now: () => 1_005_000,
      resumeThread: async (thread): Promise<UpdateRecoveryThreadResumeOutcome> => {
        inFlight += 1;
        peakConcurrency = Math.max(peakConcurrency, inFlight);
        resumedOrder.push(thread.threadId);
        await new Promise((resolve) => setTimeout(resolve, 15));
        inFlight -= 1;
        if (thread.threadId === "t-2") {
          return { status: "failed", error: "adapter temporarily offline" };
        }
        if (thread.threadId === "t-4") {
          return { status: "skipped", reason: "archived" };
        }
        return { status: "resumed" };
      },
    });

    const prepared = await runner.start();
    expect(prepared.autoResumeActive).toBe(true);
    expect([...prepared.autoResumingThreadIds]).toEqual(["t-1", "t-2", "t-3", "t-4", "t-5"]);
    await runner.whenIdle();

    expect(peakConcurrency).toBeLessThanOrEqual(2);
    expect(peakConcurrency).toBe(2);
    expect(resumedOrder).toHaveLength(5);

    const state = runner.getState();
    expect(state.recovery).not.toBeNull();
    expect(state.recovery?.threads.map((t) => [t.threadId, t.status, t.error])).toEqual([
      ["t-1", "resumed", undefined],
      ["t-2", "failed", "adapter temporarily offline"],
      ["t-3", "resumed", undefined],
      ["t-5", "resumed", undefined],
    ]);
  });

  it("downgrades stale manifests (>10min) to manual without starting any turns", async () => {
    const dataDir = await makeTempDir();
    await writeUpdateRecoveryManifest(
      dataDir,
      makeManifest({
        createdAtMs: 1_000_000,
        threads: [makeThread("t-stale-1"), makeThread("t-stale-2")],
      }),
    );

    let calls = 0;
    const runner = new UpdateRecoveryRunner({
      dataDirectory: dataDir,
      now: () => 1_000_000 + UPDATE_RECOVERY_STALE_MANIFEST_MS + 1,
      resumeThread: async () => {
        calls += 1;
        return { status: "resumed" };
      },
    });

    const prepared = await runner.start();
    await runner.whenIdle();

    expect(prepared.autoResumeActive).toBe(false);
    expect(calls).toBe(0);
    expect(runner.getState().recovery?.threads.every((t) => t.status === "manual")).toBe(true);
  });

  it("skips auto-resume for threads waiting on user interaction (approval/question safety)", async () => {
    const dataDir = await makeTempDir();
    await writeUpdateRecoveryManifest(
      dataDir,
      makeManifest({
        threads: [
          makeThread("t-approval", { wasWaitingForInteraction: true }),
          makeThread("t-normal", { wasWaitingForInteraction: false }),
        ],
      }),
    );

    const resumed: string[] = [];
    const runner = new UpdateRecoveryRunner({
      dataDirectory: dataDir,
      now: () => 1_001_000,
      resumeThread: async (thread) => {
        resumed.push(thread.threadId);
        return { status: "resumed" };
      },
    });

    const prepared = await runner.start();
    await runner.whenIdle();

    expect([...prepared.autoResumingThreadIds]).toEqual(["t-normal"]);
    expect([...prepared.manualThreadIds]).toEqual(["t-approval"]);
    expect(resumed).toEqual(["t-normal"]);
    expect(runner.threadStatus("t-approval")).toBe("manual");
    expect(runner.threadStatus("t-normal")).toBe("resumed");
  });

  it("keeps dismiss idempotent and exposes recovery RPC handlers even without an update coordinator", async () => {
    const dataDir = await makeTempDir();
    const emptyRunner = new UpdateRecoveryRunner({
      dataDirectory: dataDir,
      resumeThread: async () => ({ status: "resumed" }),
    });
    await emptyRunner.start();
    expect(emptyRunner.getState()).toEqual({ recovery: null });
    expect(emptyRunner.dismiss()).toEqual({ dismissed: false });

    await writeUpdateRecoveryManifest(
      dataDir,
      makeManifest({
        autoResume: false,
        threads: [makeThread("t-manual")],
      }),
    );
    const runner = new UpdateRecoveryRunner({
      dataDirectory: dataDir,
      now: () => 1_001_000,
      resumeThread: async () => ({ status: "resumed" }),
    });
    await runner.start();
    await runner.whenIdle();

    const getReply = (await handleHostUpdateRequest(
      undefined,
      { id: "r1", method: UPDATE_RECOVERY_GET_METHOD, params: {} },
      () => 0,
      undefined,
      undefined,
      undefined,
      runner,
    )) as { result?: { recovery?: { dismissed: boolean; threads: { status: string }[] } | null } };
    expect(getReply.result?.recovery?.dismissed).toBe(false);
    expect(getReply.result?.recovery?.threads[0]?.status).toBe("manual");

    const invalidReply = (await handleHostUpdateRequest(
      undefined,
      { id: "r2", method: UPDATE_RECOVERY_DISMISS_METHOD, params: { extra: true } },
      () => 0,
      undefined,
      undefined,
      undefined,
      runner,
    )) as { error?: { code: number } };
    expect(invalidReply.error?.code).toBe(-32602);

    const dismiss1 = (await handleHostUpdateRequest(
      undefined,
      { id: "r3", method: UPDATE_RECOVERY_DISMISS_METHOD, params: {} },
      () => 0,
      undefined,
      undefined,
      undefined,
      runner,
    )) as { result?: { dismissed: boolean } };
    const dismiss2 = (await handleHostUpdateRequest(
      undefined,
      { id: "r4", method: UPDATE_RECOVERY_DISMISS_METHOD, params: {} },
      () => 0,
      undefined,
      undefined,
      undefined,
      runner,
    )) as { result?: { dismissed: boolean } };
    expect(dismiss1.result).toEqual({ dismissed: true });
    expect(dismiss2.result).toEqual({ dismissed: true });
    expect(runner.getState().recovery?.dismissed).toBe(true);
  });

  it("captures resumedTurnId and cancels/skips duplicate auto-resume when a manual turn starts first", async () => {
    const dataDir = await makeTempDir();
    const now = Date.now();
    await writeUpdateRecoveryManifest(
      dataDir,
      makeManifest({
        createdAtMs: now,
        threads: [
          makeThread("t-cancel-pending", { harnessId: "codex", interruptedAtMs: now }),
          makeThread("t-cancel-resuming", { harnessId: "codex", interruptedAtMs: now }),
          makeThread("t-normal-codex", { harnessId: "codex", interruptedAtMs: now }),
        ],
      }),
    );

    const readStarted = Promise.withResolvers<void>();
    const releaseRead = Promise.withResolvers<void>();
    const startedTurns: string[] = [];
    let registeredProbe:
      | ((
          threadId: string,
        ) => { status: string; resumedTurnId?: string } | string | null | undefined)
      | undefined;

    const hostRecovery = createHostUpdateRecoveryRunner({
      dataDirectory: dataDir,
      queue: new ExternalThreadQueue(),
      waitForPlugins: async () => undefined,
      locateExternalThread: async () => ({ kind: "not-found" }),
      resolveExternalThread: async () => ({ kind: "not-found" }),
      startNextQueuedExternalTurn: async () => undefined,
      publishExternalQueue: async () => undefined,
      registerWatchProbe: (probe) => {
        registeredProbe = probe;
        if (probe) {
          // Cancel pending thread after prepare() and before begin() runs it.
          expect(hostRecovery.noteExternalTurnStart("t-cancel-pending")).toBe(true);
        }
      },
      diagnose: () => undefined,
      handleClientRequest: async (method, params) => {
        const threadId = (params as { threadId?: string }).threadId ?? "";
        if (method === "thread/read") {
          if (threadId === "t-cancel-resuming") {
            readStarted.resolve();
            await releaseRead.promise;
          }
          return { result: { thread: { id: threadId, archived: false } } };
        }
        if (method === "thread/resume") {
          return { result: { thread: { id: threadId } } };
        }
        if (method === "turn/start") {
          startedTurns.push(threadId);
          // Runner must ignore its own turn/start calls.
          expect(hostRecovery.noteExternalTurnStart(threadId)).toBe(false);
          return { result: { turn: { id: `resumed-${threadId}` } } };
        }
        return { result: {} };
      },
    });

    await hostRecovery.start();
    await readStarted.promise;
    // Cancel in-flight resuming thread while thread/read is still awaiting.
    expect(hostRecovery.noteExternalTurnStart("t-cancel-resuming")).toBe(true);
    releaseRead.resolve();
    await hostRecovery.runner.whenIdle();

    expect(startedTurns).toEqual(["t-normal-codex"]);
    expect(registeredProbe?.("t-normal-codex")).toEqual({
      status: "resumed",
      resumedTurnId: "resumed-t-normal-codex",
    });
    expect(registeredProbe?.("t-cancel-pending")).toBeNull();
    expect(registeredProbe?.("t-cancel-resuming")).toBeNull();
  });

  it("dispatches official Codex recovery requests to handleOfficialRequest and external requests to handleClientRequest", async () => {
    const dataDir = await makeTempDir();
    const now = Date.now();
    await writeUpdateRecoveryManifest(
      dataDir,
      makeManifest({
        createdAtMs: now,
        threads: [
          makeThread("t-codex", { harnessId: "codex", interruptedAtMs: now }),
          makeThread("t-ext", { harnessId: "antigravity", interruptedAtMs: now }),
        ],
      }),
    );

    const officialCalls: string[] = [];
    const clientCalls: string[] = [];
    const hostRecovery = createHostUpdateRecoveryRunner({
      dataDirectory: dataDir,
      queue: new ExternalThreadQueue(),
      waitForPlugins: async () => undefined,
      locateExternalThread: async (id) =>
        id === "t-ext"
          ? {
              kind: "external",
              record: { archived: false } as never,
            }
          : { kind: "official" },
      resolveExternalThread: async () => ({ kind: "not-found" }),
      startNextQueuedExternalTurn: async () => undefined,
      publishExternalQueue: async () => undefined,
      registerWatchProbe: () => undefined,
      diagnose: () => undefined,
      handleOfficialRequest: async (method, params) => {
        const threadId = (params as { threadId?: string }).threadId ?? "";
        officialCalls.push(`${method}:${threadId}`);
        if (method === "thread/read") {
          return { result: { thread: { id: threadId, archived: false } } };
        }
        if (method === "thread/resume") {
          return { result: { thread: { id: threadId } } };
        }
        if (method === "turn/start") {
          expect(hostRecovery.noteExternalTurnStart(threadId)).toBe(false);
          return { result: { turn: { id: `official-resumed-${threadId}` } } };
        }
        return { result: {} };
      },
      handleClientRequest: async (method, params) => {
        const threadId = (params as { threadId?: string }).threadId ?? "";
        if (threadId === "t-codex") {
          return {
            error: {
              code: -32078,
              message: "Only external Harness Threads are available to this client",
            },
          };
        }
        clientCalls.push(`${method}:${threadId}`);
        if (method === "thread/resume") {
          return { result: { thread: { id: threadId } } };
        }
        if (method === "turn/start") {
          expect(hostRecovery.noteExternalTurnStart(threadId)).toBe(false);
          return { result: { turn: { id: `ext-resumed-${threadId}` } } };
        }
        return { result: {} };
      },
    });

    await hostRecovery.start();
    await hostRecovery.runner.whenIdle();

    expect(officialCalls).toEqual([
      "thread/read:t-codex",
      "thread/resume:t-codex",
      "turn/start:t-codex",
    ]);
    expect(clientCalls).toEqual(["thread/resume:t-ext", "turn/start:t-ext"]);
    expect(
      hostRecovery.runner.getState().recovery?.threads.map((t) => [t.threadId, t.status]),
    ).toEqual([
      ["t-codex", "resumed"],
      ["t-ext", "resumed"],
    ]);
  });
});
