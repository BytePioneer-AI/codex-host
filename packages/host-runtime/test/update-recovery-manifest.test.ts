import { mkdtemp, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FakeHarnessAdapter } from "@codexhost/harness-adapter/testing";
import {
  harnessCommandDescriptorSchema,
  hostTurnIdSchema,
  type HostTurnId,
} from "@codexhost/shared-contracts";
import { SHARED_DELEGATION_METHOD } from "../src/shared-delegation.js";
import {
  HostUpdateShutdownState,
  UPDATE_RECOVERY_MANIFEST_FILENAME,
  buildHostActiveTaskSource,
  cancelActiveExternalTurnsBounded,
  collectHostRecoveryThreads,
  collectHostRunningTasks,
  consumeUpdateRecoveryManifest,
  readUpdateRecoveryManifest,
  refreshUnobservedActiveSubagents,
  runHostUpdateShutdown,
  updateRecoveryManifestPath,
  writeUpdateRecoveryManifest,
  type UpdateRecoveryManifest,
} from "../src/update-recovery-manifest.js";
import { RestartWhenIdleController } from "../src/update-restart-when-idle.js";
import { SharedThreadOwner } from "../src/shared-thread-owner.js";
import { startClientChannelServer } from "../src/client-channel-server.js";
import { ClientChannelEvents } from "../src/client-channel-events.js";
import {
  createFixture,
  startPiThread,
  startPiTurn,
  stopFixture,
  writeRequest,
} from "./app-server-host-fixture.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("update-recovery-v1 manifest", () => {
  it("atomically writes, validates, reads, and single-consumes update-recovery-v1.json", async () => {
    const dataDir = await makeTempDir("codexhost-recovery-manifest-");
    const manifest: UpdateRecoveryManifest = {
      version: 1,
      fromVersion: "1.2.2",
      toVersion: "1.2.3",
      createdAtMs: 1_753_000_000_000,
      autoResume: true,
      threads: [
        {
          threadId: "thread-ext-1",
          harnessId: "claude-code",
          title: "Implement core state machine",
          turnId: "turn-1",
          parentThreadId: null,
          wasWaitingForInteraction: false,
          interruptedAtMs: 1_753_000_000_000,
        },
        {
          threadId: "thread-sub-1",
          harnessId: "codex",
          title: "Child task",
          turnId: "turn-2",
          parentThreadId: "thread-ext-1",
          wasWaitingForInteraction: true,
          interruptedAtMs: 1_753_000_000_000,
        },
      ],
    };

    const writtenPath = await writeUpdateRecoveryManifest(dataDir, manifest);
    expect(writtenPath).toBe(path.join(dataDir, UPDATE_RECOVERY_MANIFEST_FILENAME));
    if (process.platform !== "win32") {
      const fileStat = await stat(writtenPath);
      expect(fileStat.mode & 0o777).toBe(0o600);
    }

    await expect(readUpdateRecoveryManifest(dataDir)).resolves.toEqual(manifest);
    await expect(consumeUpdateRecoveryManifest(dataDir)).resolves.toEqual(manifest);
    // Second consume returns null after atomic claim + delete.
    await expect(readUpdateRecoveryManifest(dataDir)).resolves.toBeNull();
    await expect(consumeUpdateRecoveryManifest(dataDir)).resolves.toBeNull();
  });

  it("returns null for corrupt JSON, invalid schema, or symlinks", async () => {
    const dataDir = await makeTempDir("codexhost-recovery-invalid-");
    const target = updateRecoveryManifestPath(dataDir);

    await writeFile(target, "{not json", "utf8");
    await expect(readUpdateRecoveryManifest(dataDir)).resolves.toBeNull();

    await writeFile(target, JSON.stringify({ version: 2, threads: [] }), "utf8");
    await expect(readUpdateRecoveryManifest(dataDir)).resolves.toBeNull();

    await rm(target, { force: true });
    const other = path.join(dataDir, "other.json");
    await writeFile(
      other,
      JSON.stringify({
        version: 1,
        fromVersion: "1.0.0",
        toVersion: "1.0.1",
        createdAtMs: 1,
        autoResume: true,
        threads: [],
      }),
      "utf8",
    );
    await symlink(other, target);
    await expect(readUpdateRecoveryManifest(dataDir)).resolves.toBeNull();
  });

  it("rejects writing manifests exceeding the 512 KiB read limit", async () => {
    const dataDir = await makeTempDir("codexhost-recovery-oversize-");
    const threads = Array.from({ length: 350 }, (_, index) => ({
      threadId: `thread-${index}`,
      harnessId: "codex",
      title: "中".repeat(500),
      turnId: `turn-${index}`,
      parentThreadId: null,
      wasWaitingForInteraction: false,
      interruptedAtMs: 1_753_000_000_000,
    }));
    await expect(
      writeUpdateRecoveryManifest(dataDir, {
        version: 1,
        fromVersion: "1.2.2",
        toVersion: "1.2.3",
        createdAtMs: 1_753_000_000_000,
        autoResume: true,
        threads,
      }),
    ).rejects.toThrow(/exceeds maximum size/);
    await expect(readUpdateRecoveryManifest(dataDir)).resolves.toBeNull();
  });

  it("still cancels captured turnIds when manifest write fails", async () => {
    const dataDir = await makeTempDir("codexhost-recovery-write-fail-");
    const execute = vi.fn(async () => ({ ok: true as const, value: undefined }));
    const mutableThread = {
      id: "thread-ext-1",
      harnessId: "pi",
      running: true,
      activeTurnId: hostTurnIdSchema.parse("turn-original"),
      admittingTurnId: null,
      sessionUnavailable: false,
      session: { execute } as never,
      record: { title: "Title", subagent: undefined, attachedToThreadId: undefined },
      retainedPreview: "",
    };
    const blocker = path.join(dataDir, "not-a-dir");
    await writeFile(blocker, "file", "utf8");
    await expect(
      runHostUpdateShutdown({
        source: {
          externalThreads: [mutableThread as never],
          officialActiveTurns: new Map(),
          officialOwnerActiveThreadIds: [],
          officialOwnerActiveTurnId: () => undefined,
          isDelegatedChild: () => false,
          isWaitingForInteraction: () => false,
          startedAtMsMap: new Map(),
        },
        externalThreads: [mutableThread],
        fromVersion: "1.2.2",
        toVersion: "1.2.3",
        autoResume: true,
        dataDirectory: blocker,
      }),
    ).rejects.toThrow();
    expect(execute).toHaveBeenCalledWith({ type: "turn.cancel", turnId: "turn-original" });
  });

  it("cancels the turnId captured at snapshot time even if the thread mutates during write", async () => {
    const dataDir = await makeTempDir("codexhost-recovery-fixed-turn-");
    const execute = vi.fn(async () => ({ ok: true as const, value: undefined }));
    const mutableThread = {
      id: "thread-ext-1",
      harnessId: "pi",
      running: true,
      activeTurnId: hostTurnIdSchema.parse("turn-before"),
      admittingTurnId: null,
      sessionUnavailable: false,
      session: { execute } as never,
      record: { title: "Title", subagent: undefined, attachedToThreadId: undefined },
      retainedPreview: "",
    };
    const source = {
      externalThreads: [mutableThread as never],
      officialActiveTurns: new Map(),
      officialOwnerActiveThreadIds: [],
      officialOwnerActiveTurnId: () => undefined,
      isDelegatedChild: () => false,
      isWaitingForInteraction: () => false,
      startedAtMsMap: new Map(),
    };
    const pending = runHostUpdateShutdown({
      source,
      externalThreads: [mutableThread],
      fromVersion: "1.2.2",
      toVersion: "1.2.3",
      autoResume: true,
      dataDirectory: dataDir,
    });
    mutableThread.activeTurnId = hostTurnIdSchema.parse("turn-after");
    await pending;
    expect(execute).toHaveBeenCalledWith({ type: "turn.cancel", turnId: "turn-before" });
  });

  it("includes unloaded active subagents and pending official turn starts in running tasks and recovery snapshots", () => {
    const source = buildHostActiveTaskSource(
      {
        externalThreads: () => [
          {
            id: "parent-1",
            harnessId: "claude-code",
            running: false,
            activeTurnId: null,
            admittingTurnId: null,
            record: { title: "Parent" },
            retainedPreview: "",
          } as never,
        ],
        subagentThreadStatuses: () => new Map([["child-unloaded", "active"]]),
        runningSubagentsByParent: () => new Map([["parent-1", new Set(["child-unloaded"])]]),
        officialActiveTurns: new Map(),
        officialOwnerActiveThreadIds: () => [],
        officialOwnerPendingTurnStartThreadIds: () => ["official-pending-owner"],
        officialOwnerActiveTurnId: () => undefined,
        pendingOfficialTurnStartThreadIds: () => ["official-pending-local"],
        isDelegatedChild: () => false,
        isWaitingForInteraction: () => false,
        startedAtMsMap: new Map(),
      },
      undefined,
      1_753_000_000_000,
    );

    const tasks = collectHostRunningTasks(source);
    expect(tasks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          threadId: "child-unloaded",
          harnessId: "claude-code",
          kind: "subagent",
          parentThreadId: "parent-1",
          waitable: true,
        }),
        expect.objectContaining({
          threadId: "official-pending-local",
          harnessId: "codex",
          kind: "turn",
          waitable: true,
        }),
        expect.objectContaining({
          threadId: "official-pending-owner",
          harnessId: "codex",
          kind: "turn",
          waitable: true,
        }),
      ]),
    );
    const snapshots = collectHostRecoveryThreads(source);
    expect(snapshots).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          threadId: "child-unloaded",
          parentThreadId: "parent-1",
          turnId: null,
        }),
        expect.objectContaining({
          threadId: "official-pending-local",
          harnessId: "codex",
          turnId: null,
        }),
        expect.objectContaining({
          threadId: "official-pending-owner",
          harnessId: "codex",
          turnId: null,
        }),
      ]),
    );
  });
});

