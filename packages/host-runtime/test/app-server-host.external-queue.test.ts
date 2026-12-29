import { mkdir } from "node:fs/promises";
import { describe, expect, it, vi } from "vitest";
import type {
  HarnessResult,
  HostCommand,
  TurnStartAccepted,
  TurnStartCommand,
} from "@codexhost/harness-adapter";
import { FakeHarnessAdapter, FakeHarnessSession } from "@codexhost/harness-adapter/testing";
import { HarnessEnablementStore } from "@codexhost/harness-plugin-files";
import type { JsonObject } from "@codexhost/protocol-core";
import {
  harnessCommandDescriptorSchema,
  harnessIdSchema,
  hostTurnIdSchema,
} from "@codexhost/shared-contracts";

import { ExternalThreadQueue } from "../src/external-thread-queue.js";
import {
  FileExternalThreadQueueStore,
  type PersistedExternalThreadQueue,
  externalThreadQueuePath,
} from "../src/external-thread-queue-store.js";
import { formatUiCardsFirstTurnPrompt } from "../src/ui-cards-prompt.js";
import {
  JsonLineCollector,
  closeFixture,
  createFixture,
  method,
  messageParams,
  requestId,
  startPiThread,
  startPiTurn,
  stopFixture,
  turnEvent,
  writeRequest,
} from "./app-server-host-fixture.js";

const text = (value: string) => [{ type: "text", text: value }];

/** Restarts the Host over a persisted Pi Thread whose Session is not loaded. */
async function restartWithUnloadedPiThread() {
  const first = createFixture();
  const threadId = await startPiThread(first);
  await closeFixture(first);
  const adapter = new FakeHarnessAdapter(harnessIdSchema.parse("pi"));
  adapter.readSnapshot = vi.fn(async () => ({ ok: true as const, value: { turns: [] } }));
  const open = vi.spyOn(adapter, "open");
  const fixture = createFixture({
    externalAdapters: new Map([["pi", adapter]]),
    mappingStoreDirectory: first.mappingStoreDirectory,
  });
  return { fixture, threadId, adapter, open };
}

