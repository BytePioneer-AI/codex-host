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