describe("bounded update shutdown cancellation and AppServerHost snapshot", () => {
  it("cancels active external turns in parallel, isolates failures, and enforces the total time budget", async () => {
    vi.useFakeTimers();
    const fastExecute = vi.fn(async () => ({ ok: true as const, value: undefined }));
    const failingExecute = vi.fn(async () => {
      throw new Error("adapter crashed");
    });
    const hungExecute = vi.fn(() => new Promise<{ ok: true; value: undefined }>(() => undefined));
    const unavailableExecute = vi.fn(async () => ({ ok: true as const, value: undefined }));

    const pending = cancelActiveExternalTurnsBounded(
      [
        {
          session: { execute: fastExecute } as never,
          activeTurnId: hostTurnIdSchema.parse("turn-fast"),
          admittingTurnId: null,
          sessionUnavailable: false,
        },
        {
          session: { execute: failingExecute } as never,
          activeTurnId: null,
          admittingTurnId: hostTurnIdSchema.parse("turn-failing"),
          sessionUnavailable: false,
        },
        {
          session: { execute: hungExecute } as never,
          activeTurnId: hostTurnIdSchema.parse("turn-hung"),
          admittingTurnId: null,
          sessionUnavailable: false,
        },
        {
          session: { execute: unavailableExecute } as never,
          activeTurnId: hostTurnIdSchema.parse("turn-skip"),
          admittingTurnId: null,
          sessionUnavailable: true,
        },
      ],
      4_000,
    );

    expect(fastExecute).toHaveBeenCalledWith({ type: "turn.cancel", turnId: "turn-fast" });
    expect(failingExecute).toHaveBeenCalledWith({ type: "turn.cancel", turnId: "turn-failing" });
    expect(hungExecute).toHaveBeenCalledWith({ type: "turn.cancel", turnId: "turn-hung" });
    expect(unavailableExecute).not.toHaveBeenCalled();

    let settled = false;
    void pending.then(() => {
      settled = true;
    });
    await vi.advanceTimersByTimeAsync(3_999);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await pending;
    expect(settled).toBe(true);
  });

  it("writes update-recovery-v1.json and sends turn.cancel before session.close on update shutdown", async () => {
    const dataDir = await makeTempDir("codexhost-host-update-shutdown-");
    const adapter = new FakeHarnessAdapter();
    const callOrder: string[] = [];

    const updateCoordinator = {
      check: vi.fn(),
      start: vi.fn(),
      status: vi.fn(async () => ({ status: null })),
      pendingUpdateIntent: () => ({
        fromVersion: "1.2.2",
        toVersion: "1.2.3",
        autoResume: true,
        startedAtMs: 1_753_000_000_000,
      }),
    };

    const fixture = createFixture({
      adapter,
      updateCoordinator,
      environment: { CODEXHOST_DATA_DIR: dataDir },
    });

    const threadId = await startPiThread(fixture);
    const session = fixture.adapter.sessions[0]!;
    const origExecute = session.execute.bind(session);
    const origClose = session.close.bind(session);
    session.execute = async (command) => {
      if (command.type === "turn.cancel") callOrder.push(`cancel:${command.turnId}`);
      return origExecute(command);
    };
    session.close = async () => {
      callOrder.push("close");
      return origClose();
    };
    const turnId = await startPiTurn(fixture, threadId, 2);

    const tasks = fixture.host.runningTasks();
    expect(tasks).toHaveLength(1);
    expect(tasks[0]).toMatchObject({
      threadId,
      harnessId: "pi",
      waitable: true,
      kind: "turn",
    });

    fixture.host.close({ reason: "update" });
    await stopFixture(fixture);

    const manifest = await readUpdateRecoveryManifest(dataDir);
    expect(manifest).not.toBeNull();
    expect(manifest).toMatchObject({
      version: 1,
      fromVersion: "1.2.2",
      toVersion: "1.2.3",
      autoResume: true,
    });
    expect(manifest!.threads).toEqual([
      expect.objectContaining({
        threadId,
        harnessId: "pi",
        turnId: turnId as HostTurnId,
        parentThreadId: null,
        wasWaitingForInteraction: false,
      }),
    ]);

    const cancelIndex = callOrder.indexOf(`cancel:${turnId}`);
    const closeIndex = callOrder.indexOf("close");
    expect(cancelIndex).toBeGreaterThanOrEqual(0);
    expect(closeIndex).toBeGreaterThan(cancelIndex);
  });

  it("cancels claimed desktop external threads alongside main host threads without overwriting manifest on desktop close", async () => {
    const dataDir = await makeTempDir("codexhost-shared-desktop-shutdown-");
    const intent = {
      fromVersion: "1.2.2",
      toVersion: "1.2.3",
      autoResume: true,
      startedAtMs: 1_753_000_000_000,
    };
    const updateCoordinator = {
      check: vi.fn(),
      start: vi.fn(),
      status: vi.fn(async () => ({ status: null })),
      pendingUpdateIntent: () => intent,
    };
    const mainFixture = createFixture({
      updateCoordinator,
      environment: { CODEXHOST_DATA_DIR: dataDir },
    });
    const desktopFixture = createFixture({
      updateCoordinator,
      environment: { CODEXHOST_DATA_DIR: dataDir },
    });

    const mainThreadId = await startPiThread(mainFixture);
    const mainTurnId = await startPiTurn(mainFixture, mainThreadId, 2);

    const desktopThreadId = await startPiThread(desktopFixture);
    const desktopSession = desktopFixture.adapter.sessions[0]!;
    const desktopCallOrder: string[] = [];
    const origExecute = desktopSession.execute.bind(desktopSession);
    const origClose = desktopSession.close.bind(desktopSession);
    desktopSession.execute = async (command) => {
      if (command.type === "turn.cancel") desktopCallOrder.push(`cancel:${command.turnId}`);
      return origExecute(command);
    };
    desktopSession.close = async () => {
      desktopCallOrder.push("close");
      return origClose();
    };
    const desktopTurnId = await startPiTurn(desktopFixture, desktopThreadId, 2);

    const desktopSnapshots = await desktopFixture.host.captureInterruptedThreadsSnapshot();
    const desktopExternalThreads = desktopFixture.host.claimExternalThreadsForUpdateShutdown();
    await mainFixture.host.prepareForUpdateShutdown({
      fromVersion: intent.fromVersion,
      toVersion: intent.toVersion,
      autoResume: intent.autoResume,
      dataDirectory: dataDir,
      additionalThreads: desktopSnapshots,
      additionalExternalThreads: desktopExternalThreads,
    });
    desktopFixture.host.close();
    mainFixture.host.close();
    await Promise.all([stopFixture(desktopFixture), stopFixture(mainFixture)]);

    const cancelIndex = desktopCallOrder.indexOf(`cancel:${desktopTurnId}`);
    const closeIndex = desktopCallOrder.indexOf("close");
    expect(cancelIndex).toBeGreaterThanOrEqual(0);
    expect(closeIndex).toBeGreaterThan(cancelIndex);

    const manifest = await readUpdateRecoveryManifest(dataDir);
    expect(manifest?.threads.map((t) => ({ threadId: t.threadId, turnId: t.turnId }))).toEqual(
      expect.arrayContaining([
        { threadId: mainThreadId, turnId: mainTurnId },
        { threadId: desktopThreadId, turnId: desktopTurnId },
      ]),
    );
    expect(manifest?.threads).toHaveLength(2);
  });

  it("does not write update-recovery-v1.json on ordinary non-update shutdown", async () => {
    const dataDir = await makeTempDir("codexhost-host-normal-shutdown-");
    const fixture = createFixture({
      environment: { CODEXHOST_DATA_DIR: dataDir },
    });
    const threadId = await startPiThread(fixture);
    await startPiTurn(fixture, threadId, 2);

    fixture.host.close();
    await stopFixture(fixture);

    await expect(readUpdateRecoveryManifest(dataDir)).resolves.toBeNull();
  });

  it("passes shutdown reason through POST /v1/shutdown without blocking HTTP 200", async () => {
    const dataDir = await makeTempDir("codexhost-client-channel-shutdown-");
    const receivedReasons: Array<string | undefined> = [];
    const stopped = Promise.withResolvers<void>();
    const server = await startClientChannelServer({
      environment: { CODEXHOST_DATA_DIR: dataDir },
      owner: "service",
      target: {
        clientEvents: new ClientChannelEvents(),
        handleClientRequest: async () => ({ result: {} }),
        clientSnapshot: async () => ({ turns: [] }) as never,
        respondClient: async () => ({ resolved: false }),
      },
      shutdown: {
        runningTasks: () => 2,
        stop: (options) => {
          receivedReasons.push(options?.reason);
          stopped.resolve();
        },
      },
    });

    try {
      const response = await fetch(`http://127.0.0.1:${server.descriptor.port}/v1/shutdown`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${server.descriptor.token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ reason: "update" }),
      });
      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toEqual({
        result: { stopping: true, runningTasks: 2 },
      });
      await stopped.promise;
      expect(receivedReasons).toEqual(["update"]);
    } finally {
      await server.close();
    }
  });

  it("blocks new task admissions on /v1/rpc, SharedThreadOwner, and AppServerHost once shutdown begins", async () => {
    const dataDir = await makeTempDir("codexhost-shutdown-admission-");
    let stopping = false;
    const handleClientRequest = vi.fn(async () => ({ result: { ok: true } }));
    const server = await startClientChannelServer({
      environment: { CODEXHOST_DATA_DIR: dataDir },
      owner: "service",
      target: {
        clientEvents: new ClientChannelEvents(),
        handleClientRequest,
        clientSnapshot: async () => ({ turns: [] }) as never,
        respondClient: async () => ({ resolved: false }),
      },
      shutdown: {
        runningTasks: () => 1,
        isStopping: () => stopping,
        beginStop: () => {
          stopping = true;
        },
        stop: () => undefined,
      },
    });
    const owner = new SharedThreadOwner();
    const peer = owner.connect();
    const fixture = createFixture({ environment: { CODEXHOST_DATA_DIR: dataDir } });
    try {
      const threadId = await startPiThread(fixture);
      const turnId = await startPiTurn(fixture, threadId, 2);

      stopping = true;
      owner.beginShutdown();
      fixture.host.beginShutdown();

      const rpcTurnStart = await fetch(`http://127.0.0.1:${server.descriptor.port}/v1/rpc`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${server.descriptor.token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ method: "turn/start", params: { threadId } }),
      });
      expect(rpcTurnStart.status).toBe(503);
      await expect(rpcTurnStart.json()).resolves.toMatchObject({ error: { code: -32090 } });
      expect(handleClientRequest).not.toHaveBeenCalled();

      const rpcRead = await fetch(`http://127.0.0.1:${server.descriptor.port}/v1/rpc`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${server.descriptor.token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ method: "thread/read", params: { threadId } }),
      });
      expect(rpcRead.status).toBe(200);
      expect(handleClientRequest).toHaveBeenCalledWith(
        "thread/read",
        { threadId },
        { signal: expect.any(AbortSignal) },
      );

      await expect(peer.request("turn/start", { threadId })).resolves.toMatchObject({
        error: { code: -32090 },
      });
      await expect(
        fixture.host.handleClientRequest("turn/start", { threadId }),
      ).resolves.toMatchObject({
        error: { code: -32090 },
      });

      const manifest = await fixture.host.prepareForUpdateShutdown({
        fromVersion: "1.2.2",
        toVersion: "1.2.3",
        autoResume: true,
        dataDirectory: dataDir,
      });
      expect(manifest.threads).toEqual([
        expect.objectContaining({ threadId, turnId, harnessId: "pi" }),
      ]);
    } finally {
      peer.close();
      owner.close();
      await server.close();
      fixture.host.close();
      await stopFixture(fixture);
    }
  });

  it("resolves persisted harnessId, title, and delegationParents for unloaded subagents in runningTasks", async () => {
    const state = new HostUpdateShutdownState({
      adapters: {
        externalThreads: () => [],
        subagentThreadStatuses: () =>
          new Map([
            ["child-persisted", "active"],
            ["child-missing", "active"],
          ]),
        runningSubagentsByParent: () => new Map(),
        readThreadSummary: (id) =>
          id === "child-persisted"
            ? {
                harnessId: "claude-code",
                title: "Persisted child",
                subagent: { parentHostThreadId: "parent-unloaded" },
              }
            : id === "parent-unloaded"
              ? { harnessId: "claude-code", title: "Persisted parent" }
              : null,
        officialActiveTurns: new Map(),
        officialOwnerActiveThreadIds: () => [],
        officialOwnerActiveTurnId: () => undefined,
        pendingOfficialTurnStartThreadIds: () => [],
        isDelegatedChild: () => false,
        isWaitingForInteraction: () => false,
        startedAtMsMap: new Map(),
      },
      listDelegations: async () => [
        { childHostThreadId: "child-missing", parentHostThreadId: "delegating-parent" },
      ],
      pendingIntent: () => null,
      defaultDataDirectory: () => "/tmp",
    });

    await state.refreshDelegationParents();
    const tasks = state.runningTasks();
    expect(tasks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          threadId: "child-persisted",
          harnessId: "claude-code",
          title: "Persisted child",
          parentThreadId: "parent-unloaded",
          kind: "subagent",
        }),
        expect.objectContaining({
          threadId: "child-missing",
          harnessId: "external",
          parentThreadId: "delegating-parent",
          kind: "subagent",
        }),
      ]),
    );
  });

  it("refreshes unobserved active subagents with bounded concurrency/timeout and keeps uncertain ones active", async () => {
    vi.useFakeTimers();
    const statuses = new Map<string, "active" | "idle">([
      ["child-done", "active"],
      ["child-running", "active"],
      ["child-timeout", "active"],
      ["child-error", "active"],
      ["child-observed", "active"],
    ]);
    const runningByParent = new Map<string, Set<string>>([
      ["parent-1", new Set(["child-observed"])],
    ]);
    const markedIdle: string[] = [];
    let inFlight = 0;
    let maxInFlight = 0;

    const pending = refreshUnobservedActiveSubagents({
      activeStatuses: () => statuses,
      runningSubagentsByParent: () => runningByParent,
      isLoadedActive: () => false,
      isClosed: () => false,
      concurrency: 2,
      timeoutMs: 100,
      probeStatus: async (childId) => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        try {
          if (childId === "child-done") return "idle";
          if (childId === "child-running") return "active";
          if (childId === "child-error") throw new Error("probe failed");
          await new Promise(() => undefined);
          return null;
        } finally {
          inFlight -= 1;
        }
      },
      markIdle: async (childId) => {
        markedIdle.push(childId);
        statuses.set(childId, "idle");
      },
    });

    await vi.advanceTimersByTimeAsync(150);
    await pending;

    expect(maxInFlight).toBeLessThanOrEqual(2);
    expect(markedIdle).toEqual(["child-done"]);
    expect(statuses.get("child-done")).toBe("idle");
    expect(statuses.get("child-running")).toBe("active");
    expect(statuses.get("child-timeout")).toBe("active");
    expect(statuses.get("child-error")).toBe("active");
    expect(statuses.get("child-observed")).toBe("active");
  });

  it("refreshes waitable state during restartWhenIdle polling so completed unobserved subagents unblock restart", async () => {
    vi.useFakeTimers();
    let count = 1;
    let listener: (() => void) | undefined;
    const onTrigger = vi.fn(async () => undefined);
    const refreshWaitableState = vi.fn(async () => {
      if (refreshWaitableState.mock.calls.length >= 2) {
        count = 0;
        listener?.();
      }
    });
    const controller = new RestartWhenIdleController({
      readWaitableCount: () => count,
      isBusySync: () => false,
      isBusyAsync: async () => false,
      onTrigger,
      subscribeActiveWorkChanged: (cb) => {
        listener = cb;
        return () => {
          listener = undefined;
        };
      },
      refreshWaitableState,
      now: () => Date.now(),
      pollIntervalMs: 3_000,
    });

    controller.arm({ autoResume: true });
    expect(refreshWaitableState).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(refreshWaitableState).toHaveBeenCalledTimes(2);
    expect(onTrigger).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(3_000);
    expect(onTrigger).toHaveBeenCalledWith({ autoResume: true });
    controller.dispose();
  });

  it("re-checks shutdown admission before session.execute in turn/start and command/execute and cleans up projection", async () => {
    const command = harnessCommandDescriptorSchema.parse({
      id: "fake.review",
      invocation: "/review",
      label: "Review",
      argumentMode: "none",
    });
    for (const kind of ["turn", "command"] as const) {
      let pauseNextRead = false;
      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const fixture = createFixture({
        sharedHarnessEnablement: {
          read: async () => {
            if (pauseNextRead && fixture.host.runningThreadIds().length > 0) {
              entered.resolve();
              await release.promise;
            }
            return { disabledIds: [] };
          },
        },
      });
      try {
        const threadId = await startPiThread(fixture);
        const session = fixture.adapter.sessions[0];
        if (!session) throw new Error("Fake Session was not opened");
        const commandExecute = vi.fn(async () => ({
          ok: true as const,
          value: { turnId: hostTurnIdSchema.parse("cmd-turn") },
        }));
        session.commands = {
          list: async () => ({ ok: true, value: { commands: [command] } }),
          execute: commandExecute,
        };
        const executeSpy = vi.spyOn(session, "execute");

        pauseNextRead = true;
        if (kind === "turn") {
          writeRequest(fixture.desktopInput, {
            id: 20,
            method: "turn/start",
            params: { threadId, input: [{ type: "text", text: "hello" }] },
          });
        } else {
          writeRequest(fixture.desktopInput, {
            id: 20,
            method: "codexhost/thread/command/execute",
            params: { threadId, commandId: command.id },
          });
        }

        await entered.promise;
        expect(fixture.host.runningThreadIds()).toEqual([threadId]);
        fixture.host.beginShutdown();
        release.resolve();

        const reply = await fixture.collector.waitFor((message) => message.id === 20);
        expect(reply).toMatchObject({ error: { code: -32090, message: "CodexHost is stopping" } });
        expect(executeSpy).not.toHaveBeenCalledWith(
          expect.objectContaining({ type: "turn.start" }),
        );
        expect(commandExecute).not.toHaveBeenCalled();
        expect(fixture.host.runningThreadIds()).toEqual([]);
      } finally {
        release.resolve();
        fixture.host.close();
        await stopFixture(fixture);
      }
    }
  });

  it("blocks shared delegation start and send while allowing control/read operations after shutdown begins", async () => {
    const owner = new SharedThreadOwner();
    const peer = owner.connect();
    const fixture = createFixture({ externalOnly: true });
    owner.input.pipe(fixture.desktopInput);
    fixture.desktopOutput.pipe(owner.output);
    try {
      const started = await peer.request("thread/start", {
        model: "codexhost/pi-native",
        cwd: "/synthetic",
      });
      expect(started.error).toBeUndefined();
      const threadId = (started.result as { thread: { id: string } }).thread.id;

      // Verify SharedThreadOwner rejects start/send directly once its admission closes.
      owner.beginShutdown();
      for (const operation of ["start", "send"] as const) {
        await expect(
          peer.request(SHARED_DELEGATION_METHOD, {
            operation,
            input: { threadId, task: "hi", message: "hi", harnessId: "pi" },
          }),
        ).resolves.toMatchObject({ error: { code: -32090, message: "CodexHost is stopping" } });
      }

      // Verify read/cancel/answer still pass through both SharedThreadOwner and external-only Host.
      fixture.host.beginShutdown();
      for (const [operation, input] of [
        ["read", { threadId }],
        ["cancel", { threadId }],
        ["answer", { threadId, interactionId: "missing", response: { answers: {} } }],
      ] as const) {
        const reply = await peer.request(SHARED_DELEGATION_METHOD, { operation, input });
        expect(reply.error).toBeUndefined();
        expect(reply.result).toBeDefined();
      }

      // Verify the external-only Host itself also blocks start/send bypassing SharedThreadOwner.
      let nextId = 100;
      for (const operation of ["start", "send"] as const) {
        const id = nextId++;
        writeRequest(fixture.desktopInput, {
          id,
          method: SHARED_DELEGATION_METHOD,
          params: {
            operation,
            input: { threadId, task: "hi", message: "hi", harnessId: "pi" },
          },
        });
        await expect(
          fixture.collector.waitFor((message) => message.id === id),
        ).resolves.toMatchObject({ error: { code: -32090, message: "CodexHost is stopping" } });
      }
    } finally {
      peer.close();
      owner.close();
      fixture.host.close();
      await stopFixture(fixture);
    }
  });

  it("retains concurrency quota and reuses in-flight probes across rounds after timeout until settled", async () => {
    vi.useFakeTimers();
    const statuses = new Map<string, "active" | "idle">([
      ["child-slow", "active"],
      ["child-next", "active"],
    ]);
    const markedIdle: string[] = [];
    const inFlightProbes = new Map<string, Promise<"active" | "idle" | null>>();
    const slowDeferred = Promise.withResolvers<"active" | "idle" | null>();
    const probeCalls: string[] = [];
    const probeStatus = vi.fn(async (childId: string) => {
      probeCalls.push(childId);
      if (childId === "child-slow") return slowDeferred.promise;
      return "idle" as const;
    });
    const runRound = () =>
      refreshUnobservedActiveSubagents({
        activeStatuses: () => statuses,
        runningSubagentsByParent: () => new Map(),
        isLoadedActive: () => false,
        isClosed: () => false,
        concurrency: 1,
        timeoutMs: 100,
        inFlightProbes,
        probeStatus,
        markIdle: async (childId) => {
          markedIdle.push(childId);
          statuses.set(childId, "idle");
        },
      });

    // Round 1 times out on child-slow; its quota stays occupied so child-next must not start.
    const round1 = runRound();
    await vi.advanceTimersByTimeAsync(150);
    await round1;
    expect(probeCalls).toEqual(["child-slow"]);
    expect(inFlightProbes.size).toBe(1);
    expect(markedIdle).toEqual([]);

    // Round 2 reuses the in-flight probe for child-slow without re-probing or starting child-next
    // until child-slow actually settles and frees its concurrency slot.
    const round2 = runRound();
    await vi.advanceTimersByTimeAsync(20);
    expect(probeCalls).toEqual(["child-slow"]);
    expect(inFlightProbes.size).toBe(1);
    slowDeferred.resolve("idle");
    await round2;

    expect(probeCalls).toEqual(["child-slow", "child-next"]);
    expect(markedIdle).toEqual(["child-slow", "child-next"]);
    expect(inFlightProbes.size).toBe(0);
  });
});
