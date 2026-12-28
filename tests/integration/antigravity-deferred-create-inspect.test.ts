import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import type { InitializeResponse } from "@agentclientprotocol/sdk";
import { FakeHarnessAdapter } from "@codexhost/harness-adapter/testing";
import { encodeExternalTransportSelection, type JsonObject } from "@codexhost/protocol-core";
import {
  EXTERNAL_THREAD_PREWARM_PARAM,
  IDLE_RELEASE_SETTINGS_METHOD,
  ROLES_SAVE_METHOD,
  harnessIdSchema,
  harnessModelRefSchema,
  harnessPermissionModeIdSchema,
  harnessThinkingOptionIdSchema,
  hostThreadIdSchema,
  rolesSaveResultSchema,
} from "@codexhost/shared-contracts";
import { describe, expect, it, vi } from "vitest";
import { AntigravityAdapter } from "../../packages/adapters/antigravity/src/antigravity-adapter.js";
import type {
  AntigravityAcpAvailableModel,
  AntigravityAcpConfigOption,
  AntigravityAcpTransportLike,
  AntigravityAcpTransportOptions,
  AntigravityActivePromptHandler,
  AntigravityOpenAcpSessionInput,
  AntigravityPromptInputPart,
  AntigravityPromptResult,
  AntigravitySessionEventHandler,
  AntigravitySessionInteractionHandler,
} from "../../packages/adapters/antigravity/src/acp-types.js";
import {
  createFixture,
  requestId,
  stopFixture,
  turnEvent,
  writeRequest,
} from "../../packages/host-runtime/test/app-server-host-fixture.js";

const model = (id: string) => harnessModelRefSchema.parse({ id });
const thinking = harnessThinkingOptionIdSchema.parse;
const mode = harnessPermissionModeIdSchema.parse;

const ISOLATED_AUTH_SLOTS_DIR = path.join(os.tmpdir(), "codexhost-agy-deferred-no-slots");
const ISOLATED_AUTH_DEPENDENCIES: NonNullable<
  ConstructorParameters<typeof AntigravityAdapter>[0]
>["authDependencies"] = {
  storage: {
    platform: "linux",
    homeDirectory: path.join(os.tmpdir(), "codexhost-agy-deferred-no-auth"),
    isWsl: async () => true,
  },
};

class MockAcpTransport implements AntigravityAcpTransportLike {
  sessionId: string | null = null;
  isClosed = false;
  get skipPermissions() {
    return this.options.skipPermissions === true;
  }
  eventHandler: AntigravitySessionEventHandler | null = null;
  interactionHandler: AntigravitySessionInteractionHandler | null = null;
  config: AntigravityAcpConfigOption[] = [
    {
      id: "model",
      category: "model",
      name: "Model",
      currentValue: "gemini-4-neon",
      options: [
        { value: "gemini-4-neon", name: "Gemini Neon" },
        { value: "gemini-4-carbon", name: "Gemini Carbon" },
      ],
    },
    {
      id: "thought_level",
      name: "Thinking",
      currentValue: "high",
      options: [
        { value: "low", name: "Low" },
        { value: "medium", name: "Medium" },
        { value: "high", name: "High" },
        { value: "xhigh", name: "XHigh" },
      ],
    },
  ];
  availableModels: AntigravityAcpAvailableModel[] = [
    { modelId: "gemini-4-neon-low", name: "Gemini Neon (Low)" },
    { modelId: "gemini-4-neon-medium", name: "Gemini Neon (Medium)" },
    { modelId: "gemini-4-neon-high", name: "Gemini Neon (High)" },
    { modelId: "gemini-4-neon-xhigh", name: "Gemini Neon (XHigh)" },
    { modelId: "gemini-4-carbon-low", name: "Gemini Carbon (Low)" },
    { modelId: "gemini-4-carbon-high", name: "Gemini Carbon (High)" },
  ];
  constructor(readonly options: AntigravityAcpTransportOptions) {}
  initialize = vi.fn(async (): Promise<InitializeResponse> => ({
    protocolVersion: 1,
    agentCapabilities: {},
  }));
  setSessionEventHandler(handler: AntigravitySessionEventHandler | null) {
    this.eventHandler = handler;
  }
  setSessionInteractionHandler(handler: AntigravitySessionInteractionHandler | null) {
    this.interactionHandler = handler;
  }
  openSession = vi.fn(async (input: AntigravityOpenAcpSessionInput) => {
    this.sessionId = input.sessionId ?? randomUUID();
    return {
      opened: {
        sessionId: this.sessionId,
        configOptions: this.config,
        models: {
          currentModelId: this.availableModels[0]!.modelId,
          availableModels: this.availableModels,
        },
        modes: { currentModeId: "default", availableModes: [] },
      },
    };
  });
  setMode = vi.fn(async (_value: string) => {});
  setConfigOption = vi.fn(async (id: string, value: string) => {
    this.config = this.config.map((entry) =>
      entry.id === id ? { ...entry, currentValue: value } : entry,
    );
    return this.config;
  });
  prompt = vi.fn(
    async (
      _parts: readonly AntigravityPromptInputPart[],
      handler: AntigravityActivePromptHandler,
    ): Promise<AntigravityPromptResult> => {
      handler.onEvent({ type: "agent.text", text: "ok" });
      handler.onResponse();
      return { stopReason: "end_turn" };
    },
  );
  steer = vi.fn(async () => ({ stopReason: "end_turn" as const }));
  cancel = vi.fn(async () => {});
  closeSession = vi.fn(async () => {
    this.sessionId = null;
  });
  close = vi.fn(async () => {
    this.isClosed = true;
  });
}

