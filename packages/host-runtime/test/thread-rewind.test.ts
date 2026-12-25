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

  it("drops trailing confirmed-unmapped failed turns locally for rewind, revert, and rollback without touching the adapter", async () => {
    const ctx = await setupExternalThread({ turns: 2, fork: true, rollbackLastTurn: true });
    try {
      const openSpy = vi.spyOn(ctx.adapter, "open");
      const failedId1 = hostTurnIdSchema.parse("t-failed-1");
      const failedId2 = hostTurnIdSchema.parse("t-failed-2");
      const makeFailedEvent = (turnId: typeof failedId1) => ({
        type: "turn.completed" as const,
        turnId,
        outcome: {
          status: "failed" as const,
          error: {
            code: "unavailable" as const,
            message: "Upstream unavailable",
            retryable: true,
          },
        },
      });
      const makeFailedTurn = (turnId: typeof failedId1): JsonObject => ({
        id: turnId,
        status: "failed",
        items: [{ type: "userMessage", content: [{ type: "text", text: "retry me" }] }],
      });

      // Retain two trailing unmapped failed turns; mark prior mapped turn steered.
      await ctx.runtime.retainFailedTurn(
        ctx.thread,
        makeFailedEvent(failedId1),
        makeFailedTurn(failedId1),
      );
      await ctx.runtime.retainFailedTurn(
        ctx.thread,
        makeFailedEvent(failedId2),
        makeFailedTurn(failedId2),
      );
      ctx.thread.steeredTurnIds.add(hostTurnIdSchema.parse("t-1"));
      ctx.thread.projectedTerminalTurnId = failedId2;
      expect(await ctx.runtime.refresh(ctx.thread)).toBeNull();
      expect(ctx.thread.turns.map((turn) => turn.id)).toEqual(["t-0", "t-1", failedId1, failedId2]);

      // thread/revert targeting a non-final failed turn must reject.
      const nonFinalRevert = await executeExternalThreadRollback({
        derived: ctx.thread,
        rollback: { threadId: ctx.thread.id, numTurns: 1 },
        expectedLastTurnId: failedId1,
        adapters: ctx.adapters,
        repository: ctx.repository,
        runtime: ctx.runtime,
      });
      expect(nonFinalRevert).toMatchObject({ ok: false, error: { code: -32080 } });

      // thread/revert on the final unmapped failed turn works even if earlier mapped turn was steered.
      const reverted = await executeExternalThreadRollback({
        derived: ctx.thread,
        rollback: { threadId: ctx.thread.id, numTurns: 1 },
        expectedLastTurnId: failedId2,
        adapters: ctx.adapters,
        repository: ctx.repository,
        runtime: ctx.runtime,
      });
      expect(reverted.ok).toBe(true);
      if (reverted.ok) {
        expect((reverted.thread.turns as JsonObject[]).map((turn) => turn.id)).toEqual([
          "t-0",
          "t-1",
          failedId1,
        ]);
      }

      // Add a second failed turn back and verify rewind from t-failed-1 removes both locally.
      await ctx.runtime.retainFailedTurn(
        ctx.thread,
        makeFailedEvent(failedId2),
        makeFailedTurn(failedId2),
      );
      expect(await ctx.runtime.refresh(ctx.thread)).toBeNull();
      const rewound = await executeExternalThreadRollback({
        derived: ctx.thread,
        rollback: { threadId: ctx.thread.id, numTurns: 1 },
        rewindBeforeTurnId: failedId1,
        adapters: ctx.adapters,
        repository: ctx.repository,
        runtime: ctx.runtime,
      });
      expect(rewound.ok).toBe(true);
      if (rewound.ok) {
        expect((rewound.thread.turns as JsonObject[]).map((turn) => turn.id)).toEqual([
          "t-0",
          "t-1",
        ]);
      }
      expect(openSpy).not.toHaveBeenCalled();
      expect((await ctx.store.getThread(ctx.thread.id))?.failedTurns).toBeUndefined();
      expect(ctx.runtime.failedTurns(ctx.thread.record)).toEqual([]);
      expect(await ctx.runtime.refresh(ctx.thread)).toBeNull();
      expect(ctx.thread.turns.map((turn) => turn.id)).toEqual(["t-0", "t-1"]);

      // Direct thread/rollback (numTurns: 1) also removes a trailing live-only unmapped failed turn.
      const saveSpy = vi
        .spyOn(ctx.repository, "saveFailedTurn")
        .mockRejectedValueOnce(new Error("disk full"));
      const liveOnlyId = hostTurnIdSchema.parse("t-live-only");
      await ctx.runtime.retainFailedTurn(
        ctx.thread,
        makeFailedEvent(liveOnlyId),
        makeFailedTurn(liveOnlyId),
      );
      saveSpy.mockRestore();
      expect(await ctx.runtime.refresh(ctx.thread)).toBeNull();
      expect(ctx.thread.turns.map((turn) => turn.id)).toEqual(["t-0", "t-1", liveOnlyId]);
      const rolled = await executeExternalThreadRollback({
        derived: ctx.thread,
        rollback: { threadId: ctx.thread.id, numTurns: 1 },
        adapters: ctx.adapters,
        repository: ctx.repository,
        runtime: ctx.runtime,
      });
      expect(rolled.ok).toBe(true);
      expect(openSpy).not.toHaveBeenCalled();
      expect(ctx.runtime.failedTurns(ctx.thread.record)).toEqual([]);
      expect(ctx.thread.turns.map((turn) => turn.id)).toEqual(["t-0", "t-1"]);
    } finally {
      await ctx.cleanup();
    }
  });

  it("refuses host-only removal when a failed turn has nativeRef, submissionId, pendingIdentity, or follows mapped history", async () => {
    const ctx = await setupExternalThread({ turns: 2, fork: true, rollbackLastTurn: true });
    try {
      const openSpy = vi.spyOn(ctx.adapter, "open");
      const withRefId = hostTurnIdSchema.parse("t-fail-ref");
      await ctx.runtime.retainFailedTurn(
        ctx.thread,
        {
          type: "turn.completed",
          turnId: withRefId,
          nativeTurnRef: nativeTurnRefSchema.parse({
            harnessId,
            nativeSessionId: "ext-session-orig",
            nativeTurnKey: "turn-9",
            formatVersion: 1,
          }),
          outcome: {
            status: "failed",
            error: { code: "nativeFailure", message: "boom", retryable: false },
          },
        },
        { id: withRefId, status: "failed", items: [] },
      );
      expect(await ctx.runtime.refresh(ctx.thread)).toBeNull();
      expect(
        await executeExternalThreadRollback({
          derived: ctx.thread,
          rollback: { threadId: ctx.thread.id, numTurns: 1 },
          rewindBeforeTurnId: withRefId,
          adapters: ctx.adapters,
          repository: ctx.repository,
          runtime: ctx.runtime,
        }),
      ).toMatchObject({ ok: false, error: { code: -32080 } });
      expect(openSpy).not.toHaveBeenCalled();

      // Replace with submissionId failure (no nativeTurnRef).
      const ctxSub = await setupExternalThread({ turns: 1, fork: true, rollbackLastTurn: true });
      try {
        const subId = hostTurnIdSchema.parse("t-fail-sub");
        await ctxSub.runtime.retainFailedTurn(
          ctxSub.thread,
          {
            type: "turn.completed",
            turnId: subId,
            identityPending: { submissionId: "sub-pending-1" },
            outcome: {
              status: "failed",
              error: { code: "nativeFailure", message: "boom", retryable: false },
            },
          },
          { id: subId, status: "failed", items: [] },
        );
        expect(await ctxSub.runtime.refresh(ctxSub.thread)).toBeNull();
        expect(
          await executeExternalThreadRollback({
            derived: ctxSub.thread,
            rollback: { threadId: ctxSub.thread.id, numTurns: 1 },
            expectedLastTurnId: subId,
            adapters: ctxSub.adapters,
            repository: ctxSub.repository,
            runtime: ctxSub.runtime,
          }),
        ).toMatchObject({ ok: false, error: { code: -32080 } });
        expect(
          await executeExternalThreadRollback({
            derived: ctxSub.thread,
            rollback: { threadId: ctxSub.thread.id, numTurns: 1 },
            rewindBeforeTurnId: subId,
            adapters: ctxSub.adapters,
            repository: ctxSub.repository,
            runtime: ctxSub.runtime,
          }),
        ).toMatchObject({ ok: false, error: { code: -32080 } });
      } finally {
        await ctxSub.cleanup();
      }

      // Non-trailing unmapped failed turn (inserted before mapped t-1) must fail closed.
      const ctxMid = await setupExternalThread({ turns: 2, fork: true, rollbackLastTurn: true });
      try {
        const midId = hostTurnIdSchema.parse("t-fail-mid");
        ctxMid.thread.record = await ctxMid.store.saveFailedTurn(ctxMid.thread.id, {
          hostTurnId: midId,
          afterTurnId: hostTurnIdSchema.parse("t-0"),
          error: "executionFailed",
        });
        expect(await ctxMid.runtime.refresh(ctxMid.thread)).toBeNull();
        expect(ctxMid.thread.turns.map((turn) => turn.id)).toEqual(["t-0", midId, "t-1"]);
        expect(
          await executeExternalThreadRollback({
            derived: ctxMid.thread,
            rollback: { threadId: ctxMid.thread.id, numTurns: 1 },
            rewindBeforeTurnId: midId,
            adapters: ctxMid.adapters,
            repository: ctxMid.repository,
            runtime: ctxMid.runtime,
          }),
        ).toMatchObject({ ok: false, error: { code: -32080 } });
      } finally {
        await ctxMid.cleanup();
      }

      // A trailing unmapped failed turn listed in pendingIdentityTurns must fail closed.
      const ctxPending = await setupExternalThread({
        turns: 1,
        fork: true,
        rollbackLastTurn: true,
      });
      try {
        const pendingId = hostTurnIdSchema.parse("t-fail-pending");
        await ctxPending.runtime.retainFailedTurn(
          ctxPending.thread,
          {
            type: "turn.completed",
            turnId: pendingId,
            outcome: {
              status: "failed",
              error: { code: "unavailable", message: "boom", retryable: true },
            },
          },
          { id: pendingId, status: "failed", items: [] },
        );
        ctxPending.thread.pendingIdentityTurns.push({
          hostTurnId: pendingId,
          afterHostTurnId: hostTurnIdSchema.parse("t-0"),
        });
        expect(await ctxPending.runtime.refresh(ctxPending.thread)).toBeNull();
        expect(
          await executeExternalThreadRollback({
            derived: ctxPending.thread,
            rollback: { threadId: ctxPending.thread.id, numTurns: 1 },
            rewindBeforeTurnId: pendingId,
            adapters: ctxPending.adapters,
            repository: ctxPending.repository,
            runtime: ctxPending.runtime,
          }),
        ).toMatchObject({ ok: false, error: { code: -32080 } });
      } finally {
        await ctxPending.cleanup();
      }
    } finally {
      await ctx.cleanup();
    }
  });

  it("removes a first-turn unmapped failure on a creating thread without a native session and clears retainedPreview", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "codexhost-rewind-creating-"));
    try {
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
      const threadId = hostThreadIdSchema.parse("creating-thread");
      const record = await store.createProvisional({
        hostThreadId: threadId,
        createRequestId: "create-0",
        harnessId,
        cwd: "/synthetic",
        transportModelId: "codexhost/pi-native",
        ephemeral: false,
        historyMode: "paginated",
      });
      const session = new FakeHarnessSession(
        harnessId,
        adapter.catalog,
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
      runtime.register({
        record,
        session,
        sessionId: threadId,
        thread: { id: threadId },
        turns: [],
      });
      const resolved = await runtime.resolve(threadId);
      if (resolved.kind !== "external") throw new Error("Expected external thread");
      const firstFail = hostTurnIdSchema.parse("t-0-fail");
      resolved.thread.retainedPreview = "first prompt";
      await runtime.retainFailedTurn(
        resolved.thread,
        {
          type: "turn.completed",
          turnId: firstFail,
          outcome: {
            status: "failed",
            error: { code: "unavailable", message: "no proxy", retryable: true },
          },
        },
        {
          id: firstFail,
          status: "failed",
          items: [{ type: "userMessage", content: [{ type: "text", text: "first prompt" }] }],
        },
      );
      resolved.thread.turns = [
        {
          id: firstFail,
          status: "failed",
          items: [{ type: "userMessage", content: [{ type: "text", text: "first prompt" }] }],
        },
      ];
      resolved.thread.projectedTerminalTurnId = firstFail;

      const res = await executeExternalThreadRollback({
        derived: resolved.thread,
        rollback: { threadId, numTurns: 1 },
        rewindBeforeTurnId: firstFail,
        adapters,
        repository,
        runtime,
      });
      expect(res.ok).toBe(true);
      if (res.ok) expect(res.thread.turns).toEqual([]);
      expect(resolved.thread.retainedPreview).toBeUndefined();
      expect((await store.getThread(threadId))?.failedTurns).toBeUndefined();
    } finally {
      await rm(directory, { recursive: true, force: true });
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
