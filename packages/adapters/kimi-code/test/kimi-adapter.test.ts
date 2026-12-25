import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { InitializeResponse } from "@agentclientprotocol/sdk";
import {
  harnessCommandCatalogSchema,
  harnessIdSchema,
  harnessInspectionSchema,
  harnessPermissionModeIdSchema,
  harnessThinkingOptionIdSchema,
  nativeSessionRefSchema,
} from "@codexhost/shared-contracts";

import { KimiAdapter, type KimiAcpTransportLike } from "../src/kimi-adapter.js";
import { KimiExecutableError } from "../src/command.js";
import { KimiTransportError } from "../src/acp-transport.js";
import type { SessionEventHandler } from "../src/acp-transport.js";
import { kimiModelRef as encodeKimiModelRef } from "../src/models.js";
import { KIMI_DEFAULT_COMMAND_CATALOG } from "../src/slash-commands.js";

class FakeTransport implements KimiAcpTransportLike {
  sessionId: string | null = "session-fake";
  isClosed = false;
  authReady = true;
  initVersion = 1;
  configOptionsSet: Array<{ configId: string; value: string }> = [];
  currentConfig = { model: "relay", thinking: "medium", mode: "default" };
  openKinds: string[] = [];

  setActivePromptHandler = vi.fn();
  sessionEventHandler: SessionEventHandler | null = null;
  pendingSessionEvents: Parameters<SessionEventHandler>[0][] = [];
  setSessionEventHandler(handler: SessionEventHandler | null) {
    this.sessionEventHandler = handler;
    if (handler) for (const event of this.pendingSessionEvents.splice(0)) handler(event);
  }
  inspect = vi.fn(async () => ({
    initialize: { protocolVersion: this.initVersion } as InitializeResponse,
    authReady: this.authReady,
  }));
  openSession = vi.fn(async (input: { kind: string; sessionId?: string; cwd?: string }) => {
    this.openKinds.push(input.kind);
    this.pendingSessionEvents.push({
      type: "commands.update",
      commands: [
        {
          name: "compact",
          description: "Compact the current session",
          input: { hint: "instructions" },
        },
      ],
    });
    return {
      sessionId:
        input.kind === "fork" ? "session-forked-123" : input.sessionId || "session-created",
      configOptions: this.configOptions(),
    };
  });
  setConfigOption = vi.fn(async (configId: string, value: string) => {
    this.configOptionsSet.push({ configId, value });
    this.currentConfig[configId as keyof typeof this.currentConfig] = value;
    return this.configOptions();
  });
  configOptions() {
    return Object.entries(this.currentConfig).map(([id, currentValue]) => ({
      id,
      currentValue,
      ...(id === "thinking"
        ? {
            options: ["off", "medium", "high"].map((value) => ({ value, name: value })),
          }
        : {}),
    }));
  }
  prompt = vi.fn();
  cancel = vi.fn();
  close = vi.fn(async () => {
    this.isClosed = true;
  });
}

