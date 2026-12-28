import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { harnessInspectionSchema, hostTurnIdSchema } from "@codexhost/shared-contracts";
import type { HarnessSession } from "@codexhost/harness-adapter";
import { CommandCodeAdapter, createHarnessAdapter, resolveCommandCode } from "../src/index.js";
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

function createAdapter(scenario = "ready", options: { launchCommand?: string } = {}) {
  const adapter = new CommandCodeAdapter({
    environment: cli.environment(scenario),
    authSlotsDir: path.join(cli.root, "auth-slots"),
    ...options,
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

describe("Command Code inspection", () => {
  it("separates missing, signed-out and ready states and avoids ACP for availability", async () => {
    const missing = new CommandCodeAdapter({
      environment: {
        ...cli.environment(),
        CODEXHOST_COMMAND_CODE_COMMAND: path.join(cli.root, "missing"),
      },
    });
    expect(await missing.inspect({ cwd: cli.project })).toMatchObject({
      status: "notInstalled",
      error: { code: "notInstalled" },
    });
    await missing.close();

    const signedOut = createAdapter("signed-out");
    for (const purpose of [undefined, "availability"] as const) {
      expect(
        await signedOut.inspect({
          cwd: cli.project,
          ...(purpose ? { purpose } : {}),
        }),
      ).toMatchObject({
        status: "unavailable",
        error: { code: "authenticationRequired", message: expect.stringContaining("1.100.1") },
      });
    }

    const ready = createAdapter();
    const availability = await ready.inspect({ cwd: cli.project, purpose: "availability" });
    expect(availability).toMatchObject({ status: "ready", catalog: { models: [] } });
    expect(availability).not.toHaveProperty("permissionModes");
    const before = (await cli.invocations()).length;
    await ready.inspect({ cwd: cli.project, purpose: "availability" });
    expect((await cli.invocations()).length).toBe(before);
    await ready.inspect({ cwd: cli.project, purpose: "availability", refresh: true });
    const afterAvailability = await cli.invocations();
    expect(afterAvailability.length).toBeGreaterThan(before);
    expect(afterAvailability.some(({ argv }) => argv[0] === "acp")).toBe(false);

    const inspection = await ready.inspect({ cwd: cli.project });
    expect(harnessInspectionSchema.parse(inspection)).toMatchObject({
      status: "ready",
      catalog: {
        defaultModel: { id: "fixture/model-a" },
        defaultThinkingOptionId: "default",
        thinkingOptions: [
          { id: "default", label: "Default" },
          { id: "low", label: "Low" },
          { id: "high", label: "High" },
        ],
        models: [
          {
            ref: { id: "fixture/model-a" },
            label: "Fixture Model A",
            supportedThinkingOptionIds: ["default", "low", "high"],
          },
          { ref: { id: "fixture/model-b" }, label: "Fixture Model B" },
        ],
      },
      permissionModes: {
        defaultModeId: "default",
        modes: [
          { id: "default", label: "Standard" },
          { id: "auto-accept", label: "Accept Edits" },
          { id: "plan", label: "Plan" },
          { id: "dont-ask", label: "Don't Ask" },
          { id: "bypass", label: "Bypass Permissions", dangerous: true },
        ],
      },
      capabilities: {
        configuration: {
          selectModel: true,
          selectThinkingOption: true,
          selectPermissionMode: true,
          permissionModeScope: "live",
        },
        history: { fork: false, forkAcrossCwd: false, rollbackLastTurn: false },
      },
    });
    expect((await cli.invocations()).some(({ argv }) => argv[0] === "acp")).toBe(true);
  }, 30_000);

  it("resolves a launch directory and an npm package directory without using Windows cmd.exe", async () => {
    const directory = resolveCommandCode(
      { ...process.env, CODEXHOST_COMMAND_CODE_COMMAND: "" },
      cli.root,
    );
    expect(path.resolve(directory.executable)).toBe(path.resolve(cli.command));

    const packageRoot = path.join(cli.root, "package");
    await mkdir(path.join(packageRoot, "dist"), { recursive: true });
    await writeFile(
      path.join(packageRoot, "package.json"),
      JSON.stringify({ name: "command-code", bin: { "command-code": "./dist/index.mjs" } }),
    );
    await writeFile(path.join(packageRoot, "dist", "index.mjs"), "export {};\n");
    const packageInvocation = resolveCommandCode(
      { ...process.env, CODEXHOST_COMMAND_CODE_COMMAND: "" },
      packageRoot,
    );
    expect(packageInvocation.executable).toBe(process.execPath);
    expect(path.resolve(packageInvocation.args[0] ?? "")).toBe(
      path.resolve(packageRoot, "dist", "index.mjs"),
    );
  });
});

describe("Command Code Sessions over the fixture CLI", () => {
  it("creates, runs, closes, resumes and cold-reads the same native history", async () => {
    const adapter = createAdapter("simple");
    const session = await opened(adapter, { kind: "create", cwd: cli.project });
    const nativeRef = session.initialState.nativeRef;
    if (!nativeRef) throw new Error("expected native ref");
    const rec = record(session);
    const firstTurn = turn("00000000-0000-4000-8000-000000000030");
    await session.execute({
      type: "turn.start",
      turnId: firstTurn,
      input: [{ type: "text", text: "first" }],
    });
    const firstCompleted = await rec.completed(firstTurn);
    expect(firstCompleted.outcome).toEqual({ status: "succeeded" });
    expect(firstCompleted.nativeTurnRef?.nativeTurnKey).toMatch(/^u:/u);
    const firstSnapshot = await session.readSnapshot();
    if (!firstSnapshot.ok) throw new Error(firstSnapshot.error.message);
    expect(firstSnapshot.value.turns).toHaveLength(1);
    expect(firstSnapshot.value.turns[0]?.nativeTurnRef).toEqual(firstCompleted.nativeTurnRef);
    await session.close();

    const stateless = await adapter.readSnapshot({
      nativeRef,
      cwd: cli.project,
    });
    if (!stateless.ok) throw new Error(stateless.error.message);
    expect(stateless.value.turns).toHaveLength(1);
    expect(stateless.value.turns[0]?.nativeTurnRef).toEqual(firstCompleted.nativeTurnRef);
    expect(stateless.value.turns[0]?.input).toEqual([{ type: "text", text: "first" }]);

    const otherCwd = path.join(cli.root, "other-project");
    await mkdir(otherCwd, { recursive: true });
    await expect(adapter.readSnapshot({ nativeRef, cwd: otherCwd })).resolves.toMatchObject({
      ok: false,
      error: { code: "sessionNotFound" },
    });

    const resumed = await opened(adapter, {
      kind: "resume",
      cwd: cli.project,
      nativeRef,
      knownTurnRefs: firstCompleted.nativeTurnRef ? [firstCompleted.nativeTurnRef] : [],
    });
    expect(resumed.initialState.nativeRef).toEqual(nativeRef);
    const resumedSnapshot = await resumed.readSnapshot();
    if (!resumedSnapshot.ok) throw new Error(resumedSnapshot.error.message);
    expect(resumedSnapshot.value.turns.map((item) => item.nativeTurnRef)).toEqual([
      firstCompleted.nativeTurnRef,
    ]);
    const rec2 = record(resumed);
    const secondTurn = turn("00000000-0000-4000-8000-000000000031");
    await resumed.execute({
      type: "turn.start",
      turnId: secondTurn,
      input: [{ type: "text", text: "second" }],
    });
    const secondCompleted = await rec2.completed(secondTurn);
    expect(secondCompleted.outcome).toEqual({ status: "succeeded" });
    const secondSnapshot = await resumed.readSnapshot();
    if (!secondSnapshot.ok) throw new Error(secondSnapshot.error.message);
    expect(secondSnapshot.value.turns.map((item) => item.nativeTurnRef.nativeTurnKey)).toEqual([
      firstCompleted.nativeTurnRef?.nativeTurnKey,
      secondCompleted.nativeTurnRef?.nativeTurnKey,
    ]);
    await resumed.close();

    const cold = await adapter.readSnapshot({ nativeRef, cwd: cli.project });
    if (!cold.ok) throw new Error(cold.error.message);
    expect(cold.value.turns).toHaveLength(2);
    expect(cold.value.turns[0]?.input).toEqual([{ type: "text", text: "first" }]);
    expect(cold.value.turns[1]?.input).toEqual([{ type: "text", text: "second" }]);
  }, 30_000);

  it("rejects Fork, rollback and invalid resume references without creating Sessions", async () => {
    const adapter = createAdapter("simple");
    await expect(
      adapter.open({
        kind: "fork",
        sourceRef: {
          harnessId: "command-code",
          nativeSessionId: "11111111-1111-4111-8111-111111111111",
          formatVersion: 1,
        },
        checkpoint: {
          harnessId: "command-code",
          nativeSessionId: "11111111-1111-4111-8111-111111111111",
          checkpointId: "checkpoint",
          formatVersion: 1,
        },
        cwd: cli.project,
      }),
    ).resolves.toMatchObject({ ok: false, error: { code: "unsupported" } });
    await expect(
      adapter.open({
        kind: "rollbackLastTurn",
        sourceRef: {
          harnessId: "command-code",
          nativeSessionId: "11111111-1111-4111-8111-111111111111",
          formatVersion: 1,
        },
        cwd: cli.project,
      }),
    ).resolves.toMatchObject({ ok: false, error: { code: "unsupported" } });
    await expect(
      adapter.open({
        kind: "resume",
        cwd: cli.project,
        nativeRef: {
          harnessId: "command-code",
          nativeSessionId: "not-a-uuid",
          formatVersion: 1,
        },
      }),
    ).resolves.toMatchObject({ ok: false, error: { code: "invalidRequest" } });
    await expect(
      adapter.open({
        kind: "resume",
        cwd: cli.project,
        nativeRef: {
          harnessId: "command-code",
          nativeSessionId: "22222222-2222-4222-8222-222222222222",
          formatVersion: 1,
        },
      }),
    ).resolves.toMatchObject({ ok: false, error: { code: "sessionNotFound" } });
    await expect(
      adapter.open({
        kind: "resume",
        cwd: cli.project,
        nativeRef: {
          harnessId: "command-code",
          nativeSessionId: "11111111-1111-4111-8111-111111111111",
          formatVersion: 1,
        },
        knownTurnRefs: [
          {
            harnessId: "command-code",
            nativeSessionId: "22222222-2222-4222-8222-222222222222",
            nativeTurnKey: "u:x",
            formatVersion: 1,
          },
        ],
      }),
    ).resolves.toMatchObject({ ok: false, error: { code: "invalidRequest" } });
    await expect(
      adapter.open({
        kind: "resume",
        cwd: cli.project,
        nativeRef: {
          harnessId: "other",
          nativeSessionId: "11111111-1111-4111-8111-111111111111",
          formatVersion: 1,
        },
      }),
    ).resolves.toMatchObject({ ok: false, error: { code: "invalidRequest" } });
  }, 30_000);

  it("exposes installation and install hooks through the plugin factory", async () => {
    const adapter = createHarnessAdapter({
      environment: cli.environment(),
      platform: process.platform,
      managedRemoteHost: false,
      launchCommand: cli.root,
      authSlotsDir: path.join(cli.root, "auth-slots"),
    });
    try {
      expect(typeof adapter.installation).toBe("function");
      expect(typeof adapter.install).toBe("function");
      const check = await adapter.installation!("check");
      expect(check).toMatchObject({
        currentVersion: "1.100.1",
        latestVersion: "Unknown",
        updateAvailable: false,
        canUpdate: false,
        latestVersionKind: "unknown",
        notice: {
          en: expect.stringContaining("command-code update"),
          "zh-CN": expect.stringContaining("command-code update"),
        },
      });
      await expect(adapter.installation!("update")).resolves.toEqual(check);
      const requestLog = await readFile(path.join(cli.root, "invocations.jsonl"), "utf8");
      expect(requestLog).toContain("--version");
    } finally {
      await adapter.close();
    }
  }, 30_000);
});
