import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import type { HarnessAdapter, HostThreadSnapshot } from "@codexhost/harness-adapter";
import { FakeHarnessAdapter, FakeHarnessSession } from "@codexhost/harness-adapter/testing";
import { MappingStore } from "@codexhost/mapping-store";
import type { ExternalHarnessId, JsonObject } from "@codexhost/protocol-core";
import {
  harnessIdSchema,
  hostThreadIdSchema,
  hostTurnIdSchema,
  nativeCheckpointRefSchema,
  nativeSessionRefSchema,
  nativeTurnRefSchema,
} from "@codexhost/shared-contracts";
import { describe, expect, it, vi } from "vitest";

import { ClientChannelEvents } from "../src/client-channel-events.js";
import { ExternalThreadRepository } from "../src/external-thread-repository.js";
import { executeExternalThreadRollback } from "../src/external-thread-rollback.js";
import { ExternalThreadRuntime } from "../src/external-thread-runtime.js";
import { activePreviewFields } from "../src/external-turn-projection.js";
import { NativeClientChannel, type NativeClientReply } from "../src/native-client-channel.js";

const harnessId = harnessIdSchema.parse("pi");

function makeSnapshot(sessionId: string, count: number): HostThreadSnapshot {
  return {
    turns: Array.from({ length: count }, (_, index) => ({
      nativeTurnRef: nativeTurnRefSchema.parse({
        harnessId,
        nativeSessionId: sessionId,
        nativeTurnKey: `turn-${index}`,
        formatVersion: 1,
      }),
      checkpoint: nativeCheckpointRefSchema.parse({
        harnessId,
        nativeSessionId: sessionId,
        checkpointId: `cp-${index}`,
        formatVersion: 1,
      }),
      input: [{ type: "text", text: `prompt ${index}` }],
      items: [],
      outcome: { status: "succeeded" },
    })),
  };
}

async function setupExternalThread(options?: {
  turns?: number;
  fork?: boolean;
  rollbackLastTurn?: boolean;
  attachedToThreadId?: string;
  inheritedTurnCount?: number;
}) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "codexhost-rewind-ext-"));
  const store = new MappingStore({ directory });
  const repository = new ExternalThreadRepository(store);
  await repository.initialize();
  const adapter = new FakeHarnessAdapter(harnessId);
  const adapters = new Map<ExternalHarnessId, HarnessAdapter>([["pi", adapter]]);
  const runtime = new ExternalThreadRuntime({
    adapters,
    repository,
    consumeOutputs: async () => undefined,
    diagnose: () => undefined,
  });
  const threadId = hostThreadIdSchema.parse("ext-thread");
  const nativeRef = nativeSessionRefSchema.parse({
    harnessId,
    nativeSessionId: "ext-session-orig",
    formatVersion: 1,
  });
  const count = options?.turns ?? 3;
  const history = makeSnapshot(nativeRef.nativeSessionId, count);
  await store.createProvisional({
    hostThreadId: threadId,
    createRequestId: "create-ext",
    harnessId,
    cwd: "/synthetic",
    transportModelId: "codexhost/pi-native",
    ephemeral: false,
    historyMode: "paginated",
    title: "Original Thread Title",
    ...(options?.attachedToThreadId
      ? {
          attachedToThreadId: hostThreadIdSchema.parse(options.attachedToThreadId),
          inheritedTurnCount: options.inheritedTurnCount ?? 1,
        }
      : {}),
  });
  const record = await store.commitReady({
    hostThreadId: threadId,
    nativeSessionRef: nativeRef,
    turnMappings: history.turns.map((turn, index) => ({
      hostTurnId: hostTurnIdSchema.parse(`t-${index}`),
      nativeTurnRef: turn.nativeTurnRef,
      nativeCheckpointRef: turn.checkpoint,
    })),
  });
  const session = new FakeHarnessSession(
    harnessId,
    adapter.catalog,
    undefined,
    nativeRef,
    history,
    options?.fork ?? true,
    "/synthetic",
    options?.fork ?? true,
    undefined,
    null,
    undefined,
    undefined,
    options?.rollbackLastTurn ?? true,
  );
  runtime.register({
    record,
    session,
    sessionId: threadId,
    thread: { id: threadId },
    turns: record.turnMappings.map((m) => ({ id: m.hostTurnId, status: "completed", items: [] })),
  });
  const resolved = await runtime.resolve(threadId);
  if (resolved.kind !== "external") throw new Error("Expected external thread");
  return {
    directory,
    store,
    repository,
    adapter,
    adapters,
    runtime,
    thread: resolved.thread,
    cleanup: () => rm(directory, { recursive: true, force: true }),
  };
}

