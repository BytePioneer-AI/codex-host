import { EventEmitter } from "node:events";
import { createHmac } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";

import { describe, expect, it, vi } from "vitest";

import {
  OmpRpcSession,
  ompRpcProcessCommand,
  type OmpRpcProcessAdapter,
  type OmpTurnEvent,
} from "../src/omp-rpc-session.js";
import { parseOmpForm } from "../src/omp-form.js";
import { hookStatus, ompHookSource } from "../src/omp-native-extension.js";
import { OmpSubagentLifecycle } from "../src/omp-subagent-lifecycle.js";
import type { HostEvent } from "@codexhost/harness-adapter";
import { hostItemIdSchema, hostTurnIdSchema } from "@codexhost/shared-contracts";

class FakeOmpProcess extends EventEmitter {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly pid = 45_001;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  readonly commands: Record<string, unknown>[] = [];
  handleCommand: ((command: Record<string, unknown>) => boolean) | null = null;
  promptHandler: ((command: Record<string, unknown>) => void) | null = null;
  abortHandler: ((command: Record<string, unknown>) => void) | null = null;
  messages: unknown[] = [];
  stateOverrides: Record<string, unknown> = {};
  #buffer = "";
  #sessionId = "omp-session";

  constructor(
    readonly compactMode: "complete" | "stalled" = "complete",
    readonly sessionFile?: string,
    readonly terminalMessageMode: "none" | "replay" | "fallback" | "approval" = "none",
    readonly toolFrameMode:
      "none" | "async-job" | "frame-gaps" | "unknown-update" | "malformed-update" = "none",
    readonly onPrompt?: (process: FakeOmpProcess) => void,
    readonly interactionOverrides: Record<string, unknown> = {},
    readonly subagentSubscriptionMode: "gated" | "unsupported" = "gated",
  ) {
    super();
    this.stdin.on("data", (chunk: Buffer) => {
      this.#buffer += chunk.toString("utf8");
      let newline = this.#buffer.indexOf("\n");
      while (newline >= 0) {
        const frame = this.#buffer.slice(0, newline);
        this.#buffer = this.#buffer.slice(newline + 1);
        if (frame.length > 0) this.#handle(JSON.parse(frame) as Record<string, unknown>);
        newline = this.#buffer.indexOf("\n");
      }
    });
    this.stdin.once("finish", () => {
      this.exitCode = 0;
      this.stdout.end();
      this.stderr.end();
      this.emit("exit", 0, null);
    });
    queueMicrotask(() => {
      this.#output({ type: "ready", protocolVersion: 1, supportedProtocolVersions: [1, 2] });
      this.emit("spawn");
    });
  }

  #output(value: Record<string, unknown>): void {
    this.stdout.write(`${JSON.stringify(value)}\n`);
  }

  // Mirrors the real RPC server: subagent frames stay silent until the client
  // subscribes, so the mock cannot hand out frames the server would never send.
  #subagentSubscription: "off" | "progress" | "events" = "off";

  #subagentFramesSubscribed(): boolean {
    return this.#subagentSubscription !== "off";
  }

  sendFrame(value: Record<string, unknown>): void {
    this.#output(value);
  }

  #response(command: Record<string, unknown>, data: Record<string, unknown> = {}): void {
    this.#output({ id: command.id, type: "response", command: command.type, success: true, data });
  }

  #state(): Record<string, unknown> {
    return {
      model: {
        provider: "synthetic",
        id: "omp-model",
        reasoning: true,
        thinking: { efforts: ["low", "high"] },
      },
      thinkingLevel: "high",
      isStreaming: false,
      contextUsage: { tokens: 4, contextWindow: 100 },
      sessionId: this.#sessionId,
      ...(this.sessionFile ? { sessionFile: this.sessionFile } : {}),
      ...this.stateOverrides,
    };
  }

  #toolFrames(mode: "async-job" | "frame-gaps" | "unknown-update" | "malformed-update"): void {
    if (mode === "malformed-update") {
      // A frame with no call id stays a protocol fault, not a tolerated frame.
      this.#output({ type: "tool_execution_update", partialResult: { progress: 1 } });
      return;
    }
    if (mode === "async-job") {
      // Mirrors OMP's contract for background jobs: the end that reports a
      // still-running job is followed by updates and a second terminal end.
      this.#output({
        type: "tool_execution_start",
        toolCallId: "async-tool",
        toolName: "task",
        args: { i: "spawn scouts" },
      });
      this.#output({
        type: "tool_execution_end",
        toolCallId: "async-tool",
        toolName: "task",
        result: { async: { state: "running" } },
        isError: false,
      });
      this.#output({
        type: "tool_execution_update",
        toolCallId: "async-tool",
        partialResult: { async: { state: "completed" } },
      });
      this.#output({
        type: "tool_execution_end",
        toolCallId: "async-tool",
        toolName: "task",
        result: { async: { state: "completed" } },
        isError: false,
      });
      return;
    }
    if (mode === "frame-gaps") {
      // Missing `partialResult` and missing `isError` are tolerated.
      this.#output({
        type: "tool_execution_start",
        toolCallId: "gap-tool",
        toolName: "bash",
        args: {},
      });
      this.#output({ type: "tool_execution_update", toolCallId: "gap-tool" });
      this.#output({
        type: "tool_execution_end",
        toolCallId: "gap-tool",
        toolName: "bash",
        result: { content: [{ type: "text", text: "done" }] },
      });
      return;
    }
    // A call this Turn never started must not kill the Turn.
    this.#output({
      type: "tool_execution_update",
      toolCallId: "never-started",
      partialResult: { progress: 1 },
    });
  }

  #handle(command: Record<string, unknown>): void {
    this.commands.push(command);
    if (this.handleCommand?.(command)) return;
    if (command.type === "abort" && this.abortHandler) return this.abortHandler(command);
    if (command.type === "extension_ui_response") {
      if (this.terminalMessageMode === "approval") {
        const message = {
          role: "assistant",
          responseId: "assistant-1",
          content: [{ type: "text", text: "PONG" }],
        };
        this.#output({ type: "message_start", message });
        this.#output({
          type: "message_update",
          message,
          assistantMessageEvent: { type: "text_delta", delta: "PONG" },
        });
        this.#output({ type: "message_end", message: { ...message, stopReason: "stop" } });
        this.#output({ type: "agent_end", isTerminal: true });
      }
      return;
    }
    if (command.type === "set_subagent_subscription") {
      if (this.subagentSubscriptionMode === "unsupported") {
        this.#output({
          id: command.id,
          type: "response",
          command: command.type,
          success: false,
          error: `Unknown command: ${command.type}`,
        });
        return;
      }
      const level = command.level;
      if (level === "off" || level === "progress" || level === "events") {
        this.#subagentSubscription = level;
      }
      return this.#response(command, { level: this.#subagentSubscription });
    }
    if (command.type === "negotiate_protocol")
      return this.#response(command, { protocolVersion: 2 });
    if (command.type === "get_state") return this.#response(command, this.#state());
    if (command.type === "get_messages")
      return this.#response(command, { messages: this.messages });
    if (command.type === "get_subagent_messages") {
      return this.#response(command, {
        sessionFile: "/tmp/subagent.jsonl",
        fromByte: command.fromByte ?? 0,
        nextByte: 42,
        reset: false,
        entries: [],
        messages: [],
      });
    }
    if (command.type === "branch") {
      this.#sessionId = "omp-forked-session";
      return this.#response(command, { text: "", cancelled: false });
    }
    if (command.type === "compact") {
      this.#output({ type: "compaction_start", reason: "manual" });
      if (this.compactMode === "stalled") return;
      queueMicrotask(() => {
        this.#output({
          type: "compaction_end",
          reason: "manual",
          result: {
            summary: "Synthetic manual summary",
            firstKeptEntryId: "user-1",
            tokensBefore: 100,
            estimatedTokensAfter: 20,
          },
          aborted: false,
        });
        this.#response(command, {
          summary: "Synthetic manual summary",
          firstKeptEntryId: "user-1",
          tokensBefore: 100,
          estimatedTokensAfter: 20,
        });
      });
      return;
    }
    if (command.type === "prompt") {
      if (this.promptHandler) return this.promptHandler(command);
      this.#response(command);
      queueMicrotask(() => {
        if (this.toolFrameMode !== "none") this.#toolFrames(this.toolFrameMode);
        this.onPrompt?.(this);
        if (this.terminalMessageMode === "approval") {
          this.#output({
            type: "extension_ui_request",
            id: "approval-1",
            method: "select",
            title: "Approve write?",
            options: ["Approve", "Deny"],
            ...this.interactionOverrides,
          });
          return;
        }
        if (this.#subagentFramesSubscribed()) {
          this.#output({
            type: "subagent_lifecycle",
            payload: {
              id: "subagent-1",
              index: 0,
              agent: "task",
              agentSource: "bundled",
              status: "started",
              description: "Inspect the repository",
              sessionFile: "/tmp/subagent.jsonl",
              parentToolCallId: "tool-1",
            },
          });
          this.#output({
            type: "subagent_progress",
            payload: {
              index: 0,
              agent: "task",
              agentSource: "bundled",
              task: "Inspect the repository",
              progress: { id: "subagent-1", status: "running", recentOutput: [] },
              parentToolCallId: "tool-1",
              sessionFile: "/tmp/subagent.jsonl",
            },
          });
        }
        const message = {
          role: "assistant",
          responseId: "assistant-1",
          content: [{ type: "text", text: "PONG" }],
        };
        this.#output({ type: "message_start", message });
        if (this.terminalMessageMode !== "fallback") {
          this.#output({
            type: "message_update",
            message,
            assistantMessageEvent: { type: "text_delta", delta: "PONG" },
          });
          this.#output({ type: "message_end", message: { ...message, stopReason: "stop" } });
        }
        if (this.#subagentFramesSubscribed()) {
          this.#output({
            type: "subagent_lifecycle",
            payload: {
              id: "subagent-1",
              index: 0,
              agent: "task",
              agentSource: "bundled",
              status: "completed",
              parentToolCallId: "tool-1",
            },
          });
        }
        this.#output({
          type: "agent_end",
          isTerminal: true,
          ...(this.terminalMessageMode !== "none"
            ? {
                messages: [
                  {
                    role: "assistant",
                    responseId: "assistant-before-final",
                    content: [{ type: "text", text: "Earlier tool setup" }],
                    stopReason: "toolUse",
                  },
                  { ...message, stopReason: "stop" },
                ],
              }
            : {}),
        });
      });
      return;
    }
    this.#response(command);
  }
}

const codexModel = { provider: "openai-codex", api: "openai-codex-responses", id: "gpt-fixture" };

/** Run the shipped extension against OMP's public event and RPC UI contracts. */
function hookProcess(child: FakeOmpProcess, version = "19.4.1") {
  type Handler = (event: Record<string, unknown>, context: object) => Promise<unknown> | void;
  const handlers = new Map<string, Handler>();
  let request = 0;
  const context = {
    mode: "rpc",
    agent: { kind: "main" },
    model: codexModel,
    sessionManager: {
      getSessionId: () => child.stateOverrides.sessionId ?? "omp-session",
      getSessionFile: () => child.sessionFile,
      ensureOnDisk: vi.fn(async () => {}),
    },
    ui: {
      setStatus: (statusKey: string, statusText: string) =>
        child.sendFrame({
          type: "extension_ui_request",
          method: "setStatus",
          statusKey,
          statusText,
        }),
      input: async (title: string, placeholder: string) => {
        const id = `hook-${++request}`;
        child.sendFrame({ type: "extension_ui_request", method: "input", title, placeholder, id });
        const reply = child.commands.find((frame) => frame.id === id);
        return reply?.value;
      },
    },
  };
  const adapter: OmpRpcProcessAdapter = {
    spawn({ environment }) {
      const install = new Function(
        "createHmac",
        "process",
        ompHookSource
          .replace('import { createHmac } from "node:crypto";', "")
          .replace("export default function", "return function"),
      )(createHmac, { env: environment });
      install({
        pi: { VERSION: version },
        on: (name: string, handler: Handler) => handlers.set(name, handler),
      });
      queueMicrotask(() => handlers.get("session_start")?.({}, context));
      return child as never;
    },
  };
  return {
    adapter,
    context,
    async payload(model: Record<string, unknown>, body: Record<string, unknown>, extra = {}) {
      return (
        (await handlers.get("before_provider_request")?.(
          { payload: body },
          { ...context, model, ...extra },
        )) ?? body
      );
    },
    beforePrompt: () => handlers.get("before_agent_start")?.({ reason: "prompt" }, context),
  };
}

