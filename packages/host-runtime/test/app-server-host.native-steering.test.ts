import { FakeHarnessSession } from "@codexhost/harness-adapter/testing";
import type { JsonObject } from "@codexhost/protocol-core";
import { harnessCommandDescriptorSchema } from "@codexhost/shared-contracts";
import { describe, expect, it, vi } from "vitest";

import {
  createFixture,
  method,
  requestId,
  completePiTurn,
  startExternalThread,
  startPiThread,
  startPiTurn,
  stopFixture,
  turnEvent,
  writeRequest,
} from "./app-server-host-fixture.js";

function steeredUserMessage(message: JsonObject, turnId: string): JsonObject | null {
  if (!method(message, "item/started")) return null;
  const params = message.params as JsonObject;
  const item = params.item as JsonObject;
  return params.turnId === turnId && item.type === "userMessage" ? item : null;
}

describe("Native steering", () => {
  it("refuses submission-only peer group steers without interrupting the active Turn", async () => {
    const fixture = createFixture();
    fixture.adapter.supportsSteer = true;
    try {
      const threadId = await startPiThread(fixture);
      const turnId = await startPiTurn(fixture, threadId);
      const session = fixture.adapter.sessions[0]!;
      delete session.capabilities.confirmedSteer;
      const submit = () =>
        fixture.host.handleClientRequest("turn/steer", {
          threadId,
          expectedTurnId: turnId,
          input: [{ type: "text", text: "correction" }],
          codexhostSteerStrictTarget: true,
          codexhostSteerDelivery: "activeTurn",
          codexhostRequireConfirmedSteer: true,
        });
      await expect(submit()).resolves.toMatchObject({ result: { delivery: "rejected" } });
      expect(session.steers).toHaveLength(0);
      Object.assign(session, {
        readCapabilities: async (options?: { requireConfirmation?: true }) => ({
          ...session.capabilities,
          ...(options?.requireConfirmation ? { confirmedSteer: "text" } : {}),
        }),
      });
      await expect(submit()).resolves.toMatchObject({ result: { turnId, delivery: "activeTurn" } });
      expect(session.steers).toMatchObject([{ turnId, requireConfirmation: true }]);
    } finally {
      await stopFixture(fixture);
    }
  });

  it("sends rewritten Delegation mentions to the Harness and shows the typed text", async () => {
    const fixture = createFixture();
    fixture.adapter.supportsSteer = true;
    try {
      const threadId = await startPiThread(fixture);
      const turnId = await startPiTurn(fixture, threadId);
      const session = fixture.adapter.sessions[0];
      if (!session) throw new Error("Fake Session was not opened");
      const typed = "ask [@Grok](subagent://codexhost.grok) to review";

      writeRequest(fixture.desktopInput, {
        id: 30,
        method: "turn/steer",
        params: {
          threadId,
          expectedTurnId: turnId,
          clientUserMessageId: "mention-message",
          input: [{ type: "text", text: typed }],
        },
      });
      await expect(
        fixture.collector.waitFor((message) => requestId(message, 30)),
      ).resolves.toMatchObject({ result: { turnId, delivery: "activeTurn" } });
      const sent = session.steers[0]?.input[0]?.text ?? "";
      expect(sent).toContain("@Grok to review");
      expect(sent).toContain("[codexhost delegation]");
      const item = await fixture.collector.waitFor(
        (message) => steeredUserMessage(message, turnId) !== null,
      );
      expect(steeredUserMessage(item, turnId)).toMatchObject({
        clientId: "mention-message",
        content: [{ type: "text", text: typed }],
      });
    } finally {
      await stopFixture(fixture);
    }
  });

  it("takes a Desktop steer into the active Turn and settles Desktop's optimistic message", async () => {
    const fixture = createFixture();
    fixture.adapter.supportsSteer = true;
    try {
      const threadId = await startPiThread(fixture);
      const turnId = await startPiTurn(fixture, threadId);
      const session = fixture.adapter.sessions[0];
      if (!session) throw new Error("Fake Session was not opened");

      writeRequest(fixture.desktopInput, {
        id: 10,
        method: "codexhost/thread/steering/inspect",
        params: { threadId },
      });
      await expect(
        fixture.collector.waitFor((message) => requestId(message, 10)),
      ).resolves.toMatchObject({ result: { delivery: "activeTurn" } });

      writeRequest(fixture.desktopInput, {
        id: 11,
        method: "turn/steer",
        params: {
          threadId,
          expectedTurnId: turnId,
          clientUserMessageId: "desktop-message",
          input: [{ type: "text", text: "also check the tests" }],
        },
      });
      await expect(
        fixture.collector.waitFor((message) => requestId(message, 11)),
      ).resolves.toMatchObject({ result: { turnId, delivery: "activeTurn" } });
      const item = await fixture.collector.waitFor(
        (message) => steeredUserMessage(message, turnId) !== null,
      );
      expect(steeredUserMessage(item, turnId)).toMatchObject({
        clientId: "desktop-message",
        content: [{ type: "text", text: "also check the tests" }],
      });
      expect(session.steers).toEqual([expect.objectContaining({ type: "turn.steer", turnId })]);

      session.succeedTurn();
      await fixture.collector.waitFor((message) => turnEvent(message, "turn/completed", turnId));
    } finally {
      await stopFixture(fixture);
    }
  });

  it("settles the optimistic message when native acceptance completes the Turn", async () => {
    const fixture = createFixture();
    fixture.adapter.supportsSteer = true;
    try {
      const threadId = await startPiThread(fixture);
      const turnId = await startPiTurn(fixture, threadId);
      const session = fixture.adapter.sessions[0];
      if (!session) throw new Error("Fake Session was not opened");
      session.completeTurnOnNextSteerAcceptance();

      writeRequest(fixture.desktopInput, {
        id: 12,
        method: "turn/steer",
        params: {
          threadId,
          expectedTurnId: turnId,
          clientUserMessageId: "finishing-message",
          input: [{ type: "text", text: "final direction" }],
        },
      });

      await expect(
        fixture.collector.waitFor((message) => requestId(message, 12)),
      ).resolves.toMatchObject({ result: { turnId, delivery: "activeTurn" } });
      const item = await fixture.collector.waitFor(
        (message) => steeredUserMessage(message, turnId) !== null,
      );
      expect(steeredUserMessage(item, turnId)).toMatchObject({
        clientId: "finishing-message",
        content: [{ type: "text", text: "final direction" }],
      });
      const completed = await fixture.collector.waitFor((message) =>
        turnEvent(message, "turn/completed", turnId),
      );
      expect(((completed.params as JsonObject).turn as JsonObject).items).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ type: "userMessage", clientId: "finishing-message" }),
        ]),
      );
    } finally {
      await stopFixture(fixture);
    }
  });

  it("refuses Fork and undo of a steered Turn until Desktop rereads the Thread", async () => {
    const fixture = createFixture();
    fixture.adapter.supportsSteer = true;
    try {
      const threadId = await startPiThread(fixture);
      const turnId = await startPiTurn(fixture, threadId);
      const session = fixture.adapter.sessions[0];
      if (!session) throw new Error("Fake Session was not opened");

      writeRequest(fixture.desktopInput, {
        id: 11,
        method: "turn/steer",
        params: {
          threadId,
          expectedTurnId: turnId,
          input: [{ type: "text", text: "also check the tests" }],
        },
      });
      await fixture.collector.waitFor((message) => requestId(message, 11));
      session.succeedTurn();
      await fixture.collector.waitFor((message) => turnEvent(message, "turn/completed", turnId));

      writeRequest(fixture.desktopInput, {
        id: 12,
        method: "thread/fork",
        params: { threadId, lastTurnId: turnId },
      });
      await expect(
        fixture.collector.waitFor((message) => requestId(message, 12)),
      ).resolves.toMatchObject({ error: { code: -32080 } });
      writeRequest(fixture.desktopInput, {
        id: 13,
        method: "thread/fork",
        params: { threadId },
      });
      await expect(
        fixture.collector.waitFor((message) => requestId(message, 13)),
      ).resolves.toMatchObject({ error: { code: -32080 } });
      writeRequest(fixture.desktopInput, {
        id: 14,
        method: "thread/rollback",
        params: { threadId, numTurns: 1 },
      });
      await expect(
        fixture.collector.waitFor((message) => requestId(message, 14)),
      ).resolves.toMatchObject({ error: { code: -32080 } });

      const nextTurnId = await completePiTurn(fixture, threadId, 15);
      writeRequest(fixture.desktopInput, {
        id: 16,
        method: "thread/fork",
        params: { threadId, beforeTurnId: nextTurnId },
      });
      await expect(
        fixture.collector.waitFor((message) => requestId(message, 16)),
      ).resolves.toMatchObject({ error: { code: -32080 } });
      expect(fixture.adapter.sessions).toHaveLength(1);

      // Reading items or a page containing only the newer, unsteered Turn must
      // not unlock the earlier steered boundary that Desktop has not reread.
      for (const [index, read] of [
        {
          method: "thread/items/list",
          params: { threadId, turnId: nextTurnId },
        },
        {
          method: "thread/turns/list",
          params: { threadId, limit: 1, sortDirection: "desc" },
        },
        {
          method: "thread/resume",
          params: {
            threadId,
            excludeTurns: true,
            initialTurnsPage: { limit: 1, sortDirection: "desc" },
          },
        },
      ].entries()) {
        const id = 100 + index * 2;
        writeRequest(fixture.desktopInput, { id, ...read });
        await expect(
          fixture.collector.waitFor((message) => requestId(message, id)),
        ).resolves.not.toHaveProperty("error");
        writeRequest(fixture.desktopInput, {
          id: id + 1,
          method: "thread/fork",
          params: { threadId, lastTurnId: turnId },
        });
        await expect(
          fixture.collector.waitFor((message) => requestId(message, id + 1)),
        ).resolves.toMatchObject({ error: { code: -32080 } });
      }

      writeRequest(fixture.desktopInput, { id: 17, method: "thread/resume", params: { threadId } });
      await fixture.collector.waitFor((message) => requestId(message, 17));
      writeRequest(fixture.desktopInput, {
        id: 18,
        method: "thread/fork",
        params: { threadId, lastTurnId: turnId },
      });
      const forked = await fixture.collector.waitFor((message) => requestId(message, 18));
      expect(forked).not.toHaveProperty("error");
    } finally {
      await stopFixture(fixture);
    }
  });

  it("keeps steer protection when a busy Thread read returns live projections", async () => {
    const fixture = createFixture();
    fixture.adapter.supportsSteer = true;
    try {
      const threadId = await startPiThread(fixture);
      const turnId = await startPiTurn(fixture, threadId);
      const session = fixture.adapter.sessions[0];
      if (!session) throw new Error("Fake Session was not opened");
      writeRequest(fixture.desktopInput, {
        id: 30,
        method: "turn/steer",
        params: {
          threadId,
          expectedTurnId: turnId,
          input: [{ type: "text", text: "keep this input" }],
        },
      });
      await fixture.collector.waitFor((message) => requestId(message, 30));
      session.succeedTurn();
      await fixture.collector.waitFor((message) => turnEvent(message, "turn/completed", turnId));
      const nextTurnId = await startPiTurn(fixture, threadId, 31);
      writeRequest(fixture.desktopInput, {
        id: 32,
        method: "thread/read",
        params: { threadId, includeTurns: true },
      });
      await expect(
        fixture.collector.waitFor((message) => requestId(message, 32)),
      ).resolves.not.toHaveProperty("error");
      session.succeedTurn();
      await fixture.collector.waitFor((message) =>
        turnEvent(message, "turn/completed", nextTurnId),
      );
      writeRequest(fixture.desktopInput, {
        id: 33,
        method: "thread/fork",
        params: { threadId, lastTurnId: turnId },
      });
      await expect(
        fixture.collector.waitFor((message) => requestId(message, 33)),
      ).resolves.toMatchObject({ error: { code: -32080 } });
    } finally {
      await stopFixture(fixture);
    }
  });

  it("keeps Fork and undo blocked after idle Session restoration until history is read", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
    const fixture = createFixture();
    fixture.adapter.supportsSteer = true;
    try {
      const threadId = await startPiThread(fixture);
      const turnId = await startPiTurn(fixture, threadId);
      const source = fixture.adapter.sessions[0];
      if (!source) throw new Error("Fake Session was not opened");
      writeRequest(fixture.desktopInput, {
        id: 21,
        method: "turn/steer",
        params: {
          threadId,
          expectedTurnId: turnId,
          input: [{ type: "text", text: "preserve this direction" }],
        },
      });
      await fixture.collector.waitFor((message) => requestId(message, 21));
      source.succeedTurn();
      await fixture.collector.waitFor((message) => turnEvent(message, "turn/completed", turnId));
      const snapshot = await source.readSnapshot();
      if (!snapshot.ok) throw new Error(snapshot.error.message);
      const nativeOpen = fixture.adapter.open.bind(fixture.adapter);
      vi.spyOn(fixture.adapter, "open").mockImplementation(async (input) => {
        if (input.kind === "resume") {
          return {
            ok: true,
            value: new FakeHarnessSession(
              fixture.adapter.harnessId,
              fixture.adapter.catalog,
              undefined,
              input.nativeRef,
              snapshot.value,
            ),
          };
        }
        if (input.kind === "fork") {
          const nativeSessionId = `${input.sourceRef.nativeSessionId}-fork`;
          return {
            ok: true,
            value: new FakeHarnessSession(
              fixture.adapter.harnessId,
              fixture.adapter.catalog,
              undefined,
              { ...input.sourceRef, nativeSessionId },
              {
                ...snapshot.value,
                turns: snapshot.value.turns.map((turn) => ({
                  ...turn,
                  nativeTurnRef: { ...turn.nativeTurnRef, nativeSessionId },
                  ...(turn.checkpoint
                    ? { checkpoint: { ...turn.checkpoint, nativeSessionId } }
                    : {}),
                })),
              },
            ),
          };
        }
        return nativeOpen(input);
      });
      writeRequest(fixture.desktopInput, {
        id: 22,
        method: "codexhost/settings/idle-release/set",
        params: { enabled: true, timeoutMinutes: 10 },
      });
      await fixture.collector.waitFor((message) => requestId(message, 22));
      await vi.advanceTimersByTimeAsync(11 * 60_000);

      writeRequest(fixture.desktopInput, {
        id: 23,
        method: "thread/fork",
        params: { threadId, lastTurnId: turnId },
      });
      await expect(
        fixture.collector.waitFor((message) => requestId(message, 23)),
      ).resolves.toMatchObject({ error: { code: -32080 } });
      writeRequest(fixture.desktopInput, {
        id: 24,
        method: "thread/rollback",
        params: { threadId, numTurns: 1 },
      });
      await expect(
        fixture.collector.waitFor((message) => requestId(message, 24)),
      ).resolves.toMatchObject({ error: { code: -32080 } });

      writeRequest(fixture.desktopInput, { id: 25, method: "thread/resume", params: { threadId } });
      await fixture.collector.waitFor((message) => requestId(message, 25));
      writeRequest(fixture.desktopInput, {
        id: 26,
        method: "thread/fork",
        params: { threadId, lastTurnId: turnId },
      });
      await expect(
        fixture.collector.waitFor((message) => requestId(message, 26)),
      ).resolves.not.toHaveProperty("error");
    } finally {
      await stopFixture(fixture);
      vi.useRealTimers();
    }
  });

  it("unlocks Fork for a loaded Thread only on acknowledged client snapshots containing the settled steered Turn", async () => {
    const fixture = createFixture();
    fixture.adapter.supportsSteer = true;
    try {
      const threadId = await startPiThread(fixture);
      const turn1 = await startPiTurn(fixture, threadId, 2);
      const session = fixture.adapter.sessions[0];
      if (!session) throw new Error("Fake Session was not opened");

      writeRequest(fixture.desktopInput, {
        id: 40,
        method: "turn/steer",
        params: {
          threadId,
          expectedTurnId: turn1,
          input: [{ type: "text", text: "first steered direction" }],
        },
      });
      await fixture.collector.waitFor((message) => requestId(message, 40));
      session.succeedTurn();
      await fixture.collector.waitFor((message) => turnEvent(message, "turn/completed", turn1));

      // An acknowledged snapshot taken while another Turn is running before any idle refresh
      // returns live unhydrated projections and must keep the earlier steered Turn protected.
      const turn2 = await startPiTurn(fixture, threadId, 41);
      await fixture.host.clientSnapshot(threadId, {
        knownTurns: [],
        truncateToolOutput: true,
        acknowledgeHistory: true,
      });
      session.succeedTurn();
      await fixture.collector.waitFor((message) => turnEvent(message, "turn/completed", turn2));
      await expect(
        fixture.host.handleClientRequest("codexhost/thread/fork", { threadId, lastTurnId: turn1 }),
      ).resolves.toMatchObject({ error: { code: -32080 } });

      // Background observer snapshots (notifications, interaction sync) omit acknowledgeHistory
      // and must not drop steer protection even on an idle Thread.
      await fixture.host.clientSnapshot(threadId, { truncateToolOutput: true });
      await expect(
        fixture.host.handleClientRequest("codexhost/thread/fork", { threadId, lastTurnId: turn1 }),
      ).resolves.toMatchObject({ error: { code: -32080 } });

      // Push turn1 beyond the 5-turn client snapshot window, then steer turn6 inside the window.
      await completePiTurn(fixture, threadId, 42);
      await completePiTurn(fixture, threadId, 43);
      await completePiTurn(fixture, threadId, 44);
      const turn6 = await startPiTurn(fixture, threadId, 45);
      writeRequest(fixture.desktopInput, {
        id: 46,
        method: "turn/steer",
        params: {
          threadId,
          expectedTurnId: turn6,
          input: [{ type: "text", text: "latest steered direction" }],
        },
      });
      await fixture.collector.waitFor((message) => requestId(message, 46));
      session.succeedTurn();
      await fixture.collector.waitFor((message) => turnEvent(message, "turn/completed", turn6));

      // An acknowledged snapshot unlocks turn6 (in the returned 5-turn page) but leaves turn1
      // protected because turn1 was not in that page.
      await fixture.host.clientSnapshot(threadId, {
        knownTurns: [],
        truncateToolOutput: true,
        acknowledgeHistory: true,
      });
      await expect(
        fixture.host.handleClientRequest("codexhost/thread/fork", { threadId, lastTurnId: turn1 }),
      ).resolves.toMatchObject({ error: { code: -32080 } });
      await expect(
        fixture.host.handleClientRequest("codexhost/thread/fork", { threadId, lastTurnId: turn6 }),
      ).resolves.not.toHaveProperty("error");
    } finally {
      await stopFixture(fixture);
    }
  });

  it("unlocks Fork after idle release on cold stateless reads and acknowledged client snapshots", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
    const fixture = createFixture();
    fixture.adapter.supportsSteer = true;
    try {
      const steerAndRelease = async (baseId: number) => {
        const threadId = await startExternalThread(fixture, "codexhost/pi-native", baseId);
        const turnId = await startPiTurn(fixture, threadId, baseId + 1);
        const source = fixture.adapter.sessions.at(-1);
        if (!source) throw new Error("Fake Session was not opened");
        writeRequest(fixture.desktopInput, {
          id: baseId + 2,
          method: "turn/steer",
          params: {
            threadId,
            expectedTurnId: turnId,
            input: [{ type: "text", text: "cold steered input" }],
          },
        });
        await fixture.collector.waitFor((message) => requestId(message, baseId + 2));
        source.succeedTurn();
        await fixture.collector.waitFor((message) => turnEvent(message, "turn/completed", turnId));
        const snapshot = await source.readSnapshot();
        if (!snapshot.ok) throw new Error(snapshot.error.message);
        return { threadId, turnId, snapshot };
      };

      const snapshotsByNativeId = new Map<
        string,
        Awaited<ReturnType<FakeHarnessSession["readSnapshot"]>>
      >();
      const nativeOpen = fixture.adapter.open.bind(fixture.adapter);
      fixture.adapter.readSnapshot = async ({ nativeRef }) => {
        const stored = snapshotsByNativeId.get(nativeRef.nativeSessionId);
        if (!stored) {
          return {
            ok: false,
            error: { code: "unsupported", message: "No cold snapshot", retryable: false },
          };
        }
        return stored;
      };
      vi.spyOn(fixture.adapter, "open").mockImplementation(async (input) => {
        if (input.kind === "resume") {
          const stored = snapshotsByNativeId.get(input.nativeRef.nativeSessionId);
          if (stored?.ok) {
            return {
              ok: true,
              value: new FakeHarnessSession(
                fixture.adapter.harnessId,
                fixture.adapter.catalog,
                undefined,
                input.nativeRef,
                stored.value,
              ),
            };
          }
        }
        if (input.kind === "fork") {
          const stored = snapshotsByNativeId.get(input.sourceRef.nativeSessionId);
          if (stored?.ok) {
            const nativeSessionId = `${input.sourceRef.nativeSessionId}-fork`;
            return {
              ok: true,
              value: new FakeHarnessSession(
                fixture.adapter.harnessId,
                fixture.adapter.catalog,
                undefined,
                { ...input.sourceRef, nativeSessionId },
                {
                  ...stored.value,
                  turns: stored.value.turns.map((turn) => ({
                    ...turn,
                    nativeTurnRef: { ...turn.nativeTurnRef, nativeSessionId },
                    ...(turn.checkpoint
                      ? { checkpoint: { ...turn.checkpoint, nativeSessionId } }
                      : {}),
                  })),
                },
              ),
            };
          }
        }
        return nativeOpen(input);
      });

      const webCase = await steerAndRelease(50);
      const desktopCase = await steerAndRelease(60);
      for (const entry of [webCase, desktopCase]) {
        const ref = entry.snapshot.ok ? entry.snapshot.value.state?.nativeRef : undefined;
        const nativeSessionId =
          ref?.nativeSessionId ??
          (entry.snapshot.ok ? entry.snapshot.value.turns[0]?.nativeTurnRef.nativeSessionId : "");
        if (nativeSessionId) snapshotsByNativeId.set(nativeSessionId, entry.snapshot);
      }

      writeRequest(fixture.desktopInput, {
        id: 70,
        method: "codexhost/settings/idle-release/set",
        params: { enabled: true, timeoutMinutes: 10 },
      });
      await fixture.collector.waitFor((message) => requestId(message, 70));
      await vi.advanceTimersByTimeAsync(11 * 60_000);

      // Cold background clientSnapshot without acknowledgeHistory leaves protection intact.
      await fixture.host.clientSnapshot(webCase.threadId, { truncateToolOutput: true });
      await expect(
        fixture.host.handleClientRequest("codexhost/thread/fork", {
          threadId: webCase.threadId,
          lastTurnId: webCase.turnId,
        }),
      ).resolves.toMatchObject({ error: { code: -32080 } });

      // Release again so the acknowledged snapshot exercises the cold read path directly.
      await vi.advanceTimersByTimeAsync(11 * 60_000);
      await fixture.host.clientSnapshot(webCase.threadId, {
        knownTurns: [],
        truncateToolOutput: true,
        acknowledgeHistory: true,
      });
      await expect(
        fixture.host.handleClientRequest("codexhost/thread/fork", {
          threadId: webCase.threadId,
          lastTurnId: webCase.turnId,
        }),
      ).resolves.not.toHaveProperty("error");

      // Cold Desktop thread/items/list keeps protection intact, while cold thread/turns/list unlocks it.
      writeRequest(fixture.desktopInput, {
        id: 71,
        method: "thread/items/list",
        params: { threadId: desktopCase.threadId, turnId: desktopCase.turnId },
      });
      await expect(
        fixture.collector.waitFor((message) => requestId(message, 71)),
      ).resolves.not.toHaveProperty("error");
      writeRequest(fixture.desktopInput, {
        id: 72,
        method: "thread/fork",
        params: { threadId: desktopCase.threadId, lastTurnId: desktopCase.turnId },
      });
      await expect(
        fixture.collector.waitFor((message) => requestId(message, 72)),
      ).resolves.toMatchObject({ error: { code: -32080 } });

      await vi.advanceTimersByTimeAsync(11 * 60_000);
      writeRequest(fixture.desktopInput, {
        id: 73,
        method: "thread/turns/list",
        params: { threadId: desktopCase.threadId, limit: 5, sortDirection: "desc" },
      });
      await expect(
        fixture.collector.waitFor((message) => requestId(message, 73)),
      ).resolves.not.toHaveProperty("error");
      writeRequest(fixture.desktopInput, {
        id: 74,
        method: "thread/fork",
        params: { threadId: desktopCase.threadId, lastTurnId: desktopCase.turnId },
      });
      await expect(
        fixture.collector.waitFor((message) => requestId(message, 74)),
      ).resolves.not.toHaveProperty("error");
    } finally {
      await stopFixture(fixture);
      vi.useRealTimers();
    }
  });

  it("reports replacement mode for a Session without native steering", async () => {
    const fixture = createFixture();
    try {
      const threadId = await startPiThread(fixture);
      await startPiTurn(fixture, threadId);
      writeRequest(fixture.desktopInput, {
        id: 10,
        method: "codexhost/thread/steering/inspect",
        params: { threadId },
      });
      await expect(
        fixture.collector.waitFor((message) => requestId(message, 10)),
      ).resolves.toMatchObject({ result: { delivery: "newTurn" } });
    } finally {
      await stopFixture(fixture);
    }
  });
});