describe("codexhost/thread/rewind — External Threads", () => {
  it("rewinds multiple turns in place via fork checkpoint while preserving Thread ID and title", async () => {
    const ctx = await setupExternalThread({ turns: 3, fork: true, rollbackLastTurn: true });
    try {
      const candidateRef = nativeSessionRefSchema.parse({
        harnessId,
        nativeSessionId: "ext-session-forked-1",
        formatVersion: 1,
      });
      const candidate = new FakeHarnessSession(
        harnessId,
        ctx.adapter.catalog,
        undefined,
        candidateRef,
        makeSnapshot(candidateRef.nativeSessionId, 1),
      );
      const openSpy = vi.spyOn(ctx.adapter, "open").mockResolvedValueOnce({
        ok: true,
        value: candidate,
      });

      const result = await executeExternalThreadRollback({
        derived: ctx.thread,
        rollback: { threadId: ctx.thread.id, numTurns: 1 },
        rewindBeforeTurnId: hostTurnIdSchema.parse("t-1"),
        adapters: ctx.adapters,
        repository: ctx.repository,
        runtime: ctx.runtime,
      });

      expect(result.ok).toBe(true);
      expect(openSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          kind: "fork",
          checkpoint: expect.objectContaining({ checkpointId: "cp-0" }),
        }),
      );
      const forkCall = openSpy.mock.calls.find(([openInput]) => openInput.kind === "fork")?.[0];
      expect(forkCall).toBeDefined();
      expect(forkCall).not.toHaveProperty("model");
      expect(forkCall).not.toHaveProperty("thinkingOptionId");
      expect(forkCall).not.toHaveProperty("permissionModeId");
      const persisted = await ctx.store.getThread(ctx.thread.id);
      expect(persisted?.title).toBe("Original Thread Title");
      expect(persisted?.nativeSessionRef).toEqual(candidateRef);
      expect(persisted?.turnMappings.map((m) => m.hostTurnId)).toEqual(["t-0"]);
    } finally {
      await ctx.cleanup();
    }
  });

  it("rewinds all turns back to 0 turns via create while preserving Host Thread ID", async () => {
    const ctx = await setupExternalThread({ turns: 3, fork: true, rollbackLastTurn: false });
    try {
      const freshRef = nativeSessionRefSchema.parse({
        harnessId,
        nativeSessionId: "ext-session-empty",
        formatVersion: 1,
      });
      const fresh = new FakeHarnessSession(
        harnessId,
        ctx.adapter.catalog,
        undefined,
        freshRef,
        makeSnapshot(freshRef.nativeSessionId, 0),
      );
      const openSpy = vi.spyOn(ctx.adapter, "open").mockResolvedValueOnce({
        ok: true,
        value: fresh,
      });

      const result = await executeExternalThreadRollback({
        derived: ctx.thread,
        rollback: { threadId: ctx.thread.id, numTurns: 1 },
        rewindBeforeTurnId: hostTurnIdSchema.parse("t-0"),
        adapters: ctx.adapters,
        repository: ctx.repository,
        runtime: ctx.runtime,
      });

      expect(result.ok).toBe(true);
      expect(openSpy).toHaveBeenCalledWith(expect.objectContaining({ kind: "create" }));
      const persisted = await ctx.store.getThread(ctx.thread.id);
      expect(persisted?.turnMappings).toEqual([]);
      expect(persisted?.nativeSessionRef).toEqual(freshRef);
    } finally {
      await ctx.cleanup();
    }
  });

  it("uses rollbackLastTurn fast path when rewinding only the latest turn", async () => {
    const ctx = await setupExternalThread({ turns: 3, fork: true, rollbackLastTurn: true });
    try {
      const candidateRef = nativeSessionRefSchema.parse({
        harnessId,
        nativeSessionId: "ext-session-last-1",
        formatVersion: 1,
      });
      const candidate = new FakeHarnessSession(
        harnessId,
        ctx.adapter.catalog,
        undefined,
        candidateRef,
        makeSnapshot(candidateRef.nativeSessionId, 2),
      );
      const openSpy = vi.spyOn(ctx.adapter, "open").mockResolvedValueOnce({
        ok: true,
        value: candidate,
      });

      const result = await executeExternalThreadRollback({
        derived: ctx.thread,
        rollback: { threadId: ctx.thread.id, numTurns: 1 },
        rewindBeforeTurnId: hostTurnIdSchema.parse("t-2"),
        adapters: ctx.adapters,
        repository: ctx.repository,
        runtime: ctx.runtime,
      });

      expect(result.ok).toBe(true);
      expect(openSpy).toHaveBeenCalledWith(expect.objectContaining({ kind: "rollbackLastTurn" }));
      const persisted = await ctx.store.getThread(ctx.thread.id);
      expect(persisted?.turnMappings.map((m) => m.hostTurnId)).toEqual(["t-0", "t-1"]);
    } finally {
      await ctx.cleanup();
    }
  });

  it("fails closed on missing turn, fork-unsupported multi-turn rewind, and Side Chat inherited history", async () => {
    const noFork = await setupExternalThread({ turns: 3, fork: false, rollbackLastTurn: true });
    try {
      const missing = await executeExternalThreadRollback({
        derived: noFork.thread,
        rollback: { threadId: noFork.thread.id, numTurns: 1 },
        rewindBeforeTurnId: hostTurnIdSchema.parse("unknown-turn"),
        adapters: noFork.adapters,
        repository: noFork.repository,
        runtime: noFork.runtime,
      });
      expect(missing).toMatchObject({ ok: false, error: { code: -32080 } });

      const multiRejected = await executeExternalThreadRollback({
        derived: noFork.thread,
        rollback: { threadId: noFork.thread.id, numTurns: 1 },
        rewindBeforeTurnId: hostTurnIdSchema.parse("t-1"),
        adapters: noFork.adapters,
        repository: noFork.repository,
        runtime: noFork.runtime,
      });
      expect(multiRejected).toMatchObject({ ok: false, error: { code: -32076 } });

      // Single-turn rollbackLastTurn without fork must also reject clearing all 3 turns to t-0.
      const fullClearRejected = await executeExternalThreadRollback({
        derived: noFork.thread,
        rollback: { threadId: noFork.thread.id, numTurns: 1 },
        rewindBeforeTurnId: hostTurnIdSchema.parse("t-0"),
        adapters: noFork.adapters,
        repository: noFork.repository,
        runtime: noFork.runtime,
      });
      expect(fullClearRejected).toMatchObject({ ok: false, error: { code: -32076 } });
    } finally {
      await noFork.cleanup();
    }

    const sideChat = await setupExternalThread({
      turns: 3,
      fork: true,
      rollbackLastTurn: true,
      attachedToThreadId: "parent-thread",
      inheritedTurnCount: 2,
    });
    try {
      const inheritedBlocked = await executeExternalThreadRollback({
        derived: sideChat.thread,
        rollback: { threadId: sideChat.thread.id, numTurns: 1 },
        rewindBeforeTurnId: hostTurnIdSchema.parse("t-1"),
        adapters: sideChat.adapters,
        repository: sideChat.repository,
        runtime: sideChat.runtime,
      });
      expect(inheritedBlocked).toMatchObject({
        ok: false,
        error: { message: expect.stringContaining("inherited") },
      });
    } finally {
      await sideChat.cleanup();
    }
  });

  it("materializes a ready 0-turn session via fork + rollbackLastTurn when create returns a lazy nativeRef", async () => {
    const ctx = await setupExternalThread({ turns: 2, fork: true, rollbackLastTurn: true });
    try {
      const openKinds: string[] = [];
      const originalOpen = ctx.adapter.open.bind(ctx.adapter);
      vi.spyOn(ctx.adapter, "open").mockImplementation(async (openInput) => {
        openKinds.push(openInput.kind);
        if (openInput.kind === "create") {
          const lazy = new FakeHarnessSession(
            harnessId,
            ctx.adapter.catalog,
            undefined,
            undefined,
            { turns: [] },
            true,
            "/synthetic",
            true,
            undefined,
            null,
            undefined,
            undefined,
            true,
          );
          Object.defineProperty(lazy, "initialState", {
            value: { ...lazy.initialState, nativeRef: undefined },
          });
          return { ok: true, value: lazy };
        }
        if (openInput.kind === "fork") {
          expect(openInput).not.toHaveProperty("model");
          expect(openInput).not.toHaveProperty("thinkingOptionId");
          expect(openInput).not.toHaveProperty("permissionModeId");
          const forkRef = nativeSessionRefSchema.parse({
            harnessId,
            nativeSessionId: "ext-session-fork-1",
            formatVersion: 1,
          });
          return {
            ok: true,
            value: new FakeHarnessSession(
              harnessId,
              ctx.adapter.catalog,
              undefined,
              forkRef,
              makeSnapshot(forkRef.nativeSessionId, 1),
              true,
              "/synthetic",
              true,
              undefined,
              null,
              undefined,
              undefined,
              true,
            ),
          };
        }
        if (openInput.kind === "rollbackLastTurn") {
          const zeroRef = nativeSessionRefSchema.parse({
            harnessId,
            nativeSessionId: "ext-session-zero",
            formatVersion: 1,
          });
          return {
            ok: true,
            value: new FakeHarnessSession(
              harnessId,
              ctx.adapter.catalog,
              undefined,
              zeroRef,
              makeSnapshot(zeroRef.nativeSessionId, 0),
              true,
              "/synthetic",
              true,
              undefined,
              null,
              undefined,
              undefined,
              true,
            ),
          };
        }
        return originalOpen(openInput);
      });

      const res = await executeExternalThreadRollback({
        derived: ctx.thread,
        rollback: { threadId: ctx.thread.id, numTurns: 1 },
        rewindBeforeTurnId: hostTurnIdSchema.parse("t-0"),
        adapters: ctx.adapters,
        repository: ctx.repository,
        runtime: ctx.runtime,
      });
      expect(res.ok).toBe(true);
      expect(openKinds).toEqual(["create", "fork", "rollbackLastTurn"]);
      const stored = await ctx.repository.find(ctx.thread.id);
      expect(stored?.state).toBe("ready");
      expect(stored?.nativeSessionRef?.nativeSessionId).toBeTruthy();
      expect(stored?.nativeSessionRef?.nativeSessionId).not.toBe("ext-session-orig");
      expect(stored?.turnMappings).toEqual([]);
    } finally {
      await ctx.cleanup();
    }
  });

  it("prunes trailing unmapped failed Turns on revert and rewind without calling the Harness Adapter, while keeping thread/rollback fail-closed", async () => {
    const ctx = await setupExternalThread({ turns: 2, fork: true, rollbackLastTurn: true });
    try {
      const failedA = hostTurnIdSchema.parse("failed-a");
      const failedB = hostTurnIdSchema.parse("failed-b");
      await ctx.store.saveFailedTurn(ctx.thread.id, {
        hostTurnId: failedA,
        afterTurnId: hostTurnIdSchema.parse("t-1"),
        error: "executionFailed",
      });
      ctx.thread.record = await ctx.store.saveFailedTurn(ctx.thread.id, {
        hostTurnId: failedB,
        afterTurnId: hostTurnIdSchema.parse("t-1"),
        error: "executionFailed",
      });
      const openSpy = vi.spyOn(ctx.adapter, "open");

      // Desktop thread/rollback without an explicit target still rejects unmapped tails.
      const nativeRollback = await executeExternalThreadRollback({
        derived: ctx.thread,
        rollback: { threadId: ctx.thread.id, numTurns: 1 },
        adapters: ctx.adapters,
        repository: ctx.repository,
        runtime: ctx.runtime,
      });
      expect(nativeRollback).toMatchObject({
        ok: false,
        error: { code: -32080, message: "The last Turn has no Native history to roll back" },
      });

      // Stale revert boundary targeting t-1 while failedB is displayed last fails closed.
      const staleRevert = await executeExternalThreadRollback({
        derived: ctx.thread,
        rollback: { threadId: ctx.thread.id, numTurns: 1 },
        expectedLastTurnId: hostTurnIdSchema.parse("t-1"),
        adapters: ctx.adapters,
        repository: ctx.repository,
        runtime: ctx.runtime,
      });
      expect(staleRevert).toMatchObject({
        ok: false,
        error: { code: -32080, message: "External Revert boundary is unavailable" },
      });

      // Web Edit (thread/revert) on trailing failedB removes only failedB in Host state.
      const reverted = await executeExternalThreadRollback({
        derived: ctx.thread,
        rollback: { threadId: ctx.thread.id, numTurns: 1 },
        expectedLastTurnId: failedB,
        adapters: ctx.adapters,
        repository: ctx.repository,
        runtime: ctx.runtime,
      });
      expect(reverted.ok).toBe(true);
      expect(openSpy).not.toHaveBeenCalled();
      expect(
        (await ctx.store.getThread(ctx.thread.id))?.failedTurns?.map((f) => f.hostTurnId),
      ).toEqual([failedA]);
      expect(ctx.thread.turns.map((t) => t.id)).toEqual(["t-0", "t-1", failedA]);

      // Web Rewind (codexhost/thread/rewind) on failedA removes failedA without native rollback.
      const rewound = await executeExternalThreadRollback({
        derived: ctx.thread,
        rollback: { threadId: ctx.thread.id, numTurns: 1 },
        rewindBeforeTurnId: failedA,
        adapters: ctx.adapters,
        repository: ctx.repository,
        runtime: ctx.runtime,
      });
      expect(rewound.ok).toBe(true);
      expect(openSpy).not.toHaveBeenCalled();
      const persisted = await ctx.store.getThread(ctx.thread.id);
      expect(persisted?.failedTurns).toBeUndefined();
      expect(persisted?.turnMappings.map((m) => m.hostTurnId)).toEqual(["t-0", "t-1"]);
      expect(ctx.thread.turns.map((t) => t.id)).toEqual(["t-0", "t-1"]);
    } finally {
      await ctx.cleanup();
    }
  });

  it("does not admit overlapping rewinds while deleting a failed Turn, and drops its preview", async () => {
    const ctx = await setupExternalThread({ turns: 0 });
    try {
      const failed = hostTurnIdSchema.parse("failed-only");
      ctx.thread.record = await ctx.store.saveFailedTurn(ctx.thread.id, {
        hostTurnId: failed,
        error: "executionFailed",
      });
      ctx.thread.retainedPreview = "removed prompt";
      const entered = Promise.withResolvers<void>();
      const resume = Promise.withResolvers<void>();
      const remove = ctx.store.removeFailedTurns.bind(ctx.store);
      vi.spyOn(ctx.store, "removeFailedTurns").mockImplementationOnce(async (args) => {
        entered.resolve();
        await resume.promise;
        return remove(args);
      });
      const rewind = () =>
        executeExternalThreadRollback({
          derived: ctx.thread,
          rollback: { threadId: ctx.thread.id, numTurns: 1 },
          rewindBeforeTurnId: failed,
          adapters: ctx.adapters,
          repository: ctx.repository,
          runtime: ctx.runtime,
        });
      const first = rewind();
      await entered.promise;
      const second = rewind();
      resume.resolve();
      expect(await first).toMatchObject({ ok: true, thread: { turns: [] } });
      expect(await second).toMatchObject({ ok: false, error: { code: -32072 } });
      expect((await ctx.store.getThread(ctx.thread.id))?.failedTurns).toBeUndefined();
      expect(activePreviewFields(ctx.thread)).not.toHaveProperty("preview");
    } finally {
      await ctx.cleanup();
    }
  });

  it("refuses to replace Native history when a retained Turn still awaits its identity", async () => {
    const ctx = await setupExternalThread({ turns: 2 });
    try {
      const failed = hostTurnIdSchema.parse("failed-mid");
      const pending = hostTurnIdSchema.parse("retained-pending");
      ctx.thread.record = await ctx.store.saveFailedTurn(ctx.thread.id, {
        hostTurnId: failed,
        afterTurnId: hostTurnIdSchema.parse("t-0"),
        error: "executionFailed",
      });
      ctx.thread.pendingIdentityTurns.push({
        hostTurnId: pending,
        submissionId: "not-yet-in-native-history",
        turn: { id: pending, status: "completed", items: [] },
      });
      const result = await executeExternalThreadRollback({
        derived: ctx.thread,
        rollback: { threadId: ctx.thread.id, numTurns: 1 },
        rewindBeforeTurnId: failed,
        adapters: ctx.adapters,
        repository: ctx.repository,
        runtime: ctx.runtime,
      });
      expect(result).toMatchObject({
        ok: false,
        error: { code: -32080, message: expect.stringContaining("identity") },
      });
      expect(ctx.thread.turns.map((turn) => turn.id)).toContain(pending);
      expect((await ctx.store.getThread(ctx.thread.id))?.failedTurns?.[0]?.hostTurnId).toBe(failed);
    } finally {
      await ctx.cleanup();
    }
  });

  it("rewinds an unmapped failed Turn followed by a later mapped Turn and rejects unconfirmed failedTurnSubmissions", async () => {
    const ctx = await setupExternalThread({ turns: 2, fork: true, rollbackLastTurn: true });
    try {
      const failedMid = hostTurnIdSchema.parse("failed-mid");
      ctx.thread.record = await ctx.store.saveFailedTurn(
        ctx.thread.id,
        {
          hostTurnId: failedMid,
          afterTurnId: hostTurnIdSchema.parse("t-0"),
          error: "executionFailed",
        },
        "pending-sub",
      );
      // Pending submissionId could still materialize in native history: refuse Host-only/rewind prune.
      const pendingBlocked = await executeExternalThreadRollback({
        derived: ctx.thread,
        rollback: { threadId: ctx.thread.id, numTurns: 1 },
        rewindBeforeTurnId: failedMid,
        adapters: ctx.adapters,
        repository: ctx.repository,
        runtime: ctx.runtime,
      });
      expect(pendingBlocked).toMatchObject({
        ok: false,
        error: {
          code: -32080,
          message: "External rollback includes a Turn without a confirmed Native identity",
        },
      });
    } finally {
      await ctx.cleanup();
    }

    const ctx2 = await setupExternalThread({ turns: 2, fork: true, rollbackLastTurn: true });
    try {
      const failedMid = hostTurnIdSchema.parse("failed-mid");
      ctx2.thread.record = await ctx2.store.saveFailedTurn(ctx2.thread.id, {
        hostTurnId: failedMid,
        afterTurnId: hostTurnIdSchema.parse("t-0"),
        error: "executionFailed",
      });
      const candidateRef = nativeSessionRefSchema.parse({
        harnessId,
        nativeSessionId: "ext-session-after-mid",
        formatVersion: 1,
      });
      const candidate = new FakeHarnessSession(
        harnessId,
        ctx2.adapter.catalog,
        undefined,
        candidateRef,
        makeSnapshot(candidateRef.nativeSessionId, 1),
      );
      const openSpy = vi.spyOn(ctx2.adapter, "open").mockResolvedValueOnce({
        ok: true,
        value: candidate,
      });

      // Displayed order: [t-0, failed-mid, t-1]. Rewinding to failed-mid drops both t-1 and failed-mid.
      const result = await executeExternalThreadRollback({
        derived: ctx2.thread,
        rollback: { threadId: ctx2.thread.id, numTurns: 1 },
        rewindBeforeTurnId: failedMid,
        adapters: ctx2.adapters,
        repository: ctx2.repository,
        runtime: ctx2.runtime,
      });
      expect(result.ok).toBe(true);
      expect(openSpy).toHaveBeenCalledWith(expect.objectContaining({ kind: "rollbackLastTurn" }));
      const persisted = await ctx2.store.getThread(ctx2.thread.id);
      expect(persisted?.turnMappings.map((m) => m.hostTurnId)).toEqual(["t-0"]);
      expect(persisted?.failedTurns).toBeUndefined();
      expect(ctx2.runtime.get(ctx2.thread.id)?.turns.map((t) => t.id)).toEqual(["t-0"]);
    } finally {
      await ctx2.cleanup();
    }
  });
});

