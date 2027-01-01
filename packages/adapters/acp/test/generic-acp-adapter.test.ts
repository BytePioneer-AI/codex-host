import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { GenericAcpAdapter } from "@codexhost/adapter-acp";
import type { HarnessOutput, HarnessSession } from "@codexhost/harness-adapter";
import {
  harnessModelRefSchema,
  harnessPermissionModeIdSchema,
  harnessThinkingOptionIdSchema,
  hostTurnIdSchema,
  nativeSessionRefSchema,
} from "@codexhost/shared-contracts";
import { afterEach, describe, expect, test } from "vitest";

const FIXTURE_PATH = fileURLToPath(new URL("./fixtures/generic-acp-agent.mjs", import.meta.url));
const adapters: GenericAcpAdapter[] = [];
const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "generic-acp-test-"));
  tempDirs.push(dir);
  return dir;
}

function createAdapter(options: {
  id: string;
  mode?: string;
  logFile?: string;
  extraArgs?: string[];
  env?: Record<string, string>;
  baseEnv?: NodeJS.ProcessEnv;
  authMethodId?: string;
  cancelGraceMs?: number;
  availabilityCacheTtlMs?: number;
}): GenericAcpAdapter {
  const args = [
    FIXTURE_PATH,
    ...(options.mode ? ["--mode", options.mode] : []),
    ...(options.logFile ? ["--log", options.logFile] : []),
    ...(options.extraArgs ?? []),
  ];
  const adapter = new GenericAcpAdapter({
    config: {
      id: options.id,
      command: process.execPath,
      args,
      ...(options.env ? { env: options.env } : {}),
      ...(options.authMethodId ? { authMethodId: options.authMethodId } : {}),
    },
    environment: options.baseEnv ?? process.env,
    ...(options.cancelGraceMs !== undefined ? { cancelGraceMs: options.cancelGraceMs } : {}),
    ...(options.availabilityCacheTtlMs !== undefined
      ? { availabilityCacheTtlMs: options.availabilityCacheTtlMs }
      : {}),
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

function readLog(logFile: string): Array<{ method: string }> {
  return readFileSync(logFile, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as { method: string });
}

afterEach(async () => {
  await Promise.allSettled(adapters.splice(0).map((adapter) => adapter.close()));
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("GenericAcpAdapter inspection", () => {
  test("availability inspect does not call session/new and caches until refresh", async () => {
    const dir = makeTempDir();
    const logFile = path.join(dir, "availability.jsonl");
    const adapter = createAdapter({ id: "acp.avail", mode: "full", logFile });

    const first = await adapter.inspect({ cwd: dir, purpose: "availability" });
    expect(first.status).toBe("ready");
    if (first.status !== "ready") return;
    expect(first.catalog).toEqual({ models: [], thinkingOptions: [] });
    expect(first.capabilities.configuration).toMatchObject({
      selectModel: false,
      selectThinkingOption: false,
      selectPermissionMode: false,
    });
    expect(first.capabilities.history.liveOnly).toBe(true);

    const methodsAfterFirst = readLog(logFile).map((entry) => entry.method);
    expect(methodsAfterFirst).toEqual(["initialize"]);

    // Second availability call within TTL uses cache without spawning another process.
    const second = await adapter.inspect({ cwd: dir, purpose: "availability" });
    expect(second.status).toBe("ready");
    expect(readLog(logFile).map((entry) => entry.method)).toEqual(["initialize"]);

    // Explicit refresh bypasses TTL cache.
    const refreshed = await adapter.inspect({ cwd: dir, purpose: "availability", refresh: true });
    expect(refreshed.status).toBe("ready");
    expect(readLog(logFile).map((entry) => entry.method)).toEqual(["initialize", "initialize"]);
  });

  test("full inspect succeeds for both full-featured and minimal ACP agents", async () => {
    const dir = makeTempDir();
    const fullAdapter = createAdapter({ id: "acp.full", mode: "full" });
    const full = await fullAdapter.inspect({ cwd: dir });
    expect(full.status).toBe("ready");
    if (full.status !== "ready") return;
    expect(full.catalog.models.map((m) => m.ref.id)).toEqual(["model-a", "model-b"]);
    expect(full.catalog.defaultModel?.id).toBe("model-a");
    expect(full.catalog.thinkingOptions.map((o) => o.id)).toEqual(["low", "medium", "high"]);
    expect(full.permissionModes?.modes.map((m) => m.id)).toEqual(["default", "plan"]);
    expect(full.capabilities.configuration).toMatchObject({
      selectModel: true,
      selectThinkingOption: true,
      selectPermissionMode: true,
    });
    expect(full.capabilities.history.liveOnly).toBe(true);

    const minimalAdapter = createAdapter({ id: "acp.minimal", mode: "minimal" });
    const minimal = await minimalAdapter.inspect({ cwd: dir });
    expect(minimal.status).toBe("ready");
    if (minimal.status !== "ready") return;
    expect(minimal.catalog).toEqual({ models: [], thinkingOptions: [] });
    expect(minimal.permissionModes).toBeUndefined();
    expect(minimal.capabilities.configuration).toMatchObject({
      selectModel: false,
      selectThinkingOption: false,
      selectPermissionMode: false,
    });
    expect(minimal.capabilities.history.liveOnly).toBe(true);
  });

  test("reports notInstalled for missing executable and handles authenticate flow", async () => {
    const dir = makeTempDir();
    const missing = new GenericAcpAdapter({
      config: { id: "acp.missing", command: "no-such-acp-cli-binary" },
      environment: { PATH: "" },
    });
    adapters.push(missing);
    const missingResult = await missing.inspect({ cwd: dir });
    expect(missingResult.status).toBe("notInstalled");

    const authOk = createAdapter({
      id: "acp.auth-ok",
      mode: "auth-required",
      authMethodId: "token-auth",
    });
    const okResult = await authOk.inspect({ cwd: dir });
    expect(okResult.status).toBe("ready");

    const authFail = createAdapter({
      id: "acp.auth-fail",
      mode: "auth-fail",
      authMethodId: "token-auth",
    });
    const failResult = await authFail.inspect({ cwd: dir });
    expect(failResult.status).toBe("unavailable");
    if (failResult.status === "unavailable") {
      expect(failResult.error.code).toBe("authenticationRequired");
    }
  });
});

describe("GenericAcpAdapter dual-instance isolation", () => {
  test("isolates processes, sanitized env, commands, and state between two instances", async () => {
    const dir = makeTempDir();
    const poisonedBaseEnv: NodeJS.ProcessEnv = {
      ...process.env,
      CODEXHOST_RUNTIME_TOKEN: "top-secret-host-token",
      CODEXHOST_RUNTIME_ENDPOINT: "http://127.0.0.1:4321",
      CODEXHOST_THREAD_ID: "host-thread-99",
    };

    const adapterA = createAdapter({
      id: "acp.agent-a",
      mode: "full",
      env: { AGENT_TAG: "alpha", AGENT_TOKEN: "token-alpha" },
      baseEnv: poisonedBaseEnv,
    });
    const adapterB = createAdapter({
      id: "acp.agent-b",
      mode: "full",
      env: { AGENT_TAG: "beta", AGENT_TOKEN: "token-beta" },
      baseEnv: poisonedBaseEnv,
    });

    const openedA = await adapterA.open({ kind: "create", cwd: dir });
    const openedB = await adapterB.open({ kind: "create", cwd: dir });
    expect(openedA.ok).toBe(true);
    expect(openedB.ok).toBe(true);
    if (!openedA.ok || !openedB.ok) return;

    const sessionA = openedA.value;
    const sessionB = openedB.value;
    const outA = collectOutputs(sessionA);
    const outB = collectOutputs(sessionB);

    // Change model on A only; B must keep its own default model.
    const selectA = await sessionA.execute({
      type: "model.select",
      model: harnessModelRefSchema.parse({ id: "model-b" }),
    });
    expect(selectA.ok).toBe(true);
    expect(sessionA.initialState.effectiveModel?.id).toBe("model-b");
    expect(sessionB.initialState.effectiveModel?.id).toBe("model-a");

    // Verify independent live command catalogs prefixed by harnessId.
    const cmdsA = await sessionA.commands!.list();
    const cmdsB = await sessionB.commands!.list();
    expect(cmdsA.ok && cmdsA.value.commands.map((c) => c.id)).toContain("acp.agent-a.ping-alpha");
    expect(cmdsB.ok && cmdsB.value.commands.map((c) => c.id)).toContain("acp.agent-b.ping-beta");

    // Verify sanitized environment and distinct PIDs on both instances.
    const turnA = hostTurnIdSchema.parse("turn-env-a");
    const turnB = hostTurnIdSchema.parse("turn-env-b");
    expect(
      (
        await sessionA.execute({
          type: "turn.start",
          turnId: turnA,
          input: [{ type: "text", text: "env-check" }],
        })
      ).ok,
    ).toBe(true);
    expect(
      (
        await sessionB.execute({
          type: "turn.start",
          turnId: turnB,
          input: [{ type: "text", text: "env-check" }],
        })
      ).ok,
    ).toBe(true);

    await outA.waitFor((list) =>
      list.find(
        (o) => o.kind === "event" && o.event.type === "turn.completed" && o.event.turnId === turnA,
      ),
    );
    await outB.waitFor((list) =>
      list.find(
        (o) => o.kind === "event" && o.event.type === "turn.completed" && o.event.turnId === turnB,
      ),
    );

    const extractAgentText = (list: readonly HarnessOutput[]) =>
      list
        .filter(
          (o): o is Extract<HarnessOutput, { kind: "event" }> =>
            o.kind === "event" &&
            o.event.type === "item.completed" &&
            o.event.snapshot.item.type === "agentMessage",
        )
        .map((o) =>
          o.event.type === "item.completed" && o.event.snapshot.item.type === "agentMessage"
            ? o.event.snapshot.item.text
            : "",
        )
        .join("");

    const envA = JSON.parse(extractAgentText(outA.items)) as {
      tag: string;
      token: string;
      leakedHostKeys: string[];
      pid: number;
    };
    const envB = JSON.parse(extractAgentText(outB.items)) as {
      tag: string;
      token: string;
      leakedHostKeys: string[];
      pid: number;
    };

    expect(envA.tag).toBe("alpha");
    expect(envA.token).toBe("token-alpha");
    expect(envA.leakedHostKeys).toEqual([]);
    expect(envB.tag).toBe("beta");
    expect(envB.token).toBe("token-beta");
    expect(envB.leakedHostKeys).toEqual([]);
    expect(envA.pid).not.toBe(envB.pid);

    // Closing instance A leaves instance B fully operational.
    await adapterA.close();
    const followUpB = hostTurnIdSchema.parse("turn-b-after-a-close");
    expect(
      (
        await sessionB.execute({
          type: "turn.start",
          turnId: followUpB,
          input: [{ type: "text", text: "still alive" }],
        })
      ).ok,
    ).toBe(true);
    await outB.waitFor((list) =>
      list.find(
        (o) =>
          o.kind === "event" && o.event.type === "turn.completed" && o.event.turnId === followUpB,
      ),
    );
  });
});

describe("GenericAcpSession lifecycle", () => {
  test("covers multi-turn, rich items, usage, approvals, elicitation, config switches, commands, and unsupported ops", async () => {
    const dir = makeTempDir();
    const adapter = createAdapter({
      id: "acp.lifecycle",
      mode: "full",
      env: { AGENT_TAG: "life", AGENT_INITIAL_USAGE: "1" },
    });

    // Unsupported session open kinds and policies.
    const nativeRef = nativeSessionRefSchema.parse({
      harnessId: "acp.lifecycle",
      nativeSessionId: "old-session",
      formatVersion: 1,
    });
    expect((await adapter.open({ kind: "resume", cwd: dir, nativeRef })).ok).toBe(false);
    expect(await adapter.open({ kind: "resume", cwd: dir, nativeRef })).toMatchObject({
      ok: false,
      error: { code: "unsupported" },
    });
    expect(
      await adapter.open({
        kind: "fork",
        cwd: dir,
        sourceRef: nativeRef,
        checkpoint: {
          harnessId: nativeRef.harnessId,
          nativeSessionId: nativeRef.nativeSessionId,
          nativeCheckpointKey: "cp-1",
          formatVersion: 1,
        },
      }),
    ).toMatchObject({ ok: false, error: { code: "unsupported" } });
    expect(
      await adapter.open({ kind: "rollbackLastTurn", cwd: dir, sourceRef: nativeRef }),
    ).toMatchObject({ ok: false, error: { code: "unsupported" } });
    expect(
      await adapter.open({
        kind: "create",
        cwd: dir,
        executionPolicy: "unattended-full-access",
      }),
    ).toMatchObject({ ok: false, error: { code: "unsupported" } });
    expect(
      await adapter.open({ kind: "create", cwd: path.join(dir, "missing-subdir") }),
    ).toMatchObject({ ok: false, error: { code: "invalidRequest" } });

    const opened = await adapter.open({
      kind: "create",
      cwd: dir,
      model: harnessModelRefSchema.parse({ id: "model-b" }),
      thinkingOptionId: harnessThinkingOptionIdSchema.parse("high"),
      permissionModeId: harnessPermissionModeIdSchema.parse("plan"),
    });
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    const session = opened.value;
    expect(session.capabilities.history.liveOnly).toBe(true);
    expect(session.initialState.effectiveModel?.id).toBe("model-b");
    expect(session.initialState.effectiveThinkingOptionId).toBe("high");
    expect(session.initialState.effectivePermissionModeId).toBe("plan");
    expect(session.initialUsage?.contextUsedTokens).toBe(100);

    const out = collectOutputs(session);

    // turn.steer returns unsupported.
    expect(
      await session.execute({
        type: "turn.steer",
        turnId: hostTurnIdSchema.parse("t-steer"),
        input: [{ type: "text", text: "steer" }],
      }),
    ).toMatchObject({ ok: false, error: { code: "unsupported" } });

    // Turn 1: rich output (reasoning + toolExecution + commandExecution + fileChange + agentMessage + usage_update).
    const turn1 = hostTurnIdSchema.parse("turn-1");
    expect(
      (
        await session.execute({
          type: "turn.start",
          turnId: turn1,
          input: [{ type: "text", text: "rich-turn" }],
        })
      ).ok,
    ).toBe(true);
    const completed1 = await out.waitFor((list) =>
      list.find(
        (o): o is Extract<HarnessOutput, { kind: "event" }> =>
          o.kind === "event" && o.event.type === "turn.completed" && o.event.turnId === turn1,
      ),
    );
    expect(completed1.event.type === "turn.completed" && completed1.event.outcome.status).toBe(
      "succeeded",
    );
    // liveOnly mode does not fabricate a persistent nativeTurnRef on turn.completed.
    expect(
      completed1.event.type === "turn.completed" && completed1.event.nativeTurnRef,
    ).toBeUndefined();

    const completedTypes = out.items
      .filter(
        (o): o is Extract<HarnessOutput, { kind: "event" }> =>
          o.kind === "event" && o.event.type === "item.completed" && o.event.turnId === turn1,
      )
      .map((o) => (o.event.type === "item.completed" ? o.event.snapshot.item.type : ""));
    expect(completedTypes).toEqual([
      "reasoning",
      "toolExecution",
      "commandExecution",
      "fileChange",
      "agentMessage",
    ]);

    const usageEvent = out.items.find(
      (o) => o.kind === "event" && o.event.type === "session.usage.changed",
    );
    expect(usageEvent).toBeDefined();
    if (usageEvent?.kind === "event" && usageEvent.event.type === "session.usage.changed") {
      expect(usageEvent.event.usage).toMatchObject({
        contextUsedTokens: 1200,
        contextWindowTokens: 8000,
        totalCostUsd: 0.02,
      });
    }

    // Turn 2: approval allow + Turn 3: approval reject.
    for (const [turnKey, promptText, expectedAction] of [
      ["turn-allow", "approval-allow", "allow-once"],
      ["turn-reject", "approval-reject", "reject-once"],
    ] as const) {
      const turnId = hostTurnIdSchema.parse(turnKey);
      expect(
        (
          await session.execute({
            type: "turn.start",
            turnId,
            input: [{ type: "text", text: promptText }],
          })
        ).ok,
      ).toBe(true);
      const approval = await out.waitFor((list) =>
        list.find(
          (o): o is Extract<HarnessOutput, { kind: "interaction" }> =>
            o.kind === "interaction" &&
            o.interaction.type === "approval" &&
            o.interaction.turnId === turnId,
        ),
      );
      expect(
        (
          await session.execute({
            type: "interaction.respond",
            interactionId: approval.interaction.interactionId,
            response: { type: "approval", actionId: expectedAction },
          })
        ).ok,
      ).toBe(true);
      await out.waitFor((list) =>
        list.find(
          (o) =>
            o.kind === "event" && o.event.type === "turn.completed" && o.event.turnId === turnId,
        ),
      );
      const reply = out.items.find(
        (o) =>
          o.kind === "event" &&
          o.event.type === "item.completed" &&
          o.event.turnId === turnId &&
          o.event.snapshot.item.type === "agentMessage",
      );
      expect(
        reply?.kind === "event" &&
          reply.event.type === "item.completed" &&
          reply.event.snapshot.item.type === "agentMessage"
          ? reply.event.snapshot.item.text
          : "",
      ).toBe(`permission:${expectedAction}`);
    }

    // Turn 4: elicitation form question.
    const turnQuestion = hostTurnIdSchema.parse("turn-question");
    expect(
      (
        await session.execute({
          type: "turn.start",
          turnId: turnQuestion,
          input: [{ type: "text", text: "ask-question" }],
        })
      ).ok,
    ).toBe(true);
    const question = await out.waitFor((list) =>
      list.find(
        (o): o is Extract<HarnessOutput, { kind: "interaction" }> =>
          o.kind === "interaction" &&
          o.interaction.type === "question" &&
          o.interaction.turnId === turnQuestion,
      ),
    );
    expect(
      (
        await session.execute({
          type: "interaction.respond",
          interactionId: question.interaction.interactionId,
          response: {
            type: "question",
            answers: { target: ["production"], dryRun: ["true"] },
          },
        })
      ).ok,
    ).toBe(true);
    await out.waitFor((list) =>
      list.find(
        (o) =>
          o.kind === "event" &&
          o.event.type === "turn.completed" &&
          o.event.turnId === turnQuestion,
      ),
    );
    const questionReply = out.items.find(
      (o) =>
        o.kind === "event" &&
        o.event.type === "item.completed" &&
        o.event.turnId === turnQuestion &&
        o.event.snapshot.item.type === "agentMessage",
    );
    expect(
      questionReply?.kind === "event" &&
        questionReply.event.type === "item.completed" &&
        questionReply.event.snapshot.item.type === "agentMessage"
        ? questionReply.event.snapshot.item.text
        : "",
    ).toContain('"target":"production"');

    // Idle configuration switches + live command execution.
    expect(
      (
        await session.execute({
          type: "model.select",
          model: harnessModelRefSchema.parse({ id: "model-a" }),
        })
      ).ok,
    ).toBe(true);
    expect(
      (
        await session.execute({
          type: "thinking.select",
          thinkingOptionId: harnessThinkingOptionIdSchema.parse("low"),
        })
      ).ok,
    ).toBe(true);
    expect(
      (
        await session.execute({
          type: "permissionMode.select",
          permissionModeId: harnessPermissionModeIdSchema.parse("default"),
        })
      ).ok,
    ).toBe(true);

    const cmdTurn = hostTurnIdSchema.parse("turn-cmd");
    expect(
      (
        await session.commands!.execute({
          turnId: cmdTurn,
          commandId: "acp.lifecycle.ping-life",
          arguments: { text: "hello" },
        })
      ).ok,
    ).toBe(true);
    await out.waitFor((list) =>
      list.find(
        (o) =>
          o.kind === "event" && o.event.type === "turn.completed" && o.event.turnId === cmdTurn,
      ),
    );

    // Hot readSnapshot retains completed turns in-memory.
    const snapshot = await session.readSnapshot();
    expect(snapshot.ok).toBe(true);
    if (snapshot.ok) {
      expect(snapshot.value.turns.length).toBe(5);
      expect(snapshot.value.state?.effectiveModel?.id).toBe("model-a");
      expect(snapshot.value.state?.effectiveThinkingOptionId).toBe("low");
      expect(snapshot.value.state?.effectivePermissionModeId).toBe("default");
    }

    // Running-turn configuration switch works while a turn is active.
    const reconfigTurn = hostTurnIdSchema.parse("turn-reconfig");
    expect(
      (
        await session.execute({
          type: "turn.start",
          turnId: reconfigTurn,
          input: [{ type: "text", text: "slow-reconfig" }],
        })
      ).ok,
    ).toBe(true);
    await out.waitFor((list) =>
      list.find(
        (o) =>
          o.kind === "event" && o.event.type === "item.updated" && o.event.turnId === reconfigTurn,
      ),
    );
    expect(
      (
        await session.execute({
          type: "permissionMode.select",
          permissionModeId: harnessPermissionModeIdSchema.parse("plan"),
        })
      ).ok,
    ).toBe(true);
    await out.waitFor((list) =>
      list.find(
        (o) =>
          o.kind === "event" &&
          o.event.type === "turn.completed" &&
          o.event.turnId === reconfigTurn,
      ),
    );
    expect(session.initialState.effectivePermissionModeId).toBe("plan");

    // Idempotent close.
    await session.close();
    await session.close();
    await adapter.close();
    await adapter.close();
    await out.done;
  });

  test("cancels active turn gracefully and falls back to closing stubborn process on timeout", async () => {
    const dir = makeTempDir();
    const gracefulAdapter = createAdapter({ id: "acp.cancel-ok", mode: "full" });
    const opened = await gracefulAdapter.open({ kind: "create", cwd: dir });
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    const session = opened.value;
    const out = collectOutputs(session);

    const turnId = hostTurnIdSchema.parse("turn-cancel-1");
    expect(
      (
        await session.execute({
          type: "turn.start",
          turnId,
          input: [{ type: "text", text: "slow-cancel" }],
        })
      ).ok,
    ).toBe(true);
    await out.waitFor((list) =>
      list.find(
        (o) => o.kind === "event" && o.event.type === "item.updated" && o.event.turnId === turnId,
      ),
    );
    expect((await session.execute({ type: "turn.cancel", turnId })).ok).toBe(true);
    const completed = await out.waitFor((list) =>
      list.find(
        (o): o is Extract<HarnessOutput, { kind: "event" }> =>
          o.kind === "event" && o.event.type === "turn.completed" && o.event.turnId === turnId,
      ),
    );
    expect(completed.event.type === "turn.completed" && completed.event.outcome.status).toBe(
      "cancelled",
    );

    // Stubborn agent ignoring session/cancel hits cancelGraceMs fallback close.
    const stubbornAdapter = createAdapter({
      id: "acp.cancel-stubborn",
      mode: "ignore-cancel",
      cancelGraceMs: 120,
    });
    const stubbornOpened = await stubbornAdapter.open({ kind: "create", cwd: dir });
    expect(stubbornOpened.ok).toBe(true);
    if (!stubbornOpened.ok) return;
    const stubbornSession = stubbornOpened.value;
    const stubbornOut = collectOutputs(stubbornSession);
    const stubbornTurn = hostTurnIdSchema.parse("turn-cancel-stubborn");
    expect(
      (
        await stubbornSession.execute({
          type: "turn.start",
          turnId: stubbornTurn,
          input: [{ type: "text", text: "slow-cancel" }],
        })
      ).ok,
    ).toBe(true);
    await stubbornOut.waitFor((list) =>
      list.find(
        (o) =>
          o.kind === "event" && o.event.type === "item.updated" && o.event.turnId === stubbornTurn,
      ),
    );
    expect((await stubbornSession.execute({ type: "turn.cancel", turnId: stubbornTurn })).ok).toBe(
      true,
    );
    const stubbornCompleted = await stubbornOut.waitFor((list) =>
      list.find(
        (o): o is Extract<HarnessOutput, { kind: "event" }> =>
          o.kind === "event" &&
          o.event.type === "turn.completed" &&
          o.event.turnId === stubbornTurn,
      ),
    );
    expect(
      stubbornCompleted.event.type === "turn.completed" && stubbornCompleted.event.outcome.status,
    ).toBe("cancelled");
  });

  test("emits session.faulted on mid-turn crash and idle process crash", async () => {
    const dir = makeTempDir();

    // Mid-turn crash.
    const crashTurnAdapter = createAdapter({ id: "acp.crash-turn", mode: "full" });
    const opened1 = await crashTurnAdapter.open({ kind: "create", cwd: dir });
    expect(opened1.ok).toBe(true);
    if (!opened1.ok) return;
    const out1 = collectOutputs(opened1.value);
    const t1 = hostTurnIdSchema.parse("turn-crash");
    expect(
      (
        await opened1.value.execute({
          type: "turn.start",
          turnId: t1,
          input: [{ type: "text", text: "crash-now" }],
        })
      ).ok,
    ).toBe(true);
    const fault1 = await out1.waitFor((list) =>
      list.find((o) => o.kind === "event" && o.event.type === "session.faulted"),
    );
    expect(fault1.kind).toBe("event");
    await out1.done;

    // Idle crash after turn finishes.
    const crashIdleAdapter = createAdapter({ id: "acp.crash-idle", mode: "full" });
    const opened2 = await crashIdleAdapter.open({ kind: "create", cwd: dir });
    expect(opened2.ok).toBe(true);
    if (!opened2.ok) return;
    const out2 = collectOutputs(opened2.value);
    const t2 = hostTurnIdSchema.parse("turn-before-idle-crash");
    expect(
      (
        await opened2.value.execute({
          type: "turn.start",
          turnId: t2,
          input: [{ type: "text", text: "crash-after-turn" }],
        })
      ).ok,
    ).toBe(true);
    const fault2 = await out2.waitFor((list) =>
      list.find((o) => o.kind === "event" && o.event.type === "session.faulted"),
    );
    expect(fault2.kind).toBe("event");
    await out2.done;
  });

  test("confirms permission mode switches even when agent omits current_mode_update", async () => {
    const dir = makeTempDir();
    const adapter = createAdapter({
      id: "acp.no-mode-notify",
      mode: "full",
      extraArgs: ["--no-mode-update"],
    });
    const opened = await adapter.open({ kind: "create", cwd: dir });
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    const switched = await opened.value.execute({
      type: "permissionMode.select",
      permissionModeId: harnessPermissionModeIdSchema.parse("plan"),
    });
    expect(switched.ok).toBe(true);
    expect(opened.value.initialState.effectivePermissionModeId).toBe("plan");
  });

  test("skips deferred create-time thinking selection when the selected model drops thought_level", async () => {
    const dir = makeTempDir();
    const adapter = createAdapter({
      id: "acp.model-drops-thinking",
      mode: "full",
      env: { AGENT_MODEL_B_NO_THINKING: "1" },
    });
    const opened = await adapter.open({
      kind: "create",
      cwd: dir,
      model: harnessModelRefSchema.parse({ id: "model-b" }),
      thinkingOptionId: harnessThinkingOptionIdSchema.parse("medium"),
      permissionModeId: harnessPermissionModeIdSchema.parse("default"),
    });
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    expect(opened.value.initialState.effectiveModel).toEqual({ id: "model-b" });
    expect(opened.value.initialState.effectiveThinkingOptionId).toBeUndefined();
    expect(opened.value.capabilities.configuration.selectThinkingOption).toBe(false);
  });
});