describe("OMP RPC session", () => {
  it("includes Off alongside model efforts in the catalog and effective session", async () => {
    const child = new FakeOmpProcess();
    child.stateOverrides = { thinkingLevel: "off" };
    child.handleCommand = (command) => {
      if (command.type !== "get_available_models") return false;
      child.sendFrame({
        type: "response",
        id: command.id,
        command: command.type,
        success: true,
        data: {
          models: [
            { id: "reasoning", thinking: { efforts: ["low", "high"] } },
            { id: "duplicate", thinking: { efforts: ["off", "low", "low"] } },
            { id: "empty", thinking: { efforts: [] } },
            { id: "unreported" },
          ].map((model) => ({ provider: "synthetic", reasoning: true, ...model })),
        },
      });
      return true;
    };
    const session = new OmpRpcSession({ cwd: "/synthetic" }, { spawn: () => child as never });
    try {
      await session.start();
      const models = await session.getAvailableModels();
      expect(models.map((model) => model.supportedThinkingOptionIds)).toEqual([
        ["off", "low", "high"],
        ["off", "low"],
        ["off"],
        undefined,
      ]);
      await expect(session.getAvailableThinkingLevels()).resolves.toEqual(["off", "low", "high"]);
    } finally {
      await session.close();
    }
  });

  async function duringStreamingTurn(
    child: FakeOmpProcess,
    session: OmpRpcSession,
    inspect: () => Promise<void>,
  ) {
    child.promptHandler = (command) => {
      child.stateOverrides.isStreaming = true;
      child.sendFrame({ type: "response", id: command.id, command: "prompt", success: true });
      child.sendFrame({ type: "agent_start" });
    };
    const turn = session.runTurn("work", () => undefined);
    try {
      await inspect();
    } finally {
      child.stateOverrides.isStreaming = false;
      child.sendFrame({
        type: "agent_end",
        isTerminal: true,
        messages: [{ role: "assistant", content: [{ type: "text", text: "Done" }] }],
      });
      await turn;
    }
  }

  it("scopes explicit Fast to the actual main-agent route and restores native traffic on Off", async () => {
    const child = new FakeOmpProcess();
    child.stateOverrides = { model: codexModel, fastModeActive: true, fastModeEnabled: true };
    const hook = hookProcess(child);
    const session = new OmpRpcSession({ cwd: "/synthetic" }, hook.adapter);
    const native = {
      model: codexModel.id,
      service_tier: "ultrafast",
      reasoning: { effort: "high" },
    };
    try {
      await session.start();
      expect(session.speedAvailable).toBe(true);
      expect(session.state.serviceTier).toBeUndefined();
      expect(await hook.payload(codexModel, native)).toBe(native);
      const selecting = session.selectSpeed("priority");
      await expect(session.runTurn("too early", () => undefined)).rejects.toThrow(
        "active operation",
      );
      await expect(selecting).resolves.toMatchObject({
        fastModeEnabled: true,
        serviceTier: "priority",
      });
      expect(await hook.payload(codexModel, native)).toEqual({
        ...native,
        service_tier: "priority",
      });
      for (const other of [
        { provider: "openai" },
        { api: "openai-responses" },
        { baseUrl: "https://other.invalid" },
        { providerType: "other" },
        { transport: "pi-native" },
        { serviceTiers: ["ultrafast"] },
        { id: "not-gpt" },
        { requestModelId: "other" },
      ]) {
        expect(await hook.payload({ ...codexModel, ...other }, native)).toBe(native);
      }
      expect(await hook.payload(codexModel, native, { agent: { kind: "sub" } })).toBe(native);
      const rewired = { ...native, model: "another-wire-target" };
      expect(await hook.payload(codexModel, rewired)).toBe(rewired);
      await session.selectSpeed(null);
      expect(session.state.serviceTier).toBeUndefined();
      expect(await hook.payload(codexModel, native)).toBe(native);
      expect(child.commands.some(({ type }) => type === "prompt" || type === "set_fast_mode")).toBe(
        false,
      );
    } finally {
      await session.close();
    }
  });

  it.each([false, true])(
    "pins requests to their Turn's admitted speed (Fast: %s)",
    async (fast) => {
      const child = new FakeOmpProcess();
      child.stateOverrides = { model: codexModel };
      const hook = hookProcess(child);
      const session = new OmpRpcSession({ cwd: "/synthetic" }, hook.adapter);
      const payload = { model: codexModel.id, service_tier: "default" };
      const priorityPayload = { ...payload, service_tier: "priority" };
      try {
        await session.start();
        if (fast) await session.selectSpeed("priority");
        await duringStreamingTurn(child, session, async () => {
          const admitted = fast ? priorityPayload : payload;
          for (const next of [!fast, fast, !fast]) {
            const state = await session.selectSpeed(next ? "priority" : null);
            expect(state.serviceTier).toBe(next ? "priority" : undefined);
            expect(await hook.payload(codexModel, payload)).toEqual(admitted);
          }
          const tool = { toolName: "read", toolCallId: "file" };
          child.sendFrame({ type: "tool_execution_start", ...tool, args: {} });
          child.sendFrame({ type: "tool_execution_end", ...tool, result: {}, isError: false });
          await session.steer("also check the result");
          expect(await hook.payload(codexModel, payload)).toEqual(admitted);
        });
        await duringStreamingTurn(child, session, async () => {
          expect(await hook.payload(codexModel, payload)).toEqual(fast ? payload : priorityPayload);
        });
      } finally {
        await session.close();
      }
    },
  );

  it.each(["route", "native command"])(
    "revokes Fast after a mid-Turn %s change",
    async (change) => {
      const child = new FakeOmpProcess();
      child.stateOverrides = { model: codexModel };
      const hook = hookProcess(child);
      const session = new OmpRpcSession({ cwd: "/synthetic" }, hook.adapter);
      const payload = { model: codexModel.id };
      try {
        await session.start();
        await session.selectSpeed("priority");
        await duringStreamingTurn(child, session, async () => {
          if (change === "route") {
            child.stateOverrides.model = { ...codexModel, baseUrl: "https://other.invalid" };
            await expect(session.selectSpeed(null)).rejects.toThrow("target changed");
          } else {
            await session.steer("/fast off");
            await expect(session.selectSpeed("priority")).rejects.toThrow("active operation");
          }
          expect(await hook.payload(codexModel, payload)).toBe(payload);
          expect(session.state.serviceTier).toBeUndefined();
        });
      } finally {
        await session.close();
      }
    },
  );

  it("fails an owned Fast request on control timeout without faulting unrelated traffic", async () => {
    const child = new FakeOmpProcess();
    child.stateOverrides = { model: codexModel };
    const hook = hookProcess(child);
    const onFault = vi.fn();
    const session = new OmpRpcSession({ cwd: "/synthetic", onFault }, hook.adapter);
    const unresponsive = {
      ui: {
        ...hook.context.ui,
        input: (
          _title: string,
          _scope: string,
          options: { timeout: number; onTimeout(): void },
        ) => {
          expect(options.timeout).toBeGreaterThan(0);
          expect(options.timeout).toBeLessThan(10_000);
          options.onTimeout();
        },
      },
    };
    try {
      await session.start();
      await session.selectSpeed("priority");
      const body = { model: codexModel.id };
      expect(
        await hook.payload({ ...codexModel, baseUrl: "https://other.invalid" }, body, unresponsive),
      ).toBe(body);
      expect(onFault).not.toHaveBeenCalled();
      expect(await hook.payload(codexModel, body, unresponsive)).toBe(body);
      expect(session.state.serviceTier).toBeUndefined();
      expect(onFault).toHaveBeenCalledWith(expect.objectContaining({ kind: "protocolError" }));
    } finally {
      await session.close();
    }
  });

  it.each([
    ["old OMP", "19.4.0", codexModel],
    ["no API", "19.4.1", { ...codexModel, api: undefined }],
    ["non-GPT wire alias", "19.4.1", { ...codexModel, requestModelId: "foreign" }],
    [
      "tier unavailable to one account",
      "19.4.1",
      { ...codexModel, accountAccess: { a: { serviceTiers: ["default"] } } },
    ],
    ["non-Codex backend", "19.4.1", { ...codexModel, providerType: "other" }],
  ] as const)("refuses an unprovable Fast selection: %s", async (_reason, version, model) => {
    const child = new FakeOmpProcess();
    child.stateOverrides = { model };
    const hook = hookProcess(child, version);
    const session = new OmpRpcSession({ cwd: "/synthetic" }, hook.adapter);
    try {
      await session.start();
      child.sendFrame({
        type: "extension_ui_request",
        method: "setStatus",
        statusKey: hookStatus,
        statusText: "ready",
      });
      await expect(session.selectSpeed("priority")).rejects.toThrow();
      expect(session.state.serviceTier).toBeUndefined();
      expect(child.commands.some(({ type }) => type === "prompt" || type === "set_fast_mode")).toBe(
        false,
      );
    } finally {
      await session.close();
    }
  });

  it("publishes first real admission only after the native session is durable", async () => {
    const child = new FakeOmpProcess("complete", "/reserved.jsonl");
    const hook = hookProcess(child);
    const session = new OmpRpcSession({ cwd: "/synthetic" }, hook.adapter);
    try {
      await session.start();
      expect(hook.context.sessionManager.ensureOnDisk).not.toHaveBeenCalled();
      child.promptHandler = (command) => {
        void Promise.resolve(hook.beforePrompt()).then(() => {
          child.sendFrame({ id: command.id, type: "response", command: "prompt", success: true });
          child.sendFrame({ type: "agent_start" });
          const message = {
            role: "assistant",
            responseId: "answer",
            content: [{ type: "text", text: "OK" }],
          };
          child.sendFrame({ type: "message_start", message });
          child.sendFrame({
            type: "message_update",
            message,
            assistantMessageEvent: { type: "text_delta", delta: "OK" },
          });
          child.sendFrame({ type: "message_end", message: { ...message, stopReason: "stop" } });
          child.sendFrame({ type: "agent_end", isTerminal: true });
        });
      };
      const onEvent = vi.fn();
      await session.runTurn("first real turn", onEvent);
      expect(hook.context.sessionManager.ensureOnDisk).toHaveBeenCalledOnce();
      expect(onEvent).toHaveBeenCalledWith({ type: "agent.started" });
    } finally {
      await session.close();
    }
  });
  it("reads a user command's resulting state from settlement, never its output", async () => {
    const process = new FakeOmpProcess();
    process.stateOverrides = { model: codexModel };
    const session = new OmpRpcSession({ cwd: "/synthetic" }, hookProcess(process).adapter);
    process.promptHandler = (command) => {
      Object.assign(process.stateOverrides, { fastModeEnabled: true, fastModeActive: true });
      process.sendFrame({ type: "command_output", text: "Fast mode is off." });
      process.sendFrame({
        type: "response",
        id: command.id,
        command: "prompt",
        success: true,
        data: { agentInvoked: false },
      });
    };
    try {
      await session.start();
      const turn = session.runTurn("/my-command", () => undefined);
      await expect(turn).resolves.toMatchObject({ text: "Fast mode is off.", agentInvoked: false });
      expect(session.state.serviceTier).toBeUndefined();
      process.stateOverrides.hasPendingAsyncWork = true;
      await expect(session.selectSpeed(null)).rejects.toThrow("not idle");
      expect(process.commands.filter((c) => c.type === "prompt").map((c) => c.message)).toEqual([
        "/my-command",
      ]);
      expect(
        process.commands.some((c) => c.type === "get_entries" || c.type === "set_fast_mode"),
      ).toBe(false);
    } finally {
      await session.close();
    }
  });

  it.each([
    { name: "tool block alone", events: [{ type: "toolcall_start" }], timed: false },
    {
      name: "empty text block",
      events: [{ type: "text_start" }],
      timed: false,
    },
    {
      name: "assembled arguments",
      events: [
        { type: "toolcall_start" },
        { type: "toolcall_delta", delta: '{"path":"file"}' },
        { type: "toolcall_end" },
        { type: "text_delta", delta: "later text" },
      ],
      timed: false,
    },
    {
      name: "completed tool before text",
      events: [
        { type: "toolcall_start" },
        { type: "toolcall_end" },
        { type: "text_delta", delta: "later text" },
      ],
      timed: false,
    },
    {
      name: "incremental arguments",
      events: [
        { type: "toolcall_start" },
        { type: "toolcall_delta", delta: '{"path":' },
        { type: "toolcall_delta", delta: '"file"}' },
        { type: "toolcall_end" },
      ],
      timed: true,
    },
    {
      name: "hidden thinking before assembled tool",
      events: [{ type: "thinking_start" }, { type: "toolcall_delta", delta: '{"path":"file"}' }],
      timed: true,
    },
    {
      name: "thinking before assembled tool",
      events: [
        { type: "thinking_delta", delta: "thinking" },
        { type: "toolcall_delta", delta: '{"path":"file"}' },
      ],
      timed: true,
    },
  ])("only times observable generation: $name", async ({ events, timed }) => {
    const process = new FakeOmpProcess();
    const onUsage = vi.fn();
    const session = new OmpRpcSession(
      { cwd: "/synthetic", onUsage },
      { spawn: () => process as never },
    );
    await session.start();
    const clock = vi.spyOn(Date, "now").mockReturnValue(1000);
    try {
      const message = { role: "assistant", responseId: "tool-only", content: [] };
      process.sendFrame({ type: "message_start", message });
      clock.mockReturnValue(2000);
      for (const event of events)
        process.sendFrame({
          type: "message_update",
          assistantMessageEvent: { ...event, contentIndex: 0 },
          message,
        });
      clock.mockReturnValue(3000);
      process.sendFrame({ type: "message_end", message });
      expect(onUsage.mock.calls[0]?.[0]).toMatchObject({
        startedAtMs: timed ? 2000 : null,
        completedAtMs: 3000,
      });
      process.sendFrame({ type: "message_start", message });
      process.sendFrame({
        type: "message_update",
        assistantMessageEvent: { type: "text_delta", delta: "fresh request" },
        message,
      });
      clock.mockReturnValue(4000);
      process.sendFrame({ type: "message_end", message });
      expect(onUsage.mock.calls[1]?.[0]).toMatchObject({ startedAtMs: 3000, completedAtMs: 4000 });
    } finally {
      clock.mockRestore();
      await session.close();
    }
  });

  it("reports the first stream credential and the replacement before message completion", async () => {
    const process = new FakeOmpProcess();
    const onAssistantStart = vi.fn();
    const onAssistantSummary = vi.fn();
    const onUsage = vi.fn();
    const session = new OmpRpcSession(
      { cwd: "/synthetic", onAssistantStart, onAssistantSummary, onUsage },
      { spawn: () => process as never },
    );
    await session.start();
    try {
      const message = { role: "assistant", provider: "test", credentialId: 1, content: [] };
      process.sendFrame({ type: "message_start", message });
      const partial = { ...message, credentialId: 2 };
      process.sendFrame({
        type: "message_update",
        message: { role: "assistant" },
        assistantMessageEvent: { type: "start", partial },
      });
      expect(onAssistantStart.mock.calls).toEqual([[message], [partial]]);
      const messages = [message, partial, { role: "toolResult" }];
      process.sendFrame({
        type: "agent_end",
        messages,
      });
      expect(onAssistantSummary).toHaveBeenCalledExactlyOnceWith(messages);
      expect(onUsage).not.toHaveBeenCalled();
    } finally {
      await session.close();
    }
  });

  it.each(["thinking_start", "reasoning_start", "thought_start"])(
    "includes hidden thinking time from %s",
    async (type) => {
      const process = new FakeOmpProcess();
      const onUsage = vi.fn();
      const session = new OmpRpcSession(
        { cwd: "/synthetic", onUsage },
        { spawn: () => process as never },
      );
      await session.start();
      const clock = vi.spyOn(Date, "now").mockReturnValue(0);
      try {
        const message = {
          role: "assistant",
          responseId: "hidden-thinking",
          content: [],
          usage: { input: 1, output: 1200, reasoning: 800, cacheRead: 0, cacheWrite: 0 },
        };
        process.sendFrame({ type: "message_start", message });
        clock.mockReturnValue(1000);
        process.sendFrame({
          type: "message_update",
          assistantMessageEvent: { type, contentIndex: 0 },
          message,
        });
        clock.mockReturnValue(21_000);
        process.sendFrame({
          type: "message_update",
          assistantMessageEvent: { type: "text_delta", delta: "answer", contentIndex: 1 },
          message,
        });
        clock.mockReturnValue(31_000);
        process.sendFrame({ type: "message_end", message });
        expect(onUsage).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ startedAtMs: 1000, completedAtMs: 31_000 }),
        );
      } finally {
        clock.mockRestore();
        await session.close();
      }
    },
  );

  it("faults the Session instead of throwing when the child closes stdin", async () => {
    const process = new FakeOmpProcess();
    const onFault = vi.fn();
    const session = new OmpRpcSession(
      { cwd: "/synthetic", onFault },
      { spawn: () => process as never },
    );
    try {
      await session.start();
      const epipe = Object.assign(new Error("write EPIPE"), { code: "EPIPE" });
      expect(() => process.stdin.emit("error", epipe)).not.toThrow();
      expect(onFault).toHaveBeenCalledOnce();
      expect(onFault).toHaveBeenCalledWith(expect.objectContaining({ kind: "processExited" }));
    } finally {
      await session.close();
    }
  });

  it.each(["background wake", "silent drain", "settled during state check"])(
    "keeps cancellation active through %s and permits the next Turn",
    async (scenario) => {
      vi.useFakeTimers();
      const process = new FakeOmpProcess();
      const onFault = vi.fn();
      let cancelling = false;
      let streaming = false;
      let background = true;
      let aborts = 0;
      let stateChecks = 0;
      let pendingChecks = 0;
      let maxPendingChecks = 0;
      process.handleCommand = (command) => {
        if (command.type === "prompt" && !cancelling) {
          process.sendFrame({ type: "response", id: command.id, command: "prompt", success: true });
          return true;
        }
        if (command.type === "abort") {
          cancelling = true;
          aborts++;
          streaming = false;
          process.sendFrame({ type: "agent_end", isTerminal: true });
          process.sendFrame({ type: "response", id: command.id, command: "abort", success: true });
          return true;
        }
        if (command.type !== "get_state" || !cancelling) return false;
        stateChecks++;
        pendingChecks++;
        maxPendingChecks = Math.max(maxPendingChecks, pendingChecks);
        const data = {
          sessionId: "omp-session",
          isStreaming: streaming,
          isSettled: !streaming && !background,
          hasPendingAsyncWork: background,
          queuedMessageCount: 0,
        };
        const respond = () => {
          pendingChecks--;
          process.sendFrame({
            type: "response",
            id: command.id,
            command: "get_state",
            success: true,
            data,
          });
        };
        if (scenario === "settled during state check" && stateChecks === 1) {
          setTimeout(() => {
            background = false;
            process.sendFrame({ type: "session_settled" });
          }, 100);
          setTimeout(respond, 300);
        } else respond();
        return true;
      };
      const session = new OmpRpcSession(
        { cwd: "/synthetic", cancelTimeoutMs: 1_000, onFault },
        { spawn: () => process as never },
      );
      try {
        await session.start();
        const outcome = session
          .runTurn("cancel with pending job", () => undefined)
          .then(
            (value) => ({ value }),
            (error: Error) => ({ error: error.message }),
          );
        const aborting = session.abort();
        if (scenario !== "settled during state check") {
          setTimeout(() => {
            background = false;
            if (scenario === "background wake") {
              streaming = true;
              process.sendFrame({ type: "agent_start" });
            }
          }, 300);
        }
        await vi.advanceTimersByTimeAsync(1_001);
        await aborting;
        await expect(outcome).resolves.toEqual({
          value: { text: "", cancelled: true, agentInvoked: true },
        });
        expect(aborts).toBe(scenario === "background wake" ? 2 : 1);
        expect(maxPendingChecks).toBe(1);
        expect(onFault).not.toHaveBeenCalled();
        process.handleCommand = null;
        await expect(session.runTurn("continue", () => undefined)).resolves.toMatchObject({
          text: "PONG",
          cancelled: false,
        });
        // A cancelled Turn's delayed check must not query or abort its successor.
        const commands = process.commands.length;
        await vi.advanceTimersByTimeAsync(1_000);
        expect(process.commands).toHaveLength(commands);
      } finally {
        await session.close();
        vi.useRealTimers();
      }
    },
  );

  it("rechecks once when the settle notice shares the moment with a still-streaming state", async () => {
    const process = new FakeOmpProcess();
    const onFault = vi.fn();
    // The settle notice arrives while the get_state snapshot still shows the
    // background job streaming; the state flips idle just after the chunk.
    let streaming = true;
    let turnSeen = false;
    process.handleCommand = (command) => {
      if (command.type === "prompt") {
        turnSeen = true;
        process.sendFrame({ type: "response", id: command.id, command: "prompt", success: true });
        const message = {
          role: "assistant",
          responseId: "assistant-1",
          content: [{ type: "text", text: "PONG" }],
        };
        process.sendFrame({ type: "message_start", message });
        process.sendFrame({ type: "message_end", message: { ...message, stopReason: "stop" } });
        process.sendFrame({ type: "agent_end", isTerminal: true });
        return true;
      }
      if (command.type === "get_state") {
        // Only Turn confirmation probes participate; start() also reads state.
        // The notification lands while confirmation awaits a busy snapshot.
        const snapshotStreaming = streaming;
        if (turnSeen && streaming) {
          process.sendFrame({ type: "session_settled" });
          streaming = false;
        }
        process.sendFrame({
          type: "response",
          id: command.id,
          command: "get_state",
          success: true,
          data: {
            sessionId: "omp-session",
            model: { provider: "synthetic", id: "omp-model" },
            isStreaming: snapshotStreaming,
            hasPendingAsyncWork: snapshotStreaming,
          },
        });
        return true;
      }
      return false;
    };
    const session = new OmpRpcSession(
      { cwd: "/synthetic", onFault },
      { spawn: () => process as never },
    );
    try {
      await session.start();
      let result: unknown;
      void session
        .runTurn("notice outruns state", () => undefined)
        .then(
          (value) => {
            result = value;
          },
          () => undefined,
        );
      // No further notification arrives; the Turn must still complete.
      await vi.waitFor(
        () => expect(result).toEqual({ text: "PONG", cancelled: false, agentInvoked: true }),
        { timeout: 2_000 },
      );
      expect(onFault).not.toHaveBeenCalled();
    } finally {
      await session.close();
    }
  });

  it("ignores a stale settle notice so a freshly admitted Turn is not settled early", async () => {
    const process = new FakeOmpProcess();
    const onFault = vi.fn();
    // State is idle from the previous Turn, but the new Turn has not run yet.
    process.handleCommand = (command) => {
      if (command.type === "prompt") {
        process.sendFrame({ type: "response", id: command.id, command: "prompt", success: true });
        return true;
      }
      if (command.type === "get_state") {
        process.sendFrame({
          type: "response",
          id: command.id,
          command: "get_state",
          success: true,
          data: {
            sessionId: "omp-session",
            model: { provider: "synthetic", id: "omp-model" },
            isStreaming: false,
            isSettled: true,
            hasPendingAsyncWork: false,
          },
        });
        return true;
      }
      return false;
    };
    const session = new OmpRpcSession(
      { cwd: "/synthetic", onFault },
      { spawn: () => process as never },
    );
    try {
      await session.start();
      let result: unknown;
      void session
        .runTurn("fresh turn", () => undefined)
        .then(
          (value) => {
            result = value;
          },
          () => undefined,
        );
      // A notice without this Turn's completion fact must not settle it,
      // including after any bounded recheck window.
      process.sendFrame({ type: "session_settled" });
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(result).toBeUndefined();
      expect(onFault).not.toHaveBeenCalled();
      const message = {
        role: "assistant",
        responseId: "assistant-1",
        content: [{ type: "text", text: "PONG" }],
      };
      process.sendFrame({ type: "message_start", message });
      process.sendFrame({ type: "message_end", message: { ...message, stopReason: "stop" } });
      process.sendFrame({ type: "agent_end", isTerminal: true });
      await vi.waitFor(
        () => expect(result).toEqual({ text: "PONG", cancelled: false, agentInvoked: true }),
        { timeout: 2_000 },
      );
    } finally {
      await session.close();
    }
  });

  it("waits for background work instead of faulting when agent_end lands while a background job still streams", async () => {
    vi.useFakeTimers();
    const process = new FakeOmpProcess();
    const onFault = vi.fn();
    let streaming = true;
    let settled = false;
    process.handleCommand = (command) => {
      if (command.type === "prompt") {
        process.sendFrame({ type: "response", id: command.id, command: "prompt", success: true });
        const message = {
          role: "assistant",
          responseId: "assistant-1",
          content: [{ type: "text", text: "PONG" }],
        };
        process.sendFrame({ type: "message_start", message });
        process.sendFrame({
          type: "message_update",
          message,
          assistantMessageEvent: { type: "text_delta", delta: "PONG" },
        });
        process.sendFrame({ type: "message_end", message: { ...message, stopReason: "stop" } });
        process.sendFrame({ type: "agent_end", isTerminal: true });
        return true;
      }
      if (command.type === "get_state") {
        process.sendFrame({
          type: "response",
          id: command.id,
          command: "get_state",
          success: true,
          data: {
            sessionId: "omp-session",
            model: { provider: "synthetic", id: "omp-model" },
            isStreaming: streaming,
            isSettled: settled,
            hasPendingAsyncWork: streaming,
          },
        });
        return true;
      }
      return false;
    };
    const session = new OmpRpcSession(
      { cwd: "/synthetic", onFault },
      { spawn: () => process as never },
    );
    try {
      await session.start();
      let result: unknown;
      const turn = session.runTurn("background job keeps streaming", () => undefined);
      void turn.then(
        (value) => {
          result = value;
        },
        () => undefined,
      );
      await vi.advanceTimersByTimeAsync(0);
      expect(result).toBeUndefined();
      expect(onFault).not.toHaveBeenCalled();
      streaming = false;
      settled = true;
      process.sendFrame({ type: "session_settled" });
      await vi.advanceTimersByTimeAsync(0);
      await vi.waitFor(
        () =>
          expect(result).toEqual({
            text: "PONG",
            cancelled: false,
            agentInvoked: true,
          }),
        { timeout: 200 },
      );
      expect(onFault).not.toHaveBeenCalled();
      process.handleCommand = null;
      await expect(session.runTurn("ping", () => undefined)).resolves.toEqual({
        text: "PONG",
        cancelled: false,
        agentInvoked: true,
      });
    } finally {
      vi.useRealTimers();
      await session.close();
    }
  });

  it.each(["agent", "local"])(
    "requires native quiescence and bounds notice rechecks for a completed %s Turn",
    async (completion) => {
      vi.useFakeTimers();
      const process = new FakeOmpProcess();
      const onFault = vi.fn();
      let state: Record<string, unknown> = { isStreaming: false, isSettled: false };
      let checking = false;
      let checks = 0;
      process.promptHandler = (command) => {
        checking = true;
        process.sendFrame({ type: "response", id: command.id, command: "prompt", success: true });
        if (completion === "local") {
          process.sendFrame({
            type: "prompt_result",
            id: command.id,
            agentInvoked: false,
            status: "completed",
          });
        } else {
          process.sendFrame({
            type: "agent_end",
            isTerminal: true,
            messages: [{ role: "assistant", content: [{ type: "text", text: "PONG" }] }],
          });
        }
      };
      process.handleCommand = (command) => {
        if (command.type !== "get_state" || !checking) return false;
        checks += 1;
        process.sendFrame({
          type: "response",
          id: command.id,
          command: "get_state",
          success: true,
          data: { sessionId: "omp-session", ...state },
        });
        return true;
      };
      const session = new OmpRpcSession(
        { cwd: "/synthetic", onFault },
        { spawn: () => process as never },
      );
      try {
        await session.start();
        const startupTimers = vi.getTimerCount();
        const completed = vi.fn();
        const turn = session.runTurn("complete then drain", () => undefined);
        void turn.then(completed, () => undefined);
        await vi.advanceTimersByTimeAsync(1_000);
        expect(checks).toBe(1);
        expect(completed).not.toHaveBeenCalled();
        for (const busy of [
          { isStreaming: false, isSettled: false },
          { isStreaming: false, isSettled: true, hasPendingAsyncWork: true },
          { isStreaming: false, isSettled: true, queuedMessageCount: 1 },
          { isStreaming: false, isSettled: true, isCompacting: true },
        ]) {
          state = busy;
          const before = checks;
          process.sendFrame({ type: "session_settled" });
          await vi.advanceTimersByTimeAsync(1_000);
          expect(checks - before).toBe(2);
          expect(completed).not.toHaveBeenCalled();
          expect(onFault).not.toHaveBeenCalled();
          expect(vi.getTimerCount()).toBe(startupTimers);
        }
        state = { isStreaming: false, isSettled: true };
        process.sendFrame({ type: "session_settled" });
        await expect(turn).resolves.toEqual({
          text: completion === "local" ? "" : "PONG",
          cancelled: false,
          agentInvoked: completion === "agent",
        });
        expect(onFault).not.toHaveBeenCalled();
      } finally {
        await session.close();
        vi.useRealTimers();
      }
    },
  );

  it.each(["cancel", "close"])("clears a pending settlement recheck on %s", async (action) => {
    vi.useFakeTimers();
    const timers = vi.spyOn(globalThis, "setTimeout");
    const cleared = vi.spyOn(globalThis, "clearTimeout");
    const process = new FakeOmpProcess();
    const onFault = vi.fn();
    let checking = false;
    let idle = false;
    let checks = 0;
    process.promptHandler = (command) => {
      checking = true;
      process.sendFrame({ type: "response", id: command.id, command: "prompt", success: true });
      process.sendFrame({ type: "agent_end", isTerminal: true });
    };
    process.handleCommand = (command) => {
      if (command.type !== "get_state" || !checking) return false;
      checks += 1;
      process.sendFrame({
        type: "response",
        id: command.id,
        command: "get_state",
        success: true,
        data: { sessionId: "omp-session", isStreaming: !idle, isSettled: idle },
      });
      return true;
    };
    const session = new OmpRpcSession(
      { cwd: "/synthetic", onFault },
      { spawn: () => process as never },
    );
    try {
      await session.start();
      const startupTimers = vi.getTimerCount();
      const turn = session.runTurn("background", () => undefined);
      void turn.catch(() => undefined);
      await vi.advanceTimersByTimeAsync(0);
      process.sendFrame({ type: "session_settled" });
      await vi.advanceTimersByTimeAsync(0);
      expect(vi.getTimerCount()).toBe(startupTimers + 1);
      const recheckIndex = timers.mock.calls.findIndex((call) => call[1] === 50);
      expect(recheckIndex).toBeGreaterThanOrEqual(0);
      const recheck = timers.mock.results[recheckIndex]?.value;
      if (action === "cancel") {
        idle = true;
        await session.abort();
        await expect(turn).resolves.toEqual({ text: "", cancelled: true, agentInvoked: true });
      } else {
        await session.close();
        await expect(turn).rejects.toThrow("Omp RPC Session closed");
      }
      expect(cleared).toHaveBeenCalledWith(recheck);
      const after = checks;
      await vi.advanceTimersByTimeAsync(1_000);
      expect(checks).toBe(after);
      expect(onFault).not.toHaveBeenCalled();
      if (action === "cancel") {
        process.handleCommand = null;
        process.promptHandler = null;
        await expect(session.runTurn("next", () => undefined)).resolves.toEqual({
          text: "PONG",
          cancelled: false,
          agentInvoked: true,
        });
      }
    } finally {
      await session.close();
      timers.mockRestore();
      cleared.mockRestore();
      vi.useRealTimers();
    }
  });

  it.each(
    ["agent", "local"].flatMap((completion) =>
      ["start-first", "snapshot-first"].map((order) => ({ completion, order })),
    ),
  )(
    "requires a new completion fact when a background run starts during confirmation: $completion/$order",
    async ({ completion, order }) => {
      const process = new FakeOmpProcess();
      const onFault = vi.fn();
      if (completion === "local") {
        process.promptHandler = (command) => {
          process.sendFrame({ type: "response", id: command.id, command: "prompt", success: true });
          process.sendFrame({ type: "command_output", text: "LOCAL" });
          process.sendFrame({
            type: "prompt_result",
            id: command.id,
            agentInvoked: false,
            status: "completed",
          });
        };
      }
      const snapshots: Record<string, unknown>[] = [];
      const hold = (command: Record<string, unknown>) => {
        if (command.type !== "get_state") return false;
        snapshots.push(command);
        return true;
      };
      const session = new OmpRpcSession(
        { cwd: "/synthetic", onFault },
        { spawn: () => process as never },
      );
      try {
        await session.start();
        process.handleCommand = hold;
        const completed = vi.fn();
        const turn = session.runTurn("background wake", () => undefined);
        void turn.then(completed, () => undefined);
        await vi.waitFor(() => expect(snapshots).toHaveLength(1));
        const start = { type: "agent_start" };
        const snapshot = {
          type: "response",
          id: snapshots[0]?.id,
          command: "get_state",
          success: true,
          data: { sessionId: "omp-session", isStreaming: false, isSettled: true },
        };
        // FIFO native output can coalesce an idle response and the next start.
        // Both frames are handled before the confirmation's await resumes.
        const frames = order === "start-first" ? [start, snapshot] : [snapshot, start];
        process.stdout.write(frames.map((frame) => `${JSON.stringify(frame)}\n`).join(""));
        await new Promise((resolve) => setTimeout(resolve, 100));
        expect(snapshots).toHaveLength(1);
        expect(completed).not.toHaveBeenCalled();
        expect(onFault).not.toHaveBeenCalled();
        process.handleCommand = null;
        process.sendFrame({ type: "agent_end", isTerminal: true });
        await expect(turn).resolves.toEqual({
          text: completion === "local" ? "LOCAL" : "PONG",
          cancelled: false,
          agentInvoked: completion === "agent",
        });
        expect(onFault).not.toHaveBeenCalled();
      } finally {
        await session.close();
      }
    },
  );

  it("waits through slow native cancellation and accepts another Turn afterwards", async () => {
    vi.useFakeTimers();
    const process = new FakeOmpProcess();
    const onFault = vi.fn();
    let cancelling = false;
    process.handleCommand = (command) => {
      if (command.type === "prompt" && !cancelling) {
        process.sendFrame({ type: "response", id: command.id, command: "prompt", success: true });
        return true;
      }
      if (command.type !== "abort") return false;
      cancelling = true;
      setTimeout(() => {
        process.sendFrame({ type: "agent_end", isTerminal: true });
        process.sendFrame({ type: "response", id: command.id, command: "abort", success: true });
      }, 3_000);
      return true;
    };
    const session = new OmpRpcSession(
      { cwd: "/synthetic", onFault },
      {
        spawn: () => process as never,
      },
    );
    try {
      await session.start();
      const turn = session.runTurn("cancel slowly", () => undefined);
      const outcome = turn.then(
        (value) => ({ value }),
        (error) => ({ error }),
      );
      const aborting = session.abort();
      const abortOutcome = aborting.catch((error) => error);
      expect(session.abort()).toBe(aborting);
      await vi.advanceTimersByTimeAsync(2_500);
      expect(onFault).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(500);
      await expect(abortOutcome).resolves.toBeUndefined();
      await expect(outcome).resolves.toEqual({
        value: { text: "", cancelled: true, agentInvoked: true },
      });
      expect(process.commands.filter((command) => command.type === "abort")).toHaveLength(1);
      await expect(session.runTurn("continue", () => undefined)).resolves.toEqual({
        text: "PONG",
        cancelled: false,
        agentInvoked: true,
      });
    } finally {
      await session.close();
      vi.useRealTimers();
    }
  });

  it.each([
    "restored",
    "configuration restored",
    "configuration rejected",
    "reset refused",
    "resume refused",
    "identity changed",
    "background survives",
    "queued messages",
    "speed restored",
    "speed rejected",
    "speed previously unknown",
    "speed changed by user",
    "speed disabled",
    "compaction",
  ])(
    "cancels persisted background work through native lifecycle recovery: %s",
    async (scenario) => {
      const directory = await mkdtemp(path.join(os.tmpdir(), "omp-cancel-recovery-"));
      const sessionFile = path.join(directory, "session.jsonl");
      await writeFile(
        sessionFile,
        JSON.stringify({ type: "session", id: "omp-session", cwd: directory }) + "\n",
      );
      const process = new FakeOmpProcess("complete", sessionFile);
      const onFault = vi.fn();
      let cancelling = false;
      let resumed = false;
      let modelRestored = false;
      let thinkingRestored = false;
      let speedEnabled = scenario === "speed previously unknown";
      const recoverSpeed = scenario.startsWith("speed");
      const knownFast = scenario === "speed restored" || scenario === "speed rejected";
      const userChanged = scenario === "speed changed by user";
      const localCommand = userChanged
        ? "/fast:ultra"
        : scenario === "speed restored"
          ? "/fast:status"
          : null;
      const restoreDisabled = scenario === "speed disabled";
      if (recoverSpeed) {
        process.stateOverrides = {
          model: codexModel,
          fastModeEnabled: speedEnabled,
          fastModeActive: speedEnabled,
        };
      }
      let nextTurn = false;
      process.handleCommand = (command) => {
        const respond = (data: Record<string, unknown> = {}) =>
          process.sendFrame({
            type: "response",
            id: command.id,
            command: command.type,
            success: true,
            data,
          });
        if (command.type === "prompt" && !nextTurn) {
          if (localCommand && command.message === localCommand) {
            if (userChanged) {
              speedEnabled = true;
              Object.assign(process.stateOverrides, {
                fastModeEnabled: true,
                fastModeActive: true,
              });
            }
            respond({ agentInvoked: false });
            return true;
          }
          respond();
          process.sendFrame({ type: "agent_end", isTerminal: false, yielded: true });
          return true;
        }
        if (command.type === "abort") {
          cancelling = true;
          respond();
          return true;
        }
        if (command.type === "new_session") {
          respond({ cancelled: scenario === "reset refused" });
          return true;
        }
        if (command.type === "switch_session") {
          expect(command.sessionPath).toBe(sessionFile);
          resumed = true;
          if (scenario === "speed previously unknown") speedEnabled = false;
          respond({ cancelled: scenario === "resume refused" });
          return true;
        }
        if (command.type === "set_model") {
          expect(command.provider).toBe("synthetic");
          expect(command.modelId).toBe("omp-model");
          modelRestored = scenario !== "configuration rejected";
          respond();
          return true;
        }
        if (resumed && scenario === "speed rejected" && command.type === "get_state") {
          respond({
            sessionId: "omp-session",
            sessionFile,
            model: { ...codexModel, api: "openai-responses" },
            isStreaming: false,
          });
          return true;
        }
        if (command.type === "set_thinking_level") {
          expect(command.level).toBe("high");
          thinkingRestored = true;
          respond();
          return true;
        }
        if (command.type === "get_state" && cancelling) {
          const changedConfiguration = resumed && scenario.startsWith("configuration");
          respond({
            sessionId:
              resumed && scenario === "identity changed" ? "another-session" : "omp-session",
            sessionFile,
            model: {
              provider: recoverSpeed ? "openai-codex" : "synthetic",
              id: recoverSpeed
                ? codexModel.id
                : changedConfiguration && !modelRestored
                  ? "other-model"
                  : "omp-model",
              ...(recoverSpeed && { api: codexModel.api }),
              reasoning: true,
            },
            ...(recoverSpeed && {
              fastModeEnabled: speedEnabled,
              fastModeActive: speedEnabled && !restoreDisabled,
            }),
            thinkingLevel: changedConfiguration && !thinkingRestored ? "low" : "high",
            isStreaming: false,
            isSettled: resumed && scenario !== "background survives",
            hasPendingAsyncWork: !resumed || scenario === "background survives",
            queuedMessageCount: scenario === "queued messages" ? 1 : 0,
            isCompacting: scenario === "compaction",
          });
          return true;
        }
        return false;
      };
      const session = new OmpRpcSession(
        { cwd: directory, cancelTimeoutMs: 100, onFault },
        hookProcess(process).adapter,
      );
      try {
        await session.start();
        if (knownFast || userChanged) await session.selectSpeed("priority");
        if (restoreDisabled) await session.selectSpeed(null);
        if (localCommand) await session.runTurn(localCommand, () => undefined);
        const outcome = session
          .runTurn("wait for owned background work", () => undefined)
          .catch((error) => error);
        await session.abort();
        if (
          [
            "restored",
            "configuration restored",
            "speed restored",
            "speed disabled",
            "speed changed by user",
          ].includes(scenario)
        ) {
          await expect(outcome).resolves.toEqual({ text: "", cancelled: true, agentInvoked: true });
          expect(onFault).not.toHaveBeenCalled();
          expect(session.state).toMatchObject({
            sessionId: "omp-session",
            sessionFile,
            modelId: recoverSpeed ? codexModel.id : "omp-model",
            thinkingLevel: "high",
            ...(recoverSpeed && { fastModeEnabled: userChanged }),
            ...(knownFast && { serviceTier: "priority" }),
          });
          nextTurn = true;
          cancelling = false;
          await expect(session.runTurn("continue", () => undefined)).resolves.toMatchObject({
            text: "PONG",
            cancelled: false,
          });
        } else {
          await expect(outcome).resolves.toBeInstanceOf(Error);
          expect(onFault).toHaveBeenCalledTimes(1);
        }
        if (recoverSpeed) {
          const writes = process.commands.filter((c) => c.type === "set_fast_mode");
          expect(writes).toEqual([]);
          if (nextTurn) expect(session.state.serviceTier).toBe(knownFast ? "priority" : undefined);
          expect(process.commands.some((c) => c.type === "get_entries")).toBe(false);
          expect(process.commands.filter((c) => c.type === "prompt").map((c) => c.message)).toEqual(
            [
              ...(localCommand ? [localCommand] : []),
              "wait for owned background work",
              ...(nextTurn ? ["continue"] : []),
            ],
          );
        }
        expect(process.commands.filter((command) => command.type === "new_session")).toHaveLength(
          scenario === "queued messages" || scenario === "compaction" ? 0 : 1,
        );
        expect(
          process.commands.filter((command) => command.type === "switch_session"),
        ).toHaveLength(
          ["reset refused", "queued messages", "compaction"].includes(scenario) ? 0 : 1,
        );
      } finally {
        await session.close();
        await rm(directory, { recursive: true, force: true });
      }
    },
  );

  it("completes a local prompt without agent_end and releases the next turn", async () => {
    const process = new FakeOmpProcess();
    process.promptHandler = (command) => {
      process.sendFrame({ type: "command_output", text: "Context window: 100 tokens" });
      process.sendFrame({
        type: "response",
        id: command.id,
        command: "prompt",
        success: true,
        data: { agentInvoked: false },
      });
    };
    const session = new OmpRpcSession(
      { cwd: "/synthetic", commandTimeoutMs: 2_000 },
      { spawn: () => process as never },
    );
    const events: OmpTurnEvent[] = [];
    try {
      await session.start();
      let result: unknown;
      const turn = session.runTurn("/context", (event) => events.push(event));
      void turn.then(
        (value) => {
          result = value;
        },
        () => undefined,
      );
      await vi.waitFor(
        () =>
          expect(result).toEqual({
            text: "Context window: 100 tokens",
            cancelled: false,
            agentInvoked: false,
          }),
        { timeout: 200 },
      );
      expect(events).toContainEqual(
        expect.objectContaining({
          type: "text.delta",
          delta: "Context window: 100 tokens",
        }),
      );
      process.promptHandler = null;
      await expect(session.runTurn("ping", () => undefined)).resolves.toEqual({
        text: "PONG",
        cancelled: false,
        agentInvoked: true,
      });
    } finally {
      await session.close();
    }
  });

  it.each(["completed", "aborted", "error"])(
    "settles asynchronous local %s results after admission",
    async (status) => {
      const process = new FakeOmpProcess();
      process.promptHandler = (command) => {
        process.sendFrame({ type: "response", id: command.id, command: "prompt", success: true });
        queueMicrotask(() => {
          if (status === "error") {
            process.sendFrame({
              type: "response",
              id: command.id,
              command: "prompt",
              success: false,
              error: "Command failed",
            });
          }
          process.sendFrame({
            type: "prompt_result",
            id: command.id,
            agentInvoked: false,
            status,
            ...(status === "error"
              ? { error: { message: "Command failed", retryable: false } }
              : {}),
          });
        });
      };
      const session = new OmpRpcSession({ cwd: "/synthetic" }, { spawn: () => process as never });
      try {
        await session.start();
        await expect(session.runTurn("/extension-command", () => undefined)).resolves.toEqual({
          text: "",
          cancelled: status === "aborted",
          agentInvoked: false,
          ...(status === "error" ? { error: "Command failed" } : {}),
        });
        process.promptHandler = null;
        await expect(session.runTurn("continue", () => undefined)).resolves.toMatchObject({
          agentInvoked: true,
          text: "PONG",
        });
      } finally {
        await session.close();
      }
    },
  );

  it.each([false, true])(
    "confirms idle cancellation without a new agent_end: background=%s",
    async (background) => {
      const process = new FakeOmpProcess();
      const onFault = vi.fn();
      let cancelling = false;
      process.handleCommand = (command) => {
        if (command.type === "prompt" && !cancelling) {
          process.sendFrame({ type: "response", id: command.id, command: "prompt", success: true });
          if (background)
            process.sendFrame({ type: "agent_end", isTerminal: false, yielded: true });
          return true;
        }
        if (command.type === "abort") {
          cancelling = true;
          process.sendFrame({ type: "response", id: command.id, command: "abort", success: true });
          return true;
        }
        if (command.type === "get_state" && cancelling) {
          process.sendFrame({
            type: "response",
            id: command.id,
            command: "get_state",
            success: true,
            data: {
              sessionId: "omp-session",
              isStreaming: false,
              isSettled: true,
              isCompacting: false,
              queuedMessageCount: 0,
              hasPendingAsyncWork: false,
            },
          });
          return true;
        }
        return false;
      };
      const session = new OmpRpcSession(
        { cwd: "/synthetic", cancelTimeoutMs: 50, onFault },
        {
          spawn: () => process as never,
        },
      );
      try {
        await session.start();
        const outcome = session
          .runTurn("idle cancellation", () => undefined)
          .then(
            (value) => ({ value }),
            (error) => ({ error }),
          );
        await session.abort();
        await expect(outcome).resolves.toEqual({
          value: { text: "", cancelled: true, agentInvoked: true },
        });
        expect(onFault).not.toHaveBeenCalled();
        await expect(session.runTurn("retry", () => undefined)).resolves.toMatchObject({
          cancelled: false,
        });
      } finally {
        await session.close();
      }
    },
  );

  it.each(["none", "before", "after"])(
    "waits for background work to drain: terminal agent_end=%s",
    async (terminal) => {
      const process = new FakeOmpProcess();
      const onFault = vi.fn();
      let cancelling = false;
      let settled = false;
      process.handleCommand = (command) => {
        if (command.type === "prompt") {
          process.sendFrame({ type: "response", id: command.id, command: "prompt", success: true });
          process.sendFrame({ type: "agent_end", isTerminal: false, yielded: true });
          return true;
        }
        if (command.type === "abort") {
          cancelling = true;
          if (terminal === "before") process.sendFrame({ type: "agent_end", isTerminal: true });
          process.sendFrame({ type: "response", id: command.id, command: "abort", success: true });
          return true;
        }
        if (command.type === "get_state" && cancelling) {
          process.sendFrame({
            type: "response",
            id: command.id,
            command: "get_state",
            success: true,
            data: {
              sessionId: "omp-session",
              isStreaming: false,
              isSettled: settled,
              hasPendingAsyncWork: !settled,
              queuedMessageCount: 0,
            },
          });
          return true;
        }
        return false;
      };
      const session = new OmpRpcSession(
        { cwd: "/synthetic", onFault },
        { spawn: () => process as never },
      );
      try {
        await session.start();
        const turn = session.runTurn("wait for jobs", () => undefined);
        let completed = false;
        void turn.then(() => {
          completed = true;
        });
        await session.abort();
        if (terminal === "after") process.sendFrame({ type: "agent_end", isTerminal: true });
        expect(completed).toBe(false);
        process.sendFrame({ type: "session_settled" });
        await Promise.resolve();
        expect(completed).toBe(false);
        settled = true;
        process.sendFrame({ type: "session_settled" });
        await expect(turn).resolves.toEqual({ text: "", cancelled: true, agentInvoked: true });
        expect(onFault).not.toHaveBeenCalled();
      } finally {
        await session.close();
      }
    },
  );

  it("accepts synchronous empty local output without relaxing ordinary empty-output checks", async () => {
    const process = new FakeOmpProcess();
    process.promptHandler = (command) =>
      process.sendFrame({
        type: "response",
        id: command.id,
        command: "prompt",
        success: true,
        data: { agentInvoked: false },
      });
    const session = new OmpRpcSession({ cwd: "/synthetic" }, { spawn: () => process as never });
    try {
      await session.start();
      await expect(session.runTurn("/local", () => undefined)).resolves.toEqual({
        text: "",
        cancelled: false,
        agentInvoked: false,
      });
      process.promptHandler = (command) => {
        process.sendFrame({ type: "response", id: command.id, command: "prompt", success: true });
        process.sendFrame({ type: "agent_end", isTerminal: true });
      };
      await expect(session.runTurn("continue", () => undefined)).rejects.toThrow(
        "settled without displayable output",
      );
    } finally {
      await session.close();
    }
  });

  it("ignores mismatched, stale, and agent-invoked prompt results", async () => {
    const process = new FakeOmpProcess();
    const promptIds: unknown[] = [];
    process.promptHandler = (command) => {
      promptIds.push(command.id);
      process.sendFrame({ type: "response", id: command.id, command: "prompt", success: true });
    };
    const session = new OmpRpcSession({ cwd: "/synthetic" }, { spawn: () => process as never });
    try {
      await session.start();
      const first = session.runTurn("/local", () => undefined);
      process.sendFrame({
        type: "prompt_result",
        id: promptIds[0],
        agentInvoked: false,
        status: "completed",
      });
      await first;
      let settled = false;
      const second = session.runTurn("normal prompt", () => undefined);
      void second.then(
        () => {
          settled = true;
        },
        () => {
          settled = true;
        },
      );
      for (const frame of [
        { id: promptIds[0], agentInvoked: false },
        { id: "unrelated", agentInvoked: false },
        { agentInvoked: false },
        { id: promptIds[1], agentInvoked: true },
        { id: promptIds[1] },
      ])
        process.sendFrame({ type: "prompt_result", status: "completed", ...frame });
      await session.getEntries();
      expect(settled).toBe(false);
      process.sendFrame({ type: "agent_end", isTerminal: false });
      await session.getEntries();
      expect(settled).toBe(false);
      process.sendFrame({
        type: "message_end",
        message: {
          role: "assistant",
          responseId: "normal",
          content: [{ type: "text", text: "normal result" }],
          stopReason: "stop",
        },
      });
      process.sendFrame({ type: "agent_end", isTerminal: true });
      await expect(second).resolves.toEqual({
        text: "normal result",
        cancelled: false,
        agentInvoked: true,
      });
    } finally {
      await session.close();
    }
  });

  it.each(["before-ack", "after-ack"])(
    "cancels active model turns only after terminal completion %s",
    async (ordering) => {
      const process = new FakeOmpProcess();
      process.promptHandler = (command) =>
        process.sendFrame({ type: "response", id: command.id, command: "prompt", success: true });
      let abortId: unknown;
      process.abortHandler = (command) => {
        abortId = command.id;
      };
      const session = new OmpRpcSession({ cwd: "/synthetic" }, { spawn: () => process as never });
      try {
        await session.start();
        let settled = false;
        const turn = session.runTurn("active model prompt", () => undefined);
        void turn.then(
          () => {
            settled = true;
          },
          () => {
            settled = true;
          },
        );
        const abort = session.abort();
        if (ordering === "before-ack") process.sendFrame({ type: "agent_end", isTerminal: true });
        await session.getEntries();
        expect(settled).toBe(false);
        process.sendFrame({ type: "response", id: abortId, command: "abort", success: true });
        await abort;
        if (ordering === "after-ack") {
          expect(settled).toBe(false);
          process.sendFrame({ type: "agent_end", isTerminal: true });
        }
        await expect(turn).resolves.toEqual({ text: "", cancelled: true, agentInvoked: true });
      } finally {
        await session.close();
      }
    },
  );

  it.each([
    { label: "missing settlement status", data: {} },
    { label: "a streaming agent", data: { isSettled: true, isStreaming: true } },
    { label: "background work", data: { isSettled: true, hasPendingAsyncWork: true } },
    { label: "queued messages", data: { isSettled: true, queuedMessageCount: 1 } },
    { label: "compaction", data: { isSettled: true, isCompacting: true } },
  ])("retains bounded failure for cancellation with $label", async ({ data }) => {
    const process = new FakeOmpProcess();
    const onFault = vi.fn();
    let cancelling = false;
    process.handleCommand = (command) => {
      if (command.type === "prompt" || command.type === "abort") {
        cancelling ||= command.type === "abort";
        process.sendFrame({
          type: "response",
          id: command.id,
          command: command.type,
          success: true,
        });
        return true;
      }
      if (command.type === "get_state" && cancelling) {
        process.sendFrame({
          type: "response",
          id: command.id,
          command: "get_state",
          success: true,
          data: { sessionId: "omp-session", isStreaming: false, ...data },
        });
        return true;
      }
      return false;
    };
    const session = new OmpRpcSession(
      { cwd: "/synthetic", cancelTimeoutMs: 20, onFault },
      {
        spawn: () => process as never,
      },
    );
    try {
      await session.start();
      const outcome = session
        .runTurn("stalled cancellation", () => undefined)
        .catch((error) => error);
      await session.abort();
      expect(onFault).not.toHaveBeenCalled();
      process.sendFrame({ type: "session_settled" });
      await expect(outcome).resolves.toMatchObject({
        message: "Omp Turn cancellation did not settle within its bound",
      });
      expect(onFault).toHaveBeenCalledTimes(1);
      await session.close();
      expect(process.exitCode).toBe(0);
    } finally {
      await session.close();
    }
  });

  it("keeps the bounded failure when an active model abort is acknowledged without a terminal event", async () => {
    const process = new FakeOmpProcess();
    process.promptHandler = (command) =>
      process.sendFrame({ type: "response", id: command.id, command: "prompt", success: true });
    const onFault = vi.fn();
    const session = new OmpRpcSession(
      { cwd: "/synthetic", cancelTimeoutMs: 30, onFault },
      { spawn: () => process as never },
    );
    try {
      await session.start();
      const turn = session.runTurn("active model prompt", () => undefined);
      const rejected = expect(turn).rejects.toThrow(
        "Omp Turn cancellation did not settle within its bound",
      );
      await session.abort();
      await rejected;
      expect(onFault).toHaveBeenCalledWith(expect.objectContaining({ kind: "protocolError" }));
    } finally {
      await session.close();
    }
  });

  it("keeps legacy agent_end cancellation when get_state omits isSettled", async () => {
    const process = new FakeOmpProcess();
    process.handleCommand = (command) => {
      if (command.type !== "prompt") return false;
      process.sendFrame({ type: "response", id: command.id, command: "prompt", success: true });
      return true;
    };
    const session = new OmpRpcSession({ cwd: "/synthetic" }, { spawn: () => process as never });
    try {
      await session.start();
      const turn = session.runTurn("legacy cancellation", () => undefined);
      await session.abort();
      process.sendFrame({ type: "agent_end", isTerminal: true });
      await expect(turn).resolves.toEqual({ text: "", cancelled: true, agentInvoked: true });
    } finally {
      await session.close();
    }
  });

  it("makes concurrent close callers wait for the same native process exit", async () => {
    const process = new FakeOmpProcess();
    process.stdin.removeAllListeners("finish");
    const session = new OmpRpcSession({ cwd: "/synthetic" }, { spawn: () => process as never });
    await session.start();
    const first = session.close();
    const second = session.close();
    let closed = false;
    void second.then(() => {
      closed = true;
    });
    try {
      await Promise.resolve();
      expect(closed).toBe(false);
    } finally {
      process.exitCode = 0;
      process.emit("exit", 0, null);
    }
    await Promise.all([first, second]);
    expect(second).toBe(first);
  });

  it("uses OMP's --resume flag for persisted sessions", () => {
    expect(
      ompRpcProcessCommand(
        { cwd: "/synthetic", environment: {}, sessionFile: "/tmp/omp.jsonl" },
        {
          platform: "darwin",
          homeDirectory: "/Users/test",
          isExecutable: () => true,
        },
      ),
    ).toMatchObject({ arguments: ["--mode", "rpc-ui", "--resume", "/tmp/omp.jsonl"] });
  });

  it("maps OMP Permission Modes to startup approval flags", () => {
    const dependencies = {
      platform: "darwin" as const,
      homeDirectory: "/Users/test",
      isExecutable: () => true,
    };
    expect(
      ompRpcProcessCommand(
        { cwd: "/synthetic", environment: {}, permissionMode: "write" },
        dependencies,
      ),
    ).toMatchObject({ arguments: ["--mode", "rpc-ui", "--approval-mode", "write"] });
  });

  it("uses OMP's yolo approval mode for unattended full access", () => {
    expect(
      ompRpcProcessCommand(
        { cwd: "/synthetic", environment: {}, permissionMode: "yolo" },
        {
          platform: "darwin",
          homeDirectory: "/Users/test",
          isExecutable: () => true,
        },
      ),
    ).toMatchObject({ arguments: ["--mode", "rpc-ui", "--approval-mode", "yolo"] });
  });

  it("uses OMP's --fork flag for forked sessions", () => {
    expect(
      ompRpcProcessCommand(
        { cwd: "/synthetic", environment: {}, forkSessionFile: "/tmp/omp.jsonl" },
        {
          platform: "darwin",
          homeDirectory: "/Users/test",
          isExecutable: () => true,
        },
      ),
    ).toMatchObject({ arguments: ["--mode", "rpc-ui", "--fork", "/tmp/omp.jsonl"] });
  });

  it("reports native exit before readiness instead of waiting for the ready timeout", async () => {
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      exitCode: null as number | null,
      signalCode: null,
    });
    const adapter: OmpRpcProcessAdapter = {
      spawn: () => {
        queueMicrotask(() => {
          child.emit("spawn");
          child.stderr.write(
            "No models available. Use /login or set an API key environment variable.",
          );
          child.exitCode = 1;
          child.stdout.end();
          child.stderr.end();
          child.emit("exit", 1, null);
        });
        return child as never;
      },
    };
    const session = new OmpRpcSession({ cwd: "/synthetic", commandTimeoutMs: 2000 }, adapter);
    try {
      await expect(session.start()).rejects.toMatchObject({
        kind: "processExited",
        diagnostic: expect.stringContaining("No models available"),
      });
    } finally {
      await session.close();
    }
  });

  it("starts through ready/negotiation and settles a streamed text turn on agent_end", async () => {
    const process = new FakeOmpProcess();
    const adapter: OmpRpcProcessAdapter = { spawn: () => process as never };
    const session = new OmpRpcSession({ cwd: "/synthetic", commandTimeoutMs: 2_000 }, adapter);
    await session.start();
    const events: OmpTurnEvent[] = [];
    await expect(session.runTurn("hello", (event) => events.push(event))).resolves.toEqual({
      text: "PONG",
      cancelled: false,
      agentInvoked: true,
    });
    expect(events).toContainEqual({ type: "text.delta", messageId: "assistant-1", delta: "PONG" });
    await session.close();
  });

  it("subscribes to subagent frames during startup so native delegations are not silent", async () => {
    const process = new FakeOmpProcess();
    const adapter: OmpRpcProcessAdapter = { spawn: () => process as never };
    const session = new OmpRpcSession({ cwd: "/synthetic", commandTimeoutMs: 2_000 }, adapter);
    await session.start();
    expect(process.commands).toContainEqual(
      expect.objectContaining({ type: "set_subagent_subscription", level: "events" }),
    );
    const events: OmpTurnEvent[] = [];
    await session.runTurn("spawn scouts", (event) => events.push(event));
    expect(events).toContainEqual(
      expect.objectContaining({
        type: "subagent.started",
        callId: "subagent-1",
        nativeSubagentId: "subagent-1",
        description: "Inspect the repository",
      }),
    );
    await session.close();
  });

  it("skips the subagent subscription for transports that opt out", async () => {
    const process = new FakeOmpProcess();
    const adapter: OmpRpcProcessAdapter = { spawn: () => process as never };
    const session = new OmpRpcSession(
      { cwd: "/synthetic", commandTimeoutMs: 2_000, subscribeSubagentEvents: false },
      adapter,
    );
    await session.start();
    expect(process.commands).not.toContainEqual(
      expect.objectContaining({ type: "set_subagent_subscription" }),
    );
    await session.close();
  });

  it("still starts and settles turns when the server rejects the subagent subscription", async () => {
    const process = new FakeOmpProcess(
      "complete",
      undefined,
      "none",
      "none",
      undefined,
      {},
      "unsupported",
    );
    const adapter: OmpRpcProcessAdapter = { spawn: () => process as never };
    const session = new OmpRpcSession({ cwd: "/synthetic", commandTimeoutMs: 2_000 }, adapter);
    await expect(session.start()).resolves.toBeDefined();
    const events: OmpTurnEvent[] = [];
    await expect(session.runTurn("hello", (event) => events.push(event))).resolves.toEqual({
      text: "PONG",
      cancelled: false,
      agentInvoked: true,
    });
    expect(events).toContainEqual({ type: "text.delta", messageId: "assistant-1", delta: "PONG" });
    expect(events.some((event) => event.type.startsWith("subagent"))).toBe(false);
    await session.close();
  });

  it("tolerates the late update and repeated end of an async Omp Tool job", async () => {
    const process = new FakeOmpProcess("complete", undefined, "none", "async-job");
    const adapter: OmpRpcProcessAdapter = { spawn: () => process as never };
    const onFault = vi.fn();
    const session = new OmpRpcSession(
      { cwd: "/synthetic", commandTimeoutMs: 2_000, onFault },
      adapter,
    );
    await session.start();
    const events: OmpTurnEvent[] = [];

    await expect(session.runTurn("spawn scouts", (event) => events.push(event))).resolves.toEqual({
      text: "PONG",
      cancelled: false,
      agentInvoked: true,
    });
    expect(onFault).not.toHaveBeenCalled();
    expect(events.filter((event) => event.type.startsWith("tool."))).toEqual([
      {
        type: "tool.started",
        callId: "async-tool",
        toolName: "task",
        arguments: { i: "spawn scouts" },
      },
      {
        type: "tool.completed",
        callId: "async-tool",
        toolName: "task",
        result: { async: { state: "running" } },
        isError: false,
      },
    ]);
    await session.close();
  });

  it("tolerates a missing partialResult and a missing isError on Tool frames", async () => {
    const process = new FakeOmpProcess("complete", undefined, "none", "frame-gaps");
    const adapter: OmpRpcProcessAdapter = { spawn: () => process as never };
    const onFault = vi.fn();
    const session = new OmpRpcSession(
      { cwd: "/synthetic", commandTimeoutMs: 2_000, onFault },
      adapter,
    );
    await session.start();
    const events: OmpTurnEvent[] = [];

    await expect(session.runTurn("run bash", (event) => events.push(event))).resolves.toEqual({
      text: "PONG",
      cancelled: false,
      agentInvoked: true,
    });
    expect(onFault).not.toHaveBeenCalled();
    expect(events).toContainEqual({ type: "tool.updated", callId: "gap-tool", output: null });
    expect(events).toContainEqual(
      expect.objectContaining({ type: "tool.completed", callId: "gap-tool", isError: false }),
    );
    await session.close();
  });

  it("keeps a Turn alive when an update references a Tool it never started", async () => {
    const process = new FakeOmpProcess("complete", undefined, "none", "unknown-update");
    const adapter: OmpRpcProcessAdapter = { spawn: () => process as never };
    const onFault = vi.fn();
    const session = new OmpRpcSession(
      { cwd: "/synthetic", commandTimeoutMs: 2_000, onFault },
      adapter,
    );
    await session.start();
    const events: OmpTurnEvent[] = [];

    await expect(session.runTurn("hello", (event) => events.push(event))).resolves.toEqual({
      text: "PONG",
      cancelled: false,
      agentInvoked: true,
    });
    expect(onFault).not.toHaveBeenCalled();
    expect(events.filter((event) => event.type.startsWith("tool."))).toEqual([]);
    await session.close();
  });

  it("still faults on a Tool update whose call id is missing", async () => {
    const process = new FakeOmpProcess("complete", undefined, "none", "malformed-update");
    const adapter: OmpRpcProcessAdapter = { spawn: () => process as never };
    const onFault = vi.fn();
    const session = new OmpRpcSession(
      { cwd: "/synthetic", commandTimeoutMs: 2_000, onFault },
      adapter,
    );
    await session.start();

    await expect(session.runTurn("hello", () => undefined)).rejects.toThrow(
      "Omp RPC returned an invalid Tool update",
    );
    expect(onFault).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "protocolError", message: expect.stringContaining("Tool") }),
    );
    await session.close();
  });

  it.each(["idle", "next Turn"])(
    "ignores old Tool frames during %s without affecting the next Tool",
    async (timing) => {
      let turnNumber = 0;
      const lateFrames = (process: FakeOmpProcess): void => {
        process.sendFrame({
          type: "tool_execution_update",
          toolCallId: "old-tool",
          partialResult: { progress: "late" },
        });
        process.sendFrame({
          type: "tool_execution_end",
          toolCallId: "old-tool",
          toolName: "task",
          result: "late result",
        });
      };
      const process = new FakeOmpProcess("complete", undefined, "none", "none", (child) => {
        const callId = ++turnNumber === 1 ? "old-tool" : "new-tool";
        child.sendFrame({
          type: "tool_execution_start",
          toolCallId: callId,
          toolName: "task",
          args: {},
        });
        if (turnNumber === 2 && timing === "next Turn") lateFrames(child);
        child.sendFrame({
          type: "tool_execution_update",
          toolCallId: callId,
          partialResult: "working",
        });
        child.sendFrame({
          type: "tool_execution_end",
          toolCallId: callId,
          toolName: "task",
          result: "done",
        });
      });
      const onFault = vi.fn();
      const session = new OmpRpcSession(
        { cwd: "/synthetic", commandTimeoutMs: 2_000, onFault },
        { spawn: () => process as never },
      );
      const firstEvents: OmpTurnEvent[] = [];
      const secondEvents: OmpTurnEvent[] = [];
      try {
        await session.start();
        await expect(session.runTurn("first", (event) => firstEvents.push(event))).resolves.toEqual(
          { text: "PONG", cancelled: false, agentInvoked: true },
        );
        const settledEvents = [...firstEvents];
        if (timing === "idle") lateFrames(process);
        await expect(
          session.runTurn("second", (event) => secondEvents.push(event)),
        ).resolves.toEqual({ text: "PONG", cancelled: false, agentInvoked: true });
        expect(onFault).not.toHaveBeenCalled();
        expect(firstEvents).toEqual(settledEvents);
        for (const [events, callId] of [
          [firstEvents, "old-tool"],
          [secondEvents, "new-tool"],
        ] as const) {
          expect(events.filter((event) => event.type.startsWith("tool."))).toEqual([
            { type: "tool.started", callId, toolName: "task", arguments: {} },
            { type: "tool.updated", callId, output: "working" },
            { type: "tool.completed", callId, toolName: "task", result: "done", isError: false },
          ]);
        }
      } finally {
        await session.close();
      }
    },
  );

  it.each([
    { label: "complete payload", payload: { toolName: "task", result: "done", isError: false } },
    { label: "missing payload", payload: {} },
  ])("ignores an unknown Tool end with $label", async ({ payload }) => {
    const process = new FakeOmpProcess("complete", undefined, "none", "none", (child) => {
      child.sendFrame({ type: "tool_execution_end", toolCallId: "never-started", ...payload });
    });
    const onFault = vi.fn();
    const session = new OmpRpcSession(
      { cwd: "/synthetic", commandTimeoutMs: 2_000, onFault },
      { spawn: () => process as never },
    );
    const events: OmpTurnEvent[] = [];
    try {
      await session.start();
      await expect(session.runTurn("hello", (event) => events.push(event))).resolves.toEqual({
        text: "PONG",
        cancelled: false,
        agentInvoked: true,
      });
      expect(onFault).not.toHaveBeenCalled();
      expect(events.filter((event) => event.type.startsWith("tool."))).toEqual([]);
    } finally {
      await session.close();
    }
  });

  it.each([
    { label: "mismatched name", payload: { toolName: "bash", result: "done" } },
    { label: "missing name", payload: { result: "done" } },
    { label: "missing result", payload: { toolName: "task" } },
    {
      label: "non-boolean isError",
      payload: { toolName: "task", result: "done", isError: "false" },
    },
  ])("still faults on an active Tool end with $label", async ({ payload }) => {
    const process = new FakeOmpProcess("complete", undefined, "none", "none", (child) => {
      child.sendFrame({
        type: "tool_execution_start",
        toolCallId: "active-tool",
        toolName: "task",
        args: {},
      });
      child.sendFrame({ type: "tool_execution_end", toolCallId: "active-tool", ...payload });
    });
    const onFault = vi.fn();
    const session = new OmpRpcSession(
      { cwd: "/synthetic", commandTimeoutMs: 2_000, onFault },
      { spawn: () => process as never },
    );
    const events: OmpTurnEvent[] = [];
    try {
      await session.start();
      await expect(session.runTurn("hello", (event) => events.push(event))).rejects.toThrow(
        "Omp RPC returned an invalid Tool end",
      );
      expect(onFault).toHaveBeenCalledWith(expect.objectContaining({ kind: "protocolError" }));
      expect(events.filter((event) => event.type === "tool.completed")).toEqual([]);
    } finally {
      await session.close();
    }
  });

  it.each(
    ["update", "end"].flatMap((kind) =>
      [
        { label: "missing", callId: undefined },
        { label: "empty", callId: "" },
        { label: "numeric", callId: 42 },
        { label: "null", callId: null },
      ].map((entry) => ({ kind, ...entry })),
    ),
  )("still faults on a Tool $kind with a $label ID", async ({ kind, callId }) => {
    const process = new FakeOmpProcess("complete", undefined, "none", "none", (child) => {
      child.sendFrame({
        type: `tool_execution_${kind}`,
        toolCallId: callId,
        toolName: "task",
        partialResult: "working",
        result: "done",
      });
    });
    const onFault = vi.fn();
    const session = new OmpRpcSession(
      { cwd: "/synthetic", commandTimeoutMs: 2_000, onFault },
      { spawn: () => process as never },
    );
    const events: OmpTurnEvent[] = [];
    try {
      await session.start();
      await expect(session.runTurn("hello", (event) => events.push(event))).rejects.toThrow(
        `Omp RPC returned an invalid Tool ${kind}`,
      );
      expect(onFault).toHaveBeenCalledWith(expect.objectContaining({ kind: "protocolError" }));
      expect(events.filter((event) => event.type.startsWith("tool."))).toEqual([]);
    } finally {
      await session.close();
    }
  });

  it.each([false, 0, "", null])("preserves valid Tool output %j", async (output) => {
    const process = new FakeOmpProcess("complete", undefined, "none", "none", (child) => {
      child.sendFrame({
        type: "tool_execution_start",
        toolCallId: "active-tool",
        toolName: "task",
        args: {},
      });
      child.sendFrame({
        type: "tool_execution_update",
        toolCallId: "active-tool",
        partialResult: output,
      });
      child.sendFrame({
        type: "tool_execution_end",
        toolCallId: "active-tool",
        toolName: "task",
        result: output,
        isError: false,
      });
    });
    const onFault = vi.fn();
    const session = new OmpRpcSession(
      { cwd: "/synthetic", commandTimeoutMs: 2_000, onFault },
      { spawn: () => process as never },
    );
    const events: OmpTurnEvent[] = [];
    try {
      await session.start();
      await expect(session.runTurn("hello", (event) => events.push(event))).resolves.toEqual({
        text: "PONG",
        cancelled: false,
        agentInvoked: true,
      });
      expect(onFault).not.toHaveBeenCalled();
      expect(events.filter((event) => event.type.startsWith("tool."))).toEqual([
        { type: "tool.started", callId: "active-tool", toolName: "task", arguments: {} },
        { type: "tool.updated", callId: "active-tool", output },
        {
          type: "tool.completed",
          callId: "active-tool",
          toolName: "task",
          result: output,
          isError: false,
        },
      ]);
    } finally {
      await session.close();
    }
  });

  it.each(["aborted", "error"])(
    "honors a native %s after a tool call even when both messages have empty text",
    async (stopReason) => {
      const process = new FakeOmpProcess();
      process.promptHandler = (command) => {
        process.sendFrame({ type: "response", id: command.id, command: "prompt", success: true });
        process.sendFrame({
          type: "message_end",
          message: {
            role: "assistant",
            content: [{ type: "toolCall", name: "ask" }],
            stopReason: "toolUse",
          },
        });
        process.sendFrame({
          type: "agent_end",
          messages: [{ role: "assistant", content: [], stopReason, errorMessage: "Native stop" }],
        });
      };
      const session = new OmpRpcSession({ cwd: "/synthetic" }, { spawn: () => process as never });
      try {
        await session.start();
        const turn = session.runTurn("ask", () => {});
        if (stopReason === "aborted")
          await expect(turn).resolves.toEqual({ text: "", cancelled: true, agentInvoked: true });
        else await expect(turn).rejects.toThrow("Native stop");
      } finally {
        await session.close();
      }
    },
  );

  it("does not replay Assistant messages from agent_end after message_end", async () => {
    const process = new FakeOmpProcess("complete", undefined, "replay");
    const adapter: OmpRpcProcessAdapter = { spawn: () => process as never };
    const session = new OmpRpcSession({ cwd: "/synthetic", commandTimeoutMs: 2_000 }, adapter);
    await session.start();
    const events: OmpTurnEvent[] = [];

    await expect(session.runTurn("hello", (event) => events.push(event))).resolves.toEqual({
      text: "PONG",
      cancelled: false,
      agentInvoked: true,
    });
    expect(events.filter((event) => event.type === "text.delta")).toEqual([
      { type: "text.delta", messageId: "assistant-1", delta: "PONG" },
    ]);
    expect(events.filter((event) => event.type === "message.completed")).toEqual([
      { type: "message.completed", messageId: "assistant-1" },
    ]);
    await session.close();
  });

  it("recovers the final Assistant message from agent_end when message_end is absent", async () => {
    const process = new FakeOmpProcess("complete", undefined, "fallback");
    const adapter: OmpRpcProcessAdapter = { spawn: () => process as never };
    const session = new OmpRpcSession({ cwd: "/synthetic", commandTimeoutMs: 2_000 }, adapter);
    await session.start();
    const events: OmpTurnEvent[] = [];

    await expect(session.runTurn("hello", (event) => events.push(event))).resolves.toEqual({
      text: "PONG",
      cancelled: false,
      agentInvoked: true,
    });
    expect(events.filter((event) => event.type === "text.delta")).toEqual([
      { type: "text.delta", messageId: "assistant-1", delta: "PONG" },
    ]);
    expect(events.filter((event) => event.type === "message.completed")).toEqual([
      { type: "message.completed", messageId: "assistant-1" },
    ]);
    await session.close();
  });

  it("bridges blocking OMP RPC UI requests and sends the selected response", async () => {
    const process = new FakeOmpProcess("complete", undefined, "approval");
    const adapter: OmpRpcProcessAdapter = { spawn: () => process as never };
    const session = new OmpRpcSession({ cwd: "/synthetic", commandTimeoutMs: 2_000 }, adapter);
    await session.start();
    const events: OmpTurnEvent[] = [];
    const turn = session.runTurn("write", (event) => events.push(event));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(events).toContainEqual({
      type: "interaction.requested",
      request: {
        requestId: "approval-1",
        method: "select",
        title: "Approve write?",
        options: ["Approve", "Deny"],
      },
    });

    await session.respondToInteraction({ requestId: "approval-1", value: "Approve" });
    expect(process.commands).toContainEqual({
      type: "extension_ui_response",
      id: "approval-1",
      value: "Approve",
    });
    expect(events).toContainEqual({
      type: "interaction.closed",
      requestId: "approval-1",
      reason: "responded",
    });
    await turn;
    await session.close();
  });

  it("closes only the withdrawn form and answers the other once, using native field names", async () => {
    const process = new FakeOmpProcess("complete", undefined, "approval", "none", undefined, {
      method: "form",
      title: undefined,
      html: '<form><input name="old"></form>',
    });
    const session = new OmpRpcSession({ cwd: "/synthetic" }, { spawn: () => process as never });
    await session.start();
    const events: OmpTurnEvent[] = [];
    const turn = session.runTurn("ask", (event) => events.push(event));
    await vi.waitFor(() =>
      expect(events.some((event) => event.type === "interaction.requested")).toBe(true),
    );
    process.sendFrame({
      type: "extension_ui_request",
      method: "form",
      id: "scope",
      html: `<form><fieldset><legend>Choose &amp; review</legend>
        <label><input type="checkbox" name="scope" value="src">Source</label>
        <label><input type="checkbox" name="scope" value="docs">Docs</label>
        <label><input type="checkbox" name="scope" value="private" disabled>Private</label>
        </fieldset><label>Note<textarea name="__proto__"></textarea></label></form>`,
    });
    const cancel = {
      type: "extension_ui_request",
      method: "cancel",
      id: "withdraw",
      targetId: "approval-1",
    };
    process.sendFrame(cancel);
    process.sendFrame(cancel);
    expect(events.filter((event) => event.type === "interaction.closed")).toEqual([
      { type: "interaction.closed", requestId: "approval-1", reason: "cancelled" },
    ]);
    await expect(
      session.respondToInteraction({ requestId: "approval-1", data: {} }),
    ).rejects.toThrow("not pending");
    const opened = events.findLast((event) => event.type === "interaction.requested");
    if (opened?.request.method !== "form") throw new Error("Missing form");
    const { questions, decode } = opened.request.form;
    expect(questions).toMatchObject([
      {
        type: "choice",
        prompt: "Choose & review",
        multiple: true,
        options: [{ label: "Source" }, { label: "Docs" }],
      },
      { type: "text", prompt: "Note", multiline: true },
    ]);
    const [scope, note] = questions;
    if (scope?.type !== "choice") throw new Error("Missing scope choices");
    const source = scope.options[0]!.value;
    expect(decode({ [scope.id]: ["private"] })).toBeNull();
    expect(decode({ [scope.id]: [source, source] })).toBeNull();
    const data = decode({ [scope.id]: [source, "custom"], [note!.id]: ["ok"] });
    if (!data) throw new Error("Missing answer");
    await session.respondToInteraction({ requestId: "scope", data });
    await turn;
    expect(process.commands.filter((item) => item.type === "extension_ui_response")).toEqual([
      {
        type: "extension_ui_response",
        id: "scope",
        data: { scope: ["src", "custom"], ["__proto__"]: "ok" },
      },
    ]);
    await session.close();
  });

  it("distinguishes selecting an empty native value from skipping the question", () => {
    const form = parseOmpForm(`<form><select name="color">
      <option value="">No preference</option><option value="blue">Blue</option>
    </select></form>`)!;
    const question = form.questions[0];
    if (question?.type !== "choice") throw new Error("Missing color choices");
    const choice = question.options.find((option) => option.label === "No preference")!;
    expect(choice.value.trim()).not.toBe("");
    expect(form.decode({ [question.id]: [choice.value] })).toEqual({ color: "" });
    expect(form.decode({ [question.id]: [] })).toEqual({});
  });

  it("uses card overrides before deck labels without changing the verdict", () => {
    const form = parseOmpForm(`<form><booldeck yes="Keep" no="Pass">
      <card name="draft" yes="Drop">Discard draft?</card>
    </booldeck></form>`)!;
    const question = form.questions[0];
    if (question?.type !== "choice") throw new Error("Missing verdict");
    expect(question.options.map((option) => option.label)).toEqual(["Drop", "Pass"]);
    expect(form.decode({ [question.id]: [question.options[0]!.value] })).toEqual({ draft: true });
  });

  it("retains aligned native question descriptions", async () => {
    const process = new FakeOmpProcess("complete", undefined, "approval", "none", undefined, {
      title: "Choose a storage format",
      options: ["JSON", "SQLite"],
      optionDetails: [{ description: "Portable file" }, {}],
    });
    const session = new OmpRpcSession(
      { cwd: "/synthetic", commandTimeoutMs: 2_000 },
      { spawn: () => process as never },
    );
    await session.start();
    const events: OmpTurnEvent[] = [];
    const turn = session.runTurn("choose", (event) => events.push(event));
    await vi.waitFor(() =>
      expect(events.some((event) => event.type === "interaction.requested")).toBe(true),
    );
    expect(events).toContainEqual({
      type: "interaction.requested",
      request: {
        requestId: "approval-1",
        method: "select",
        title: "Choose a storage format",
        options: ["JSON", "SQLite"],
        optionDetails: [{ description: "Portable file" }, {}],
      },
    });
    await session.respondToInteraction({ requestId: "approval-1", value: "JSON" });
    await turn;
    await session.close();
  });

  it.each([
    { optionDetails: [] },
    { optionDetails: [{ description: 42 }, {}] },
    { optionDetails: [null, {}] },
  ])("rejects malformed or misaligned option descriptions: %j", async ({ optionDetails }) => {
    const process = new FakeOmpProcess("complete", undefined, "approval", "none", undefined, {
      optionDetails,
    });
    const session = new OmpRpcSession(
      { cwd: "/synthetic", commandTimeoutMs: 2_000 },
      { spawn: () => process as never },
    );
    await session.start();
    await expect(session.runTurn("choose", () => {})).rejects.toThrow("option details are invalid");
    await session.close();
  });

  it.each(
    [
      { method: "input", title: "Name?" },
      { method: "form", title: undefined, html: '<form><input name="name"></form>' },
    ].flatMap((request) => [true, false].map((expired) => ({ ...request, expired }))),
  )(
    "distinguishes $method expiry from cancellation: expired=$expired",
    async ({ expired, ...request }) => {
      const process = new FakeOmpProcess("complete", undefined, "approval", "none", undefined, {
        ...request,
        ...(expired ? { timeout: 10 } : {}),
      });
      const session = new OmpRpcSession(
        { cwd: "/synthetic", commandTimeoutMs: 2_000 },
        { spawn: () => process as never },
      );
      await session.start();
      const events: OmpTurnEvent[] = [];
      const turn = session.runTurn("ask", (event) => events.push(event));
      await vi.waitFor(() =>
        expect(events.some((event) => event.type === "interaction.requested")).toBe(true),
      );
      if (!expired)
        await session.respondToInteraction({ requestId: "approval-1", cancelled: true });
      await turn;
      expect(
        process.commands.filter((command) => command.type === "extension_ui_response"),
      ).toEqual([
        {
          type: "extension_ui_response",
          id: "approval-1",
          cancelled: true,
          ...(expired ? { timedOut: true } : {}),
        },
      ]);
      expect(events).toContainEqual({
        type: "interaction.closed",
        requestId: "approval-1",
        reason: expired ? "expired" : "cancelled",
      });
      await expect(
        session.respondToInteraction({ requestId: "approval-1", value: "late" }),
      ).rejects.toThrow("not pending");
      await session.close();
    },
  );

  it("projects Subagent lifecycle frames from the RPC stream", async () => {
    const process = new FakeOmpProcess();
    const adapter: OmpRpcProcessAdapter = { spawn: () => process as never };
    const session = new OmpRpcSession({ cwd: "/synthetic", commandTimeoutMs: 2_000 }, adapter);
    await session.start();
    const events: OmpTurnEvent[] = [];
    await session.runTurn("delegate", (event) => events.push(event));
    expect(events).toContainEqual(
      expect.objectContaining({
        type: "subagent.started",
        nativeSubagentId: "subagent-1",
        callId: "subagent-1",
      }),
    );
    expect(events).toContainEqual(
      expect.objectContaining({
        type: "subagent.updated",
        nativeSubagentId: "subagent-1",
        status: "running",
      }),
    );
    expect(events).toContainEqual(
      expect.objectContaining({
        type: "subagent.completed",
        nativeSubagentId: "subagent-1",
        isError: false,
      }),
    );
    await session.close();
  });

  it("projects every child in one native task batch without colliding on the parent Tool call", async () => {
    const process = new FakeOmpProcess("complete", undefined, "none", "none", (child) => {
      for (let index = 0; index < 4; index++) {
        child.sendFrame({
          type: "subagent_lifecycle",
          payload: {
            id: `batch-child-${index}`,
            parentToolCallId: "shared-task-call",
            status: "started",
            description: `Child ${index}`,
          },
        });
      }
      for (const index of [2, 0, 3, 1]) {
        child.sendFrame({
          type: "subagent_progress",
          payload: {
            parentToolCallId: "shared-task-call",
            progress: {
              id: `batch-child-${index}`,
              status: "running",
              recentOutput: [`Working ${index}`],
            },
          },
        });
        child.sendFrame({
          type: "subagent_lifecycle",
          payload: {
            id: `batch-child-${index}`,
            parentToolCallId: "shared-task-call",
            status: "completed",
            resultSummary: `Result ${index}`,
          },
        });
      }
    });
    const onFault = vi.fn();
    const session = new OmpRpcSession(
      { cwd: "/synthetic", commandTimeoutMs: 2_000, onFault },
      { spawn: () => process as never },
    );
    const events: HostEvent[] = [];
    let nextItemId = 0;
    const lifecycle = new OmpSubagentLifecycle({
      newItemId: () => hostItemIdSchema.parse(`delegation-${nextItemId++}`),
      emit: (event) => events.push(event),
    });
    const turnId = hostTurnIdSchema.parse("batch-turn");
    try {
      await session.start();
      await expect(
        session.runTurn("delegate batch", (event) => {
          if (event.type === "subagent.started") lifecycle.start(turnId, event);
          if (event.type === "subagent.updated") lifecycle.update(turnId, event);
          if (event.type === "subagent.completed") lifecycle.complete(turnId, event, false);
        }),
      ).resolves.toMatchObject({ text: "PONG", cancelled: false });
      expect(onFault).not.toHaveBeenCalled();
      const completed = events.filter(
        (event): event is Extract<HostEvent, { type: "item.completed" }> =>
          event.type === "item.completed" &&
          event.snapshot.item.type === "subagentDelegation" &&
          event.snapshot.item.subagents[0]?.nativeSubagentId?.startsWith("batch-child-") === true,
      );
      expect(completed).toHaveLength(4);
      expect(new Set(completed.map((event) => event.snapshot.item.itemId)).size).toBe(4);
      for (const event of completed) {
        if (event.snapshot.item.type !== "subagentDelegation") throw new Error("Wrong Item type");
        const subagent = event.snapshot.item.subagents[0];
        const index = subagent?.nativeSubagentId?.slice("batch-child-".length);
        expect(subagent).toMatchObject({ status: "completed", resultSummary: `Result ${index}` });
        expect(event.snapshot.outcome).toEqual({ status: "succeeded" });
      }
      expect(lifecycle.size).toBe(0);
    } finally {
      await session.close();
    }
  });

  it("keeps frame-handler faults distinct from invalid JSON", async () => {
    const process = new FakeOmpProcess();
    const session = new OmpRpcSession(
      { cwd: "/synthetic", commandTimeoutMs: 2_000 },
      { spawn: () => process as never },
    );
    try {
      await session.start();
      await expect(
        session.runTurn("delegate", () => {
          throw new Error("Synthetic projection failure");
        }),
      ).rejects.toThrow("Omp RPC frame handling failed: Synthetic projection failure");
    } finally {
      await session.close();
    }
  });

  it("keeps genuine duplicate child starts as faults", async () => {
    const process = new FakeOmpProcess("complete", undefined, "none", "none", (child) => {
      const frame = {
        type: "subagent_lifecycle",
        payload: { id: "same-child", parentToolCallId: "shared-task-call", status: "started" },
      };
      child.sendFrame(frame);
      child.sendFrame(frame);
    });
    const session = new OmpRpcSession(
      { cwd: "/synthetic", commandTimeoutMs: 2_000 },
      { spawn: () => process as never },
    );
    const lifecycle = new OmpSubagentLifecycle({
      newItemId: () => hostItemIdSchema.parse("duplicate-delegation"),
      emit: () => undefined,
    });
    try {
      await session.start();
      await expect(
        session.runTurn("duplicate", (event) => {
          if (event.type === "subagent.started") {
            lifecycle.start(hostTurnIdSchema.parse("duplicate-turn"), event);
          }
        }),
      ).rejects.toThrow(
        "Omp RPC frame handling failed: Omp Subagent delegation started more than once",
      );
    } finally {
      await session.close();
    }
  });

  it("preserves child identity for background Subagents sharing one parent Tool call", async () => {
    const process = new FakeOmpProcess();
    const events: OmpTurnEvent[] = [];
    const session = new OmpRpcSession(
      { cwd: "/synthetic", onSubagentEvent: (event) => events.push(event) },
      { spawn: () => process as never },
    );
    try {
      await session.start();
      for (const id of ["background-child-1", "background-child-2"]) {
        process.sendFrame({
          type: "subagent_lifecycle",
          payload: {
            id,
            parentToolCallId: "shared-background-tool",
            status: "started",
            detached: true,
          },
        });
      }
      expect(events).toMatchObject([
        {
          type: "subagent.started",
          callId: "background-child-1",
          nativeSubagentId: "background-child-1",
        },
        {
          type: "subagent.started",
          callId: "background-child-2",
          nativeSubagentId: "background-child-2",
        },
      ]);
    } finally {
      await session.close();
    }
  });

  it("still reports malformed JSONL as a parsing fault", async () => {
    const process = new FakeOmpProcess();
    const onFault = vi.fn();
    const session = new OmpRpcSession(
      { cwd: "/synthetic", commandTimeoutMs: 2_000, onFault },
      { spawn: () => process as never },
    );
    try {
      await session.start();
      process.stdout.write("{not-json}\n");
      expect(onFault).toHaveBeenCalledWith(
        expect.objectContaining({
          kind: "protocolError",
          message: expect.stringContaining("invalid JSONL"),
        }),
      );
    } finally {
      await session.close();
    }
  });

  it("correlates manual Compact RPC events without an active Prompt Turn", async () => {
    const process = new FakeOmpProcess();
    const adapter: OmpRpcProcessAdapter = { spawn: () => process as never };
    const session = new OmpRpcSession({ cwd: "/synthetic", commandTimeoutMs: 2_000 }, adapter);
    const events: OmpTurnEvent[] = [];
    await session.start();

    await expect(
      session.compact("Keep implementation details", (event) => events.push(event)),
    ).resolves.toEqual({ outcome: "succeeded" });
    expect(events).toEqual([
      { type: "compaction.started" },
      { type: "compaction.completed", outcome: "succeeded" },
    ]);
    await session.close();
  });

  it("fails a manual Compact when native compaction never reaches a terminal event", async () => {
    const process = new FakeOmpProcess("stalled");
    const adapter: OmpRpcProcessAdapter = { spawn: () => process as never };
    const onFault = vi.fn();
    const session = new OmpRpcSession(
      {
        cwd: "/synthetic",
        commandTimeoutMs: 10,
        compactionTimeoutMs: 20,
        onFault,
      },
      adapter,
    );
    await session.start();

    await expect(session.compact(undefined, () => undefined)).rejects.toThrow(
      "compaction timed out after 20ms",
    );
    expect(onFault).toHaveBeenCalledWith(expect.objectContaining({ kind: "protocolError" }));
    await session.close();
  });

  it.each(["new-empty", "new-with-messages", "resumed", "forked"])(
    "handles an uncreated Session file only for confirmed empty new Sessions: %s",
    async (mode) => {
      const directory = await mkdtemp(path.join(os.tmpdir(), "codexhost-omp-lazy-history-"));
      const sessionFile = path.join(directory, "session.jsonl");
      const process = new FakeOmpProcess("complete", sessionFile);
      if (mode === "new-with-messages")
        process.messages = [{ role: "user", content: "persist me" }];
      const session = new OmpRpcSession(
        {
          cwd: directory,
          ...(mode === "resumed" ? { sessionFile } : {}),
          ...(mode === "forked" ? { forkSessionFile: sessionFile } : {}),
        },
        { spawn: () => process as never },
      );
      try {
        await session.start();
        if (mode === "new-empty") {
          await expect(session.getEntries()).resolves.toEqual({ entries: [], leafId: null });
          await writeFile(
            sessionFile,
            [
              { type: "session", version: 3, id: "omp-session", cwd: directory },
              {
                type: "message",
                id: "native-user",
                parentId: null,
                message: { role: "user", content: "next prompt" },
              },
            ]
              .map((entry) => JSON.stringify(entry))
              .join("\n") + "\n",
          );
          await expect(session.getEntries()).resolves.toMatchObject({
            entries: [{ id: "native-user", parentId: null }],
            leafId: "native-user",
          });
        } else {
          await expect(session.getEntries()).rejects.toMatchObject({ code: "ENOENT" });
        }
      } finally {
        await session.close();
        await rm(directory, { recursive: true, force: true });
      }
    },
  );

  it("reads the persisted full transcript when OMP's compacted RPC context omits User messages", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "codexhost-omp-rpc-history-"));
    const sessionFile = path.join(directory, "session.jsonl");
    await writeFile(
      sessionFile,
      [
        { type: "title", title: "Compacted session" },
        { type: "session", version: 3, id: "omp-session", cwd: directory },
        {
          type: "message",
          id: "user-1",
          parentId: null,
          message: { role: "user", content: [{ type: "text", text: "original prompt" }] },
        },
        {
          type: "message",
          id: "assistant-1",
          parentId: "user-1",
          message: {
            role: "assistant",
            content: [{ type: "text", text: "original answer" }],
            stopReason: "stop",
          },
        },
        {
          type: "compaction",
          id: "compaction-1",
          parentId: "assistant-1",
          summary: "Compacted context",
          firstKeptEntryId: "assistant-1",
          tokensBefore: 100,
        },
      ]
        .map((entry) => JSON.stringify(entry))
        .join("\n") + "\n",
    );
    const process = new FakeOmpProcess("complete", sessionFile);
    const adapter: OmpRpcProcessAdapter = { spawn: () => process as never };
    const session = new OmpRpcSession(
      { cwd: directory, sessionFile, commandTimeoutMs: 2_000 },
      adapter,
    );

    try {
      await session.start();
      await expect(session.getEntries()).resolves.toMatchObject({
        leafId: "compaction-1",
        entries: [
          { id: "user-1", parentId: null, type: "message" },
          { id: "assistant-1", parentId: "user-1", type: "message" },
          { id: "compaction-1", parentId: "assistant-1", type: "compaction" },
        ],
      });
      expect(process.commands).not.toContainEqual(
        expect.objectContaining({ type: "get_messages" }),
      );
    } finally {
      await session.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("branches to a distinct OMP session through the RPC branch command", async () => {
    const process = new FakeOmpProcess();
    const adapter: OmpRpcProcessAdapter = { spawn: () => process as never };
    const session = new OmpRpcSession({ cwd: "/synthetic", commandTimeoutMs: 2_000 }, adapter);
    await session.start();
    await expect(session.fork("entry-1")).resolves.toMatchObject({
      sessionId: "omp-forked-session",
    });
    await session.close();
  });

  it("reads a Subagent transcript through OMP RPC", async () => {
    const process = new FakeOmpProcess();
    const adapter: OmpRpcProcessAdapter = { spawn: () => process as never };
    const session = new OmpRpcSession({ cwd: "/synthetic", commandTimeoutMs: 2_000 }, adapter);
    await session.start();
    await expect(
      session.getSubagentMessages({ subagentId: "subagent-1", fromByte: 7 }),
    ).resolves.toMatchObject({
      sessionFile: "/tmp/subagent.jsonl",
      fromByte: 7,
      nextByte: 42,
    });
    await session.close();
  });

  it("forwards background Subagent frames after the parent Turn is idle", async () => {
    const process = new FakeOmpProcess();
    const adapter: OmpRpcProcessAdapter = { spawn: () => process as never };
    const events: OmpTurnEvent[] = [];
    const session = new OmpRpcSession(
      {
        cwd: "/synthetic",
        commandTimeoutMs: 2_000,
        onSubagentEvent: (event) => events.push(event),
      },
      adapter,
    );
    await session.start();
    process.stdout.write(
      `${JSON.stringify({
        type: "subagent_progress",
        payload: {
          index: 0,
          agent: "task",
          agentSource: "bundled",
          progress: { id: "subagent-1", status: "running", recentOutput: ["still working"] },
          parentToolCallId: "tool-1",
        },
      })}\n`,
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(events).toContainEqual(
      expect.objectContaining({
        type: "subagent.updated",
        nativeSubagentId: "subagent-1",
        resultSummary: "still working",
      }),
    );
    await session.close();
  });
});