async function createMockAgyCli() {
  const dir = await mkdtemp(path.join(os.tmpdir(), "codexhost-agy-cli-"));
  const logFile = path.join(dir, "calls.log");
  const modeFile = path.join(dir, "mode.txt");
  await writeFile(modeFile, "ready");
  const script = `
const fs = require("node:fs");
fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd() }) + "\\n");
if (process.argv.includes("--version")) {
  process.stdout.write("agy version 1.6.4\\n");
} else if (process.argv.includes("models")) {
  const mode = fs.readFileSync(${JSON.stringify(modeFile)}, "utf8").trim();
  if (mode === "fail") {
    process.stderr.write("temporary catalog failure\\n");
    process.exit(1);
  }
  if (mode === "empty") {
    process.stdout.write("");
    process.exit(0);
  }
  process.stdout.write([
    "gemini-4-neon-low\\tGemini Neon (Low)",
    "gemini-4-neon-medium\\tGemini Neon (Medium)",
    "gemini-4-neon-high\\tGemini Neon (High)",
    "gemini-4-neon-xhigh\\tGemini Neon (XHigh)",
    "gemini-4-carbon-low\\tGemini Carbon (Low)",
    "gemini-4-carbon-high\\tGemini Carbon (High)",
  ].join("\\n") + "\\n");
}
`;
  const jsPath = path.join(dir, "agy.cjs");
  await writeFile(jsPath, script);
  let command: string;
  if (process.platform === "win32") {
    command = path.join(dir, "agy.cmd");
    await writeFile(command, `@node "${jsPath}" %*\r\n`);
  } else {
    command = path.join(dir, "agy");
    await writeFile(command, `#!/usr/bin/env node\n${script}`);
    await chmod(command, 0o755);
  }
  return {
    command,
    async setModelsMode(next: "ready" | "fail" | "empty"): Promise<void> {
      await writeFile(modeFile, next);
    },
    async modelCalls(): Promise<string[]> {
      const content = await readFile(logFile, "utf8").catch(() => "");
      return content
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as { argv: string[]; cwd: string })
        .filter((entry) => entry.argv.includes("models"))
        .map((entry) => entry.cwd);
    },
    async cleanup() {
      await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    },
  };
}

