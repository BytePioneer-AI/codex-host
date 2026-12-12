import { appendFile, mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import type { HarnessOutput } from "@codexhost/harness-adapter";
import type { KimiAcpTransportLike } from "../src/kimi-adapter.js";
import { KimiSession } from "../src/kimi-session.js";

it("publishes newly committed notification replies without a history read and stops on close", async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), "kimi-autonomous-"));
  const sessionId = "autonomous-session";
  const sessionDir = path.join(home, "sessions", sessionId);
  const mainHome = path.join(sessionDir, "agents", "main");
  const wirePath = path.join(mainHome, "wire.jsonl");
  const encode = (records: object[]) =>
    records.map((record) => JSON.stringify(record)).join("\n") + "\n";
  const prompt = (turnId: number) => ({
    type: "turn.prompt",
    agentId: "main",
    turnId,
    trigger: "notify",
    origin: { kind: "task", taskId: `task-${turnId}` },
    input: [{ type: "text", text: `Task ${turnId} finished` }],
  });
  await mkdir(mainHome, { recursive: true });
  await writeFile(path.join(home, "session_index.jsonl"), encode([{ sessionId, sessionDir }]));
  await writeFile(
    path.join(sessionDir, "state.json"),
    JSON.stringify({ id: sessionId, cwd: home }),
  );
  await writeFile(
    wirePath,
    encode([prompt(0), { type: "turn.ended", turnId: 0, reason: "completed" }]),
  );
  const transport: KimiAcpTransportLike = {
    sessionId,
    isClosed: false,
    setActivePromptHandler() {},
    setSessionEventHandler() {},
    inspect: async () => ({
      initialize: { protocolVersion: 1, agentCapabilities: {} },
      authReady: true,
    }),
    openSession: async () => ({ sessionId }),
    setConfigOption: async () => [],
    prompt: async () => ({ stopReason: "end_turn" }),
    cancel: async () => {},
    close: async () => {},
  };
  const session = new KimiSession({
    transport,
    sessionId,
    cwd: home,
    kimiCodeHome: home,
    initialState: {},
  });
  const outputs: HarnessOutput[] = [];
  const drain = (async () => {
    for await (const output of session.outputs) outputs.push(output);
  })();
  try {
    // Existing history seeds the observer; opening must not replay old replies.
    expect(await session.readSnapshot()).toMatchObject({ ok: true, value: { turns: [{}] } });
    await appendFile(wirePath, encode([prompt(1)]));

    await appendFile(
      wirePath,
      encode([
        // Parent checkpoint can arrive after the next notification prompt.
        { type: "file_history.checkpoint", turnId: 0, entries: {} },
        {
          type: "context.append_loop_event",
          event: { type: "content.part", part: { type: "text", text: "Background reply" } },
        },
        { type: "turn.ended", turnId: 1, reason: "completed" },
      ]),
    );
    await vi.waitFor(
      () =>
        expect(
          outputs.filter(
            (output) =>
              output.kind === "event" && output.event.type === "turn.autonomous.completed",
          ),
        ).toHaveLength(1),
      { timeout: 2500 },
    );
    expect(outputs).toContainEqual({
      kind: "event",
      event: {
        type: "turn.autonomous.completed",
        snapshot: expect.objectContaining({
          nativeTurnRef: expect.objectContaining({
            nativeSessionId: sessionId,
            nativeTurnKey: "turn:1",
          }),
          items: [
            expect.objectContaining({
              item: expect.objectContaining({ type: "agentMessage", text: "Background reply" }),
            }),
          ],
          outcome: { status: "succeeded" },
        }),
      },
    });
    // Further writes must not replay the completed reply or publish normal user turns.
    await appendFile(
      wirePath,
      encode([
        {
          type: "turn.prompt",
          turnId: 2,
          trigger: "normal",
          input: [{ type: "text", text: "User input" }],
        },
        { type: "turn.ended", turnId: 2, reason: "completed" },
        prompt(3),
        { type: "turn.ended", turnId: 3, reason: "failed" },
      ]),
    );
    await vi.waitFor(
      () =>
        expect(
          outputs.filter(
            (output) =>
              output.kind === "event" && output.event.type === "turn.autonomous.completed",
          ),
        ).toHaveLength(2),
      { timeout: 2500 },
    );
    const history = await session.readSnapshot();
    if (!history.ok) throw new Error(history.error.message);
    for (const output of outputs) {
      if (output.kind === "event" && output.event.type === "turn.autonomous.completed") {
        expect(history.value.turns).toContainEqual(output.event.snapshot);
      }
    }
    await session.close();
    await drain;
    const beforeClose = [...outputs];
    await appendFile(
      wirePath,
      encode([prompt(4), { type: "turn.ended", turnId: 4, reason: "completed" }]),
    );
    await new Promise((resolve) => setTimeout(resolve, 350));
    expect(outputs).toEqual(beforeClose);
  } finally {
    await session.close();
    await drain;
    await rm(home, { recursive: true, force: true });
  }
});
