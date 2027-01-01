import { randomUUID } from "node:crypto";

import {
  HarnessOutputChannel,
  type HarnessAdapter,
  type HarnessError,
  type HarnessInspection,
  type HarnessOutput,
  type HarnessResult,
  type HarnessSession,
  type HarnessSessionCapabilities,
  type HostCommand,
  type HostThreadSnapshot,
  type OpenSessionInput,
} from "@codexhost/harness-adapter";
import { MappingStore, type StoredThreadRecordV1 } from "@codexhost/mapping-store";
import {
  encodeHarnessPluginRoute,
  harnessIdSchema,
  hostThreadIdSchema,
  hostTurnIdSchema,
  type HarnessId,
  type HostTurnId,
  type NativeSessionRef,
} from "@codexhost/shared-contracts";
import { afterEach, describe, expect, it, vi } from "vitest";

import { DesktopRequestQueue } from "../src/desktop-request-queue.js";
import { ExternalThreadRepository } from "../src/external-thread-repository.js";
import { ExternalThreadRuntime } from "../src/external-thread-runtime.js";
import { LIVE_ONLY_SESSION_UNRECOVERABLE_ERROR } from "../src/external-thread-live-only.js";
import {
  closeFixture,
  createFixture,
  requestId,
  startExternalThread,
  stopFixture,
  turnEvent,
  writeRequest,
} from "./app-server-host-fixture.js";

const LIVE_ONLY_HARNESS_ID = harnessIdSchema.parse("generic-acp-live");

const LIVE_ONLY_CATALOG = {
  models: [{ ref: { id: "acp-default" }, label: "ACP Default" }],
  defaultModel: { id: "acp-default" },
  thinkingOptions: [],
};

function makeCapabilities(liveOnly: boolean): HarnessSessionCapabilities {
  return {
    configuration: {
      selectModel: false,
      selectThinkingOption: false,
      selectPermissionMode: false,
      permissionModeScope: "live",
    },
    history: {
      fork: false,
      forkAcrossCwd: false,
      rollbackLastTurn: false,
      ...(liveOnly ? { liveOnly: true } : {}),
    },
  };
}

class InMemoryLiveOnlySession implements HarnessSession {
  readonly capabilities: HarnessSessionCapabilities;
  readonly initialState;
  readonly initialUsage = null;
  readonly outputs: AsyncIterable<HarnessOutput>;
  readonly #channel = new HarnessOutputChannel<HarnessOutput>();
  readonly closeSpy = vi.fn<() => Promise<void>>(async () => {
    this.#closed = true;
    this.#channel.end();
  });
  readonly readSnapshotSpy = vi.fn<() => Promise<HarnessResult<HostThreadSnapshot>>>(async () => ({
    ok: false,
    error: {
      code: "unsupported",
      message: "Live-only session does not support snapshot reads",
      retryable: false,
    },
  }));
  #closed = false;
  #activeTurnId: HostTurnId | null = null;
  #turnCounter = 0;

  constructor(
    readonly harnessId: HarnessId,
    nativeSessionId: string,
    liveOnly: boolean,
  ) {
    this.capabilities = makeCapabilities(liveOnly);
    this.initialState = {
      nativeRef: {
        harnessId,
        nativeSessionId,
        formatVersion: 1 as const,
      },
      effectiveModel: { id: "acp-default" },
    };
    this.outputs = this.#channel.outputs;
  }

  async readSnapshot(): Promise<HarnessResult<HostThreadSnapshot>> {
    return this.readSnapshotSpy();
  }