describe("Antigravity deferred create selection inspect (#3292)", () => {
  it("skips agy models on new projectless and project Antigravity Threads with explicit Model and Thinking", async () => {
    const cli = await createMockAgyCli();
    const home = await mkdtemp(path.join(os.tmpdir(), "codexhost-agy-home-"));
    const projectDir = await mkdtemp(path.join(os.tmpdir(), "codexhost-agy-proj-"));
    const transports: MockAcpTransport[] = [];
    const antigravity = new AntigravityAdapter({
      command: cli.command,
      environment: { ...process.env, HOME: home, USERPROFILE: home },
      authSlotsDir: ISOLATED_AUTH_SLOTS_DIR,
      authDependencies: ISOLATED_AUTH_DEPENDENCIES,
      createTransport: (options) => {
        const transport = new MockAcpTransport(options);
        transports.push(transport);
        return transport;
      },
    });
    const fixture = createFixture({
      environment: { ...process.env, HOME: home, USERPROFILE: home },
      additionalAdapters: new Map([["antigravity", antigravity]]),
    });
    const carrier = encodeExternalTransportSelection("antigravity", {
      model: model("gemini-4-neon"),
      thinkingOptionId: thinking("xhigh"),
    });
    try {
      await fixture.ready;
      const startParams: JsonObject[] = [
        { model: carrier, projectlessWorkspace: { prompt: "first no-project chat" } },
        { model: carrier, projectlessWorkspace: { prompt: "second no-project chat" } },
        { model: carrier, cwd: projectDir },
      ];
      for (let i = 0; i < startParams.length; i++) {
        const startId = i * 10 + 1;
        writeRequest(fixture.desktopInput, {
          id: startId,
          method: "thread/start",
          params: startParams[i]!,
        });
        const started = await fixture.collector.waitFor((message) => requestId(message, startId));
        expect(started.error).toBeUndefined();
        const threadId = ((started.result as JsonObject).thread as JsonObject).id as string;

        const turnReqId = i * 10 + 2;
        writeRequest(fixture.desktopInput, {
          id: turnReqId,
          method: "turn/start",
          params: { threadId, model: carrier, input: [{ type: "text", text: `hi ${i}` }] },
        });
        const turnStarted = await fixture.collector.waitFor((message) =>
          requestId(message, turnReqId),
        );
        expect(turnStarted.error).toBeUndefined();
        const turnId = ((turnStarted.result as JsonObject).turn as JsonObject).id as string;
        await fixture.collector.waitFor((message) => turnEvent(message, "turn/completed", turnId));

        expect(transports[i]?.setConfigOption).toHaveBeenCalledWith("model", "gemini-4-neon");
        expect(transports[i]?.setConfigOption).toHaveBeenCalledWith("thought_level", "xhigh");
      }

      expect(transports).toHaveLength(3);
      expect(await cli.modelCalls()).toEqual([]);

      // Switching permission mode after Turn 1 uses the live ACP session without probing agy models.
      const lastThreadId = (
        (fixture.collector.messages.find((message) => requestId(message, 21))?.result as JsonObject)
          .thread as JsonObject
      ).id as string;
      const postTurnPerm = await fixture.host.handleClientRequest(
        "codexhost/thread/permission-mode/select",
        { threadId: lastThreadId, permissionModeId: mode("plan") },
      );
      expect(postTurnPerm).toMatchObject({ result: { effectivePermissionModeId: "plan" } });
      expect(await cli.modelCalls()).toEqual([]);
    } finally {
      await stopFixture(fixture);
      await antigravity.close();
      await cli.cleanup();
      await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      await rm(projectDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  it.each([
    [
      "permissionMode",
      "codexhost/thread/permission-mode/select",
      { permissionModeId: mode("plan") },
      { effectivePermissionModeId: "plan" },
    ],
    [
      "model",
      "codexhost/thread/model/select",
      { model: model("gemini-4-carbon") },
      { effectiveModel: model("gemini-4-carbon") },
    ],
    [
      "thinking",
      "codexhost/thread/thinking/select",
      { thinkingOptionId: thinking("high") },
      { effectiveThinkingOptionId: "high" },
    ],
  ] as const)(
    "queries agy models on demand before a first pre-Turn %s switch without spawning ACP",
    async (_label, rpcMethod, rpcParams, expectedResult) => {
      const cli = await createMockAgyCli();
      const home = await mkdtemp(path.join(os.tmpdir(), "codexhost-agy-preturn-home-"));
      const transports: MockAcpTransport[] = [];
      const antigravity = new AntigravityAdapter({
        command: cli.command,
        environment: { ...process.env, HOME: home, USERPROFILE: home },
        authSlotsDir: ISOLATED_AUTH_SLOTS_DIR,
        authDependencies: ISOLATED_AUTH_DEPENDENCIES,
        createTransport: (options) => {
          const transport = new MockAcpTransport(options);
          transports.push(transport);
          return transport;
        },
      });
      const fixture = createFixture({
        environment: { ...process.env, HOME: home, USERPROFILE: home },
        additionalAdapters: new Map([["antigravity", antigravity]]),
      });
      const carrier = encodeExternalTransportSelection("antigravity", {
        model: model("gemini-4-neon"),
        thinkingOptionId: thinking("xhigh"),
      });
      try {
        await fixture.ready;
        const started = await fixture.host.handleClientRequest("thread/start", {
          model: carrier,
          projectlessWorkspace: { prompt: "configure before first turn" },
        });
        if ("error" in started) throw new Error(started.error.message);
        const threadId = ((started.result as JsonObject).thread as JsonObject).id as string;
        expect(await cli.modelCalls()).toEqual([]);
        expect(transports).toHaveLength(0);

        // First pre-Turn config switch populates the catalog on demand once and stays lazy.
        const firstRes = await fixture.host.handleClientRequest(rpcMethod, {
          threadId,
          ...rpcParams,
        });
        expect(firstRes).toMatchObject({ result: expectedResult });
        expect(await cli.modelCalls()).toHaveLength(1);
        expect(transports).toHaveLength(0);

        // Follow-up pre-Turn switches reuse the cached catalog without spawning ACP or re-running agy models.
        const followPerm = await fixture.host.handleClientRequest(
          "codexhost/thread/permission-mode/select",
          { threadId, permissionModeId: mode("plan") },
        );
        expect(followPerm).toMatchObject({ result: { effectivePermissionModeId: "plan" } });
        const followModel = await fixture.host.handleClientRequest(
          "codexhost/thread/model/select",
          {
            threadId,
            model: model("gemini-4-carbon"),
          },
        );
        expect(followModel).toMatchObject({ result: { effectiveModel: model("gemini-4-carbon") } });
        const followThinking = await fixture.host.handleClientRequest(
          "codexhost/thread/thinking/select",
          { threadId, thinkingOptionId: thinking("high") },
        );
        expect(followThinking).toMatchObject({ result: { effectiveThinkingOptionId: "high" } });
        expect(await cli.modelCalls()).toHaveLength(1);
        expect(transports).toHaveLength(0);

        // Sending Turn 1 opens ACP once with the updated configuration.
        writeRequest(fixture.desktopInput, {
          id: 21,
          method: "turn/start",
          params: {
            threadId,
            model: encodeExternalTransportSelection("antigravity", {
              model: model("gemini-4-carbon"),
              thinkingOptionId: thinking("high"),
              permissionModeId: mode("plan"),
            }),
            input: [{ type: "text", text: "go" }],
          },
        });
        const turnStarted = await fixture.collector.waitFor((message) => requestId(message, 21));
        expect(turnStarted.error).toBeUndefined();
        const turnId = ((turnStarted.result as JsonObject).turn as JsonObject).id as string;
        await fixture.collector.waitFor((message) => turnEvent(message, "turn/completed", turnId));
        expect(transports).toHaveLength(1);
        expect(transports[0]?.setMode).toHaveBeenCalledWith("plan");
        expect(transports[0]?.setConfigOption).toHaveBeenCalledWith("model", "gemini-4-carbon");
        expect(transports[0]?.setConfigOption).toHaveBeenCalledWith("thought_level", "high");
        expect(await cli.modelCalls()).toHaveLength(1);
      } finally {
        await stopFixture(fixture);
        await antigravity.close();
        await cli.cleanup();
        await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      }
    },
  );

  it("keeps create-time inspect for non-deferred Harnesses and for inherited Role Models", async () => {
    const cli = await createMockAgyCli();
    const home = await mkdtemp(path.join(os.tmpdir(), "codexhost-agy-keep-home-"));
    const projectDir = await mkdtemp(path.join(os.tmpdir(), "codexhost-agy-keep-proj-"));
    const antigravity = new AntigravityAdapter({
      command: cli.command,
      environment: { ...process.env, HOME: home, USERPROFILE: home },
      authSlotsDir: ISOLATED_AUTH_SLOTS_DIR,
      authDependencies: ISOLATED_AUTH_DEPENDENCIES,
      createTransport: (options) => new MockAcpTransport(options),
    });
    const claudeLike = new FakeHarnessAdapter(harnessIdSchema.parse("claude-code"));
    Object.assign(claudeLike, {
      normalizeStoredModelRef: (ref: { id: string }) => ref,
    });
    const claudeInspect = vi.spyOn(claudeLike, "inspect");
    const fixture = createFixture({
      environment: { ...process.env, HOME: home, USERPROFILE: home },
      externalAdapters: new Map([["claude-code", claudeLike]]),
      additionalAdapters: new Map([["antigravity", antigravity]]),
    });
    try {
      await fixture.ready;
      // Non-deferred Harness still inspects on create when Thinking is provided.
      const claudeStart = await fixture.host.handleClientRequest("thread/start", {
        model: encodeExternalTransportSelection("claude-code", {
          model: claudeLike.catalog.models[0]!.ref,
          thinkingOptionId: thinking("high"),
        }),
        cwd: projectDir,
      });
      expect("error" in claudeStart).toBe(false);
      expect(claudeInspect).toHaveBeenCalledWith({ cwd: projectDir });

      // Inherited Antigravity Role Model with a legacy effort-suffixed ID still inspects and migrates.
      const savedRole = await fixture.host.handleClientRequest(ROLES_SAVE_METHOD, {
        name: "Antigravity Reviewer",
        description: "Legacy role model",
        harnessId: "antigravity",
        model: "gemini-4-neon-xhigh",
        avatar: "builtin:reviewer-otter",
        accentColor: "sage",
        instructions: "Review carefully.",
      });
      if ("error" in savedRole) throw new Error(savedRole.error.message);
      const role = rolesSaveResultSchema.parse(savedRole.result).role;

      const roleStart = await fixture.host.handleClientRequest("thread/start", {
        roleSlug: role.slug,
        cwd: projectDir,
        historyMode: "paginated",
      });
      if ("error" in roleStart) throw new Error(roleStart.error.message);
      expect(await cli.modelCalls()).toHaveLength(1);
      expect((roleStart.result as JsonObject).model).toBe(
        encodeExternalTransportSelection("antigravity", {
          model: model("gemini-4-neon"),
          thinkingOptionId: thinking("xhigh"),
        }),
      );
    } finally {
      await stopFixture(fixture);
      await antigravity.close();
      await cli.cleanup();
      await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      await rm(projectDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  it("stops pre-Turn config switches on failed or empty deferred inspect without spawning ACP and keeps retryable state", async () => {
    const cli = await createMockAgyCli();
    const home = await mkdtemp(path.join(os.tmpdir(), "codexhost-agy-failprobe-home-"));
    const transports: MockAcpTransport[] = [];
    const antigravity = new AntigravityAdapter({
      command: cli.command,
      environment: { ...process.env, HOME: home, USERPROFILE: home },
      authSlotsDir: ISOLATED_AUTH_SLOTS_DIR,
      authDependencies: ISOLATED_AUTH_DEPENDENCIES,
      createTransport: (options) => {
        const transport = new MockAcpTransport(options);
        transports.push(transport);
        return transport;
      },
    });
    const fixture = createFixture({
      environment: { ...process.env, HOME: home, USERPROFILE: home },
      additionalAdapters: new Map([["antigravity", antigravity]]),
    });
    const carrier = encodeExternalTransportSelection("antigravity", {
      model: model("gemini-4-neon"),
      thinkingOptionId: thinking("xhigh"),
    });
    try {
      await fixture.ready;
      const started = await fixture.host.handleClientRequest("thread/start", {
        model: carrier,
        projectlessWorkspace: { prompt: "failed probe before first turn" },
      });
      if ("error" in started) throw new Error(started.error.message);
      const threadId = ((started.result as JsonObject).thread as JsonObject).id as string;

      // Transient CLI failure rejects pre-Turn config switch without opening ACP and keeps deferred state retryable.
      await cli.setModelsMode("fail");
      const permFail = await fixture.host.handleClientRequest(
        "codexhost/thread/permission-mode/select",
        { threadId, permissionModeId: mode("plan") },
      );
      expect(permFail).toMatchObject({
        error: { code: -32078, message: expect.stringContaining("catalog") },
      });
      expect(transports).toHaveLength(0);
      expect(await cli.modelCalls()).toHaveLength(1);

      // Empty ready catalog also stops model/thinking switches without spawning ACP.
      const inspectSpy = vi.spyOn(antigravity, "inspect").mockResolvedValueOnce({
        status: "ready",
        catalog: { models: [], thinkingOptions: [] },
        capabilities: {
          streaming: true,
          steer: true,
          cancel: true,
          approvals: true,
          questions: true,
          configuration: {
            selectModel: true,
            selectThinkingOption: true,
            selectPermissionMode: true,
          },
          history: {
            resume: true,
            fork: true,
            rollbackLastTurn: true,
          },
        },
      });
      const modelEmpty = await fixture.host.handleClientRequest("codexhost/thread/model/select", {
        threadId,
        model: model("gemini-4-carbon"),
      });
      expect(modelEmpty).toMatchObject({
        error: { code: -32078, message: expect.stringContaining("catalog") },
      });
      expect(transports).toHaveLength(0);
      inspectSpy.mockRestore();

      const thinkingFail = await fixture.host.handleClientRequest(
        "codexhost/thread/thinking/select",
        { threadId, thinkingOptionId: thinking("high") },
      );
      expect(thinkingFail).toMatchObject({
        error: { code: -32078, message: expect.stringContaining("catalog") },
      });
      expect(transports).toHaveLength(0);
      expect(await cli.modelCalls()).toHaveLength(2);

      // Once agy models recovers, retrying the pre-Turn switch succeeds lazily without opening ACP.
      await cli.setModelsMode("ready");
      const permRetry = await fixture.host.handleClientRequest(
        "codexhost/thread/permission-mode/select",
        { threadId, permissionModeId: mode("plan") },
      );
      expect(permRetry).toMatchObject({ result: { effectivePermissionModeId: "plan" } });
      expect(transports).toHaveLength(0);
      expect(await cli.modelCalls()).toHaveLength(3);

      // Even if agy models fails, sending Turn 1 directly on a fresh deferred Thread still opens ACP cleanly.
      await cli.setModelsMode("fail");
      const started2 = await fixture.host.handleClientRequest("thread/start", {
        model: carrier,
        projectlessWorkspace: { prompt: "direct turn despite failed models cli" },
      });
      if ("error" in started2) throw new Error(started2.error.message);
      const threadId2 = ((started2.result as JsonObject).thread as JsonObject).id as string;
      writeRequest(fixture.desktopInput, {
        id: 41,
        method: "turn/start",
        params: { threadId: threadId2, model: carrier, input: [{ type: "text", text: "go" }] },
      });
      const turnStarted = await fixture.collector.waitFor((message) => requestId(message, 41));
      expect(turnStarted.error).toBeUndefined();
      const turnId = ((turnStarted.result as JsonObject).turn as JsonObject).id as string;
      await fixture.collector.waitFor((message) => turnEvent(message, "turn/completed", turnId));
      expect(transports).toHaveLength(1);
      expect(await cli.modelCalls()).toHaveLength(3);
    } finally {
      await stopFixture(fixture);
      await antigravity.close();
      await cli.cleanup();
      await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  it("preserves deferred inspect across idle prewarm draft recycle and rebuild before first Turn", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
    const cli = await createMockAgyCli();
    const home = await mkdtemp(path.join(os.tmpdir(), "codexhost-agy-prewarm-home-"));
    const projectDir = await mkdtemp(path.join(os.tmpdir(), "codexhost-agy-prewarm-proj-"));
    const transports: MockAcpTransport[] = [];
    const antigravity = new AntigravityAdapter({
      command: cli.command,
      environment: { ...process.env, HOME: home, USERPROFILE: home },
      authSlotsDir: ISOLATED_AUTH_SLOTS_DIR,
      authDependencies: ISOLATED_AUTH_DEPENDENCIES,
      createTransport: (options) => {
        const transport = new MockAcpTransport(options);
        transports.push(transport);
        return transport;
      },
    });
    const openSpy = vi.spyOn(antigravity, "open");
    const fixture = createFixture({
      environment: { ...process.env, HOME: home, USERPROFILE: home },
      additionalAdapters: new Map([["antigravity", antigravity]]),
    });
    const carrier = encodeExternalTransportSelection("antigravity", {
      model: model("gemini-4-neon"),
      thinkingOptionId: thinking("xhigh"),
    });
    try {
      await fixture.ready;
      writeRequest(fixture.desktopInput, {
        id: 50,
        method: IDLE_RELEASE_SETTINGS_METHOD,
        params: { enabled: true, timeoutMinutes: 5 },
      });
      expect(
        await fixture.collector.waitFor((message) => requestId(message, 50)),
      ).not.toHaveProperty("error");

      const started = await fixture.host.handleClientRequest("thread/start", {
        model: carrier,
        cwd: projectDir,
        [EXTERNAL_THREAD_PREWARM_PARAM]: true,
      });
      if ("error" in started) throw new Error(started.error.message);
      const threadId = ((started.result as JsonObject).thread as JsonObject).id as string;
      expect(await cli.modelCalls()).toEqual([]);
      expect(transports).toHaveLength(0);
      expect(openSpy).toHaveBeenCalledTimes(1);

      // Advance past the 2-minute unsubmitted prewarm idle timeout so Host recycles and suspends the draft.
      await vi.advanceTimersByTimeAsync(2 * 60_000 + 1_000);
      await vi.waitFor(async () =>
        expect(await fixture.mappingStore.getThread(hostThreadIdSchema.parse(threadId))).toBeNull(),
      );

      // Switching Permission Mode rebuilds the draft Session and still probes agy models instead of opening ACP.
      const permRes = await fixture.host.handleClientRequest(
        "codexhost/thread/permission-mode/select",
        { threadId, permissionModeId: mode("plan") },
      );
      expect(permRes).toMatchObject({ result: { effectivePermissionModeId: "plan" } });
      expect(openSpy).toHaveBeenCalledTimes(2);
      expect(await cli.modelCalls()).toHaveLength(1);
      expect(transports).toHaveLength(0);

      // Submitting Turn 1 opens ACP once with the rebuilt draft's updated configuration.
      writeRequest(fixture.desktopInput, {
        id: 51,
        method: "turn/start",
        params: {
          threadId,
          model: encodeExternalTransportSelection("antigravity", {
            model: model("gemini-4-neon"),
            thinkingOptionId: thinking("xhigh"),
            permissionModeId: mode("plan"),
          }),
          input: [{ type: "text", text: "go" }],
        },
      });
      const turnStarted = await fixture.collector.waitFor((message) => requestId(message, 51));
      expect(turnStarted.error).toBeUndefined();
      const turnId = ((turnStarted.result as JsonObject).turn as JsonObject).id as string;
      await fixture.collector.waitFor((message) => turnEvent(message, "turn/completed", turnId));
      expect(transports).toHaveLength(1);
      expect(transports[0]?.setMode).toHaveBeenCalledWith("plan");
      expect(transports[0]?.setConfigOption).toHaveBeenCalledWith("model", "gemini-4-neon");
      expect(transports[0]?.setConfigOption).toHaveBeenCalledWith("thought_level", "xhigh");
      expect(await cli.modelCalls()).toHaveLength(1);
    } finally {
      vi.useRealTimers();
      await stopFixture(fixture);
      await antigravity.close();
      await cli.cleanup();
      await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      await rm(projectDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });
});
