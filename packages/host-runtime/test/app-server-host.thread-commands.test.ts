import { describe, expect, it, vi } from "vitest";
import type {
  HarnessCommandInvocation,
  HarnessResult,
  TurnStartAccepted,
  TurnStartCommand,
} from "@codexhost/harness-adapter";
import { FakeHarnessAdapter } from "@codexhost/harness-adapter/testing";
import {
  harnessCommandDescriptorSchema,
  harnessIdSchema,
  hostItemIdSchema,
  hostTurnIdSchema,
  type HarnessCommandCatalog,
} from "@codexhost/shared-contracts";

import {
  createFixture,
  requestId,
  startExternalThread,
  startPiThread,
  startPiTurn,
  stopFixture,
  turnEvent,
  writeRequest,
} from "./app-server-host-fixture.js";

const staticCommand = harnessCommandDescriptorSchema.parse({
  id: "fake.compact",
  invocation: "/compact",
  label: "Compact",
  argumentMode: "none",
});
const liveCommand = harnessCommandDescriptorSchema.parse({
  id: "fake.slash.review",
  invocation: "/review",
  label: "review",
  argumentMode: "text",
});

describe("Ephemeral Turn completion", () => {
  it.each([
    ["explicitly ephemeral", true, "completed"],
    ["unmarked", false, "failed"],
  ] as const)(
    "handles %s completion without native identity and accepts the next Turn",
    async (_label, ephemeral, status) => {
      const fixture = createFixture();
      try {
        const threadId = await startPiThread(fixture);
        const session = fixture.adapter.sessions[0];
        if (!session) throw new Error("Fake Session was not opened");
        const turnSession: {
          execute(command: TurnStartCommand): Promise<HarnessResult<TurnStartAccepted>>;
        } = session;
        vi.spyOn(turnSession, "execute").mockImplementationOnce(async ({ turnId }) => ({
          ok: true,
          value: { turnId },
        }));
        const turnId = hostTurnIdSchema.parse(await startPiTurn(fixture, threadId));
        const itemId = hostItemIdSchema.parse("local-output");
        const text = "Native local command output";
        session.emitEvent({ type: "turn.started", turnId });
        session.emitEvent({
          type: "item.started",
          turnId,
          item: { type: "agentMessage", itemId, text: "" },
        });
        session.emitEvent({
          type: "item.updated",
          turnId,
          itemId,
          update: { type: "text.append", text },
        });
        session.emitEvent({
          type: "item.completed",
          turnId,
          snapshot: {
            item: { type: "agentMessage", itemId, text },
            outcome: { status: "succeeded" },
          },
        });
        session.emitEvent({
          type: "turn.completed",
          turnId,
          outcome: { status: "succeeded" },
          ...(ephemeral ? { ephemeral: true as const } : {}),
        });
        await expect(
          fixture.collector.waitFor((message) =>
            turnEvent(message, "item/agentMessage/delta", turnId),
          ),
        ).resolves.toMatchObject({ params: { itemId, delta: text } });
        await expect(
          fixture.collector.waitFor((message) => turnEvent(message, "turn/completed", turnId)),
        ).resolves.toMatchObject({
          params: {
            turn: {
              id: turnId,
              status,
              items: expect.arrayContaining([
                expect.objectContaining({ type: "agentMessage", id: itemId, text }),
              ]),
              ...(ephemeral
                ? { error: null }
                : { error: { message: "External Turn identity could not be persisted" } }),
            },
          },
        });

        if (ephemeral) {
          writeRequest(fixture.desktopInput, {
            id: 3,
            method: "thread/read",
            params: { threadId, includeTurns: true },
          });
          await expect(
            fixture.collector.waitFor((message) => requestId(message, 3)),
          ).resolves.toMatchObject({ result: { thread: { turns: [], status: { type: "idle" } } } });
          writeRequest(fixture.desktopInput, {
            id: 4,
            method: "thread/turns/list",
            params: { threadId },
          });
          await expect(
            fixture.collector.waitFor((message) => requestId(message, 4)),
          ).resolves.toMatchObject({ result: { data: [] } });
        }

        const nextTurnId = await startPiTurn(fixture, threadId, 5);
        session.appendText("Next native answer");
        session.succeedTurn();
        await expect(
          fixture.collector.waitFor((message) => turnEvent(message, "turn/completed", nextTurnId)),
        ).resolves.toMatchObject({ params: { turn: { status: "completed", error: null } } });
        const history = [
          ...(ephemeral ? [] : [{ id: turnId, status: "failed" }]),
          { id: nextTurnId, status: "completed" },
        ];
        writeRequest(fixture.desktopInput, {
          id: 6,
          method: "thread/read",
          params: { threadId, includeTurns: true },
        });
        await expect(
          fixture.collector.waitFor((message) => requestId(message, 6)),
        ).resolves.toMatchObject({
          result: { thread: { turns: history } },
        });
        writeRequest(fixture.desktopInput, {
          id: 7,
          method: "thread/turns/list",
          params: { threadId },
        });
        await expect(
          fixture.collector.waitFor((message) => requestId(message, 7)),
        ).resolves.toMatchObject({
          result: { data: [...history].reverse() },
        });
      } finally {
        await stopFixture(fixture);
      }
    },
  );

  it("retains settled detached command output across refreshes for an identityPending Turn", async () => {
    const fixture = createFixture();
    try {
      const threadId = await startPiThread(fixture);
      const session = fixture.adapter.sessions[0];
      if (!session) throw new Error("Fake Session was not opened");
      const turnSession: {
        execute(command: TurnStartCommand): Promise<HarnessResult<TurnStartAccepted>>;
      } = session;
      vi.spyOn(turnSession, "execute").mockImplementationOnce(async ({ turnId }) => ({
        ok: true,
        value: { turnId },
      }));
      const turnId = hostTurnIdSchema.parse(await startPiTurn(fixture, threadId));
      const cmdId = hostItemIdSchema.parse("detached-cmd-1");
      session.emitEvent({ type: "turn.started", turnId });
      session.emitEvent({
        type: "item.started",
        turnId,
        item: { type: "commandExecution", itemId: cmdId, command: "sleep 1 && echo done" },
      });
      session.emitEvent({ type: "item.detached", turnId, itemId: cmdId });
      session.emitEvent({
        type: "turn.completed",
        turnId,
        identityPending: true,
        outcome: { status: "succeeded" },
      });
      await fixture.collector.waitFor((message) => turnEvent(message, "turn/completed", turnId));

      session.emitEvent({
        type: "item.completed",
        turnId,
        snapshot: {
          item: {
            type: "commandExecution",
            itemId: cmdId,
            command: "sleep 1 && echo done",
            output: "done\n",
            exitCode: 0,
          },
          outcome: { status: "succeeded" },
        },
      });
      await fixture.collector.waitFor((message) => turnEvent(message, "item/completed", turnId));

      // Native history still returns empty turns; refresh must overlay the updated settled command snapshot.
      writeRequest(fixture.desktopInput, {
        id: 20,
        method: "thread/read",
        params: { threadId, includeTurns: true },
      });
      await expect(
        fixture.collector.waitFor((message) => requestId(message, 20)),
      ).resolves.toMatchObject({
        result: {
          thread: {
            turns: [
              {
                id: turnId,
                status: "completed",
                items: expect.arrayContaining([
                  expect.objectContaining({
                    id: cmdId,
                    type: "commandExecution",
                    status: "completed",
                    aggregatedOutput: "done\n",
                    exitCode: 0,
                  }),
                ]),
              },
            ],
          },
        },
      });
    } finally {
      await stopFixture(fixture);
    }
  });
});

