import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type {
  HarnessOutput,
  HostThreadSnapshot,
  OpenSessionInput,
} from "@codexhost/harness-adapter";
import { FakeHarnessAdapter, FakeHarnessSession } from "@codexhost/harness-adapter/testing";
import type { JsonObject } from "@codexhost/protocol-core";
import {
  THREAD_TREE_WATCH_METHOD,
  clientThreadTreeSchema,
  harnessIdSchema,
  hostThreadIdSchema,
  threadTreeWatchResultSchema,
} from "@codexhost/shared-contracts";
import { describe, expect, it, vi } from "vitest";
import { PINNED_THREAD_SECTION_ID } from "../src/external-thread-pins.js";

import {
  closeFixture,
  completePiTurn,
  createFixture,
  requestId,
  rollbackCapableAdapter,
  startExternalThread,
  startPiThread,
  startPiTurn,
  stopFixture,
  turnEvent,
  writeRequest,
} from "./app-server-host-fixture.js";

type Fixture = ReturnType<typeof createFixture>;

/** The start of the boundary Desktop 26.1111 injects into every Side Chat. */
function boundary(threadId: string): string {
  return [
    "Side conversation boundary.",
    "Everything before this boundary is inherited history from the parent thread. It is reference context only. It is not your current task.",
    `Parent chat: ${JSON.stringify({ threadId, hostId: "local" })}`,
  ].join("  ");
}

async function call(
  fixture: Fixture,
  id: number,
  method: string,
  params: JsonObject,
): Promise<JsonObject> {
  writeRequest(fixture.desktopInput, { id, method, params });
  return fixture.collector.waitFor((message) => requestId(message, id));
}

function startedThreadId(message: JsonObject): unknown {
  if (message.method !== "thread/started") return undefined;
  return ((message.params as JsonObject | undefined)?.thread as JsonObject | undefined)?.id;
}

/** Like Claude Code, a new Session reports its Native identity only on its first Turn. */
function deferIdentity(fixture: Fixture): void {
  const open = fixture.adapter.open.bind(fixture.adapter);
  vi.spyOn(fixture.adapter, "open").mockImplementation(async (input) => {
    const result = await open(input);
    if (!result.ok) return result;
    const state = result.value.initialState;
    Object.defineProperty(result.value, "initialState", {
      value: { ...state, nativeRef: undefined },
    });
    const outputs = result.value.outputs;
    Object.defineProperty(result.value, "outputs", {
      value: (async function* (): AsyncGenerator<HarnessOutput> {
        for await (const output of outputs) {
          if (output.kind === "event" && output.event.type === "turn.started") {
            yield { kind: "event", event: { type: "session.state.changed", state } };
          }
          yield output;
        }
      })(),
    });
    return result;
  });
}

/** Desktop's persistent Side Chat: an attached Fork, then its boundary. */
async function openSideChat(fixture: Fixture, sourceId: string, id: number): Promise<string> {
  const forked = await call(fixture, id, "thread/fork", {
    threadId: sourceId,
    attachToSource: true,
    excludeTurns: true,
  });
  const thread = (forked.result as JsonObject | undefined)?.thread as JsonObject | undefined;
  expect(thread).toMatchObject({ attachedToThreadId: sourceId, forkedFromId: sourceId });
  if (typeof thread?.id !== "string") throw new Error("Missing Side Chat ID");
  const injected = await call(fixture, id + 1, "thread/inject_items", {
    threadId: thread.id,
    items: [
      {
        type: "message",
        role: "user",
        content: [{ type: "input_text", text: boundary(sourceId) }],
      },
    ],
  });
  expect(injected).toMatchObject({ result: {} });
  return thread.id;
}

/** Resumes a saved Native Session as a fresh Fake Session, as after a Host restart. */
class RestartedAdapter extends FakeHarnessAdapter {
  constructor(private readonly saved: ReadonlyMap<string, HostThreadSnapshot>) {
    super(harnessIdSchema.parse("pi"));
  }
  override async open(input: OpenSessionInput) {
    const snapshot = input.kind === "resume" && this.saved.get(input.nativeRef.nativeSessionId);
    if (input.kind !== "resume" || !snapshot) return super.open(input);
    const session = new FakeHarnessSession(
      this.harnessId,
      this.catalog,
      input.model,
      input.nativeRef,
      snapshot,
    );
    this.sessions.push(session);
    return { ok: true as const, value: session };
  }
}

