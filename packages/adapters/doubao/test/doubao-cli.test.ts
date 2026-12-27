import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  harnessInspectionSchema,
  harnessModelRefSchema,
  harnessPermissionModeIdSchema,
  harnessThinkingOptionIdSchema,
  hostTurnIdSchema,
  nativeCheckpointRefSchema,
  nativeSessionRefSchema,
} from "@codexhost/shared-contracts";
import type { HarnessSession } from "@codexhost/harness-adapter";
import { doubaoCliFailure, runDoubaoCli } from "../src/command.js";
import { DoubaoAdapter } from "../src/index.js";
import { alive, fixtureCli, record } from "./helpers.js";

let cli: Awaited<ReturnType<typeof fixtureCli>>;
let cwd: string;
const adapters: DoubaoAdapter[] = [];
function createAdapter(options?: ConstructorParameters<typeof DoubaoAdapter>[0]): DoubaoAdapter {
  const adapter = new DoubaoAdapter(options);
  adapters.push(adapter);
  return adapter;
}
beforeAll(async () => {
  cli = await fixtureCli();
  cwd = path.join(cli.root, "project");
  await mkdir(cwd);
});
afterEach(async () => {
  await Promise.allSettled(adapters.splice(0).map((adapter) => adapter.close()));
});
afterAll(() => cli.remove());

const turn = (id: string) => hostTurnIdSchema.parse(id);