  async execute(command: HostCommand): Promise<HarnessResult<never>> {
    if (this.#closed) {
      return {
        ok: false,
        error: { code: "invalidState", message: "Session closed", retryable: false },
      };
    }
    if (command.type === "turn.start") {
      this.#activeTurnId = command.turnId;
      this.#turnCounter += 1;
      const itemId = `item-${this.#turnCounter}` as HostTurnId;
      const promptText = command.input.map((part) => part.text).join("\n");
      const replyText = `reply:${promptText}`;
      queueMicrotask(() => {
        this.#channel.emit({
          kind: "event",
          event: { type: "turn.started", turnId: command.turnId },
        });
        this.#channel.emit({
          kind: "event",
          event: {
            type: "item.started",
            turnId: command.turnId,
            item: { type: "agentMessage", itemId, text: "" },
          },
        });
        this.#channel.emit({
          kind: "event",
          event: {
            type: "item.updated",
            turnId: command.turnId,
            itemId,
            update: { type: "text.append", text: replyText },
          },
        });
        this.#channel.emit({
          kind: "event",
          event: {
            type: "item.completed",
            turnId: command.turnId,
            snapshot: {
              item: { type: "agentMessage", itemId, text: replyText },
              outcome: { status: "succeeded" },
            },
          },
        });
      });
      return { ok: true, value: { accepted: true, turnId: command.turnId } as never };
    }
    return {
      ok: false,
      error: {
        code: "unsupported",
        message: `Unsupported command ${command.type}`,
        retryable: false,
      },
    };
  }

  completeActiveTurnWithoutNativeRef(): void {
    if (!this.#activeTurnId) throw new Error("No active Turn");
    const turnId = this.#activeTurnId;
    this.#activeTurnId = null;
    this.#channel.emit({
      kind: "event",
      event: {
        type: "turn.completed",
        turnId,
        outcome: { status: "succeeded" },
      },
    });
  }

  fault(
    error: HarnessError = {
      code: "processExited",
      message: "ACP subprocess crashed",
      retryable: false,
    },
  ): void {
    this.#closed = true;
    this.#channel.emit({
      kind: "event",
      event: { type: "session.faulted", error },
    });
    this.#channel.end();
  }

  async close(): Promise<void> {
    await this.closeSpy();
  }
}

class InMemoryLiveOnlyAdapter implements HarnessAdapter {
  readonly sessions: InMemoryLiveOnlySession[] = [];
  readonly openCalls: OpenSessionInput[] = [];
  readonly readSnapshotSpy = vi.fn<NonNullable<HarnessAdapter["readSnapshot"]>>(async () => ({
    ok: false,
    error: {
      code: "unsupported",
      message: "Live-only adapter has no cold snapshot",
      retryable: false,
    },
  }));
  #counter = 0;

  constructor(
    readonly harnessId: HarnessId,
    readonly liveOnly: boolean,
  ) {}

  async inspect(): Promise<HarnessInspection> {
    return {
      status: "ready",
      catalog: LIVE_ONLY_CATALOG,
      capabilities: makeCapabilities(this.liveOnly),
    };
  }

  async open(input: OpenSessionInput): Promise<HarnessResult<HarnessSession>> {
    this.openCalls.push(input);
    if (input.kind !== "create") {
      return {
        ok: false,
        error: {
          code: "sessionNotFound",
          message: `Cannot ${input.kind} live-only session`,
          retryable: false,
        },
      };
    }
    this.#counter += 1;
    const session = new InMemoryLiveOnlySession(
      this.harnessId,
      `acp-session-${this.#counter}`,
      this.liveOnly,
    );
    this.sessions.push(session);
    return { ok: true, value: session };
  }

  async readSnapshot(
    input: Parameters<NonNullable<HarnessAdapter["readSnapshot"]>>[0],
  ): Promise<HarnessResult<HostThreadSnapshot>> {
    return this.readSnapshotSpy(input);
  }

  async close(): Promise<void> {
    await Promise.all(this.sessions.map((session) => session.close()));
  }
}

async function startLiveOnlyThread(
  fixture: ReturnType<typeof createFixture>,
  harnessId: HarnessId,
  id = 1,
): Promise<string> {
  return startExternalThread(fixture, encodeHarnessPluginRoute({ harnessId }), id);
}