describe("External Thread follow-up queue", () => {
  it.each(["unknown", "refused", "unwritable", "unwritable-command"])(
    "protects a queued start across update recovery (%s)",
    async (outcome) => {
      const fixture = createFixture();
      try {
        const threadId = await startPiThread(fixture);
        const session = fixture.adapter.sessions[0];
        if (!session) throw new Error("Missing fake session");
        const command = outcome === "unwritable-command";
        const unwritable = outcome === "unwritable" || command;
        const runCommand = vi.fn(async () => {
          throw new Error("Unexpected dispatch");
        });
        if (command) {
          const review = harnessCommandDescriptorSchema.parse({
            id: "fake.review",
            invocation: "/review",
            label: "Review",
            argumentMode: "text",
          });
          session.commands = {
            list: async () => ({ ok: true, value: { commands: [review] } }),
            execute: runCommand,
          };
        }
        const files = new FileExternalThreadQueueStore(fixture.mappingStoreDirectory);
        if (unwritable) {
          // A directory at the queue file path makes atomic publication fail even as admin.
          await mkdir(externalThreadQueuePath(fixture.mappingStoreDirectory, threadId), {
            recursive: true,
          });
        }
        const added = await fixture.host.handleClientRequest("thread/queue/add", {
          threadId,
          input: text(command ? "/review changes" : "deliver once"),
          clientUserMessageId: "once",
        });
        const { id } = (added.result as { queuedSubmission: { id: string } }).queuedSubmission;
        const execute = vi.spyOn(session, "execute");
        let protectedAtDispatch = false;
        execute.mockImplementationOnce(async () => {
          const record = (await files.loadAll()).find((row) => row.threadId === threadId);
          protectedAtDispatch = record?.blockedItemIds?.includes(id) === true;
          if (outcome === "unknown") throw new Error("Lost reply");
          return {
            ok: false,
            error: { code: "internalError", message: "Refused", retryable: false },
          };
        });
        const result = await fixture.host.handleClientRequest("thread/queue/start", {
          threadId,
          queuedSubmissionId: id,
        });
        expect(result).toHaveProperty("error");
        expect(runCommand).not.toHaveBeenCalled();
        expect(execute).toHaveBeenCalledTimes(unwritable ? 0 : 1);
        expect(protectedAtDispatch).toBe(!unwritable);
        if (unwritable) {
          expect(result).toMatchObject({
            error: { code: -32072, message: "Cannot save queued input before starting" },
          });
          expect((await fixture.host.clientSnapshot(threadId)).queue?.items).toMatchObject([
            { id },
          ]);
          return;
        }
        await closeFixture(fixture);
        const restored = new ExternalThreadQueue({ persistence: files });
        const recovery = await restored.loadFromPersistence({ autoResume: true });
        expect(restored.snapshot(threadId).items).toMatchObject([{ id }]);
        expect(recovery.autoStartThreadIds).toEqual(outcome === "unknown" ? [] : [threadId]);
        await files.flush();
      } finally {
        await stopFixture(fixture);
      }
    },
  );

  it("waits for the refusal to persist and surfaces a failed retry", async () => {
    const failedWrites: (PersistedExternalThreadQueue | null | undefined)[] = [];
    let pending: PersistedExternalThreadQueue | null | undefined;
    let full = false;
    const queue = new ExternalThreadQueue({
      persistence: {
        loadAll: async () => [],
        save: (_, record) => {
          pending = structuredClone(record);
        },
        flush: async (threadId) => {
          const record = pending;
          pending = undefined;
          if (full) {
            failedWrites.push(threadId === "thread" ? record : undefined);
            throw new Error("Disk full");
          }
        },
      },
    });
    const item = queue.add("thread", text("send once"));
    const guard = queue.guardStart("thread", item.id);
    await guard.prepare();
    guard.dispatch();
    full = true;
    await expect(Promise.resolve(guard.failed(true))).rejects.toMatchObject({ code: -32072 });
    const released = { version: 1, threadId: "thread", items: [item], pausedReason: null };
    expect(failedWrites).toEqual([released, released]);
    expect(queue.head("thread")).toEqual(item);
  });

  it.each(["alone", "later", "write"])("restores queue head (%s)", async (phase) => {
    const sharedHarnessEnablement = new HarnessEnablementStore();
    const enabled = { version: 1 as const, disabledIds: [] };
    const read = vi.spyOn(sharedHarnessEnablement, "read").mockResolvedValue(enabled);
    const fixture = createFixture({ sharedHarnessEnablement });
    const checking = Promise.withResolvers<void>();
    const release = Promise.withResolvers<typeof enabled>();
    const startedTerminalWrite = Promise.withResolvers<void>();
    const finishTerminalWrite = Promise.withResolvers<void>();
    const withLater = phase === "later";
    const holdTerminal = phase === "write";
    try {
      const threadId = await startPiThread(fixture);
      const turnId = await startPiTurn(fixture, threadId);
      const session = fixture.adapter.sessions[0];
      if (!session) throw new Error("Fake Session was not opened");
      const queued = await fixture.host.handleClientRequest("thread/queue/add", {
        threadId,
        input: text("Queue head"),
        clientUserMessageId: "head",
      });
      expect(queued).toMatchObject({
        result: { queuedSubmission: { clientUserMessageId: "head" } },
      });
      if (withLater) {
        const later = await fixture.host.handleClientRequest("thread/queue/add", {
          threadId,
          input: text("Later follow-up"),
          clientUserMessageId: "later",
        });
        expect(later).toMatchObject({
          result: { queuedSubmission: { clientUserMessageId: "later" } },
        });
      }

      read.mockImplementationOnce(() => {
        checking.resolve();
        return release.promise;
      });
      writeRequest(fixture.desktopInput, {
        id: 12,
        method: "turn/steer",
        params: {
          threadId,
          expectedTurnId: turnId,
          input: text("Queue head"),
          clientUserMessageId: "head",
        },
      });
      await checking.promise;
      if (holdTerminal) {
        const getDelegationByChild = fixture.mappingStore.getDelegationByChild.bind(
          fixture.mappingStore,
        );
        vi.spyOn(fixture.mappingStore, "getDelegationByChild").mockImplementationOnce(
          async (id) => {
            startedTerminalWrite.resolve();
            await finishTerminalWrite.promise;
            return getDelegationByChild(id);
          },
        );
      }
      session.succeedTurn();
      if (holdTerminal) {
        await startedTerminalWrite.promise;
        release.resolve(enabled);
      }
      await expect(
        fixture.collector.waitFor((message) => requestId(message, 12)),
      ).resolves.toMatchObject({
        error: { code: -32074, message: "External steering target is no longer active" },
      });
      if (holdTerminal) {
        expect((await fixture.host.clientSnapshot(threadId)).queue).toMatchObject({
          pausedReason: null,
          items: [{ clientUserMessageId: "head" }],
        });
        expect(
          fixture.collector.messages.some((message) =>
            turnEvent(message, "turn/completed", turnId),
          ),
        ).toBe(false);
        finishTerminalWrite.resolve();
      }
      const queuedStart = await fixture.collector.waitFor(
        (message) =>
          method(message, "item/started") &&
          (messageParams(message).item as JsonObject).type === "userMessage",
      );
      expect(queuedStart).toMatchObject({
        params: { item: { clientId: "head", content: text("Queue head") } },
      });
      const terminal = await fixture.collector.waitFor((message) =>
        turnEvent(message, "turn/completed", turnId),
      );
      expect(fixture.collector.messages.indexOf(queuedStart)).toBeGreaterThan(
        fixture.collector.messages.indexOf(terminal),
      );
      await vi.waitFor(async () => {
        const queue = (await fixture.host.clientSnapshot(threadId)).queue;
        expect(queue?.pausedReason).toBeNull();
        expect(queue?.items.map(({ clientUserMessageId }) => clientUserMessageId)).toEqual(
          withLater ? ["later"] : [],
        );
      });
    } finally {
      release.resolve(enabled);
      finishTerminalWrite.resolve();
      await stopFixture(fixture);
    }
  });

  it("automatically starts Web input admitted to an empty idle queue", async () => {
    const fixture = createFixture();
    try {
      const threadId = await startPiThread(fixture);
      const session = fixture.adapter.sessions[0];
      if (!session) throw new Error("Fake Session was not opened");
      const execute = vi.spyOn(session, "execute");
      const added = await fixture.host.handleClientRequest("thread/queue/add", {
        threadId,
        input: text("new follow-up"),
        clientUserMessageId: "new-message",
        codexhostQueueStartIfEmpty: true,
      });
      expect(added).toHaveProperty("result.queuedSubmission.clientUserMessageId", "new-message");
      const uiHint = formatUiCardsFirstTurnPrompt({ dataDirectory: fixture.mappingStoreDirectory });
      await vi.waitFor(() =>
        expect(execute).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({
            type: "turn.start",
            input: text(`${uiHint}\n\nnew follow-up`),
          }),
        ),
      );
      await vi.waitFor(async () =>
        expect((await fixture.host.clientSnapshot(threadId)).queue?.items).toEqual([]),
      );
    } finally {
      await stopFixture(fixture);
    }
  });

  it.each(["accepts", "rejects"] as const)(
    "rejects a concurrent Desktop delete while the Harness %s a queued start",
    async (outcome) => {
      const fixture = createFixture();
      const admission = Promise.withResolvers<undefined>();
      const starting = Promise.withResolvers<undefined>();
      try {
        const threadId = await startPiThread(fixture);
        await expect(
          fixture.host.handleClientRequest("thread/read", { threadId, includeTurns: false }),
        ).resolves.toHaveProperty("result.thread.codexhostSupportsStrictSteer", true);
        const session = fixture.adapter.sessions[0];
        if (!session) throw new Error("Fake Session was not opened");
        if (outcome === "rejects")
          session.rejectNextTurn({
            code: "internalError",
            message: "Harness declined the queued Turn",
            retryable: false,
          });
        const turnStarter: {
          execute(command: TurnStartCommand): Promise<HarnessResult<TurnStartAccepted>>;
        } = session;
        const execute = turnStarter.execute.bind(session);
        const spy = vi.spyOn(turnStarter, "execute").mockImplementation(async (command) => {
          starting.resolve(undefined);
          await admission.promise;
          return execute(command);
        });
        await fixture.host.handleClientRequest("thread/queue/add", {
          threadId,
          input: text("selected message"),
          clientUserMessageId: "selected",
          codexhostQueueStartIfEmpty: true,
        });
        await starting.promise;
        await fixture.host.handleClientRequest("thread/queue/add", {
          threadId,
          input: text("later message"),
          clientUserMessageId: "later",
        });
        const pending = (await fixture.host.clientSnapshot(threadId)).queue?.items;
        expect(pending?.map((item) => item.clientUserMessageId)).toEqual(["selected", "later"]);
        const selected = pending?.[0];
        if (!selected) throw new Error("Claimed message should remain visible during admission");
        writeRequest(fixture.desktopInput, {
          id: 21,
          method: "thread/queue/delete",
          params: { threadId, queuedSubmissionId: selected.id },
        });
        await expect(
          fixture.collector.waitFor((message) => requestId(message, 21)),
        ).resolves.toMatchObject({
          error: { code: -32072, message: "Queued message is already starting" },
        });
        admission.resolve(undefined);
        await vi.waitFor(async () => {
          const queue = (await fixture.host.clientSnapshot(threadId)).queue;
          expect(queue?.items.map((item) => item.clientUserMessageId)).toEqual(
            outcome === "accepts" ? ["later"] : ["selected", "later"],
          );
          if (outcome === "rejects") expect(queue?.pausedReason).toBe("failed");
        });
        expect(spy).toHaveBeenCalledTimes(1);
        await expect(
          fixture.host.handleClientRequest("thread/queue/delete", {
            threadId,
            queuedSubmissionId: selected.id,
          }),
        ).resolves.toHaveProperty("result.deleted", outcome === "rejects");
      } finally {
        admission.resolve(undefined);
        await stopFixture(fixture);
      }
    },
  );

  it("honors the current External Thread queue order for automatic starts and allows manual selection", async () => {
    const fixture = createFixture();
    try {
      const threadId = await startPiThread(fixture);
      const session = fixture.adapter.sessions[0];
      if (!session) throw new Error("Fake Session was not opened");
      const execute = vi.spyOn(session, "execute");
      const first = await fixture.host.handleClientRequest("thread/queue/add", {
        threadId,
        input: text("earlier follow-up"),
        clientUserMessageId: "earlier-message",
      });
      expect(first).toHaveProperty(
        "result.queuedSubmission.clientUserMessageId",
        "earlier-message",
      );
      const added = await fixture.host.handleClientRequest("thread/queue/add", {
        threadId,
        input: text("later follow-up"),
        clientUserMessageId: "later-message",
        codexhostQueueStartIfEmpty: true,
      });
      const queue = (await fixture.host.clientSnapshot(threadId)).queue;
      expect(queue?.items.map((item) => item.clientUserMessageId)).toEqual([
        "earlier-message",
        "later-message",
      ]);
      expect(execute).not.toHaveBeenCalled();
      const laterItem = queue?.items[1];
      if (!laterItem) throw new Error("Later submission was not queued");
      expect(added).toHaveProperty("result.queuedSubmission.id", laterItem.id);
      await expect(
        fixture.host.handleClientRequest("thread/queue/start", {
          threadId,
          queuedSubmissionId: laterItem.id,
        }),
      ).resolves.toHaveProperty("result.turn.id");
      const uiHint = formatUiCardsFirstTurnPrompt({ dataDirectory: fixture.mappingStoreDirectory });
      expect(execute).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          type: "turn.start",
          input: text(`${uiHint}\n\nlater follow-up`),
        }),
      );
      expect((await fixture.host.clientSnapshot(threadId)).queue?.items).toMatchObject([
        { clientUserMessageId: "earlier-message" },
      ]);
    } finally {
      await stopFixture(fixture);
    }
  });

  it("keeps Desktop queue requests on the Host and starts the next follow-up after a completed Turn", async () => {
    const fixture = createFixture();
    const official = new JsonLineCollector(fixture.official.stdin);
    try {
      const threadId = await startPiThread(fixture);
      const runningTurnId = await startPiTurn(fixture, threadId);
      const session = fixture.adapter.sessions[0];
      if (!session) throw new Error("Fake Session was not opened");
      const execute = vi.spyOn(session, "execute");

      writeRequest(fixture.desktopInput, {
        id: 10,
        method: "thread/queue/add",
        params: { threadId, input: text("first"), clientUserMessageId: "message-1" },
      });
      const first = (
        (await fixture.collector.waitFor((message) => requestId(message, 10))).result as {
          queuedSubmission: JsonObject & { id: string };
        }
      ).queuedSubmission;
      expect(first).toEqual({
        id: expect.any(String),
        input: [{ type: "text", text: "first", text_elements: [] }],
        clientUserMessageId: "message-1",
      });
      await fixture.collector.waitFor(
        (message) =>
          method(message, "thread/queue/changed") && messageParams(message).threadId === threadId,
      );
      writeRequest(fixture.desktopInput, {
        id: 11,
        method: "thread/queue/add",
        params: { threadId, input: text("second"), clientUserMessageId: "message-2" },
      });
      const second = (
        (await fixture.collector.waitFor((message) => requestId(message, 11))).result as {
          queuedSubmission: JsonObject & { id: string };
        }
      ).queuedSubmission;
      writeRequest(fixture.desktopInput, {
        id: 12,
        method: "thread/queue/reorder",
        params: { threadId, queuedSubmissionIds: [second.id] },
      });
      await fixture.collector.waitFor((message) => requestId(message, 12));
      writeRequest(fixture.desktopInput, {
        id: 13,
        method: "thread/queue/update",
        params: { threadId, queuedSubmissionId: second.id, input: text("second edited") },
      });
      await fixture.collector.waitFor((message) => requestId(message, 13));
      writeRequest(fixture.desktopInput, {
        id: 14,
        method: "thread/queue/list",
        params: { threadId, cursor: null, limit: 1 },
      });
      await expect(
        fixture.collector.waitFor((message) => requestId(message, 14)),
      ).resolves.toMatchObject({
        result: {
          data: [{ id: second.id, input: text("second edited"), clientUserMessageId: "message-2" }],
          nextCursor: "1",
        },
      });

      session.succeedTurn();
      await fixture.collector.waitFor((message) =>
        turnEvent(message, "turn/completed", runningTurnId),
      );
      await vi.waitFor(() =>
        expect(execute).toHaveBeenCalledWith(
          expect.objectContaining({ type: "turn.start", input: text("second edited") }),
        ),
      );
      // Desktop renders only its own turn/start input; the queued input arrives with the Turn.
      await expect(
        fixture.collector.waitFor(
          (message) =>
            method(message, "item/started") &&
            (messageParams(message).item as JsonObject).type === "userMessage",
        ),
      ).resolves.toMatchObject({
        params: {
          item: {
            clientId: "message-2",
            content: [{ type: "text", text: "second edited" }],
          },
        },
      });
      writeRequest(fixture.desktopInput, {
        id: 15,
        method: "thread/queue/list",
        params: { threadId },
      });
      await expect(
        fixture.collector.waitFor((message) => requestId(message, 15)),
      ).resolves.toMatchObject({ result: { data: [{ id: first.id }], nextCursor: null } });

      expect(
        official.messages.some((message) => String(message.method).startsWith("thread/queue/")),
      ).toBe(false);
    } finally {
      await stopFixture(fixture);
    }
  });

  it.each(["turn/steer", "turn/start"] as const)(
    "consumes a queued %s replacement before it can auto-start twice",
    async (submissionMethod) => {
      const fixture = createFixture();
      try {
        const threadId = await startPiThread(fixture);
        const turnId = await startPiTurn(fixture, threadId);
        const session = fixture.adapter.sessions[0];
        if (!session) throw new Error("Fake Session was not opened");
        const execute = vi.spyOn(session, "execute");
        const queued = [];
        for (const [index, value] of ["replacement", "next"].entries()) {
          writeRequest(fixture.desktopInput, {
            id: 10 + index,
            method: "thread/queue/add",
            params: { threadId, input: text(value), clientUserMessageId: `message-${index}` },
          });
          const added = await fixture.collector.waitFor((message) =>
            requestId(message, 10 + index),
          );
          queued.push((added.result as { queuedSubmission: { id: string } }).queuedSubmission);
        }
        writeRequest(fixture.desktopInput, {
          id: 20,
          method: submissionMethod,
          params: {
            threadId,
            input: text("replacement"),
            clientUserMessageId: "message-0",
            ...(submissionMethod === "turn/start"
              ? {
                  additionalContext: {
                    codexhost_external_steering: {
                      kind: "application",
                      value: JSON.stringify({
                        expectedTurnId: turnId,
                        clientUserMessageId: "message-0",
                        delivery: "newTurn",
                      }),
                    },
                  },
                }
              : { expectedTurnId: turnId, codexhostSteerDelivery: "newTurn" }),
          },
        });
        await vi.waitFor(() =>
          expect(execute).toHaveBeenCalledWith({ type: "turn.cancel", turnId }),
        );
        session.completeCancellation();
        const steered = await fixture.collector.waitFor((message) => requestId(message, 20));
        expect(steered).not.toHaveProperty("error");
        const replacementId =
          submissionMethod === "turn/start"
            ? (steered.result as { turn: { id: string } }).turn.id
            : (steered.result as { turnId: string }).turnId;
        // Desktop has not yet sent thread/queue/delete for its successful steer.
        session.succeedTurn();
        await fixture.collector.waitFor((message) =>
          turnEvent(message, "turn/completed", replacementId),
        );
        await vi.waitFor(() =>
          expect(execute).toHaveBeenCalledWith(
            expect.objectContaining({ type: "turn.start", input: text("next") }),
          ),
        );
        expect(
          execute.mock.calls.filter(([command]) => {
            const value = command as { type: string; input?: unknown };
            return (
              value.type === "turn.start" &&
              JSON.stringify(value.input) === JSON.stringify(text("replacement"))
            );
          }),
        ).toHaveLength(1);
        const first = queued[0];
        if (!first) throw new Error("Queued submission was not created");
        writeRequest(fixture.desktopInput, {
          id: 21,
          method: "thread/queue/delete",
          params: { threadId, queuedSubmissionId: first.id },
        });
        await expect(
          fixture.collector.waitFor((message) => requestId(message, 21)),
        ).resolves.toMatchObject({ result: { deleted: true } });
      } finally {
        await stopFixture(fixture);
      }
    },
  );

  it.each(["client", "delivery", "json", "turn"])(
    "rejects an invalid native start marker (%s) before execution",
    async (invalid) => {
      const fixture = createFixture();
      try {
        const threadId = await startPiThread(fixture);
        const turnId = await startPiTurn(fixture, threadId);
        const session = fixture.adapter.sessions[0];
        if (!session) throw new Error("Fake Session was not opened");
        const execute = vi.spyOn(session, "execute");
        const marker = {
          expectedTurnId: invalid === "turn" ? "stale" : turnId,
          clientUserMessageId: invalid === "client" ? "other" : "message",
          delivery: invalid === "delivery" ? "activeTurn" : "newTurn",
        };
        writeRequest(fixture.desktopInput, {
          id: 20,
          method: "turn/start",
          params: {
            threadId,
            input: text("keep input"),
            clientUserMessageId: "message",
            additionalContext: {
              codexhost_external_steering: {
                kind: "application",
                value: invalid === "json" ? "invalid-json" : JSON.stringify(marker),
              },
            },
          },
        });
        await expect(
          fixture.collector.waitFor((message) => requestId(message, 20)),
        ).resolves.toMatchObject({ error: { code: invalid === "turn" ? -32074 : -32602 } });
        expect(execute).not.toHaveBeenCalled();
      } finally {
        await stopFixture(fixture);
      }
    },
  );

  it("restores a queued submission when steering is rejected before acceptance", async () => {
    const fixture = createFixture();
    try {
      const threadId = await startPiThread(fixture);
      await startPiTurn(fixture, threadId);
      const session = fixture.adapter.sessions[0];
      if (!session) throw new Error("Fake Session was not opened");
      const execute = vi.spyOn(session, "execute");
      writeRequest(fixture.desktopInput, {
        id: 10,
        method: "thread/queue/add",
        params: { threadId, input: text("keep queued"), clientUserMessageId: "message" },
      });
      const added = await fixture.collector.waitFor((message) => requestId(message, 10));
      const submission = (added.result as { queuedSubmission: JsonObject }).queuedSubmission;
      writeRequest(fixture.desktopInput, {
        id: 20,
        method: "turn/steer",
        params: {
          threadId,
          expectedTurnId: "stale-turn",
          input: text("keep queued"),
          clientUserMessageId: "message",
        },
      });
      await expect(
        fixture.collector.waitFor((message) => requestId(message, 20)),
      ).resolves.toMatchObject({ error: { code: -32074 } });
      writeRequest(fixture.desktopInput, {
        id: 21,
        method: "thread/queue/list",
        params: { threadId },
      });
      await expect(
        fixture.collector.waitFor((message) => requestId(message, 21)),
      ).resolves.toMatchObject({ result: { data: [submission], nextCursor: null } });
      expect((await fixture.host.clientSnapshot(threadId)).queue?.pausedReason).toBeNull();
      expect(execute).not.toHaveBeenCalled();
    } finally {
      await stopFixture(fixture);
    }
  });

  it("does not automatically replay unknown steering after the original or a later Turn", async () => {
    const fixture = createFixture();
    fixture.adapter.supportsSteer = true;
    try {
      const threadId = await startPiThread(fixture);
      const turnId = await startPiTurn(fixture, threadId);
      const session = fixture.adapter.sessions[0];
      if (!session) throw new Error("Fake Session was not opened");
      const execute = vi.spyOn(session, "execute");
      writeRequest(fixture.desktopInput, {
        id: 10,
        method: "thread/queue/add",
        params: { threadId, input: text("uncertain input"), clientUserMessageId: "uncertain" },
      });
      const added = await fixture.collector.waitFor((message) => requestId(message, 10));
      const queued = (added.result as { queuedSubmission: JsonObject & { id: string } })
        .queuedSubmission;
      execute.mockRejectedValueOnce(new Error("Native input outcome is unknown"));
      writeRequest(fixture.desktopInput, {
        id: 20,
        method: "turn/steer",
        params: {
          threadId,
          expectedTurnId: turnId,
          input: text("uncertain input"),
          clientUserMessageId: "uncertain",
          codexhostSteerDelivery: "activeTurn",
        },
      });
      await expect(
        fixture.collector.waitFor((message) => requestId(message, 20)),
      ).resolves.toMatchObject({ error: { code: -32074 } });
      session.succeedTurn();
      await fixture.collector.waitFor((message) => turnEvent(message, "turn/completed", turnId));
      await new Promise<void>((resolve) => setImmediate(resolve));
      writeRequest(fixture.desktopInput, {
        id: 21,
        method: "thread/queue/list",
        params: { threadId },
      });
      await expect(
        fixture.collector.waitFor((message) => requestId(message, 21)),
      ).resolves.toMatchObject({ result: { data: [queued], nextCursor: null } });
      writeRequest(fixture.desktopInput, {
        id: 22,
        method: "turn/start",
        params: { threadId, input: text("explicit follow-up"), clientUserMessageId: "follow-up" },
      });
      const started = await fixture.collector.waitFor((message) => requestId(message, 22));
      expect(started).not.toHaveProperty("error");
      const followUpId = (started.result as { turn: { id: string } }).turn.id;
      session.succeedTurn();
      await fixture.collector.waitFor((message) =>
        turnEvent(message, "turn/completed", followUpId),
      );
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(execute).not.toHaveBeenCalledWith(
        expect.objectContaining({ type: "turn.start", input: text("uncertain input") }),
      );
      writeRequest(fixture.desktopInput, {
        id: 24,
        method: "thread/queue/add",
        params: { threadId, input: text("another queued input"), clientUserMessageId: "another" },
      });
      const another = await fixture.collector.waitFor((message) => requestId(message, 24));
      const anotherItem = (another.result as { queuedSubmission: JsonObject & { id: string } })
        .queuedSubmission;
      writeRequest(fixture.desktopInput, {
        id: 25,
        method: "thread/queue/start",
        params: { threadId, queuedSubmissionId: anotherItem.id },
      });
      const anotherStarted = await fixture.collector.waitFor((message) => requestId(message, 25));
      expect(anotherStarted).not.toHaveProperty("error");
      const anotherTurnId = (anotherStarted.result as { turn: { id: string } }).turn.id;
      session.succeedTurn();
      await fixture.collector.waitFor((message) =>
        turnEvent(message, "turn/completed", anotherTurnId),
      );
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(execute).not.toHaveBeenCalledWith(
        expect.objectContaining({ type: "turn.start", input: text("uncertain input") }),
      );
      writeRequest(fixture.desktopInput, {
        id: 23,
        method: "thread/queue/start",
        params: { threadId, queuedSubmissionId: queued.id },
      });
      await expect(
        fixture.collector.waitFor((message) => requestId(message, 23)),
      ).resolves.toHaveProperty("result.turn.id");
      expect(execute).toHaveBeenCalledWith(
        expect.objectContaining({ type: "turn.start", input: text("uncertain input") }),
      );
    } finally {
      await stopFixture(fixture);
    }
  });

  it.each(["completed", "interrupted", "failed"])(
    "handles a queue/add arriving after the Turn is already %s",
    async (outcome) => {
      const fixture = createFixture();
      try {
        const threadId = await startPiThread(fixture);
        const turnId = await startPiTurn(fixture, threadId);
        const session = fixture.adapter.sessions[0];
        if (!session) throw new Error("Fake Session was not opened");
        const execute = vi.spyOn(session, "execute");
        if (outcome === "completed") session.succeedTurn();
        else if (outcome === "failed")
          session.failTurn({ code: "internalError", message: "Fixture failure", retryable: false });
        else {
          writeRequest(fixture.desktopInput, {
            id: 9,
            method: "turn/interrupt",
            params: { threadId, turnId },
          });
          await fixture.collector.waitFor((message) => requestId(message, 9));
          session.completeCancellation();
        }
        await fixture.collector.waitFor((message) => turnEvent(message, "turn/completed", turnId));
        // Let the completion handler finish its empty-queue check before the delayed request.
        await new Promise<void>((resolve) => setImmediate(resolve));
        writeRequest(fixture.desktopInput, {
          id: 10,
          method: "thread/queue/add",
          params: { threadId, input: text("late follow-up"), clientUserMessageId: "late-message" },
        });
        const added = await fixture.collector.waitFor((message) => requestId(message, 10));
        expect(added).not.toHaveProperty("error");
        if (outcome === "completed") {
          await vi.waitFor(() =>
            expect(execute).toHaveBeenCalledWith(
              expect.objectContaining({ type: "turn.start", input: text("late follow-up") }),
            ),
          );
        } else {
          await new Promise<void>((resolve) => setImmediate(resolve));
          expect(execute).not.toHaveBeenCalledWith(expect.objectContaining({ type: "turn.start" }));
        }
      } finally {
        await stopFixture(fixture);
      }
    },
  );

  it("restores and pauses the only queued submission when its replacement fails to start", async () => {
    const fixture = createFixture();
    try {
      const threadId = await startPiThread(fixture);
      const turnId = await startPiTurn(fixture, threadId);
      const session = fixture.adapter.sessions[0];
      if (!session) throw new Error("Fake Session was not opened");
      writeRequest(fixture.desktopInput, {
        id: 10,
        method: "thread/queue/add",
        params: { threadId, input: text("replacement"), clientUserMessageId: "message" },
      });
      const added = await fixture.collector.waitFor((message) => requestId(message, 10));
      const submission = (added.result as { queuedSubmission: { id: string } }).queuedSubmission;
      session.completeCancellationOnRequest();
      session.rejectNextTurn({
        code: "internalError",
        message: "Replacement start failed",
        retryable: false,
      });
      const execute = vi.spyOn(session, "execute");
      const changed = vi.fn();
      const unsubscribe = fixture.host.clientEvents.subscribe(changed);
      const messageCount = fixture.collector.messages.length;
      try {
        writeRequest(fixture.desktopInput, {
          id: 20,
          method: "turn/steer",
          params: {
            threadId,
            expectedTurnId: turnId,
            input: text("replacement"),
            clientUserMessageId: "message",
            codexhostSteerDelivery: "newTurn",
          },
        });
        await expect(
          fixture.collector.waitFor((message) => requestId(message, 20)),
        ).resolves.toMatchObject({ error: { message: "Replacement start failed" } });
        expect((await fixture.host.clientSnapshot(threadId)).queue).toMatchObject({
          pausedReason: "failed",
          items: [
            { id: submission.id, clientUserMessageId: "message", input: text("replacement") },
          ],
        });
        expect(changed).toHaveBeenCalledWith(
          expect.objectContaining({
            type: "changed",
            threadId,
            method: "codexhost/thread/queue/updated",
          }),
        );
        expect(fixture.collector.messages.slice(messageCount)).toContainEqual({
          method: "thread/queue/changed",
          params: { threadId },
        });
        expect(
          execute.mock.calls.filter(
            ([command]) => (command as { type: string }).type === "turn.start",
          ),
        ).toHaveLength(1);
      } finally {
        unsubscribe();
      }
    } finally {
      await stopFixture(fixture);
    }
  });

  it.each(["completed", "interrupted", "failed"])(
    "handles a queue/add arriving after the Turn is already %s",
    async (outcome) => {
      const fixture = createFixture();
      try {
        const threadId = await startPiThread(fixture);
        const turnId = await startPiTurn(fixture, threadId);
        const session = fixture.adapter.sessions[0];
        if (!session) throw new Error("Fake Session was not opened");
        const execute = vi.spyOn(session, "execute");
        if (outcome === "completed") session.succeedTurn();
        else if (outcome === "failed")
          session.failTurn({ code: "internalError", message: "Fixture failure", retryable: false });
        else {
          writeRequest(fixture.desktopInput, {
            id: 9,
            method: "turn/interrupt",
            params: { threadId, turnId },
          });
          await fixture.collector.waitFor((message) => requestId(message, 9));
          session.completeCancellation();
        }
        await fixture.collector.waitFor((message) => turnEvent(message, "turn/completed", turnId));
        // Let the completion handler finish its empty-queue check before the delayed request.
        await new Promise<void>((resolve) => setImmediate(resolve));
        writeRequest(fixture.desktopInput, {
          id: 10,
          method: "thread/queue/add",
          params: { threadId, input: text("late follow-up"), clientUserMessageId: "late-message" },
        });
        const added = await fixture.collector.waitFor((message) => requestId(message, 10));
        expect(added).not.toHaveProperty("error");
        if (outcome === "completed") {
          await vi.waitFor(() =>
            expect(execute).toHaveBeenCalledWith(
              expect.objectContaining({ type: "turn.start", input: text("late follow-up") }),
            ),
          );
        } else {
          await new Promise<void>((resolve) => setImmediate(resolve));
          expect(execute).not.toHaveBeenCalledWith(expect.objectContaining({ type: "turn.start" }));
        }
      } finally {
        await stopFixture(fixture);
      }
    },
  );

  it("pauses after an interrupted Turn until Desktop starts the queued follow-up", async () => {
    const fixture = createFixture();
    try {
      const threadId = await startPiThread(fixture);
      const runningTurnId = await startPiTurn(fixture, threadId);
      const session = fixture.adapter.sessions[0];
      if (!session) throw new Error("Fake Session was not opened");
      const execute = vi.spyOn(session, "execute");
      writeRequest(fixture.desktopInput, {
        id: 10,
        method: "thread/queue/add",
        params: { threadId, input: text("after stop"), clientUserMessageId: "message-1" },
      });
      const queued = (
        (await fixture.collector.waitFor((message) => requestId(message, 10))).result as {
          queuedSubmission: JsonObject & { id: string };
        }
      ).queuedSubmission;

      writeRequest(fixture.desktopInput, {
        id: 20,
        method: "turn/interrupt",
        params: { threadId, turnId: runningTurnId },
      });
      await vi.waitFor(() =>
        expect(execute).toHaveBeenCalledWith({ type: "turn.cancel", turnId: runningTurnId }),
      );
      session.completeCancellation();
      await fixture.collector.waitFor((message) =>
        turnEvent(message, "turn/completed", runningTurnId),
      );
      writeRequest(fixture.desktopInput, {
        id: 11,
        method: "thread/queue/list",
        params: { threadId },
      });
      await expect(
        fixture.collector.waitFor((message) => requestId(message, 11)),
      ).resolves.toMatchObject({ result: { data: [{ id: queued.id }] } });
      expect(execute).not.toHaveBeenCalledWith(expect.objectContaining({ type: "turn.start" }));

      writeRequest(fixture.desktopInput, {
        id: 12,
        method: "thread/queue/start",
        params: { threadId, queuedSubmissionId: queued.id },
      });
      const started = await fixture.collector.waitFor((message) => requestId(message, 12));
      expect(started).toMatchObject({ result: { turn: { status: "inProgress" } } });
      expect(execute).toHaveBeenCalledWith(
        expect.objectContaining({ type: "turn.start", input: text("after stop") }),
      );
      writeRequest(fixture.desktopInput, {
        id: 13,
        method: "thread/queue/start",
        params: { threadId, queuedSubmissionId: queued.id },
      });
      await expect(
        fixture.collector.waitFor((message) => requestId(message, 13)),
      ).resolves.toMatchObject({ error: { code: -32072 } });
    } finally {
      await stopFixture(fixture);
    }
  });

  it.each(["manual", "automatic", "send-now"])(
    "advances the reordered head after an autonomous Turn interrupts queue admission (%s)",
    async (mode) => {
      const fixture = createFixture();
      try {
        const threadId = await startPiThread(fixture);
        const session = fixture.adapter.sessions[0];
        if (!session) throw new Error("Fake Session was not opened");
        if (mode === "automatic") await startPiTurn(fixture, threadId);
        for (const id of ["first", "second"]) {
          await fixture.host.handleClientRequest("thread/queue/add", {
            threadId,
            input: text(id),
            clientUserMessageId: id,
          });
        }
        const [first, second] = (await fixture.host.clientSnapshot(threadId)).queue?.items ?? [];
        if (!first || !second) throw new Error("Missing queued items");
        const wake = hostTurnIdSchema.parse("queue-wake");
        const execute = vi.spyOn(session, "execute");
        execute.mockImplementationOnce(async () => {
          await fixture.host.handleClientRequest("thread/queue/reorder", {
            threadId,
            queuedSubmissionIds: [second.id],
          });
          session.publishAutonomousTurn(wake, text("background"));
          await fixture.collector.waitFor((message) => turnEvent(message, "turn/completed", wake));
          return {
            ok: false,
            error: { code: "sessionBusy", message: "autonomous", retryable: true },
          };
        });
        if (mode === "automatic") session.succeedTurn();
        else if (mode === "send-now")
          await fixture.host.handleClientRequest("codexhost/thread/queue/send-now", {
            threadId,
            itemId: first.id,
          });
        else await fixture.host.handleClientRequest("thread/queue/start", { threadId });
        await vi.waitFor(async () => {
          const queue = (await fixture.host.clientSnapshot(threadId)).queue;
          expect(queue?.items.map((item) => item.clientUserMessageId)).toEqual(["first"]);
          expect(queue?.pausedReason).toBeNull();
        });
        expect(execute.mock.calls.at(-1)?.[0]).toMatchObject({
          type: "turn.start",
          input: [{ text: expect.stringMatching(/second$/u) }],
        });
      } finally {
        await stopFixture(fixture);
      }
    },
  );

  it.each(["thread/queue/start", "codexhost/thread/queue/send-now"])(
    "pauses %s when refusal cleanup fails across an autonomous completion",
    async (method) => {
      const flush = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
      const fixture = createFixture({
        queuePersistence: { loadAll: async () => [], save: () => {}, flush },
      });
      try {
        const threadId = await startPiThread(fixture);
        const session = fixture.adapter.sessions[0];
        if (!session) throw new Error("Fake Session was not opened");
        const added = await fixture.host.handleClientRequest("thread/queue/add", {
          threadId,
          input: text("keep me"),
          clientUserMessageId: "queued",
        });
        const { id } = (added.result as { queuedSubmission: { id: string } }).queuedSubmission;
        const cleanup = Promise.withResolvers<void>();
        const write = Promise.withResolvers<void>();
        vi.spyOn(session, "execute").mockImplementationOnce(async () => {
          flush
            .mockImplementationOnce(() => {
              cleanup.resolve();
              return write.promise;
            })
            .mockRejectedValueOnce(new Error("Disk full"));
          return {
            ok: false,
            error: { code: "sessionBusy", message: "autonomous", retryable: true },
          };
        });
        const response = fixture.host.handleClientRequest(method, {
          threadId,
          ...(method === "thread/queue/start" ? { queuedSubmissionId: id } : { itemId: id }),
        });
        await cleanup.promise;
        const wake = hostTurnIdSchema.parse("queue-wake");
        session.publishAutonomousTurn(wake, text("background"));
        await fixture.collector.waitFor((message) => turnEvent(message, "turn/completed", wake));
        write.reject(new Error("Disk full"));
        expect(await response).toMatchObject({
          error: { code: -32072, message: "Cannot save queued input after refusal" },
        });
        expect((await fixture.host.clientSnapshot(threadId)).queue).toMatchObject({
          pausedReason: "failed",
          items: [{ clientUserMessageId: "queued" }],
        });
      } finally {
        await stopFixture(fixture);
      }
    },
  );

  it("pauses the queue when turn.start returns sessionBusy without an autonomous Turn occupying the Thread", async () => {
    const fixture = createFixture();
    try {
      const threadId = await startPiThread(fixture);
      const runningTurnId = await startPiTurn(fixture, threadId);
      const session = fixture.adapter.sessions[0];
      if (!session) throw new Error("Fake Session was not opened");
      const execute = vi.spyOn(session, "execute");
      writeRequest(fixture.desktopInput, {
        id: 10,
        method: "thread/queue/add",
        params: { threadId, input: text("blocked busy"), clientUserMessageId: "busy-1" },
      });
      await fixture.collector.waitFor((message) => requestId(message, 10));
      session.rejectNextTurn({
        code: "sessionBusy",
        message: "Harness is busy without an autonomous Turn",
        retryable: true,
      });
      session.succeedTurn();
      await fixture.collector.waitFor((message) =>
        turnEvent(message, "turn/completed", runningTurnId),
      );
      await vi.waitFor(async () =>
        expect((await fixture.host.clientSnapshot(threadId)).queue).toMatchObject({
          pausedReason: "failed",
          items: [{ clientUserMessageId: "busy-1" }],
        }),
      );
      expect(
        execute.mock.calls.filter(
          ([command]) => (command as { type: string }).type === "turn.start",
        ),
      ).toHaveLength(1);
    } finally {
      await stopFixture(fixture);
    }
  });

  it("does not leave a Thread permanently busy when outputs end before turn.start resolves ok", async () => {
    const fixture = createFixture();
    try {
      const threadId = await startPiThread(fixture);
      const firstTurnId = await startPiTurn(fixture, threadId);
      const session = fixture.adapter.sessions[0];
      if (!session) throw new Error("Fake Session was not opened");
      session.succeedTurn();
      await fixture.collector.waitFor((message) =>
        turnEvent(message, "turn/completed", firstTurnId),
      );
      const releaseStart = Promise.withResolvers<HarnessResult<TurnStartAccepted>>();
      const entered = Promise.withResolvers<undefined>();
      vi.spyOn(
        session as unknown as {
          execute(command: HostCommand): Promise<HarnessResult<unknown>>;
        },
        "execute",
      ).mockImplementationOnce((command) => {
        if (command.type === "turn.start") {
          entered.resolve(undefined);
          return releaseStart.promise;
        }
        return Promise.resolve({
          ok: false,
          error: { code: "unsupported", message: "unexpected", retryable: false },
        });
      });

      writeRequest(fixture.desktopInput, {
        id: 30,
        method: "turn/start",
        params: { threadId, input: text("race with eof") },
      });
      await entered.promise;
      await session.close();
      releaseStart.resolve({
        ok: true,
        value: { turnId: "ignored" as TurnStartCommand["turnId"] },
      });

      await expect(
        fixture.collector.waitFor((message) => requestId(message, 30)),
      ).resolves.toMatchObject({ error: { code: -32073 } });

      // Thread must recover on a fresh Session rather than staying stuck as busy.
      const replacement = new FakeHarnessSession(
        fixture.adapter.harnessId,
        fixture.adapter.catalog,
        session.state.effectiveModel,
        session.initialState.nativeRef,
        session.persistedSnapshot(),
      );
      vi.spyOn(fixture.adapter, "open").mockResolvedValueOnce({ ok: true, value: replacement });
      writeRequest(fixture.desktopInput, {
        id: 31,
        method: "turn/start",
        params: { threadId, input: text("after eof recovery") },
      });
      await expect(
        fixture.collector.waitFor((message) => requestId(message, 31)),
      ).resolves.toMatchObject({ result: { turn: { status: "inProgress" } } });
    } finally {
      await stopFixture(fixture);
    }
  });

  it("rejects send-now with -32072 without pausing the queue while a Turn is still being admitted", async () => {
    const fixture = createFixture();
    const release = Promise.withResolvers<undefined>();
    try {
      const threadId = await startPiThread(fixture);
      const firstTurnId = await startPiTurn(fixture, threadId);
      const session = fixture.adapter.sessions[0];
      if (!session) throw new Error("Fake Session was not opened");
      session.succeedTurn();
      await fixture.collector.waitFor((message) =>
        turnEvent(message, "turn/completed", firstTurnId),
      );

      const executable = session as unknown as {
        execute(command: HostCommand): Promise<HarnessResult<unknown>>;
      };
      const originalExecute = executable.execute.bind(session);
      const entered = Promise.withResolvers<undefined>();
      vi.spyOn(executable, "execute").mockImplementationOnce(async (command) => {
        if (command.type === "turn.start") {
          entered.resolve(undefined);
          await release.promise;
        }
        return originalExecute(command);
      });

      writeRequest(fixture.desktopInput, {
        id: 40,
        method: "turn/start",
        params: { threadId, input: text("admitting foreground") },
      });
      await entered.promise;

      writeRequest(fixture.desktopInput, {
        id: 41,
        method: "thread/queue/add",
        params: { threadId, input: text("queued while admitting"), clientUserMessageId: "q-admit" },
      });
      const added = await fixture.collector.waitFor((message) => requestId(message, 41));
      const item = (added.result as { queuedSubmission: { id: string } }).queuedSubmission;

      const sendNow = await fixture.host.handleClientRequest("codexhost/thread/queue/send-now", {
        threadId,
        itemId: item.id,
      });
      expect(sendNow).toMatchObject({ error: { code: -32072 } });
      expect((await fixture.host.clientSnapshot(threadId)).queue).toMatchObject({
        pausedReason: null,
        items: [{ id: item.id, clientUserMessageId: "q-admit" }],
      });

      release.resolve(undefined);
      const started = await fixture.collector.waitFor((message) => requestId(message, 40));
      const admittingTurnId = ((started.result as JsonObject).turn as JsonObject).id as string;
      await fixture.collector.waitFor((message) =>
        turnEvent(message, "turn/started", admittingTurnId),
      );
      session.succeedTurn();
      await fixture.collector.waitFor((message) =>
        turnEvent(message, "turn/completed", admittingTurnId),
      );

      // Because the queue was not paused as failed, the queued follow-up advances automatically.
      const followUpStarted = await fixture.collector.waitFor(
        (message) =>
          method(message, "turn/started") &&
          ![firstTurnId, admittingTurnId].includes(
            (messageParams(message).turn as JsonObject).id as string,
          ),
      );
      expect(followUpStarted).toBeTruthy();
      session.succeedTurn();
      await vi.waitFor(async () =>
        expect((await fixture.host.clientSnapshot(threadId)).queue).toMatchObject({
          pausedReason: null,
          items: [],
        }),
      );
    } finally {
      release.resolve(undefined);
      await stopFixture(fixture);
    }
  });

  it("lists an unloaded Thread's empty queue and reads it without opening a Session", async () => {
    const { fixture, threadId, open } = await restartWithUnloadedPiThread();
    try {
      // Desktop lists the queue before reading when it switches to a cold external Thread.
      writeRequest(fixture.desktopInput, {
        id: 100,
        method: "thread/queue/list",
        params: { threadId },
      });
      writeRequest(fixture.desktopInput, {
        id: 101,
        method: "thread/read",
        params: { threadId, includeTurns: true },
      });
      await expect(
        fixture.collector.waitFor((message) => requestId(message, 100)),
      ).resolves.toMatchObject({ result: { data: [], nextCursor: null } });
      await expect(
        fixture.collector.waitFor((message) => requestId(message, 101)),
      ).resolves.toMatchObject({ result: { thread: { id: threadId } } });
      expect(open).not.toHaveBeenCalled();
    } finally {
      await stopFixture(fixture);
    }
  });

  it("keeps unloaded Thread reads behind earlier writes from the same connection", async () => {
    const { fixture, threadId } = await restartWithUnloadedPiThread();
    const official = new JsonLineCollector(fixture.official.stdin);
    try {
      writeRequest(fixture.desktopInput, {
        id: 100,
        method: "thread/name/set",
        params: { threadId, name: "Renamed while cold" },
      });
      writeRequest(fixture.desktopInput, {
        id: 101,
        method: "thread/read",
        params: { threadId },
      });
      await expect(
        fixture.collector.waitFor((message) => requestId(message, 101)),
      ).resolves.toMatchObject({
        result: { thread: { id: threadId, name: "Renamed while cold" } },
      });

      writeRequest(fixture.desktopInput, {
        id: 102,
        method: "thread/delete",
        params: { threadId },
      });
      writeRequest(fixture.desktopInput, {
        id: 103,
        method: "thread/queue/list",
        params: { threadId },
      });
      await expect(
        fixture.collector.waitFor((message) => requestId(message, 102)),
      ).resolves.toHaveProperty("result");
      // The deleted Thread is no longer external, so its queue is not answered as empty.
      await official.waitFor((message) => requestId(message, 103));
      expect(fixture.collector.messages.some((message) => requestId(message, 103))).toBe(false);
    } finally {
      await stopFixture(fixture);
    }
  });

  it("keeps an unloaded Thread's queue list behind an earlier queue add", async () => {
    const { fixture, threadId, adapter, open } = await restartWithUnloadedPiThread();
    const openGate = Promise.withResolvers<undefined>();
    const openEntered = Promise.withResolvers<undefined>();
    open.mockImplementation(async (input) => {
      openEntered.resolve(undefined);
      await openGate.promise;
      if (input.kind !== "resume") throw new Error(`Unexpected ${input.kind} open`);
      const restored = new FakeHarnessSession(
        adapter.harnessId,
        adapter.catalog,
        undefined,
        input.nativeRef,
      );
      adapter.sessions.push(restored);
      return { ok: true, value: restored };
    });
    try {
      writeRequest(fixture.desktopInput, {
        id: 100,
        method: "thread/queue/add",
        params: { threadId, input: text("queued while cold") },
      });
      await openEntered.promise;
      writeRequest(fixture.desktopInput, {
        id: 101,
        method: "thread/queue/list",
        params: { threadId },
      });
      openGate.resolve(undefined);
      await expect(
        fixture.collector.waitFor((message) => requestId(message, 101)),
      ).resolves.toMatchObject({ result: { data: [expect.anything()] } });
      await fixture.collector.waitFor((message) => requestId(message, 100));
      expect(
        fixture.collector.messages.findIndex((message) => requestId(message, 100)),
      ).toBeLessThan(fixture.collector.messages.findIndex((message) => requestId(message, 101)));
    } finally {
      openGate.resolve(undefined);
      await stopFixture(fixture);
    }
  });
});
