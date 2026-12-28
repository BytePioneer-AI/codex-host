import { mkdirSync } from "node:fs";
import path from "node:path";
import { FakeHarnessAdapter, FakeHarnessSession } from "@codexhost/harness-adapter/testing";
import { MappingStore } from "@codexhost/mapping-store";
import { harnessIdSchema, hostThreadIdSchema } from "@codexhost/shared-contracts";
import { describe, expect, it, vi } from "vitest";

import { projectExternalSnapshot } from "../src/external-subagent-threads.js";
import { EXTERNAL_RESUME_INTERRUPTED_UNSUPPORTED } from "../src/external-turn-input.js";
import {
  closeFixture,
  createFixture,
  method,
  requestId,
  startPiThread,
  startPiTurn,
  stopFixture,
  turnEvent,
  writeRequest,
} from "./app-server-host-fixture.js";

describe("External Thread resume of an interrupted Turn", () => {
  it("explains that Desktop's inputless resume is unsupported without starting a Turn", async () => {
    const fixture = createFixture();
    try {
      const threadId = await startPiThread(fixture);
      const turnId = await startPiTurn(fixture, threadId, 2);
      await fixture.collector.waitFor((message) => turnEvent(message, "turn/started", turnId));
      const session = fixture.adapter.sessions[0];
      if (!session) throw new Error("Fake Pi Session was not opened");
      session.completeCancellationOnRequest();
      writeRequest(fixture.desktopInput, {
        id: 3,
        method: "turn/interrupt",
        params: { threadId, turnId },
      });
      await fixture.collector.waitFor((message) => turnEvent(message, "turn/completed", turnId));
      const started = fixture.collector.messages.filter((message) =>
        method(message, "turn/started"),
      ).length;

      writeRequest(fixture.desktopInput, {
        id: 4,
        method: "turn/start",
        params: { threadId, input: [], turnTrigger: "resume_interrupted_task" },
      });

      await expect(
        fixture.collector.waitFor((message) => requestId(message, 4)),
      ).resolves.toMatchObject({
        error: { code: -32078, message: EXTERNAL_RESUME_INTERRUPTED_UNSUPPORTED },
      });
      expect(
        fixture.collector.messages.filter((message) => method(message, "turn/started")),
      ).toHaveLength(started);
    } finally {
      await stopFixture(fixture);
    }
  });

  it("keeps rejecting an empty submission that is not a resume", async () => {
    const fixture = createFixture();
    try {
      const threadId = await startPiThread(fixture);
      writeRequest(fixture.desktopInput, {
        id: 2,
        method: "turn/start",
        params: { threadId, input: [] },
      });
      await expect(
        fixture.collector.waitFor((message) => requestId(message, 2)),
      ).resolves.toMatchObject({
        error: { code: -32602, message: "External input must be a non-empty array" },
      });
    } finally {
      await stopFixture(fixture);
    }
  });

  it("replays ordinary input matching the hidden resume instruction after reopening storage", async () => {
    const fixture = createFixture();
    const input = [{ type: "text", text: "[CodexHost Resume] Continue the remaining work." }];
    try {
      const threadId = await startPiThread(fixture);
      const session = fixture.adapter.sessions[0]!;
      const originalTurn = await startPiTurn(fixture, threadId, 2);
      await fixture.collector.waitFor((message) =>
        turnEvent(message, "turn/started", originalTurn),
      );
      session.completeCancellationOnRequest();
      writeRequest(fixture.desktopInput, {
        id: 3,
        method: "turn/interrupt",
        params: { threadId, turnId: originalTurn },
      });
      await fixture.collector.waitFor((message) =>
        turnEvent(message, "turn/completed", originalTurn),
      );

      for (const resume of [true, false]) {
        const reply = await fixture.host.handleClientRequest("turn/start", {
          threadId,
          input,
          ...(resume ? { turnTrigger: "resume_interrupted_task" } : {}),
        });
        if ("error" in reply) throw new Error(reply.error.message);
        const { turn } = reply.result as { turn: { id: string } };
        await fixture.collector.waitFor((message) => turnEvent(message, "turn/started", turn.id));
        session.appendText(resume ? "continued work" : "ordinary answer");
        if (resume) {
          const live = await fixture.host.clientSnapshot(threadId);
          expect(live.turnsPage.data.find((entry) => entry.id === turn.id)).toMatchObject({
            items: expect.not.arrayContaining([expect.objectContaining({ type: "userMessage" })]),
          });
        }
        session.succeedTurn();
        await fixture.collector.waitFor((message) => turnEvent(message, "turn/completed", turn.id));
      }

      const native = await session.readSnapshot();
      if (!native.ok) throw new Error(native.error.message);
      await closeFixture(fixture);
      const store = new MappingStore({ directory: fixture.mappingStoreDirectory });
      try {
        await store.initialize();
        const record = await store.getThread(hostThreadIdSchema.parse(threadId));
        if (!record) throw new Error("Missing history");
        expect(native.value.turns.slice(-2).map((turn) => turn.input[0]?.text)).toEqual([
          input[0]!.text,
          input[0]!.text,
        ]);
        const { turns } = await projectExternalSnapshot(store, record, native.value);
        const [resumed, ordinary] = turns.slice(-2);
        expect(resumed?.items).not.toContainEqual(expect.objectContaining({ type: "userMessage" }));
        expect(resumed?.items).toContainEqual(
          expect.objectContaining({ type: "agentMessage", text: "continued work" }),
        );
        expect(ordinary?.items).toContainEqual(
          expect.objectContaining({
            type: "userMessage",
            clientId: null,
            content: [{ ...input[0], text_elements: [] }],
          }),
        );
      } finally {
        await store.close();
      }
    } finally {
      await stopFixture(fixture);
    }
  });
});

