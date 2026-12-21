import { describe, expect, it, vi } from "vitest";
import type { HarnessOutput } from "@codexhost/harness-adapter";
import {
  harnessInspectionSchema,
  harnessPermissionModeIdSchema,
  harnessThinkingOptionIdSchema,
  hostTurnIdSchema,
  jsonValueSchema,
  nativeCheckpointRefSchema,
  nativeSessionRefSchema,
  nativeTurnRefSchema,
} from "@codexhost/shared-contracts";

import { QoderAdapter } from "../src/qoder-adapter.js";
import {
  QODER_EXPOSE_TOKEN_USAGE,
  QODER_SDK_CUSTOM_BASE_URL_BYOK,
  QODERCN_EXPOSE_TOKEN_USAGE,
  QoderExecutableError,
  qoderEnvironment,
  resolveQoderExecutable,
} from "../src/qoder-command.js";
import { mapQoderException, mapQoderExitCode, mapQoderResultError } from "../src/qoder-errors.js";
import { mapQoderSnapshot } from "../src/qoder-history.js";
import {
  qoderModelRef as encodeQoderModelRef,
  parseQoderModelCatalog,
  qoderAvailableThinkingOptions,
} from "../src/qoder-models.js";
import { QoderSession } from "../src/qoder-sdk-transport.js";
import type {
  QoderModelInfo,
  QoderOptions,
  QoderQuery,
  QoderQueryFactory,
  SDKAssistantMessage,
  SDKMessage,
  SDKPartialAssistantMessage,
  SDKResultMessage,
  SDKUserMessage,
  SessionMessage,
} from "../src/qoder-sdk-types.js";
import { QoderUsageTracker } from "../src/qoder-usage.js";

class FakeQoderQuery implements QoderQuery {
  readonly interrupt = vi.fn(async () => undefined);
  readonly close = vi.fn(async () => {
    this.#closed = true;
    for (const waiter of this.#waiters.splice(0)) {
      waiter({ done: true, value: undefined });
    }
  });
  readonly getAvailableModels = vi.fn(async (): Promise<QoderModelInfo[]> => [
    { value: "default", displayName: "Default", description: "Default Qoder model" },
    { value: "qoder-fast", displayName: "Qoder Fast", description: "Fast Qoder model" },
  ]);
  readonly getContextUsage = vi.fn(async () => ({
    model: this.#nativeModel,
    contextWindow: { usedPercentage: 45 },
    totalTokens: 450,
    maxTokens: 1000,
  }));
  readonly setModel = vi.fn(async () => undefined);
  readonly setPermissionMode = vi.fn(async () => undefined);
  readonly setPlanMode = vi.fn(async () => undefined);
  readonly request = vi.fn(async (request: Record<string, unknown>): Promise<unknown> => {
    if (request.type === "set_model") {
      if (typeof request.model === "string") {
        this.#nativeModel = request.model;
      }
      this.#nativeEffort =
        request.reasoningEffort === "off"
          ? "none"
          : typeof request.reasoningEffort === "string"
            ? request.reasoningEffort
            : null;
      return {};
    }
    if (request.type === "get_settings") {
      return {
        effective: { model: { name: this.#nativeModel } },
        applied: { effort: this.#nativeEffort },
      };
    }
    return {};
  });

  #closed = false;
  #nativeModel = "auto";
  #nativeEffort: string | null = null;
  #messages: SDKMessage[] = [];
  #waiters: Array<(result: IteratorResult<SDKMessage>) => void> = [];

  push(message: SDKMessage): void {
    const waiter = this.#waiters.shift();
    if (waiter) {
      waiter({ done: false, value: message });
    } else {
      this.#messages.push(message);
    }
  }

  [Symbol.asyncIterator](): AsyncIterator<SDKMessage> {
    return {
      next: () => {
        const message = this.#messages.shift();
        if (message) return Promise.resolve({ done: false, value: message });
        if (this.#closed) return Promise.resolve({ done: true, value: undefined });
        return new Promise((resolve) => this.#waiters.push(resolve));
      },
    };
  }
}

class OutputCollector {
  readonly outputs: HarnessOutput[] = [];
  readonly #waiters: Array<(output: HarnessOutput) => void> = [];

  constructor(stream: AsyncIterable<HarnessOutput>) {
    (async () => {
      try {
        for await (const out of stream) {
          this.outputs.push(out);
          const waiter = this.#waiters.shift();
          if (waiter) waiter(out);
        }
      } catch {
        // Stream ended or errored
      }
    })();
  }

  async waitFor(
    predicate: (output: HarnessOutput) => boolean,
    timeoutMs = 2000,
  ): Promise<HarnessOutput> {
    const existing = this.outputs.find(predicate);
    if (existing) return existing;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error("Timeout waiting for output event")),
        timeoutMs,
      );
      const check = (out: HarnessOutput) => {
        if (predicate(out)) {
          clearTimeout(timer);
          resolve(out);
        } else {
          this.#waiters.push(check);
        }
      };
      this.#waiters.push(check);
    });
  }
}

describe("QoderAdapter", () => {
  describe("inspect()", () => {
    it("retries a synchronous discovery failure without waiting for expiry", async () => {
      const resolveExecutable = vi
        .fn()
        .mockImplementationOnce(() => {
          throw new QoderExecutableError("missing");
        })
        .mockReturnValue("qodercli");
      const adapter = new QoderAdapter({ resolveExecutable, getAvailableModels: async () => [] });
      try {
        expect((await adapter.inspect()).status).toBe("notInstalled");
        expect((await adapter.inspect()).status).toBe("ready");
        expect(resolveExecutable).toHaveBeenCalledTimes(2);
      } finally {
        await adapter.close();
      }
    });

    it.each(["global", "cn"] as const)(
      "keeps the %s catalog until explicit refresh, scoped by cwd",
      async (variant) => {
        const now = vi.spyOn(Date, "now").mockReturnValue(0);
        const getAvailableModels = vi.fn(async () => []);
        const adapter = new QoderAdapter({
          variant,
          resolveExecutable: () => "qodercli",
          getAvailableModels,
        });
        try {
          const first = await adapter.inspect({ cwd: "D:/project" });
          expect(first.status).toBe("ready");
          now.mockReturnValue(365 * 24 * 60 * 60 * 1000);
          expect(await adapter.inspect({ cwd: "D:/project" })).toBe(first);
          expect(getAvailableModels).toHaveBeenCalledTimes(1);
          expect((await adapter.inspect({ cwd: "D:/project", refresh: true })).status).toBe(
            "ready",
          );
          expect(getAvailableModels).toHaveBeenCalledTimes(2);
          expect((await adapter.inspect({ cwd: "D:/other" })).status).toBe("ready");
          expect(getAvailableModels).toHaveBeenCalledTimes(3);
        } finally {
          now.mockRestore();
          await adapter.close();
        }
      },
    );

    it.each(["global", "cn"] as const)(
      "does not cache %s model probe failures",
      async (variant) => {
        const queryFactory = vi
          .fn<QoderQueryFactory>()
          .mockImplementationOnce(() => {
            throw new Error("authentication required");
          })
          .mockReturnValue(new FakeQoderQuery());
        const adapter = new QoderAdapter({
          variant,
          resolveExecutable: () => "qodercli",
          queryFactory,
        });
        try {
          expect((await adapter.inspect()).status).toBe("unavailable");
          expect((await adapter.inspect()).status).toBe("ready");
          expect(queryFactory).toHaveBeenCalledTimes(2);
        } finally {
          await adapter.close();
        }
      },
    );

    it("returns notInstalled when executable is not found", async () => {
      const adapter = new QoderAdapter({
        resolveExecutable: () => {
          throw new QoderExecutableError("Qoder CLI is not installed");
        },
      });

      const inspection = await adapter.inspect();
      expect(inspection.status).toBe("notInstalled");
      if (inspection.status === "notInstalled") {
        expect(inspection.error.code).toBe("notInstalled");
      }
    });

    it("returns ready when executable is resolved and caches result", async () => {
      let resolveCalls = 0;
      const adapter = new QoderAdapter({
        resolveExecutable: () => {
          resolveCalls++;
          return "D:/tools/qodercli.exe";
        },
        getAvailableModels: async () => [],
      });

      const inspection1 = await adapter.inspect({ cwd: "D:/project" });
      expect(inspection1.status).toBe("ready");
      if (inspection1.status === "ready") {
        expect(inspection1.catalog.models).toEqual([]);
        expect(inspection1.catalog.defaultModel).toBeUndefined();
        expect(Object.hasOwn(inspection1.catalog, "defaultModel")).toBe(false);
        expect(inspection1.capabilities.configuration.selectModel).toBe(true);
        expect(inspection1.capabilities.configuration.selectPermissionMode).toBe(true);
        expect(inspection1.capabilities.history.rollbackLastTurn).toBe(true);
        expect(inspection1.permissionModes?.modes).toHaveLength(5);
        expect(inspection1.permissionModes?.defaultModeId).toBe("default");
        expect(harnessInspectionSchema.parse(inspection1)).toEqual(inspection1);
        expect(jsonValueSchema.parse(inspection1)).toEqual(inspection1);
      }

      // Second call uses cached inspection
      const inspection2 = await adapter.inspect({ cwd: "D:/project" });
      expect(inspection2.status).toBe("ready");
      expect(resolveCalls).toBe(1);

      // Force refresh bypasses cache
      const inspection3 = await adapter.inspect({ cwd: "D:/project", refresh: true });
      expect(inspection3.status).toBe("ready");
      expect(resolveCalls).toBe(2);
    });

    it("dynamically returns models from queryFactory in inspect()", async () => {
      const fakeQuery = new FakeQoderQuery();
      let capturedOptions: QoderOptions | undefined;
      const adapter = new QoderAdapter({
        resolveExecutable: () => "D:/tools/qodercli.exe",
        queryFactory: (input) => {
          capturedOptions = input.options;
          return fakeQuery;
        },
      });

      const inspection = await adapter.inspect({ cwd: "D:/project" });
      expect(inspection.status).toBe("ready");
      if (inspection.status === "ready") {
        expect(inspection.catalog.models).toHaveLength(2);
        expect(inspection.catalog.defaultModel?.id).toBe(encodeQoderModelRef("default").id);
        expect(harnessInspectionSchema.parse(inspection)).toEqual(inspection);
      }
      expect(capturedOptions?.auth).toEqual({ type: "qodercli" });
      expect(capturedOptions?.env?.[QODER_SDK_CUSTOM_BASE_URL_BYOK]).toBe("1");
    });

    it("uses configured access-token auth for model probing", async () => {
      let capturedOptions: QoderOptions | undefined;
      const adapter = new QoderAdapter({
        environment: { QODER_PERSONAL_ACCESS_TOKEN: "token-123" },
        resolveExecutable: () => "D:/tools/qodercli.exe",
        queryFactory: (input) => {
          capturedOptions = input.options;
          return new FakeQoderQuery();
        },
      });

      await adapter.inspect({ cwd: "D:/project" });

      expect(capturedOptions?.auth).toEqual({
        type: "accessToken",
        accessToken: { envVar: "QODER_PERSONAL_ACCESS_TOKEN" },
      });
    });

    it("closes probeQuery and reports unavailable when getAvailableModels throws", async () => {
      const closeSpy = vi.fn(async () => undefined);
      const throwingQuery = {
        getAvailableModels: vi.fn(async () => {
          throw new Error("CLI connection failed");
        }),
        close: closeSpy,
      } as unknown as QoderQuery;

      const adapter = new QoderAdapter({
        resolveExecutable: () => "D:/tools/qodercli.exe",
        queryFactory: () => throwingQuery,
      });

      const inspection = await adapter.inspect({ cwd: "D:/project" });
      expect(inspection).toMatchObject({
        status: "unavailable",
        error: { message: "CLI connection failed" },
      });
      expect(closeSpy).toHaveBeenCalledOnce();
    });
  });

  describe("open() session lifecycle", () => {
    it("opens session with create and resume, and rejects rollbackLastTurn", async () => {
      const fakeQuery = new FakeQoderQuery();
      const adapter = new QoderAdapter({
        getAvailableModels: async () => [],
        resolveExecutable: () => "D:/tools/qodercli.exe",
        queryFactory: () => fakeQuery,
      });

      // Create session
      const createResult = await adapter.open({
        kind: "create",
        cwd: "D:/project",
      });
      expect(createResult.ok).toBe(true);
      if (!createResult.ok) return;
      const session = createResult.value;
      expect(session.harnessId).toBe("qoder");
      expect(session.capabilities.configuration.selectModel).toBe(true);
      expect(session.capabilities.history.fork).toBe(true);
      expect(session.capabilities.history.rollbackLastTurn).toBe(true);

      // Resume session
      const resumeResult = await adapter.open({
        kind: "resume",
        cwd: "D:/project",
        nativeRef: nativeSessionRefSchema.parse({
          harnessId: "qoder",
          nativeSessionId: "session-12345",
          formatVersion: 1,
        }),
      });
      expect(resumeResult.ok).toBe(true);
      if (resumeResult.ok) {
        expect(resumeResult.value.initialState.nativeRef?.nativeSessionId).toBe("session-12345");
        await resumeResult.value.close();
      }

      // RollbackLastTurn session with 0 turns: invalidRequest
      const rollbackEmpty = await adapter.open({
        kind: "rollbackLastTurn",
        cwd: "D:/project",
        sourceRef: nativeSessionRefSchema.parse({
          harnessId: "qoder",
          nativeSessionId: "source-empty",
          formatVersion: 1,
        }),
      });
      expect(rollbackEmpty.ok).toBe(false);
      if (!rollbackEmpty.ok) {
        expect(rollbackEmpty.error.code).toBe("invalidRequest");
      }

      await session.close();
      await adapter.close();
    });

    it("rolls back last turn: creates empty session for 1 turn and forks previous turn for 2+ turns", async () => {
      const fakeQuery = new FakeQoderQuery();
      const mockForkSession = vi.fn(
        async (_sessionId: string, options?: { upToMessageId?: string }) => ({
          sessionId: `forked-for-${options?.upToMessageId ?? "unknown"}`,
        }),
      );

      const singleTurnMessages: SessionMessage[] = [
        {
          type: "user",
          uuid: "user-msg-1",
          session_id: "sess-1-turn",
          message: { role: "user", content: "hello" },
          parent_tool_use_id: null,
          parent_agent_id: null,
        },
        {
          type: "assistant",
          uuid: "asst-msg-1",
          session_id: "sess-1-turn",
          message: { role: "assistant", content: [{ type: "text", text: "world" }] },
          parent_tool_use_id: null,
          parent_agent_id: null,
        },
      ];

      const twoTurnMessages: SessionMessage[] = [
        ...singleTurnMessages,
        {
          type: "user",
          uuid: "user-msg-2",
          session_id: "sess-2-turn",
          message: { role: "user", content: "how are you?" },
          parent_tool_use_id: null,
          parent_agent_id: null,
        },
        {
          type: "assistant",
          uuid: "asst-msg-2",
          session_id: "sess-2-turn",
          message: { role: "assistant", content: [{ type: "text", text: "great!" }] },
          parent_tool_use_id: null,
          parent_agent_id: null,
        },
      ];

      const adapter = new QoderAdapter({
        getAvailableModels: async () => [],
        resolveExecutable: () => "D:/tools/qodercli.exe",
        queryFactory: () => fakeQuery,
        forkSession: mockForkSession,
        getSessionMessages: vi.fn(async (sessionId: string) => {
          if (sessionId === "sess-1-turn") return singleTurnMessages;
          if (sessionId === "sess-2-turn") return twoTurnMessages;
          return [];
        }),
      });

      // 1. Rollback a 1-turn session -> empty session with 0 turns
      const rollback1Result = await adapter.open({
        kind: "rollbackLastTurn",
        cwd: "D:/project",
        sourceRef: nativeSessionRefSchema.parse({
          harnessId: "qoder",
          nativeSessionId: "sess-1-turn",
          formatVersion: 1,
        }),
      });
      expect(rollback1Result.ok).toBe(true);
      if (rollback1Result.ok) {
        const rolledSession = rollback1Result.value;
        expect(rolledSession.capabilities.history.rollbackLastTurn).toBe(true);
        const snapshot = await rolledSession.readSnapshot();
        expect(snapshot.ok).toBe(true);
        if (snapshot.ok) {
          expect(snapshot.value.turns).toHaveLength(0);
        }
        await rolledSession.close();
      }
      expect(mockForkSession).not.toHaveBeenCalled();

      // 2. Rollback a 2-turn session -> forks up to asst-msg-1 (checkpoint of turn 0)
      const rollback2Result = await adapter.open({
        kind: "rollbackLastTurn",
        cwd: "D:/project",
        sourceRef: nativeSessionRefSchema.parse({
          harnessId: "qoder",
          nativeSessionId: "sess-2-turn",
          formatVersion: 1,
        }),
      });
      expect(rollback2Result.ok).toBe(true);
      if (rollback2Result.ok) {
        const rolledSession = rollback2Result.value;
        expect(mockForkSession).toHaveBeenCalledWith("sess-2-turn", {
          dir: "D:/project",
          upToMessageId: "asst-msg-1",
        });
        expect(rolledSession.initialState.nativeRef?.nativeSessionId).toBe("forked-for-asst-msg-1");
        await rolledSession.close();
      }

      await adapter.close();
    });

    it("forks session with checkpoint, derives session ID, and supports readSnapshot()", async () => {
      const fakeQuery = new FakeQoderQuery();
      const mockForkSession = vi.fn(async () => ({
        sessionId: "derived-session-456",
      }));
      const mockGetSessionInfo = vi.fn(async (sessionId: string) => ({
        sessionId,
        summary: "Source Session",
        cwd: "D:/project",
        lastModified: Date.now(),
      }));
      const mockGetSessionMessages = vi.fn(async (sessionId: string) => [
        {
          type: "user" as const,
          uuid: "user-msg-1",
          session_id: sessionId,
          message: { role: "user", content: "Build a feature" },
          parent_tool_use_id: null,
          parent_agent_id: null,
        },
        {
          type: "assistant" as const,
          uuid: "asst-msg-1",
          session_id: sessionId,
          message: {
            id: "resp-1",
            type: "message",
            role: "assistant",
            stop_reason: "end_turn",
            content: [{ type: "text", text: "Feature built successfully" }],
          },
          parent_tool_use_id: null,
          parent_agent_id: null,
        },
      ]);

      const adapter = new QoderAdapter({
        getAvailableModels: async () => [],
        resolveExecutable: () => "D:/tools/qodercli.exe",
        queryFactory: () => fakeQuery,
        forkSession: mockForkSession,
        getSessionInfo: mockGetSessionInfo,
        getSessionMessages: mockGetSessionMessages,
      });

      const sourceRef = nativeSessionRefSchema.parse({
        harnessId: "qoder",
        nativeSessionId: "source-1",
        formatVersion: 1,
      });
      const checkpoint = nativeCheckpointRefSchema.parse({
        harnessId: "qoder",
        nativeSessionId: "source-1",
        checkpointId: "asst-msg-1",
        formatVersion: 1,
      });

      const forkResult = await adapter.open({
        kind: "fork",
        cwd: "D:/project",
        sourceRef,
        checkpoint,
      });

      expect(forkResult.ok).toBe(true);
      if (!forkResult.ok) return;

      expect(mockForkSession).toHaveBeenCalledWith("source-1", {
        dir: "D:/project",
        upToMessageId: "asst-msg-1",
      });

      const session = forkResult.value;
      expect(session.initialState.nativeRef?.nativeSessionId).toBe("derived-session-456");

      const snapshotResult = await session.readSnapshot();
      expect(snapshotResult.ok).toBe(true);
      if (snapshotResult.ok) {
        expect(snapshotResult.value.turns).toHaveLength(1);
        const turn = snapshotResult.value.turns[0];
        expect(turn).toBeDefined();
        if (!turn) return;
        expect(turn.nativeTurnRef.nativeTurnKey).toBe("user-msg-1");
        expect(turn.checkpoint?.checkpointId).toBe("asst-msg-1");
        expect(turn.input[0]?.text).toBe("Build a feature");
        expect(turn.items).toHaveLength(1);
        const item0 = turn.items[0];
        expect(item0).toBeDefined();
        if (!item0) return;
        expect(item0.item.type).toBe("agentMessage");
        if (item0.item.type === "agentMessage") {
          expect(item0.item.text).toBe("Feature built successfully");
          expect(item0.item.phase).toBe("final_answer");
        }
      }

      // Reject fork across different working directory
      const crossCwdResult = await adapter.open({
        kind: "fork",
        cwd: "D:/other-project",
        sourceRef,
        checkpoint,
      });
      expect(crossCwdResult.ok).toBe(false);
      if (!crossCwdResult.ok) {
        expect(crossCwdResult.error.code).toBe("unsupported");
      }

      // Reject fork with foreign checkpoint
      const foreignCheckpoint = nativeCheckpointRefSchema.parse({
        harnessId: "qoder",
        nativeSessionId: "different-source",
        checkpointId: "asst-msg-1",
        formatVersion: 1,
      });
      const foreignResult = await adapter.open({
        kind: "fork",
        cwd: "D:/project",
        sourceRef,
        checkpoint: foreignCheckpoint,
      });
      expect(foreignResult.ok).toBe(false);
      if (!foreignResult.ok) {
        expect(foreignResult.error.code).toBe("invalidRequest");
      }

      await session.close();
      await adapter.close();
    });
  });

  describe("Multi-turn streaming & query persistence", () => {
    it("drives multiple turns through the same long-lived query instance", async () => {
      const fakeQuery = new FakeQoderQuery();
      let capturedOptions: QoderOptions | undefined;
      const queryFactory: QoderQueryFactory = (input) => {
        capturedOptions = input.options;
        return fakeQuery;
      };

      const adapter = new QoderAdapter({
        getAvailableModels: async () => [],
        resolveExecutable: () => "D:/tools/qodercli.exe",
        queryFactory,
      });

      const openResult = await adapter.open({
        kind: "create",
        cwd: "D:/test-cwd",
      });
      expect(openResult.ok).toBe(true);
      if (!openResult.ok) return;
      const session = openResult.value;
      const collector = new OutputCollector(session.outputs);

      // Turn 1
      const turnId1 = hostTurnIdSchema.parse("turn-1");
      const startRes1 = await session.execute({
        type: "turn.start",
        turnId: turnId1,
        input: [{ type: "text", text: "Hello Qoder" }],
      });
      expect(startRes1.ok).toBe(true);

      fakeQuery.push({
        type: "system",
        subtype: "init",
        session_id: "qoder-session-real",
      } as unknown as SDKMessage);

      fakeQuery.push({
        type: "assistant",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "Hello user!" }],
        },
      } as SDKAssistantMessage);

      fakeQuery.push({
        type: "result",
        subtype: "success",
        total_credits: 1.2,
      } as SDKResultMessage);

      await collector.waitFor(
        (o) =>
          o.kind === "event" && o.event.type === "turn.completed" && o.event.turnId === turnId1,
      );

      // Turn 2 on the SAME session and query!
      const turnId2 = hostTurnIdSchema.parse("turn-2");
      const startRes2 = await session.execute({
        type: "turn.start",
        turnId: turnId2,
        input: [{ type: "text", text: "Tell me more" }],
      });
      expect(startRes2.ok).toBe(true);

      fakeQuery.push({
        type: "assistant",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "Here is more info." }],
        },
      } as SDKAssistantMessage);