async function opened(adapter: DoubaoAdapter, input: Parameters<DoubaoAdapter["open"]>[0]) {
  const result = await adapter.open(input);
  if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message}`);
  return result.value;
}

async function lastPid(): Promise<number> {
  const serve = (await cli.invocations()).filter(({ argv }) => argv[0] === "acp");
  return serve.at(-1)!.pid;
}

describe("Doubao inspection", () => {
  it.each([
    ["Error: Cannot find module '/private/cli.js'", "Node.js could not find a module"],
    ["Error: unexpected failure (TOKEN=private)", "Node.js module loader error"],
  ])("summarizes Node loader failures without exposing stderr: %s", (error, reason) => {
    const failure = doubaoCliFailure({
      exitCode: 1,
      stdout: "",
      stderr: `node:internal/modules/cjs/loader:1503\n  throw err;\n  ^\n\n${error}\n    at /private/cli.js:1`,
    });
    expect(failure).toMatchObject({
      code: "nativeFailure",
      message: `Doubao CLI failed (exit 1): ${reason}; run doubao --version in a terminal for details`,
    });
  });

  it("separates not installed, signed out and ready states without opening a Session", async () => {
    const missing = createAdapter({
      environment: {
        ...cli.environment(),
        CODEXHOST_DOUBAO_COMMAND: path.join(cli.root, "missing"),
      },
    });
    expect(await missing.inspect({ cwd })).toMatchObject({
      status: "notInstalled",
      error: { code: "notInstalled" },
    });

    const signedOut = createAdapter({ environment: cli.environment("signed-out") });
    for (const purpose of [undefined, "availability"] as const) {
      const inspection = await signedOut.inspect({ cwd, ...(purpose ? { purpose } : {}) });
      expect(inspection).toMatchObject({
        status: "unavailable",
        error: { code: "authenticationRequired", message: expect.stringContaining("2.39.2") },
      });
    }

    const ready = createAdapter({ environment: cli.environment() });
    const availability = await ready.inspect({ cwd, purpose: "availability" });
    expect(availability).toMatchObject({ status: "ready", catalog: { models: [] } });
    expect(availability).not.toHaveProperty("permissionModes");
    const inspection = await ready.inspect({ cwd });
    expect(harnessInspectionSchema.parse(inspection)).toMatchObject({
      status: "ready",
      catalog: {
        defaultModel: { id: "doubao-seed-code" },
        defaultThinkingOptionId: "medium",
        thinkingOptions: [
          { id: "low", label: "Low" },
          { id: "medium", label: "Medium" },
          { id: "high", label: "High" },
        ],
        models: [
          {
            ref: { id: "doubao-seed-code" },
            supportedThinkingOptionIds: ["low", "medium", "high"],
          },
          { ref: { id: "doubao-lite" }, label: "Doubao Lite", supportedThinkingOptionIds: [] },
        ],
      },
      capabilities: {
        configuration: {
          selectModel: true,
          selectThinkingOption: true,
          selectPermissionMode: true,
        },
        history: { fork: false, forkAcrossCwd: false, rollbackLastTurn: false },
      },
      permissionModes: { defaultModeId: "default" },
    });
    const before = (await cli.invocations()).length;
    await ready.inspect({ cwd });
    expect((await cli.invocations()).length).toBe(before);
    await ready.inspect({ cwd, refresh: true });
    const after = await cli.invocations();
    expect(after.length).toBeGreaterThan(before);
    expect(after.some(({ argv }) => argv[0] === "acp")).toBe(false);
    await Promise.all([missing.close(), signedOut.close(), ready.close()]);
  }, 30_000);

  it("keeps Host delegation credentials out of non-session helper processes", async () => {
    const adapter = createAdapter({
      environment: {
        ...cli.environment(),
        CODEXHOST_RUNTIME_ENDPOINT: "http://127.0.0.1:1",
        CODEXHOST_RUNTIME_TOKEN: "base-runtime-token",
        CODEXHOST_THREAD_ID: "thread-1",
        CODEXHOST_CLI_PATH: "/host/codexhost",
      },
    });
    expect(await adapter.inspect({ cwd })).toMatchObject({ status: "ready" });
    expect(await adapter.sessionImport.listCandidates()).toMatchObject({ ok: true, value: [] });
    const invocations = await cli.invocations();
    expect(invocations.length).toBeGreaterThan(0);
    expect(
      invocations.every(
        ({ delegation, runtimeToken, runtimeEndpoint, cliPath }) =>
          delegation === null &&
          runtimeToken === null &&
          runtimeEndpoint === null &&
          cliPath === null,
      ),
    ).toBe(true);
  }, 30_000);
});

describe("Doubao Sessions over the native CLI process", () => {
  it("creates, runs, closes and resumes the same native Session with stable Turn identity", async () => {
    const adapter = createAdapter({
      environment: {
        ...cli.environment(),
        // The Host's shared base credential, which a Session's Thread-bound environment replaces.
        CODEXHOST_RUNTIME_ENDPOINT: "http://127.0.0.1:1",
        CODEXHOST_RUNTIME_TOKEN: "base-runtime-token",
      },
    });
    const session = await opened(adapter, {
      kind: "create",
      cwd,
      environment: {
        CODEXHOST_THREAD_ID: "thread-1",
        CODEXHOST_RUNTIME_TOKEN: "bound-runtime-token",
      },
      model: harnessModelRefSchema.parse({ id: "doubao-seed-code" }),
      thinkingOptionId: harnessThinkingOptionIdSchema.parse("high"),
    });
    expect(session.initialState).toMatchObject({
      effectiveModel: { id: "doubao-seed-code" },
      effectiveThinkingOptionId: "high",
      effectivePermissionModeId: "default",
    });
    expect((await cli.invocations()).at(-1)).toMatchObject({
      delegation: "thread-1",
      runtimeToken: "bound-runtime-token",
    });
    const outputs = record(session);
    expect(await session.readSnapshot()).toMatchObject({ ok: true, value: { turns: [] } });
    expect(
      await session.execute({
        type: "turn.start",
        turnId: turn("live-1"),
        input: [{ type: "text", text: "hi" }],
      }),
    ).toEqual({ ok: true, value: { turnId: "live-1" } });
    const completed = await outputs.completed("live-1");
    expect(completed.outcome).toEqual({ status: "succeeded" });
    expect(completed.nativeTurnRef?.nativeTurnKey).toBe("m:t-1");
    const message = outputs
      .events()
      .flatMap((event) =>
        event.type === "item.completed" && event.snapshot.item.type === "agentMessage"
          ? [event.snapshot.item.text]
          : [],
      );
    expect(message).toEqual(["Hello ", "from doubao-seed-code"]);
    expect(
      outputs
        .events()
        .find(
          (event) =>
            event.type === "item.completed" && event.snapshot.item.type === "commandExecution",
        ),
    ).toMatchObject({ snapshot: { item: { command: "echo ok", output: "ok\n" } } });
    const nativeRef = session.initialState.nativeRef!;
    const pid = await lastPid();
    await session.close();
    await outputs.done;
    expect(alive(pid)).toBe(false);

    const resumed = await opened(adapter, {
      kind: "resume",
      cwd,
      nativeRef,
      knownTurnRefs: [completed.nativeTurnRef!],
      environment: {
        CODEXHOST_THREAD_ID: "thread-1",
        CODEXHOST_RUNTIME_TOKEN: "bound-runtime-token",
      },
    });
    // A resumed Session receives its Thread-bound environment over the adapter's base token.
    expect((await cli.invocations()).at(-1)).toMatchObject({
      delegation: "thread-1",
      runtimeToken: "bound-runtime-token",
    });
    const snapshot = await resumed.readSnapshot();
    expect(snapshot).toMatchObject({
      ok: true,
      value: {
        turns: [
          {
            nativeTurnRef: completed.nativeTurnRef,
            input: [{ type: "text", text: "hi" }],
            outcome: { status: "unknown" },
          },
        ],
        state: { effectiveThinkingOptionId: "high" },
      },
    });
    // Repeated reads keep Turn and Item identity.
    expect(await resumed.readSnapshot()).toEqual(snapshot);
    const resumedOutputs = record(resumed);
    await resumed.execute({
      type: "turn.start",
      turnId: turn("live-2"),
      input: [{ type: "text", text: "again" }],
    });
    expect((await resumedOutputs.completed("live-2")).nativeTurnRef?.nativeTurnKey).toBe("m:t-2");
    const turns = await resumed.readSnapshot();
    expect(turns.ok && turns.value.turns.map((entry) => entry.nativeTurnRef.nativeTurnKey)).toEqual(
      ["m:t-1", "m:t-2"],
    );

    // Live commands come from Doubao's available_commands_update; Desktop-owned ones are excluded.
    const catalog = await resumed.commands!.list();
    expect(catalog.ok && catalog.value.commands.map(({ invocation }) => invocation)).toEqual([
      "/init",
      "/review",
    ]);
    await resumed.commands!.execute({ turnId: turn("live-3"), commandId: "doubao.init" });
    expect((await resumedOutputs.completed("live-3")).outcome.status).toBe("succeeded");
    await adapter.close();
    expect(alive(await lastPid())).toBe(false);
  }, 30_000);

  it("switches Model, Thinking and permission mode only after native confirmation", async () => {
    const adapter = createAdapter({ environment: cli.environment() });
    const session = await opened(adapter, { kind: "create", cwd });
    const outputs = record(session);
    expect(
      await session.execute({
        type: "permissionMode.select",
        permissionModeId: harnessPermissionModeIdSchema.parse("auto"),
      }),
    ).toEqual({ ok: true, value: { completed: true } });
    expect(
      await session.execute({
        type: "model.select",
        model: harnessModelRefSchema.parse({ id: "doubao-lite" }),
      }),
    ).toEqual({ ok: true, value: { completed: true } });
    expect(session.capabilities.configuration.selectThinkingOption).toBe(false);
    expect(
      await session.execute({
        type: "thinking.select",
        thinkingOptionId: harnessThinkingOptionIdSchema.parse("high"),
      }),
    ).toMatchObject({ ok: false, error: { code: "unsupported" } });
    expect(
      await session.execute({
        type: "model.select",
        model: harnessModelRefSchema.parse({ id: "unknown" }),
      }),
    ).toMatchObject({ ok: false, error: { code: "invalidRequest" } });
    const states = outputs
      .events()
      .flatMap((event) => (event.type === "session.state.changed" ? [event.state] : []));
    expect(states.at(-1)).toMatchObject({
      effectiveModel: { id: "doubao-lite" },
      effectivePermissionModeId: "auto",
      availableThinkingOptions: [],
    });
    expect(states.at(-1)).not.toHaveProperty("effectiveThinkingOptionId");
    await adapter.close();
  }, 30_000);

  it("maps unattended-full-access to a confirmed bypass_permissions mode or refuses it", async () => {
    const adapter = createAdapter({ environment: cli.environment() });
    const session = await opened(adapter, {
      kind: "create",
      cwd,
      executionPolicy: "unattended-full-access",
    });
    expect(session.initialState.effectivePermissionModeId).toBe("bypass_permissions");
    expect((await cli.invocations()).at(-1)?.argv).toEqual([
      "acp",
      "serve",
      "--permission-mode",
      "bypass_permissions",
    ]);
    expect(
      await adapter.open({
        kind: "create",
        cwd,
        executionPolicy: "unattended-full-access",
        permissionModeId: harnessPermissionModeIdSchema.parse("default"),
      }),
    ).toMatchObject({ ok: false, error: { code: "invalidRequest" } });
    await adapter.close();

    const refusing = createAdapter({ environment: cli.environment("refuse-bypass") });
    expect(
      await refusing.open({ kind: "create", cwd, executionPolicy: "unattended-full-access" }),
    ).toMatchObject({ ok: false, error: { code: "unsupported" } });
    expect(alive(await lastPid())).toBe(false);
    await refusing.close();
  }, 30_000);

  it("rejects Fork, rollback, other Harness refs and missing Sessions", async () => {
    const adapter = createAdapter({ environment: cli.environment() });
    const sourceRef = nativeSessionRefSchema.parse({
      harnessId: "doubao",
      nativeSessionId: "s",
      formatVersion: 1,
    });
    expect(
      await adapter.open({
        kind: "fork",
        cwd,
        sourceRef,
        checkpoint: nativeCheckpointRefSchema.parse({
          harnessId: "doubao",
          nativeSessionId: "s",
          checkpointId: "c",
          formatVersion: 1,
        }),
      }),
    ).toMatchObject({ ok: false, error: { code: "unsupported" } });
    expect(await adapter.open({ kind: "rollbackLastTurn", cwd, sourceRef })).toMatchObject({
      ok: false,
      error: { code: "unsupported" },
    });
    expect(
      await adapter.open({
        kind: "resume",
        cwd,
        nativeRef: nativeSessionRefSchema.parse({
          harnessId: "devin",
          nativeSessionId: "s",
          formatVersion: 1,
        }),
      }),
    ).toMatchObject({ ok: false, error: { code: "invalidRequest" } });
    expect(await adapter.open({ kind: "resume", cwd, nativeRef: sourceRef })).toMatchObject({
      ok: false,
      error: { code: "sessionNotFound" },
    });
    const signedOut = createAdapter({ environment: cli.environment("signed-out") });
    expect(await signedOut.open({ kind: "create", cwd })).toMatchObject({
      ok: false,
      error: { code: "authenticationRequired" },
    });
    await Promise.all([adapter.close(), signedOut.close()]);
  }, 30_000);

  it("lists and resolves importable Sessions by their resumable ACP IDs", async () => {
    const adapter = createAdapter({ environment: cli.environment() });
    const createdIds: string[] = [];
    for (const suffix of ["1", "2"]) {
      const session = await opened(adapter, { kind: "create", cwd });
      const outputs = record(session);
      await session.execute({
        type: "turn.start",
        turnId: turn(`import-${suffix}`),
        input: [{ type: "text", text: `x-${suffix}` }],
      });
      await outputs.completed(`import-${suffix}`);
      createdIds.push(session.initialState.nativeRef!.nativeSessionId);
      await session.close();
    }
    const listed = await adapter.sessionImport.listCandidates();
    if (!listed.ok) throw new Error(listed.error.message);
    // The fixture returns one Session per page, so 2 Sessions exercise pagination in isolation.
    expect(listed.value.length).toBeGreaterThanOrEqual(2);
    for (const id of createdIds) {
      expect(listed.value.map(({ nativeSessionId }) => nativeSessionId)).toContain(id);
    }
    const [first] = listed.value;
    expect(first).toMatchObject({ cwd, running: null });
    expect(await adapter.sessionImport.resolveCandidate(first!.nativeSessionId)).toEqual({
      ok: true,
      value: {
        candidate: first,
        nativeRef: {
          harnessId: "doubao",
          nativeSessionId: first!.nativeSessionId,
          formatVersion: 1,
        },
      },
    });
    expect(await adapter.sessionImport.resolveCandidate("missing")).toMatchObject({
      ok: false,
      error: { code: "sessionNotFound" },
    });
    const session: HarnessSession = await opened(adapter, {
      kind: "resume",
      cwd,
      nativeRef: nativeSessionRefSchema.parse({
        harnessId: "doubao",
        nativeSessionId: first!.nativeSessionId,
        formatVersion: 1,
      }),
    });
    expect((await session.readSnapshot()).ok).toBe(true);
    await adapter.close();
    expect(await adapter.sessionImport.listCandidates()).toMatchObject({
      ok: false,
      error: { code: "invalidState" },
    });
  }, 30_000);
});

describe("runDoubaoCli process cleanup and output bounds", () => {
  it.skipIf(process.platform === "win32")(
    "terminates a stubborn descendant holding stdio after the leader exits and rejects cleanly",
    async () => {
      const pidFile = path.join(cli.root, "descendant.pid");
      const script = path.join(cli.root, "leader-exits.mjs");
      await writeFile(
        script,
        [
          'import { spawn } from "node:child_process";',
          'import { writeFileSync } from "node:fs";',
          "if (process.argv[2] === 'child') {",
          "  process.on('SIGTERM', () => {});",
          "  setInterval(() => {}, 10_000);",
          "  process.send('ready');",
          "  process.disconnect();",
          "} else {",
          "  const child = spawn(process.execPath, [import.meta.filename, 'child'], {",
          "    stdio: ['ignore', 'inherit', 'inherit', 'ipc'],",
          "  });",
          `  child.once('message', () => { writeFileSync(${JSON.stringify(pidFile)}, String(child.pid)); process.exit(0); });`,
          "}",
        ].join("\n"),
      );
      await expect(
        runDoubaoCli(process.execPath, [script], process.env, {
          cwd,
          timeoutMs: 1_500,
          cleanupTimeoutMs: 2_000,
        }),
      ).rejects.toMatchObject({ code: "unavailable" });
      const descendantPid = Number(await readFile(pidFile, "utf8"));
      expect(descendantPid).toBeGreaterThan(0);
      try {
        await vi.waitFor(() => expect(alive(descendantPid)).toBe(false));
      } finally {
        if (alive(descendantPid)) process.kill(descendantPid, "SIGKILL");
      }
    },
    15_000,
  );

  it("stops buffering and terminates promptly when CLI output exceeds the limit", async () => {
    const script = path.join(cli.root, "overflow.mjs");
    await writeFile(
      script,
      [
        "const chunk = 'a'.repeat(256 * 1024);",
        "const timer = setInterval(() => { try { process.stdout.write(chunk); } catch {} }, 1);",
        "setTimeout(() => clearInterval(timer), 30_000);",
      ].join("\n"),
    );
    await expect(
      runDoubaoCli(process.execPath, [script], process.env, {
        cwd,
        timeoutMs: 10_000,
        cleanupTimeoutMs: 2_000,
      }),
    ).rejects.toMatchObject({ code: "protocolError" });
  }, 15_000);
});
