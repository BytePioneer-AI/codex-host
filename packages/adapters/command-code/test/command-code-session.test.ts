import { existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { HarnessSession } from "@codexhost/harness-adapter";
import { hostTurnIdSchema } from "@codexhost/shared-contracts";
import { CommandCodeAdapter } from "../src/index.js";
import { fixtureCli, record, type FixtureCli } from "./helpers.js";

let cli: FixtureCli;
const adapters: CommandCodeAdapter[] = [];

beforeEach(async () => {
  cli = await fixtureCli();
  await cli.writeAuthFile();
});

afterEach(async () => {
  await Promise.allSettled(adapters.splice(0).map((adapter) => adapter.close()));
  await cli.remove();
});

function createAdapter(
  scenario = "ready",
  extraEnvironment: NodeJS.ProcessEnv = {},
): CommandCodeAdapter {
  const adapter = new CommandCodeAdapter({
    environment: { ...cli.environment(scenario), ...extraEnvironment },
    authSlotsDir: path.join(cli.root, "auth-slots"),
  });
  adapters.push(adapter);
  return adapter;
}

async function opened(
  adapter: CommandCodeAdapter,
  input: Parameters<CommandCodeAdapter["open"]>[0],
): Promise<HarnessSession> {
  const result = await adapter.open(input);
  if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message}`);
  return result.value;
}

const turn = (id: string) => hostTurnIdSchema.parse(id);

describe("Command Code Session execution", () => {
  it("creates a Session, applies Model/Thinking/mode, streams tools and keeps stable history", async () => {
    const adapter = createAdapter("tools");
    const session = await opened(adapter, {
      kind: "create",
      cwd: cli.project,
      model: { id: "fixture/model-a" },
      thinkingOptionId: "high",
      permissionModeId: "plan",
    });
    expect(session.initialState.effectiveModel).toEqual({ id: "fixture/model-a" });
    expect(session.initialState.effectiveThinkingOptionId).toBe("high");
    expect(session.initialState.effectivePermissionModeId).toBe("plan");

    const rec = record(session);
    const turnId = turn("00000000-0000-4000-8000-000000000001");
    expect(
      await session.execute({
        type: "turn.start",
        turnId,
        input: [{ type: "text", text: "run tools" }],
      }),
    ).toEqual({ ok: true, value: { turnId } });
    const completed = await rec.completed(turnId);
    expect(completed.outcome).toEqual({ status: "succeeded" });
    expect(completed.nativeTurnRef?.nativeTurnKey).toMatch(/^u:/u);

    const items = rec
      .events()
      .flatMap((event) => (event.type === "item.completed" ? [event.snapshot.item] : []));
    expect(items.map((item) => item.type)).toEqual([
      "reasoning",
      "agentMessage",
      "commandExecution",
      "fileChange",
      "agentMessage",
    ]);
    expect(items[0]).toMatchObject({ type: "reasoning", text: "Planning tools" });
    expect(items[1]).toMatchObject({ type: "agentMessage", text: "Working" });
    expect(items[2]).toMatchObject({
      type: "commandExecution",
      command: "echo ok",
      output: "ok\n",
    });
    expect(items[3]).toMatchObject({
      type: "fileChange",
      changes: [
        {
          path: "src/app.ts",
          kind: "update",
          unifiedDiff: expect.stringContaining("+b"),
        },
      ],
    });
    expect(items[4]).toMatchObject({ type: "agentMessage", text: "All done" });

    const usage = rec.events().find((event) => event.type === "session.usage.changed");
    expect(usage).toMatchObject({
      type: "session.usage.changed",
      usage: {
        contextUsedTokens: 64,
        contextWindowTokens: 1000,
        totalCostUsd: 0.02,
        costSource: "native",
      },
    });

    const snapshot = await session.readSnapshot();
    if (!snapshot.ok) throw new Error(snapshot.error.message);
    expect(snapshot.value.turns).toHaveLength(1);
    const history = snapshot.value.turns[0]!;
    expect(history.nativeTurnRef).toEqual(completed.nativeTurnRef);
    expect(history.input).toEqual([{ type: "text", text: "run tools" }]);
    expect(history.items.map(({ item }) => item.type)).toEqual([
      "reasoning",
      "agentMessage",
      "commandExecution",
      "fileChange",
      "agentMessage",
    ]);
    expect(history.items[2]?.item).toMatchObject({ output: "ok\n" });
    expect(history.items[3]?.item).toMatchObject({
      changes: [{ path: "src/app.ts", kind: "update" }],
    });

    let commands = (await session.commands.list()).ok ? await session.commands.list() : undefined;
    expect(commands).toBeDefined();
    for (let attempt = 0; attempt < 25; attempt += 1) {
      const listed = await session.commands.list();
      if (listed.ok && listed.value.commands.some(({ invocation }) => invocation === "/review"))
        break;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    const listed = await session.commands.list();
    if (!listed.ok) throw new Error(listed.error.message);
    expect(listed.value.commands.map(({ invocation }) => invocation)).toEqual([
      "/compact",
      "/review",
      "/skill:config",
    ]);
    await session.close();
    await expect(session.execute({ type: "turn.start", turnId, input: [] })).resolves.toMatchObject(
      { ok: false, error: { code: "invalidState" } },
    );
  }, 30_000);

  it("switches Model, Thinking and permission mode with native confirmation", async () => {
    const adapter = createAdapter("simple");
    const session = await opened(adapter, { kind: "create", cwd: cli.project });
    expect(session.capabilities.configuration).toEqual({
      selectModel: true,
      selectThinkingOption: true,
      selectPermissionMode: true,
      permissionModeScope: "live",
    });
    expect(session.initialState.effectiveModel).toEqual({ id: "fixture/model-a" });
    expect(session.initialState.effectiveThinkingOptionId).toBe("default");
    expect(session.initialState.effectivePermissionModeId).toBe("default");

    const rec = record(session);
    await expect(
      session.execute({ type: "model.select", model: { id: "fixture/model-b" } }),
    ).resolves.toEqual({ ok: true, value: { completed: true } });
    expect(session.initialState.effectiveModel).toEqual({ id: "fixture/model-b" });
    expect(session.initialState.effectiveThinkingOptionId).toBe("off");
    expect(session.initialState.availableThinkingOptions).toEqual([{ id: "off", label: "Off" }]);
    await expect(
      session.execute({ type: "thinking.select", thinkingOptionId: "high" }),
    ).resolves.toMatchObject({ ok: false, error: { code: "invalidRequest" } });
    await expect(
      session.execute({ type: "model.select", model: { id: "missing/model" } }),
    ).resolves.toMatchObject({ ok: false, error: { code: "invalidRequest" } });
    await expect(
      session.execute({ type: "permissionMode.select", permissionModeId: "auto-accept" }),
    ).resolves.toEqual({ ok: true, value: { completed: true } });
    expect(session.initialState.effectivePermissionModeId).toBe("auto-accept");
    await expect(
      session.execute({ type: "permissionMode.select", permissionModeId: "bogus" }),
    ).resolves.toMatchObject({ ok: false, error: { code: "invalidRequest" } });
    await expect(
      session.execute({ type: "model.select", model: { id: "fixture/model-a" } }),
    ).resolves.toEqual({ ok: true, value: { completed: true } });
    await expect(
      session.execute({ type: "thinking.select", thinkingOptionId: "high" }),
    ).resolves.toEqual({ ok: true, value: { completed: true } });
    expect(session.initialState.effectiveThinkingOptionId).toBe("high");
    expect(
      rec
        .events()
        .some(
          (event) =>
            event.type === "session.state.changed" &&
            event.state.effectivePermissionModeId === "auto-accept",
        ),
    ).toBe(true);
    await expect(
      session.execute({ type: "turn.steer", turnId: turn("steer"), input: [] }),
    ).resolves.toMatchObject({ ok: false, error: { code: "unsupported" } });
  }, 30_000);

  it("confirms unattended full access and rejects conflicting or unsupported bypass modes", async () => {
    const adapter = createAdapter("simple");
    const conflict = await adapter.open({
      kind: "create",
      cwd: cli.project,
      executionPolicy: "unattended-full-access",
      permissionModeId: "plan",
    });
    expect(conflict).toMatchObject({ ok: false, error: { code: "invalidRequest" } });
    expect(await cli.invocations()).toHaveLength(0);

    const session = await opened(adapter, {
      kind: "create",
      cwd: cli.project,
      executionPolicy: "unattended-full-access",
    });
    expect(session.initialState.effectivePermissionModeId).toBe("bypass");
    await session.close();

    const noBypass = createAdapter("no-bypass");
    const failure = await noBypass.open({
      kind: "create",
      cwd: cli.project,
      executionPolicy: "unattended-full-access",
    });
    expect(failure).toMatchObject({ ok: false, error: { code: "unsupported" } });
  }, 30_000);

  it("routes approvals and Command Code questions through Host interactions", async () => {
    const adapter = createAdapter("interactions");
    const session = await opened(adapter, { kind: "create", cwd: cli.project });
    const rec = record(session);
    const turnId = turn("00000000-0000-4000-8000-000000000005");
    await session.execute({
      type: "turn.start",
      turnId,
      input: [{ type: "text", text: "interact" }],
    });
    const approval = await rec.interaction(0);
    expect(approval).toMatchObject({
      type: "approval",
      turnId,
      title: "Shell: echo approval",
    });
    if (approval.type !== "approval") throw new Error("expected approval");
    expect(approval.actions.map(({ effect }) => effect)).toEqual([
      "allowOnce",
      "allowAlways",
      "deny",
      "deny",
    ]);
    await expect(
      session.execute({
        type: "interaction.respond",
        interactionId: approval.interactionId,
        response: { type: "approval", actionId: "allow_once" },
      }),
    ).resolves.toEqual({ ok: true, value: { accepted: true } });

    const question = await rec.interaction(1);
    expect(question).toMatchObject({
      type: "question",
      title: "Choose a fixture option",
      questions: [
        {
          id: "answer",
          type: "choice",
          prompt: "Pick one",
          multiple: false,
          allowOther: false,
          options: [
            { value: "option_0", label: "Alpha" },
            { value: "option_1", label: "Beta" },
          ],
        },
      ],
    });
    await expect(
      session.execute({
        type: "interaction.respond",
        interactionId: question.interactionId,
        response: { type: "question", answers: { answer: ["option_1"] } },
      }),
    ).resolves.toEqual({ ok: true, value: { accepted: true } });
    const completed = await rec.completed(turnId);
    expect(completed.outcome).toEqual({ status: "succeeded" });
    const text = rec
      .events()
      .flatMap((event) =>
        event.type === "item.completed" && event.snapshot.item.type === "agentMessage"
          ? [event.snapshot.item.text]
          : [],
      )
      .join("");
    expect(text).toBe("Approval: allow_once. Picked: option_1.");
    await session.close();
  }, 30_000);

  it("cancels before prompt creation and while a prompt is active", async () => {
    const adapter = createAdapter("cancel");
    const session = await opened(adapter, { kind: "create", cwd: cli.project });
    const rec = record(session);
    const cancelledBefore = turn("00000000-0000-4000-8000-000000000010");
    await session.execute({
      type: "turn.start",
      turnId: cancelledBefore,
      input: [{ type: "text", text: "cancelled before prompt" }],
    });
    await expect(
      session.execute({ type: "turn.cancel", turnId: cancelledBefore }),
    ).resolves.toEqual({ ok: true, value: { cancellationRequested: true } });
    const cancelled = await rec.completed(cancelledBefore);
    expect(cancelled.outcome).toEqual({ status: "cancelled" });
    expect(cancelled.nativeTurnRef).toBeUndefined();

    const turnId = turn("00000000-0000-4000-8000-000000000011");
    await session.execute({
      type: "turn.start",
      turnId,
      input: [{ type: "text", text: "wait" }],
    });
    await rec.until(() =>
      rec
        .events()
        .find(
          (event) =>
            event.type === "item.updated" &&
            event.update.type === "text.append" &&
            event.update.text === "Partial",
        ),
    );
    await expect(session.execute({ type: "turn.cancel", turnId })).resolves.toEqual({
      ok: true,
      value: { cancellationRequested: true },
    });
    const completed = await rec.completed(turnId);
    expect(completed.outcome).toEqual({ status: "cancelled" });
    await session.close();
  }, 30_000);

  it("reports a transport fault during identity wait and resolves late transcript identities on refresh", async () => {
    const faultAdapter = createAdapter("fault-after-response");
    const faultSession = await opened(faultAdapter, { kind: "create", cwd: cli.project });
    const faultRec = record(faultSession);
    const faultTurn = turn("00000000-0000-4000-8000-000000000015");
    await faultSession.execute({
      type: "turn.start",
      turnId: faultTurn,
      input: [{ type: "text", text: "fault" }],
    });
    const faultCompleted = await faultRec.completed(faultTurn);
    expect(faultCompleted.outcome).toEqual({ status: "succeeded" });
    expect(faultCompleted).toMatchObject({ identityPending: true });
    await faultRec.until(() => faultRec.events().find((event) => event.type === "session.faulted"));
    await expect(
      faultSession.execute({
        type: "turn.start",
        turnId: turn("00000000-0000-4000-8000-000000000016"),
        input: [{ type: "text", text: "after fault" }],
      }),
    ).resolves.toMatchObject({ ok: false, error: { code: "invalidState" } });
    await faultSession.close();

    const signal = path.join(cli.root, "late.signal");
    const lateAdapter = createAdapter("late-transcript", {
      COMMAND_CODE_FIXTURE_SIGNAL_FILE: signal,
    });
    const lateSession = await opened(lateAdapter, { kind: "create", cwd: cli.project });
    const lateRec = record(lateSession);
    const lateTurn = turn("00000000-0000-4000-8000-000000000017");
    await lateSession.execute({
      type: "turn.start",
      turnId: lateTurn,
      input: [{ type: "text", text: "late" }],
    });
    await lateRec.until(() =>
      lateRec.events().find((event) => event.type === "session.usage.changed"),
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    await expect(
      lateSession.execute({ type: "turn.cancel", turnId: lateTurn }),
    ).resolves.toMatchObject({ ok: false, error: { code: "invalidState" } });
    const lateCompleted = await lateRec.completed(lateTurn);
    expect(lateCompleted.outcome).toEqual({ status: "succeeded" });
    expect(lateCompleted).toMatchObject({ identityPending: true });
    const before = await lateSession.readSnapshot();
    if (!before.ok) throw new Error(before.error.message);
    expect(before.value.turns).toHaveLength(0);
    await writeFile(signal, "go");
    const deadline = Date.now() + 2_000;
    while (!existsSync(`${signal}.done`) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    expect(existsSync(`${signal}.done`)).toBe(true);
    const after = await lateSession.readSnapshot();
    if (!after.ok) throw new Error(after.error.message);
    expect(after.value.turns).toHaveLength(1);
    expect(after.value.turns[0]?.nativeTurnRef.nativeTurnKey).toMatch(/^u:/u);
    expect(after.value.turns[0]?.input).toEqual([{ type: "text", text: "late" }]);
    await lateSession.close();
  }, 30_000);

  it("maps quota, authentication, max-turn and busy failures and releases resources on close", async () => {
    const quota = createAdapter("error");
    const quotaSession = await opened(quota, { kind: "create", cwd: cli.project });
    const quotaRec = record(quotaSession);
    const quotaTurn = turn("00000000-0000-4000-8000-000000000020");
    await quotaSession.execute({
      type: "turn.start",
      turnId: quotaTurn,
      input: [{ type: "text", text: "quota" }],
    });
    const quotaCompleted = await quotaRec.completed(quotaTurn);
    expect(quotaCompleted.outcome).toMatchObject({
      status: "failed",
      error: { code: "quotaExhausted", message: expect.stringContaining("insufficient credits") },
    });
    expect(quotaCompleted.nativeTurnRef?.nativeTurnKey).toMatch(/^u:/u);
    await quotaSession.close();

    const auth = createAdapter("auth-error");
    const authSession = await opened(auth, { kind: "create", cwd: cli.project });
    const authRec = record(authSession);
    const authTurn = turn("00000000-0000-4000-8000-000000000021");
    await authSession.execute({
      type: "turn.start",
      turnId: authTurn,
      input: [{ type: "text", text: "auth" }],
    });
    const authCompleted = await authRec.completed(authTurn);
    expect(authCompleted.outcome).toMatchObject({
      status: "failed",
      error: { code: "authenticationRequired" },
    });
    await authSession.close();

    const maxTurns = createAdapter("max-turns");
    const maxSession = await opened(maxTurns, { kind: "create", cwd: cli.project });
    const maxRec = record(maxSession);
    const maxTurn = turn("00000000-0000-4000-8000-000000000022");
    await maxSession.execute({
      type: "turn.start",
      turnId: maxTurn,
      input: [{ type: "text", text: "max" }],
    });
    const maxCompleted = await maxRec.completed(maxTurn);
    expect(maxCompleted.outcome).toMatchObject({
      status: "failed",
      error: { code: "nativeFailure", message: expect.stringContaining("max_turn_requests") },
    });

    const busy = createAdapter("interactions");
    const busySession = await opened(busy, { kind: "create", cwd: cli.project });
    const busyRec = record(busySession);
    const first = turn("00000000-0000-4000-8000-000000000023");
    await busySession.execute({
      type: "turn.start",
      turnId: first,
      input: [{ type: "text", text: "busy" }],
    });
    await expect(
      busySession.execute({
        type: "turn.start",
        turnId: turn("00000000-0000-4000-8000-000000000024"),
        input: [{ type: "text", text: "second" }],
      }),
    ).resolves.toMatchObject({ ok: false, error: { code: "sessionBusy", retryable: true } });
    const approval = await busyRec.interaction(0);
    await busySession.execute({
      type: "interaction.respond",
      interactionId: approval.interactionId,
      response: { type: "approval", actionId: "reject_once" },
    });
    const question = await busyRec.interaction(1);
    await busySession.execute({
      type: "interaction.respond",
      interactionId: question.interactionId,
      response: { type: "question", answers: { answer: ["option_0"] } },
    });
    await busyRec.completed(first);
    await expect(
      busySession.execute({
        type: "turn.start",
        turnId: first,
        input: [{ type: "text", text: "duplicate" }],
      }),
    ).resolves.toMatchObject({ ok: false, error: { code: "invalidState" } });
    await busySession.close();
    await expect(busySession.close()).resolves.toBeUndefined();
  }, 45_000);
});