describe("KimiAdapter", () => {
  let tempDir: string;
  let fakeTransport: FakeTransport;

  beforeEach(async () => {
    tempDir = await mkdtemp(path.join(os.tmpdir(), "kimi-adapter-test-"));
    fakeTransport = new FakeTransport();
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  });

  it("exposes harnessId 'kimi-code'", () => {
    const adapter = new KimiAdapter();
    expect(adapter.harnessId).toBe("kimi-code");
  });

  it.each(
    ([undefined, "default"] as const).flatMap((executionPolicy) =>
      ([undefined, "default", "plan", "auto", "yolo"] as const).map((mode) => ({
        executionPolicy,
        mode,
      })),
    ),
  )(
    "preserves ordinary creation with policy $executionPolicy and mode $mode",
    async ({ executionPolicy, mode }) => {
      const adapter = new KimiAdapter(
        { homeDirectory: tempDir },
        { resolveExecutable: () => "kimi", createTransport: () => fakeTransport },
      );
      try {
        const result = await adapter.open({
          kind: "create",
          cwd: tempDir,
          ...(executionPolicy ? { executionPolicy } : {}),
          ...(mode ? { permissionModeId: harnessPermissionModeIdSchema.parse(mode) } : {}),
        });
        expect(result.ok).toBe(true);
        expect(fakeTransport.configOptionsSet).toEqual(
          mode ? [{ configId: "mode", value: mode }] : [],
        );
        if (result.ok)
          expect(result.value.initialState.effectivePermissionModeId).toBe(mode ?? "default");
      } finally {
        await adapter.close();
      }
    },
  );

  it.each([undefined, "yolo"] as const)(
    "confirms native yolo mode for unattended creation with mode %s",
    async (mode) => {
      const adapter = new KimiAdapter(
        { homeDirectory: tempDir },
        { resolveExecutable: () => "kimi", createTransport: () => fakeTransport },
      );
      const result = await adapter.open({
        kind: "create",
        cwd: tempDir,
        executionPolicy: "unattended-full-access",
        ...(mode ? { permissionModeId: harnessPermissionModeIdSchema.parse(mode) } : {}),
      });
      expect(result.ok).toBe(true);
      expect(fakeTransport.configOptionsSet).toEqual([{ configId: "mode", value: "yolo" }]);
      if (result.ok) expect(result.value.initialState.effectivePermissionModeId).toBe("yolo");
      await adapter.close();
    },
  );

  it.each(["default", "plan", "auto"])(
    "rejects conflicting unattended permission mode %s before opening a session",
    async (mode) => {
      const adapter = new KimiAdapter(
        { homeDirectory: tempDir },
        { resolveExecutable: () => "kimi", createTransport: () => fakeTransport },
      );
      const result = await adapter.open({
        kind: "create",
        cwd: tempDir,
        executionPolicy: "unattended-full-access",
        permissionModeId: harnessPermissionModeIdSchema.parse(mode),
      });
      expect(result).toMatchObject({ ok: false, error: { code: "invalidRequest" } });
      expect(fakeTransport.openSession).not.toHaveBeenCalled();
      await adapter.close();
    },
  );

  describe("inspect()", () => {
    it("returns notInstalled when executable cannot be resolved", async () => {
      const adapter = new KimiAdapter(
        {},
        {
          resolveExecutable: () => {
            throw new KimiExecutableError("CLI not found");
          },
        },
      );

      const inspection = await adapter.inspect();
      expect(inspection.status).toBe("notInstalled");
      if (inspection.status === "notInstalled") {
        expect(inspection.error?.code).toBe("notInstalled");
      }
      expect(harnessInspectionSchema.parse(inspection)).toBeDefined();
    });

    it("returns error with authenticationRequired when authReady is false", async () => {
      fakeTransport.authReady = false;
      const adapter = new KimiAdapter(
        { homeDirectory: tempDir },
        {
          resolveExecutable: () => "kimi",
          createTransport: () => fakeTransport,
        },
      );

      const inspection = await adapter.inspect();
      expect(inspection.status).toBe("error");
      if (inspection.status === "error") {
        expect(inspection.error?.code).toBe("authenticationRequired");
      }
      expect(harnessInspectionSchema.parse(inspection)).toBeDefined();
    });

    it("returns unavailable when transport handshake throws", async () => {
      fakeTransport.inspect = vi.fn(async () => {
        throw new KimiTransportError("unavailable", "Connection refused");
      });

      const adapter = new KimiAdapter(
        { homeDirectory: tempDir },
        {
          resolveExecutable: () => "kimi",
          createTransport: () => fakeTransport,
        },
      );

      const inspection = await adapter.inspect();
      expect(inspection.status).toBe("unavailable");
      if (inspection.status === "unavailable") {
        expect(inspection.error?.code).toBe("unavailable");
      }
      expect(harnessInspectionSchema.parse(inspection)).toBeDefined();
    });

    it("returns ready with catalog and capabilities when installed and configured", async () => {
      // Create config.toml
      const configToml = `
default_model = "relay"

[models.relay]
model = "claude-sonnet-5"
provider = "bedrock"
capabilities = ["thinking"]
support_efforts = ["low", "medium", "high"]
default_effort = "high"

[thinking]
enabled = true
effort = "medium"
`;
      await mkdir(path.join(tempDir, ".kimi-code"), { recursive: true });
      await writeFile(path.join(tempDir, ".kimi-code", "config.toml"), configToml, "utf8");

      const adapter = new KimiAdapter(
        { homeDirectory: tempDir },
        {
          resolveExecutable: () => "kimi",
          createTransport: () => fakeTransport,
        },
      );

      const inspection = await adapter.inspect();
      expect(inspection.status).toBe("ready");
      if (inspection.status === "ready") {
        expect(inspection.catalog.models).toHaveLength(1);
        expect(inspection.catalog.defaultThinkingOptionId).toBe("medium");
        expect(inspection.catalog.thinkingOptions.map(({ id }) => id)).toEqual([
          "off",
          "low",
          "medium",
          "high",
        ]);
        expect(inspection.catalog.models[0]?.supportedThinkingOptionIds).toEqual([
          "off",
          "low",
          "medium",
          "high",
        ]);
        expect(fakeTransport.openSession).not.toHaveBeenCalled();
        expect(inspection.capabilities.configuration.selectModel).toBe(true);
        expect(inspection.permissionModes?.defaultModeId).toBe("default");
      }

      const validated = harnessInspectionSchema.parse(inspection);
      expect(validated.status).toBe("ready");

      // Verifies caching behavior
      const second = await adapter.inspect({ refresh: false });
      expect(second).toBe(inspection);
      expect(fakeTransport.inspect).toHaveBeenCalledTimes(1);
    });
  });

  describe("open()", () => {
    it.each(["create", "resume"] as const)(
      "uses native on/off Thinking on %s without sending a guessed default",
      async (kind) => {
        const sessionDir = path.join(tempDir, "sessions", "native-thinking");
        await mkdir(sessionDir, { recursive: true });
        await writeFile(
          path.join(tempDir, "session_index.jsonl"),
          JSON.stringify({ sessionId: "native-thinking", sessionDir }) + "\n",
        );
        await writeFile(
          path.join(sessionDir, "state.json"),
          JSON.stringify({ id: "native-thinking", cwd: tempDir }),
        );
        fakeTransport.configOptions = () => [
          { id: "model", currentValue: "relay" },
          {
            id: "thinking",
            currentValue: "on",
            options: [
              { value: "off", name: "Thinking Off" },
              { value: "on", name: "Thinking On" },
            ],
          },
        ];
        const adapter = new KimiAdapter(
          { environment: { KIMI_CODE_HOME: tempDir } },
          {
            resolveExecutable: () => "kimi",
            createTransport: () => fakeTransport,
          },
        );
        try {
          const result = await adapter.open(
            kind === "create"
              ? { kind, cwd: tempDir }
              : {
                  kind,
                  cwd: tempDir,
                  nativeRef: nativeSessionRefSchema.parse({
                    formatVersion: 1,
                    harnessId: "kimi-code",
                    nativeSessionId: "native-thinking",
                  }),
                },
          );
          expect(result.ok).toBe(true);
          if (!result.ok) throw new Error(result.error.message);
          expect(result.value.initialState).toMatchObject({
            effectiveThinkingOptionId: "on",
            availableThinkingOptions: [
              { id: "off", label: "Off" },
              { id: "on", label: "On" },
            ],
          });
          expect(fakeTransport.setConfigOption).not.toHaveBeenCalled();
        } finally {
          await adapter.close();
        }
      },
    );

    it("rejects a stale Thinking selection using the newly selected Model's options", async () => {
      fakeTransport.setConfigOption = vi.fn(async (configId: string, value: string) => {
        fakeTransport.configOptionsSet.push({ configId, value });
        return [
          { id: "model", currentValue: value },
          { id: "thinking", currentValue: "on", options: [{ value: "on", name: "On" }] },
        ];
      });
      const adapter = new KimiAdapter(
        {},
        { resolveExecutable: () => "kimi", createTransport: () => fakeTransport },
      );
      try {
        expect(
          await adapter.open({
            kind: "create",
            cwd: tempDir,
            model: encodeKimiModelRef("new-model"),
            thinkingOptionId: harnessThinkingOptionIdSchema.parse("medium"),
          }),
        ).toMatchObject({
          ok: false,
          error: {
            code: "invalidRequest",
            message: expect.stringContaining("does not advertise Thinking medium"),
          },
        });
        expect(fakeTransport.configOptionsSet).toEqual([{ configId: "model", value: "new-model" }]);
        expect(fakeTransport.close).toHaveBeenCalled();
      } finally {
        await adapter.close();
      }
    });
    it("forks the latest native checkpoint through ACP", async () => {
      const sessionId = "session-to-fork";
      const sessionDir = path.join(tempDir, ".kimi-code", "sessions", sessionId);
      const mainHomeDir = path.join(sessionDir, "agents", "main");
      await mkdir(mainHomeDir, { recursive: true });
      await writeFile(
        path.join(tempDir, ".kimi-code", "session_index.jsonl"),
        JSON.stringify({ sessionId, sessionDir }) + "\n",
        "utf8",
      );
      await writeFile(
        path.join(sessionDir, "state.json"),
        JSON.stringify({ id: sessionId, version: 2, cwd: tempDir }),
        "utf8",
      );
      await writeFile(
        path.join(mainHomeDir, "wire.jsonl"),
        [
          JSON.stringify({
            type: "turn.prompt",
            turnId: 0,
            input: [{ type: "text", text: "hello" }],
            time: 1,
          }),
          JSON.stringify({ type: "turn.ended", turnId: 0, reason: "completed", time: 2 }),
        ].join("\n") + "\n",
        "utf8",
      );

      const adapter = new KimiAdapter(
        { homeDirectory: tempDir },
        { resolveExecutable: () => "kimi", createTransport: () => fakeTransport },
      );

      const result = await adapter.open({
        kind: "fork",
        sourceRef: {
          formatVersion: 1,
          harnessId: harnessIdSchema.parse("kimi-code"),
          nativeSessionId: sessionId,
        },
        checkpoint: {
          formatVersion: 1,
          harnessId: harnessIdSchema.parse("kimi-code"),
          nativeSessionId: sessionId,
          checkpointId: "turn:0",
        },
        cwd: tempDir,
      });

      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.value.initialState.nativeRef?.nativeSessionId).toBe("session-forked-123");
      }
      expect(fakeTransport.openKinds).toContain("fork");
    });

    it.each(["completed", "pending notification"])(
      "rejects a non-head checkpoint with a %s successor",
      async (successor) => {
        const sessionId = "session-with-two-turns";
        const sessionDir = path.join(tempDir, ".kimi-code", "sessions", sessionId);
        const mainHomeDir = path.join(sessionDir, "agents", "main");
        await mkdir(mainHomeDir, { recursive: true });
        await writeFile(
          path.join(tempDir, ".kimi-code", "session_index.jsonl"),
          JSON.stringify({ sessionId, sessionDir }) + "\n",
          "utf8",
        );
        await writeFile(
          path.join(sessionDir, "state.json"),
          JSON.stringify({ id: sessionId, version: 2, cwd: tempDir }),
          "utf8",
        );
        await writeFile(
          path.join(mainHomeDir, "wire.jsonl"),
          [
            JSON.stringify({
              type: "turn.prompt",
              turnId: 0,
              input: [{ type: "text", text: "first" }],
              time: 1,
            }),
            JSON.stringify({ type: "turn.ended", turnId: 0, reason: "completed", time: 2 }),
            JSON.stringify({
              type: "turn.prompt",
              turnId: 1,
              trigger: successor === "pending notification" ? "notify" : "normal",
              input: [{ type: "text", text: "second" }],
              time: 3,
            }),
            ...(successor === "completed"
              ? [JSON.stringify({ type: "turn.ended", turnId: 1, reason: "completed", time: 4 })]
              : []),
          ].join("\n") + "\n",
          "utf8",
        );

        const adapter = new KimiAdapter(
          { homeDirectory: tempDir },
          { resolveExecutable: () => "kimi", createTransport: () => fakeTransport },
        );

        const result = await adapter.open({
          kind: "fork",
          sourceRef: {
            formatVersion: 1,
            harnessId: harnessIdSchema.parse("kimi-code"),
            nativeSessionId: sessionId,
          },
          checkpoint: {
            formatVersion: 1,
            harnessId: harnessIdSchema.parse("kimi-code"),
            nativeSessionId: sessionId,
            checkpointId: "turn:0",
          },
          cwd: tempDir,
        });

        expect(result).toMatchObject({
          ok: false,
          error: { code: "unsupported" },
        });
        expect(fakeTransport.openKinds).not.toContain("fork");
      },
    );

    it("creates new session and applies options", async () => {
      const adapter = new KimiAdapter(
        { homeDirectory: tempDir },
        {
          resolveExecutable: () => "kimi",
          createTransport: () => fakeTransport,
        },
      );

      const result = await adapter.open({
        kind: "create",
        cwd: tempDir,
        model: encodeKimiModelRef("relay"),
        thinkingOptionId: harnessThinkingOptionIdSchema.parse("high"),
        permissionModeId: harnessPermissionModeIdSchema.parse("yolo"),
      });

      expect(result.ok).toBe(true);
      if (result.ok) {
        const session = result.value;
        expect(session.harnessId).toBe("kimi-code");
        expect(nativeSessionRefSchema.parse(session.initialState.nativeRef)).toEqual({
          formatVersion: 1,
          harnessId: "kimi-code",
          nativeSessionId: "session-created",
          locator: { cwd: tempDir },
        });
        expect(session.initialState.effectiveModel?.id).toBe(encodeKimiModelRef("relay").id);
        expect(session.initialState.effectiveThinkingOptionId).toBe("high");
        expect(session.initialState.effectivePermissionModeId).toBe("yolo");
      }

      expect(fakeTransport.openKinds).toContain("create");
      expect(fakeTransport.configOptionsSet).toEqual(
        expect.arrayContaining([
          { configId: "model", value: "relay" },
          { configId: "thinking", value: "high" },
          { configId: "mode", value: "yolo" },
        ]),
      );
      if (result.ok) {
        const commands = await result.value.commands?.list();
        expect(commands?.ok && commands.value.commands).toEqual([
          {
            id: "compact",
            invocation: "/compact",
            label: "compact",
            argumentMode: "text",
            description: "Compact the current session",
          },
        ]);
      }
    });

    it("resumes existing session when native files exist", async () => {
      const sessionId = "session-to-resume";
      const sessionDir = path.join(tempDir, ".kimi-code", "sessions", sessionId);
      await mkdir(path.join(sessionDir, "agents", "main"), { recursive: true });
      await writeFile(
        path.join(tempDir, ".kimi-code", "session_index.jsonl"),
        JSON.stringify({ sessionId, sessionDir }) + "\n",
      );
      await writeFile(
        path.join(sessionDir, "state.json"),
        JSON.stringify({ id: sessionId, version: 2, cwd: tempDir }),
      );

      const adapter = new KimiAdapter(
        { homeDirectory: tempDir },
        {
          resolveExecutable: () => "kimi",
          createTransport: () => fakeTransport,
        },
      );

      const result = await adapter.open({
        kind: "resume",
        nativeRef: {
          formatVersion: 1,
          harnessId: harnessIdSchema.parse("kimi-code"),
          nativeSessionId: sessionId,
        },
        cwd: tempDir,
        thinkingOptionId: harnessThinkingOptionIdSchema.parse("high"),
        permissionModeId: harnessPermissionModeIdSchema.parse("plan"),
      });

      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(nativeSessionRefSchema.parse(result.value.initialState.nativeRef)).toEqual({
          formatVersion: 1,
          harnessId: harnessIdSchema.parse("kimi-code"),
          nativeSessionId: sessionId,
          locator: { cwd: tempDir },
        });
        expect(result.value.initialState.effectiveThinkingOptionId).toBe("high");
        expect(result.value.initialState.effectivePermissionModeId).toBe("plan");
      }
      expect(fakeTransport.openKinds).toContain("load");
      expect(fakeTransport.configOptionsSet).toEqual(
        expect.arrayContaining([
          { configId: "thinking", value: "high" },
          { configId: "mode", value: "plan" },
        ]),
      );
    });

    it("fails open when native configuration rejects a requested value", async () => {
      fakeTransport.setConfigOption = vi.fn(async () => {
        throw new Error("plan is unavailable");
      });
      const adapter = new KimiAdapter(
        { homeDirectory: tempDir },
        { resolveExecutable: () => "kimi", createTransport: () => fakeTransport },
      );

      const result = await adapter.open({
        kind: "create",
        cwd: tempDir,
        permissionModeId: harnessPermissionModeIdSchema.parse("plan"),
      });

      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error.message).toContain("plan is unavailable");
      expect(fakeTransport.close).toHaveBeenCalled();
    });

    it("returns sessionNotFound when resuming non-existent session", async () => {
      await mkdir(path.join(tempDir, ".kimi-code"), { recursive: true });
      await writeFile(path.join(tempDir, ".kimi-code", "session_index.jsonl"), "");

      const adapter = new KimiAdapter(
        { homeDirectory: tempDir },
        {
          resolveExecutable: () => "kimi",
          createTransport: () => fakeTransport,
        },
      );

      const result = await adapter.open({
        kind: "resume",
        nativeRef: {
          formatVersion: 1,
          harnessId: harnessIdSchema.parse("kimi-code"),
          nativeSessionId: "missing-session",
        },
        cwd: tempDir,
      });

      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error.code).toBe("sessionNotFound");
      }
    });

    it("rejects open when adapter is closed", async () => {
      const adapter = new KimiAdapter();
      await adapter.close();

      const result = await adapter.open({
        kind: "create",
        cwd: tempDir,
      });

      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error.code).toBe("invalidState");
      }
    });

    it("closes all created sessions on adapter.close()", async () => {
      const adapter = new KimiAdapter(
        { homeDirectory: tempDir },
        {
          resolveExecutable: () => "kimi",
          createTransport: () => fakeTransport,
        },
      );

      const result = await adapter.open({
        kind: "create",
        cwd: tempDir,
      });

      expect(result.ok).toBe(true);
      await adapter.close();
      expect(fakeTransport.close).toHaveBeenCalled();
    });
  });

  describe("commandCatalog", () => {
    it("provides default catalog initially and conforms to schema", () => {
      const adapter = new KimiAdapter();
      expect(adapter.commandCatalog).toEqual(KIMI_DEFAULT_COMMAND_CATALOG);
      expect(harnessCommandCatalogSchema.parse(adapter.commandCatalog)).toEqual(
        KIMI_DEFAULT_COMMAND_CATALOG,
      );
    });

    it("dynamically synchronizes commandCatalog upon session creation", async () => {
      const adapter = new KimiAdapter(
        { homeDirectory: tempDir },
        {
          resolveExecutable: () => "kimi",
          createTransport: () => fakeTransport,
        },
      );

      expect(adapter.commandCatalog).toEqual(KIMI_DEFAULT_COMMAND_CATALOG);

      const result = await adapter.open({
        kind: "create",
        cwd: tempDir,
      });

      expect(result.ok).toBe(true);
      expect(adapter.commandCatalog.commands).toHaveLength(1);
      expect(adapter.commandCatalog.commands[0]).toEqual({
        id: "compact",
        invocation: "/compact",
        label: "compact",
        description: "Compact the current session",
        argumentMode: "text",
      });
    });

    it("dynamically updates commandCatalog when session emits commands.update", async () => {
      const adapter = new KimiAdapter(
        { homeDirectory: tempDir },
        {
          resolveExecutable: () => "kimi",
          createTransport: () => fakeTransport,
        },
      );

      const result = await adapter.open({
        kind: "create",
        cwd: tempDir,
      });
      expect(result.ok).toBe(true);
      expect(adapter.commandCatalog.commands).toHaveLength(1);

      // Simulate ACP sending an updated commands notification
      fakeTransport.sessionEventHandler?.({
        type: "commands.update",
        commands: [
          { name: "compact", description: "Compact session", input: { hint: "prompt" } },
          { name: "/clear", description: "Clear context", input: null },
          { name: "export", description: "Export session data", input: { hint: "filename" } },
        ],
      });

      expect(adapter.commandCatalog.commands).toHaveLength(3);
      expect(adapter.commandCatalog.commands.map((c) => c.id)).toEqual([
        "compact",
        "clear",
        "export",
      ]);
      expect(adapter.commandCatalog.commands[1]?.invocation).toBe("/clear");
      expect(adapter.commandCatalog.commands[1]?.argumentMode).toBe("none");
      expect(adapter.commandCatalog.commands[2]?.argumentMode).toBe("text");
    });

    it("resets commandCatalog to default catalog upon adapter.close()", async () => {
      const adapter = new KimiAdapter(
        { homeDirectory: tempDir },
        {
          resolveExecutable: () => "kimi",
          createTransport: () => fakeTransport,
        },
      );

      await adapter.open({
        kind: "create",
        cwd: tempDir,
      });

      expect(adapter.commandCatalog.commands.length).toBeGreaterThan(0);

      await adapter.close();

      expect(adapter.commandCatalog).toEqual(KIMI_DEFAULT_COMMAND_CATALOG);
    });
  });

  it("updates contextWindowTokens after model.select so refreshUsage uses the new model window", async () => {
    const kimiHome = path.join(tempDir, ".kimi");
    const sessionId = "session-ctx-window";
    const sessionDir = path.join(kimiHome, "sessions", sessionId);
    await mkdir(path.join(sessionDir, "agents", "main"), { recursive: true });
    await writeFile(
      path.join(kimiHome, "config.toml"),
      [
        'default_model = "small"',
        "",
        "[models.small]",
        'model = "kimi-small"',
        "max_context_size = 100000",
        "",
        "[models.large]",
        'model = "kimi-large"',
        "max_context_size = 250000",
      ].join("\n"),
    );
    await writeFile(
      path.join(kimiHome, "session_index.jsonl"),
      `${JSON.stringify({ sessionId, sessionDir })}\n`,
    );
    await writeFile(
      path.join(sessionDir, "state.json"),
      JSON.stringify({ id: sessionId, version: 2, cwd: tempDir }),
    );
    await writeFile(
      path.join(sessionDir, "agents", "main", "wire.jsonl"),
      `${JSON.stringify({ type: "token_counting.measured", tokens: 50_000 })}\n`,
    );

    const transport: KimiAcpTransportLike = {
      sessionId,
      isClosed: false,
      setActivePromptHandler: vi.fn(),
      setSessionEventHandler: vi.fn(),
      inspect: vi.fn(),
      prompt: vi.fn(),
      cancel: vi.fn(),
      close: vi.fn(async () => undefined),
      openSession: vi.fn(async () => ({
        sessionId,
        configOptions: [{ id: "model", currentValue: "small" }],
      })),
      setConfigOption: vi.fn(async (_id: string, value: string) => [
        { id: "model", currentValue: value },
      ]),
    };
    const adapter = new KimiAdapter(
      { environment: { KIMI_CODE_HOME: kimiHome } },
      { resolveExecutable: () => "kimi", createTransport: () => transport },
    );
    const opened = await adapter.open({ kind: "create", cwd: tempDir });
    if (!opened.ok) throw new Error(opened.error.message);
    const usageEvents: Array<{ contextWindowTokens?: number; contextUsagePercent?: number }> = [];
    const draining = (async () => {
      for await (const output of opened.value.outputs) {
        if (output.kind === "event" && output.event.type === "session.usage.changed") {
          usageEvents.push(output.event.usage);
        }
      }
    })();
    try {
      expect(
        await opened.value.execute({
          type: "model.select",
          model: encodeKimiModelRef("large"),
        }),
      ).toEqual({ ok: true, value: { completed: true } });
      await opened.value.refreshUsage?.();
      await vi.waitFor(() => expect(usageEvents).toHaveLength(1));
      expect(usageEvents[0]).toMatchObject({
        contextWindowTokens: 250_000,
        contextUsagePercent: 20,
      });
    } finally {
      await adapter.close();
      await draining;
    }
  });
});
