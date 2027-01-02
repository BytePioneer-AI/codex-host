import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { SessionNotification } from "@agentclientprotocol/sdk";
import { AcpTurnOutput, GenericAcpAdapter, defaultClassifyAcpTool } from "@codexhost/adapter-acp";
import type { HarnessOutput, HarnessSession, HostEvent } from "@codexhost/harness-adapter";
import { CodexTurnProjector, type ProjectableHostEvent } from "@codexhost/protocol-core";
import { hostTurnIdSchema, type HostTurnId } from "@codexhost/shared-contracts";
import { afterEach, describe, expect, test } from "vitest";

const FIXTURE_PATH = fileURLToPath(new URL("./fixtures/generic-acp-agent.mjs", import.meta.url));
const adapters: GenericAcpAdapter[] = [];
const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "generic-acp-native-cap-"));
  tempDirs.push(dir);
  return dir;
}

function createAdapter(options: {
  id: string;
  env?: Record<string, string>;
  logFile?: string;
}): GenericAcpAdapter {
  const args = [FIXTURE_PATH, ...(options.logFile ? ["--log", options.logFile] : [])];
  const adapter = new GenericAcpAdapter({
    config: {
      id: options.id,
      command: process.execPath,
      args,
      ...(options.env ? { env: options.env } : {}),
    },
    environment: process.env,
  });
  adapters.push(adapter);
  return adapter;
}

function collectOutputs(session: HarnessSession) {
  const items: HarnessOutput[] = [];
  const waiters: Array<() => void> = [];
  const notify = () => {
    for (const wake of waiters.splice(0)) wake();
  };
  const done = (async () => {
    for await (const output of session.outputs) {
      items.push(output);
      notify();
    }
    notify();
  })();
  const waitFor = async <T>(
    predicate: (outputs: readonly HarnessOutput[]) => T | undefined,
    timeoutMs = 10_000,
  ): Promise<T> => {
    const deadline = Date.now() + timeoutMs;
    while (true) {
      const match = predicate(items);
      if (match !== undefined) return match;
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw new Error(`Timed out waiting for output; received ${items.length} outputs`);
      }
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, Math.min(remaining, 100));
        waiters.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
  };
  return { items, done, waitFor };
}

async function runTurn(
  session: HarnessSession,
  out: ReturnType<typeof collectOutputs>,
  turnKey: string,
  input: Array<{ type: "text"; text: string }>,
): Promise<HostTurnId> {
  const turnId = hostTurnIdSchema.parse(turnKey);
  const res = await session.execute({ type: "turn.start", turnId, input });
  expect(res.ok).toBe(true);
  await out.waitFor((list) =>
    list.find(
      (o) => o.kind === "event" && o.event.type === "turn.completed" && o.event.turnId === turnId,
    ),
  );
  return turnId;
}

function agentMessageText(outputs: readonly HarnessOutput[], turnId: HostTurnId): string {
  return outputs
    .filter(
      (o): o is Extract<HarnessOutput, { kind: "event" }> =>
        o.kind === "event" &&
        o.event.type === "item.completed" &&
        o.event.turnId === turnId &&
        o.event.snapshot.item.type === "agentMessage",
    )
    .map((o) =>
      o.event.type === "item.completed" && o.event.snapshot.item.type === "agentMessage"
        ? o.event.snapshot.item.text
        : "",
    )
    .join("");
}

