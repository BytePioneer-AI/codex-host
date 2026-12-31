import { randomUUID } from "node:crypto";

import { describe, expect, it, vi } from "vitest";
import type { JsonObject } from "@codexhost/protocol-core";
import type { FakeHarnessSession } from "@codexhost/harness-adapter/testing";
import {
  DELEGATION_READ_METHOD,
  harnessIdSchema,
  hostItemIdSchema,
  hostThreadIdSchema,
  hostTurnIdSchema,
  type HostItemId,
  type HostTurnId,
  LOADED_SESSIONS_METHOD,
  nativeSessionRefSchema,
} from "@codexhost/shared-contracts";

import {
  createFixture,
  method,
  requestId,
  startPiThread,
  startPiTurn,
  stopFixture,
  turnEvent,
  writeRequest,
} from "./app-server-host-fixture.js";

type Fixture = ReturnType<typeof createFixture>;

function responseItems(response: JsonObject): JsonObject[] {
  const result = (response.result ?? {}) as JsonObject;
  const thread = (result.thread ?? {}) as JsonObject;
  const turns = (thread.turns ?? []) as JsonObject[];
  return turns.flatMap((turn) => (turn.items ?? []) as JsonObject[]);
}

async function clean(fixture: Fixture, threadId: string, id: number): Promise<JsonObject> {
  writeRequest(fixture.desktopInput, {
    id,
    method: "thread/backgroundTerminals/clean",
    params: { threadId },
  });
  const response = await fixture.collector.waitFor((message) => requestId(message, id));
  return (response ?? {}) as JsonObject;
}

async function readHistory(fixture: Fixture, threadId: string, id: number): Promise<JsonObject[]> {
  writeRequest(fixture.desktopInput, {
    id,
    method: "thread/read",
    params: { threadId, includeTurns: true },
  });
  const response = await fixture.collector.waitFor((message) => requestId(message, id));
  return responseItems(response as JsonObject).filter((item) => item.type === "commandExecution");
}

interface DetachedCommand {
  session: FakeHarnessSession;
  turnId: HostTurnId;
  itemId: HostItemId;
}

/** Runs one Turn whose command detaches; the Turn completes while it runs. */
async function startDetachedTurn(
  fixture: Fixture,
  threadId: string,
  id: number,
): Promise<DetachedCommand> {
  const turnId = await startPiTurn(fixture, threadId, id);
  const session = fixture.adapter.sessions[0];
  if (!session) throw new Error("Fake Pi Session was not opened");
  const itemId = session.startCommandExecution("sleep 100");
  session.detachItem(itemId);
  session.appendText("done");
  session.succeedTurn();
  await fixture.collector.waitFor((message) => turnEvent(message, "turn/completed", turnId));
  return { session, turnId: hostTurnIdSchema.parse(turnId), itemId };
}

function appendOutput({ session, turnId, itemId }: DetachedCommand, text: string): void {
  session.emitEvent({
    type: "item.updated",
    turnId,
    itemId,
    update: { type: "output.append", text },
  });
}

function settle({ session, turnId, itemId }: DetachedCommand): void {
  session.emitEvent({
    type: "item.completed",
    turnId,
    snapshot: {
      item: { type: "commandExecution", itemId, command: "sleep 100", cwd: "/synthetic" },
      outcome: { status: "succeeded" },
    },
  });
}

function completedItem(fixture: Fixture, itemId: HostItemId): Promise<JsonObject> {
  return fixture.collector.waitFor(
    (message) =>
      message.method === "item/completed" &&
      ((message.params as JsonObject)?.item as JsonObject | undefined)?.id === itemId,
  );
}