describe("External Side Chats", () => {
  it("keeps inherited history as context and lists only the Side Chat's own Turns", async () => {
    const fixture = createFixture();
    let restarted: Fixture | undefined;
    try {
      const sourceId = await startExternalThread(fixture, "codexhost/pi-native", 1, {
        historyMode: "paginated",
      });
      await completePiTurn(fixture, sourceId, 2);
      const rejected = await call(fixture, 3, "thread/inject_items", {
        threadId: sourceId,
        items: [{ type: "function_call_output", call_id: "call", output: "result" }],
      });
      expect(rejected.error).toMatchObject({ code: -32602 });

      const sideChatId = await openSideChat(fixture, sourceId, 4);
      // Only its own Turns can be undone, and it has none yet.
      const undo = await call(fixture, 20, "thread/rollback", {
        threadId: sideChatId,
        numTurns: 1,
      });
      expect(undo.error).toMatchObject({ code: -32602 });
      const started = await call(fixture, 6, "turn/start", {
        threadId: sideChatId,
        input: [{ type: "text", text: "question" }],
      });
      const turnId = ((started.result as JsonObject).turn as JsonObject).id as string;
      const session = fixture.adapter.sessions[1];
      if (!session) throw new Error("Missing Side Chat Session");
      await fixture.collector.waitFor((message) => turnEvent(message, "turn/started", turnId));
      session.appendText("answer");
      session.succeedTurn();
      await fixture.collector.waitFor((message) => turnEvent(message, "turn/completed", turnId));
      const snapshot = await session.readSnapshot();
      if (!snapshot.ok) throw new Error("Missing Side Chat snapshot");
      // The Native Session keeps the inherited Turn; the boundary leads the first own input.
      expect(snapshot.value.turns.map(({ input }) => input[0]?.text)).toEqual([
        "synthetic",
        `${boundary(sourceId)}\n\nquestion`,
      ]);
      // Its first own message is its preview at once, not the inherited first message.
      const live = await call(fixture, 21, "thread/read", { threadId: sideChatId });
      expect(live.result).toMatchObject({ thread: { preview: "question" } });
      // Without excludeTurns, the fork response still lists no inherited Turn.
      const unexcluded = await call(fixture, 22, "thread/fork", {
        threadId: sourceId,
        attachToSource: true,
      });
      expect(unexcluded.result).toMatchObject({ thread: { turns: [], preview: "" } });

      const saved = await fixture.mappingStore.getThread(hostThreadIdSchema.parse(sideChatId));
      const nativeSessionId = saved?.nativeSessionRef?.nativeSessionId;
      if (!nativeSessionId) throw new Error("Missing Side Chat Native Session");
      await closeFixture(fixture);
      restarted = createFixture({
        mappingStoreDirectory: fixture.mappingStoreDirectory,
        externalAdapters: new Map([
          ["pi", new RestartedAdapter(new Map([[nativeSessionId, snapshot.value]]))],
        ]),
      });
      await restarted.ready;
      const listed = await call(restarted, 7, "thread/turns/list", {
        threadId: sideChatId,
        limit: 20,
        itemsView: "full",
      });
      const turns = (listed.result as JsonObject).data as JsonObject[];
      expect(turns.map(({ id }) => id)).toEqual([turnId]);
      const userMessage = (turns[0]?.items as JsonObject[]).find(
        (item) => item.type === "userMessage",
      );
      expect(userMessage?.content).toMatchObject([{ type: "text", text: "question" }]);
      const read = await call(restarted, 8, "thread/read", { threadId: sideChatId });
      expect(read.result).toMatchObject({ thread: { preview: "question" } });
    } finally {
      await stopFixture(restarted ?? fixture);
    }
  });

  it("does not replay an inherited plan when a Side Chat resumes", async () => {
    const fixture = createFixture();
    try {
      const sourceId = await startExternalThread(fixture, "codexhost/pi-native", 1, {
        historyMode: "paginated",
      });
      const turnId = await startPiTurn(fixture, sourceId, 2);
      const source = fixture.adapter.sessions[0];
      if (!source) throw new Error("Missing source Session");
      await fixture.collector.waitFor((message) => turnEvent(message, "turn/started", turnId));
      source.completeItem(
        source.startToolExecution("Todo", {
          todos: [{ content: "Parent task", status: "pending" }],
        }),
        { status: "succeeded" },
      );
      source.succeedTurn();
      await fixture.collector.waitFor((message) => turnEvent(message, "turn/completed", turnId));

      const sideChatId = await openSideChat(fixture, sourceId, 3);
      const sideChat = fixture.adapter.sessions[1];
      if (!sideChat) throw new Error("Missing Side Chat Session");
      sideChat.capabilities.persistentPlan = true;
      const before = fixture.collector.messages.length;
      const resumed = await call(fixture, 5, "thread/resume", {
        threadId: sideChatId,
        excludeTurns: true,
        initialTurnsPage: { limit: 5, itemsView: "full" },
      });
      expect(resumed.result).toMatchObject({
        thread: { turns: [] },
        initialTurnsPage: { data: [] },
      });
      // Order the notification stream after the resume.
      await call(fixture, 6, "thread/read", { threadId: sideChatId });
      expect(fixture.collector.messages.slice(before)).not.toContainEqual(
        expect.objectContaining({ method: "turn/plan/updated" }),
      );
    } finally {
      await stopFixture(fixture);
    }
  });

  it("opens a Side Chat while the source's first Turn runs, with no inherited history", async () => {
    const fixture = createFixture();
    try {
      const sourceId = await startExternalThread(fixture, "codexhost/pi-native", 1, {
        historyMode: "paginated",
      });
      const sourceTurnId = await startPiTurn(fixture, sourceId, 2);
      await fixture.collector.waitFor((message) =>
        turnEvent(message, "turn/started", sourceTurnId),
      );

      // As in native Codex, the fork carries completed history only: here, none.
      deferIdentity(fixture);
      const sideChatId = await openSideChat(fixture, sourceId, 3);
      const started = await call(fixture, 5, "turn/start", {
        threadId: sideChatId,
        input: [{ type: "text", text: "question" }],
      });
      const turnId = ((started.result as JsonObject).turn as JsonObject).id as string;
      const [source, sideChat] = fixture.adapter.sessions;
      if (!source || !sideChat) throw new Error("Missing Fake Sessions");
      await fixture.collector.waitFor((message) => turnEvent(message, "turn/started", turnId));
      sideChat.appendText("answer");
      sideChat.succeedTurn();
      await fixture.collector.waitFor((message) => turnEvent(message, "turn/completed", turnId));
      const snapshot = await sideChat.readSnapshot();
      if (!snapshot.ok) throw new Error("Missing Side Chat snapshot");
      expect(snapshot.value.turns.map(({ input }) => input[0]?.text)).toEqual([
        `${boundary(sourceId)}\n\nquestion`,
      ]);
      // A temporary Side Chat is an ephemeral fork; other forks still need a completed Turn.
      const temporary = await call(fixture, 6, "thread/fork", {
        threadId: sourceId,
        ephemeral: true,
        excludeTurns: true,
      });
      expect(temporary.result).toMatchObject({ thread: { id: expect.any(String) } });
      // As in native Codex, only the temporary Side Chat is announced as a started Thread.
      const temporaryId = ((temporary.result as JsonObject).thread as JsonObject).id;
      await fixture.collector.waitFor((message) => startedThreadId(message) === temporaryId);
      expect(fixture.collector.messages.map(startedThreadId)).not.toContain(sideChatId);
      const plain = await call(fixture, 7, "thread/fork", { threadId: sourceId });
      expect(plain.error).toMatchObject({ code: -32080 });

      source.succeedTurn();
      await fixture.collector.waitFor((message) =>
        turnEvent(message, "turn/completed", sourceTurnId),
      );
    } finally {
      await stopFixture(fixture);
    }
  });

  it("undoes only a Side Chat's own Turns and answers with them alone", async () => {
    const fixture = createFixture({
      externalAdapters: new Map([["pi", rollbackCapableAdapter()]]),
    });
    try {
      const sourceId = await startExternalThread(fixture, "codexhost/pi-native", 1, {
        historyMode: "paginated",
      });
      await completePiTurn(fixture, sourceId, 2);
      const sideChatId = await openSideChat(fixture, sourceId, 3);
      const firstTurnId = await completePiTurn(fixture, sideChatId, 5, 1);
      await completePiTurn(fixture, sideChatId, 6, 1);
      const undone = await call(fixture, 7, "thread/rollback", {
        threadId: sideChatId,
        numTurns: 1,
      });
      expect(((undone.result as JsonObject).thread as JsonObject).turns).toMatchObject([
        { id: firstTurnId },
      ]);
      // One more than its own Turn would reach the history it inherited.
      const tooFar = await call(fixture, 8, "thread/rollback", {
        threadId: sideChatId,
        numTurns: 2,
      });
      expect(tooFar.error).toMatchObject({ code: -32602 });
    } finally {
      await stopFixture(fixture);
    }
  });

  it.each(["cancellation", "session fault"])(
    "keeps Side Chat follow-ups after %s until explicitly removed, even without resume",
    async (outcome) => {
      const fixture = createFixture();
      try {
        const parentId = await startExternalThread(fixture, "codexhost/pi-native", 1, {
          historyMode: "paginated",
        });
        await completePiTurn(fixture, parentId, 2);
        const threadId = await openSideChat(fixture, parentId, 3);
        const turnId = await startPiTurn(fixture, threadId, 5);
        await fixture.collector.waitFor((message) => turnEvent(message, "turn/started", turnId));
        const added = await call(fixture, 6, "thread/queue/add", {
          threadId,
          input: [{ type: "text", text: "after stop" }],
        });
        const { queuedSubmission } = added.result as { queuedSubmission: { id: string } };
        const session = fixture.adapter.sessions[1]!;
        const open = vi.spyOn(fixture.adapter, "open").mockResolvedValue({
          ok: false,
          error: { code: "unavailable", message: "Cannot resume", retryable: false },
        });
        if (outcome === "session fault") {
          const close = vi.spyOn(session, "close");
          session.fault({ code: "nativeFailure", message: "Session lost", retryable: false });
          await vi.waitFor(() => expect(close).toHaveBeenCalledOnce());
        } else {
          const execute = vi.spyOn(session, "execute");
          writeRequest(fixture.desktopInput, {
            id: 7,
            method: "turn/interrupt",
            params: { threadId, turnId },
          });
          await vi.waitFor(() =>
            expect(execute).toHaveBeenCalledWith({ type: "turn.cancel", turnId }),
          );
          session.completeCancellation();
        }
        await fixture.collector.waitFor((message) => turnEvent(message, "turn/completed", turnId));
        const guarded = (mode: string, parent = parentId) =>
          fixture.host.handleClientRequest("codexhost/thread/sideChat/delete", {
            threadId,
            parentId: parent,
            archived: false,
            mode,
          });
        const remove = (queuedSubmissionId: string) =>
          fixture.host.handleClientRequest("thread/queue/delete", { threadId, queuedSubmissionId });
        expect(await call(fixture, 8, "thread/delete", { threadId })).toMatchObject({
          error: { code: -32072 },
        });
        expect(await guarded("check")).toMatchObject({ error: { code: -32072 } });
        expect(await call(fixture, 9, "thread/queue/list", { threadId })).toMatchObject({
          result: { data: [{ id: queuedSubmission.id }] },
        });
        expect(await remove("wrong")).toMatchObject({ result: { deleted: false } });
        expect(await guarded("delete")).toMatchObject({ error: { code: -32072 } });
        expect(await remove(queuedSubmission.id)).toMatchObject({ result: { deleted: true } });
        expect(
          await fixture.host.handleClientRequest("thread/queue/list", { threadId }),
        ).toMatchObject({
          result: { data: [] },
        });
        expect(await guarded("delete", "wrong")).toMatchObject({ error: { code: -32602 } });
        expect(await guarded("check")).toMatchObject({ result: { ready: true } });
        expect(await guarded("delete")).toMatchObject({ result: { deleted: true } });
        expect(open).not.toHaveBeenCalled();
      } finally {
        await stopFixture(fixture);
      }
    },
  );

  it("deletes a loaded Side Chat before the first Turn assigns a native ID", async () => {
    const fixture = createFixture();
    try {
      const parentId = await startExternalThread(fixture, "codexhost/pi-native", 1, {
        historyMode: "paginated",
      });
      deferIdentity(fixture);
      const threadId = await startExternalThread(fixture, "codexhost/pi-native", 2, {
        historyMode: "paginated",
        ephemeral: false,
        attachedToThreadId: parentId,
      });
      const id = hostThreadIdSchema.parse(threadId);
      expect(await fixture.mappingStore.getThread(id)).toMatchObject({ state: "creating" });
      const target = { parentId, threadId, archived: false };
      const method = "codexhost/thread/sideChat/delete";
      expect(
        await fixture.host.handleClientRequest("thread/inject_items", {
          threadId,
          items: [{ type: "message", role: "user", content: [{ type: "input_text", text: "c" }] }],
        }),
      ).toMatchObject({ result: {} });
      expect(
        await fixture.host.handleClientRequest(method, { threadId: parentId, mode: "checkParent" }),
      ).toMatchObject({ error: { code: -32602 } });
      expect(
        await fixture.host.handleClientRequest(method, { ...target, mode: "check" }),
      ).toMatchObject({ result: { ready: true } });
      expect(
        await fixture.host.handleClientRequest(method, { ...target, mode: "delete" }),
      ).toMatchObject({ result: { deleted: true } });
      expect(
        await fixture.host.handleClientRequest(method, { threadId: parentId, mode: "checkParent" }),
      ).toMatchObject({ result: { ready: true } });
      expect(await fixture.mappingStore.getThread(id)).toBeNull();
    } finally {
      await stopFixture(fixture);
    }
  });

  it("rejects an injection submitted behind deletion of the same Side Chat", async () => {
    const fixture = createFixture();
    try {
      const parentId = await startExternalThread(fixture, "codexhost/pi-native", 1, {
        historyMode: "paginated",
      });
      await completePiTurn(fixture, parentId, 2);
      const threadId = await openSideChat(fixture, parentId, 3);
      const [removed, injected] = await Promise.all([
        fixture.host.handleClientRequest("codexhost/thread/sideChat/delete", {
          threadId,
          parentId,
          archived: false,
          mode: "delete",
        }),
        fixture.host.handleClientRequest("thread/inject_items", {
          threadId,
          items: [
            { type: "message", role: "user", content: [{ type: "input_text", text: "late" }] },
          ],
        }),
      ]);
      expect(removed).toMatchObject({ result: { deleted: true } });
      expect(injected).toHaveProperty("error");
      expect(fixture.official.stdin.readableLength).toBe(0);
    } finally {
      await stopFixture(fixture);
    }
  });

  it("revalidates the confirmed archive state for each Side Chat write", async () => {
    const fixture = createFixture();
    try {
      const parentId = await startExternalThread(fixture, "codexhost/pi-native", 1, {
        historyMode: "paginated",
      });
      await completePiTurn(fixture, parentId, 2);
      const threadId = await openSideChat(fixture, parentId, 3);
      const guarded = (mode: string, archived?: boolean) =>
        fixture.host.handleClientRequest("codexhost/thread/sideChat/delete", {
          threadId,
          parentId,
          mode,
          archived,
        });
      expect(await guarded("check", false)).toMatchObject({ result: { ready: true } });
      expect(await call(fixture, 5, "thread/archive", { threadId })).toMatchObject({ result: {} });
      expect(await guarded("delete", false)).toMatchObject({ error: { code: -32602 } });
      expect(await guarded("check")).toMatchObject({ error: { code: -32602 } });
      expect(await guarded("check", true)).toMatchObject({ result: { ready: true } });
      expect(await call(fixture, 6, "thread/unarchive", { threadId })).toHaveProperty("result");
      expect(await guarded("delete", true)).toMatchObject({ error: { code: -32602 } });
      expect(await guarded("delete", false)).toMatchObject({ result: { deleted: true } });
    } finally {
      await stopFixture(fixture);
    }
  });

  it.each(["local", "broker"])(
    "checks %s background work before preflight and deletion",
    async (kind) => {
      const fixture = createFixture();
      try {
        const parentId = await startExternalThread(fixture, "codexhost/pi-native", 1, {
          historyMode: "paginated",
        });
        await completePiTurn(fixture, parentId, 2);
        const threadId = await openSideChat(fixture, parentId, 3);
        await completePiTurn(fixture, threadId, 5, 1);
        const session = fixture.adapter.sessions[1]!;
        const realClose = session.close.bind(session);
        const close = vi.spyOn(session, "close");
        const hasBackgroundWork = vi.fn(() => true);
        Object.assign(
          session,
          kind === "broker"
            ? { readBackgroundWork: async () => hasBackgroundWork() }
            : { hasBackgroundWork },
        );
        const guarded = (mode: string) =>
          fixture.host.handleClientRequest("codexhost/thread/sideChat/delete", {
            threadId,
            parentId,
            archived: false,
            mode,
          });
        expect(
          await call(fixture, 6, "thread/read", { threadId, includeTurns: false }),
        ).toMatchObject({
          result: { thread: { status: { type: "idle" } } },
        });
        expect(await guarded("check")).toMatchObject({ error: { code: -32072 } });
        hasBackgroundWork.mockReturnValue(false);
        expect(await guarded("check")).toMatchObject({ result: { ready: true } });
        hasBackgroundWork.mockReturnValue(true);
        expect(await guarded("delete")).toMatchObject({ error: { code: -32072 } });
        if (kind === "broker") {
          hasBackgroundWork.mockImplementationOnce(() => {
            throw new Error("Broker disconnected");
          });
          expect(await guarded("delete")).toMatchObject({ error: { code: -32072 } });
        }
        expect(close).not.toHaveBeenCalled();
        hasBackgroundWork.mockReturnValue(false);
        if (kind === "broker") {
          vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
          const releaseGate = Promise.withResolvers<void>();
          close.mockImplementationOnce(async () => {
            hasBackgroundWork.mockImplementation(() => {
              throw new Error("Broker session is closed");
            });
            await releaseGate.promise;
            await realClose();
          });
          const firstDelete = guarded("delete");
          await vi.waitFor(() => expect(close).toHaveBeenCalledOnce());
          await vi.advanceTimersByTimeAsync(60_000);
          expect(await firstDelete).toMatchObject({ error: { code: -32075 } });
          releaseGate.resolve();
          await Promise.resolve();
          await Promise.resolve();
        }
        expect(await guarded("delete")).toMatchObject({ result: { deleted: true } });
        expect(close).toHaveBeenCalledOnce();
      } finally {
        vi.useRealTimers();
        await stopFixture(fixture);
      }
    },
  );

  it("attaches only to persistent paginated sources and deletes a source after its Side Chats", async () => {
    const fixture = createFixture();
    try {
      const legacyId = await startPiThread(fixture);
      await completePiTurn(fixture, legacyId, 2);
      const legacy = await call(fixture, 3, "thread/fork", {
        threadId: legacyId,
        attachToSource: true,
      });
      expect(legacy.error).toMatchObject({ code: -32602 });
      const ephemeralId = await startExternalThread(fixture, "codexhost/pi-native", 11, {
        historyMode: "paginated",
        ephemeral: true,
      });
      const ephemeral = await call(fixture, 12, "thread/fork", {
        threadId: ephemeralId,
        attachToSource: true,
      });
      expect(ephemeral.error).toMatchObject({ code: -32602 });

      const sourceId = await startExternalThread(fixture, "codexhost/pi-native", 4, {
        historyMode: "paginated",
      });
      await completePiTurn(fixture, sourceId, 5, 2);
      const checkParent = (threadId: string) =>
        fixture.host.handleClientRequest("codexhost/thread/sideChat/delete", {
          threadId,
          mode: "checkParent",
        });
      expect(await checkParent(sourceId)).toMatchObject({ result: { ready: true } });
      const sideChatId = await openSideChat(fixture, sourceId, 6);
      expect(await checkParent(sourceId)).toMatchObject({ error: { code: -32602 } });
      expect(await checkParent(sideChatId)).toMatchObject({ error: { code: -32602 } });
      expect(
        await fixture.host.handleClientRequest("codexhost/thread/sideChat/delete", {
          threadId: sourceId,
          mode: "delete",
        }),
      ).toMatchObject({ error: { code: -32602 } });
      expect((await call(fixture, 8, "thread/delete", { threadId: sourceId })).error).toMatchObject(
        { code: -32602 },
      );
      const turnId = await startPiTurn(fixture, sideChatId, 13);
      await fixture.collector.waitFor((message) => turnEvent(message, "turn/started", turnId));
      expect(
        await fixture.host.handleClientRequest("thread/delete", { threadId: sideChatId }),
      ).toMatchObject({ error: { code: -32072 } });
      fixture.adapter.sessions[3]!.succeedTurn();
      await fixture.collector.waitFor((message) => turnEvent(message, "turn/completed", turnId));
      expect(await call(fixture, 9, "thread/delete", { threadId: sideChatId })).toMatchObject({
        result: {},
      });
      // A Side Chat that never became ready is not listed, so it cannot block its source.
      await fixture.mappingStore.createProvisional({
        hostThreadId: hostThreadIdSchema.parse("unfinished-side-chat"),
        createRequestId: "unfinished-side-chat",
        harnessId: harnessIdSchema.parse("pi"),
        cwd: "/synthetic",
        transportModelId: "codexhost/pi-native",
        ephemeral: false,
        historyMode: "paginated",
        attachedToThreadId: hostThreadIdSchema.parse(sourceId),
      });
      expect(await call(fixture, 10, "thread/delete", { threadId: sourceId })).toMatchObject({
        result: {},
      });
    } finally {
      await stopFixture(fixture);
    }
  });

  it("hides inherited source Turns during cold history reads of an idle-released Side Chat", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
    const fixture = createFixture();
    try {
      const sourceId = await startExternalThread(fixture, "codexhost/pi-native", 1, {
        historyMode: "paginated",
      });
      await completePiTurn(fixture, sourceId, 2);
      const sideChatId = await openSideChat(fixture, sourceId, 3);
      const sideChat = fixture.adapter.sessions[1];
      if (!sideChat) throw new Error("Missing Side Chat Session");
      const snapshot = await sideChat.readSnapshot();
      if (!snapshot.ok) throw new Error(snapshot.error.message);
      expect(snapshot.value.turns.length).toBeGreaterThan(0);

      await call(fixture, 5, "codexhost/settings/idle-release/set", {
        enabled: true,
        timeoutMinutes: 10,
      });
      await vi.advanceTimersByTimeAsync(11 * 60_000);
      expect(await call(fixture, 6, "codexhost/sessions/loaded/list", {})).toMatchObject({
        result: [],
      });

      const open = vi.spyOn(fixture.adapter, "open");
      fixture.adapter.readSnapshot = vi.fn(async () => snapshot);

      const listed = await call(fixture, 7, "thread/turns/list", { threadId: sideChatId });
      expect(listed.result).toMatchObject({ data: [] });
      expect(open).not.toHaveBeenCalled();
    } finally {
      await stopFixture(fixture);
      vi.useRealTimers();
    }
  });

  it("keeps true attachment and delegation across Host restart while projecting Desktop watch children under confirmed sources", async () => {
    const mappingStoreDirectory = mkdtempSync(path.join(tmpdir(), "codexhost-sidechat-restart-"));
    const agAdapter = new FakeHarnessAdapter(harnessIdSchema.parse("antigravity"));
    const makeAdapters = (antigravityAdapter = agAdapter) =>
      new Map([
        [harnessIdSchema.parse("antigravity"), antigravityAdapter],
        [
          harnessIdSchema.parse("deepseek-harness"),
          new FakeHarnessAdapter(harnessIdSchema.parse("deepseek-harness")),
        ],
      ]);
    const officialReads: string[] = [];
    const attachOfficialResponder = (fixture: Fixture) => {
      let buffer = "";
      fixture.official.stdin.on("data", (chunk: Buffer | string) => {
        buffer += String(chunk);
        while (buffer.includes("\n")) {
          const newline = buffer.indexOf("\n");
          const line = buffer.slice(0, newline).trim();
          buffer = buffer.slice(newline + 1);
          if (!line) continue;
          const request = JSON.parse(line) as {
            id?: unknown;
            method?: string;
            params?: JsonObject;
          };
          if (request.id === undefined || !request.method) continue;
          if (request.method === "initialize") {
            fixture.official.stdout.write(`${JSON.stringify({ id: request.id, result: {} })}\n`);
            continue;
          }
          if (request.method === "threadSection/list") {
            fixture.official.stdout.write(
              `${JSON.stringify({
                id: request.id,
                result: {
                  data: [{ id: PINNED_THREAD_SECTION_ID, name: "Pinned", appearance: null }],
                  nextCursor: null,
                },
              })}\n`,
            );
            continue;
          }
          if (request.method === "thread/list") {
            const data =
              request.params?.sectionId === PINNED_THREAD_SECTION_ID
                ? []
                : [
                    {
                      id: "codex-delegated-child",
                      createdAt: 1_700_000_000,
                      updatedAt: 1_700_000_000,
                      cwd: "/synthetic",
                    },
                  ];
            fixture.official.stdout.write(
              `${JSON.stringify({
                id: request.id,
                result: {
                  data,
                  nextCursor: null,
                },
              })}\n`,
            );
            continue;
          }
          if (request.method === "thread/read") {
            const threadId = String(request.params?.threadId ?? "");
            officialReads.push(threadId);
            const reply =
              threadId === "codex-delegated-child"
                ? {
                    id: request.id,
                    result: {
                      thread: {
                        id: threadId,
                        status: { type: "idle" },
                        updatedAt: 1_700_000_000,
                      },
                    },
                  }
                : { id: request.id, error: { code: -32600, message: "Thread not found" } };
            fixture.official.stdout.write(`${JSON.stringify(reply)}\n`);
            continue;
          }
          fixture.official.stdout.write(`${JSON.stringify({ id: request.id, result: {} })}\n`);
        }
      });
    };
    const initialize = async (fixture: Fixture) => {
      await fixture.ready;
      expect(
        await call(fixture, 0, "initialize", {
          clientInfo: { name: "side-chat-test", version: "1" },
          capabilities: { experimentalApi: true },
        }),
      ).toHaveProperty("result");
    };
    const first = createFixture({
      mappingStoreDirectory,
      externalAdapters: makeAdapters(),
    });
    attachOfficialResponder(first);
    let agMainId: string;
    let agSecondId: string;
    let sideChatId: string;
    let emptySideChatId: string;
    let normalForkId: string;
    let dsChildId: string;
    let dsForkChildId: string;
    const codexChildId = "codex-delegated-child";

    try {
      await initialize(first);
      agMainId = await startExternalThread(first, "codexhost/antigravity-native", 1, {
        historyMode: "paginated",
      });
      const turnId = await startPiTurn(first, agMainId, 3);
      await first.collector.waitFor((message) => turnEvent(message, "turn/started", turnId));
      const agSession = agAdapter.sessions[0];
      if (!agSession) throw new Error("Missing Antigravity session");
      agSession.appendText("main answer");
      agSession.succeedTurn();
      await first.collector.waitFor((message) => turnEvent(message, "turn/completed", turnId));

      agSecondId = await startExternalThread(first, "codexhost/antigravity-native", 4, {
        historyMode: "paginated",
      });
      sideChatId = await openSideChat(first, agMainId, 10);
      emptySideChatId = await openSideChat(first, agSecondId, 20);

      const normalFork = await call(first, 30, "thread/fork", { threadId: agMainId });
      const normalForkThread = (normalFork.result as JsonObject | undefined)?.thread as
        JsonObject | undefined;
      if (typeof normalForkThread?.id !== "string") throw new Error("Missing normal fork ID");
      normalForkId = normalForkThread.id;
      expect(normalForkThread.attachedToThreadId).toBeUndefined();

      dsChildId = await startExternalThread(first, "codexhost/deepseek-harness-native", 40, {
        historyMode: "paginated",
      });
      dsForkChildId = await startExternalThread(first, "codexhost/deepseek-harness-native", 50, {
        historyMode: "paginated",
      });

      await first.mappingStore.createDelegation({
        delegationId: hostThreadIdSchema.parse("deleg-sidechat-codex"),
        parentHostThreadId: hostThreadIdSchema.parse(sideChatId),
        childHostThreadId: hostThreadIdSchema.parse(codexChildId),
        sourceHarnessId: harnessIdSchema.parse("antigravity"),
        targetHarnessId: harnessIdSchema.parse("codex"),
        taskDigest: "a".repeat(64),
      });
      await first.mappingStore.createDelegation({
        delegationId: hostThreadIdSchema.parse("deleg-sidechat-deepseek"),
        parentHostThreadId: hostThreadIdSchema.parse(sideChatId),
        childHostThreadId: hostThreadIdSchema.parse(dsChildId),
        sourceHarnessId: harnessIdSchema.parse("antigravity"),
        targetHarnessId: harnessIdSchema.parse("deepseek-harness"),
        taskDigest: "b".repeat(64),
      });
      await first.mappingStore.createDelegation({
        delegationId: hostThreadIdSchema.parse("deleg-fork-deepseek"),
        parentHostThreadId: hostThreadIdSchema.parse(normalForkId),
        childHostThreadId: hostThreadIdSchema.parse(dsForkChildId),
        sourceHarnessId: harnessIdSchema.parse("antigravity"),
        targetHarnessId: harnessIdSchema.parse("deepseek-harness"),
        taskDigest: "c".repeat(64),
      });
    } finally {
      await closeFixture(first);
    }

    const restarted = createFixture({
      mappingStoreDirectory,
      externalAdapters: makeAdapters(new FakeHarnessAdapter(harnessIdSchema.parse("antigravity"))),
    });
    attachOfficialResponder(restarted);
    try {
      await initialize(restarted);
      const listed = await call(restarted, 100, "thread/list", {});
      expect(listed).not.toHaveProperty("error");
      const listedIds = ((listed.result as JsonObject).data as JsonObject[]).map((item) => item.id);
      expect(listedIds).toEqual(
        expect.arrayContaining([
          agMainId,
          agSecondId,
          normalForkId,
          codexChildId,
          dsChildId,
          dsForkChildId,
        ]),
      );
      expect(listedIds).not.toContain(sideChatId);
      expect(listedIds).not.toContain(emptySideChatId);

      // Web/CLI read preserves raw delegation parent (sideChatId) while keeping attachment accurate.
      const webTree = await call(restarted, 101, "codexhost/thread/tree/read", {});
      expect(webTree).not.toHaveProperty("error");
      const clientTree = clientThreadTreeSchema.parse(webTree.result);
      expect(clientTree.parents[codexChildId]).toBe(sideChatId);
      expect(clientTree.parents[dsChildId]).toBe(sideChatId);
      expect(clientTree.parents[dsForkChildId]).toBe(normalForkId);

      // Desktop watch projects Side Chat children directly onto their confirmed main source and hides empty Side Chats.
      const watchReply = await call(restarted, 102, THREAD_TREE_WATCH_METHOD, {});
      const { snapshot: desktopSnapshot } = threadTreeWatchResultSchema.parse(watchReply.result);
      expect(desktopSnapshot.parents[codexChildId]).toBe(agMainId);
      expect(desktopSnapshot.parents[dsChildId]).toBe(agMainId);
      expect(desktopSnapshot.parents[dsForkChildId]).toBe(normalForkId);
      expect(desktopSnapshot.delegations[codexChildId]).toBeDefined();
      expect(desktopSnapshot.delegations[dsChildId]).toBeDefined();
      expect(desktopSnapshot.delegations[dsForkChildId]).toBeDefined();
      expect(Object.keys(desktopSnapshot.nodes)).not.toContain(sideChatId);
      expect(Object.keys(desktopSnapshot.nodes)).not.toContain(emptySideChatId);
      expect(Object.keys(desktopSnapshot.parents)).not.toContain(sideChatId);

      // Reading the Side Chat metadata keeps attachedToThreadId intact without re-reading the delegated Codex child.
      const readsBefore = officialReads.filter((id) => id === codexChildId).length;
      expect(readsBefore).toBeGreaterThan(0);
      const sideChatRead = await call(restarted, 103, "thread/read", {
        threadId: sideChatId,
        includeTurns: false,
      });
      expect((sideChatRead.result as JsonObject).thread).toMatchObject({
        id: sideChatId,
        attachedToThreadId: agMainId,
      });
      expect(officialReads.filter((id) => id === codexChildId).length).toBe(readsBefore);
    } finally {
      await stopFixture(restarted);
      rmSync(mappingStoreDirectory, { recursive: true, force: true });
    }
  });

  it("supports starting an attached external Side Chat via thread/start with inheritedTurnCount 0", async () => {
    const fixture = createFixture();
    fixture.official.stdin.on("data", (chunk: Buffer | string) => {
      for (const line of String(chunk).split("\n")) {
        if (!line.trim()) continue;
        const request = JSON.parse(line) as { id?: number | string; method?: string };
        if (request.id === undefined) continue;
        if (request.method === "thread/list") {
          fixture.official.stdout.write(
            `${JSON.stringify({ id: request.id, result: { data: [], nextCursor: null } })}\n`,
          );
        } else {
          fixture.official.stdout.write(`${JSON.stringify({ id: request.id, result: {} })}\n`);
        }
      }
    });
    try {
      const parentId = await startExternalThread(fixture, "codexhost/pi-native", 1, {
        historyMode: "paginated",
      });
      const rejectedLegacy = await call(fixture, 2, "thread/start", {
        cwd: process.cwd(),
        model: "codexhost/pi-native",
        attachedToThreadId: parentId,
      });
      expect(rejectedLegacy.error).toMatchObject({ code: -32602 });

      const started = await call(fixture, 3, "thread/start", {
        cwd: process.cwd(),
        model: "codexhost/pi-native",
        historyMode: "paginated",
        ephemeral: false,
        attachedToThreadId: parentId,
      });
      const sideChatThread = (started.result as JsonObject | undefined)?.thread as
        JsonObject | undefined;
      expect(sideChatThread).toMatchObject({
        attachedToThreadId: parentId,
      });
      const sideChatId = String(sideChatThread?.id ?? "");
      expect(sideChatId.length).toBeGreaterThan(0);

      const stored = await fixture.mappingStore.getThread(hostThreadIdSchema.parse(sideChatId));
      expect(stored).toMatchObject({
        attachedToThreadId: parentId,
        inheritedTurnCount: 0,
      });

      const topLevel = await call(fixture, 4, "thread/list", {
        archived: false,
        modelProviders: ["codexhost"],
      });
      const topIds = ((topLevel.result as JsonObject).data as JsonObject[]).map((row) => row.id);
      expect(topIds).toContain(parentId);
      expect(topIds).not.toContain(sideChatId);

      const attached = await call(fixture, 5, "thread/list", {
        attachedToThreadId: parentId,
        archived: false,
        modelProviders: ["codexhost"],
      });
      const attachedIds = ((attached.result as JsonObject).data as JsonObject[]).map(
        (row) => row.id,
      );
      expect(attachedIds).toContain(sideChatId);
    } finally {
      await stopFixture(fixture);
    }
  });

  it("rejects attachedToThreadId + projectlessWorkspace before allocating a directory", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "side-chat-projectless-"));
    const fixture = createFixture({ environment: { HOME: home, USERPROFILE: home } });
    try {
      const parentId = await startExternalThread(fixture, "codexhost/pi-native", 1, {
        historyMode: "paginated",
      });
      const rootDir = path.join(home, "Documents", "Codex");
      const beforeEntries = (() => {
        try {
          return readdirSync(rootDir);
        } catch {
          return [];
        }
      })();
      const rejected = await call(fixture, 2, "thread/start", {
        model: "codexhost/pi-native",
        historyMode: "paginated",
        attachedToThreadId: parentId,
        projectlessWorkspace: { prompt: "should not allocate" },
      });
      expect(rejected.error).toMatchObject({ code: -32602 });
      const afterEntries = (() => {
        try {
          return readdirSync(rootDir);
        } catch {
          return [];
        }
      })();
      expect(afterEntries).toEqual(beforeEntries);
    } finally {
      await stopFixture(fixture);
      rmSync(home, { recursive: true, force: true });
    }
  });
});
