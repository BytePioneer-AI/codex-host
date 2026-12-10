import { spawn, spawnSync } from "node:child_process";
import fs, { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { syncBuiltinESMExports } from "node:module";
import { DatabaseSync } from "node:sqlite";
import { tmpdir, uptime } from "node:os";
import path from "node:path";
import { FileDelegationWatchStore } from "../src/delegation-watch-store.js";
import {
  WatchRebindCoordinator,
  type WatchRebindIntent,
  type WatchRebindParticipant,
} from "../src/watch-rebind.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { DelegationControlRegistry } from "../src/delegation-control-registry.js";
import {
  DelegationControlError,
  type DelegationControlRegistration,
  type DelegationThreadSnapshot,
  type DelegationThreadStatus,
  type ThreadCancelResult,
} from "../src/delegation-types.js";
import type { DelegationWatchStore, PersistedWatch } from "../src/delegation-watch-store.js";

function registration(threadId: string): DelegationControlRegistration {
  return {
    listHarnesses: vi.fn(async () => ({ harnesses: ["codex" as const, "pi" as const] })),
    inspect: vi.fn(async (input) => ({
      harnessId: input.harnessId,
      inspection: {
        status: "ready" as const,
        catalog: { models: [], thinkingOptions: [] },
        capabilities: {
          configuration: {
            selectModel: false,
            selectThinkingOption: false,
            selectPermissionMode: false,
            permissionModeScope: "live" as const,
          },
          history: { fork: false, forkAcrossCwd: false, rollbackLastTurn: false },
        },
      },
    })),
    canHandleStart: (input) => input.parentThreadId === threadId,
    ownsThread: (candidate) => candidate === threadId,
    start: vi.fn(async () => ({
      delegationId: `delegation-${threadId}`,
      threadId: `child-${threadId}`,
      turnId: `turn-${threadId}`,
      harnessId: "pi" as const,
      deepLink: `codex://threads/child-${threadId}`,
      status: "running" as const,
      next: { read: "read", wait: "wait" },
    })),
    send: vi.fn(async () => ({
      threadId,
      turnId: `turn-${threadId}`,
      harnessId: "pi" as const,
      status: "running" as const,
      next: { read: "read", wait: "wait" },
    })),
    cancel: vi.fn(async () => ({
      threadId,
      turnId: null,
      harnessId: "pi" as const,
      cancelled: false,
    })),
    read: vi.fn(async () => ({
      threadId,
      harnessId: "pi" as const,
      status: "running" as const,
      turn: null,
      progress: [],
      result: { availability: "pending" as const },
    })),
    wait: vi.fn(async () => ({
      threadId,
      harnessId: "pi" as const,
      status: "running" as const,
      turn: null,
      progress: [],
      result: { availability: "pending" as const },
      timedOut: true,
    })),
    answer: vi.fn(async (input) => ({
      threadId: input.threadId,
      interactionId: input.interactionId,
      turnId: `turn-${threadId}`,
      harnessId: "pi" as const,
      status: "running" as const,
      next: { read: "read", wait: "wait" },
    })),
    list: vi.fn(async () => ({ threads: [], nextCursor: null })),
  };
}

function replayRegistry(directory: string) {
  const registry = new DelegationControlRegistry({
    watchStore: new FileDelegationWatchStore(directory),
    watchOptions: { pollIntervalMs: 10 },
  });
  const source = registration("source");
  const target = registration("target");
  registry.register(source);
  registry.register(target);
  return { registry, source, target };
}

async function seedIntent(
  directory: string,
  ids: string[],
  pid = 1,
  configure?: (intent: WatchRebindIntent) => void,
) {
  const intent: WatchRebindIntent = {
    formatVersion: 1,
    handoffId: randomUUID(),
    sourceThreadId: "source",
    targetThreadId: "target",
    phase: "applying",
    items: ids.map((id) => ({
      id,
      provider: "thread-watch",
      kind: "watch",
      threadId: "child-" + id,
      previousState: "pendingDelivery",
    })),
    results: { reboundWatches: [], inFlightWatches: [], watchRebindFailures: [] },
  };
  configure?.(intent);
  const intents = path.join(directory, "handoff-intents");
  await mkdir(intents);
  await writeFile(path.join(intents, intent.handoffId + ".json"), JSON.stringify(intent));
  for (const item of intent.items) {
    const watch: PersistedWatch = {
      id: item.id,
      threadId: item.threadId,
      notifyThreadId: intent.results.reboundWatches.some((r) => r.id === item.id)
        ? "target"
        : "source",
      state: "pendingDelivery",
      outcome: "completed",
      registeredAt: new Date().toISOString(),
      timeoutMs: 60000,
      deadline: Date.now() + 60000,
      deliveryDeadline: Date.now() + 60000,
      ...(item.inFlight ? { delivering: true } : {}),
    };
    await writeFile(
      path.join(directory, item.id + ".json"),
      JSON.stringify({
        formatVersion: 1,
        owner: { pid, boot: pid === 1 ? 0 : Math.round(Date.now() / 1000 - uptime()) },
        watch,
      }),
    );
  }
  return intent;
}

describe("DelegationControlRegistry", () => {
  it("registers collection watches alongside ordinary watches and excludes a competing handoff", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "watch-rebind-"));
    let subscriber = "source";
    const participant: WatchRebindParticipant = {
      providerId: "collection-watch",
      snapshotForSource: (source) =>
        subscriber === source
          ? [
              {
                provider: "collection-watch",
                kind: "collection",
                id: "group-1",
                threadId: "child",
                previousState: "watching",
              },
            ]
          : [],
      applyItem: async (_item, source, target) => {
        expect(subscriber).toBe(source);
        subscriber = target;
        return "rebound";
      },
    };
    const registry = new DelegationControlRegistry({
      watchStore: new FileDelegationWatchStore(directory),
      watchRebindParticipants: [participant],
    });
    const contender = new WatchRebindCoordinator(directory);
    try {
      const first = await registry.beginWatchRebind("source");
      try {
        await contender.recover();
        await expect(contender.begin("source")).rejects.toThrow(/busy/i);
        expect((await registry.readWatchRebind(first.handoffId))?.phase).toBe("preparing");
        await first.targetCreated("target");
        expect(await first.apply()).toMatchObject({
          reboundWatches: [{ id: "group-1", kind: "collection", status: "rebound" }],
          watchRebindFailures: [],
          inFlightWatches: [],
        });
        expect(subscriber).toBe("target");
      } finally {
        await first.close();
      }
      const next = await registry.beginWatchRebind("source");
      expect(next.items).toEqual([]);
      await next.close();
    } finally {
      registry.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("keeps a temporarily unreadable target protected and records deletion on retry", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "watch-target-"));
    const watch = {
      id: "child",
      threadId: "child",
      notifyThreadId: "source",
      state: "watching" as const,
      registeredAt: new Date().toISOString(),
      timeoutMs: 60000,
      deadline: Date.now() + 60000,
    };
    const store = {
      directory,
      adopt: async () => [structuredClone(watch)],
      save: async () => {},
      remove: async () => {},
    };
    const first = new DelegationControlRegistry({ watchStore: store });
    let restarted: DelegationControlRegistry | undefined;
    try {
      const handoff = await first.beginWatchRebind("source");
      await handoff.targetCreated("target");
      await handoff.close();
      first.close();
      restarted = new DelegationControlRegistry({ watchStore: store });
      const target = registration("target");
      vi.mocked(target.read)
        .mockRejectedValueOnce(new DelegationControlError("RUNTIME_UNREACHABLE", "offline"))
        .mockRejectedValueOnce(new DelegationControlError("THREAD_NOT_FOUND", "deleted"));
      restarted.register(target);
      await expect(restarted.beginWatchRebind("target")).rejects.toThrow(/busy/i);
      expect(await restarted.readWatchRebind(handoff.handoffId)).toMatchObject({
        phase: "applying",
        results: { watchRebindFailures: [{ id: "child", code: "WATCH_REBIND_RETRYABLE" }] },
      });
      await restarted.resumeWatchRebind(handoff.handoffId);
      expect(await restarted.readWatchRebind(handoff.handoffId)).toMatchObject({
        phase: "completed",
        results: {
          reboundWatches: [],
          watchRebindFailures: [
            { id: "child", message: expect.stringContaining("target target no longer exists") },
          ],
        },
      });
      expect((await restarted.watches()).watches).toMatchObject([{ notifyThreadId: "source" }]);
      await (await restarted.beginWatchRebind("target")).close();
    } finally {
      first.close();
      restarted?.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("keeps a claimed watch when reading the next reserved record fails", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "watch-partial-adoption-"));
    const intent = await seedIntent(directory, ["a", "b"]);
    const read = fs.readFile.bind(fs);
    let first: string | undefined;
    let fault = false;
    const reads = vi.spyOn(fs, "readFile").mockImplementation(async (file, options) => {
      if ([path.join(directory, "a.json"), path.join(directory, "b.json")].includes(String(file))) {
        first ??= String(file);
        if (!fault && first !== String(file)) {
          fault = true;
          throw Object.assign(new Error("read failed"), { code: "EIO" });
        }
      }
      return read(file, options);
    });
    syncBuiltinESMExports();
    const { registry, target } = replayRegistry(directory);
    try {
      await registry.watches();
      expect(fault).toBe(true);
      expect(JSON.parse(await read(first!, "utf8")).owner.pid).toBe(process.pid);
      await registry.resumeWatchRebind(intent.handoffId);
      expect(await registry.readWatchRebind(intent.handoffId)).toMatchObject({
        phase: "completed",
        results: { reboundWatches: [{ id: "a" }, { id: "b" }], watchRebindFailures: [] },
      });
      await vi.waitFor(() =>
        expect(target.send).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({
            threadId: "target",
            message: expect.stringContaining("child-a"),
          }),
        ),
      );
      expect(vi.mocked(target.send).mock.calls[0]![0].message).toContain("child-b");
    } finally {
      reads.mockRestore();
      syncBuiltinESMExports();
      registry.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("waits for reserved inFlight and checkpointed records before completing replay", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "watch-checkpoint-owner-"));
    const owner = spawn(process.execPath, ["-e", "process.stdin.resume()"], {
      stdio: ["pipe", "ignore", "ignore"],
    });
    const exited = once(owner, "exit");
    let registry: DelegationControlRegistry | undefined;
    try {
      const intent = await seedIntent(directory, ["flight", "moved"], owner.pid, (intent) => {
        intent.items[0]!.inFlight = true;
        intent.results.reboundWatches.push({ ...intent.items[1]!, status: "rebound" });
      });
      const host = replayRegistry(directory);
      registry = host.registry;
      await registry.watches();
      expect(await registry.readWatchRebind(intent.handoffId)).toMatchObject({
        phase: "applying",
        results: {
          reboundWatches: intent.results.reboundWatches,
          watchRebindFailures: ["flight", "moved"].map((id) => ({
            id,
            code: "WATCH_REBIND_RETRYABLE",
          })),
        },
      });
      owner.stdin.end();
      await exited;
      await registry.resumeWatchRebind(intent.handoffId);
      expect(await registry.readWatchRebind(intent.handoffId)).toMatchObject({
        phase: "completed",
        results: {
          reboundWatches: intent.results.reboundWatches,
          inFlightWatches: [{ id: "flight" }],
          watchRebindFailures: [],
        },
      });
      await vi.waitFor(() => {
        expect(host.source.send).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({
            threadId: "source",
            message: expect.stringContaining("child-flight"),
          }),
        );
        expect(host.target.send).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({
            threadId: "target",
            message: expect.stringContaining("child-moved"),
          }),
        );
      });
    } finally {
      owner.stdin.end();
      await exited;
      registry?.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("takes over reserved preparing records before a same-source begin can abort their intent", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "watch-preparing-owner-"));
    const owner = spawn(process.execPath, ["-e", "process.stdin.resume()"], {
      stdio: ["pipe", "ignore", "ignore"],
    });
    const exited = once(owner, "exit");
    let registry: DelegationControlRegistry | undefined;
    let lock: DatabaseSync | undefined;
    try {
      const intent = await seedIntent(directory, ["child"], owner.pid, (intent) => {
        intent.phase = "preparing";
        delete intent.targetThreadId;
      });
      const key = createHash("sha256").update(intent.sourceThreadId).digest("hex");
      lock = new DatabaseSync(path.join(directory, "handoff-intents", key + ".lock"));
      lock.exec("BEGIN IMMEDIATE");
      const host = replayRegistry(directory);
      registry = host.registry;
      expect((await registry.watches()).watches).toEqual([]);
      lock.close();
      lock = undefined;
      await expect(registry.beginWatchRebind("source")).rejects.toThrow(
        /awaiting adoption.*child/i,
      );
      expect((await registry.readWatchRebind(intent.handoffId))?.phase).toBe("preparing");
      owner.stdin.end();
      await exited;
      const next = await registry.beginWatchRebind("source");
      try {
        expect(next.items.map((item) => item.id)).toEqual(["child"]);
        expect((await registry.readWatchRebind(intent.handoffId))?.phase).toBe("aborted");
        await next.targetCreated("target");
        expect((await next.apply()).reboundWatches).toMatchObject([{ id: "child" }]);
      } finally {
        await next.close();
      }
      await vi.waitFor(() =>
        expect(host.target.send).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({
            threadId: "target",
            message: expect.stringContaining("child-child"),
          }),
        ),
      );
      expect(host.source.send).not.toHaveBeenCalled();
    } finally {
      lock?.close();
      owner.stdin.end();
      await exited;
      registry?.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it.each(["target_created", "applying"])(
    "recovers an exited owner in %s before delivering adopted watches",
    async (phase) => {
      const directory = await mkdtemp(path.join(tmpdir(), "watch-rebind-restart-"));
      for (const id of ["a", "b"]) {
        const watch: PersistedWatch = {
          id,
          threadId: "child-" + id,
          notifyThreadId: "source",
          state: "pendingDelivery",
          outcome: "needsInput",
          interactionId: "q-" + id,
          timeoutMs: 10000,
          deadline: Date.now() + 10000,
          registeredAt: new Date().toISOString(),
          deliveryDeadline: Date.now() + 60000,
        };
        await writeFile(
          path.join(directory, id + ".json"),
          JSON.stringify({
            formatVersion: 1,
            owner: { pid: 1, boot: 0 },
            watch,
          }),
        );
      }
      // The applying crash lands between the first watch write and its journal checkpoint.
      const crash = spawnSync(
        process.execPath,
        [
          "--import",
          "tsx",
          "--input-type=module",
          "-e",
          `
      import { writeSync } from "node:fs";
      import { DelegationControlRegistry } from "./packages/host-runtime/src/delegation-control-registry.ts";
      import { FileDelegationWatchStore } from "./packages/host-runtime/src/delegation-watch-store.ts";
      class CrashOnRebindStore extends FileDelegationWatchStore {
        async save(record) {
          await super.save(record);
          if (record.notifyThreadId === "target") process.exit(17);
        }
      }
      const registry = new DelegationControlRegistry({watchStore: new CrashOnRebindStore(process.argv[1])});
      const unconfirmed = await registry.beginWatchRebind("other-source");
      const handoff = await registry.beginWatchRebind("source");
      await handoff.targetCreated("target");
      writeSync(1, JSON.stringify([unconfirmed.handoffId, handoff.handoffId]));
      if (process.argv[2] === "target_created") process.exit(17);
      await handoff.apply();
    `,
          directory,
          phase,
        ],
        { encoding: "utf8", timeout: 10000, cwd: path.resolve(import.meta.dirname, "../../..") },
      );
      let registry: DelegationControlRegistry | undefined;
      try {
        expect(crash.status, crash.stderr).toBe(17);
        const [unconfirmed, confirmed] = JSON.parse(crash.stdout) as [string, string];
        registry = new DelegationControlRegistry({
          watchStore: new FileDelegationWatchStore(directory),
          watchOptions: { pollIntervalMs: 10 },
        });
        const target = registration("target");
        const source = registration("source");
        registry.register(target);
        registry.register(source);
        await registry.watches();
        expect(await registry.readWatchRebind(unconfirmed)).toMatchObject({ phase: "aborted" });
        expect(await registry.readWatchRebind(confirmed)).toMatchObject({
          phase: "completed",
          targetThreadId: "target",
          results: {
            reboundWatches: [
              expect.objectContaining({
                status: phase === "applying" ? "alreadyRebound" : "rebound",
              }),
              expect.objectContaining({ status: "rebound" }),
            ],
            inFlightWatches: [],
            watchRebindFailures: [],
          },
        });
        await vi.waitFor(async () => expect((await registry!.watches()).watches).toEqual([]));
        expect(target.send).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({
            threadId: "target",
            message: expect.stringContaining("q-a"),
          }),
        );
        expect(vi.mocked(target.send).mock.calls[0]?.[0].message).toContain("q-b");
        expect(source.send).not.toHaveBeenCalled();
      } finally {
        registry?.close();
        await rm(directory, { recursive: true, force: true });
      }
    },
  );
  it("uses only the calling Thread's execution identity for same-Host reads", async () => {
    const caller = registration("caller");
    caller.executionHostId = (id) => (id === "caller" ? "ssh:mac" : undefined);
    const target = registration("target");
    const remoteRead = vi.fn(async (input: unknown) => {
      void input;
      throw new Error("remote unavailable");
    });
    const registry = new DelegationControlRegistry({ remoteRead });
    registry.register(caller);
    registry.register(target);
    const input = {
      threadId: "target",
      view: "result" as const,
      hostId: "ssh:mac",
      callerThreadId: "caller",
    };
    expect(await registry.read(input)).toMatchObject({ hostId: "ssh:mac", threadId: "target" });
    expect(target.read).toHaveBeenCalledExactlyOnceWith({ threadId: "target", view: "result" });
    expect(remoteRead).not.toHaveBeenCalled();
    for (const read of [
      { threadId: input.threadId, hostId: input.hostId, view: input.view },
      { ...input, callerThreadId: "different-client" },
      { ...input, hostId: "ssh:other" },
    ])
      await expect(registry.read(read)).rejects.toThrow("remote unavailable");
    expect(target.read).toHaveBeenCalledOnce();
    expect(remoteRead.mock.calls.at(-1)?.[0]).not.toHaveProperty("callerThreadId");
    registry.close();
  });

  it("fails closed on ambiguous caller context", async () => {
    const registry = new DelegationControlRegistry();
    for (let index = 0; index < 2; index++) {
      const caller = registration("caller");
      caller.executionHostId = () => "ssh:mac";
      registry.register(caller);
    }
    await expect(
      registry.read({
        callerThreadId: "caller",
        threadId: "target",
        hostId: "ssh:mac",
        view: "result",
      }),
    ).rejects.toMatchObject({ code: "PARENT_THREAD_AMBIGUOUS" });
    registry.close();
  });
  it("uses the shared SSH catalog with multiple GUI sessions while keeping command ownership", async () => {
    const registry = new DelegationControlRegistry();
    const owner = registration("shared");
    const native = registration("native");
    const unregister = registry.register(owner, { harnessCatalog: true });
    registry.register(native);
    await registry.listHarnesses();
    await registry.inspect({ harnessId: "pi" });
    await registry.list({ sort: "updated-desc", limit: 20 });
    expect(owner.listHarnesses).toHaveBeenCalledOnce();
    expect(owner.inspect).toHaveBeenCalledOnce();
    expect(owner.list).toHaveBeenCalledOnce();
    expect(native.list).not.toHaveBeenCalled();
    await registry.send({ threadId: "native", message: "continue" });
    expect(native.send).toHaveBeenCalledOnce();
    expect(owner.send).not.toHaveBeenCalled();
    unregister();
    await registry.listHarnesses();
    expect(native.listHarnesses).toHaveBeenCalledOnce();
  });

  it("uses the shared catalog when multiple sessions observe its parent Thread", async () => {
    const registry = new DelegationControlRegistry();
    const threadId = "shared-parent";
    const hostId = "ssh:mac";
    const owner = registration(threadId);
    owner.executionHostId = () => hostId;
    const readOnlyObserver = async () => {
      throw new Error("Observer does not handle delegation operations");
    };
    registry.register({
      ...registration(threadId),
      executionHostId: () => hostId,
      start: readOnlyObserver,
      send: readOnlyObserver,
      cancel: readOnlyObserver,
      read: readOnlyObserver,
    });
    registry.register(owner, { harnessCatalog: true });
    await expect(
      registry.start({
        harnessId: "pi",
        task: "review",
        cwd: "/synthetic",
        parentThreadId: threadId,
      }),
    ).resolves.toMatchObject({ threadId: "child-shared-parent" });
    await expect(registry.read({ threadId, view: "result" })).resolves.toMatchObject({ threadId });
    await expect(registry.send({ threadId, message: "continue" })).resolves.toMatchObject({
      threadId,
    });
    await expect(registry.cancel({ threadId })).resolves.toMatchObject({ threadId });
    await expect(
      registry.read({ threadId, view: "result", hostId, callerThreadId: threadId }),
    ).resolves.toMatchObject({ threadId, hostId });
    registry.close();
  });
  it("rejects conflicting or non-boolean send options before choosing a session", async () => {
    const registry = new DelegationControlRegistry();
    const target = registration("target");
    registry.register(target);
    for (const input of [
      { threadId: "target", message: "adjust", steer: true, interrupt: true },
      { threadId: "target", message: "adjust", steer: "true" },
      { threadId: "target", message: "adjust", interrupt: "true" },
    ])
      await expect(
        registry.send(input as unknown as Parameters<typeof registry.send>[0]),
      ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    expect(target.send).not.toHaveBeenCalled();
    registry.close();
  });
  it("discovers targets from the active session without inspecting Models", async () => {
    const registry = new DelegationControlRegistry();
    const session = registration("parent");
    registry.register(session);
    await expect(registry.listHarnesses()).resolves.toEqual({ harnesses: ["codex", "pi"] });
    expect(session.inspect).not.toHaveBeenCalled();
    registry.register(registration("another-parent"));
    await expect(registry.listHarnesses()).rejects.toMatchObject({
      code: "PARENT_THREAD_AMBIGUOUS",
    });
  });
  it("routes explicit parent and Thread operations to the owning Host session", async () => {
    const registry = new DelegationControlRegistry();
    const first = registration("parent-a");
    const second = registration("parent-b");
    registry.register(first);
    registry.register(second);

    await expect(registry.inspect({ harnessId: "pi" })).rejects.toMatchObject({
      code: "PARENT_THREAD_AMBIGUOUS",
    });
    await registry.start({
      harnessId: "pi" as const,
      task: "review",
      cwd: "/synthetic",
      parentThreadId: "parent-b",
    });
    await registry.read({ threadId: "parent-a", view: "result" });
    await registry.send({ threadId: "parent-b", message: "continue" });
    await registry.cancel({ threadId: "parent-a" });
    await registry.answer({
      threadId: "parent-b",
      interactionId: "interaction-1",
      result: { answers: { decision: { answers: ["continue"] } } },
    });

    expect(second.start).toHaveBeenCalledOnce();
    expect(first.read).toHaveBeenCalledOnce();
    expect(second.send).toHaveBeenCalledOnce();
    expect(first.cancel).toHaveBeenCalledOnce();
    expect(second.answer).toHaveBeenCalledOnce();
    expect(first.answer).not.toHaveBeenCalled();
  });

  it("rejects implicit start when the catalog and another session have different active parents", async () => {
    const registry = new DelegationControlRegistry();
    registry.register({ ...registration("parent-a"), canHandleStart: () => true });
    registry.register(
      { ...registration("parent-b"), canHandleStart: () => true },
      { harnessCatalog: true },
    );

    await expect(
      registry.start({ harnessId: "pi", task: "review", cwd: "/synthetic" }),
    ).rejects.toMatchObject({
      code: "PARENT_THREAD_AMBIGUOUS",
      details: { matchingRuntimeCount: 2 },
    });
    registry.close();
  });

  it("requires a unique active session for implicit start and unscoped list", async () => {
    const registry = new DelegationControlRegistry();
    registry.register(registration("parent-a"));
    registry.register(registration("parent-b"));

    await expect(
      registry.start({ harnessId: "pi" as const, task: "review", cwd: "/synthetic" }),
    ).rejects.toMatchObject({ code: "PARENT_THREAD_AMBIGUOUS" });
    await expect(
      registry.list({ cwd: "/synthetic", limit: 25, sort: "created-desc" }),
    ).resolves.toEqual({ threads: [], nextCursor: null });
  });

  it("unregisters closed Host sessions", async () => {
    const registry = new DelegationControlRegistry();
    const unregister = registry.register(registration("parent-a"));
    expect(registry.size).toBe(1);
    unregister();
    expect(registry.size).toBe(0);
    await expect(registry.read({ threadId: "parent-a", view: "result" })).rejects.toMatchObject({
      code: "PARENT_THREAD_AMBIGUOUS",
    });
  });

  it("watches a Thread in one session and notifies a Thread in another", async () => {
    vi.useFakeTimers();
    try {
      const registry = new DelegationControlRegistry();
      const watched = registration("child");
      const subscriber = registration("parent");
      registry.register(watched);
      registry.register(subscriber);
      await expect(
        registry.watch({ threadId: "child", notifyThreadId: "parent", timeoutMs: 60_000 }),
      ).resolves.toMatchObject({ state: "watching" });

      vi.mocked(watched.read).mockResolvedValue({
        threadId: "child",
        harnessId: "pi",
        status: "completed",
        turn: null,
        progress: [],
        result: { availability: "available", text: "done" },
      });
      await vi.advanceTimersByTimeAsync(2_000);
      expect(subscriber.send).toHaveBeenCalledTimes(1);
      expect(vi.mocked(subscriber.send).mock.calls[0]?.[0]).toMatchObject({ threadId: "parent" });
      expect(watched.send).not.toHaveBeenCalled();

      // Closing drops remaining watches with the Host Runtime.
      await registry.watch({ threadId: "parent", notifyThreadId: "child", timeoutMs: 60_000 });
      registry.close();
      await expect(registry.watches()).resolves.toEqual({ watches: [] });
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("never infers the notified Thread", async () => {
    const registry = new DelegationControlRegistry();
    const session = registration("child");
    session.ownsThread = () => true;
    registry.register(session);
    await expect(
      registry.watch({ threadId: "child", notifyThreadId: "", timeoutMs: 60_000 }),
    ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    expect(session.read).not.toHaveBeenCalled();
    registry.close();
  });
});

describe("DelegationControlRegistry cancel watches", () => {
  const registries: DelegationControlRegistry[] = [];
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    for (const registry of registries.splice(0)) registry.close();
    vi.useRealTimers();
  });

  function setup() {
    const records = new Map<string, PersistedWatch>();
    const store: DelegationWatchStore = {
      adopt: async () => [...records.values()].map((record) => structuredClone(record)),
      save: vi.fn(async (watch) => {
        records.set(watch.id, structuredClone(watch));
      }),
      remove: vi.fn(async (id) => {
        records.delete(id);
      }),
    };
    const clientEvents = { append: vi.fn(async () => undefined) };
    const registry = new DelegationControlRegistry({ watchStore: store, clientEvents });
    registries.push(registry);
    const child = registration("child");
    const parent = registration("parent");
    registry.register(child);
    registry.register(parent);
    const snapshot = (status: DelegationThreadStatus): DelegationThreadSnapshot => ({
      threadId: "child",
      harnessId: "pi",
      status,
      turn: null,
      progress: [],
      result: { availability: "pending" },
    });
    const result: ThreadCancelResult = {
      threadId: "child",
      harnessId: "pi",
      turnId: "turn-child",
      cancelled: true,
    };
    vi.mocked(child.cancel).mockImplementation(async () => {
      vi.mocked(child.read).mockResolvedValue(snapshot("interrupted"));
      return result;
    });
    const watch = (notifyThreadId = "parent") =>
      registry.watch({
        threadId: "child",
        notifyThreadId,
        timeoutMs: 60_000,
      });
    return { registry, child, parent, store, records, snapshot, result, watch, clientEvents };
  }

  it("removes watches from memory and storage after an accepted cancel without notifying", async () => {
    const { registry, parent, records, result, watch } = setup();
    await watch();
    expect(records.size).toBe(1);
    await expect(registry.cancel({ threadId: "child" })).resolves.toBe(result);
    await expect(registry.watches()).resolves.toEqual({ watches: [] });
    expect(records.size).toBe(0);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(parent.send).not.toHaveBeenCalled();
  });

  it("still notifies on natural completion without cancel", async () => {
    const { registry, child, parent, records, snapshot, watch } = setup();
    await watch();
    vi.mocked(child.read).mockResolvedValue(snapshot("completed"));
    await vi.advanceTimersByTimeAsync(2_000);
    expect(parent.send).toHaveBeenCalledOnce();
    await expect(registry.watches()).resolves.toEqual({ watches: [] });
    expect(records.size).toBe(0);
  });

  it("removes a client's watch without appending an event", async () => {
    const { registry, records, watch, clientEvents } = setup();
    await watch("client:reviewer");
    await registry.cancel({ threadId: "child" });
    await vi.advanceTimersByTimeAsync(4_000);
    expect(records.size).toBe(0);
    expect(clientEvents.append).not.toHaveBeenCalled();
  });

  it("accepts cancellation without any watch", async () => {
    const { registry, records, result } = setup();
    await expect(registry.cancel({ threadId: "child" })).resolves.toBe(result);
    expect(records.size).toBe(0);
  });

  it("removes every notify target but keeps watches on other Threads", async () => {
    const { registry, parent, records, watch } = setup();
    const other = registration("other");
    registry.register(other);
    await watch();
    await watch("other");
    await registry.watch({ threadId: "other", notifyThreadId: "parent", timeoutMs: 60_000 });
    await registry.cancel({ threadId: "child" });
    expect((await registry.watches()).watches).toMatchObject([{ threadId: "other" }]);
    expect([...records.values()]).toMatchObject([{ threadId: "other" }]);
    await vi.advanceTimersByTimeAsync(4_000);
    expect(parent.send).not.toHaveBeenCalled();
    expect(other.send).not.toHaveBeenCalled();
  });

  it.each(["rejected", "idle"] as const)("preserves watches when cancel is %s", async (mode) => {
    const { registry, child, parent, records, result, snapshot, watch } = setup();
    await watch();
    const failure = new DelegationControlError("DELEGATION_FAILED", "cancel refused");
    if (mode === "rejected") vi.mocked(child.cancel).mockRejectedValue(failure);
    else vi.mocked(child.cancel).mockResolvedValue({ ...result, cancelled: false });
    const cancelled = registry.cancel({ threadId: "child" });
    if (mode === "rejected") await expect(cancelled).rejects.toBe(failure);
    else await expect(cancelled).resolves.toMatchObject({ cancelled: false });
    expect((await registry.watches()).watches).toHaveLength(1);
    expect(records.size).toBe(1);
    vi.mocked(child.read).mockResolvedValue(snapshot("completed"));
    await vi.advanceTimersByTimeAsync(2_000);
    expect(parent.send).toHaveBeenCalledOnce();
  });

  it.each([true, false])(
    "holds terminal notifications until cancel settles (accepted=%s)",
    async (accepted) => {
      const { registry, child, parent, records, result, snapshot, watch } = setup();
      await watch();
      const completion = Promise.withResolvers<ThreadCancelResult>();
      const started = Promise.withResolvers<undefined>();
      vi.mocked(child.cancel).mockImplementation(() => {
        vi.mocked(child.read).mockResolvedValue(snapshot("interrupted"));
        started.resolve(undefined);
        return completion.promise;
      });
      const cancelled = registry.cancel({ threadId: "child" });
      await started.promise;
      await vi.advanceTimersByTimeAsync(4_000);
      expect(parent.send).not.toHaveBeenCalled();
      completion.resolve({ ...result, cancelled: accepted });
      await cancelled;
      await vi.advanceTimersByTimeAsync(2_000);
      expect(parent.send).toHaveBeenCalledTimes(accepted ? 0 : 1);
      expect(records.size).toBe(0);
    },
  );

  it("keeps delivery paused until overlapping cancels have both settled", async () => {
    const { registry, child, parent, result, snapshot, watch } = setup();
    await watch();
    const first = Promise.withResolvers<ThreadCancelResult>();
    const second = Promise.withResolvers<ThreadCancelResult>();
    const started = Promise.withResolvers<undefined>();
    vi.mocked(child.cancel)
      .mockReturnValueOnce(first.promise)
      .mockImplementationOnce(() => {
        started.resolve(undefined);
        return second.promise;
      });
    const one = registry.cancel({ threadId: "child" });
    const two = registry.cancel({ threadId: "child" });
    await started.promise;
    first.resolve({ ...result, cancelled: false });
    await one;
    vi.mocked(child.read).mockResolvedValue(snapshot("interrupted"));
    await vi.advanceTimersByTimeAsync(2_000);
    expect(parent.send).not.toHaveBeenCalled();
    second.resolve(result);
    await two;
    await vi.advanceTimersByTimeAsync(2_000);
    expect(parent.send).not.toHaveBeenCalled();
  });

  it("removes pending notifications when a later active Turn is cancelled", async () => {
    const { registry, child, parent, records, snapshot, watch } = setup();
    await watch();
    vi.mocked(child.read).mockResolvedValue(snapshot("completed"));
    vi.mocked(parent.send).mockRejectedValue(new DelegationControlError("THREAD_BUSY", "busy"));
    await vi.advanceTimersByTimeAsync(2_000);
    expect((await registry.watches()).watches).toMatchObject([{ state: "pendingDelivery" }]);
    vi.mocked(child.read).mockResolvedValue(snapshot("running"));
    await watch();
    await registry.cancel({ threadId: "child" });
    expect(records.size).toBe(0);
    vi.mocked(parent.send).mockClear();
    await vi.advanceTimersByTimeAsync(4_000);
    expect(parent.send).not.toHaveBeenCalled();
  });

  it("does not resurrect a cancelled watch when an already-started send is rejected", async () => {
    const { registry, child, parent, records, snapshot, watch } = setup();
    await watch();
    const delivery = Promise.withResolvers<Awaited<ReturnType<typeof parent.send>>>();
    vi.mocked(parent.send).mockReturnValueOnce(delivery.promise);
    vi.mocked(child.read).mockResolvedValue(snapshot("completed"));
    await vi.advanceTimersByTimeAsync(2_000);
    expect(parent.send).toHaveBeenCalledOnce();
    await registry.cancel({ threadId: "child" });
    delivery.reject(new DelegationControlError("THREAD_BUSY", "busy"));
    await vi.advanceTimersByTimeAsync(4_000);
    expect(records.size).toBe(0);
    expect(parent.send).toHaveBeenCalledOnce();
    await expect(registry.watches()).resolves.toEqual({ watches: [] });
  });

  it("does not resurrect a removed watch when an in-flight observation finishes", async () => {
    const { registry, child, parent, records, snapshot, watch } = setup();
    await watch();
    const observation = Promise.withResolvers<DelegationThreadSnapshot>();
    vi.mocked(child.read).mockReturnValueOnce(observation.promise);
    await vi.advanceTimersByTimeAsync(2_000);
    await registry.cancel({ threadId: "child" });
    observation.resolve(snapshot("interrupted"));
    await vi.advanceTimersByTimeAsync(4_000);
    await expect(registry.watches()).resolves.toEqual({ watches: [] });
    expect(records.size).toBe(0);
    expect(parent.send).not.toHaveBeenCalled();
  });

  it("does not deliver a restored notice removed while waiting for its subscriber", async () => {
    const { registry, child, parent, store, records, snapshot, watch } = setup();
    await watch();
    registry.close();
    for (const record of records.values()) {
      record.state = "pendingDelivery";
      record.outcome = "completed";
      record.deliveryDeadline = Date.now() + 60_000;
    }
    const restored = new DelegationControlRegistry({ watchStore: store });
    registries.push(restored);
    restored.register(child);
    restored.register(parent);
    const subscriber = Promise.withResolvers<DelegationThreadSnapshot>();
    vi.mocked(parent.read).mockReturnValueOnce(subscriber.promise);
    await vi.advanceTimersByTimeAsync(2_000);
    await restored.cancel({ threadId: "child" });
    subscriber.resolve({ ...snapshot("completed"), threadId: "parent" });
    await vi.advanceTimersByTimeAsync(4_000);
    expect(parent.send).not.toHaveBeenCalled();
    expect(records.size).toBe(0);
  });

  it.each([false, true])(
    "filters cancelled notices out of a prepared delivery (batched=%s)",
    async (batched) => {
      const { registry, child, parent, store, records, snapshot, watch } = setup();
      await watch();
      if (batched) {
        const other = registration("other");
        registry.register(other);
        await registry.watch({ threadId: "other", notifyThreadId: "parent", timeoutMs: 60_000 });
        vi.mocked(other.read).mockResolvedValue({ ...snapshot("completed"), threadId: "other" });
      }
      const saving = Promise.withResolvers<undefined>();
      vi.mocked(store.save).mockImplementation(async (record) => {
        if (record.delivering) await saving.promise;
        records.set(record.id, structuredClone(record));
      });
      vi.mocked(child.read).mockResolvedValue(snapshot("interrupted"));
      await vi.advanceTimersByTimeAsync(2_000);
      expect(store.save).toHaveBeenCalledWith(expect.objectContaining({ delivering: true }));
      const started = Promise.withResolvers<undefined>();
      vi.mocked(child.cancel).mockImplementation(async () => {
        started.resolve(undefined);
        return { threadId: "child", harnessId: "pi", turnId: "turn-child", cancelled: true };
      });
      const cancelled = registry.cancel({ threadId: "child" });
      await started.promise;
      saving.resolve(undefined);
      await cancelled;
      await vi.advanceTimersByTimeAsync(4_000);
      expect(parent.send).toHaveBeenCalledTimes(batched ? 1 : 0);
      if (batched) {
        const message = vi.mocked(parent.send).mock.calls[0]?.[0].message;
        expect(message).toContain("thread://other");
        expect(message).not.toContain("thread://child");
      }
      expect(records.size).toBe(0);
    },
  );
});

describe("DelegationControlRegistry list paging across sessions", () => {
  type Row = Awaited<ReturnType<DelegationControlRegistration["list"]>>["threads"][number];
  type Sort = Parameters<DelegationControlRegistration["list"]>[0]["sort"];

  const order = (sort: Sort) => (left: Row, right: Row) => {
    const field = sort.startsWith("created") ? "createdAt" : "updatedAt";
    const direction = sort.endsWith("asc") ? 1 : -1;
    return (
      (Date.parse(left[field] ?? "") - Date.parse(right[field] ?? "")) * direction ||
      left.threadId.localeCompare(right.threadId)
    );
  };

  /** A session that pages its own Threads with an opaque offset cursor, like the coordinator. */
  function session(name: string, rows: Row[]): DelegationControlRegistration {
    const value = registration(`parent-${name}`);
    value.list = vi.fn(async ({ limit, cursor, sort }) => {
      const sorted = [...rows].sort(order(sort));
      const start = cursor ? Number(Buffer.from(cursor, "base64url").toString("utf8")) : 0;
      const end = start + limit;
      return {
        threads: sorted.slice(start, end),
        nextCursor: end < sorted.length ? Buffer.from(String(end)).toString("base64url") : null,
      };
    });
    return value;
  }

  function threads(name: string, count: number, offsetMinutes: number): Row[] {
    return Array.from({ length: count }, (_, index) => ({
      threadId: `${name}-${String(index).padStart(2, "0")}`,
      harnessId: "pi" as const,
      deepLink: `codex://threads/${name}-${index}`,
      status: "completed" as const,
      createdAt: new Date(Date.UTC(2026, 0, 1, 0, index * 2 + offsetMinutes)).toISOString(),
      // Reverse the update order so updated-* sorts interleave differently from created-*.
      updatedAt: new Date(
        Date.UTC(2026, 0, 2, 0, (count - index) * 3 + offsetMinutes),
      ).toISOString(),
    }));
  }

  async function pageAll(
    registry: DelegationControlRegistry,
    sort: Sort,
    limits: number[],
  ): Promise<{ ids: string[]; pages: number }> {
    const ids: string[] = [];
    let cursor: string | undefined;
    let pages = 0;
    do {
      const limit = limits[pages % limits.length] ?? 25;
      const page = await registry.list({
        cwd: "/synthetic",
        limit,
        sort,
        ...(cursor ? { cursor } : {}),
      });
      expect(page.threads.length).toBeLessThanOrEqual(limit);
      ids.push(...page.threads.map(({ threadId }) => threadId));
      cursor = page.nextCursor ?? undefined;
      pages += 1;
      expect(pages).toBeLessThan(100);
    } while (cursor);
    return { ids, pages };
  }

  it.each<[Sort, number[]]>([
    ["created-desc", [25]],
    ["updated-asc", [7]],
    ["created-asc", [10, 3, 17]],
  ])("pages through 60 Threads in two sessions sorted %s", async (sort, limits) => {
    const first = threads("a", 30, 0);
    const second = threads("b", 30, 1);
    const registry = new DelegationControlRegistry();
    registry.register(session("a", first));
    registry.register(session("b", second));

    const { ids, pages } = await pageAll(registry, sort, limits);
    const expected = [...first, ...second].sort(order(sort)).map(({ threadId }) => threadId);
    expect(ids).toEqual(expected);
    expect(new Set(ids).size).toBe(60);
    if (limits.length === 1) expect(pages).toBe(Math.ceil(60 / (limits[0] ?? 1)));
    registry.close();
  });

  it("pages through sessions of different sizes, including an empty one", async () => {
    const registry = new DelegationControlRegistry();
    const rows = threads("a", 9, 0);
    registry.register(session("a", rows));
    registry.register(session("empty", []));
    registry.register(session("c", threads("c", 4, 1)));
    const { ids } = await pageAll(registry, "created-desc", [4]);
    expect(ids).toHaveLength(13);
    expect(new Set(ids).size).toBe(13);
    registry.close();
  });

  it("keeps the single-session cursor unchanged", async () => {
    const registry = new DelegationControlRegistry();
    const only = session("a", threads("a", 30, 0));
    registry.register(only);
    const first = await registry.list({ cwd: "/synthetic", limit: 25, sort: "created-desc" });
    expect(first.nextCursor).toBe(Buffer.from("25").toString("base64url"));
    await registry.list({
      cwd: "/synthetic",
      limit: 25,
      sort: "created-desc",
      cursor: first.nextCursor ?? "",
    });
    expect(only.list).toHaveBeenLastCalledWith(
      expect.objectContaining({ cursor: first.nextCursor }),
    );
    registry.close();
  });

  it("rejects a merged cursor after a session re-registers", async () => {
    const registry = new DelegationControlRegistry();
    const a = session("a", threads("a", 30, 0));
    const b = session("b", threads("b", 30, 1));
    const unregisterA = registry.register(a);
    registry.register(b);
    const first = await registry.list({ cwd: "/synthetic", limit: 5, sort: "created-desc" });
    expect(first.nextCursor).not.toBeNull();

    // Same session count, but iteration order is now b, a: the old positions would be swapped.
    unregisterA();
    registry.register(a);
    await expect(
      registry.list({
        cwd: "/synthetic",
        limit: 5,
        sort: "created-desc",
        cursor: first.nextCursor ?? "",
      }),
    ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    registry.close();
  });

  it("rejects a merged cursor once only one session is left", async () => {
    const registry = new DelegationControlRegistry();
    const a = session("a", threads("a", 30, 0));
    const b = session("b", threads("b", 30, 1));
    registry.register(a);
    const unregisterB = registry.register(b);
    const first = await registry.list({ cwd: "/synthetic", limit: 5, sort: "created-desc" });
    expect(first.nextCursor).not.toBeNull();

    unregisterB();
    vi.mocked(a.list).mockClear();
    await expect(
      registry.list({
        cwd: "/synthetic",
        limit: 5,
        sort: "created-desc",
        cursor: first.nextCursor ?? "",
      }),
    ).rejects.toMatchObject({
      code: "INVALID_ARGUMENT",
      message: "List cursor does not match the active Host Runtime sessions",
    });
    expect(a.list).not.toHaveBeenCalled();
    registry.close();
  });

  it("rejects a merged cursor from another Registry or with an invalid session position", async () => {
    const build = () => {
      const registry = new DelegationControlRegistry();
      registry.register(session("a", threads("a", 30, 0)));
      registry.register(session("b", threads("b", 30, 1)));
      return registry;
    };
    const original = build();
    const first = await original.list({ cwd: "/synthetic", limit: 5, sort: "created-desc" });
    const cursor = first.nextCursor ?? "";
    const rebuilt = build();
    await expect(
      rebuilt.list({ cwd: "/synthetic", limit: 5, sort: "created-desc", cursor }),
    ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });

    const decoded = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")) as {
      sessions: ({ cursor: string | null } | null)[];
    };
    const position = decoded.sessions.find((entry) => entry !== null);
    if (!position) throw new Error("Expected an open session position");
    position.cursor = "";
    await expect(
      original.list({
        cwd: "/synthetic",
        limit: 5,
        sort: "created-desc",
        cursor: Buffer.from(JSON.stringify(decoded)).toString("base64url"),
      }),
    ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    original.close();
    rebuilt.close();
  });

  it("does not forward Registry-merged cursors to a catalog list", async () => {
    const registry = new DelegationControlRegistry();
    const a = session("a", threads("a", 10, 0));
    const b = session("b", threads("b", 10, 1));
    registry.register(a);
    registry.register(b);
    try {
      const first = await registry.list({ cwd: "/synthetic", limit: 2, sort: "created-desc" });
      vi.mocked(a.list).mockClear();
      vi.mocked(b.list).mockClear();
      registry.register(a, { harnessCatalog: true });
      await expect(
        registry.list({
          cwd: "/synthetic",
          limit: 2,
          sort: "created-desc",
          cursor: first.nextCursor ?? "",
        }),
      ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
      expect(a.list).not.toHaveBeenCalled();
      expect(b.list).not.toHaveBeenCalled();
    } finally {
      registry.close();
    }
  });

  it("rejects malformed merged cursors", async () => {
    const registry = new DelegationControlRegistry();
    registry.register(session("a", threads("a", 30, 0)));
    registry.register(session("b", threads("b", 30, 1)));
    const first = await registry.list({ cwd: "/synthetic", limit: 5, sort: "created-desc" });
    const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
    const issued = JSON.parse(Buffer.from(first.nextCursor ?? "", "base64url").toString("utf8"));
    for (const cursor of [
      "not a cursor",
      Buffer.from("{").toString("base64url"),
      encode([]),
      encode({ ...issued, v: 1 }),
      encode({ ...issued, cwd: undefined }),
      encode({ ...issued, sessions: [{ cursor: "" }, null] }),
      encode({ ...issued, sessions: [{ cursor: 1 }, null] }),
      encode({ ...issued, sessions: [{}, null] }),
      encode({ ...issued, sessions: [[null, 0, 5], null] }),
      encode({ ...issued, sessions: [null] }),
    ]) {
      await expect(
        registry.list({ cwd: "/synthetic", limit: 5, sort: "created-desc", cursor }),
      ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    }
    // A cursor only continues the sort it was issued for.
    await expect(
      registry.list({
        cwd: "/synthetic",
        limit: 5,
        sort: "updated-desc",
        cursor: first.nextCursor ?? "",
      }),
    ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    registry.close();
  });
});

describe("local Harness maintenance", () => {
  it("recycles and reads Accounts on the local Host only", async () => {
    const registry = new DelegationControlRegistry();
    const recycleHarness = vi.fn(async () => recycleResult("pi"));
    const listHarnessAccounts = vi.fn(async () => ({ accounts: [] }));
    registry.register({ ...registration("parent"), recycleHarness, listHarnessAccounts });

    await expect(
      registry.recycleHarness({ harnessId: "pi", refreshAccount: true }),
    ).resolves.toMatchObject({ harnesses: [{ harnessId: "pi", status: "recycled" }] });
    expect(recycleHarness).toHaveBeenCalledWith({ harnessId: "pi", refreshAccount: true });
    // `hostId: "local"` names this Host, so it is not an argument the session sees.
    await registry.recycleHarness({ hostId: "local" });
    expect(recycleHarness).toHaveBeenLastCalledWith({});
    await registry.listHarnessAccounts({ harnessId: "pi", refresh: true });
    expect(listHarnessAccounts).toHaveBeenLastCalledWith({ harnessId: "pi", refresh: true });

    // Neither operation can run on another Host, so every remote id is refused the same way.
    for (const hostId of ["ssh:mac", "remote-peer:mac"]) {
      await expect(registry.recycleHarness({ hostId, harnessId: "pi" })).rejects.toMatchObject({
        code: "UNSUPPORTED",
      });
      await expect(registry.listHarnessAccounts({ hostId })).rejects.toMatchObject({
        code: "UNSUPPORTED",
      });
    }
    expect(recycleHarness).toHaveBeenCalledTimes(2);
    expect(listHarnessAccounts).toHaveBeenCalledOnce();
    registry.close();
  });

  it("reports a session that has no recycle support as unsupported", async () => {
    const registry = new DelegationControlRegistry();
    registry.register(registration("parent"));
    await expect(registry.recycleHarness()).rejects.toMatchObject({
      code: "UNSUPPORTED",
      message: "This Host Runtime does not support recycling idle Sessions",
    });
    await expect(registry.listHarnessAccounts()).rejects.toMatchObject({
      code: "UNSUPPORTED",
      message: "This Host Runtime does not support listing Harness Accounts",
    });
    // Two sessions make the target ambiguous rather than silently picking one.
    registry.register(registration("other-parent"));
    await expect(registry.recycleHarness()).rejects.toMatchObject({
      code: "PARENT_THREAD_AMBIGUOUS",
    });
    registry.close();
  });
});

/** Only which Session answered matters here, so the body is the minimal valid result. */
function recycleResult(harnessId: string) {
  return {
    released: [],
    skipped: [],
    prewarmsDiscarded: [],
    prewarmsSkipped: [],
    harnesses: [{ harnessId, status: "recycled" as const }],
  };
}