afterEach(async () => {
  await Promise.allSettled(adapters.splice(0).map((adapter) => adapter.close()));
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("Generic ACP native capabilities", () => {
  test("merges PromptResponse.usage with usage_update, accumulates tokens, emits timed usage.request, and handles non-unified or invalid usage", async () => {
    const dir = makeTempDir();
    const adapter = createAdapter({ id: "acp.usage" });
    const opened = await adapter.open({ kind: "create", cwd: dir });
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    const session = opened.value;
    const out = collectOutputs(session);

    // Turn 1: usage_update + PromptResponse.usage with timing.
    const turn1 = await runTurn(session, out, "u-turn-1", [{ type: "text", text: "usage-turn-1" }]);
    const requests1 = out.items.flatMap((o) =>
      o.kind === "event" && o.event.type === "usage.request" ? [o.event.request] : [],
    );
    expect(requests1).toHaveLength(1);
    expect(requests1[0]).toMatchObject({
      requestId: turn1,
      model: "model-a",
      inputTokens: 1000,
      outputTokens: 200,
      cachedInputTokens: 400,
      cacheWriteInputTokens: 100,
      reasoningOutputTokens: 50,
    });
    expect(typeof requests1[0]?.startedAtMs).toBe("number");
    expect(typeof requests1[0]?.completedAtMs).toBe("number");
    expect(requests1[0]!.completedAtMs!).toBeGreaterThan(requests1[0]!.startedAtMs!);

    const turn1Usage = out.items.find(
      (o) =>
        o.kind === "event" &&
        o.event.type === "session.usage.changed" &&
        o.event.observedForTurnId === turn1,
    );
    expect(turn1Usage).toBeDefined();
    if (turn1Usage?.kind === "event" && turn1Usage.event.type === "session.usage.changed") {
      expect(turn1Usage.event.usage).toMatchObject({
        contextUsedTokens: 1200,
        contextWindowTokens: 8000,
        totalCostUsd: 0.02,
        costSource: "native",
        inputTokens: 1000,
        outputTokens: 200,
        totalTokens: 1200,
        cachedInputTokens: 400,
        cacheWriteInputTokens: 100,
        reasoningOutputTokens: 50,
      });
    }

    // Turn 2: mid-turn usage_update retains Turn 1 cumulative tokens, then Turn 2 reports cumulative totals
    // and emits only the per-turn delta (500/100) as usage.request.
    const countBeforeTurn2 = out.items.length;
    const turn2 = await runTurn(session, out, "u-turn-2", [{ type: "text", text: "usage-turn-2" }]);
    const turn2UsageEvents = out.items
      .slice(countBeforeTurn2)
      .flatMap((o) =>
        o.kind === "event" && o.event.type === "session.usage.changed" ? [o.event] : [],
      );
    expect(turn2UsageEvents.length).toBeGreaterThanOrEqual(2);
    // Mid-turn usage_update keeps Turn 1 cumulative token totals while updating context/cost.
    expect(turn2UsageEvents[0]?.usage).toMatchObject({
      contextUsedTokens: 2500,
      contextWindowTokens: 8000,
      totalCostUsd: 0.05,
      inputTokens: 1000,
      outputTokens: 200,
      totalTokens: 1200,
      cachedInputTokens: 400,
      cacheWriteInputTokens: 100,
      reasoningOutputTokens: 50,
    });
    // End-of-turn merged usage reflects cumulative totals without double-counting Turn 1.
    const turn2Observed = turn2UsageEvents.find((e) => e.observedForTurnId === turn2);
    expect(turn2Observed?.usage).toMatchObject({
      contextUsedTokens: 2500,
      contextWindowTokens: 8000,
      totalCostUsd: 0.05,
      inputTokens: 1500,
      outputTokens: 300,
      totalTokens: 1800,
      cachedInputTokens: 600,
      cacheWriteInputTokens: 150,
      reasoningOutputTokens: 70,
    });
    const req2 = out.items
      .flatMap((o) =>
        o.kind === "event" && o.event.type === "usage.request" ? [o.event.request] : [],
      )
      .find((r) => r.requestId === turn2);
    expect(req2).toMatchObject({
      requestId: turn2,
      inputTokens: 500,
      outputTokens: 100,
      cachedInputTokens: 200,
      cacheWriteInputTokens: 50,
      reasoningOutputTokens: 20,
    });

    // Duplicate cumulative snapshot must not emit another usage.request.
    const requestsBeforeDup = out.items.filter(
      (o) => o.kind === "event" && o.event.type === "usage.request",
    ).length;
    await runTurn(session, out, "u-turn-dup", [{ type: "text", text: "usage-duplicate" }]);
    const requestsAfterDup = out.items.filter(
      (o) => o.kind === "event" && o.event.type === "usage.request",
    ).length;
    expect(requestsAfterDup).toBe(requestsBeforeDup);

    // Turn with tool execution must omit startedAtMs/completedAtMs so tool wait time does not skew TPS.
    const turnTool = await runTurn(session, out, "u-turn-tool", [
      { type: "text", text: "usage-tool-turn" },
    ]);
    const reqTool = out.items
      .flatMap((o) =>
        o.kind === "event" && o.event.type === "usage.request" ? [o.event.request] : [],
      )
      .find((r) => r.requestId === turnTool);
    expect(reqTool).toMatchObject({
      requestId: turnTool,
      inputTokens: 300,
      outputTokens: 100,
    });
    expect(reqTool?.startedAtMs).toBeUndefined();
    expect(reqTool?.completedAtMs).toBeUndefined();

    // Turn 3: usage_update only (no PromptResponse.usage) retains cumulative tokens.
    const countBeforeTurn3 = out.items.length;
    await runTurn(session, out, "u-turn-3", [{ type: "text", text: "usage-update-only" }]);
    const turn3Usage = out.items
      .slice(countBeforeTurn3)
      .find((o) => o.kind === "event" && o.event.type === "session.usage.changed");
    expect(turn3Usage).toBeDefined();
    if (turn3Usage?.kind === "event" && turn3Usage.event.type === "session.usage.changed") {
      expect(turn3Usage.event.usage).toMatchObject({
        contextUsedTokens: 3100,
        contextWindowTokens: 8000,
        totalCostUsd: 0.06,
        inputTokens: 1800,
        outputTokens: 400,
        totalTokens: 2200,
      });
    }

    // Turn 4 (fresh session): non-unified cache/thought tokens are normalized into unified inputTokens/outputTokens.
    const opened2 = await adapter.open({ kind: "create", cwd: dir });
    expect(opened2.ok).toBe(true);
    if (!opened2.ok) return;
    const session2 = opened2.value;
    const out2 = collectOutputs(session2);
    const turn4 = await runTurn(session2, out2, "u-turn-4", [
      { type: "text", text: "usage-non-unified" },
    ]);
    const req4 = out2.items
      .flatMap((o) =>
        o.kind === "event" && o.event.type === "usage.request" ? [o.event.request] : [],
      )
      .find((r) => r.requestId === turn4);
    expect(req4).toMatchObject({
      requestId: turn4,
      inputTokens: 450,
      cachedInputTokens: 300,
      cacheWriteInputTokens: 50,
      outputTokens: 120,
      reasoningOutputTokens: 80,
    });

    // Turn 5: invalid usage payload does not fail or interrupt the Turn.
    const turn5 = await runTurn(session, out, "u-turn-5", [
      { type: "text", text: "usage-invalid" },
    ]);
    expect(agentMessageText(out.items, turn5)).toBe("usage invalid");
    expect(
      out.items.some(
        (o) =>
          o.kind === "event" &&
          o.event.type === "usage.request" &&
          o.event.request.requestId === turn5,
      ),
    ).toBe(false);

    await session.close();
    await out.done;
  });

  test("synchronizes session_info_update titles with init suppression and deduplication", async () => {
    const dir = makeTempDir();
    const adapter = createAdapter({
      id: "acp.title",
      env: { AGENT_INITIAL_TITLE: "Init Title" },
    });
    const opened = await adapter.open({ kind: "create", cwd: dir });
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    const session = opened.value;
    const out = collectOutputs(session);

    // No title event emitted during open/init.
    expect(
      out.items.filter((o) => o.kind === "event" && o.event.type === "session.title.changed"),
    ).toEqual([]);

    const turnId = await runTurn(session, out, "title-turn-1", [
      { type: "text", text: "title-updates" },
    ]);
    expect(agentMessageText(out.items, turnId)).toBe("titles-sent");

    const titles = out.items.flatMap((o) =>
      o.kind === "event" && o.event.type === "session.title.changed" ? [o.event.title] : [],
    );
    // Init title duplicate, duplicate trimmed title, null, and whitespace-only titles are all skipped.
    expect(titles).toEqual(["Auto Title One", "Auto Title Two"]);

    await session.close();
    await out.done;
  });

  test("projects plan / plan_update / plan_removed into TodoWrite and CodexTurnProjector emits turn/plan/updated", async () => {
    const dir = makeTempDir();
    const adapter = createAdapter({ id: "acp.plan" });
    const opened = await adapter.open({ kind: "create", cwd: dir });
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    const session = opened.value;
    const out = collectOutputs(session);

    const turn1 = await runTurn(session, out, "plan-turn-1", [{ type: "text", text: "plan-flow" }]);
    expect(agentMessageText(out.items, turn1)).toBe("plan-done");

    const projector1 = new CodexTurnProjector({
      threadId: "thread-acp-plan",
      turnId: turn1,
      cwd: dir,
      input: [{ type: "text", text: "plan-flow" }],
    });
    const planUpdates1: Array<Record<string, unknown>> = [];
    for (const output of out.items) {
      if (output.kind !== "event") continue;
      const ev = output.event;
      if (
        (ev.type === "turn.started" ||
          ev.type === "item.started" ||
          ev.type === "item.updated" ||
          ev.type === "item.completed" ||
          ev.type === "turn.completed") &&
        ev.turnId === turn1
      ) {
        const projected = projector1.project(ev as ProjectableHostEvent);
        for (const msg of projected.messages) {
          if (msg.method === "turn/plan/updated") {
            planUpdates1.push(msg.params as Record<string, unknown>);
          }
        }
      }
    }

    // CodexTurnProjector emits turn/plan/updated on both item.started and item.completed for non-empty plans,
    // and on item.completed (succeeded) for explicit clears.
    const expectedPlan1 = {
      threadId: "thread-acp-plan",
      turnId: turn1,
      explanation: null,
      plan: [
        { step: "Inspect schema", status: "completed" },
        { step: "Implement feature", status: "inProgress" },
        { step: "Run tests", status: "pending" },
      ],
    };
    const expectedPlan2 = {
      threadId: "thread-acp-plan",
      turnId: turn1,
      explanation: null,
      plan: [
        { step: "Inspect schema", status: "completed" },
        { step: "Implement feature", status: "completed" },
        { step: "Run tests", status: "inProgress" },
      ],
    };
    const expectedCleared1 = {
      threadId: "thread-acp-plan",
      turnId: turn1,
      explanation: null,
      plan: [],
    };
    expect(planUpdates1).toEqual([
      expectedPlan1,
      expectedPlan1,
      expectedPlan2,
      expectedPlan2,
      expectedCleared1,
    ]);

    // Explicit empty entries clears the plan.
    const turn2 = await runTurn(session, out, "plan-turn-2", [
      { type: "text", text: "plan-clear-empty" },
    ]);
    const projector2 = new CodexTurnProjector({
      threadId: "thread-acp-plan",
      turnId: turn2,
      cwd: dir,
      input: [{ type: "text", text: "plan-clear-empty" }],
    });
    const planUpdates2: Array<Record<string, unknown>> = [];
    for (const output of out.items) {
      if (output.kind !== "event") continue;
      const ev = output.event;
      if (
        (ev.type === "turn.started" ||
          ev.type === "item.started" ||
          ev.type === "item.updated" ||
          ev.type === "item.completed" ||
          ev.type === "turn.completed") &&
        ev.turnId === turn2
      ) {
        for (const msg of projector2.project(ev as ProjectableHostEvent).messages) {
          if (msg.method === "turn/plan/updated") {
            planUpdates2.push(msg.params as Record<string, unknown>);
          }
        }
      }
    }
    const expectedTempPlan = {
      threadId: "thread-acp-plan",
      turnId: turn2,
      explanation: null,
      plan: [{ step: "Temporary step", status: "pending" }],
    };
    const expectedCleared2 = {
      threadId: "thread-acp-plan",
      turnId: turn2,
      explanation: null,
      plan: [],
    };
    expect(planUpdates2).toEqual([expectedTempPlan, expectedTempPlan, expectedCleared2]);

    await session.close();
    await out.done;
  });

  test("AcpTurnOutput ignores malformed plan payloads and unsupported file plan_update without breaking stream", () => {
    const turnId = hostTurnIdSchema.parse("plan-unit");
    const events: HostEvent[] = [];
    const output = new AcpTurnOutput({
      turnId,
      emit: (event) => events.push(event),
      classifyTool: defaultClassifyAcpTool,
    });

    const send = (update: SessionNotification["update"]) =>
      output.update({ sessionId: "s1", update });

    // All-invalid non-empty entries must not wipe an existing plan.
    send({
      sessionUpdate: "plan",
      entries: [{ content: "   ", priority: "low", status: "pending" }],
    });
    // Unsupported plan_update file variant is ignored safely.
    send({
      sessionUpdate: "plan_update",
      plan: { type: "file", planId: "f1", uri: "file:///tmp/plan.md" },
    });
    // Markdown checklist plan_update is projected.
    send({
      sessionUpdate: "plan_update",
      plan: {
        type: "markdown",
        planId: "m1",
        content: "- [x] Done step\n- [ ] Next step",
      },
    });
    send({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "still streaming" },
    });
    output.finish({ status: "succeeded" });

    const todoItems = events.flatMap((e) =>
      e.type === "item.completed" && e.snapshot.item.type === "toolExecution"
        ? [e.snapshot.item]
        : [],
    );
    expect(todoItems).toHaveLength(1);
    expect(todoItems[0]).toMatchObject({
      toolName: "TodoWrite",
      arguments: {
        todos: [
          { content: "Done step", status: "completed" },
          { content: "Next step", status: "pending" },
        ],
      },
    });
  });

  test("sends ContentBlock::Image when agent advertises promptCapabilities.image and rejects unsupported agents without leaking base64", async () => {
    const dir = makeTempDir();
    const pngBase64 =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
    const pngDataUri = `data:image/png;base64,${pngBase64}`;

    // 1. Agent WITHOUT image support rejects cleanly before calling session/prompt.
    const noImageLog = path.join(dir, "no-image.jsonl");
    const textOnlyAdapter = createAdapter({ id: "acp.no-image", logFile: noImageLog });
    const textOnlyOpened = await textOnlyAdapter.open({ kind: "create", cwd: dir });
    expect(textOnlyOpened.ok).toBe(true);
    if (!textOnlyOpened.ok) return;
    const textOnlySession = textOnlyOpened.value;
    const textOnlyOut = collectOutputs(textOnlySession);

    const rejectedMixed = await textOnlySession.execute({
      type: "turn.start",
      turnId: hostTurnIdSchema.parse("img-rejected-1"),
      input: [
        { type: "text", text: "Describe this image" },
        { type: "text", text: pngDataUri },
      ],
    });
    expect(rejectedMixed).toMatchObject({
      ok: false,
      error: {
        code: "unsupported",
        message: "This ACP agent does not advertise image prompt support",
      },
    });

    const rejectedPure = await textOnlySession.execute({
      type: "turn.start",
      turnId: hostTurnIdSchema.parse("img-rejected-2"),
      input: [{ type: "text", text: pngDataUri }],
    });
    expect(rejectedPure).toMatchObject({
      ok: false,
      error: {
        code: "unsupported",
        message: "This ACP agent does not advertise image prompt support",
      },
    });

    // Confirm no session/prompt RPC (and no base64 payload) ever hit the text-only agent.
    const loggedBeforeText = readFileSync(noImageLog, "utf8");
    expect(loggedBeforeText).not.toContain("session/prompt");
    expect(loggedBeforeText).not.toContain(pngBase64);

    // Plain text turn still succeeds on the same session.
    const plainTurn = await runTurn(textOnlySession, textOnlyOut, "plain-after-reject", [
      { type: "text", text: "plain hello" },
    ]);
    expect(agentMessageText(textOnlyOut.items, plainTurn)).toContain("echo[1]:plain hello");
    await textOnlySession.close();
    await textOnlyOut.done;

    // 2. Agent WITH promptCapabilities.image === true receives ordered ContentBlock::Image.
    const imageAdapter = createAdapter({
      id: "acp.with-image",
      env: { AGENT_SUPPORTS_IMAGE: "1" },
    });
    const imageOpened = await imageAdapter.open({ kind: "create", cwd: dir });
    expect(imageOpened.ok).toBe(true);
    if (!imageOpened.ok) return;
    const imageSession = imageOpened.value;
    const imageOut = collectOutputs(imageSession);

    // Mixed [text, image] preserves order and strips base64 whitespace.
    const mixedTurn = await runTurn(imageSession, imageOut, "img-mixed", [
      { type: "text", text: "What is in this screenshot?" },
      {
        type: "text",
        text: `data:image/png;base64,${pngBase64.slice(0, 16)}\n${pngBase64.slice(16)}`,
      },
    ]);
    const mixedEcho = JSON.parse(agentMessageText(imageOut.items, mixedTurn)) as {
      blocks: Array<{ type: string; text?: string; mimeType?: string; data?: string }>;
    };
    expect(mixedEcho.blocks).toEqual([
      { type: "text", text: "What is in this screenshot?" },
      { type: "image", mimeType: "image/png", data: pngBase64 },
    ]);

    // Pure image input is also accepted and sent as a single ContentBlock::Image.
    const pureTurn = await runTurn(imageSession, imageOut, "img-pure", [
      { type: "text", text: "data:image/jpeg;base64,/9j/4AAQ" },
    ]);
    const pureEcho = JSON.parse(agentMessageText(imageOut.items, pureTurn)) as {
      blocks: Array<{ type: string; mimeType?: string; data?: string }>;
    };
    expect(pureEcho.blocks).toEqual([{ type: "image", mimeType: "image/jpeg", data: "/9j/4AAQ" }]);

    await imageSession.close();
    await imageOut.done;
  });
});
