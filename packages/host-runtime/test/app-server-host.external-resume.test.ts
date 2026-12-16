import { MappingStore } from "@codexhost/mapping-store";
import { hostThreadIdSchema } from "@codexhost/shared-contracts";
import { describe, expect, it } from "vitest";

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