describe("AppServerHost background terminals", () => {
  it.each(["completed", "failed"])(
    "keeps a detached command Item alive across its Turn and settles it as %s",
    async (status) => {
      const fixture = createFixture();
      try {
        const threadId = await startPiThread(fixture);
        const command = await startDetachedTurn(fixture, threadId, 2);

        // The Turn completed; output and completion still arrive on it.
        appendOutput(command, "ready\n");
        await fixture.collector.waitFor(
          (message) =>
            message.method === "item/commandExecution/outputDelta" &&
            (message.params as JsonObject)?.itemId === command.itemId,
        );
        if (status === "completed") {
          settle(command);
        } else {
          command.session.emitEvent({
            type: "session.faulted",
            error: { code: "unavailable", message: "Connection closed", retryable: true },
          });
        }
        const completed = await completedItem(fixture, command.itemId);
        expect((completed.params as JsonObject)?.item).toMatchObject({
          id: command.itemId,
          type: "commandExecution",
          status,
        });
      } finally {
        await stopFixture(fixture);
      }
    },
  );

  it("overlays an unsettled background command onto served history until it settles", async () => {
    const fixture = createFixture();
    try {
      const threadId = await startPiThread(fixture);
      const command = await startDetachedTurn(fixture, threadId, 2);
      appendOutput(command, "ready\n");

      expect(await readHistory(fixture, threadId, 3)).toMatchObject([
        { id: command.itemId, status: "inProgress", aggregatedOutput: "ready\n" },
      ]);

      settle(command);
      await completedItem(fixture, command.itemId);
      expect(await readHistory(fixture, threadId, 4)).toMatchObject([
        { id: command.itemId, status: "completed" },
      ]);
    } finally {
      await stopFixture(fixture);
    }
  });

  it("appends an unsettled background command that history does not contain", async () => {
    const fixture = createFixture();
    try {
      const threadId = await startPiThread(fixture);
      const command = await startDetachedTurn(fixture, threadId, 2);
      const readSnapshot = command.session.readSnapshot.bind(command.session);
      command.session.readSnapshot = async () => {
        const snapshot = await readSnapshot();
        if (!snapshot.ok) return snapshot;
        const turns = snapshot.value.turns.map((turn) => ({
          ...turn,
          items: turn.items.filter(({ item }) => item.itemId !== command.itemId),
        }));
        return { ...snapshot, value: { ...snapshot.value, turns } };
      };

      expect(await readHistory(fixture, threadId, 3)).toMatchObject([
        { id: command.itemId, status: "inProgress" },
      ]);
    } finally {
      await stopFixture(fixture);
    }
  });

  it("stops background terminals only through a loaded Session that supports it", async () => {
    const fixture = createFixture();
    try {
      await fixture.ready;
      // A stored Thread with no loaded Session has no background terminals.
      const record = await fixture.mappingStore.createProvisional({
        hostThreadId: hostThreadIdSchema.parse(randomUUID()),
        createRequestId: "synthetic-background-clean",
        harnessId: harnessIdSchema.parse("pi"),
        cwd: "/synthetic",
        title: "Unloaded",
        transportModelId: "codexhost/pi-native",
        ephemeral: false,
        historyMode: "legacy",
      });
      await fixture.mappingStore.commitReady({
        hostThreadId: record.hostThreadId,
        nativeSessionRef: nativeSessionRefSchema.parse({
          harnessId: "pi",
          nativeSessionId: "unloaded-session",
          formatVersion: 1,
        }),
      });
      expect(await clean(fixture, record.hostThreadId, 2)).toMatchObject({ result: {} });

      const threadId = await startPiThread(fixture);
      expect(await clean(fixture, threadId, 3)).toMatchObject({
        error: {
          code: -32076,
          message: "External Harness does not support stopping background terminals",
        },
      });

      const session = fixture.adapter.sessions[0];
      if (!session) throw new Error("Fake Pi Session was not opened");
      Object.assign(session, {
        stopBackgroundWork: async () => ({ ok: true as const, value: undefined }),
      });
      expect(await clean(fixture, threadId, 4)).toMatchObject({ result: {} });

      Object.assign(session, {
        stopBackgroundWork: async () => ({
          ok: false as const,
          error: {
            code: "nativeFailure" as const,
            message: "native stop rejected",
            retryable: true,
          },
        }),
      });
      expect(await clean(fixture, threadId, 5)).toMatchObject({
        error: { code: -32083, message: "native stop rejected" },
      });
    } finally {
      await stopFixture(fixture);
    }
  });

  it("accepts a follow-up while an independent background command keeps its original owner", async () => {
    const fixture = createFixture();
    try {
      const threadId = await startPiThread(fixture);
      const turnId = hostTurnIdSchema.parse(await startPiTurn(fixture, threadId, 2));
      const session = fixture.adapter.sessions[0]!;
      const itemId = hostItemIdSchema.parse("independent-command");
      const command = { session, turnId, itemId };
      session.emitEvent({
        type: "item.started",
        turnId,
        item: { type: "commandExecution", itemId, command: "sleep 100", cwd: "/synthetic" },
      });
      session.emitEvent({ type: "item.detached", turnId, itemId, nonBlocking: true });
      session.appendText("Started in the background.");
      session.succeedTurn();
      await fixture.collector.waitFor((message) => turnEvent(message, "turn/completed", turnId));

      expect(await readHistory(fixture, threadId, 3)).toMatchObject([
        { id: itemId, status: "inProgress" },
      ]);
      expect((await fixture.host.clientSnapshot(threadId)).thread.status.type).toBe("idle");
      writeRequest(fixture.desktopInput, {
        id: 5,
        method: DELEGATION_READ_METHOD,
        params: { threadId, view: "result" },
      });
      expect(await fixture.collector.waitFor((entry) => requestId(entry, 5))).toMatchObject({
        result: {
          status: "completed",
          turn: { turnId, status: "completed" },
          result: { availability: "available", text: "Started in the background." },
        },
      });
      writeRequest(fixture.desktopInput, { id: 6, method: LOADED_SESSIONS_METHOD, params: {} });
      const loaded = await fixture.collector.waitFor((entry) => requestId(entry, 6));
      expect(loaded.result).toContainEqual(
        expect.objectContaining({ threadId, state: "busy", reason: "background" }),
      );

      writeRequest(fixture.desktopInput, {
        id: 4,
        method: "thread/queue/add",
        params: { threadId, input: [{ type: "text", text: "continue now" }] },
      });
      const started = await fixture.collector.waitFor(
        (entry) =>
          entry.method === "turn/started" &&
          ((entry.params as JsonObject).turn as JsonObject).id !== turnId,
      );
      const nextId = ((started.params as JsonObject).turn as JsonObject).id as string;
      appendOutput(command, "late output\n");
      settle(command);
      expect((await completedItem(fixture, itemId)).params).toMatchObject({
        turnId,
        item: { id: itemId, status: "completed", aggregatedOutput: "late output\n" },
      });
      expect((await fixture.host.clientSnapshot(threadId)).thread.status.type).toBe("active");
      session.appendText("Follow-up complete.");
      session.succeedTurn();
      await fixture.collector.waitFor((entry) => turnEvent(entry, "turn/completed", nextId));
    } finally {
      await stopFixture(fixture);
    }
  });

  it("keeps thread/status active while detached commands are open after turn.completed and returns to idle when settled", async () => {
    const fixture = createFixture();
    try {
      const threadId = await startPiThread(fixture);
      const turnId = hostTurnIdSchema.parse(await startPiTurn(fixture, threadId, 2));
      const session = fixture.adapter.sessions[0];
      if (!session) throw new Error("Fake Pi Session was not opened");

      const firstItemId = session.startCommandExecution("sleep 100");
      const secondItemId = session.startCommandExecution("sleep 200");
      session.detachItem(firstItemId);
      session.detachItem(secondItemId);
      session.appendText("running in background");
      session.succeedTurn();
      await fixture.collector.waitFor((message) => turnEvent(message, "turn/completed", turnId));

      const statusMessages = () =>
        fixture.collector.messages.filter(
          (message) =>
            message.method === "thread/status/changed" &&
            (message.params as JsonObject | undefined)?.threadId === threadId,
        );

      // Flush queued notifications after turn/completed via a synchronous read.
      await readHistory(fixture, threadId, 3);
      expect(statusMessages().at(-1)?.params).toMatchObject({
        threadId,
        status: { type: "active" },
      });

      // Settling only the first detached item must keep the Thread active.
      settle({ session, turnId, itemId: firstItemId });
      await completedItem(fixture, firstItemId);
      await readHistory(fixture, threadId, 4);
      expect(statusMessages().at(-1)?.params).toMatchObject({
        threadId,
        status: { type: "active" },
      });

      // Settling the last detached item must return the Thread to idle after item/completed.
      const beforeLastIdle = fixture.collector.messages.length;
      settle({ session, turnId, itemId: secondItemId });
      await completedItem(fixture, secondItemId);
      await fixture.collector.waitFor(
        (message) =>
          message.method === "thread/status/changed" &&
          (message.params as JsonObject | undefined)?.threadId === threadId &&
          ((message.params as JsonObject | undefined)?.status as JsonObject | undefined)?.type ===
            "idle",
      );
      const tail = fixture.collector.messages.slice(beforeLastIdle);
      const itemCompletedIndex = tail.findIndex(
        (message) =>
          message.method === "item/completed" &&
          ((message.params as JsonObject | undefined)?.item as JsonObject | undefined)?.id ===
            secondItemId,
      );
      const idleIndex = tail.findIndex(
        (message) =>
          message.method === "thread/status/changed" &&
          (message.params as JsonObject | undefined)?.threadId === threadId &&
          ((message.params as JsonObject | undefined)?.status as JsonObject | undefined)?.type ===
            "idle",
      );
      expect(itemCompletedIndex).toBeGreaterThanOrEqual(0);
      expect(idleIndex).toBeGreaterThan(itemCompletedIndex);
    } finally {
      await stopFixture(fixture);
    }
  });

  it("returns thread/status to idle when only a detached ask_question or pending interaction remains after turn.completed", async () => {
    const fixture = createFixture();
    try {
      const threadId = await startPiThread(fixture);
      const turnId = hostTurnIdSchema.parse(await startPiTurn(fixture, threadId, 2));
      const session = fixture.adapter.sessions[0];
      if (!session) throw new Error("Fake Pi Session was not opened");

      const questionItemId = hostItemIdSchema.parse("ask-question-1");
      session.emitEvent({
        type: "item.started",
        turnId,
        item: {
          type: "toolExecution",
          itemId: questionItemId,
          toolName: "ask_question",
          arguments: { questions: [{ question: "Continue?" }] },
        },
      });
      session.emitEvent({ type: "item.detached", turnId, itemId: questionItemId });
      session.appendText("waiting for your answer");
      session.succeedTurn();
      await fixture.collector.waitFor((message) => turnEvent(message, "turn/completed", turnId));

      writeRequest(fixture.desktopInput, {
        id: 3,
        method: "thread/read",
        params: { threadId, includeTurns: true },
      });
      const readResponse = await fixture.collector.waitFor((message) => requestId(message, 3));
      const statusMessages = fixture.collector.messages.filter(
        (message) =>
          message.method === "thread/status/changed" &&
          (message.params as JsonObject | undefined)?.threadId === threadId,
      );
      expect(statusMessages.at(-1)?.params).toMatchObject({
        threadId,
        status: { type: "idle" },
      });
      expect(readResponse).toMatchObject({
        result: { thread: { status: { type: "idle" } } },
      });
    } finally {
      await stopFixture(fixture);
    }
  });

  it("queues a follow-up added via thread/queue/add while a detached command is active and starts it once settled", async () => {
    const fixture = createFixture();
    try {
      const threadId = await startPiThread(fixture);
      const command = await startDetachedTurn(fixture, threadId, 2);

      writeRequest(fixture.desktopInput, {
        id: 3,
        method: "thread/queue/add",
        params: {
          threadId,
          input: [{ type: "text", text: "follow-up while detached command runs" }],
        },
      });
      const addResponse = await fixture.collector.waitFor((message) => requestId(message, 3));
      expect(addResponse).not.toHaveProperty("error");

      // While the detached command keeps the Thread active, the follow-up stays queued.
      expect((await fixture.host.clientSnapshot(threadId)).queue).toMatchObject({
        items: [
          expect.objectContaining({
            input: [{ type: "text", text: "follow-up while detached command runs" }],
          }),
        ],
        pausedReason: null,
      });

      // Settling the last detached command returns the Thread to idle and starts the queued Turn.
      settle(command);
      await completedItem(fixture, command.itemId);

      const nextTurnStarted = await fixture.collector.waitFor(
        (message) =>
          message.method === "turn/started" &&
          (message.params as JsonObject | undefined)?.threadId === threadId &&
          ((message.params as JsonObject | undefined)?.turn as JsonObject | undefined)?.id !==
            command.turnId,
        1_500,
      );
      const nextTurnId = ((nextTurnStarted.params as JsonObject).turn as JsonObject).id as string;
      command.session.appendText("queued follow-up ran");
      command.session.succeedTurn();
      await fixture.collector.waitFor((message) =>
        turnEvent(message, "turn/completed", nextTurnId),
      );
    } finally {
      await stopFixture(fixture);
    }
  });

  it("preserves active status across model selection during an open detached command and emits idle when settled", async () => {
    const fixture = createFixture();
    try {
      const threadId = await startPiThread(fixture);
      const command = await startDetachedTurn(fixture, threadId, 2);
      const targetModel =
        fixture.adapter.catalog.models[1]?.ref ?? fixture.adapter.catalog.models[0]?.ref;
      if (!targetModel) throw new Error("Fake Pi adapter catalog has no models");

      writeRequest(fixture.desktopInput, {
        id: 3,
        method: "codexhost/thread/model/select",
        params: { threadId, model: targetModel as unknown as JsonObject },
      });
      const selectResponse = await fixture.collector.waitFor((message) => requestId(message, 3));
      expect(selectResponse).not.toHaveProperty("error");

      writeRequest(fixture.desktopInput, {
        id: 4,
        method: "thread/read",
        params: { threadId, includeTurns: false },
      });
      const readResponse = await fixture.collector.waitFor((message) => requestId(message, 4));
      expect(readResponse).toMatchObject({
        result: { thread: { status: { type: "active" } } },
      });

      const beforeSettle = fixture.collector.messages.length;
      settle(command);
      await completedItem(fixture, command.itemId);
      await fixture.collector.waitFor(
        (message) =>
          fixture.collector.messages.indexOf(message) >= beforeSettle &&
          message.method === "thread/status/changed" &&
          (message.params as JsonObject | undefined)?.threadId === threadId &&
          ((message.params as JsonObject | undefined)?.status as JsonObject | undefined)?.type ===
            "idle",
        1_500,
      );
    } finally {
      await stopFixture(fixture);
    }
  });

  it("keeps a Session with native background work from idle release", async () => {
    const fixture = createFixture();
    try {
      const threadId = await startPiThread(fixture);
      const session = fixture.adapter.sessions[0];
      if (!session) throw new Error("Fake Pi Session was not opened");
      Object.assign(session, { hasBackgroundWork: () => true });
      const close = vi.spyOn(session, "close");
      writeRequest(fixture.desktopInput, { id: 2, method: LOADED_SESSIONS_METHOD, params: {} });
      const response = await fixture.collector.waitFor((message) => requestId(message, 2));
      expect(
        (response.result as JsonObject[]).find((entry) => entry.threadId === threadId),
      ).toMatchObject({
        state: "busy",
        reason: "background",
      });
      writeRequest(fixture.desktopInput, {
        id: 3,
        method: "thread/archive",
        params: { threadId },
      });
      await fixture.collector.waitFor((message) => requestId(message, 3));
      await fixture.collector.waitFor((message) => method(message, "thread/archived"));
      await new Promise<void>((resolve) => setImmediate(resolve));
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(close).not.toHaveBeenCalled();
    } finally {
      await stopFixture(fixture);
    }
  });
});