async function runLiveOnlyTurn(
  fixture: ReturnType<typeof createFixture>,
  session: InMemoryLiveOnlySession,
  threadId: string,
  text: string,
  id: number,
): Promise<{ turnId: string; completed: Record<string, unknown> }> {
  writeRequest(fixture.desktopInput, {
    id,
    method: "turn/start",
    params: { threadId, input: [{ type: "text", text }] },
  });
  const reply = await fixture.collector.waitFor((message) => requestId(message, id));
  const turnId = (reply.result as { turn?: { id?: string } } | undefined)?.turn?.id;
  if (!turnId) throw new Error(`Failed to start Turn: ${JSON.stringify(reply)}`);
  await fixture.collector.waitFor((message) => turnEvent(message, "turn/started", turnId));
  session.completeActiveTurnWithoutNativeRef();
  const completed = await fixture.collector.waitFor((message) =>
    turnEvent(message, "turn/completed", turnId),
  );
  return { turnId, completed };
}

describe("history.liveOnly runtime lifecycle", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("preserves two live turns in memory, skips turnMappings/pendingIdentityTurns, serves hot reads, and retains read-only turns after process exit", async () => {
    const adapter = new InMemoryLiveOnlyAdapter(LIVE_ONLY_HARNESS_ID, true);
    const alignSpy = vi.spyOn(ExternalThreadRepository.prototype, "alignSnapshot");
    const fixture = createFixture({
      additionalAdapters: new Map([[LIVE_ONLY_HARNESS_ID, adapter]]),
    });
    try {
      const threadId = await startLiveOnlyThread(fixture, LIVE_ONLY_HARNESS_ID, 1);
      const session = adapter.sessions[0]!;

      const first = await runLiveOnlyTurn(fixture, session, threadId, "first prompt", 2);
      expect(first.completed.params).toMatchObject({
        turn: { id: first.turnId, status: "completed" },
      });

      const second = await runLiveOnlyTurn(fixture, session, threadId, "second prompt", 3);
      expect(second.completed.params).toMatchObject({
        turn: { id: second.turnId, status: "completed" },
      });

      // Hot read via thread/read returns both turns without readSnapshot or alignSnapshot.
      writeRequest(fixture.desktopInput, {
        id: 4,
        method: "thread/read",
        params: { threadId, includeTurns: true },
      });
      const hotRead = await fixture.collector.waitFor((message) => requestId(message, 4));
      const hotTurns = (hotRead.result as { thread: { turns: Array<{ id: string }> } }).thread
        .turns;
      expect(hotTurns.map((turn) => turn.id)).toEqual([first.turnId, second.turnId]);

      // Hot reconnect via thread/resume and clientSnapshot also return both turns.
      writeRequest(fixture.desktopInput, {
        id: 5,
        method: "thread/resume",
        params: { threadId },
      });
      const hotResume = await fixture.collector.waitFor((message) => requestId(message, 5));
      expect(
        (hotResume.result as { thread: { turns: Array<{ id: string }> } }).thread.turns.map(
          (turn) => turn.id,
        ),
      ).toEqual([first.turnId, second.turnId]);

      const snapshot = await fixture.host.clientSnapshot(threadId);
      expect(snapshot.turnsPage.data.map((turn) => turn.id)).toEqual([second.turnId, first.turnId]);

      expect(session.readSnapshotSpy).not.toHaveBeenCalled();
      expect(adapter.readSnapshotSpy).not.toHaveBeenCalled();
      expect(alignSpy).not.toHaveBeenCalled();

      // Fork and rollback are explicitly rejected on liveOnly Threads.
      writeRequest(fixture.desktopInput, {
        id: 6,
        method: "thread/fork",
        params: { threadId },
      });
      await expect(
        fixture.collector.waitFor((message) => requestId(message, 6)),
      ).resolves.toMatchObject({ error: { code: -32076 } });

      writeRequest(fixture.desktopInput, {
        id: 7,
        method: "thread/rollback",
        params: { threadId, numTurns: 1 },
      });
      await expect(
        fixture.collector.waitFor((message) => requestId(message, 7)),
      ).resolves.toMatchObject({ error: { code: -32076 } });

      // Process exits (session.faulted): turns stay readable in-process, no resume/recreate,
      // and starting a new Turn fails explicitly as unrecoverable.
      const openCountBeforeFault = adapter.openCalls.length;
      session.fault();
      await vi.waitFor(() => {
        expect(session.closeSpy).toHaveBeenCalledTimes(1);
      });

      writeRequest(fixture.desktopInput, {
        id: 8,
        method: "thread/read",
        params: { threadId, includeTurns: true },
      });
      const faultedRead = await fixture.collector.waitFor((message) => requestId(message, 8));
      expect(
        (faultedRead.result as { thread: { turns: Array<{ id: string }> } }).thread.turns.map(
          (turn) => turn.id,
        ),
      ).toEqual([first.turnId, second.turnId]);

      writeRequest(fixture.desktopInput, {
        id: 9,
        method: "thread/resume",
        params: { threadId },
      });
      const faultedResume = await fixture.collector.waitFor((message) => requestId(message, 9));
      expect(
        (faultedResume.result as { thread: { turns: Array<{ id: string }> } }).thread.turns.map(
          (turn) => turn.id,
        ),
      ).toEqual([first.turnId, second.turnId]);

      writeRequest(fixture.desktopInput, {
        id: 10,
        method: "turn/start",
        params: { threadId, input: [{ type: "text", text: "after crash" }] },
      });
      await expect(
        fixture.collector.waitFor((message) => requestId(message, 10)),
      ).resolves.toMatchObject({
        error: {
          code: LIVE_ONLY_SESSION_UNRECOVERABLE_ERROR.code,
          message: LIVE_ONLY_SESSION_UNRECOVERABLE_ERROR.message,
        },
      });
      expect(adapter.openCalls).toHaveLength(openCountBeforeFault);

      // Verify persisted MappingStore state: historyLiveOnly=true, no turnMappings, preview saved.
      await closeFixture(fixture);
      const store = new MappingStore({ directory: fixture.mappingStoreDirectory });
      try {
        await store.initialize();
        const record = await store.getThread(hostThreadIdSchema.parse(threadId));
        expect(record).toMatchObject({
          hostThreadId: threadId,
          state: "ready",
          historyLiveOnly: true,
          turnMappings: [],
          preview: "first prompt",
        });
      } finally {
        await store.close();
      }
    } finally {
      await stopFixture(fixture);
    }
  });

  it("refuses cold read, resume, and turn/start after Host restart without calling resume, create, readSnapshot, or alignSnapshot", async () => {
    const firstAdapter = new InMemoryLiveOnlyAdapter(LIVE_ONLY_HARNESS_ID, true);
    const firstFixture = createFixture({
      additionalAdapters: new Map([[LIVE_ONLY_HARNESS_ID, firstAdapter]]),
    });
    const mappingStoreDirectory = firstFixture.mappingStoreDirectory;
    let threadId: string;
    try {
      threadId = await startLiveOnlyThread(firstFixture, LIVE_ONLY_HARNESS_ID, 1);
      const session = firstAdapter.sessions[0]!;
      await runLiveOnlyTurn(firstFixture, session, threadId, "before restart", 2);
      await closeFixture(firstFixture);
    } catch (error) {
      await stopFixture(firstFixture);
      throw error;
    }

    // Start a fresh Host instance reading the same MappingStore (simulating Host restart).
    const alignSpy = vi.spyOn(ExternalThreadRepository.prototype, "alignSnapshot");
    const restartedAdapter = new InMemoryLiveOnlyAdapter(LIVE_ONLY_HARNESS_ID, true);
    const restartedFixture = createFixture({
      mappingStoreDirectory,
      additionalAdapters: new Map([[LIVE_ONLY_HARNESS_ID, restartedAdapter]]),
    });
    try {
      await restartedFixture.ready;
      writeRequest(restartedFixture.desktopInput, {
        id: 1,
        method: "thread/read",
        params: { threadId, includeTurns: true },
      });
      await expect(
        restartedFixture.collector.waitFor((message) => requestId(message, 1)),
      ).resolves.toMatchObject({
        error: {
          code: LIVE_ONLY_SESSION_UNRECOVERABLE_ERROR.code,
          message: LIVE_ONLY_SESSION_UNRECOVERABLE_ERROR.message,
        },
      });

      writeRequest(restartedFixture.desktopInput, {
        id: 2,
        method: "thread/resume",
        params: { threadId },
      });
      await expect(
        restartedFixture.collector.waitFor((message) => requestId(message, 2)),
      ).resolves.toMatchObject({
        error: {
          code: LIVE_ONLY_SESSION_UNRECOVERABLE_ERROR.code,
          message: LIVE_ONLY_SESSION_UNRECOVERABLE_ERROR.message,
        },
      });

      writeRequest(restartedFixture.desktopInput, {
        id: 3,
        method: "turn/start",
        params: { threadId, input: [{ type: "text", text: "after restart" }] },
      });
      await expect(
        restartedFixture.collector.waitFor((message) => requestId(message, 3)),
      ).resolves.toMatchObject({
        error: {
          code: LIVE_ONLY_SESSION_UNRECOVERABLE_ERROR.code,
          message: LIVE_ONLY_SESSION_UNRECOVERABLE_ERROR.message,
        },
      });

      await expect(restartedFixture.host.clientSnapshot(threadId)).rejects.toMatchObject({
        code: LIVE_ONLY_SESSION_UNRECOVERABLE_ERROR.code,
      });

      // Cold inspection keeps `history` strictly v0.71.0-compatible (no `liveOnly` inside `history`)
      // while still advertising `historyLiveOnly: true` at the top level without waking any session.
      writeRequest(restartedFixture.desktopInput, {
        id: 4,
        method: "codexhost/thread/inspect",
        params: { threadId },
      });
      const coldInspectMessage = (await restartedFixture.collector.waitFor((message) =>
        requestId(message, 4),
      )) as { result: { history: Record<string, unknown>; historyLiveOnly?: boolean } };
      expect(coldInspectMessage).toMatchObject({
        result: {
          owner: "external",
          harnessId: LIVE_ONLY_HARNESS_ID,
          history: {
            fork: false,
            forkAcrossCwd: false,
            rollbackLastTurn: false,
          },
          historyLiveOnly: true,
        },
      });
      expect("liveOnly" in coldInspectMessage.result.history).toBe(false);

      // `codexhost/harness/inspect` also strips `liveOnly` from `capabilities.history` on the wire
      // so v0.71.0 strict clients can parse it without ZodError.
      writeRequest(restartedFixture.desktopInput, {
        id: 41,
        method: "codexhost/harness/inspect",
        params: { harnessId: LIVE_ONLY_HARNESS_ID },
      });
      const harnessInspectMessage = (await restartedFixture.collector.waitFor((message) =>
        requestId(message, 41),
      )) as { result: { status: string; capabilities: { history: Record<string, unknown> } } };
      expect(harnessInspectMessage.result.status).toBe("ready");
      expect(harnessInspectMessage.result.capabilities.history).toEqual({
        fork: false,
        forkAcrossCwd: false,
        rollbackLastTurn: false,
      });
      expect("liveOnly" in harnessInspectMessage.result.capabilities.history).toBe(false);

      expect(restartedAdapter.openCalls).toHaveLength(0);
      expect(restartedAdapter.readSnapshotSpy).not.toHaveBeenCalled();
      expect(alignSpy).not.toHaveBeenCalled();

      // Cold live-only thread can still be cleanly deleted.
      writeRequest(restartedFixture.desktopInput, {
        id: 5,
        method: "thread/delete",
        params: { threadId },
      });
      await expect(
        restartedFixture.collector.waitFor((message) => requestId(message, 5)),
      ).resolves.toMatchObject({ result: {} });
    } finally {
      await stopFixture(restartedFixture);
    }
  });

  it("still strictly fails non-liveOnly sessions that succeed without nativeTurnRef", async () => {
    const strictHarnessId = harnessIdSchema.parse("generic-strict");
    const adapter = new InMemoryLiveOnlyAdapter(strictHarnessId, false);
    const fixture = createFixture({
      additionalAdapters: new Map([[strictHarnessId, adapter]]),
    });
    try {
      const threadId = await startLiveOnlyThread(fixture, strictHarnessId, 1);
      const session = adapter.sessions[0]!;
      const result = await runLiveOnlyTurn(fixture, session, threadId, "missing native ref", 2);
      expect(result.completed.params).toMatchObject({
        turn: {
          id: result.turnId,
          status: "failed",
          error: {
            message: "External Turn identity could not be persisted",
          },
        },
      });
    } finally {
      await stopFixture(fixture);
    }
  });

  it("pins liveOnly threads against idle and over-cap release while still reclaiming abandoned drafts and hiding faulted read-only threads", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);

    const adapter = new InMemoryLiveOnlyAdapter(LIVE_ONLY_HARNESS_ID, true);
    const openedLive = await adapter.open({ kind: "create", cwd: "/synthetic" });
    const openedLiveTwo = await adapter.open({ kind: "create", cwd: "/synthetic" });
    const openedDraft = await adapter.open({ kind: "create", cwd: "/synthetic" });
    if (!openedLive.ok || !openedLiveTwo.ok || !openedDraft.ok) {
      throw new Error("Failed to open test sessions");
    }

    const liveSession = openedLive.value as InMemoryLiveOnlySession;
    const liveSessionTwo = openedLiveTwo.value as InMemoryLiveOnlySession;
    const draftSession = openedDraft.value as InMemoryLiveOnlySession;
    const liveId = hostThreadIdSchema.parse("live-only-active");
    const liveIdTwo = hostThreadIdSchema.parse("live-only-active-2");
    const draftId = hostThreadIdSchema.parse("live-only-draft");

    const makeRecord = (
      hostThreadId: ReturnType<typeof hostThreadIdSchema.parse>,
      nativeSessionRef: NativeSessionRef | undefined,
      state: "creating" | "ready",
    ): StoredThreadRecordV1 =>
      ({
        formatVersion: 1,
        revision: 1,
        hostThreadId,
        createRequestId: `req-${randomUUID()}`,
        harnessId: LIVE_ONLY_HARNESS_ID,
        state,
        ...(nativeSessionRef ? { nativeSessionRef } : {}),
        cwd: "/synthetic",
        title: hostThreadId,
        archived: false,
        transportModelId: encodeHarnessPluginRoute({ harnessId: LIVE_ONLY_HARNESS_ID }),
        ephemeral: false,
        historyMode: "legacy",
        ...(state === "ready" ? { historyLiveOnly: true } : {}),
        turnMappings: [],
        createdAt: "2026-12-30T00:00:00.000Z",
        updatedAt: "2026-12-30T00:00:00.000Z",
      }) as StoredThreadRecordV1;

    const liveRecord = makeRecord(liveId, liveSession.initialState.nativeRef, "ready");
    const liveRecordTwo = makeRecord(liveIdTwo, liveSessionTwo.initialState.nativeRef, "ready");
    const draftRecord = makeRecord(draftId, undefined, "creating");
    const repository = {
      find: async (id: string) =>
        id === liveId
          ? liveRecord
          : id === liveIdTwo
            ? liveRecordTwo
            : id === draftId
              ? draftRecord
              : null,
      alignSnapshot: async () => {
        throw new Error("alignSnapshot must not be called for liveOnly threads");
      },
      sessionTreeId: async (record: StoredThreadRecordV1) => record.hostThreadId,
    } as unknown as ExternalThreadRepository;
    const queue = new DesktopRequestQueue();
    const removeDraft = vi.fn(async (thread: { id: string }) => {
      runtime.remove(thread.id);
    });
    const runtime = new ExternalThreadRuntime({
      adapters: new Map([[LIVE_ONLY_HARNESS_ID, adapter]]),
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

    const liveThread = runtime.register({
      record: liveRecord,
      session: liveSession,
      sessionId: liveId,
      thread: { id: liveId },
      turns: [{ id: hostTurnIdSchema.parse("turn-1"), status: "completed", items: [] }],
    });
    const liveThreadTwo = runtime.register({
      record: liveRecordTwo,
      session: liveSessionTwo,
      sessionId: liveIdTwo,
      thread: { id: liveIdTwo },
      turns: [{ id: hostTurnIdSchema.parse("turn-2"), status: "completed", items: [] }],
    });
    const draftThread = runtime.register({
      record: draftRecord,
      session: draftSession,
      sessionId: draftId,
      thread: { id: draftId },
      turns: [],
      unsubmittedPrewarm: true,
    });
    expect(draftThread.unsubmittedPrewarm).toBe(true);

    // Enable idle timeout (5m minimum) + maxIdleSessions cap (1) with 2 liveOnly threads loaded.
    runtime.idleRelease.configure({ enabled: true, timeoutMinutes: 5, maxIdleSessions: 1 });
    expect(runtime.idleRelease.list()).toContainEqual(
      expect.objectContaining({ threadId: liveId, state: "blocked", reason: "identity" }),
    );
    expect(runtime.idleRelease.list()).toContainEqual(
      expect.objectContaining({ threadId: liveIdTwo, state: "blocked", reason: "identity" }),
    );

    // Advance past both idle timeout (5m) and draft timeout (2m).
    await vi.advanceTimersByTimeAsync(6 * 60_000);
    await queue.drain();

    // Abandoned draft IS reclaimed cleanly; active liveOnly threads are NOT closed or detached.
    expect(removeDraft).toHaveBeenCalledTimes(1);
    expect(draftSession.closeSpy).toHaveBeenCalledTimes(1);
    expect(runtime.get(draftId)).toBeUndefined();
    expect(liveSession.closeSpy).not.toHaveBeenCalled();
    expect(liveSessionTwo.closeSpy).not.toHaveBeenCalled();
    expect(runtime.get(liveId)).toBe(liveThread);
    expect(runtime.get(liveIdTwo)).toBe(liveThreadTwo);
    expect(liveThread.turns).toHaveLength(1);
    expect(liveThread.pendingIdentityTurns).toEqual([]);

    // Explicit releaseIdle skips liveOnly with reason="identity".
    const manual = await runtime.idleRelease.releaseIdle();
    expect(manual.released).toEqual([]);
    expect(manual.skipped).toContainEqual({
      threadId: liveId,
      harnessId: LIVE_ONLY_HARNESS_ID,
      reason: "identity",
    });
    expect(liveSession.closeSpy).not.toHaveBeenCalled();

    // Once the liveOnly session faults, it stays retained in runtime for read-only views
    // but disappears from loaded sessions list because its native process has exited.
    runtime.markSessionUnavailable(liveThread);
    liveSession.fault();
    await runtime.discardUnavailableIdle(liveThread);
    expect(liveSession.closeSpy).toHaveBeenCalledTimes(1);
    expect(runtime.get(liveId)).toBe(liveThread);
    expect(runtime.idleRelease.list().find((entry) => entry.threadId === liveId)).toBeUndefined();

    runtime.idleRelease.stop();
    runtime.close();
  });
});