describe("Native steering fallbacks", () => {
  it("guards undoing only the Turns that took steered input", async () => {
    const fixture = createFixture();
    fixture.adapter.supportsSteer = true;
    try {
      const threadId = await startPiThread(fixture);
      const turnId = await startPiTurn(fixture, threadId);
      const session = fixture.adapter.sessions[0];
      if (!session) throw new Error("Fake Session was not opened");
      writeRequest(fixture.desktopInput, {
        id: 60,
        method: "turn/steer",
        params: {
          threadId,
          expectedTurnId: turnId,
          input: [{ type: "text", text: "also check the tests" }],
        },
      });
      await fixture.collector.waitFor((message) => requestId(message, 60));
      session.succeedTurn();
      await fixture.collector.waitFor((message) => turnEvent(message, "turn/completed", turnId));
      await completePiTurn(fixture, threadId, 61);

      writeRequest(fixture.desktopInput, {
        id: 62,
        method: "thread/rollback",
        params: { threadId, numTurns: 2 },
      });
      await expect(
        fixture.collector.waitFor((message) => requestId(message, 62)),
      ).resolves.toMatchObject({ error: { code: -32080 } });
      writeRequest(fixture.desktopInput, {
        id: 63,
        method: "thread/rollback",
        params: { threadId, numTurns: 1 },
      });
      const undoLast = await fixture.collector.waitFor((message) => requestId(message, 63));
      expect((undoLast.error as JsonObject | undefined)?.code).not.toBe(-32080);
    } finally {
      await stopFixture(fixture);
    }
  });

  function steer(
    fixture: ReturnType<typeof createFixture>,
    id: number,
    threadId: string,
    turnId: string,
    text: string,
    extra: JsonObject = {},
  ): Promise<JsonObject> {
    writeRequest(fixture.desktopInput, {
      id,
      method: "turn/steer",
      params: {
        threadId,
        expectedTurnId: turnId,
        clientUserMessageId: `message-${id}`,
        input: [{ type: "text", text }],
        ...extra,
      },
    });
    return fixture.collector.waitFor((message) => requestId(message, id));
  }

  it("stops and restarts when the Harness does not take native input", async () => {
    const fixture = createFixture();
    fixture.adapter.supportsSteer = true;
    try {
      const threadId = await startPiThread(fixture);
      const turnId = await startPiTurn(fixture, threadId);
      const session = fixture.adapter.sessions[0];
      if (!session) throw new Error("Fake Session was not opened");
      session.refuseNextSteer();
      session.completeCancellationOnRequest();
      const response = await steer(fixture, 40, threadId, turnId, "take this instead");
      expect(response).toMatchObject({ result: { delivery: "newTurn" } });
      expect((response.result as JsonObject).turnId).not.toBe(turnId);
      expect(session.steers).toHaveLength(0);
      expect(
        fixture.collector.messages.some((message) => steeredUserMessage(message, turnId) !== null),
      ).toBe(false);
      session.succeedTurn();
    } finally {
      await stopFixture(fixture);
    }
  });

  it.each(["top-level", "native-context"])(
    "waits out a Renderer-presented activeTurn refusal and then starts it (%s)",
    async (format) => {
      const fixture = createFixture();
      fixture.adapter.supportsSteer = true;
      try {
        const threadId = await startPiThread(fixture);
        const turnId = await startPiTurn(fixture, threadId);
        const session = fixture.adapter.sessions[0];
        if (!session) throw new Error("Fake Session was not opened");
        const execute = vi.spyOn(session, "execute");
        const context = (id: number): JsonObject =>
          format === "top-level"
            ? { codexhostSteerDelivery: "activeTurn" }
            : {
                additionalContext: {
                  codexhost_external_steering: {
                    kind: "application",
                    value: JSON.stringify({
                      expectedTurnId: turnId,
                      clientUserMessageId: `message-${id}`,
                      delivery: "activeTurn",
                    }),
                  },
                },
              };
        session.refuseNextSteer();
        let answered = false;
        const pending = steer(fixture, 41, threadId, turnId, "presented in this Turn", context(41));
        void pending.then(
          () => {
            answered = true;
          },
          () => {
            answered = true;
          },
        );
        await vi.waitFor(() =>
          expect(execute).toHaveBeenCalledWith(expect.objectContaining({ type: "turn.steer" })),
        );
        // The presented steer is not turned into an interruption: no cancel, no early failure.
        expect(execute).not.toHaveBeenCalledWith(expect.objectContaining({ type: "turn.cancel" }));
        expect(answered).toBe(false);
        session.succeedTurn();
        const response = await pending;
        expect(response).toMatchObject({ result: { delivery: "newTurn" } });
        expect((response.result as JsonObject).turnId).not.toBe(turnId);
        expect(
          fixture.collector.messages.some(
            (message) => steeredUserMessage(message, turnId) !== null,
          ),
        ).toBe(false);
      } finally {
        await stopFixture(fixture);
      }
    },
  );

  it("follows a Renderer-presented newTurn delivery even when native steering is available", async () => {
    const fixture = createFixture();
    fixture.adapter.supportsSteer = true;
    try {
      const threadId = await startPiThread(fixture);
      const turnId = await startPiTurn(fixture, threadId);
      const session = fixture.adapter.sessions[0];
      if (!session) throw new Error("Fake Session was not opened");
      session.completeCancellationOnRequest();
      const response = await steer(fixture, 43, threadId, turnId, "restart with this", {
        codexhostSteerDelivery: "newTurn",
      });
      expect(response).toMatchObject({ result: { delivery: "newTurn" } });
      expect(session.steers).toHaveLength(0);
      session.succeedTurn();
    } finally {
      await stopFixture(fixture);
    }
  });

  it("answers a marked start from the Host Turn even if a Harness command reports another", async () => {
    const fixture = createFixture();
    fixture.adapter.supportsSteer = true;
    try {
      const threadId = await startPiThread(fixture);
      const turnId = await startPiTurn(fixture, threadId);
      const session = fixture.adapter.sessions[0];
      if (!session) throw new Error("Fake Session was not opened");
      const execute = vi.fn(async () => ({
        ok: true as const,
        value: { turnId: "harness-reported-turn" as never },
      }));
      session.commands = {
        list: async () => ({
          ok: true,
          value: {
            commands: [
              harnessCommandDescriptorSchema.parse({
                id: "fake.slash.review",
                invocation: "/review",
                label: "Review",
                argumentMode: "text",
              }),
            ],
          },
        }),
        execute,
      };
      session.completeCancellationOnRequest();
      writeRequest(fixture.desktopInput, {
        id: 47,
        method: "turn/start",
        params: {
          threadId,
          input: [{ type: "text", text: "/review", text_elements: [] }],
          clientUserMessageId: "message-47",
          additionalContext: {
            codexhost_external_steering: {
              kind: "application",
              value: JSON.stringify({
                expectedTurnId: turnId,
                clientUserMessageId: "message-47",
                delivery: "newTurn",
              }),
            },
          },
        },
      });
      const response = await fixture.collector.waitFor((message) => requestId(message, 47));
      expect(response).toMatchObject({ result: { turn: { status: "inProgress" } } });
      expect(execute).toHaveBeenCalledOnce();
    } finally {
      await stopFixture(fixture);
    }
  });

  it("stops and restarts for a Harness command, and inspection says so", async () => {
    const fixture = createFixture();
    fixture.adapter.supportsSteer = true;
    try {
      const threadId = await startPiThread(fixture);
      const turnId = await startPiTurn(fixture, threadId);
      const session = fixture.adapter.sessions[0];
      if (!session) throw new Error("Fake Session was not opened");
      session.commands = {
        list: async () => ({ ok: true, value: { commands: [] } }),
        execute: async ({ turnId: commandTurnId }) => ({
          ok: true,
          value: { turnId: commandTurnId },
        }),
      };
      writeRequest(fixture.desktopInput, {
        id: 44,
        method: "codexhost/thread/steering/inspect",
        params: { threadId, text: "/compact" },
      });
      await expect(
        fixture.collector.waitFor((message) => requestId(message, 44)),
      ).resolves.toMatchObject({ result: { delivery: "newTurn" } });
      writeRequest(fixture.desktopInput, {
        id: 45,
        method: "codexhost/thread/steering/inspect",
        params: { threadId, text: "plain direction" },
      });
      await expect(
        fixture.collector.waitFor((message) => requestId(message, 45)),
      ).resolves.toMatchObject({ result: { delivery: "activeTurn" } });
      session.completeCancellationOnRequest();
      await steer(fixture, 46, threadId, turnId, "/compact");
      expect(session.steers).toHaveLength(0);
      await vi.waitFor(() =>
        expect(fixture.collector.messages.some((message) => method(message, "turn/started"))).toBe(
          true,
        ),
      );
    } finally {
      await stopFixture(fixture);
    }
  });

  it("refuses turn/steer during manual /compact without injecting into or cancelling compaction", async () => {
    const fixture = createFixture();
    fixture.adapter.supportsSteer = true;
    try {
      const threadId = await startPiThread(fixture);
      const session = fixture.adapter.sessions[0];
      if (!session) throw new Error("Fake Session was not opened");
      const compactCommand = harnessCommandDescriptorSchema.parse({
        id: "fake.compact",
        invocation: "/compact",
        label: "Compact",
        argumentMode: "text",
      });
      session.commands = {
        list: async () => ({ ok: true, value: { commands: [compactCommand] } }),
        execute: async ({ turnId: commandTurnId }) => {
          await session.execute({
            type: "turn.start",
            turnId: commandTurnId,
            input: [{ type: "text", text: "/compact" }],
          });
          return { ok: true, value: { turnId: commandTurnId } };
        },
      };
      writeRequest(fixture.desktopInput, {
        id: 50,
        method: "turn/start",
        params: { threadId, input: [{ type: "text", text: "/compact" }] },
      });
      const started = await fixture.collector.waitFor((message) => requestId(message, 50));
      const compactTurnId = String(((started.result as JsonObject).turn as JsonObject).id);
      await fixture.collector.waitFor((message) =>
        turnEvent(message, "turn/started", compactTurnId),
      );

      // Even if the adapter still reports capabilities.steer === true, ephemeral command Turns
      // never advertise activeTurn native steering and manual /compact refuses turn/steer.
      expect(session.capabilities.steer).toBe(true);
      writeRequest(fixture.desktopInput, {
        id: 51,
        method: "codexhost/thread/steering/inspect",
        params: { threadId, text: "next task after compact" },
      });
      await expect(
        fixture.collector.waitFor((message) => requestId(message, 51)),
      ).resolves.toMatchObject({ result: { delivery: "newTurn" } });

      const executeSpy = vi.spyOn(session, "execute");
      await expect(
        steer(fixture, 52, threadId, compactTurnId, "next task after compact", {
          codexhostSteerStrictTarget: true,
        }),
      ).resolves.toMatchObject({ error: { code: -32074 } });
      expect(session.steers).toHaveLength(0);
      expect(executeSpy).not.toHaveBeenCalledWith(expect.objectContaining({ type: "turn.cancel" }));

      // The compaction Turn stays uninterrupted and completes cleanly.
      session.succeedTurn();
      await fixture.collector.waitFor((message) =>
        turnEvent(message, "turn/completed", compactTurnId),
      );
    } finally {
      await stopFixture(fixture);
    }
  });
});
