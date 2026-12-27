import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { HarnessOutput } from "@codexhost/harness-adapter";
import { FakeHarnessAdapter, FakeHarnessSession } from "@codexhost/harness-adapter/testing";
import type { JsonObject } from "@codexhost/protocol-core";
import {
  encodeHarnessPluginRoute,
  harnessCommandDescriptorSchema,
  harnessIdSchema,
  harnessPermissionModeCatalogSchema,
  harnessPluginRouteSchema,
  hostThreadIdSchema,
  hostTurnIdSchema,
  IDLE_RELEASE_SETTINGS_METHOD,
  SESSIONS_RECYCLE_METHOD,
  THREAD_PREWARM_DISCARD_METHOD,
} from "@codexhost/shared-contracts";
import {
  JsonLineCollector,
  closeFixture,
  createFixture,
  requiredMessageId,
  startExternalThread,
  startPiTurn,
  stopFixture,
  turnEvent,
  writeRequest,
} from "./app-server-host-fixture.js";

type Fixture = ReturnType<typeof createFixture>;
function firstSession(f: Fixture) {
  const session = f.adapter.sessions[0];
  if (!session) throw new Error("Missing test Session");
  return session;
}
async function discard(f: Fixture, threadId: string, id = 30) {
  writeRequest(f.desktopInput, { id, method: THREAD_PREWARM_DISCARD_METHOD, params: { threadId } });
  return f.collector.waitFor((message) => message.id === id);
}

async function recycle(f: Fixture, params: JsonObject = {}, id = 60) {
  writeRequest(f.desktopInput, { id, method: SESSIONS_RECYCLE_METHOD, params });
  return f.collector.waitFor((message) => message.id === id);
}

function startedThreads(f: Fixture, threadId: string) {
  return f.collector.messages.filter(
    (message) =>
      message.method === "thread/started" &&
      (message.params as JsonObject)?.thread &&
      ((message.params as JsonObject).thread as JsonObject).id === threadId,
  );
}

function answerEmptyOfficialLists(f: Fixture, onRequest?: (request: JsonObject) => void) {
  const official = new JsonLineCollector(f.official.stdin);
  f.official.stdin.on("data", () => {
    for (const request of official.messages.splice(0)) {
      onRequest?.(request);
      writeRequest(f.official.stdout, {
        id: requiredMessageId(request),
        result: { data: [], nextCursor: null, backwardsCursor: null },
      });
    }
  });
}

async function list(f: Fixture, id: number, params: JsonObject = {}) {
  writeRequest(f.desktopInput, { id, method: "thread/list", params });
  const response = await f.collector.waitFor((message) => message.id === id);
  expect(response).not.toHaveProperty("error");
  return ((response.result as JsonObject).data as JsonObject[]).map((thread) => thread.id);
}

/** Model an Adapter that reports its identity on the first submitted Turn. */
function deferIdentity(f: Fixture, timing: "before-turn" | "after-turn" = "before-turn") {
  const open = f.adapter.open.bind(f.adapter);
  return vi.spyOn(f.adapter, "open").mockImplementation(async (input) => {
    const result = await open(input);
    if (result.ok) {
      const state = result.value.initialState;
      Object.defineProperty(result.value, "initialState", {
        value: { ...state, nativeRef: undefined },
      });
      const outputs = result.value.outputs;
      Object.defineProperty(result.value, "outputs", {
        value: (async function* (): AsyncGenerator<HarnessOutput> {
          for await (const output of outputs) {
            const startsTurn = output.kind === "event" && output.event.type === "turn.started";
            if (startsTurn && timing === "before-turn") {
              yield { kind: "event", event: { type: "session.state.changed", state } };
            }
            yield output;
            if (startsTurn && timing === "after-turn") {
              yield { kind: "event", event: { type: "session.state.changed", state } };
            }
          }
        })(),
      });
    }
    return result;
  });
}