describe("Thread command catalog", () => {
  it.each(["turn/start", "codexhost/thread/command/execute"])(
    "keeps /goal receipts separate from the following input via %s",
    async (method) => {
      const adapter = new FakeHarnessAdapter(harnessIdSchema.parse("antigravity"));
      const fixture = createFixture({ externalAdapters: new Map([["antigravity", adapter]]) });
      try {
        const threadId = await startExternalThread(fixture, "codexhost/antigravity-native");
        const session = adapter.sessions[0]!;
        const goal = harnessCommandDescriptorSchema.parse({
          id: "antigravity.goal",
          invocation: "/goal",
          label: "Goal",
          argumentMode: "text",
        });
        const catalog = { commands: [goal] };
        session.commands = {
          staticCatalog: catalog,
          list: async () => ({ ok: true, value: catalog }),
          execute: ({ turnId, arguments: args }) =>
            session.execute({
              type: "turn.start",
              turnId,
              input: [{ type: "text", text: `/goal ${String(args?.text)}` }],
            }),
        };
        const typed = method === "turn/start";
        const input = [{ type: "text", text: "/goal demo" }];
        const reply = await fixture.host.handleClientRequest(
          method,
          typed
            ? { threadId, input, clientUserMessageId: "goal-input" }
            : { threadId, commandId: goal.id, arguments: { text: "demo" } },
        );
        expect(reply).toHaveProperty("result");
        const { command } = await fixture.host.clientSnapshot(threadId);
        expect(command?.name).toBe("goal");
        expect(command?.clientUserMessageId).toBe(typed ? "goal-input" : undefined);
        const turnId = command!.turn.id;
        session.appendText("Goal accepted");
        session.succeedTurn();
        await fixture.collector.waitFor((message) => turnEvent(message, "turn/completed", turnId));

        await fixture.host.handleClientRequest("turn/start", {
          threadId,
          input: [{ type: "text", text: "demo" }],
          clientUserMessageId: "next",
        });
        const snapshot = await fixture.host.clientSnapshot(threadId);
        expect(snapshot.command?.clientUserMessageId).toBe(command?.clientUserMessageId);
        expect(snapshot.command?.subsequentTurnId).toBe(snapshot.activeTurnId);
        expect(snapshot.turnsPage.data[0]?.items[0]).toMatchObject({ clientId: "next" });
        expect(snapshot.turnsPage.data[1]).toMatchObject({
          id: turnId,
          items: [{ type: "userMessage", content: input }, { type: "agentMessage" }],
        });
        session.succeedTurn();
      } finally {
        await stopFixture(fixture);
      }
    },
  );

  it.each([
    ["autonomous Turn starts", -32072],
    ["commands become unavailable", -32078],
  ] as const)(
    "preserves command admission errors when %s during catalog loading",
    async (race, code) => {
      const fixture = createFixture();
      const catalog = Promise.withResolvers<HarnessResult<HarnessCommandCatalog>>();
      try {
        const threadId = await startPiThread(fixture);
        const session = fixture.adapter.sessions[0];
        if (!session) throw new Error("Fake Session was not opened");
        const list = vi.fn(() => catalog.promise);
        const execute = vi.fn(async ({ turnId }: HarnessCommandInvocation) => ({
          ok: true as const,
          value: { turnId },
        }));
        session.commands = { list, execute };
        writeRequest(fixture.desktopInput, {
          id: 2,
          method: "codexhost/thread/command/execute",
          params: { threadId, commandId: staticCommand.id },
        });
        await vi.waitFor(() => expect(list).toHaveBeenCalledOnce());
        if (race === "autonomous Turn starts") {
          const heldCompletion = vi
            .spyOn(session, "succeedTurn")
            .mockImplementationOnce(() => undefined);
          const turnId = hostTurnIdSchema.parse("catalog-race-autonomous");
          session.publishAutonomousTurn(turnId, [{ type: "text", text: "background work" }]);
          heldCompletion.mockRestore();
          await fixture.collector.waitFor((message) => turnEvent(message, "turn/started", turnId));
        } else {
          delete session.commands;
        }
        catalog.resolve({ ok: true, value: { commands: [staticCommand] } });
        await expect(
          fixture.collector.waitFor((message) => requestId(message, 2)),
        ).resolves.toMatchObject({
          error: {
            code,
            message:
              race === "autonomous Turn starts"
                ? "External Thread already has an active operation"
                : "External Harness does not expose commands",
          },
        });
        expect(execute).not.toHaveBeenCalled();
      } finally {
        catalog.resolve({ ok: true, value: { commands: [staticCommand] } });
        await stopFixture(fixture);
      }
    },
  );

  it("falls back promptly when live inspection stalls so the active Turn can be interrupted", async () => {
    const fixture = createFixture();
    const catalog = Promise.withResolvers<HarnessResult<HarnessCommandCatalog>>();
    try {
      Object.assign(fixture.adapter, { commandCatalog: { commands: [staticCommand] } });
      const threadId = await startPiThread(fixture);
      const turnId = await startPiTurn(fixture, threadId);
      const session = fixture.adapter.sessions[0];
      if (!session) throw new Error("Fake Pi Session was not opened");
      const list = vi.fn(() => catalog.promise);
      session.commands = { list, execute: async ({ turnId }) => ({ ok: true, value: { turnId } }) };
      writeRequest(fixture.desktopInput, {
        id: 3,
        method: "codexhost/thread/commands/inspect",
        params: { threadId },
      });
      await vi.waitFor(() => expect(list).toHaveBeenCalledOnce());
      writeRequest(fixture.desktopInput, {
        id: 4,
        method: "turn/interrupt",
        params: { threadId, turnId },
      });
      await expect(
        fixture.collector.waitFor((message) => requestId(message, 3)),
      ).resolves.toMatchObject({ result: { commands: [staticCommand] } });
      await expect(
        fixture.collector.waitFor((message) => requestId(message, 4)),
      ).resolves.toMatchObject({ result: {} });
      session.completeCancellation();
    } finally {
      catalog.resolve({ ok: true, value: { commands: [staticCommand, liveCommand] } });
      await stopFixture(fixture);
    }
  });

  it("reports the loaded Session's live catalog", async () => {
    const fixture = createFixture();
    Object.assign(fixture.adapter, { commandCatalog: { commands: [staticCommand] } });
    const threadId = await startPiThread(fixture);
    const session = fixture.adapter.sessions[0];
    if (!session) throw new Error("Fake Pi Session was not opened");
    session.commands = {
      list: async () => ({ ok: true, value: { commands: [staticCommand, liveCommand] } }),
      execute: async ({ turnId }) => ({ ok: true, value: { turnId } }),
    };

    writeRequest(fixture.desktopInput, {
      id: 2,
      method: "codexhost/thread/commands/inspect",
      params: { threadId },
    });
    await expect(
      fixture.collector.waitFor((message) => requestId(message, 2)),
    ).resolves.toMatchObject({ result: { commands: [staticCommand, liveCommand] } });
    await stopFixture(fixture);
  });

  it("rejects a manually typed native skill as unknown after the live catalog loads", async () => {
    const fixture = createFixture();
    try {
      Object.assign(fixture.adapter, {
        commandCatalog: { commands: [staticCommand] },
        liveCommandCatalog: true,
      });
      const threadId = await startPiThread(fixture);
      const session = fixture.adapter.sessions[0];
      if (!session) throw new Error("Fake Pi Session was not opened");
      const execute = vi.fn(async ({ turnId }: HarnessCommandInvocation) => ({
        ok: true as const,
        value: { turnId },
      }));
      session.commands = {
        list: async () => ({ ok: true, value: { commands: [staticCommand, liveCommand] } }),
        execute,
      };
      const startTurn = vi.spyOn(session, "execute");
      writeRequest(fixture.desktopInput, {
        id: 2,
        method: "codexhost/thread/commands/inspect",
        params: { threadId },
      });
      await expect(
        fixture.collector.waitFor((message) => requestId(message, 2)),
      ).resolves.toMatchObject({
        result: { commands: [staticCommand, liveCommand], source: "live" },
      });
      writeRequest(fixture.desktopInput, {
        id: 3,
        method: "turn/start",
        params: { threadId, input: [{ type: "text", text: "/skill:brave-search cats" }] },
      });
      await expect(
        fixture.collector.waitFor((message) => requestId(message, 3)),
      ).resolves.toMatchObject({ error: { code: -32078 } });
      expect(startTurn).not.toHaveBeenCalled();
      expect(execute).not.toHaveBeenCalled();
    } finally {
      await stopFixture(fixture);
    }
  });

  it("falls back to the static catalog when the live listing fails", async () => {
    const fixture = createFixture();
    Object.assign(fixture.adapter, { commandCatalog: { commands: [staticCommand] } });
    const threadId = await startPiThread(fixture);
    const session = fixture.adapter.sessions[0];
    if (!session) throw new Error("Fake Pi Session was not opened");
    const list = vi.fn(async () => ({
      ok: false as const,
      error: { code: "nativeFailure" as const, message: "boom", retryable: true },
    }));
    session.commands = { list, execute: async ({ turnId }) => ({ ok: true, value: { turnId } }) };

    writeRequest(fixture.desktopInput, {
      id: 2,
      method: "codexhost/thread/commands/inspect",
      params: { threadId },
    });
    await expect(
      fixture.collector.waitFor((message) => requestId(message, 2)),
    ).resolves.toMatchObject({ result: { commands: [staticCommand] } });
    expect(list).toHaveBeenCalled();
    await stopFixture(fixture);
  });
  it("serves a draft the live catalog of its workspace, then the cached one", async () => {
    const fixture = createFixture();
    try {
      Object.assign(fixture.adapter, {
        commandCatalog: { commands: [staticCommand] },
        liveCommandCatalog: true,
      });
      await startPiThread(fixture);
      const session = fixture.adapter.sessions[0];
      if (!session) throw new Error("Fake Pi Session was not opened");
      const execute = async ({ turnId }: HarnessCommandInvocation) => ({
        ok: true as const,
        value: { turnId },
      });
      session.commands = {
        list: async () => ({ ok: true, value: { commands: [staticCommand, liveCommand] } }),
        execute,
      };
      const inspect = async (id: number, cwd?: string) => {
        writeRequest(fixture.desktopInput, {
          id,
          method: "codexhost/harness/commands/inspect",
          params: { harnessId: "pi", ...(cwd ? { cwd } : {}) },
        });
        return fixture.collector.waitFor((message) => requestId(message, id));
      };

      await expect(inspect(2, "/synthetic/")).resolves.toMatchObject({
        result: { commands: [staticCommand, liveCommand], source: "live" },
      });
      // The native process went away: the workspace cache still answers.
      session.commands = {
        list: async () => ({ ok: true, value: { commands: [staticCommand] } }),
        execute,
      };
      await expect(inspect(3, "/synthetic")).resolves.toMatchObject({
        result: { commands: [staticCommand, liveCommand], source: "live" },
      });
      await expect(inspect(4, "/elsewhere")).resolves.toMatchObject({
        result: { commands: [staticCommand], source: "static" },
      });
      await expect(inspect(5)).resolves.toMatchObject({
        result: { commands: [staticCommand], source: "static" },
      });
    } finally {
      await stopFixture(fixture);
    }
  });

  it("leaves the source unset for Harnesses without live catalogs", async () => {
    const fixture = createFixture();
    try {
      Object.assign(fixture.adapter, { commandCatalog: { commands: [staticCommand] } });
      writeRequest(fixture.desktopInput, {
        id: 2,
        method: "codexhost/harness/commands/inspect",
        params: { harnessId: "pi", cwd: "/synthetic" },
      });
      const response = await fixture.collector.waitFor((message) => requestId(message, 2));
      expect(response).toMatchObject({ result: { commands: [staticCommand] } });
      expect(response.result).not.toHaveProperty("source");
    } finally {
      await stopFixture(fixture);
    }
  });

  it("executes static built-in commands immediately via manual typing, command ID, and compact action even when commands.list() stalls", async () => {
    const fixture = createFixture();
    const stalled = Promise.withResolvers<HarnessResult<HarnessCommandCatalog>>();
    try {
      Object.assign(fixture.adapter, {
        commandCatalog: { commands: [staticCommand] },
        liveCommandCatalog: true,
      });
      const threadId = await startPiThread(fixture);
      const session = fixture.adapter.sessions[0];
      if (!session) throw new Error("Fake Pi Session was not opened");
      const list = vi.fn(() => stalled.promise);
      const execute = vi.fn(async ({ turnId }: HarnessCommandInvocation) => {
        queueMicrotask(() => {
          session.emitEvent({ type: "turn.started", turnId });
          session.emitEvent({
            type: "turn.completed",
            turnId,
            outcome: { status: "succeeded" },
            ephemeral: true,
          });
        });
        return { ok: true as const, value: { turnId } };
      });
      session.commands = {
        staticCatalog: { commands: [staticCommand] },
        list,
        execute,
      };

      // 1. Manually typed /compact bypasses stalled commands.list().
      writeRequest(fixture.desktopInput, {
        id: 2,
        method: "turn/start",
        params: { threadId, input: [{ type: "text", text: "/compact" }] },
      });
      const typedResponse = await fixture.collector.waitFor((message) => requestId(message, 2));
      expect(typedResponse).toMatchObject({ result: { turn: {} } });
      expect(execute).toHaveBeenCalledTimes(1);
      expect(list).not.toHaveBeenCalled();
      const firstTurnId = (typedResponse as { result: { turn: { id: string } } }).result.turn.id;
      await fixture.collector.waitFor((message) =>
        turnEvent(message, "turn/completed", firstTurnId),
      );

      // 2. Desktop thread/compact/start bypasses stalled commands.list().
      writeRequest(fixture.desktopInput, {
        id: 3,
        method: "thread/compact/start",
        params: { threadId },
      });
      await expect(
        fixture.collector.waitFor((message) => requestId(message, 3)),
      ).resolves.toMatchObject({ result: {} });
      expect(execute).toHaveBeenCalledTimes(2);
      expect(list).not.toHaveBeenCalled();
      const secondTurnId = execute.mock.calls[1]?.[0]?.turnId;
      if (!secondTurnId) throw new Error("Missing second turnId");
      await fixture.collector.waitFor((message) =>
        turnEvent(message, "turn/completed", secondTurnId),
      );

      // 3. Direct command ID execution bypasses stalled commands.list().
      writeRequest(fixture.desktopInput, {
        id: 4,
        method: "codexhost/thread/command/execute",
        params: { threadId, commandId: staticCommand.id },
      });
      await expect(
        fixture.collector.waitFor((message) => requestId(message, 4)),
      ).resolves.toMatchObject({ result: { accepted: true } });
      expect(execute).toHaveBeenCalledTimes(3);
      expect(list).not.toHaveBeenCalled();
      const thirdTurnId = execute.mock.calls[2]?.[0]?.turnId;
      if (thirdTurnId) {
        await fixture.collector.waitFor((message) =>
          turnEvent(message, "turn/completed", thirdTurnId),
        );
      }
    } finally {
      stalled.resolve({ ok: true, value: { commands: [staticCommand], source: "live" } });
      await stopFixture(fixture);
    }
  });

  it("does not fast-path mutable adapter.commandCatalog commands when session.commands omits staticCatalog (Kimi semantics)", async () => {
    const fixture = createFixture();
    try {
      // Simulate another Session overwriting adapter.commandCatalog with /review.
      Object.assign(fixture.adapter, {
        commandCatalog: { commands: [staticCommand, liveCommand] },
      });
      const threadId = await startPiThread(fixture);
      const session = fixture.adapter.sessions[0];
      if (!session) throw new Error("Fake Pi Session was not opened");
      const list = vi.fn(async () => ({
        ok: true as const,
        value: { commands: [staticCommand] },
      }));
      const execute = vi.fn(async ({ turnId }: HarnessCommandInvocation) => ({
        ok: true as const,
        value: { turnId },
      }));
      // Session does NOT declare immutable staticCatalog, so Host must consult list().
      session.commands = { list, execute };

      writeRequest(fixture.desktopInput, {
        id: 2,
        method: "turn/start",
        params: { threadId, input: [{ type: "text", text: "/review PR 42" }] },
      });
      await expect(
        fixture.collector.waitFor((message) => requestId(message, 2)),
      ).resolves.toMatchObject({ error: { code: -32078 } });

      writeRequest(fixture.desktopInput, {
        id: 3,
        method: "codexhost/thread/command/execute",
        params: { threadId, commandId: liveCommand.id, arguments: { text: "PR 42" } },
      });
      await expect(
        fixture.collector.waitFor((message) => requestId(message, 3)),
      ).resolves.toMatchObject({ error: { code: -32078 } });

      expect(list).toHaveBeenCalledTimes(2);
      expect(execute).not.toHaveBeenCalled();
    } finally {
      await stopFixture(fixture);
    }
  });

  it("treats a built-ins-only live catalog marked source=live as loaded for menu inspection and manual typing", async () => {
    const fixture = createFixture();
    try {
      Object.assign(fixture.adapter, {
        commandCatalog: { commands: [staticCommand] },
        liveCommandCatalog: true,
      });
      const threadId = await startPiThread(fixture);
      const session = fixture.adapter.sessions[0];
      if (!session) throw new Error("Fake Pi Session was not opened");
      const execute = vi.fn(async ({ turnId }: HarnessCommandInvocation) => ({
        ok: true as const,
        value: { turnId },
      }));
      session.commands = {
        list: async () => ({
          ok: true,
          value: { commands: [staticCommand], source: "live" },
        }),
        execute,
      };
      const startTurn = vi.spyOn(session, "execute");
      writeRequest(fixture.desktopInput, {
        id: 2,
        method: "codexhost/thread/commands/inspect",
        params: { threadId },
      });
      await expect(
        fixture.collector.waitFor((message) => requestId(message, 2)),
      ).resolves.toMatchObject({
        result: { commands: [staticCommand], source: "live" },
      });
      writeRequest(fixture.desktopInput, {
        id: 3,
        method: "codexhost/harness/commands/inspect",
        params: { harnessId: "pi", cwd: "/synthetic" },
      });
      await expect(
        fixture.collector.waitFor((message) => requestId(message, 3)),
      ).resolves.toMatchObject({
        result: { commands: [staticCommand], source: "live" },
      });
      writeRequest(fixture.desktopInput, {
        id: 4,
        method: "turn/start",
        params: { threadId, input: [{ type: "text", text: "/lead-delegation hi" }] },
      });
      await expect(
        fixture.collector.waitFor((message) => requestId(message, 4)),
      ).resolves.toMatchObject({ error: { code: -32078 } });
      expect(startTurn).not.toHaveBeenCalled();
      expect(execute).not.toHaveBeenCalled();
    } finally {
      await stopFixture(fixture);
    }
  });

  it("marks a Thread catalog static until its Session reports live commands", async () => {
    const fixture = createFixture();
    try {
      Object.assign(fixture.adapter, {
        commandCatalog: { commands: [staticCommand] },
        liveCommandCatalog: true,
      });
      const threadId = await startPiThread(fixture);
      const session = fixture.adapter.sessions[0];
      if (!session) throw new Error("Fake Pi Session was not opened");
      session.commands = {
        list: async () => ({ ok: true, value: { commands: [staticCommand] } }),
        execute: async ({ turnId }) => ({ ok: true, value: { turnId } }),
      };
      writeRequest(fixture.desktopInput, {
        id: 2,
        method: "codexhost/thread/commands/inspect",
        params: { threadId },
      });
      await expect(
        fixture.collector.waitFor((message) => requestId(message, 2)),
      ).resolves.toMatchObject({ result: { commands: [staticCommand], source: "static" } });
    } finally {
      await stopFixture(fixture);
    }
  });
  it.each([
    ["sends a workspace command as a prompt before the live catalog loads", true, "/review hi"],
    ["rejects the same command for a Harness without live catalogs", false, "/review hi"],
    ["rejects an excluded command before the live catalog loads", true, "/clear"],
  ] as const)("%s", async (_name, liveCommandCatalog, text) => {
    const fixture = createFixture();
    try {
      Object.assign(fixture.adapter, {
        commandCatalog: { commands: [staticCommand] },
        liveCommandCatalog,
      });
      const threadId = await startPiThread(fixture);
      const session = fixture.adapter.sessions[0];
      if (!session) throw new Error("Fake Pi Session was not opened");
      const execute = vi.fn(async ({ turnId }: HarnessCommandInvocation) => ({
        ok: true as const,
        value: { turnId },
      }));
      session.commands = {
        list: async () => ({ ok: true, value: { commands: [staticCommand] } }),
        execute,
      };
      writeRequest(fixture.desktopInput, {
        id: 2,
        method: "turn/start",
        params: { threadId, input: [{ type: "text", text }] },
      });
      const response = await fixture.collector.waitFor((message) => requestId(message, 2));
      if (liveCommandCatalog && text !== "/clear") {
        expect(response).toMatchObject({ result: { turn: {} } });
        expect(execute).not.toHaveBeenCalled();
      } else {
        expect(response).toMatchObject({ error: { code: -32078 } });
      }
    } finally {
      await stopFixture(fixture);
    }
  });
});