      fakeQuery.push({
        type: "result",
        subtype: "success",
        total_credits: 2.5,
      } as SDKResultMessage);

      await collector.waitFor(
        (o) =>
          o.kind === "event" && o.event.type === "turn.completed" && o.event.turnId === turnId2,
      );

      // Verify query was NOT closed between turns
      expect(fakeQuery.close).not.toHaveBeenCalled();
      expect(capturedOptions?.sessionId).toBeDefined();

      await session.close();
      expect(fakeQuery.close).toHaveBeenCalledTimes(1);
    });
  });

  describe("Partial delta deduplication", () => {
    it("deduplicates streamed text deltas when assistant message arrives", async () => {
      const fakeQuery = new FakeQoderQuery();
      const adapter = new QoderAdapter({
        getAvailableModels: async () => [],
        resolveExecutable: () => "D:/tools/qodercli.exe",
        queryFactory: () => fakeQuery,
      });

      const openResult = await adapter.open({ kind: "create", cwd: "D:/workspace" });
      if (!openResult.ok) throw new Error("open failed");
      const session = openResult.value;
      const collector = new OutputCollector(session.outputs);

      const turnId = hostTurnIdSchema.parse("turn-stream");
      await session.execute({
        type: "turn.start",
        turnId,
        input: [{ type: "text", text: "Stream test" }],
      });

      // Emit deltas: "Hello " then "world"
      fakeQuery.push({
        type: "stream_event",
        text_delta: "Hello ",
      } as unknown as SDKMessage);

      fakeQuery.push({
        type: "stream_event",
        text_delta: "world",
      } as unknown as SDKMessage);

      // Now assistant message confirms "Hello world"
      fakeQuery.push({
        type: "assistant",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "Hello world" }],
        },
      } as SDKAssistantMessage);

      fakeQuery.push({
        type: "result",
        subtype: "success",
      } as SDKResultMessage);

      await collector.waitFor((o) => o.kind === "event" && o.event.type === "turn.completed");

      // Verify that deltas were appended and final message did NOT duplicate
      const updates = collector.outputs.filter(
        (o) => o.kind === "event" && o.event.type === "item.updated",
      );
      const appends = updates.map((u) =>
        u.kind === "event" &&
        u.event.type === "item.updated" &&
        u.event.update.type === "text.append"
          ? u.event.update.text
          : undefined,
      );
      expect(appends).toEqual(["Hello ", "world"]);

      const completed = collector.outputs.find(
        (o) => o.kind === "event" && o.event.type === "item.completed",
      );
      expect(completed).toBeDefined();
      if (
        completed?.kind === "event" &&
        completed.event.type === "item.completed" &&
        completed.event.snapshot.item.type === "agentMessage"
      ) {
        expect(completed.event.snapshot.item.text).toBe("Hello world");
      }

      await session.close();
    });
  });

  describe("Cancellation via interrupt()", () => {
    it("invokes query.interrupt() and marks turn cancelled without closing session", async () => {
      const fakeQuery = new FakeQoderQuery();
      const adapter = new QoderAdapter({
        getAvailableModels: async () => [],
        resolveExecutable: () => "D:/tools/qodercli.exe",
        queryFactory: () => fakeQuery,
      });

      const openResult = await adapter.open({ kind: "create", cwd: "D:/workspace" });
      if (!openResult.ok) throw new Error("open failed");
      const session = openResult.value;
      const collector = new OutputCollector(session.outputs);

      const turnId = hostTurnIdSchema.parse("turn-cancel");
      await session.execute({
        type: "turn.start",
        turnId,
        input: [{ type: "text", text: "Long operation" }],
      });

      // Cancel turn
      const cancelResult = await session.execute({
        type: "turn.cancel",
        turnId,
      });
      expect(cancelResult.ok).toBe(true);

      expect(fakeQuery.interrupt).toHaveBeenCalledTimes(1);
      fakeQuery.push({ type: "result", subtype: "success" } as SDKResultMessage);

      await collector.waitFor(
        (o) =>
          o.kind === "event" &&
          o.event.type === "turn.completed" &&
          o.event.outcome.status === "cancelled",
      );

      // Session is still open and can run another turn!
      const turnId2 = hostTurnIdSchema.parse("turn-after-cancel");
      const start2 = await session.execute({
        type: "turn.start",
        turnId: turnId2,
        input: [{ type: "text", text: "Proceed again" }],
      });
      expect(start2.ok).toBe(true);

      fakeQuery.push({
        type: "result",
        subtype: "success",
      } as SDKResultMessage);

      await collector.waitFor(
        (o) =>
          o.kind === "event" && o.event.type === "turn.completed" && o.event.turnId === turnId2,
      );

      await session.close();
    });

    it("completes active streaming message and reasoning items on turn.cancel", async () => {
      const fakeQuery = new FakeQoderQuery();
      const adapter = new QoderAdapter({
        getAvailableModels: async () => [],
        resolveExecutable: () => "D:/tools/qodercli.exe",
        queryFactory: () => fakeQuery,
      });

      const openResult = await adapter.open({ kind: "create", cwd: "D:/workspace" });
      if (!openResult.ok) throw new Error("open failed");
      const session = openResult.value;
      const collector = new OutputCollector(session.outputs);

      const turnId = hostTurnIdSchema.parse("turn-streaming-cancel");
      await session.execute({
        type: "turn.start",
        turnId,
        input: [{ type: "text", text: "Start streaming" }],
      });

      // Stream thinking delta
      fakeQuery.push({
        type: "stream_event",
        thinking_delta: "Thinking in progress...",
      } as unknown as SDKMessage);

      // Stream text delta
      fakeQuery.push({
        type: "stream_event",
        text_delta: "Generating text...",
      } as unknown as SDKMessage);

      await collector.waitFor(
        (o) =>
          o.kind === "event" &&
          o.event.type === "item.updated" &&
          o.event.update.type === "text.append",
      );

      // Cancel turn while streaming items are active
      const cancelResult = await session.execute({
        type: "turn.cancel",
        turnId,
      });
      expect(cancelResult.ok).toBe(true);
      fakeQuery.push({ type: "result", subtype: "success" } as SDKResultMessage);

      const reasoningCompleted = await collector.waitFor(
        (o) =>
          o.kind === "event" &&
          o.event.type === "item.completed" &&
          o.event.snapshot.item.type === "reasoning",
      );
      if (
        reasoningCompleted.kind === "event" &&
        reasoningCompleted.event.type === "item.completed" &&
        reasoningCompleted.event.snapshot.item.type === "reasoning"
      ) {
        expect(reasoningCompleted.event.snapshot.outcome.status).toBe("cancelled");
        expect(reasoningCompleted.event.snapshot.item.text).toBe("Thinking in progress...");
      }

      const messageCompleted = await collector.waitFor(
        (o) =>
          o.kind === "event" &&
          o.event.type === "item.completed" &&
          o.event.snapshot.item.type === "agentMessage",
      );
      if (
        messageCompleted.kind === "event" &&
        messageCompleted.event.type === "item.completed" &&
        messageCompleted.event.snapshot.item.type === "agentMessage"
      ) {
        expect(messageCompleted.event.snapshot.outcome.status).toBe("cancelled");
        expect(messageCompleted.event.snapshot.item.text).toBe("Generating text...");
      }

      await collector.waitFor(
        (o) =>
          o.kind === "event" &&
          o.event.type === "turn.completed" &&
          o.event.outcome.status === "cancelled",
      );

      await session.close();
      await adapter.close();
    });
  });

  describe("Tool approval interaction", () => {
    it("bridges tool approval to HostApprovalInteraction with allow and deny", async () => {
      let canUseToolCb: NonNullable<QoderOptions["canUseTool"]> | undefined;
      const fakeQuery = new FakeQoderQuery();
      const adapter = new QoderAdapter({
        getAvailableModels: async () => [],
        resolveExecutable: () => "D:/tools/qodercli.exe",
        queryFactory: (input) => {
          canUseToolCb = input.options?.canUseTool;
          return fakeQuery;
        },
      });

      const openResult = await adapter.open({ kind: "create", cwd: "D:/workspace" });
      if (!openResult.ok) throw new Error("open failed");
      const session = openResult.value;
      const collector = new OutputCollector(session.outputs);

      const turnId = hostTurnIdSchema.parse("turn-approval");
      await session.execute({
        type: "turn.start",
        turnId,
        input: [{ type: "text", text: "Run command" }],
      });

      if (!canUseToolCb) throw new Error("canUseToolCb not set");

      // Trigger canUseTool from SDK
      const abortController = new AbortController();
      const permPromise = canUseToolCb(
        "Bash",
        { command: "rm -rf /" },
        { signal: abortController.signal, toolUseID: "tool-bash-1" },
      );

      const interactionEvent = await collector.waitFor(
        (o) => o.kind === "interaction" && o.interaction.type === "approval",
      );
      if (interactionEvent.kind !== "interaction") throw new Error("Expected interaction");
      const interactionId = interactionEvent.interaction.interactionId;

      // Respond allowOnce
      const respondRes = await session.execute({
        type: "interaction.respond",
        interactionId,
        response: {
          type: "approval",
          actionId: "allowOnce",
        },
      });
      expect(respondRes.ok).toBe(true);

      const permResult = await permPromise;
      expect(permResult.behavior).toBe("allow");
      expect(permResult.toolUseID).toBe("tool-bash-1");
      if (permResult.behavior === "allow") {
        expect(permResult.updatedInput).toEqual({ command: "rm -rf /" });
      }

      await collector.waitFor(
        (o) =>
          o.kind === "event" &&
          o.event.type === "interaction.closed" &&
          o.event.reason === "responded",
      );

      // Now test deny case
      const denyPromise = canUseToolCb(
        "Bash",
        { command: "dangerous" },
        { signal: abortController.signal, toolUseID: "tool-bash-2" },
      );
      const denyInteractionEvent = await collector.waitFor(
        (o) =>
          o.kind === "interaction" &&
          o.interaction.type === "approval" &&
          o.interaction.interactionId !== interactionId,
      );
      if (denyInteractionEvent.kind !== "interaction") throw new Error("Expected interaction");
      await session.execute({
        type: "interaction.respond",
        interactionId: denyInteractionEvent.interaction.interactionId,
        response: { type: "approval", actionId: "deny" },
      });
      const denyResult = await denyPromise;
      expect(denyResult.behavior).toBe("deny");
      expect(denyResult.toolUseID).toBe("tool-bash-2");

      await session.close();
    });
  });

  describe("AskUserQuestion interaction with full question prompt keying", () => {
    it("bridges AskUserQuestion and formats answers dictionary keyed by full question text", async () => {
      let canUseToolCb: NonNullable<QoderOptions["canUseTool"]> | undefined;
      const fakeQuery = new FakeQoderQuery();
      const adapter = new QoderAdapter({
        getAvailableModels: async () => [],
        resolveExecutable: () => "D:/tools/qodercli.exe",
        queryFactory: (input) => {
          canUseToolCb = input.options?.canUseTool;
          return fakeQuery;
        },
      });

      const openResult = await adapter.open({ kind: "create", cwd: "D:/workspace" });
      if (!openResult.ok) throw new Error("open failed");
      const session = openResult.value;
      const collector = new OutputCollector(session.outputs);

      const turnId = hostTurnIdSchema.parse("turn-question");
      await session.execute({
        type: "turn.start",
        turnId,
        input: [{ type: "text", text: "Help me choose" }],
      });

      const questionPrompt = "Which environment would you like to deploy to?";
      const abortController = new AbortController();

      if (!canUseToolCb) throw new Error("canUseToolCb not set");

      const questionPromise = canUseToolCb(
        "AskUserQuestion",
        {
          questions: [
            {
              question: questionPrompt,
              options: ["Production", "Staging"],
              multiSelect: false,
            },
          ],
        },
        { signal: abortController.signal, toolUseID: "tool-question-1" },
      );

      const interactionEvent = await collector.waitFor(
        (o) => o.kind === "interaction" && o.interaction.type === "question",
      );
      if (
        interactionEvent.kind !== "interaction" ||
        interactionEvent.interaction.type !== "question"
      ) {
        throw new Error("Expected question interaction");
      }
      const interaction = interactionEvent.interaction;
      expect(interaction.questions[0]?.prompt).toBe(questionPrompt);

      // Respond with selected answer
      const respondRes = await session.execute({
        type: "interaction.respond",
        interactionId: interaction.interactionId,
        response: {
          type: "question",
          answers: {
            [questionPrompt]: ["Production"],
          },
        },
      });
      expect(respondRes.ok).toBe(true);

      const result = await questionPromise;
      expect(result.behavior).toBe("allow");
      expect(result.toolUseID).toBe("tool-question-1");
      if (result.behavior === "allow") {
        expect(result.updatedInput?.answers).toEqual({
          [questionPrompt]: "Production",
        });
        // Crucial: original questions property must be preserved!
        expect(result.updatedInput?.questions).toBeDefined();
      }

      // Now test cancelled question
      const cancelPromise = canUseToolCb(
        "AskUserQuestion",
        { questions: [{ question: "Cancel me?" }] },
        { signal: abortController.signal, toolUseID: "tool-question-2" },
      );
      const cancelInteractionEvent = await collector.waitFor(
        (o) =>
          o.kind === "interaction" &&
          o.interaction.type === "question" &&
          o.interaction.interactionId !== interaction.interactionId,
      );
      if (cancelInteractionEvent.kind !== "interaction") throw new Error("Expected interaction");
      await session.execute({
        type: "interaction.respond",
        interactionId: cancelInteractionEvent.interaction.interactionId,
        response: { type: "question", cancelled: true, answers: {} },
      });
      const cancelResult = await cancelPromise;
      expect(cancelResult.behavior).toBe("deny");
      expect(cancelResult.toolUseID).toBe("tool-question-2");

      await session.close();
    });
  });

  describe("Error classification", () => {
    it("maps result error_code correctly", () => {
      const authErr = mapQoderResultError({
        type: "result",
        subtype: "error_during_execution",
        error_code: 105,
      } as unknown as SDKResultMessage);
      expect(authErr.code).toBe("authenticationRequired");
      expect(authErr.retryable).toBe(false);

      const unsuppErr = mapQoderResultError({
        type: "result",
        subtype: "error_during_execution",
        error_code: 430,
        errors: ["Feature not available"],
      } as unknown as SDKResultMessage);
      expect(unsuppErr.code).toBe("unsupported");

      const retryableErr = mapQoderResultError({
        type: "result",
        subtype: "error_during_execution",
        error_code: 500,
      } as unknown as SDKResultMessage);
      expect(retryableErr.code).toBe("nativeFailure");
      expect(retryableErr.retryable).toBe(true);

      const limitErr = mapQoderResultError({
        type: "result",
        subtype: "error_during_execution",
        error_code: 47902,
      } as unknown as SDKResultMessage);
      expect(limitErr.code).toBe("invalidState");
    });

    it("maps CLI exit codes correctly", () => {
      expect(mapQoderExitCode(41).code).toBe("authenticationRequired");
      expect(mapQoderExitCode(42).code).toBe("invalidRequest");
      expect(mapQoderExitCode(44).code).toBe("nativeFailure");
      expect(mapQoderExitCode(52).code).toBe("nativeFailure");
      expect(mapQoderExitCode(53).code).toBe("invalidState");
    });

    it("maps SDK exceptions correctly", () => {
      expect(mapQoderException(new Error("Login required: missing auth token")).code).toBe(
        "authenticationRequired",
      );
      expect(mapQoderException(new Error("Session not found with id 123")).code).toBe(
        "sessionNotFound",
      );
      expect(mapQoderException(new Error("Unsupported method call")).code).toBe("unsupported");
      expect(mapQoderException(new Error("Protocol mismatch version")).code).toBe("protocolError");
    });
  });

  describe("Usage credit snapshot mapping", () => {
    it("retains latest total_credits snapshot without accumulating across turns", () => {
      const tracker = new QoderUsageTracker();

      tracker.observeResult({
        type: "result",
        subtype: "success",
        total_credits: 5.5,
        usage: { input_tokens: 100, output_tokens: 50 },
      } as unknown as SDKResultMessage);

      const snap1 = tracker.snapshot();
      expect(snap1?.totalCredits).toBe(5.5);
      expect(snap1?.inputTokens).toBe(100);

      // Turn 2 result comes in with cumulative credits of 8.2
      tracker.observeResult({
        type: "result",
        subtype: "success",
        total_credits: 8.2,
        usage: { input_tokens: 120, output_tokens: 60 },
      } as unknown as SDKResultMessage);

      const snap2 = tracker.snapshot();
      // Must NOT be 13.7! Must be latest snapshot 8.2!
      expect(snap2?.totalCredits).toBe(8.2);
      expect(snap2?.inputTokens).toBe(120);
    });
  });

  describe("Executable discovery", () => {
    it("does not replace an explicit missing command with the fallback", () => {
      expect(() =>
        resolveQoderExecutable(
          { command: "/missing/qodercli", environment: { PATH: "/bin" }, platform: "linux" },
          { isExecutable: (candidate) => candidate === "/bin/qoder" },
        ),
      ).toThrow(QoderExecutableError);
    });

    it("resolves the Windows npm shim to Qoder's JavaScript entrypoint", () => {
      const shim = String.raw`C:\npm\qodercli.cmd`;
      const entrypoint = String.raw`C:\npm\node_modules\@qoder-ai\qodercli\bundle\qodercli.js`;

      expect(
        resolveQoderExecutable(
          { command: shim, environment: {}, platform: "win32" },
          { isExecutable: (candidate) => candidate === entrypoint },
        ),
      ).toBe(entrypoint);
    });
  });

  describe("Model catalog", () => {
    it("shows native credit rates without changing model selection", () => {
      const catalog = parseQoderModelCatalog([
        { value: "auto", displayName: "Auto", priceFactor: 0.3 },
        { value: "jmodel", displayName: "Step-5", priceFactor: 0.18, originalPriceFactor: 0.3 },
        { value: "mmodel_latest", displayName: "MiniMax-M4", isFree: true, priceFactor: 0 },
        { value: "zero", displayName: "Zero rate", priceFactor: 0 },
        { value: "unpriced", displayName: "Unpriced", originalPriceFactor: 1 },
        { value: "already-labeled", displayName: "Model · 2x", priceFactor: 2 },
      ]);
      expect(catalog.models.map(({ ref, label }) => [ref.id, label])).toEqual([
        ["auto", "Auto · 0.3x"],
        ["jmodel", "Step-5 · 0.18x"],
        ["mmodel_latest", "MiniMax-M4 · Free"],
        ["zero", "Zero rate · Free"],
        ["unpriced", "Unpriced"],
        ["already-labeled", "Model · 2x"],
      ]);
      expect(catalog.defaultModel?.id).toBe(encodeQoderModelRef("auto").id);
      expect(catalog.thinkingOptions).toEqual([]);
    });

    it("preserves the native model list and order without extending the shared catalog", () => {
      const catalog = parseQoderModelCatalog([
        {
          value: "qoder-default",
          displayName: "Default model",
          source: "system",
          isEnabled: false,
        },
        {
          value: "qoder-new",
          displayName: "New model",
          source: "system",
          isNew: true,
          isDefault: true,
          isEnabled: true,
        },
        {
          value: "qoder-custom/provider-model",
          displayName: "Custom model",
          source: "custom",
          tags: ["custom-provider"],
          isEnabled: true,
        },
      ]);

      expect(catalog.models).toEqual([
        { ref: encodeQoderModelRef("qoder-default"), label: "Default model" },
        { ref: encodeQoderModelRef("qoder-new"), label: "New model" },
        { ref: encodeQoderModelRef("qoder-custom/provider-model"), label: "Custom model" },
      ]);
      expect(catalog.defaultModel).toEqual(encodeQoderModelRef("qoder-new"));
    });

    it("does not discard the native default or thinking options based on isEnabled", () => {
      const catalog = parseQoderModelCatalog([
        { value: "native-default", isEnabled: false, isDefault: true, efforts: ["high"] },
        { value: "another-model", isEnabled: true },
      ]);
      expect(catalog.models).toHaveLength(2);
      expect(catalog.defaultModel).toEqual(encodeQoderModelRef("native-default"));
      expect(catalog.thinkingOptions).toEqual([{ id: "high", label: "High" }]);
    });

    it("returns empty catalog when dynamic models are unavailable or empty", () => {
      const catalogEmpty = parseQoderModelCatalog([]);
      expect(catalogEmpty.models).toEqual([]);
      expect(catalogEmpty.defaultModel).toBeUndefined();
      expect(Object.hasOwn(catalogEmpty, "defaultModel")).toBe(false);

      const catalogUndefined = parseQoderModelCatalog(undefined);
      expect(catalogUndefined.models).toEqual([]);
      expect(catalogUndefined.defaultModel).toBeUndefined();
      expect(Object.hasOwn(catalogUndefined, "defaultModel")).toBe(false);
    });

    it("parses thinking options and supported effort IDs for reasoning models", () => {
      const catalog = parseQoderModelCatalog([
        {
          value: "claude-3-7-sonnet",
          displayName: "Claude 3.7 Sonnet",
          isReasoning: true,
          efforts: ["low", "medium", "high", "max"],
          defaultEffort: "high",
          supportsDisabled: true,
        },
        {
          value: "deepseek-r1",
          displayName: "DeepSeek R1",
          thinking_config: {
            enabled: {
              efforts: {
                low: {},
                medium: { is_default: true },
              },
            },
            disabled: {},
          },
        },
        {
          value: "gpt-4o",
          displayName: "GPT-4o",
        },
      ]);

      expect(catalog.models.length).toBe(3);
      expect(catalog.thinkingOptions).toEqual([
        { id: "off", label: "Off" },
        { id: "low", label: "Low" },
        { id: "medium", label: "Medium" },
        { id: "high", label: "High" },
        { id: "max", label: "Max" },
      ]);
      expect(catalog.defaultThinkingOptionId).toBeUndefined();

      const claude = catalog.models.find((m) => m.ref.id === "claude-3-7-sonnet");
      expect(claude?.supportedThinkingOptionIds).toEqual(["high", "off", "low", "medium", "max"]);

      const r1 = catalog.models.find((m) => m.ref.id === "deepseek-r1");
      expect(r1?.supportedThinkingOptionIds).toEqual(["medium", "off", "low"]);

      const gpt4o = catalog.models.find((m) => m.ref.id === "gpt-4o");
      expect(gpt4o?.supportedThinkingOptionIds).toBeUndefined();

      const reasoningWithoutEfforts = parseQoderModelCatalog([
        { value: "reasoning-unknown", isReasoning: true },
      ]).models[0];
      expect(reasoningWithoutEfforts?.supportedThinkingOptionIds).toBeUndefined();

      expect(qoderAvailableThinkingOptions(catalog, claude?.ref)).toHaveLength(5);
      expect(qoderAvailableThinkingOptions(catalog, gpt4o?.ref)).toBeUndefined();
    });
  });

  describe("Session configuration forwarding", () => {
    it("forwards environment, model, permissionMode, and resume options to SDK", async () => {
      let capturedOptions: QoderOptions | undefined;
      const fakeQuery = new FakeQoderQuery();
      const adapter = new QoderAdapter({
        getAvailableModels: async () => [],
        resolveExecutable: () => "D:/tools/qodercli.exe",
        queryFactory: (input) => {
          capturedOptions = input.options;
          return fakeQuery;
        },
      });

      const yoloMode = harnessPermissionModeIdSchema.parse("yolo");
      const modelRef = encodeQoderModelRef("ultimate");

      // Test create with environment, model, permissionMode
      const createRes = await adapter.open({
        kind: "create",
        cwd: "D:/workspace",
        environment: {
          CUSTOM_VAR: "custom_value",
          QODER_PERSONAL_ACCESS_TOKEN: "token-123",
        },
        model: modelRef,
        permissionModeId: yoloMode,
      });

      expect(createRes.ok).toBe(true);
      if (!createRes.ok) return;

      expect(capturedOptions?.env).toEqual({
        CUSTOM_VAR: "custom_value",
        QODER_PERSONAL_ACCESS_TOKEN: "token-123",
        [QODER_SDK_CUSTOM_BASE_URL_BYOK]: "1",
        [QODER_EXPOSE_TOKEN_USAGE]: "1",
      });
      expect(capturedOptions?.model).toBe("ultimate");
      expect(capturedOptions?.permissionMode).toBe("yolo");
      expect(capturedOptions?.allowDangerouslySkipPermissions).toBe(true);
      await createRes.value.close();

      // Test resume forwards resume sessionId
      const resumeRes = await adapter.open({
        kind: "resume",
        cwd: "D:/workspace",
        nativeRef: nativeSessionRefSchema.parse({
          harnessId: "qoder",
          nativeSessionId: "session-resume-abc",
          formatVersion: 1,
        }),
      });

      expect(resumeRes.ok).toBe(true);
      if (!resumeRes.ok) return;
      expect(capturedOptions?.resume).toBe("session-resume-abc");
      expect(capturedOptions?.sessionId).toBeUndefined();
      await resumeRes.value.close();
      await adapter.close();
    });

    it("forwards thinkingOptionId to SDK extraArgs and session state", async () => {
      let capturedOptions: QoderOptions | undefined;
      const fakeQuery = new FakeQoderQuery();
      fakeQuery.getAvailableModels.mockResolvedValueOnce([
        {
          value: "qoder-reasoning",
          displayName: "Qoder Reasoning",
          description: "Reasoning model",
          isReasoning: true,
          efforts: ["low", "medium", "high"],
          defaultEffort: "medium",
        },
      ]);
      const adapter = new QoderAdapter({
        resolveExecutable: () => "D:/tools/qodercli.exe",
        queryFactory: (input) => {
          capturedOptions = input.options;
          return fakeQuery;
        },
        getAvailableModels: fakeQuery.getAvailableModels,
      });

      const inspection = await adapter.inspect({ cwd: "D:/project" });
      expect(inspection.status).toBe("ready");
      if (inspection.status !== "ready") return;
      expect(inspection.capabilities.configuration.selectThinkingOption).toBe(true);
      expect(inspection.catalog.thinkingOptions).toHaveLength(3);

      const opened = await adapter.open({
        kind: "create",
        cwd: "D:/project",
        model: encodeQoderModelRef("qoder-reasoning"),
        thinkingOptionId: harnessThinkingOptionIdSchema.parse("high"),
      });

      expect(opened.ok).toBe(true);
      if (!opened.ok) return;

      expect(capturedOptions?.extraArgs).toEqual({ "reasoning-effort": "high" });
      expect(opened.value.initialState.effectiveThinkingOptionId).toBe("high");
      expect(opened.value.initialState.availableThinkingOptions).toEqual([
        { id: "low", label: "Low" },
        { id: "medium", label: "Medium" },
        { id: "high", label: "High" },
      ]);
      expect(opened.value.capabilities.configuration.selectThinkingOption).toBe(true);

      await fakeQuery.request({
        type: "set_model",
        model: "qoder-reasoning",
        reasoningEffort: "high",
      });
      const selectResult = await opened.value.execute({
        type: "thinking.select",
        thinkingOptionId: harnessThinkingOptionIdSchema.parse("low"),
      });
      expect(selectResult.ok).toBe(true);
      expect(fakeQuery.request).toHaveBeenCalledWith({
        type: "set_model",
        model: "qoder-reasoning",
        reasoningEffort: "low",
      });

      await opened.value.close();
      await adapter.close();
    });

    it("uses the selected Model's native Thinking default on open and Model changes", async () => {
      const fakeQuery = new FakeQoderQuery();
      let capturedOptions: QoderOptions | undefined;
      fakeQuery.getAvailableModels.mockResolvedValueOnce([
        {
          value: "reasoning-model",
          displayName: "Reasoning Model",
          description: "Reasoning model",
          isReasoning: true,
          efforts: ["medium", "high"],
          defaultEffort: "high",
        },
        {
          value: "another-reasoning-model",
          displayName: "Another Reasoning Model",
          description: "",
          efforts: ["medium", "high", "max"],
          defaultEffort: "max",
        },
        {
          value: "standard-model",
          displayName: "Standard Model",
          description: "Standard model",
        },
      ]);
      const adapter = new QoderAdapter({
        resolveExecutable: () => "D:/tools/qodercli.exe",
        queryFactory: ({ options }) => {
          capturedOptions = options;
          return fakeQuery;
        },
        getAvailableModels: fakeQuery.getAvailableModels,
      });

      await adapter.inspect({ cwd: "D:/project" });

      const opened = await adapter.open({
        kind: "create",
        cwd: "D:/project",
        model: encodeQoderModelRef("another-reasoning-model"),
      });
      expect(opened.ok).toBe(true);
      if (!opened.ok) return;

      expect(opened.value.initialState.effectiveThinkingOptionId).toBe("max");
      expect(capturedOptions?.extraArgs).toEqual({ "reasoning-effort": "max" });

      const selectStandard = await opened.value.execute({
        type: "model.select",
        model: encodeQoderModelRef("standard-model"),
      });
      expect(selectStandard.ok).toBe(true);
      expect(fakeQuery.request).toHaveBeenCalledWith({
        type: "set_model",
        model: "standard-model",
      });

      const selectReasoning = await opened.value.execute({
        type: "model.select",
        model: encodeQoderModelRef("reasoning-model"),
      });
      expect(selectReasoning.ok).toBe(true);
      expect(fakeQuery.request).toHaveBeenCalledWith({
        type: "set_model",
        model: "reasoning-model",
        reasoningEffort: "high",
      });

      const switchBack = await opened.value.execute({
        type: "model.select",
        model: encodeQoderModelRef("another-reasoning-model"),
      });
      expect(switchBack.ok).toBe(true);
      expect(fakeQuery.request).toHaveBeenCalledWith({
        type: "set_model",
        model: "another-reasoning-model",
        reasoningEffort: "max",
      });

      const chooseEffort = await opened.value.execute({
        type: "thinking.select",
        thinkingOptionId: harnessThinkingOptionIdSchema.parse("medium"),
      });
      expect(chooseEffort.ok).toBe(true);
      const switchKeepingEffort = await opened.value.execute({
        type: "model.select",
        model: encodeQoderModelRef("reasoning-model"),
      });
      expect(switchKeepingEffort.ok).toBe(true);
      expect(fakeQuery.request).toHaveBeenCalledWith({
        type: "set_model",
        model: "reasoning-model",
        reasoningEffort: "medium",
      });

      await opened.value.close();
      await adapter.close();
    });

    it("restores the previous native Model when readback disagrees", async () => {
      const fakeQuery = new FakeQoderQuery();
      fakeQuery.getAvailableModels.mockResolvedValueOnce([
        { value: "first-model", displayName: "First Model", description: "" },
        { value: "second-model", displayName: "Second Model", description: "" },
      ]);
      const adapter = new QoderAdapter({
        resolveExecutable: () => "D:/tools/qodercli.exe",
        queryFactory: () => fakeQuery,
        getAvailableModels: fakeQuery.getAvailableModels,
      });
      await adapter.inspect({ cwd: "D:/project" });
      const opened = await adapter.open({
        kind: "create",
        cwd: "D:/project",
        model: encodeQoderModelRef("first-model"),
      });
      expect(opened.ok).toBe(true);
      if (!opened.ok) return;
      const collector = new OutputCollector(opened.value.outputs);

      fakeQuery.request.mockImplementation(async (request: Record<string, unknown>) => {
        if (request.type === "get_settings") {
          return {
            effective: { model: { name: "first-model" } },
            applied: { effort: null },
          };
        }
        return {};
      });
      const result = await opened.value.execute({
        type: "model.select",
        model: encodeQoderModelRef("second-model"),
      });

      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error.message).toContain("did not confirm the requested model selection");
      }
      await collector.waitFor(
        (output) =>
          output.kind === "event" &&
          output.event.type === "session.state.changed" &&
          output.event.state.effectiveModel?.id === "first-model",
      );
      expect(
        await opened.value.execute({
          type: "model.select",
          model: encodeQoderModelRef("first-model"),
        }),
      ).toMatchObject({ ok: true });
      expect(fakeQuery.request).toHaveBeenCalledWith({ type: "set_model", model: "first-model" });
      await opened.value.close();
      await adapter.close();
    });

    it.each(["model", "thinking"] as const)(
      "restores native settings after %s readback fails and keeps the user's High preference",
      async (selection) => {
        const fakeQuery = new FakeQoderQuery();
        fakeQuery.getAvailableModels.mockResolvedValueOnce([
          {
            value: "reasoning-model",
            displayName: "Reasoning Model",
            description: "",
            efforts: ["low", "high"],
          },
          {
            value: "another-model",
            displayName: "Another Model",
            description: "",
            efforts: ["low", "high"],
            defaultEffort: "low",
          },
        ]);
        const adapter = new QoderAdapter({
          resolveExecutable: () => "D:/tools/qodercli.exe",
          queryFactory: () => fakeQuery,
          getAvailableModels: fakeQuery.getAvailableModels,
        });
        await adapter.inspect({ cwd: "D:/project" });
        const opened = await adapter.open({
          kind: "create",
          cwd: "D:/project",
          model: encodeQoderModelRef("reasoning-model"),
          thinkingOptionId: harnessThinkingOptionIdSchema.parse("high"),
        });
        expect(opened.ok).toBe(true);
        if (!opened.ok) return;
        const collector = new OutputCollector(opened.value.outputs);
        let model = "reasoning-model";
        let effort = "high";
        let failReadback = false;
        let injectFailure = true;
        fakeQuery.request.mockImplementation(async (request: Record<string, unknown>) => {
          if (request.type === "set_model") {
            model = String(request.model);
            effort = String(request.reasoningEffort);
            if (injectFailure) {
              failReadback = true;
              injectFailure = false;
            }
          }
          if (request.type === "get_settings") {
            if (failReadback) {
              failReadback = false;
              throw new Error("native settings unavailable");
            }
            return { effective: { model: { name: model } }, applied: { effort } };
          }
          return {};
        });

        const result =
          selection === "model"
            ? await opened.value.execute({
                type: "model.select",
                model: encodeQoderModelRef("another-model"),
              })
            : await opened.value.execute({
                type: "thinking.select",
                thinkingOptionId: harnessThinkingOptionIdSchema.parse("low"),
              });

        expect(result).toMatchObject({ ok: false });
        await collector.waitFor(
          (output) =>
            output.kind === "event" &&
            output.event.type === "session.state.changed" &&
            output.event.state.effectiveModel?.id === "reasoning-model" &&
            output.event.state.effectiveThinkingOptionId === "high",
        );
        expect({ model, effort }).toEqual({ model: "reasoning-model", effort: "high" });
        expect(
          await opened.value.execute({
            type: "model.select",
            model: encodeQoderModelRef("another-model"),
          }),
        ).toMatchObject({ ok: true });
        expect({ model, effort }).toEqual({ model: "another-model", effort: "high" });
        await opened.value.close();
        await adapter.close();
      },
    );

    it.each(["model", "thinking"] as const)(
      "closes the session when %s changes cannot be restored and confirmed",
      async (selection) => {
        const fakeQuery = new FakeQoderQuery();
        const adapter = new QoderAdapter({
          resolveExecutable: () => "D:/tools/qodercli.exe",
          queryFactory: () => fakeQuery,
          getAvailableModels: fakeQuery.getAvailableModels,
        });
        const opened = await adapter.open({ kind: "create", cwd: "D:/project" });
        expect(opened.ok).toBe(true);
        if (!opened.ok) {
          return;
        }
        const collector = new OutputCollector(opened.value.outputs);
        const nativeRequest = fakeQuery.request.getMockImplementation()!;
        let changed = false;
        fakeQuery.request.mockImplementation(async (request: Record<string, unknown>) => {
          if (request.type === "get_settings" && changed) {
            throw new Error("native settings unavailable");
          }
          if (request.type === "set_model") {
            changed = true;
          }
          return nativeRequest(request);
        });

        const result =
          selection === "model"
            ? await opened.value.execute({
                type: "model.select",
                model: encodeQoderModelRef("qoder-fast"),
              })
            : await opened.value.execute({
                type: "thinking.select",
                thinkingOptionId: harnessThinkingOptionIdSchema.parse("high"),
              });

        expect(result.ok).toBe(false);
        await collector.waitFor(
          (output) => output.kind === "event" && output.event.type === "session.faulted",
        );
        const stateEvent = collector.outputs.find(
          (output) => output.kind === "event" && output.event.type === "session.state.changed",
        );
        if (stateEvent?.kind !== "event" || stateEvent.event.type !== "session.state.changed") {
          throw new Error("Missing state invalidation");
        }
        expect(stateEvent.event.state.effectiveModel).toBeUndefined();
        expect(stateEvent.event.state.effectiveThinkingOptionId).toBeUndefined();
        expect(stateEvent.event.state.availableThinkingOptions).toBeUndefined();
        expect(
          await opened.value.execute({
            type: "turn.start",
            turnId: hostTurnIdSchema.parse("after-unconfirmed-configuration"),
            input: [{ type: "text", text: "hello" }],
          }),
        ).toMatchObject({ ok: false, error: { code: "invalidState" } });
        await adapter.close();
      },
    );

    it.each(
      (["model", "thinking"] as const).flatMap((selection) =>
        (["read", "write", "confirmation", "rollback"] as const).map((phase) => ({
          selection,
          phase,
        })),
      ),
    )(
      "excludes Turns and other selections during $selection $phase",
      async ({ selection, phase }) => {
        const fakeQuery = new FakeQoderQuery();
        let prompt: AsyncIterable<SDKUserMessage> | undefined;
        const adapter = new QoderAdapter({
          resolveExecutable: () => "D:/tools/qodercli.exe",
          queryFactory: (input) => {
            if (typeof input.prompt !== "string") {
              prompt = input.prompt;
            }
            return fakeQuery;
          },
          getAvailableModels: fakeQuery.getAvailableModels,
        });
        const opened = await adapter.open({ kind: "create", cwd: "D:/project" });
        if (!opened.ok) {
          throw new Error("open failed");
        }
        let entered!: () => void;
        let release!: () => void;
        const paused = new Promise<void>((resolve) => {
          entered = resolve;
        });
        const gate = new Promise<void>((resolve) => {
          release = resolve;
        });
        const nativeRequest = fakeQuery.request.getMockImplementation()!;
        let written = false;
        let failedReadback = false;
        let held = false;
        fakeQuery.request.mockImplementation(async (request: Record<string, unknown>) => {
          if (request.type !== "get_settings" && request.type !== "set_model") {
            return nativeRequest(request);
          }
          if (
            request.type === "get_settings" &&
            written &&
            phase === "rollback" &&
            !failedReadback
          ) {
            failedReadback = true;
            throw new Error("readback failed");
          }
          const current =
            request.type === "set_model"
              ? failedReadback
                ? "rollback"
                : "write"
              : written
                ? "confirmation"
                : "read";
          if (!held && current === phase) {
            held = true;
            entered();
            await gate;
          }
          if (request.type === "set_model") {
            written = true;
          }
          return nativeRequest(request);
        });
        const configuring =
          selection === "model"
            ? opened.value.execute({
                type: "model.select",
                model: encodeQoderModelRef("qoder-fast"),
              })
            : opened.value.execute({
                type: "thinking.select",
                thinkingOptionId: harnessThinkingOptionIdSchema.parse("high"),
              });
        try {
          await Promise.race([
            paused,
            configuring.then(() => {
              throw new Error(`${selection} ended before ${phase}`);
            }),
          ]);
          if (!prompt) {
            throw new Error("Missing SDK prompt");
          }
          let inputReceived = false;
          const input = prompt[Symbol.asyncIterator]()
            .next()
            .then((message) => {
              inputReceived = true;
              return message;
            });
          const turn = {
            type: "turn.start" as const,
            turnId: hostTurnIdSchema.parse("during-configuration"),
            input: [{ type: "text" as const, text: "hello" }],
          };
          let turnSettled = false;
          const pendingTurn = opened.value.execute(turn).then((result) => {
            turnSettled = true;
            return result;
          });
          await new Promise<void>((resolve) => setImmediate(resolve));
          expect(turnSettled).toBe(false);
          expect(inputReceived).toBe(false);
          expect(
            await opened.value.commands.execute({
              turnId: turn.turnId,
              commandId: "qoder.compact",
            }),
          ).toMatchObject({ ok: false, error: { code: "sessionBusy" } });
          expect(
            await opened.value.execute({
              type: "model.select",
              model: encodeQoderModelRef("default"),
            }),
          ).toMatchObject({ ok: false, error: { code: "sessionBusy" } });
          expect(
            await opened.value.execute({
              type: "thinking.select",
              thinkingOptionId: harnessThinkingOptionIdSchema.parse("low"),
            }),
          ).toMatchObject({ ok: false, error: { code: "sessionBusy" } });
          release();
          expect((await configuring).ok).toBe(phase !== "rollback");
          expect(await pendingTurn).toMatchObject({ ok: true });
          expect((await input).value.message.content).toEqual([{ type: "text", text: "hello" }]);
        } finally {
          release();
          await configuring;
          await adapter.close();
        }
      },
    );

    it.each(["model", "thinking"] as const)(
      "does not write %s settings after the session closes during the pre-read",
      async (selection) => {
        const fakeQuery = new FakeQoderQuery();
        const adapter = new QoderAdapter({
          resolveExecutable: () => "D:/tools/qodercli.exe",
          queryFactory: () => fakeQuery,
          getAvailableModels: fakeQuery.getAvailableModels,
        });
        const opened = await adapter.open({ kind: "create", cwd: "D:/project" });
        if (!opened.ok) {
          throw new Error("open failed");
        }
        let release!: () => void;
        const gate = new Promise<void>((resolve) => {
          release = resolve;
        });
        const nativeRequest = fakeQuery.request.getMockImplementation()!;
        fakeQuery.request.mockImplementation(async (request: Record<string, unknown>) => {
          if (request.type === "get_settings") {
            await gate;
          }
          return nativeRequest(request);
        });
        const configuring =
          selection === "model"
            ? opened.value.execute({
                type: "model.select",
                model: encodeQoderModelRef("qoder-fast"),
              })
            : opened.value.execute({
                type: "thinking.select",
                thinkingOptionId: harnessThinkingOptionIdSchema.parse("high"),
              });
        const pendingTurn = opened.value.execute({
          type: "turn.start",
          turnId: hostTurnIdSchema.parse("closed-during-configuration"),
          input: [{ type: "text", text: "hello" }],
        });
        await opened.value.close();
        const closeResult = await Promise.race([
          pendingTurn,
          new Promise<"waiting">((resolve) => setImmediate(() => resolve("waiting"))),
        ]);
        release();
        expect(closeResult).toMatchObject({ ok: false, error: { code: "invalidState" } });
        expect(await configuring).toMatchObject({ ok: false, error: { code: "invalidState" } });
        expect(fakeQuery.request).not.toHaveBeenCalledWith(
          expect.objectContaining({ type: "set_model" }),
        );
        await adapter.close();
      },
    );

    it("does not submit a cancelled Turn waiting for configuration", async () => {
      const fakeQuery = new FakeQoderQuery();
      let prompt: AsyncIterable<SDKUserMessage> | undefined;
      const adapter = new QoderAdapter({
        resolveExecutable: () => "D:/tools/qodercli.exe",
        queryFactory: (input) => {
          if (typeof input.prompt !== "string") {
            prompt = input.prompt;
          }
          return fakeQuery;
        },
        getAvailableModels: fakeQuery.getAvailableModels,
      });
      const opened = await adapter.open({ kind: "create", cwd: "D:/project" });
      if (!opened.ok || !prompt) {
        throw new Error("open failed");
      }
      const gate = Promise.withResolvers<void>();
      const nativeRequest = fakeQuery.request.getMockImplementation()!;
      fakeQuery.request.mockImplementation(async (request) => {
        if (request.type === "get_settings") {
          await gate.promise;
        }
        return nativeRequest(request);
      });
      const configuring = opened.value.execute({
        type: "model.select",
        model: encodeQoderModelRef("qoder-fast"),
      });
      const turnId = hostTurnIdSchema.parse("cancel-waiting");
      const turn = opened.value.execute({
        type: "turn.start",
        turnId,
        input: [{ type: "text", text: "cancelled" }],
      });
      expect(await opened.value.execute({ type: "turn.cancel", turnId })).toMatchObject({
        ok: true,
      });
      const cancelled = await Promise.race([
        turn,
        new Promise<"waiting">((resolve) => setImmediate(() => resolve("waiting"))),
      ]);
      gate.resolve();
      expect(cancelled).toMatchObject({ ok: false, error: { code: "invalidState" } });
      expect(await configuring).toMatchObject({ ok: true });
      let inputReceived = false;
      void prompt[Symbol.asyncIterator]()
        .next()
        .then((message) => {
          inputReceived = !message.done;
        });
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(inputReceived).toBe(false);
      await adapter.close();
    });

    it("keeps the native model when changing Thinking", async () => {
      const fakeQuery = new FakeQoderQuery();
      fakeQuery.getAvailableModels.mockResolvedValue([
        { value: "default", displayName: "Default", efforts: ["low"] },
        { value: "native-model", displayName: "Native", efforts: ["high"] },
      ]);
      await fakeQuery.request({ type: "set_model", model: "qoder/native-model" });
      const adapter = new QoderAdapter({
        resolveExecutable: () => "D:/tools/qodercli.exe",
        queryFactory: () => fakeQuery,
        getAvailableModels: fakeQuery.getAvailableModels,
      });
      await adapter.inspect({ cwd: "D:/project" });
      const opened = await adapter.open({
        kind: "create",
        cwd: "D:/project",
        model: encodeQoderModelRef("default"),
      });
      if (!opened.ok) {
        throw new Error("open failed");
      }
      const collector = new OutputCollector(opened.value.outputs);
      expect(
        await opened.value.execute({
          type: "thinking.select",
          thinkingOptionId: harnessThinkingOptionIdSchema.parse("low"),
        }),
      ).toMatchObject({ ok: false, error: { code: "invalidRequest" } });
      const reconciled = await collector.waitFor(
        (output) => output.kind === "event" && output.event.type === "session.state.changed",
      );
      expect(reconciled).toMatchObject({
        event: { state: { effectiveModel: { id: "native-model" } } },
      });
      expect(
        await opened.value.execute({
          type: "thinking.select",
          thinkingOptionId: harnessThinkingOptionIdSchema.parse("high"),
        }),
      ).toMatchObject({ ok: true });
      expect(await fakeQuery.getContextUsage()).toMatchObject({ model: "qoder/native-model" });
      const state = await collector.waitFor(
        (output) =>
          output.kind === "event" &&
          output.event.type === "session.state.changed" &&
          output.event.state.effectiveThinkingOptionId === "high",
      );
      expect(state).toMatchObject({
        kind: "event",
        event: {
          state: {
            effectiveModel: { id: "native-model" },
            effectiveThinkingOptionId: "high",
            availableThinkingOptions: [{ id: "high" }],
          },
        },
      });
      await adapter.close();
    });

    it.each(["model", "thinking"] as const)(
      "rejects %s confirmation after Session close",
      async (selection) => {
        const fakeQuery = new FakeQoderQuery();
        const adapter = new QoderAdapter({
          resolveExecutable: () => "D:/tools/qodercli.exe",
          queryFactory: () => fakeQuery,
          getAvailableModels: fakeQuery.getAvailableModels,
        });
        const opened = await adapter.open({ kind: "create", cwd: "D:/project" });
        if (!opened.ok) {
          throw new Error("open failed");
        }
        const gate = Promise.withResolvers<void>();
        const entered = Promise.withResolvers<void>();
        const nativeRequest = fakeQuery.request.getMockImplementation()!;
        let written = false;
        fakeQuery.request.mockImplementation(async (request) => {
          if (request.type === "set_model") {
            written = true;
          } else if (request.type === "get_settings" && written) {
            entered.resolve();
            await gate.promise;
          }
          return nativeRequest(request);
        });
        const configuring =
          selection === "model"
            ? opened.value.execute({
                type: "model.select",
                model: encodeQoderModelRef("qoder-fast"),
              })
            : opened.value.execute({
                type: "thinking.select",
                thinkingOptionId: harnessThinkingOptionIdSchema.parse("high"),
              });
        await entered.promise;
        await opened.value.close();
        gate.resolve();
        expect(await configuring).toMatchObject({ ok: false, error: { code: "invalidState" } });
        await adapter.close();
      },
    );

    it("does not mutate native settings when the previous configuration cannot be read", async () => {
      const fakeQuery = new FakeQoderQuery();
      const adapter = new QoderAdapter({
        resolveExecutable: () => "D:/tools/qodercli.exe",
        queryFactory: () => fakeQuery,
        getAvailableModels: fakeQuery.getAvailableModels,
      });
      const opened = await adapter.open({ kind: "create", cwd: "D:/project" });
      expect(opened.ok).toBe(true);
      if (!opened.ok) {
        return;
      }
      const nativeRequest = fakeQuery.request.getMockImplementation()!;
      fakeQuery.request.mockImplementation(async (request: Record<string, unknown>) => {
        if (request.type === "get_settings") {
          throw new Error("native settings unavailable");
        }
        return nativeRequest(request);
      });

      expect(
        await opened.value.execute({
          type: "model.select",
          model: encodeQoderModelRef("qoder-fast"),
        }),
      ).toMatchObject({ ok: false });
      expect(fakeQuery.request).not.toHaveBeenCalledWith(
        expect.objectContaining({ type: "set_model" }),
      );
      expect(await fakeQuery.getContextUsage()).toMatchObject({ model: "auto" });
      await adapter.close();
    });

    it("does not call setModel when native request is unavailable", async () => {
      const fakeQuery = new FakeQoderQuery();
      const query = fakeQuery as unknown as { request?: QoderQuery["request"] };
      delete query.request;
      const adapter = new QoderAdapter({
        resolveExecutable: () => "D:/tools/qodercli.exe",
        queryFactory: () => fakeQuery,
        getAvailableModels: fakeQuery.getAvailableModels,
      });
      const opened = await adapter.open({ kind: "create", cwd: "D:/project" });
      expect(opened.ok).toBe(true);
      if (!opened.ok) return;

      const result = await opened.value.execute({
        type: "model.select",
        model: encodeQoderModelRef("qoder-fast"),
      });

      expect(result).toMatchObject({ ok: false, error: { code: "unsupported" } });
      expect(fakeQuery.setModel).not.toHaveBeenCalled();
      await opened.value.close();
      await adapter.close();
    });

    it("uses the native usage model when get_settings omits the effective model", async () => {
      const fakeQuery = new FakeQoderQuery();
      fakeQuery.getAvailableModels.mockResolvedValueOnce([
        { value: "first-model", displayName: "First Model", description: "" },
        { value: "second-model", displayName: "Second Model", description: "" },
      ]);
      fakeQuery.request.mockImplementation(async (request: Record<string, unknown>) => {
        if (request.type === "get_settings") {
          return { effective: { model: null }, applied: { effort: null } };
        }
        if (request.type === "set_model" && typeof request.model === "string") {
          fakeQuery.getContextUsage.mockResolvedValue({
            model: request.model,
            contextWindow: { usedPercentage: 45 },
            totalTokens: 450,
            maxTokens: 1000,
          });
        }
        return {};
      });
      const adapter = new QoderAdapter({
        resolveExecutable: () => "D:/tools/qodercli.exe",
        queryFactory: () => fakeQuery,
        getAvailableModels: fakeQuery.getAvailableModels,
      });
      await adapter.inspect({ cwd: "D:/project" });
      const opened = await adapter.open({
        kind: "create",
        cwd: "D:/project",
        model: encodeQoderModelRef("first-model"),
      });
      expect(opened.ok).toBe(true);
      if (!opened.ok) return;

      const result = await opened.value.execute({
        type: "model.select",
        model: encodeQoderModelRef("second-model"),
      });

      expect(result.ok).toBe(true);
      await opened.value.close();
      await adapter.close();
    });

    it("prefers the effective model in settings when usage still reports the previous model", async () => {
      const fakeQuery = new FakeQoderQuery();
      fakeQuery.getAvailableModels.mockResolvedValueOnce([
        { value: "first-model", displayName: "First Model", description: "" },
        { value: "second-model", displayName: "Second Model", description: "" },
      ]);
      const adapter = new QoderAdapter({
        resolveExecutable: () => "D:/tools/qodercli.exe",
        queryFactory: () => fakeQuery,
        getAvailableModels: fakeQuery.getAvailableModels,
      });
      await adapter.inspect({ cwd: "D:/project" });
      const opened = await adapter.open({
        kind: "create",
        cwd: "D:/project",
        model: encodeQoderModelRef("first-model"),
      });
      expect(opened.ok).toBe(true);
      if (!opened.ok) return;

      fakeQuery.getContextUsage.mockResolvedValue({
        model: "first-model",
        contextWindow: { usedPercentage: 45 },
        totalTokens: 450,
        maxTokens: 1000,
      });
      const result = await opened.value.execute({
        type: "model.select",
        model: encodeQoderModelRef("second-model"),
      });

      expect(result.ok).toBe(true);
      await opened.value.close();
      await adapter.close();
    });

    it.each(["qmodel_latest_preview", "qoder/qmodel_latest_preview"])(
      "confirms the CN alias %s and native none value for Off",
      async (nativeModel) => {
        const fakeQuery = new FakeQoderQuery();
        fakeQuery.getAvailableModels.mockResolvedValueOnce([
          {
            value: "qmodel_latest",
            displayName: "Qwen4-Max",
            description: "",
            isReasoning: true,
            efforts: ["high", "low"],
            supportsDisabled: true,
          },
        ]);
        fakeQuery.getContextUsage.mockResolvedValue({});
        let nativeEffort = "high";
        fakeQuery.request.mockImplementation(async (request: Record<string, unknown>) => {
          if (request.type === "set_model" && typeof request.reasoningEffort === "string") {
            nativeEffort = request.reasoningEffort === "off" ? "none" : request.reasoningEffort;
            return {};
          }
          if (request.type === "get_settings") {
            return {
              effective: { model: { name: nativeModel } },
              applied: { effort: nativeEffort },
            };
          }
          return {};
        });
        const adapter = new QoderAdapter({
          variant: "cn",
          resolveExecutable: () => "D:/tools/qoderclicn.exe",
          queryFactory: () => fakeQuery,
          getAvailableModels: fakeQuery.getAvailableModels,
        });
        await adapter.inspect({ cwd: "D:/project" });
        const opened = await adapter.open({
          kind: "create",
          cwd: "D:/project",
          model: encodeQoderModelRef("qmodel_latest"),
          thinkingOptionId: harnessThinkingOptionIdSchema.parse("high"),
        });
        expect(opened.ok).toBe(true);
        if (!opened.ok) return;

        const modelResult = await opened.value.execute({
          type: "model.select",
          model: encodeQoderModelRef("qmodel_latest"),
        });
        const effortResult = await opened.value.execute({
          type: "thinking.select",
          thinkingOptionId: harnessThinkingOptionIdSchema.parse("off"),
        });

        expect(modelResult.ok).toBe(true);
        expect(effortResult.ok).toBe(true);
        await opened.value.close();
        await adapter.close();
      },
    );

    it.each([
      ["qoder-fast", "qoder/qoder-fast", true],
      ["qoder/qoder-fast", "qoder-fast", true],
      ["qoder-fast", "qoder/qoder/qoder-fast", false],
      ["qoder-fast", "other/qoder-fast", false],
    ])(
      "compares model %s with native %s without accepting arbitrary paths",
      async (requested, confirmed, expected) => {
        const fakeQuery = new FakeQoderQuery();
        const adapter = new QoderAdapter({
          resolveExecutable: () => "D:/tools/qodercli.exe",
          queryFactory: () => fakeQuery,
          getAvailableModels: fakeQuery.getAvailableModels,
        });
        const opened = await adapter.open({ kind: "create", cwd: "D:/project" });
        expect(opened.ok).toBe(true);
        if (!opened.ok) {
          return;
        }
        const nativeRequest = fakeQuery.request.getMockImplementation()!;
        fakeQuery.request.mockImplementation(async (request: Record<string, unknown>) => {
          const result = await nativeRequest(request);
          if (request.type === "get_settings") {
            return { effective: { model: { name: confirmed } }, applied: { effort: null } };
          }
          return result;
        });
        const result = await opened.value.execute({
          type: "model.select",
          model: encodeQoderModelRef(requested),
        });
        expect(result.ok).toBe(expected);
        await adapter.close();
      },
    );
  });

  describe("Thinking delta streaming & isolation", () => {
    it("routes thinking stream events to reasoning item instead of agentMessage", async () => {
      const fakeQuery = new FakeQoderQuery();
      const adapter = new QoderAdapter({
        getAvailableModels: async () => [],
        resolveExecutable: () => "D:/tools/qodercli.exe",
        queryFactory: () => fakeQuery,
      });

      const openResult = await adapter.open({ kind: "create", cwd: "D:/workspace" });
      if (!openResult.ok) throw new Error("open failed");
      const session = openResult.value;
      const collector = new OutputCollector(session.outputs);

      const turnId = hostTurnIdSchema.parse("turn-thinking");
      await session.execute({
        type: "turn.start",
        turnId,
        input: [{ type: "text", text: "Reason about this" }],
      });

      // Stream thinking delta
      fakeQuery.push({
        type: "stream_event",
        thinking_delta: "I am analyzing ",
      } as unknown as SDKMessage);

      fakeQuery.push({
        type: "stream_event",
        thinking_delta: "the codebase.",
      } as unknown as SDKMessage);

      // Stream text delta
      fakeQuery.push({
        type: "stream_event",
        text_delta: "Here is the answer.",
      } as unknown as SDKMessage);

      // Assistant message confirmation
      fakeQuery.push({
        type: "assistant",
        message: {
          role: "assistant",
          content: [
            { type: "thinking", thinking: "I am analyzing the codebase." },
            { type: "text", text: "Here is the answer." },
          ],
        },
      } as SDKAssistantMessage);

      fakeQuery.push({
        type: "result",
        subtype: "success",
      } as SDKResultMessage);

      await collector.waitFor((o) => o.kind === "event" && o.event.type === "turn.completed");

      const reasoningStarted = collector.outputs.find(
        (o) =>
          o.kind === "event" &&
          o.event.type === "item.started" &&
          o.event.item.type === "reasoning",
      );
      expect(reasoningStarted).toBeDefined();

      const reasoningCompleted = collector.outputs.find(
        (o) =>
          o.kind === "event" &&
          o.event.type === "item.completed" &&
          o.event.snapshot.item.type === "reasoning",
      );
      expect(reasoningCompleted).toBeDefined();
      if (
        reasoningCompleted?.kind === "event" &&
        reasoningCompleted.event.type === "item.completed" &&
        reasoningCompleted.event.snapshot.item.type === "reasoning"
      ) {
        expect(reasoningCompleted.event.snapshot.item.text).toBe("I am analyzing the codebase.");
      }

      const messageCompleted = collector.outputs.find(
        (o) =>
          o.kind === "event" &&
          o.event.type === "item.completed" &&
          o.event.snapshot.item.type === "agentMessage",
      );
      expect(messageCompleted).toBeDefined();
      if (
        messageCompleted?.kind === "event" &&
        messageCompleted.event.type === "item.completed" &&
        messageCompleted.event.snapshot.item.type === "agentMessage"
      ) {
        expect(messageCompleted.event.snapshot.item.text).toBe("Here is the answer.");
      }

      await session.close();
      await adapter.close();
    });
  });

  describe("Tool use & tool result lifecycle", () => {
    it.each(["call_abc_1", " "])(
      "completes tool result for SDK id %j and reflects failure",
      async (nativeToolId) => {
        const fakeQuery = new FakeQoderQuery();
        const adapter = new QoderAdapter({
          getAvailableModels: async () => [],
          resolveExecutable: () => "D:/tools/qodercli.exe",
          queryFactory: () => fakeQuery,
        });

        const openResult = await adapter.open({ kind: "create", cwd: "D:/workspace" });
        if (!openResult.ok) throw new Error("open failed");
        const session = openResult.value;
        const collector = new OutputCollector(session.outputs);

        const turnId = hostTurnIdSchema.parse("turn-tools");
        await session.execute({
          type: "turn.start",
          turnId,
          input: [{ type: "text", text: "Execute tool" }],
        });

        // Assistant requests tool_use
        fakeQuery.push({
          type: "assistant",
          message: {
            role: "assistant",
            content: [
              {
                type: "tool_use",
                id: nativeToolId,
                name: "ReadFile",
                input: { path: "src/index.ts" },
              },
            ],
          },
        } as SDKAssistantMessage);

        await collector.waitFor(
          (o) =>
            o.kind === "event" &&
            o.event.type === "item.started" &&
            o.event.item.type === "toolExecution",
        );

        // Crucial check: tool is NOT completed yet!
        const prematureCompleted = collector.outputs.find(
          (o) =>
            o.kind === "event" &&
            o.event.type === "item.completed" &&
            o.event.snapshot.item.type === "toolExecution",
        );
        expect(prematureCompleted).toBeUndefined();

        // Subsequent user message brings tool_result
        fakeQuery.push({
          type: "user",
          message: {
            role: "user",
            content: [
              {
                type: "tool_result",
                tool_use_id: nativeToolId,
                content: "file content here",
                is_error: false,
              },
            ],
          },
        } as unknown as SDKUserMessage);

        const toolCompletedEvent = await collector.waitFor(
          (o) =>
            o.kind === "event" &&
            o.event.type === "item.completed" &&
            o.event.snapshot.item.type === "toolExecution",
        );
        expect(toolCompletedEvent).toBeDefined();
        if (
          toolCompletedEvent.kind === "event" &&
          toolCompletedEvent.event.type === "item.completed"
        ) {
          const item = toolCompletedEvent.event.snapshot.item;
          if (item.type === "toolExecution") {
            expect(toolCompletedEvent.event.snapshot.outcome.status).toBe("succeeded");
            const firstOutput = item.output?.content[0];
            if (firstOutput?.type === "text") {
              expect(firstOutput.text).toBe("file content here");
            }
          }
        }

        // Now test failing tool execution
        fakeQuery.push({
          type: "assistant",
          message: {
            role: "assistant",
            content: [
              {
                type: "tool_use",
                id: "call_abc_2",
                name: "Bash",
                input: { command: "exit 1" },
              },
            ],
          },
        } as SDKAssistantMessage);

        await collector.waitFor(
          (o) =>
            o.kind === "event" &&
            o.event.type === "item.started" &&
            o.event.item.itemId === "call_abc_2",
        );

        fakeQuery.push({
          type: "user",
          message: {
            role: "user",
            content: [
              {
                type: "tool_result",
                tool_use_id: "call_abc_2",
                content: "command failed with error",
                is_error: true,
              },
            ],
          },
        } as unknown as SDKUserMessage);

        const failedCompletedEvent = await collector.waitFor(
          (o) =>
            o.kind === "event" &&
            o.event.type === "item.completed" &&
            o.event.snapshot.item.type === "toolExecution" &&
            o.event.snapshot.item.itemId === "call_abc_2",
        );
        expect(failedCompletedEvent).toBeDefined();
        if (
          failedCompletedEvent.kind === "event" &&
          failedCompletedEvent.event.type === "item.completed"
        ) {
          const item = failedCompletedEvent.event.snapshot.item;
          if (item.type === "toolExecution") {
            const outcome = failedCompletedEvent.event.snapshot.outcome;
            expect(outcome.status).toBe("failed");
            if (outcome.status === "failed") {
              expect(outcome.error.message).toBe("command failed with error");
            }
          }
        }

        fakeQuery.push({
          type: "result",
          subtype: "success",
        } as SDKResultMessage);

        await collector.waitFor((o) => o.kind === "event" && o.event.type === "turn.completed");

        await session.close();
        await adapter.close();
      },
    );

    it("tags pre-tool message as commentary and post-tool terminal message as final_answer", async () => {
      const fakeQuery = new FakeQoderQuery();
      const adapter = new QoderAdapter({
        getAvailableModels: async () => [],
        resolveExecutable: () => "D:/tools/qodercli.exe",
        queryFactory: () => fakeQuery,
      });

      const openResult = await adapter.open({ kind: "create", cwd: "D:/workspace" });
      if (!openResult.ok) throw new Error("open failed");
      const session = openResult.value;
      const collector = new OutputCollector(session.outputs);

      const turnId = hostTurnIdSchema.parse("turn-phase-check");
      await session.execute({
        type: "turn.start",
        turnId,
        input: [{ type: "text", text: "Check directory" }],
      });

      // Streaming text before tool
      fakeQuery.push({
        type: "stream_event",
        event: {
          type: "content_block_delta",
          delta: { type: "text_delta", text: "I will check the files." },
        },
      } as SDKPartialAssistantMessage);

      // Assistant message with both text and tool_use
      fakeQuery.push({
        type: "assistant",
        message: {
          role: "assistant",
          content: [
            { type: "text", text: "I will check the files." },
            {
              type: "tool_use",
              id: "call_ls_1",
              name: "bash",
              input: { command: "ls" },
            },
          ],
        },
      } as unknown as SDKAssistantMessage);

      // Wait for commentary message to complete
      const commentaryCompleted = await collector.waitFor(
        (o) =>
          o.kind === "event" &&
          o.event.type === "item.completed" &&
          o.event.snapshot.item.type === "agentMessage" &&
          o.event.snapshot.item.text === "I will check the files.",
      );
      if (
        commentaryCompleted.kind === "event" &&
        commentaryCompleted.event.type === "item.completed" &&
        commentaryCompleted.event.snapshot.item.type === "agentMessage"
      ) {
        expect(commentaryCompleted.event.snapshot.item.phase).toBe("commentary");
      }

      // User sends tool_result
      fakeQuery.push({
        type: "user",
        message: {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: "call_ls_1",
              content: "file1.txt\nfile2.txt",
            },
          ],
        },
      } as unknown as SDKUserMessage);

      // Assistant sends final answer (no tool_use)
      fakeQuery.push({
        type: "assistant",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "Here are the files: file1.txt, file2.txt" }],
        },
      } as SDKAssistantMessage);

      const finalCompleted = await collector.waitFor(
        (o) =>
          o.kind === "event" &&
          o.event.type === "item.completed" &&
          o.event.snapshot.item.type === "agentMessage" &&
          o.event.snapshot.item.text === "Here are the files: file1.txt, file2.txt",
      );
      if (
        finalCompleted.kind === "event" &&
        finalCompleted.event.type === "item.completed" &&
        finalCompleted.event.snapshot.item.type === "agentMessage"
      ) {
        expect(finalCompleted.event.snapshot.item.phase).toBe("final_answer");
      }

      fakeQuery.push({
        type: "result",
        subtype: "success",
      } as SDKResultMessage);

      await collector.waitFor((o) => o.kind === "event" && o.event.type === "turn.completed");

      await session.close();
      await adapter.close();
    });
  });

  describe("permissionMode.select command", () => {
    it("calls query.setPermissionMode and notifies session state changed", async () => {
      const fakeQuery = new FakeQoderQuery();
      const adapter = new QoderAdapter({
        getAvailableModels: async () => [],
        resolveExecutable: () => "D:/tools/qodercli.exe",
        queryFactory: () => fakeQuery,
      });

      const openResult = await adapter.open({ kind: "create", cwd: "D:/workspace" });
      if (!openResult.ok) throw new Error("open failed");
      const session = openResult.value;
      const collector = new OutputCollector(session.outputs);

      expect(
        await session.execute({
          type: "permissionMode.select",
          permissionModeId: harnessPermissionModeIdSchema.parse("unknown"),
        }),
      ).toMatchObject({ ok: false, error: { code: "invalidRequest" } });
      expect(fakeQuery.setPermissionMode).not.toHaveBeenCalled();

      const acceptEditsMode = harnessPermissionModeIdSchema.parse("acceptEdits");
      const selectResult = await session.execute({
        type: "permissionMode.select",
        permissionModeId: acceptEditsMode,
      });

      expect(selectResult.ok).toBe(true);
      expect(fakeQuery.setPermissionMode).toHaveBeenCalledWith("acceptEdits");

      await collector.waitFor(
        (o) =>
          o.kind === "event" &&
          o.event.type === "session.state.changed" &&
          o.event.state.effectivePermissionModeId === acceptEditsMode,
      );

      await session.close();
      await adapter.close();
    });
  });

  describe("close() cleanup", () => {
    it("closes open sessions and terminates queries cleanly", async () => {
      const fakeQuery = new FakeQoderQuery();
      const adapter = new QoderAdapter({
        getAvailableModels: async () => [],
        resolveExecutable: () => "D:/tools/qodercli.exe",
        queryFactory: () => fakeQuery,
      });

      const openResult = await adapter.open({ kind: "create", cwd: "D:/workspace" });
      if (!openResult.ok) throw new Error("open failed");
      const session = openResult.value;

      await adapter.close();
      expect(fakeQuery.close).toHaveBeenCalledTimes(1);

      // Subsequent execute after close fails with invalidState
      const res = await session.execute({
        type: "turn.start",
        turnId: hostTurnIdSchema.parse("turn-after-close"),
        input: [{ type: "text", text: "Should fail" }],
      });
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.error.code).toBe("invalidState");
      }
    });
  });

  describe("Native Turn identity persistence", () => {
    it("emits turn.completed with valid nativeTurnRef on success", async () => {
      const fakeQuery = new FakeQoderQuery();
      let userMessages: AsyncIterable<SDKUserMessage> | undefined;
      const adapter = new QoderAdapter({
        getAvailableModels: async () => [],
        resolveExecutable: () => "D:/tools/qodercli.exe",
        queryFactory: ({ prompt }) => {
          if (typeof prompt !== "string") userMessages = prompt;
          return fakeQuery;
        },
      });

      const openResult = await adapter.open({ kind: "create", cwd: "D:/workspace" });
      if (!openResult.ok) throw new Error("open failed");
      const session = openResult.value;
      const collector = new OutputCollector(session.outputs);

      const turnId = hostTurnIdSchema.parse("turn-persist-1");
      await session.execute({
        type: "turn.start",
        turnId,
        input: [{ type: "text", text: "Hello" }],
      });

      const userMessage = await userMessages?.[Symbol.asyncIterator]().next();
      expect(userMessage?.value.uuid).toMatch(/^qoder-msg-/);

      fakeQuery.push({
        type: "result",
        subtype: "success",
        uuid: "qoder-result-uuid-1234",
      } as unknown as SDKResultMessage);

      const completed = await collector.waitFor(
        (o) => o.kind === "event" && o.event.type === "turn.completed" && o.event.turnId === turnId,
      );

      if (completed.kind === "event" && completed.event.type === "turn.completed") {
        expect(completed.event.nativeTurnRef).toBeDefined();
        const parsed = nativeTurnRefSchema.parse(completed.event.nativeTurnRef);
        expect(parsed.harnessId).toBe("qoder");
        expect(parsed.nativeTurnKey).toBe(userMessage?.value.uuid);
        expect(parsed.nativeSessionId).toBe(session.initialState.nativeRef?.nativeSessionId);
        expect(parsed.formatVersion).toBe(1);
      }

      await session.close();
    });

    it("falls back to user message UUID when result has no uuid", async () => {
      const fakeQuery = new FakeQoderQuery();
      const adapter = new QoderAdapter({
        getAvailableModels: async () => [],
        resolveExecutable: () => "D:/tools/qodercli.exe",
        queryFactory: () => fakeQuery,
      });

      const openResult = await adapter.open({ kind: "create", cwd: "D:/workspace" });
      if (!openResult.ok) throw new Error("open failed");
      const session = openResult.value;
      const collector = new OutputCollector(session.outputs);

      const turnId = hostTurnIdSchema.parse("turn-persist-2");
      await session.execute({
        type: "turn.start",
        turnId,
        input: [{ type: "text", text: "Hello without result uuid" }],
      });

      fakeQuery.push({
        type: "result",
        subtype: "success",
      } as SDKResultMessage);

      const completed = await collector.waitFor(
        (o) => o.kind === "event" && o.event.type === "turn.completed" && o.event.turnId === turnId,
      );

      if (completed.kind === "event" && completed.event.type === "turn.completed") {
        expect(completed.event.nativeTurnRef).toBeDefined();
        const parsed = nativeTurnRefSchema.parse(completed.event.nativeTurnRef);
        expect(parsed.harnessId).toBe("qoder");
        expect(parsed.nativeTurnKey).toMatch(/^qoder-msg-/);
        expect(parsed.formatVersion).toBe(1);
      }

      await session.close();
    });

    it("attaches nativeTurnRef when turn is cancelled", async () => {
      const fakeQuery = new FakeQoderQuery();
      const adapter = new QoderAdapter({
        getAvailableModels: async () => [],
        resolveExecutable: () => "D:/tools/qodercli.exe",
        queryFactory: () => fakeQuery,
      });

      const openResult = await adapter.open({ kind: "create", cwd: "D:/workspace" });
      if (!openResult.ok) throw new Error("open failed");
      const session = openResult.value;
      const collector = new OutputCollector(session.outputs);

      const turnId = hostTurnIdSchema.parse("turn-persist-3");
      await session.execute({
        type: "turn.start",
        turnId,
        input: [{ type: "text", text: "Cancel me" }],
      });

      await session.execute({
        type: "turn.cancel",
        turnId,
      });
      fakeQuery.push({ type: "result", subtype: "success" } as SDKResultMessage);

      const completed = await collector.waitFor(
        (o) => o.kind === "event" && o.event.type === "turn.completed" && o.event.turnId === turnId,
      );

      if (completed.kind === "event" && completed.event.type === "turn.completed") {
        expect(completed.event.outcome.status).toBe("cancelled");
        expect(completed.event.nativeTurnRef).toBeDefined();
        const parsed = nativeTurnRefSchema.parse(completed.event.nativeTurnRef);
        expect(parsed.harnessId).toBe("qoder");
        expect(parsed.nativeTurnKey).toMatch(/^qoder-msg-/);
      }

      await session.close();
    });

    it("attaches checkpoint with assistant UUID to turn.completed outcome", async () => {
      const fakeQuery = new FakeQoderQuery();
      const adapter = new QoderAdapter({
        getAvailableModels: async () => [],
        resolveExecutable: () => "D:/tools/qodercli.exe",
        queryFactory: () => fakeQuery,
      });

      const openResult = await adapter.open({ kind: "create", cwd: "D:/workspace" });
      if (!openResult.ok) throw new Error("open failed");
      const session = openResult.value;
      const collector = new OutputCollector(session.outputs);

      const turnId = hostTurnIdSchema.parse("turn-persist-cp");
      await session.execute({
        type: "turn.start",
        turnId,
        input: [{ type: "text", text: "Hello with checkpoint" }],
      });

      fakeQuery.push({
        type: "assistant",
        uuid: "assistant-cp-uuid-9999",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "I have responded" }],
        },
      } as unknown as SDKAssistantMessage);

      fakeQuery.push({
        type: "result",
        subtype: "success",
        uuid: "result-uuid-cp",
      } as unknown as SDKResultMessage);

      const completed = await collector.waitFor(
        (o) => o.kind === "event" && o.event.type === "turn.completed" && o.event.turnId === turnId,
      );

      if (completed.kind === "event" && completed.event.type === "turn.completed") {
        expect(completed.event.outcome.status).toBe("succeeded");
        expect(completed.event.outcome.checkpoint).toBeDefined();
        expect(completed.event.outcome.checkpoint?.checkpointId).toBe("assistant-cp-uuid-9999");
        expect(completed.event.outcome.checkpoint?.harnessId).toBe("qoder");
      }

      await session.close();
    });
  });

  describe("mapQoderSnapshot", () => {
    it("maps Bash command execution and tool execution into structured items with checkpoints", () => {
      const messages = [
        {
          type: "user" as const,
          uuid: "user-1",
          session_id: "test-sess",
          message: { role: "user", content: "Check git status" },
          parent_tool_use_id: null,
          parent_agent_id: null,
        },
        {
          type: "assistant" as const,
          uuid: "asst-1",
          session_id: "test-sess",
          message: {
            role: "assistant",
            content: [
              {
                type: "tool_use",
                id: "tool-bash-1",
                name: "Bash",
                input: { command: "git status" },
              },
            ],
          },
          parent_tool_use_id: null,
          parent_agent_id: null,
        },
        {
          type: "user" as const,
          uuid: "user-tool-res-1",
          session_id: "test-sess",
          message: {
            role: "user",
            content: [
              {
                type: "tool_result",
                tool_use_id: "tool-bash-1",
                content: "On branch main\nnothing to commit",
              },
            ],
          },
          parent_tool_use_id: null,
          parent_agent_id: null,
        },
        {
          type: "assistant" as const,
          uuid: "asst-2",
          session_id: "test-sess",
          message: {
            role: "assistant",
            stop_reason: "end_turn",
            content: [{ type: "text", text: "Working tree is clean." }],
          },
          parent_tool_use_id: null,
          parent_agent_id: null,
        },
      ];

      const snapshot = mapQoderSnapshot(messages, "test-sess");
      expect(snapshot.turns).toHaveLength(1);
      const turn = snapshot.turns[0];
      expect(turn).toBeDefined();
      if (!turn) return;
      expect(turn.nativeTurnRef.nativeTurnKey).toBe("user-1");
      expect(turn.checkpoint?.checkpointId).toBe("asst-2");
      expect(turn.input[0]?.text).toBe("Check git status");
      expect(turn.items).toHaveLength(2);

      const cmdItem = turn.items[0];
      expect(cmdItem).toBeDefined();
      if (!cmdItem) return;
      expect(cmdItem.item.type).toBe("commandExecution");
      if (cmdItem.item.type === "commandExecution") {
        expect(cmdItem.item.command).toBe("git status");
        expect(cmdItem.item.output).toBe("On branch main\nnothing to commit");
        expect(cmdItem.outcome.status).toBe("succeeded");
      }

      const msgItem = turn.items[1];
      expect(msgItem).toBeDefined();
      if (!msgItem) return;
      expect(msgItem.item.type).toBe("agentMessage");
      if (msgItem.item.type === "agentMessage") {
        expect(msgItem.item.text).toBe("Working tree is clean.");
        expect(msgItem.item.phase).toBe("final_answer");
      }
    });
  });

  describe("QoderUsageTracker", () => {
    it("keeps aggregate usage while deriving context from the latest request", () => {
      const tracker = new QoderUsageTracker();
      for (const input of [100, 200]) {
        tracker.observeAssistant({
          message: {
            usage: {
              input_tokens: input,
              output_tokens: 10,
              cache_read_input_tokens: 50,
              cache_creation_input_tokens: 25,
            },
          },
        } as SDKAssistantMessage);
      }
      tracker.observeContextUsage({ model: "dfmodel", maxTokens: 500_000 });
      expect(tracker.snapshot()).toMatchObject({
        inputTokens: 300,
        outputTokens: 20,
        cachedInputTokens: 100,
        cacheWriteInputTokens: 50,
        contextUsedTokens: 275,
      });
    });

    it("tracks assistant message usage, context window, and context ratio", () => {
      const tracker = new QoderUsageTracker({ modelId: "claude-3-7-sonnet" });
      expect(tracker.snapshot()).toBeNull();

      tracker.observeAssistant({
        type: "assistant",
        uuid: "asst-1",
        session_id: "sess-1",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "Hello" }],
          usage: {
            input_tokens: 1500,
            output_tokens: 500,
            cache_read_input_tokens: 300,
            cache_creation_input_tokens: 200,
            context_usage_ratio: 0.08,
            credits: 0.02,
          },
        },
        parent_tool_use_id: null,
        parent_agent_id: null,
      } as unknown as SDKAssistantMessage);

      const snapshot = tracker.snapshot();
      expect(snapshot).not.toBeNull();
      expect(snapshot?.inputTokens).toBe(1500);
      expect(snapshot?.outputTokens).toBe(500);
      expect(snapshot?.totalTokens).toBe(2000);
      expect(snapshot?.cachedInputTokens).toBe(300);
      expect(snapshot?.cacheWriteInputTokens).toBe(200);
      expect(snapshot?.totalCredits).toBe(0.02);
      expect(snapshot?.contextUsagePercent).toBe(8);
      expect(snapshot?.contextWindowTokens).toBeUndefined();
      expect(snapshot?.contextUsedTokens).toBeUndefined();
    });

    it("tracks result message total_credits, total_cost_usd and replaces previous snapshot", () => {
      const tracker = new QoderUsageTracker();
      tracker.observeResult({
        type: "result",
        uuid: "res-1",
        session_id: "sess-1",
        subtype: "success",
        total_credits: 0.15,
        total_cost_usd: 0.0045,
        usage: {
          input_tokens: 2000,
          output_tokens: 800,
          context_usage_ratio: 0.1,
        },
      } as unknown as SDKResultMessage);

      const snapshot = tracker.snapshot();
      expect(snapshot?.totalCredits).toBe(0.15);
      expect(snapshot?.totalCostUsd).toBe(0.0045);
      expect(snapshot?.inputTokens).toBe(2000);
      expect(snapshot?.outputTokens).toBe(800);
      expect(snapshot?.totalTokens).toBe(2800);
      expect(snapshot?.contextUsagePercent).toBe(10);
      expect(snapshot?.contextWindowTokens).toBeUndefined();
      expect(snapshot?.contextUsedTokens).toBeUndefined();

      // Second result replaces cumulative total_credits, does not accumulate
      tracker.observeResult({
        type: "result",
        uuid: "res-2",
        session_id: "sess-1",
        subtype: "success",
        total_credits: 0.25,
      } as unknown as SDKResultMessage);
      expect(tracker.snapshot()?.totalCredits).toBe(0.25);
    });

    it("tracks context usage from getContextUsage and usage info from getUsageInfo", () => {
      const tracker = new QoderUsageTracker();
      tracker.observeContextUsage({
        contextWindow: {
          usedPercentage: 25,
          maxTokens: 128_000,
          totalTokens: 32_000,
        },
      });

      let snapshot = tracker.snapshot();
      expect(snapshot?.contextUsagePercent).toBe(25);
      expect(snapshot?.contextWindowTokens).toBe(128_000);
      expect(snapshot?.contextUsedTokens).toBe(32_000);

      tracker.observeUsageInfo({
        session: {
          total_credits: 0.5,
        },
      });
      snapshot = tracker.snapshot();
      expect(snapshot?.totalCredits).toBe(0.5);
    });

    it("updates context window when setModel is called", () => {
      const tracker = new QoderUsageTracker({ modelId: "claude-3-5-sonnet" });
      tracker.setConfiguredContextWindows({
        windows: { "claude-3-5-sonnet": 500_000, "gemini-2.5-flash": 900_000 },
      });
      tracker.observeAssistant({
        type: "assistant",
        uuid: "asst-1",
        session_id: "sess-1",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "Hi" }],
          usage: {
            input_tokens: 1000,
            output_tokens: 200,
            context_usage_ratio: 0.1,
          },
        },
        parent_tool_use_id: null,
        parent_agent_id: null,
      } as unknown as SDKAssistantMessage);
      expect(tracker.snapshot()?.contextWindowTokens).toBe(500_000);
      expect(tracker.snapshot()?.contextUsedTokens).toBe(50_000);

      tracker.setModel("gemini-2.5-flash");
      expect(tracker.snapshot()).not.toHaveProperty("contextUsagePercent");
      expect(tracker.snapshot()).not.toHaveProperty("contextUsedTokens");
      tracker.observeContextUsage({ usedPercentage: 10 });
      expect(tracker.snapshot()?.contextWindowTokens).toBe(900_000);
      expect(tracker.snapshot()?.contextUsedTokens).toBe(90_000);
    });

    it.each([
      ["percentage only", {}],
      ["with a native window and token count", { maxTokens: 200_000, totalTokens: 22_000 }],
    ])(
      "clears context from an unknown default Model (%s) on explicit selection",
      (_label, context) => {
        const tracker = new QoderUsageTracker();
        tracker.setConfiguredContextWindows({ windows: { gmodel: 400_000 } });
        const usage = { input_tokens: 100, output_tokens: 20, context_usage_ratio: 0.11 };
        tracker.observeAssistant({
          type: "assistant",
          uuid: "asst-1",
          session_id: "sess-1",
          parent_tool_use_id: null,
          message: { role: "assistant", content: [], usage },
        });
        tracker.observeContextUsage(context);
        expect(tracker.snapshot()?.contextUsagePercent).toBe(11);

        tracker.setModel("gmodel");
        expect(tracker.snapshot()).toEqual({
          inputTokens: 100,
          outputTokens: 20,
          totalTokens: 120,
        });

        tracker.observeContextUsage({ model: "gmodel", usedPercentage: 5 });
        expect(tracker.snapshot()).toMatchObject({
          contextUsagePercent: 5,
          contextWindowTokens: 400_000,
          contextUsedTokens: 20_000,
        });
      },
    );

    it("tracks cache hit rate and calculates percentage correctly", () => {
      const tracker = new QoderUsageTracker();
      tracker.observeAssistant({
        type: "assistant",
        uuid: "asst-1",
        session_id: "sess-1",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "Hello" }],
          usage: {
            input_tokens: 20_000,
            cache_read_input_tokens: 15_000,
            output_tokens: 100,
            context_usage_ratio: 0.1,
          },
        },
        parent_tool_use_id: null,
        parent_agent_id: null,
      } as unknown as SDKAssistantMessage);

      const snapshot = tracker.snapshot();
      expect(snapshot?.cacheHitRatePercent).toBe(75);
      expect(snapshot?.contextUsagePercent).toBe(10);
      expect(snapshot?.contextWindowTokens).toBeUndefined();
    });

    it("parses userQuota and expiresAt from getUsageInfo envelope", () => {
      const tracker = new QoderUsageTracker();
      tracker.observeUsageInfo({
        usage: {
          userId: "user-123",
          userType: "personal_standard",
          totalUsagePercentage: 42,
          expiresAt: 1741824000000,
          userQuota: {
            total: 100,
            used: 42,
            remaining: 58,
            percentage: 42,
            unit: "credits",
          },
        },
        session: {
          total_credits: 1.25,
        },
      });

      const snapshot = tracker.snapshot();
      expect(snapshot?.totalCredits).toBe(1.25);
      expect(snapshot?.planFiveHourUsedPercent).toBe(42);
      expect(snapshot?.planFiveHourResetsAtUnix).toBe(1741824000);
    });

    it("derives contextUsedTokens for an exactly configured custom model", () => {
      const tracker = new QoderUsageTracker({ modelId: "qoder-custom/gpt-5.6-sol" });
      tracker.setConfiguredContextWindows({ windows: { "qoder-custom/gpt-5.6-sol": 252_000 } });
      tracker.observeContextUsage({
        model: "qoder-custom/gpt-5.6-sol",
        contextWindow: {
          usedPercentage: 10,
        },
      });

      const snapshot = tracker.snapshot();
      expect(snapshot?.contextWindowTokens).toBe(252_000);
      expect(snapshot?.contextUsagePercent).toBe(10);
      expect(snapshot?.contextUsedTokens).toBe(25_200);
    });

    it.each([
      ["qmodel_latest_preview", "qoder/qmodel_latest_preview"],
      ["qoder/qmodel_latest_preview", "qmodel_latest_preview"],
    ])("finds the exact Qoder alias for %s", (modelId, key) => {
      const tracker = new QoderUsageTracker({ modelId });
      tracker.setConfiguredContextWindows({ windows: { [key]: 1_000_000, "qoder/auto": 400_000 } });
      tracker.observeContextUsage({ model: modelId, usedPercentage: 11 });
      expect(tracker.snapshot()).toMatchObject({
        contextWindowTokens: 1_000_000,
        contextUsedTokens: 110_000,
      });
    });

    it.each([
      "qoder-custom/qmodel_latest_preview",
      "other/qmodel_latest_preview",
      "qoder/QMODEL_LATEST_PREVIEW",
      "qoder/qoder/qmodel_latest_preview",
      "auto",
    ])("does not borrow a window for %s", (modelId) => {
      const tracker = new QoderUsageTracker({ modelId });
      tracker.setConfiguredContextWindows({ windows: { qmodel_latest_preview: 1_000_000 } });
      tracker.observeContextUsage({ model: modelId, usedPercentage: 11 });
      expect(tracker.snapshot()).toEqual({ contextUsagePercent: 11 });
    });

    it("prefers exact settings keys and preserves native readings across alias changes", () => {
      const tracker = new QoderUsageTracker({ modelId: "qmodel_latest_preview" });
      const configured = {
        windows: { qmodel_latest_preview: 700_000, "qoder/qmodel_latest_preview": 1_000_000 },
      };
      tracker.setConfiguredContextWindows(configured);
      tracker.observeContextUsage({ usedPercentage: 11 });
      expect(tracker.snapshot()?.contextWindowTokens).toBe(700_000);
      tracker.observeContextUsage({ model: "qoder/qmodel_latest_preview", usedPercentage: 11 });
      expect(tracker.snapshot()?.contextWindowTokens).toBe(1_000_000);
      tracker.observeContextUsage({ model: "qmodel_latest_preview", maxTokens: 300_000 });
      tracker.setConfiguredContextWindows(configured);
      tracker.observeContextUsage({ model: "qoder/qmodel_latest_preview", maxTokens: -1 });
      expect(tracker.snapshot()).toMatchObject({
        contextWindowTokens: 300_000,
        contextUsedTokens: 33_000,
      });
    });

    it("ignores invalid window sizes and removes obsolete settings", () => {
      const tracker = new QoderUsageTracker({ modelId: "dfmodel" });
      tracker.setConfiguredContextWindows({ windows: { "qoder/dfmodel": 1_000_000 } });
      tracker.observeContextUsage({ usedPercentage: 11, maxTokens: 1.5 });
      expect(tracker.snapshot()?.contextWindowTokens).toBe(1_000_000);
      tracker.setConfiguredContextWindows({ windows: { "qoder/dfmodel": -1, dfmodel: Infinity } });
      expect(tracker.snapshot()).toEqual({ contextUsagePercent: 11 });
    });
  });

  describe("configured context window (get_settings)", () => {
    const qoderCnSettings = {
      effective: {
        model: {
          name: "dfmodel",
          preferences: {
            "qoder/dfmodel": { contextWindow: 1_000_000 },
            "qoder/gmodel": { contextWindow: 500_000 },
          },
        },
      },
    };

    function contextQuery(settings: unknown | Error): FakeQoderQuery {
      const fakeQuery = new FakeQoderQuery();
      let model = "dfmodel";
      fakeQuery.request.mockImplementation(async (request: Record<string, unknown>) => {
        if (request.type === "get_settings") {
          if (settings instanceof Error) throw settings;
          const current = settings as {
            effective?: { model?: Record<string, unknown> };
          };
          return {
            ...current,
            applied: { effort: null },
            effective: {
              ...current.effective,
              model: { ...current.effective?.model, name: model },
            },
          };
        }
        if (request.type === "set_model" && typeof request.model === "string") {
          model = request.model;
        }
        return {};
      });
      fakeQuery.getContextUsage.mockImplementation(
        async () =>
          ({
            model,
            contextWindow: { usedPercentage: 11 },
          }) as never,
      );
      return fakeQuery;
    }

    function usageEvents(collector: OutputCollector) {
      return collector.outputs.flatMap((output) =>
        output.kind === "event" && output.event.type === "session.usage.changed"
          ? [output.event.usage]
          : [],
      );
    }

    function isUsageWithWindow(window: number) {
      return (output: HarnessOutput) =>
        output.kind === "event" &&
        output.event.type === "session.usage.changed" &&
        output.event.usage?.contextWindowTokens === window;
    }

    it.each([
      ["an explicit model", encodeQoderModelRef("dfmodel")],
      ["the native default model", undefined],
    ])("uses the get_settings contextWindow for %s", async (_label, model) => {
      const fakeQuery = contextQuery(qoderCnSettings);
      const adapter = new QoderAdapter({
        variant: "cn",
        getAvailableModels: async () => [],
        resolveExecutable: () => "D:/tools/qodercli.exe",
        queryFactory: () => fakeQuery,
      });
      const opened = await adapter.open({
        kind: "create",
        cwd: "D:/project",
        ...(model ? { model } : {}),
      });
      if (!opened.ok) throw new Error("open failed");
      const collector = new OutputCollector(opened.value.outputs);

      try {
        const output = await collector.waitFor(isUsageWithWindow(1_000_000), 1000);
        if (output.kind !== "event" || output.event.type !== "session.usage.changed") {
          throw new Error("unexpected output");
        }
        expect(output.event.usage?.contextUsagePercent).toBe(11);
        expect(output.event.usage?.contextUsedTokens).toBe(110_000);
        expect(fakeQuery.request).toHaveBeenCalledWith({ type: "get_settings" });
        expect(usageEvents(collector).map((usage) => usage?.contextWindowTokens)).not.toContain(
          200_000,
        );
      } finally {
        await opened.value.close();
        await adapter.close();
      }
    });

    it("keeps the configured window after model.select", async () => {
      const fakeQuery = contextQuery(qoderCnSettings);
      const adapter = new QoderAdapter({
        variant: "cn",
        getAvailableModels: async () => [],
        resolveExecutable: () => "D:/tools/qodercli.exe",
        queryFactory: () => fakeQuery,
      });
      const opened = await adapter.open({
        kind: "create",
        cwd: "D:/project",
        model: encodeQoderModelRef("dfmodel"),
      });
      if (!opened.ok) throw new Error("open failed");
      const collector = new OutputCollector(opened.value.outputs);

      try {
        await collector.waitFor(isUsageWithWindow(1_000_000), 1000);
        const before = usageEvents(collector).length;
        const selected = await opened.value.execute({
          type: "model.select",
          model: encodeQoderModelRef("gmodel"),
        });
        expect(selected.ok).toBe(true);
        await collector.waitFor(
          (output) =>
            output.kind === "event" &&
            output.event.type === "session.usage.changed" &&
            usageEvents(collector).length > before &&
            output.event.usage?.contextWindowTokens === 500_000,
          1000,
        );
        const latest = usageEvents(collector).at(-1);
        expect(latest?.contextWindowTokens).toBe(500_000);
        expect(latest?.contextUsedTokens).toBe(55_000);
      } finally {
        await opened.value.close();
        await adapter.close();
      }
    });

    it("emits the configured window when get_settings answers after the wait", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const fakeQuery = contextQuery(qoderCnSettings);
      let answerSettings: (() => void) | undefined;
      const defaultRequest = fakeQuery.request.getMockImplementation();
      fakeQuery.request.mockImplementation(async (request: Record<string, unknown>) => {
        if (request.type === "get_settings") {
          await new Promise<void>((resolve) => {
            answerSettings = resolve;
          });
        }
        return defaultRequest?.(request);
      });
      const adapter = new QoderAdapter({
        variant: "cn",
        getAvailableModels: async () => [],
        resolveExecutable: () => "D:/tools/qodercli.exe",
        queryFactory: () => fakeQuery,
      });
      try {
        const opened = await adapter.open({
          kind: "create",
          cwd: "D:/project",
          model: encodeQoderModelRef("dfmodel"),
        });
        if (!opened.ok) throw new Error("open failed");
        const collector = new OutputCollector(opened.value.outputs);
        try {
          await vi.advanceTimersByTimeAsync(2_999);
          expect(fakeQuery.getContextUsage).not.toHaveBeenCalled();
          await vi.advanceTimersByTimeAsync(1);
          expect(usageEvents(collector).at(-1)).toEqual({ contextUsagePercent: 11 });

          const session = opened.value;
          if (!(session instanceof QoderSession)) throw new Error("unexpected session");
          for (let refresh = 0; refresh < 3; refresh++) {
            const before = fakeQuery.getContextUsage.mock.calls.length;
            void session.refreshUsage();
            await vi.advanceTimersByTimeAsync(0);
            expect(fakeQuery.getContextUsage).toHaveBeenCalledTimes(before + 1);
            expect(usageEvents(collector).at(-1)).toEqual({ contextUsagePercent: 11 });
          }

          expect(answerSettings).toBeTypeOf("function");
          answerSettings?.();
          await vi.advanceTimersByTimeAsync(0);
          const latest = usageEvents(collector).at(-1);
          expect(latest?.contextWindowTokens).toBe(1_000_000);
          expect(latest?.contextUsedTokens).toBe(110_000);
        } finally {
          await opened.value.close();
        }
      } finally {
        await adapter.close();
        vi.useRealTimers();
      }
    });

    it("waits for new model settings after a timeout and ignores superseded settings", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const fakeQuery = contextQuery(qoderCnSettings);
      const answerSettings: Array<(settings: unknown) => void> = [];
      const defaultRequest = fakeQuery.request.getMockImplementation();
      fakeQuery.request.mockImplementation(async (request: Record<string, unknown>) => {
        if (request.type === "get_settings") {
          return new Promise<unknown>((resolve) => answerSettings.push(resolve));
        }
        return defaultRequest?.(request);
      });
      const adapter = new QoderAdapter({
        variant: "cn",
        getAvailableModels: async () => [],
        resolveExecutable: () => "D:/tools/qodercli.exe",
        queryFactory: () => fakeQuery,
      });
      try {
        const opened = await adapter.open({
          kind: "create",
          cwd: "D:/project",
          model: encodeQoderModelRef("dfmodel"),
        });
        if (!opened.ok) throw new Error("open failed");
        const collector = new OutputCollector(opened.value.outputs);
        try {
          await vi.advanceTimersByTimeAsync(3_000);
          const before = fakeQuery.getContextUsage.mock.calls.length;
          const selectedPromise = opened.value.execute({
            type: "model.select",
            model: encodeQoderModelRef("gmodel"),
          });
          await vi.advanceTimersByTimeAsync(0);
          expect(answerSettings).toHaveLength(2);
          await vi.advanceTimersByTimeAsync(2_999);
          expect(fakeQuery.getContextUsage).toHaveBeenCalledTimes(before);

          const newModelSettings = {
            applied: { effort: null },
            effective: {
              model: {
                name: "gmodel",
                preferences: { gmodel: { contextWindow: 500_000 } },
              },
            },
          };
          answerSettings[1]?.(newModelSettings);
          await vi.advanceTimersByTimeAsync(0);
          answerSettings[2]?.(newModelSettings);
          await vi.advanceTimersByTimeAsync(0);
          expect((await selectedPromise).ok).toBe(true);
          expect(answerSettings).toHaveLength(4);
          answerSettings[3]?.(newModelSettings);
          await vi.advanceTimersByTimeAsync(0);
          expect(usageEvents(collector).at(-1)?.contextWindowTokens).toBe(500_000);
          expect(usageEvents(collector).at(-1)?.contextUsedTokens).toBe(55_000);

          // The older request must not overwrite the new model's configured window.
          answerSettings[0]?.(qoderCnSettings);
          await vi.advanceTimersByTimeAsync(0);
          const session = opened.value;
          if (!(session instanceof QoderSession)) throw new Error("unexpected session");
          await session.refreshUsage();
          await vi.advanceTimersByTimeAsync(0);
          expect(usageEvents(collector).at(-1)?.contextWindowTokens).toBe(500_000);
          expect(usageEvents(collector).at(-1)?.contextUsedTokens).toBe(55_000);
        } finally {
          await opened.value.close();
        }
      } finally {
        await adapter.close();
        vi.useRealTimers();
      }
    });

    it("keeps the measured percentage but omits the unknown window when get_settings fails", async () => {
      const fakeQuery = contextQuery(new Error("unknown control request: get_settings"));
      const adapter = new QoderAdapter({
        variant: "cn",
        getAvailableModels: async () => [],
        resolveExecutable: () => "D:/tools/qodercli.exe",
        queryFactory: () => fakeQuery,
      });
      const opened = await adapter.open({
        kind: "create",
        cwd: "D:/project",
        model: encodeQoderModelRef("dfmodel"),
      });
      if (!opened.ok) throw new Error("open failed");
      const collector = new OutputCollector(opened.value.outputs);

      try {
        const output = await collector.waitFor(
          (event) => event.kind === "event" && event.event.type === "session.usage.changed",
          1000,
        );
        if (output.kind !== "event" || output.event.type !== "session.usage.changed") {
          throw new Error("unexpected output");
        }
        expect(output.event.usage).toEqual({ contextUsagePercent: 11 });
      } finally {
        await opened.value.close();
        await adapter.close();
      }
    });
  });

  describe("usage enrichment (credits, token exposure, context v2 & catalog fallback)", () => {
    it("defaults EXPOSE_TOKEN_USAGE per variant while respecting explicit overrides", () => {
      expect(qoderEnvironment({}, "global")).toMatchObject({
        [QODER_EXPOSE_TOKEN_USAGE]: "1",
      });
      expect(qoderEnvironment({}, "cn")).toMatchObject({
        [QODERCN_EXPOSE_TOKEN_USAGE]: "1",
      });
      expect(qoderEnvironment({ [QODER_EXPOSE_TOKEN_USAGE]: "0" }, "global")).toMatchObject({
        [QODER_EXPOSE_TOKEN_USAGE]: "0",
      });
      expect(qoderEnvironment({ [QODERCN_EXPOSE_TOKEN_USAGE]: "0" }, "cn")).toMatchObject({
        [QODERCN_EXPOSE_TOKEN_USAGE]: "0",
      });
    });

    it("preserves positive session credits across multi-turn streaming, zero getUsageInfo refreshes, and resume", () => {
      const tracker = new QoderUsageTracker();

      // Startup daemon get_usage_info returns 0; must not lock out streaming credits.
      tracker.observeUsageInfo({ session: { total_credits: 0 } });
      expect(tracker.snapshot()?.totalCredits).toBe(0);

      // Turn 1 streaming credits arrive via message_delta and repeat on assistant with same request_id.
      tracker.observeStreamUsage({ request_id: "req-1", credits: 0.4 });
      tracker.observeAssistant({
        type: "assistant",
        uuid: "asst-1",
        session_id: "sess-1",
        parent_tool_use_id: null,
        message: { role: "assistant", content: [], usage: { request_id: "req-1", credits: 0.4 } },
      } as unknown as SDKAssistantMessage);
      expect(tracker.snapshot()?.totalCredits).toBeCloseTo(0.4, 6);

      // Non-billable request must not inflate session credits.
      tracker.observeStreamUsage({ request_id: "req-free", credits: 0.3, billable: false });
      expect(tracker.snapshot()?.totalCredits).toBeCloseTo(0.4, 6);

      // Turn 1 ends with cumulative total_credits, then async daemon refresh returns 0.
      tracker.observeResult({
        type: "result",
        subtype: "success",
        total_credits: 0.4,
      } as unknown as SDKResultMessage);
      tracker.observeUsageInfo({ session: { total_credits: 0 } });
      expect(tracker.snapshot()?.totalCredits).toBeCloseTo(0.4, 6);

      // Turn 2 streams additional credits on top of confirmed 0.4 and settles at 1.0.
      tracker.observeStreamUsage({ request_id: "req-2", credits: 0.6 });
      expect(tracker.snapshot()?.totalCredits).toBeCloseTo(1.0, 6);
      tracker.observeResult({
        type: "result",
        subtype: "success",
        total_credits: 1.0,
      } as unknown as SDKResultMessage);
      expect(tracker.snapshot()?.totalCredits).toBeCloseTo(1.0, 6);

      // Resumed session starts with historical cumulative credits and advances live.
      const resumed = new QoderUsageTracker();
      resumed.observeUsageInfo({ session: { total_credits: 2.5 } });
      expect(resumed.snapshot()?.totalCredits).toBeCloseTo(2.5, 6);
      resumed.observeStreamUsage({ request_id: "req-3", credits: 0.3 });
      expect(resumed.snapshot()?.totalCredits).toBeCloseTo(2.8, 6);
      resumed.observeResult({
        type: "result",
        subtype: "success",
        total_credits: 2.8,
      } as unknown as SDKResultMessage);
      expect(resumed.snapshot()?.totalCredits).toBeCloseTo(2.8, 6);

      // If result omits total_credits or reports 0 after billable turn credits, preserve them.
      resumed.observeStreamUsage({ request_id: "req-4", credits: 0.2 });
      resumed.observeResult({
        type: "result",
        subtype: "success",
        total_credits: 0,
      } as unknown as SDKResultMessage);
      expect(resumed.snapshot()?.totalCredits).toBeCloseTo(3.0, 6);
      resumed.observeStreamUsage({ request_id: "req-5", credits: 0.5 });
      resumed.observeResult({
        type: "result",
        subtype: "success",
      } as unknown as SDKResultMessage);
      expect(resumed.snapshot()?.totalCredits).toBeCloseTo(3.5, 6);
    });

    it("filters all-zero sentinel token usage while surfacing real tokens, cache hit rate, and reasoning tokens", () => {
      const tracker = new QoderUsageTracker();
      const sentinel = {
        input_tokens: 0,
        output_tokens: 0,
        cache_read_input_tokens: 0,
        cache_creation_input_tokens: 0,
      };
      tracker.observeAssistant({
        type: "assistant",
        uuid: "asst-zero",
        session_id: "sess-1",
        parent_tool_use_id: null,
        message: { role: "assistant", content: [], usage: sentinel },
      } as unknown as SDKAssistantMessage);
      tracker.observeResult({
        type: "result",
        subtype: "success",
        usage: { ...sentinel, context_usage_ratio: 0.082 },
      } as unknown as SDKResultMessage);

      const filtered = tracker.snapshot();
      expect(Object.keys(filtered ?? {})).toEqual(["contextUsagePercent"]);
      expect(filtered?.contextUsagePercent).toBeCloseTo(8.2, 6);

      // Real Anthropic-shaped usage with cache read exceeding uncached input and thinking tokens.
      tracker.observeStreamUsage({
        request_id: "req-real",
        input_tokens: 1_000,
        cache_read_input_tokens: 15_000,
        cache_creation_input_tokens: 4_000,
        output_tokens: 250,
        output_tokens_details: { thinking_tokens: 100 },
      });
      // Repeated assistant snapshot for the same request_id must not double-count.
      tracker.observeAssistant({
        type: "assistant",
        uuid: "asst-real",
        session_id: "sess-1",
        parent_tool_use_id: null,
        message: {
          role: "assistant",
          id: "msg-real",
          content: [],
          usage: {
            request_id: "req-real",
            input_tokens: 1_000,
            cache_read_input_tokens: 15_000,
            cache_creation_input_tokens: 4_000,
            output_tokens: 250,
            output_tokens_details: { thinking_tokens: 100 },
          },
        },
      } as unknown as SDKAssistantMessage);

      const realSnap = tracker.snapshot();
      expect(realSnap).toMatchObject({
        inputTokens: 1_000,
        outputTokens: 250,
        totalTokens: 1_250,
        cachedInputTokens: 15_000,
        cacheWriteInputTokens: 4_000,
        reasoningOutputTokens: 100,
        cacheHitRatePercent: 75,
        sessionCacheUsage: { inputTokens: 20_000, cachedInputTokens: 15_000 },
      });
    });

    it("prefers session control get_usage_info and get_context_usage_v2, falling back cleanly", async () => {
      const fakeQuery = new FakeQoderQuery();
      fakeQuery.request.mockImplementation(async (req: Record<string, unknown>) => {
        if (req.type === "get_usage_info") {
          return {
            usage: { userQuota: { percentage: 15, used: 15, total: 100 } },
            session: { total_credits: 1.75, model_usage: {} },
          };
        }
        if (req.type === "get_context_usage_v2") {
          return {
            summary: {
              model: "smodel",
              window: { sizeTokens: 200_000, usedTokens: 16_400, usedPercentage: 8.2 },
            },
          };
        }
        return {};
      });
      const getUsageInfo = vi.fn(async () => ({
        session: { total_credits: 0, model_usage: {} },
      }));
      fakeQuery.getUsageInfo = getUsageInfo;

      const adapter = new QoderAdapter({
        getAvailableModels: async () => [],
        resolveExecutable: () => "/test/qodercli",
        queryFactory: () => fakeQuery,
      });
      const opened = await adapter.open({ kind: "create", cwd: "/workspace" });
      if (!opened.ok) throw new Error("open failed");
      const collector = new OutputCollector(opened.value.outputs);

      try {
        const output = await collector.waitFor(
          (event) =>
            event.kind === "event" &&
            event.event.type === "session.usage.changed" &&
            event.event.usage?.totalCredits === 1.75 &&
            event.event.usage?.contextWindowTokens === 200_000,
          1000,
        );
        if (output.kind !== "event" || output.event.type !== "session.usage.changed") {
          throw new Error("unexpected output");
        }
        expect(output.event.usage).toMatchObject({
          totalCredits: 1.75,
          contextWindowTokens: 200_000,
          contextUsedTokens: 16_400,
          contextUsagePercent: 8.2,
        });
        expect(fakeQuery.getContextUsage).not.toHaveBeenCalled();
        expect(getUsageInfo).not.toHaveBeenCalled();
      } finally {
        await opened.value.close();
        await adapter.close();
      }
    });

    it("falls back to v1 getContextUsage, model catalog context window, and getUsageInfo when control requests fail", async () => {
      const fakeQuery = new FakeQoderQuery();
      fakeQuery.request.mockImplementation(async (req: Record<string, unknown>) => {
        if (req.type === "get_context_usage_v2") {
          throw new Error("Context usage V2 is disabled.");
        }
        if (req.type === "get_usage_info") {
          throw new Error("Unsupported control request: get_usage_info");
        }
        if (req.type === "get_settings") {
          return { effective: { model: { name: "smodel", preferences: {} } } };
        }
        return {};
      });
      fakeQuery.getContextUsage.mockResolvedValue({
        model: "smodel",
        contextWindow: { usedPercentage: 8.2 },
      });
      const getUsageInfo = vi.fn(async () => ({
        session: { total_credits: 0.9 },
      }));
      fakeQuery.getUsageInfo = getUsageInfo;

      const adapter = new QoderAdapter({
        getAvailableModels: async () => [
          {
            value: "smodel",
            displayName: "SModel",
            description: "Test model",
            defaultContextWindow: 200_000,
            maxInputTokens: 180_000,
          },
        ],
        resolveExecutable: () => "/test/qodercli",
        queryFactory: () => fakeQuery,
      });
      const opened = await adapter.open({
        kind: "create",
        cwd: "/workspace",
        model: encodeQoderModelRef("smodel"),
      });
      if (!opened.ok) throw new Error("open failed");
      const collector = new OutputCollector(opened.value.outputs);

      try {
        const output = await collector.waitFor(
          (event) =>
            event.kind === "event" &&
            event.event.type === "session.usage.changed" &&
            event.event.usage?.contextWindowTokens === 200_000 &&
            event.event.usage?.totalCredits === 0.9,
          1000,
        );
        if (output.kind !== "event" || output.event.type !== "session.usage.changed") {
          throw new Error("unexpected output");
        }
        expect(output.event.usage).toMatchObject({
          contextUsagePercent: 8.2,
          contextWindowTokens: 200_000,
          contextUsedTokens: 16_400,
          totalCredits: 0.9,
        });
        expect(fakeQuery.getContextUsage).toHaveBeenCalled();
        expect(getUsageInfo).toHaveBeenCalled();
      } finally {
        await opened.value.close();
        await adapter.close();
      }
    });

    it("emits deduplicated usage.request and usage.request.timing from streaming deltas without emitting on zero sentinels", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(1_700_000_000_000);
      const fakeQuery = new FakeQoderQuery();
      const adapter = new QoderAdapter({
        getAvailableModels: async () => [],
        resolveExecutable: () => "/test/qodercli",
        queryFactory: () => fakeQuery,
      });
      const opened = await adapter.open({ kind: "create", cwd: "/workspace" });
      if (!opened.ok) throw new Error("open failed");
      const collector = new OutputCollector(opened.value.outputs);

      try {
        const turnId = hostTurnIdSchema.parse("turn-meter-1");
        await opened.value.execute({
          type: "turn.start",
          turnId,
          input: [{ type: "text", text: "Hi" }],
        });

        fakeQuery.push({
          type: "stream_event",
          parent_tool_use_id: null,
          event: {
            type: "message_start",
            message: {
              id: "msg-1",
              model: "smodel",
              usage: {
                request_id: "req-stream-1",
                input_tokens: 0,
                output_tokens: 0,
                cache_read_input_tokens: 0,
                cache_creation_input_tokens: 0,
              },
            },
          },
        } as unknown as SDKMessage);
        await new Promise((resolve) => setImmediate(resolve));

        vi.setSystemTime(1_700_000_000_500);
        fakeQuery.push({
          type: "stream_event",
          parent_tool_use_id: null,
          event: {
            type: "content_block_delta",
            delta: { type: "text_delta", text: "Hello" },
          },
        } as unknown as SDKMessage);
        await collector.waitFor(
          (event) => event.kind === "event" && event.event.type === "item.updated",
          1000,
        );

        vi.setSystemTime(1_700_000_001_500);
        fakeQuery.push({
          type: "stream_event",
          parent_tool_use_id: null,
          event: {
            type: "message_delta",
            usage: {
              request_id: "req-stream-1",
              input_tokens: 2_000,
              cache_read_input_tokens: 16_000,
              cache_creation_input_tokens: 2_000,
              output_tokens: 100,
              credits: 0.45,
              context_usage_ratio: 0.1,
            },
          },
        } as unknown as SDKMessage);

        // Trailing assistant snapshot with all-zero sentinel must not emit a second request or zero out tokens.
        fakeQuery.push({
          type: "assistant",
          uuid: "asst-1",
          session_id: "sess-1",
          parent_tool_use_id: null,
          message: {
            id: "msg-1",
            role: "assistant",
            model: "smodel",
            content: [{ type: "text", text: "Hello" }],
            usage: {
              request_id: "req-stream-1",
              input_tokens: 0,
              output_tokens: 0,
              cache_read_input_tokens: 0,
              cache_creation_input_tokens: 0,
            },
          },
        } as unknown as SDKMessage);

        fakeQuery.push({
          type: "result",
          subtype: "success",
          total_credits: 0.45,
          usage: {
            input_tokens: 2_000,
            cache_read_input_tokens: 16_000,
            cache_creation_input_tokens: 2_000,
            output_tokens: 100,
            context_usage_ratio: 0.1,
          },
        } as unknown as SDKMessage);

        await collector.waitFor(
          (event) => event.kind === "event" && event.event.type === "turn.completed",
          1000,
        );

        const requestEvents = collector.outputs.flatMap((output) =>
          output.kind === "event" && output.event.type === "usage.request" ? [output.event] : [],
        );
        const timingEvents = collector.outputs.flatMap((output) =>
          output.kind === "event" && output.event.type === "usage.request.timing"
            ? [output.event]
            : [],
        );
        const historyEvents = collector.outputs.filter(
          (output) => output.kind === "event" && output.event.type === "usage.history",
        );

        expect(requestEvents).toEqual([
          {
            type: "usage.request",
            request: {
              requestId: "req-stream-1",
              model: "smodel",
              inputTokens: 20_000,
              cachedInputTokens: 16_000,
              cacheWriteInputTokens: 2_000,
              outputTokens: 100,
              startedAtMs: 1_700_000_000_500,
              completedAtMs: 1_700_000_001_500,
            },
          },
        ]);
        expect(timingEvents).toEqual([
          {
            type: "usage.request.timing",
            turnId,
            timing: {
              requestId: "req-stream-1",
              requestStartedAtMs: 1_700_000_000_000,
              timeToFirstOutputMs: 500,
            },
          },
        ]);
        expect(historyEvents).toHaveLength(0);
      } finally {
        await opened.value.close();
        await adapter.close();
        vi.useRealTimers();
      }
    });

    it("emits usage.request tokens without timing when no text or thinking delta was observed", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(1_700_000_000_000);
      const fakeQuery = new FakeQoderQuery();
      const adapter = new QoderAdapter({
        getAvailableModels: async () => [],
        resolveExecutable: () => "/test/qodercli",
        queryFactory: () => fakeQuery,
      });
      const opened = await adapter.open({ kind: "create", cwd: "/workspace" });
      if (!opened.ok) throw new Error("open failed");
      const collector = new OutputCollector(opened.value.outputs);

      try {
        const turnId = hostTurnIdSchema.parse("turn-meter-tool-only");
        await opened.value.execute({
          type: "turn.start",
          turnId,
          input: [{ type: "text", text: "Run a tool" }],
        });

        fakeQuery.push({
          type: "stream_event",
          parent_tool_use_id: null,
          event: {
            type: "message_start",
            message: {
              id: "msg-tool-1",
              model: "smodel",
              usage: {
                request_id: "req-tool-only-1",
                input_tokens: 0,
                output_tokens: 0,
              },
            },
          },
        } as unknown as SDKMessage);
        await new Promise((resolve) => setImmediate(resolve));

        // Tool-call input JSON delta only: no text_delta or thinking_delta, so firstOutputAtMs stays unset.
        vi.setSystemTime(1_700_000_001_500);
        fakeQuery.push({
          type: "stream_event",
          parent_tool_use_id: null,
          event: {
            type: "content_block_delta",
            delta: { type: "input_json_delta", partial_json: '{"cmd":"ls"}' },
          },
        } as unknown as SDKMessage);

        vi.setSystemTime(1_700_000_002_000);
        fakeQuery.push({
          type: "stream_event",
          parent_tool_use_id: null,
          event: {
            type: "message_delta",
            usage: {
              request_id: "req-tool-only-1",
              input_tokens: 1_500,
              output_tokens: 80,
            },
          },
        } as unknown as SDKMessage);

        fakeQuery.push({
          type: "result",
          subtype: "success",
          usage: {
            input_tokens: 1_500,
            output_tokens: 80,
          },
        } as unknown as SDKMessage);

        await collector.waitFor(
          (event) => event.kind === "event" && event.event.type === "turn.completed",
          1000,
        );

        const requestEvents = collector.outputs.flatMap((output) =>
          output.kind === "event" && output.event.type === "usage.request" ? [output.event] : [],
        );
        const timingEvents = collector.outputs.flatMap((output) =>
          output.kind === "event" && output.event.type === "usage.request.timing"
            ? [output.event]
            : [],
        );

        expect(requestEvents).toEqual([
          {
            type: "usage.request",
            request: {
              requestId: "req-tool-only-1",
              model: "smodel",
              inputTokens: 1_500,
              outputTokens: 80,
            },
          },
        ]);
        expect(timingEvents).toEqual([]);
      } finally {
        await opened.value.close();
        await adapter.close();
        vi.useRealTimers();
      }
    });
  });
});