describe("external Thread prewarm lifecycle", () => {
  it.each([false, true])(
    "hides prewarms from notifications and lists until submission (deferred identity: %s)",
    async (deferred) => {
      const f = createFixture();
      answerEmptyOfficialLists(f);
      if (deferred) deferIdentity(f);
      try {
        const threadId = await startExternalThread(f, "codexhost/pi-native", 1, {
          codexhostPrewarm: true,
        });
        expect(await list(f, 10)).toEqual([]);
        expect(startedThreads(f, threadId)).toEqual([]);
        expect(await f.mappingStore.getThread(hostThreadIdSchema.parse(threadId))).toMatchObject({
          state: "creating",
          turnMappings: [],
        });
        const turnId = await startPiTurn(f, threadId);
        await f.collector.waitFor((message) => message.method === "turn/started");
        expect(startedThreads(f, threadId)).toHaveLength(1);
        expect(await list(f, 11)).toEqual([threadId]);
        firstSession(f).succeedTurn();
        await f.collector.waitFor((message) => message.method === "turn/completed");
        expect(await f.mappingStore.getThread(hostThreadIdSchema.parse(threadId))).toMatchObject({
          state: "ready",
          turnMappings: [{ hostTurnId: turnId }],
        });
        await startPiTurn(f, threadId, 3);
        expect(startedThreads(f, threadId)).toHaveLength(1);
        firstSession(f).succeedTurn();
      } finally {
        await stopFixture(f);
      }
    },
  );

  it("announces a submitted prewarm before its first Turn even when Native identity arrives later", async () => {
    const f = createFixture();
    answerEmptyOfficialLists(f);
    const delayed = deferIdentity(f, "after-turn");
    try {
      const threadId = hostThreadIdSchema.parse(
        await startExternalThread(f, "codexhost/pi-native", 1, { codexhostPrewarm: true }),
      );
      expect(await list(f, 10)).toEqual([]);
      expect(startedThreads(f, threadId)).toEqual([]);

      const turnId = await startPiTurn(f, threadId);
      const started = await f.collector.waitFor((message) => message.method === "turn/started");
      expect(started).toMatchObject({ params: { threadId, turn: { id: turnId } } });
      firstSession(f).succeedTurn();
      expect(
        await f.collector.waitFor((message) => message.method === "turn/completed"),
      ).toMatchObject({ params: { threadId, turn: { id: turnId, status: "completed" } } });
      expect(await f.mappingStore.getThread(threadId)).toMatchObject({ state: "ready" });
      const announcements = startedThreads(f, threadId);
      expect(announcements).toHaveLength(1);
      expect(f.collector.messages.slice(0, f.collector.messages.indexOf(started))).toContain(
        announcements[0],
      );

      writeRequest(f.desktopInput, { id: 11, method: "thread/delete", params: { threadId } });
      expect(await f.collector.waitFor((message) => message.id === 11)).toMatchObject({
        result: {},
      });
      expect(
        await f.collector.waitFor((message) => message.method === "thread/deleted"),
      ).toMatchObject({ params: { threadId } });
      expect(await f.mappingStore.getThread(threadId)).toBeNull();

      // Reuse the deleted ID at the storage boundary to observe whether it can announce again.
      delayed.mockRestore();
      const create = f.mappingStore.createProvisional.bind(f.mappingStore);
      vi.spyOn(f.mappingStore, "createProvisional").mockImplementationOnce((input) =>
        create({ ...input, hostThreadId: threadId }),
      );
      expect(await startExternalThread(f, "codexhost/pi-native", 12)).toBe(threadId);
      await vi.waitFor(() => expect(startedThreads(f, threadId)).toHaveLength(2));
    } finally {
      await stopFixture(f);
    }
  });

  it("accepts the prewarm marker carried by the Model when Desktop drops the start parameter", async () => {
    const f = createFixture();
    answerEmptyOfficialLists(f);
    try {
      const route = { harnessId: "pi", model: { id: "fake-model-v1.secondary" } };
      const threadId = await startExternalThread(
        f,
        encodeHarnessPluginRoute(harnessPluginRouteSchema.parse({ ...route, prewarm: true })),
      );
      expect(await list(f, 10)).toEqual([]);
      expect(startedThreads(f, threadId)).toEqual([]);
      expect(await discard(f, threadId)).not.toHaveProperty("error");
      expect(await f.mappingStore.getThread(hostThreadIdSchema.parse(threadId))).toBeNull();
    } finally {
      await stopFixture(f);
    }
  });

  it.each([false, true])(
    "does not publish state changes, inspection, or configuration (deferred identity: %s)",
    async (deferred) => {
      const f = createFixture();
      answerEmptyOfficialLists(f);
      if (deferred) deferIdentity(f);
      try {
        const threadId = await startExternalThread(f, "codexhost/pi-native", 1, {
          codexhostPrewarm: true,
        });
        const session = firstSession(f);
        session.emitEvent({ type: "session.state.changed", state: session.initialState });
        writeRequest(f.desktopInput, {
          id: 10,
          method: "codexhost/thread/model/select",
          params: { threadId, model: { id: "fake-model-v1.secondary" } },
        });
        expect(await f.collector.waitFor((message) => message.id === 10)).not.toHaveProperty(
          "error",
        );
        writeRequest(f.desktopInput, { id: 11, method: "thread/read", params: { threadId } });
        expect(await f.collector.waitFor((message) => message.id === 11)).not.toHaveProperty(
          "error",
        );
        expect(await list(f, 12)).toEqual([]);
        expect(await list(f, 13, { sortKey: "section_position", sectionId: "pinned" })).toEqual([]);
        expect(startedThreads(f, threadId)).toEqual([]);
        await startPiTurn(f, threadId);
        expect(await list(f, 14)).toEqual([threadId]);
        expect(startedThreads(f, threadId)).toHaveLength(1);
        session.succeedTurn();
      } finally {
        await stopFixture(f);
      }
    },
  );

  it("publishes a prewarm when the first submission is a native command", async () => {
    const f = createFixture();
    answerEmptyOfficialLists(f);
    try {
      const threadId = await startExternalThread(f, "codexhost/pi-native", 1, {
        codexhostPrewarm: true,
      });
      const session = firstSession(f);
      session.commands = {
        list: async () => ({
          ok: true,
          value: {
            commands: [
              harnessCommandDescriptorSchema.parse({
                id: "fake.compact",
                invocation: "/compact",
                label: "Compact",
                argumentMode: "none",
              }),
            ],
          },
        }),
        execute: async ({ turnId }) => {
          session.emitEvent({ type: "turn.started", turnId });
          session.emitEvent({ type: "turn.completed", turnId, outcome: { status: "succeeded" } });
          return { ok: true, value: { turnId } };
        },
      };
      writeRequest(f.desktopInput, {
        id: 2,
        method: "codexhost/thread/command/execute",
        params: { threadId, commandId: "fake.compact" },
      });
      expect(await f.collector.waitFor((message) => message.id === 2)).not.toHaveProperty("error");
      await f.collector.waitFor((message) => message.method === "turn/completed");
      expect(startedThreads(f, threadId)).toHaveLength(1);
      expect(await list(f, 10)).toEqual([threadId]);
    } finally {
      await stopFixture(f);
    }
  });

  it("retains real autonomous work instead of discarding it as an unused prewarm", async () => {
    const f = createFixture();
    answerEmptyOfficialLists(f);
    try {
      const threadId = await startExternalThread(f, "codexhost/pi-native", 1, {
        codexhostPrewarm: true,
      });
      const turnId = hostTurnIdSchema.parse("autonomous-prewarm-work");
      firstSession(f).publishAutonomousTurn(turnId, [{ type: "text", text: "native work" }]);
      await f.collector.waitFor((message) => message.method === "turn/completed");
      expect(startedThreads(f, threadId)).toHaveLength(1);
      expect(await list(f, 10)).toEqual([threadId]);
      expect(await discard(f, threadId)).toMatchObject({ result: { discarded: false } });
      expect(await f.mappingStore.getThread(hostThreadIdSchema.parse(threadId))).toMatchObject({
        state: "ready",
        turnMappings: [{ hostTurnId: turnId }],
      });
    } finally {
      await stopFixture(f);
    }
  });

  it("does not recover an abandoned prewarm as a sidebar Thread after restart", async () => {
    const f = createFixture();
    const threadId = await startExternalThread(f, "codexhost/pi-native", 1, {
      codexhostPrewarm: true,
    });
    await closeFixture(f);
    const restarted = createFixture({ mappingStoreDirectory: f.mappingStoreDirectory });
    answerEmptyOfficialLists(restarted);
    try {
      await restarted.ready;
      expect(await list(restarted, 10)).toEqual([]);
      expect(await restarted.mappingStore.getThread(hostThreadIdSchema.parse(threadId))).toBeNull();
    } finally {
      await stopFixture(restarted);
    }
  });

  it("does not execute or publish a draft when committing its native identity fails", async () => {
    const f = createFixture();
    answerEmptyOfficialLists(f);
    try {
      const threadId = await startExternalThread(f, "codexhost/pi-native", 1, {
        codexhostPrewarm: true,
      });
      const execute = vi.spyOn(firstSession(f), "execute");
      vi.spyOn(f.mappingStore, "commitReady").mockRejectedValueOnce(new Error("disk failure"));
      writeRequest(f.desktopInput, {
        id: 2,
        method: "turn/start",
        params: { threadId, input: [{ type: "text", text: "hello" }] },
      });
      expect(await f.collector.waitFor((message) => message.id === 2)).toHaveProperty("error");
      expect(execute).not.toHaveBeenCalled();
      expect(startedThreads(f, threadId)).toEqual([]);
      expect(await list(f, 10)).toEqual([]);
      await startPiTurn(f, threadId, 3);
      expect(startedThreads(f, threadId)).toHaveLength(1);
      firstSession(f).succeedTurn();
    } finally {
      await stopFixture(f);
    }
  });
  it.each([false, true])(
    "closes unused prewarms before removing their mapping (deferred identity: %s)",
    async (deferred) => {
      const f = createFixture();
      answerEmptyOfficialLists(f);
      if (deferred) deferIdentity(f);
      try {
        const threadId = await startExternalThread(f, "codexhost/pi-native", 1, {
          codexhostPrewarm: true,
        });
        const session = firstSession(f);
        const close = vi.spyOn(session, "close");
        expect((await f.mappingStore.getThread(hostThreadIdSchema.parse(threadId)))?.state).toBe(
          "creating",
        );
        expect(await discard(f, threadId)).toMatchObject({ result: { discarded: true } });
        expect(close).toHaveBeenCalledOnce();
        expect(await f.mappingStore.getThread(hostThreadIdSchema.parse(threadId))).toBeNull();
        expect(await discard(f, threadId, 31)).toMatchObject({ result: { discarded: false } });
        expect(close).toHaveBeenCalledOnce();
        expect(await list(f, 32)).toEqual([]);
        expect(startedThreads(f, threadId)).toEqual([]);
        expect(await startExternalThread(f, "codexhost/pi-native", 40)).toBeTruthy();
      } finally {
        await stopFixture(f);
      }
    },
  );

  it("does not discard ordinary empty Threads", async () => {
    const f = createFixture();
    try {
      const threadId = await startExternalThread(f, "codexhost/pi-native");
      const close = vi.spyOn(firstSession(f), "close");
      expect(await discard(f, threadId)).toMatchObject({ result: { discarded: false } });
      expect(close).not.toHaveBeenCalled();
    } finally {
      await stopFixture(f);
    }
  });

  it("atomically adopts a submitted prewarm before a queued discard", async () => {
    const f = createFixture();
    try {
      const threadId = await startExternalThread(f, "codexhost/pi-native", 1, {
        codexhostPrewarm: true,
      });
      const session = firstSession(f);
      const close = vi.spyOn(session, "close");
      const turn = startPiTurn(f, threadId);
      const discarded = discard(f, threadId);
      await turn;
      expect(await discarded).toMatchObject({ result: { discarded: false } });
      expect(close).not.toHaveBeenCalled();
      session.succeedTurn();
      expect(await discard(f, threadId, 31)).toMatchObject({ result: { discarded: false } });
    } finally {
      await stopFixture(f);
    }
  });

  it("retains the mapping and blocks work after an uncertain close", async () => {
    const f = createFixture();
    try {
      const threadId = await startExternalThread(f, "codexhost/pi-native", 1, {
        codexhostPrewarm: true,
      });
      const close = vi
        .spyOn(firstSession(f), "close")
        .mockRejectedValueOnce(new Error("close failed"));
      expect(await discard(f, threadId)).toMatchObject({ error: { code: -32075 } });
      expect(await f.mappingStore.getThread(hostThreadIdSchema.parse(threadId))).not.toBeNull();
      writeRequest(f.desktopInput, {
        id: 50,
        method: "turn/start",
        params: { threadId, input: [{ type: "text", text: "must not run" }] },
      });
      expect(await f.collector.waitFor((message) => message.id === 50)).toHaveProperty("error");
      close.mockRestore();
    } finally {
      await stopFixture(f);
    }
  });

  it("rejects a submission and a second discard that arrive while the batch recycle is closing a prewarm", async () => {
    const f = createFixture();
    answerEmptyOfficialLists(f);
    try {
      const threadId = await startExternalThread(f, "codexhost/pi-native", 1, {
        codexhostPrewarm: true,
      });
      const session = firstSession(f);
      const closing = Promise.withResolvers<void>();
      const close = vi.spyOn(session, "close").mockImplementation(async () => {
        await closing.promise;
        await FakeHarnessSession.prototype.close.call(session);
      });
      const execute = vi.spyOn(session, "execute");
      const recycled = recycle(f);
      await vi.waitFor(() => expect(close).toHaveBeenCalledOnce());

      writeRequest(f.desktopInput, {
        id: 61,
        method: "turn/start",
        params: { threadId, input: [{ type: "text", text: "too late" }] },
      });
      const discarded = discard(f, threadId, 62);
      closing.resolve();

      expect(await recycled).toMatchObject({
        result: {
          released: [],
          skipped: [],
          prewarmsDiscarded: [{ threadId, harnessId: "pi" }],
          prewarmsSkipped: [],
          harnesses: [{ harnessId: "pi", status: "recycled", prewarmsDiscardedCount: 1 }],
        },
      });
      // The queued submission runs after the close: no external Turn accepts the stale ID, and
      // the old Session never executes it. (An unknown ID is left to the official Codex path.)
      expect(await f.collector.waitFor((message) => message.id === 61)).not.toHaveProperty(
        "result.turn",
      );
      expect(await discarded).toMatchObject({ result: { discarded: false } });
      expect(execute).not.toHaveBeenCalled();
      expect(close).toHaveBeenCalledOnce();
      expect(startedThreads(f, threadId)).toEqual([]);
      expect(await f.mappingStore.getThread(hostThreadIdSchema.parse(threadId))).toBeNull();
      expect(await list(f, 63)).toEqual([]);
      expect(await discard(f, threadId, 64)).toMatchObject({ result: { discarded: false } });
      expect(close).toHaveBeenCalledOnce();
    } finally {
      await stopFixture(f);
    }
  });

  it("keeps a claimed prewarm out of the batch recycle, and never runs a later submission on a discarded one", async () => {
    const f = createFixture();
    answerEmptyOfficialLists(f);
    try {
      const claimed = await startExternalThread(f, "codexhost/pi-native", 1, {
        codexhostPrewarm: true,
      });
      const abandoned = await startExternalThread(f, "codexhost/pi-native", 2, {
        codexhostPrewarm: true,
      });
      const [claimedSession, abandonedSession] = f.adapter.sessions;
      if (!claimedSession || !abandonedSession) throw new Error("Missing test Sessions");
      const claimedClose = vi.spyOn(claimedSession, "close");
      const abandonedExecute = vi.spyOn(abandonedSession, "execute");

      const turnId = await startPiTurn(f, claimed, 3);
      expect(await recycle(f)).toMatchObject({
        result: {
          released: [],
          skipped: [{ threadId: claimed, harnessId: "pi", reason: "operation" }],
          prewarmsDiscarded: [{ threadId: abandoned, harnessId: "pi" }],
          prewarmsSkipped: [],
          harnesses: [
            {
              harnessId: "pi",
              status: "recycled",
              skippedCount: 1,
              prewarmsDiscardedCount: 1,
            },
          ],
        },
      });
      claimedSession.succeedTurn();
      await f.collector.waitFor((message) => message.method === "turn/completed");
      expect(claimedClose).not.toHaveBeenCalled();
      expect(await f.mappingStore.getThread(hostThreadIdSchema.parse(claimed))).toMatchObject({
        state: "ready",
        turnMappings: [{ hostTurnId: turnId }],
      });
      expect(await f.mappingStore.getThread(hostThreadIdSchema.parse(abandoned))).toBeNull();

      writeRequest(f.desktopInput, {
        id: 61,
        method: "turn/start",
        params: { threadId: abandoned, input: [{ type: "text", text: "must not run" }] },
      });
      expect(await f.collector.waitFor((message) => message.id === 61)).not.toHaveProperty(
        "result.turn",
      );
      expect(abandonedExecute).not.toHaveBeenCalled();
      expect(startedThreads(f, abandoned)).toEqual([]);
      expect(await list(f, 62)).toEqual([claimed]);
    } finally {
      await stopFixture(f);
    }
  });

  it("recycles an idle Session after a rejected close and keeps expanded diagnostics out of the RPC error", async () => {
    const f = createFixture();
    let close: { mockRestore(): void } | undefined;
    try {
      const threadId = await startExternalThread(f, "codexhost/pi-native");
      const session = firstSession(f);
      const failure = new AggregateError(
        [Object.assign(new Error("native close failure"), { kind: "processExited" })],
        "close failed",
        { cause: new Error("native cleanup pending") },
      );
      close = vi
        .spyOn(session, "close")
        .mockRejectedValueOnce(failure)
        .mockRejectedValueOnce(failure);
      const open = vi.spyOn(f.adapter, "open");

      expect(await recycle(f)).toMatchObject({
        result: { released: [], skipped: [{ threadId, harnessId: "pi", reason: "closeFailed" }] },
      });
      writeRequest(f.desktopInput, {
        id: 61,
        method: "turn/start",
        params: { threadId, input: [{ type: "text", text: "retry" }] },
      });
      const reply = await f.collector.waitFor((message) => message.id === 61);
      expect(reply.error).toEqual({
        code: -32075,
        message:
          "External Session shutdown could not be confirmed. Retry to confirm release after the current shutdown attempt settles. If the Session stays blocked, stop any residual Harness processes and restart the codexhost Host.",
      });
      expect(close).toHaveBeenCalledTimes(2);
      expect(open).not.toHaveBeenCalled();
      expect(f.diagnosticOutput.read()?.toString()).toContain(
        "codexhost Host Runtime: close failed | cause: native cleanup pending | errors[0]: native close failure | kind=processExited",
      );

      expect(await recycle(f, {}, 62)).toMatchObject({
        result: { released: [{ threadId, harnessId: "pi" }], skipped: [] },
      });
      expect(close).toHaveBeenCalledTimes(3);
      expect(open).not.toHaveBeenCalled();

      const restored = new FakeHarnessSession(
        f.adapter.harnessId,
        f.adapter.catalog,
        undefined,
        session.initialState.nativeRef,
      );
      open.mockResolvedValueOnce({ ok: true, value: restored });
      const turnId = await startPiTurn(f, threadId, 63);
      expect(open).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ kind: "resume", nativeRef: session.initialState.nativeRef }),
      );
      restored.succeedTurn();
      await f.collector.waitFor((message) => turnEvent(message, "turn/completed", turnId));
    } finally {
      close?.mockRestore();
      await stopFixture(f);
    }
  });

  it("keeps a prewarm whose close failed blocking submissions while the batch still discards the others", async () => {
    const f = createFixture();
    answerEmptyOfficialLists(f);
    try {
      const faulted = await startExternalThread(f, "codexhost/pi-native", 1, {
        codexhostPrewarm: true,
      });
      const discarded = await startExternalThread(f, "codexhost/pi-native", 2, {
        codexhostPrewarm: true,
      });
      const [faultedSession, discardedSession] = f.adapter.sessions;
      if (!faultedSession || !discardedSession) throw new Error("Missing test Sessions");
      const faultedExecute = vi.spyOn(faultedSession, "execute");
      vi.spyOn(faultedSession, "close").mockRejectedValueOnce(new Error("close failed"));
      const discardedClose = vi.spyOn(discardedSession, "close");

      expect(await recycle(f)).toMatchObject({
        result: {
          released: [],
          prewarmsDiscarded: [{ threadId: discarded, harnessId: "pi" }],
          prewarmsSkipped: [{ threadId: faulted, harnessId: "pi" }],
          skipped: [{ threadId: faulted, harnessId: "pi", reason: "persistence" }],
          harnesses: [
            {
              harnessId: "pi",
              status: "recycled",
              skippedCount: 1,
              prewarmsDiscardedCount: 1,
              prewarmsSkippedCount: 1,
            },
          ],
        },
      });
      expect(discardedClose).toHaveBeenCalledOnce();
      expect(await f.mappingStore.getThread(hostThreadIdSchema.parse(faulted))).not.toBeNull();
      expect(await f.mappingStore.getThread(hostThreadIdSchema.parse(discarded))).toBeNull();

      const submit = async (id: number, threadId: string) => {
        writeRequest(f.desktopInput, {
          id,
          method: "turn/start",
          params: { threadId, input: [{ type: "text", text: "must not run" }] },
        });
        return f.collector.waitFor((message) => message.id === id);
      };
      // The faulted lease refuses the submission; the discarded ID starts no external Turn.
      expect(await submit(61, faulted)).toHaveProperty("error");
      expect(await submit(62, discarded)).not.toHaveProperty("result.turn");
      expect(faultedExecute).not.toHaveBeenCalled();
      expect(startedThreads(f, faulted)).toEqual([]);
      expect(await list(f, 63)).toEqual([]);
    } finally {
      await stopFixture(f);
    }
  });

  it.each(["submit", "read"] as const)(
    "keeps a close-failed prewarm external when the next %s retries its reclaim",
    async (entry) => {
      vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
      const permissionModes = harnessPermissionModeCatalogSchema.parse({
        defaultModeId: "default",
        modes: [
          { id: "default", label: "Default" },
          { id: "plan", label: "Plan" },
        ],
      });
      const customAdapter = new FakeHarnessAdapter(
        harnessIdSchema.parse("pi"),
        undefined,
        true,
        true,
        null,
        permissionModes,
      );
      const open = vi.spyOn(customAdapter, "open");
      const f = createFixture({
        externalAdapters: new Map([["pi", customAdapter]]),
      });
      const officialMethods: string[] = [];
      answerEmptyOfficialLists(f, (request) => {
        if (typeof request.method === "string") officialMethods.push(request.method);
      });
      try {
        await f.ready;
        writeRequest(f.desktopInput, {
          id: 5,
          method: IDLE_RELEASE_SETTINGS_METHOD,
          params: { enabled: true, timeoutMinutes: 5 },
        });
        expect(await f.collector.waitFor((message) => message.id === 5)).not.toHaveProperty(
          "error",
        );

        const threadId = await startExternalThread(f, "codexhost/pi-native", 1, {
          codexhostPrewarm: true,
        });
        const initialSession = firstSession(f);
        const close = vi
          .spyOn(initialSession, "close")
          .mockRejectedValueOnce(new Error("close failed"));
        writeRequest(f.desktopInput, {
          id: 10,
          method: "codexhost/thread/model/select",
          params: { threadId, model: { id: "fake-model-v1.secondary" } },
        });
        expect(await f.collector.waitFor((message) => message.id === 10)).not.toHaveProperty(
          "error",
        );
        writeRequest(f.desktopInput, {
          id: 11,
          method: "codexhost/thread/thinking/select",
          params: { threadId, thinkingOptionId: "low" },
        });
        expect(await f.collector.waitFor((message) => message.id === 11)).not.toHaveProperty(
          "error",
        );
        writeRequest(f.desktopInput, {
          id: 12,
          method: "codexhost/thread/permission-mode/select",
          params: { threadId, permissionModeId: "plan" },
        });
        expect(await f.collector.waitFor((message) => message.id === 12)).not.toHaveProperty(
          "error",
        );

        // The first automatic draft reclaim after 2 minutes fails to close the Session.
        await vi.advanceTimersByTimeAsync(2 * 60_000 + 1_000);
        expect(close).toHaveBeenCalledOnce();
        expect(await f.mappingStore.getThread(hostThreadIdSchema.parse(threadId))).not.toBeNull();
        expect(open).toHaveBeenCalledTimes(1);

        // The next client interaction retries the close while locating the Thread and reclaims
        // the draft. The client still holds this ID, so it must remain external.
        if (entry === "read") {
          writeRequest(f.desktopInput, {
            id: 20,
            method: "thread/turns/list",
            params: { threadId, itemsView: "full" },
          });
          const reply = await f.collector.waitFor((message) => message.id === 20);
          expect(reply).not.toHaveProperty("error");
          expect(reply).toMatchObject({ result: { data: [] } });
          expect(close).toHaveBeenCalledTimes(2);
          // A cold read returns the suspended draft projection without starting a Native Session.
          expect(open).toHaveBeenCalledTimes(1);
          expect(await f.mappingStore.getThread(hostThreadIdSchema.parse(threadId))).toBeNull();
          expect(await list(f, 21)).toEqual([]);
          expect(officialMethods).not.toContain("thread/turns/list");
        } else {
          writeRequest(f.desktopInput, {
            id: 20,
            method: "turn/start",
            params: { threadId, input: [{ type: "text", text: "hello" }] },
          });
          const reply = await f.collector.waitFor((message) => message.id === 20);
          expect(reply).not.toHaveProperty("error");
          const turn = (reply.result as JsonObject)?.turn as JsonObject | undefined;
          expect(typeof turn?.id).toBe("string");
          const turnId = turn?.id as string;
          expect(close).toHaveBeenCalledTimes(2);
          expect(open).toHaveBeenCalledTimes(2);
          expect(open).toHaveBeenLastCalledWith(
            expect.objectContaining({
              kind: "create",
              model: { id: "fake-model-v1.secondary" },
              thinkingOptionId: "low",
              permissionModeId: "plan",
            }),
          );
          const rebuilt = customAdapter.sessions[1];
          if (!rebuilt) throw new Error("Missing rebuilt Session");
          rebuilt.succeedTurn();
          await f.collector.waitFor(
            (message) =>
              message.method === "turn/completed" &&
              (message.params as JsonObject)?.threadId === threadId,
          );
          expect(await f.mappingStore.getThread(hostThreadIdSchema.parse(threadId))).toMatchObject({
            state: "ready",
            turnMappings: [{ hostTurnId: turnId }],
          });
          expect(await list(f, 21)).toEqual([threadId]);
          expect(startedThreads(f, threadId)).toHaveLength(1);
          expect(officialMethods).not.toContain("turn/start");
        }
      } finally {
        vi.useRealTimers();
        await stopFixture(f);
      }
    },
  );

  it("keeps a prewarm discardable after switching model/thinking/permission-mode without submitting a Turn", async () => {
    const f = createFixture();
    answerEmptyOfficialLists(f);
    try {
      const threadId = await startExternalThread(f, "codexhost/pi-native", 1, {
        codexhostPrewarm: true,
      });
      const session = firstSession(f);
      const close = vi.spyOn(session, "close");

      writeRequest(f.desktopInput, {
        id: 10,
        method: "codexhost/thread/model/select",
        params: { threadId, model: { id: "fake-model-v1.secondary" } },
      });
      expect(await f.collector.waitFor((message) => message.id === 10)).not.toHaveProperty("error");

      // Switching configuration on a draft does not adopt it out of #externalPrewarms.
      expect(await discard(f, threadId, 30)).toMatchObject({ result: { discarded: true } });
      expect(close).toHaveBeenCalledOnce();
      expect(await f.mappingStore.getThread(hostThreadIdSchema.parse(threadId))).toBeNull();
      expect(await list(f, 31)).toEqual([]);
    } finally {
      await stopFixture(f);
    }
  });

  it.each(["idle", "changed", "retry"] as const)(
    "rebuilds a prewarm on first turn/start preserving configuration (%s)",
    async (mode) => {
      const reclaim = mode === "idle";
      vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
      const permissionModes = harnessPermissionModeCatalogSchema.parse({
        defaultModeId: "default",
        modes: [
          { id: "default", label: "Default" },
          { id: "plan", label: "Plan" },
        ],
      });
      const customAdapter = new FakeHarnessAdapter(
        harnessIdSchema.parse("pi"),
        undefined,
        true,
        true,
        null,
        permissionModes,
      );
      (customAdapter as { supportsAdditionalDirectories?: boolean }).supportsAdditionalDirectories =
        true;
      const openSpy = vi.spyOn(customAdapter, "open");
      const f = createFixture({
        externalAdapters: new Map([["pi", customAdapter]]),
      });
      answerEmptyOfficialLists(f);
      try {
        await f.ready;
        writeRequest(f.desktopInput, {
          id: 5,
          method: IDLE_RELEASE_SETTINGS_METHOD,
          params: { enabled: true, timeoutMinutes: 5 },
        });
        expect(await f.collector.waitFor((message) => message.id === 5)).not.toHaveProperty(
          "error",
        );

        const threadId = await startExternalThread(f, "codexhost/pi-native", 1, {
          codexhostPrewarm: true,
          cwd: "/workspace/main",
          runtimeWorkspaceRoots: ["/workspace/main", "/workspace/extra"],
        });
        expect(openSpy).toHaveBeenCalledWith(
          expect.objectContaining({
            kind: "create",
            additionalDirectories: [path.resolve("/workspace/extra")],
          }),
        );
        const initialSession = firstSession(f);
        const initialClose = vi.spyOn(initialSession, "close");

        // Select Model, Thinking, and Permission Mode on the prewarmed draft before idle reclaim.
        writeRequest(f.desktopInput, {
          id: 10,
          method: "codexhost/thread/model/select",
          params: { threadId, model: { id: "fake-model-v1.secondary" } },
        });
        expect(await f.collector.waitFor((message) => message.id === 10)).not.toHaveProperty(
          "error",
        );
        writeRequest(f.desktopInput, {
          id: 11,
          method: "codexhost/thread/thinking/select",
          params: { threadId, thinkingOptionId: "low" },
        });
        expect(await f.collector.waitFor((message) => message.id === 11)).not.toHaveProperty(
          "error",
        );
        writeRequest(f.desktopInput, {
          id: 12,
          method: "codexhost/thread/permission-mode/select",
          params: { threadId, permissionModeId: "plan" },
        });
        expect(await f.collector.waitFor((message) => message.id === 12)).not.toHaveProperty(
          "error",
        );

        if (reclaim) {
          // Advance past the 2-minute unsubmitted prewarm idle timeout: closes process & deletes DB row.
          await vi.advanceTimersByTimeAsync(2 * 60_000 + 1_000);
          await vi.waitFor(() => expect(initialClose).toHaveBeenCalledTimes(1));
          await vi.waitFor(async () =>
            expect(await f.mappingStore.getThread(hostThreadIdSchema.parse(threadId))).toBeNull(),
          );
          expect(openSpy).toHaveBeenCalledTimes(1);

          // Read-only inspection and thread/read still recognize the suspended draft with its selections
          // without spawning a subprocess.
          writeRequest(f.desktopInput, {
            id: 13,
            method: "codexhost/thread/inspect",
            params: { threadId },
          });
          expect(await f.collector.waitFor((message) => message.id === 13)).toMatchObject({
            result: {
              owner: "external",
              harnessId: "pi",
              effectiveModel: { id: "fake-model-v1.secondary" },
              effectiveThinkingOptionId: "low",
              effectivePermissionModeId: "plan",
            },
          });
          writeRequest(f.desktopInput, {
            id: 14,
            method: "thread/read",
            params: { threadId, includeTurns: true },
          });
          expect(await f.collector.waitFor((message) => message.id === 14)).toMatchObject({
            result: { thread: { id: threadId, turns: [] } },
          });
          expect(openSpy).toHaveBeenCalledTimes(1);
        }
        // Submitting the first Turn on the client-held reclaimed ID transparently rebuilds the Session
        // under the same Thread ID with all 3 preserved selections and succeeds.
        const runtimeWorkspaceRoots = [
          "/workspace/main",
          reclaim ? "/workspace/extra" : "/workspace/replacement",
        ];
        if (mode === "retry") {
          openSpy.mockResolvedValueOnce({
            ok: false,
            error: { code: "unavailable", message: "Temporary open failure", retryable: true },
          });
          writeRequest(f.desktopInput, {
            id: 19,
            method: "turn/start",
            params: {
              threadId,
              input: [{ type: "text", text: "synthetic" }],
              runtimeWorkspaceRoots,
            },
          });
          expect(await f.collector.waitFor((message) => message.id === 19)).toHaveProperty("error");
        }
        writeRequest(f.desktopInput, {
          id: 20,
          method: "turn/start",
          params: {
            threadId,
            input: [{ type: "text", text: "synthetic" }],
            ...(mode === "retry" ? {} : { runtimeWorkspaceRoots }),
          },
        });
        const response = await f.collector.waitFor((message) => message.id === 20);
        expect(response).not.toHaveProperty("error");
        const turnId = ((response.result as JsonObject).turn as JsonObject).id;
        expect(openSpy).toHaveBeenCalledTimes(mode === "retry" ? 3 : 2);
        expect(openSpy).toHaveBeenLastCalledWith(
          expect.objectContaining({
            kind: "create",
            additionalDirectories: [
              path.resolve(reclaim ? "/workspace/extra" : "/workspace/replacement"),
            ],
            model: { id: "fake-model-v1.secondary" },
            thinkingOptionId: "low",
            permissionModeId: "plan",
          }),
        );
        const rebuiltSession = customAdapter.sessions[1];
        expect(rebuiltSession).toBeDefined();
        expect(startedThreads(f, threadId)).toHaveLength(1);
        rebuiltSession!.succeedTurn();
        await f.collector.waitFor(
          (message) =>
            message.method === "turn/completed" &&
            (message.params as JsonObject).threadId === threadId,
        );
        expect(await f.mappingStore.getThread(hostThreadIdSchema.parse(threadId))).toMatchObject({
          state: "ready",
          turnMappings: [{ hostTurnId: turnId }],
        });
        expect(await list(f, 21)).toEqual([threadId]);
      } finally {
        vi.useRealTimers();
        await stopFixture(f);
      }
    },
  );
});