describe("External Thread toolOutput carrier when input is empty", () => {
  it("accepts turn/start with input: [] and toolOutput XML payload, forwarding and projecting it verbatim", async () => {
    const fixture = createFixture();
    const xml =
      "<codex_delegation>\n  <source_thread_id>native-src</source_thread_id>\n  <input>hello &lt;ext&gt;</input>\n</codex_delegation>";
    try {
      const threadId = await startPiThread(fixture);
      const session = fixture.adapter.sessions[0]!;
      writeRequest(fixture.desktopInput, {
        id: 2,
        method: "turn/start",
        params: {
          threadId,
          input: [],
          toolOutput: {
            name: "send_message_to_thread",
            namespace: "codex_app",
            output: xml,
            retain: true,
          },
          clientUserMessageId: "tool-output-msg-1",
          additionalContext: "source context",
        },
      });
      const reply = await fixture.collector.waitFor((message) => requestId(message, 2));
      expect(reply).toMatchObject({ result: { turn: { id: expect.any(String) } } });
      const turnId = (reply.result as { turn: { id: string } }).turn.id;
      await fixture.collector.waitFor((message) => turnEvent(message, "turn/started", turnId));
      session.appendText("delegated reply");
      session.succeedTurn();
      await fixture.collector.waitFor((message) => turnEvent(message, "turn/completed", turnId));

      const native = await session.readSnapshot();
      if (!native.ok) throw new Error(native.error.message);
      expect(native.value.turns.at(-1)?.input[0]?.text).toBe(xml);
      const live = await fixture.host.clientSnapshot(threadId);
      expect(live.turnsPage.data.find((entry) => entry.id === turnId)).toMatchObject({
        items: expect.arrayContaining([
          expect.objectContaining({
            type: "userMessage",
            clientId: null,
            content: [{ type: "text", text: xml, text_elements: [] }],
          }),
        ]),
      });
    } finally {
      await stopFixture(fixture);
    }
  });

  it("accepts turn/steer with input: [] and plain toolOutput when the target Thread is busy", async () => {
    const fixture = createFixture();
    try {
      const threadId = await startPiThread(fixture);
      const session = fixture.adapter.sessions[0]!;
      session.completeCancellationOnRequest();
      const firstTurnId = await startPiTurn(fixture, threadId, 2);
      await fixture.collector.waitFor((message) => turnEvent(message, "turn/started", firstTurnId));

      writeRequest(fixture.desktopInput, {
        id: 3,
        method: "turn/steer",
        params: {
          threadId,
          expectedTurnId: firstTurnId,
          input: [],
          toolOutput: {
            name: "send_message_to_thread",
            namespace: "codex_app",
            output: "plain follow-up message",
            retain: true,
          },
          clientUserMessageId: "tool-output-steer-1",
        },
      });
      const reply = await fixture.collector.waitFor((message) => requestId(message, 3));
      expect(reply).toMatchObject({ result: { turnId: expect.any(String) } });
      const startedTurnId = (reply.result as { turnId: string }).turnId;
      await fixture.collector.waitFor((message) =>
        turnEvent(message, "turn/started", startedTurnId),
      );
      session.appendText("steered reply");
      session.succeedTurn();
      await fixture.collector.waitFor((message) =>
        turnEvent(message, "turn/completed", startedTurnId),
      );

      const native = await session.readSnapshot();
      if (!native.ok) throw new Error(native.error.message);
      expect(native.value.turns.at(-1)?.input[0]?.text).toBe("plain follow-up message");
    } finally {
      await stopFixture(fixture);
    }
  });

  it("preserves busy rejection for plain turn/start with toolOutput and rejects malformed toolOutput", async () => {
    const fixture = createFixture();
    try {
      const threadId = await startPiThread(fixture);
      writeRequest(fixture.desktopInput, {
        id: 2,
        method: "turn/start",
        params: {
          threadId,
          input: [],
          toolOutput: { name: "send_message_to_thread", output: "   " },
        },
      });
      await expect(
        fixture.collector.waitFor((message) => requestId(message, 2)),
      ).resolves.toMatchObject({
        error: { code: -32602, message: "External input must be a non-empty array" },
      });

      const activeTurnId = await startPiTurn(fixture, threadId, 3);
      await fixture.collector.waitFor((message) =>
        turnEvent(message, "turn/started", activeTurnId),
      );
      writeRequest(fixture.desktopInput, {
        id: 4,
        method: "turn/start",
        params: {
          threadId,
          input: [],
          toolOutput: {
            name: "send_message_to_thread",
            namespace: "codex_app",
            output: "queued? no, plain turn/start",
            retain: true,
          },
        },
      });
      await expect(
        fixture.collector.waitFor((message) => requestId(message, 4)),
      ).resolves.toMatchObject({
        error: { code: -32072, message: "External Thread already has an active Turn" },
      });
    } finally {
      await stopFixture(fixture);
    }
  });

  it("preserves additionalDirectories across in-place revive, cold turn/start, and clears stale roots when shrunk", async () => {
    const fixture = createFixture();
    (fixture.adapter as { supportsAdditionalDirectories?: boolean }).supportsAdditionalDirectories =
      true;
    const openSpy = vi.spyOn(fixture.adapter, "open");
    try {
      const rootA = path.join(fixture.mappingStoreDirectory, "alpha");
      const rootB = path.join(fixture.mappingStoreDirectory, "beta");
      const rootC = path.join(fixture.mappingStoreDirectory, "gamma");
      mkdirSync(rootA, { recursive: true });
      mkdirSync(rootB, { recursive: true });
      mkdirSync(rootC, { recursive: true });
      writeRequest(fixture.desktopInput, {
        id: 1,
        method: "thread/start",
        params: {
          model: "codexhost/pi-native",
          cwd: rootA,
          runtimeWorkspaceRoots: [rootA, rootB],
        },
      });
      const started = await fixture.collector.waitFor((message) => requestId(message, 1));
      const threadId = (started.result as { thread: { id: string } }).thread.id;
      expect(openSpy).toHaveBeenLastCalledWith(
        expect.objectContaining({ kind: "create", additionalDirectories: [rootB] }),
      );

      // Fault the live idle session and force in-place #reviveIdleSession via thread/read.
      const firstSession = fixture.adapter.sessions[0]!;
      vi.spyOn(firstSession, "readSnapshot").mockResolvedValueOnce({
        ok: false,
        error: { code: "invalidState", message: "session closed", retryable: true },
      });
      writeRequest(fixture.desktopInput, {
        id: 2,
        method: "thread/read",
        params: { threadId, includeTurns: true },
      });
      await fixture.collector.waitFor((message) => requestId(message, 2));
      expect(openSpy).toHaveBeenLastCalledWith(
        expect.objectContaining({ kind: "resume", additionalDirectories: [rootB] }),
      );

      // Reopen storage in a fresh AppServerHost (cold restore) and send turn/start with updated roots [A, C].
      const savedRef = fixture.adapter.sessions.at(-1)!.initialState.nativeRef!;
      await closeFixture(fixture);
      const reopenedAdapter = new FakeHarnessAdapter(harnessIdSchema.parse("pi"));
      (
        reopenedAdapter as { supportsAdditionalDirectories?: boolean }
      ).supportsAdditionalDirectories = true;
      const openSpy2 = vi.spyOn(reopenedAdapter, "open").mockImplementation(async (input) => {
        const session = new FakeHarnessSession(
          reopenedAdapter.harnessId,
          reopenedAdapter.catalog,
          "model" in input ? input.model : undefined,
          savedRef,
        );
        reopenedAdapter.sessions.push(session);
        return { ok: true, value: session };
      });
      const reopened = createFixture({
        externalAdapters: new Map([["pi", reopenedAdapter]]),
        mappingStoreDirectory: fixture.mappingStoreDirectory,
      });
      try {
        writeRequest(reopened.desktopInput, {
          id: 10,
          method: "turn/start",
          params: {
            threadId,
            input: [{ type: "text", text: "follow-up with C" }],
            runtimeWorkspaceRoots: [rootA, rootC],
          },
        });
        const reply10 = await reopened.collector.waitFor((message) => requestId(message, 10));
        expect(reply10).not.toHaveProperty("error");
        expect(openSpy2).toHaveBeenLastCalledWith(
          expect.objectContaining({ kind: "resume", additionalDirectories: [rootC] }),
        );
        const turn10Id = (reply10.result as { turn: { id: string } }).turn.id;
        await reopened.collector.waitFor((message) => turnEvent(message, "turn/started", turn10Id));
        reopened.adapter.sessions.at(-1)!.succeedTurn();
        await reopened.collector.waitFor((message) =>
          turnEvent(message, "turn/completed", turn10Id),
        );

        // Shrinking to single-root [A] clears persisted runtimeWorkspaceRoots on disk.
        writeRequest(reopened.desktopInput, {
          id: 11,
          method: "turn/start",
          params: {
            threadId,
            input: [{ type: "text", text: "now single root" }],
            runtimeWorkspaceRoots: [rootA],
          },
        });
        const reply11 = await reopened.collector.waitFor((message) => requestId(message, 11));
        expect(reply11).not.toHaveProperty("error");
        const reopenedWithoutRemovedRoot = openSpy2.mock.calls.at(-1)?.[0];
        expect(reopenedWithoutRemovedRoot?.kind).toBe("resume");
        expect(reopenedWithoutRemovedRoot?.additionalDirectories ?? []).toEqual([]);
        const turn11Id = (reply11.result as { turn: { id: string } }).turn.id;
        await reopened.collector.waitFor((message) => turnEvent(message, "turn/started", turn11Id));
        reopened.adapter.sessions.at(-1)!.succeedTurn();
        await reopened.collector.waitFor((message) =>
          turnEvent(message, "turn/completed", turn11Id),
        );
        const storedAfterShrink = await reopened.mappingStore.getThread(
          hostThreadIdSchema.parse(threadId),
        );
        expect(storedAfterShrink?.runtimeWorkspaceRoots).toBeUndefined();
      } finally {
        await stopFixture(reopened);
      }
    } finally {
      await stopFixture(fixture);
    }
  });
});