describe("codexhost/thread/rewind — Official Codex NativeClientChannel", () => {
  it("delegates single-turn and multi-turn paginated rewind to thread/revert, falling back to thread/rollback on -32601", async () => {
    const calls: Array<{ method: string; params: JsonObject }> = [];
    let failRevertWithMethodNotFound = false;
    const events = new ClientChannelEvents();
    const changed = vi.spyOn(events, "changed");
    const channel = new NativeClientChannel({
      events,
      respond: async () => {},
      async request(method, params): Promise<NativeClientReply> {
        calls.push({ method, params });
        if (method === "thread/resume") {
          return { result: { thread: { id: "official", cwd: "/ws" } } };
        }
        if (method === "thread/read") {
          return {
            result: { thread: { id: "official", cwd: "/ws", status: { type: "idle" } } },
          };
        }
        if (method === "thread/queue/list") {
          return { result: { data: [], nextCursor: null } };
        }
        if (method === "thread/turns/list") {
          if (!params.cursor) {
            return {
              result: {
                data: [
                  { id: "turn-4", status: "completed", items: [] },
                  { id: "turn-3", status: "completed", items: [] },
                ],
                nextCursor: "cursor-page-2",
              },
            };
          }
          return {
            result: {
              data: [
                { id: "turn-2", status: "completed", items: [] },
                { id: "turn-1", status: "completed", items: [] },
              ],
              nextCursor: null,
            },
          };
        }
        if (method === "thread/revert") {
          if (failRevertWithMethodNotFound) {
            return { error: { code: -32601, message: "unknown variant thread/revert" } };
          }
          return { result: { thread: { id: "official", turns: [] } } };
        }
        if (method === "thread/rollback") {
          return { result: { thread: { id: "official", turns: [] } } };
        }
        return { result: {} };
      },
    });

    const single = await channel.request("codexhost/thread/rewind", {
      threadId: "official",
      beforeTurnId: "turn-4",
    });
    expect("result" in single).toBe(true);
    expect(calls).toContainEqual({
      method: "thread/revert",
      params: { threadId: "official", beforeTurnId: "turn-4" },
    });
    expect(changed).toHaveBeenCalledWith("official", "thread/reverted");

    calls.length = 0;
    changed.mockClear();

    const multi = await channel.request("codexhost/thread/rewind", {
      threadId: "official",
      beforeTurnId: "turn-2",
    });
    expect("result" in multi).toBe(true);
    expect(calls).toContainEqual({
      method: "thread/revert",
      params: { threadId: "official", beforeTurnId: "turn-2" },
    });
    expect(calls.some((c) => c.method === "thread/rollback")).toBe(false);
    expect(changed).toHaveBeenCalledWith("official", "thread/reverted");

    calls.length = 0;
    changed.mockClear();
    failRevertWithMethodNotFound = true;

    const legacySingle = await channel.request("codexhost/thread/rewind", {
      threadId: "official",
      beforeTurnId: "turn-4",
    });
    expect("result" in legacySingle).toBe(true);
    expect(calls).toContainEqual({
      method: "thread/rollback",
      params: { threadId: "official", numTurns: 1 },
    });

    calls.length = 0;
    changed.mockClear();

    const legacyMulti = await channel.request("codexhost/thread/rewind", {
      threadId: "official",
      beforeTurnId: "turn-2",
    });
    expect("result" in legacyMulti).toBe(true);
    expect(calls).toContainEqual({
      method: "thread/rollback",
      params: { threadId: "official", numTurns: 3 },
    });
    expect(changed).toHaveBeenCalledWith("official", "thread/reverted");
  });

  it("rewinds systemError only across a confirmed failed tail using an exact native boundary", async () => {
    const events = new ClientChannelEvents();
    const writes: JsonObject[] = [];
    const tail = { id: "last", status: "failed" };
    const target = { id: "first", status: "completed" };
    let rolloutPath = "C:\\codex\\archived_sessions\\rollout.jsonl";
    let changed: "reading" | "sending" | undefined;
    let legacy = false;
    const channel = new NativeClientChannel({
      events,
      respond: async () => {},
      async request(method, params, beforeSend): Promise<NativeClientReply> {
        if (method === "thread/resume") return { result: { thread: { id: "official" } } };
        if (method === "thread/read")
          return {
            result: {
              thread: {
                id: "official",
                path: rolloutPath,
                status: { type: "systemError" },
                historyMode: "paginated",
                canAcceptDirectInput: true,
                ephemeral: false,
              },
            },
          };
        if (method === "thread/queue/list") return { result: { data: [], nextCursor: null } };
        if (method === "thread/turns/list") {
          if (changed === "reading") events.changed("official", "turn/started");
          return { result: { data: [tail, target], nextCursor: null } };
        }
        if (method !== "thread/revert") throw new Error(`Unexpected request: ${method}`);
        if (changed === "sending") events.changed("official", "thread/queue/changed");
        beforeSend?.();
        writes.push(params);
        if (legacy) return { error: { code: -32601, message: "unknown variant thread/revert" } };
        return { result: { thread: { id: "official" } } };
      },
    });
    const rewind = () =>
      channel.request("codexhost/thread/rewind", {
        threadId: "official",
        beforeTurnId: "first",
        expectedLastTurnId: "last",
      });

    // Native reads can report an archived rollout without an archived flag.
    expect(await rewind()).toMatchObject({ error: { code: -32081 } });
    rolloutPath = "C:\\codex\\sessions\\rollout.jsonl";
    tail.status = "completed";
    expect(await rewind()).toMatchObject({ error: { code: -32081 } });
    tail.status = "failed";
    tail.id = "new-failure";
    expect(await rewind()).toMatchObject({ error: { code: -32081 } });
    tail.id = "last";
    target.status = "running";
    expect(await rewind()).toMatchObject({ error: { code: -32081 } });
    target.status = "completed";
    changed = "reading";
    expect(await rewind()).toMatchObject({ error: { code: -32081 } });
    changed = "sending";
    expect(await rewind()).toMatchObject({ error: { code: -32081 } });
    expect(writes).toEqual([]);

    changed = undefined;
    legacy = true;
    expect(await rewind()).toMatchObject({ error: { code: -32601 } });
    legacy = false;
    expect(await rewind()).toMatchObject({ result: { thread: { id: "official" } } });
    expect(writes).toEqual(Array(2).fill({ threadId: "official", beforeTurnId: "first" }));
  });

  it("rejects active, queued, and unknown-boundary rewinds on official Codex", async () => {
    let statusType: "idle" | "active" = "active";
    let queuedCount = 0;
    const channel = new NativeClientChannel({
      events: new ClientChannelEvents(),
      respond: async () => {},
      async request(method): Promise<NativeClientReply> {
        if (method === "thread/resume") {
          return { result: { thread: { id: "official", cwd: "/ws" } } };
        }
        if (method === "thread/read") {
          return {
            result: { thread: { id: "official", cwd: "/ws", status: { type: statusType } } },
          };
        }
        if (method === "thread/queue/list") {
          return { result: { data: queuedCount > 0 ? [{}] : [], nextCursor: null } };
        }
        if (method === "thread/turns/list") {
          return {
            result: { data: [{ id: "turn-1", status: "completed", items: [] }], nextCursor: null },
          };
        }
        return { result: {} };
      },
    });

    expect(
      await channel.request("codexhost/thread/rewind", {
        threadId: "official",
        beforeTurnId: "turn-1",
      }),
    ).toMatchObject({ error: { code: -32081 } });

    statusType = "idle";
    queuedCount = 1;
    expect(
      await channel.request("codexhost/thread/rewind", {
        threadId: "official",
        beforeTurnId: "turn-1",
      }),
    ).toMatchObject({ error: { code: -32081 } });

    queuedCount = 0;
    expect(
      await channel.request("codexhost/thread/rewind", {
        threadId: "official",
        beforeTurnId: "non-existent",
      }),
    ).toMatchObject({ error: { code: -32081 } });
  });
});
