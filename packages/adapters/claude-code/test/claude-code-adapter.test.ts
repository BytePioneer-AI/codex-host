import path from "node:path";
import type * as FsPromises from "node:fs/promises";
import { mkdir, mkdtemp, open, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";

import { afterEach, describe, expect, it, vi } from "vitest";
import type { Query, SDKMessage, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import {
  harnessPermissionModeIdSchema,
  harnessThinkingOptionIdSchema,
  hostTurnIdSchema,
  nativeCheckpointRefSchema,
  nativeSessionRefSchema,
  nativeTurnRefSchema,
  type HostInteractionId,
} from "@codexhost/shared-contracts";

import type {
  HarnessOutput,
  HarnessSession,
  HarnessSessionState,
} from "@codexhost/harness-adapter";
import { ClaudeCodeAdapter, type ClaudeCodeAdapterOptions } from "../src/index.js";
import {
  planLimitFromAccountCredits,
  projectClaudePlanLimitToCredits,
} from "../src/claude-code-adapter.js";
import { probeClaudeCustomProviderAccounts } from "../src/custom-provider-quota.js";
import { ClaudeCodeExecutableError } from "../src/command.js";
import { ClaudeUltracodeUnavailableError } from "../src/ultracode.js";
import {
  CLAUDE_DEFAULT_MODEL_REF,
  claudeModelRef as encodeClaudeModelRef,
} from "../src/model-catalog.js";
import { ClaudeNativeTurnAccumulator } from "../src/native-message.js";
import {
  claudeBypassPermissionsAvailable,
  type ClaudePermissionMode,
} from "../src/permission-modes.js";
import { ClaudeSdkTransport } from "../src/sdk-transport.js";
import {
  ClaudeSteerMissedTurnError,
  type ClaudeAdapterDependencies,
  type ClaudeApprovalRequest,
  type ClaudeAutonomousTurnHandler,
  type ClaudeIdleTurnHandler,
  type ClaudeInteractionResponse,
  type ClaudePlanLimitEvent,
  type ClaudeQuestionRequest,
  type ClaudeTransportContextUsage,
  type ClaudeTransportTurnResult,
  type ClaudeTurnEvent,
  type ClaudeTurnTransport,
  type ClaudeUserContent,
} from "../src/transport.js";
import { FakeQuery } from "./fake-sdk-query.js";
import { queuedCommand } from "./fixtures/claude-queued-command.js";

afterEach(() => vi.useRealTimers());

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof FsPromises>();
  return { ...actual, open: vi.fn(actual.open) };
});

class FakeClaudeTransport implements ClaudeTurnTransport {
  readonly sessionId: string;
  autonomousTurnHandler: ClaudeAutonomousTurnHandler | null = null;
  idleHandler: ClaudeIdleTurnHandler | null = null;
  threadHandler: ((event: ClaudeTurnEvent) => void) | null = null;
  idleLive = false;
  setAutonomousTurnHandler(handler: ClaudeAutonomousTurnHandler): void {
    this.autonomousTurnHandler = handler;
  }
  /** Streams a whole native Segment that no requested Turn owns. */
  autonomousTurn(turn: {
    nativeTurnKey: string;
    events: ClaudeTurnEvent[];
    result: ClaudeTransportTurnResult;
  }): void {
    const handler = this.autonomousTurnHandler;
    if (!handler) throw new Error("No fake Claude autonomous Turn handler");
    handler.start(turn.nativeTurnKey, turn.nativeTurnKey);
    for (const event of turn.events) handler.onEvent(event);
    handler.onTerminal(turn.result);
  }
  setIdleTurnHandler(handler: ClaudeIdleTurnHandler | null): void {
    this.idleHandler = handler;
  }
  setThreadEventHandler(handler: ((event: ClaudeTurnEvent) => void) | null): void {
    this.threadHandler = handler;
  }
  setIdleLive(live: boolean): void {
    this.idleLive = live;
  }
  readonly backgroundTaskIds = new Set<string>();
  readonly stopBackgroundTaskCalls: string[] = [];
  hasBackgroundTasks(): boolean {
    return this.backgroundTaskIds.size > 0;
  }
  async stopBackgroundTask(taskId: string): Promise<void> {
    this.stopBackgroundTaskCalls.push(taskId);
    this.backgroundTaskIds.delete(taskId);
  }
  readonly stopTasks = vi.fn(async (taskIds: readonly string[]): Promise<void> => {
    for (const taskId of taskIds) this.backgroundTaskIds.delete(taskId);
  });
  readonly abort = vi.fn(async () => undefined);
  readonly abortContinuation = vi.fn(async () => undefined);
  readonly close = vi.fn(async () => undefined);
  contextUsage: ClaudeTransportContextUsage | null = null;
  permissionMode: ClaudePermissionMode;
  readonly #onPermissionModeChanged: (permissionMode: ClaudePermissionMode) => void;
  readonly getContextUsage = vi.fn(
    async (): Promise<ClaudeTransportContextUsage | null> => this.contextUsage,
  );
  readonly setModel = vi.fn(async () => undefined);
  readonly setThinkingOption = vi.fn(async () => undefined);
  readonly getPermissionMode = vi.fn(() => this.permissionMode);
  readonly setPermissionMode = vi.fn(async (permissionMode: ClaudePermissionMode) => {
    this.permissionMode = permissionMode;
  });
  readonly respondToInteraction = vi.fn(async (response: ClaudeInteractionResponse) => {
    this.event({
      type: "interaction.closed",
      requestId: response.requestId,
      reason: "cancelled" in response ? "cancelled" : "responded",
    });
  });
  readonly start = vi.fn(async () => undefined);
  readonly compactCalls: Array<{ userMessageId: string; customInstructions: string | undefined }> =
    [];
  readonly initCalls: string[] = [];
  readonly recapCalls: string[] = [];
  readonly turns: Array<{ text: ClaudeUserContent; userMessageId: string }> = [];
  readonly steers: Array<{ text: ClaudeUserContent; messageId: string; priority: "next" }> = [];
  /** Whether the fake CLI reported `msg_lifecycle_v1` in its init capabilities. */
  nativeSteer = true;
  /** Whether the fake requested Turn currently runs a root tool call. */
  rootToolRunning = true;
  readonly #pendingSteers = new Map<
    string,
    { resolve(): void; reject(error: ClaudeSteerMissedTurnError): void }
  >();
  readonly #steerTakeovers = new Map<string, (started: boolean) => void>();
  #assistantMessageId: string | null = null;
  #active:
    | {
        onEvent(event: ClaudeTurnEvent): void;
        resolve(result: ClaudeTransportTurnResult): void;
        reject(error: unknown): void;
      }
    | undefined;

  readonly #onPlanLimit: (planLimit: ClaudePlanLimitEvent) => void;

  constructor(
    sessionId: string,
    permissionMode: ClaudePermissionMode,
    onPermissionModeChanged: (permissionMode: ClaudePermissionMode) => void,
    onPlanLimit: (planLimit: ClaudePlanLimitEvent) => void,
  ) {
    this.sessionId = sessionId;
    this.permissionMode = permissionMode;
    this.#onPermissionModeChanged = onPermissionModeChanged;
    this.#onPlanLimit = onPlanLimit;
  }

  changePermissionMode(permissionMode: ClaudePermissionMode): void {
    this.permissionMode = permissionMode;
    this.#onPermissionModeChanged(permissionMode);
  }

  planLimit(planLimit: ClaudePlanLimitEvent): void {
    this.#onPlanLimit(planLimit);
  }

  compact(
    userMessageId: string,
    customInstructions: string | undefined,
    onEvent: (event: ClaudeTurnEvent) => void,
  ): Promise<ClaudeTransportTurnResult> {
    this.compactCalls.push({ userMessageId, customInstructions });
    return this.#beginCommandTurn(onEvent);
  }

  init(
    userMessageId: string,
    onEvent: (event: ClaudeTurnEvent) => void,
  ): Promise<ClaudeTransportTurnResult> {
    this.initCalls.push(userMessageId);
    return this.#beginCommandTurn(onEvent);
  }

  recap(
    userMessageId: string,
    onEvent: (event: ClaudeTurnEvent) => void,
  ): Promise<ClaudeTransportTurnResult> {
    this.recapCalls.push(userMessageId);
    return this.#beginCommandTurn(onEvent);
  }

  #beginCommandTurn(onEvent: (event: ClaudeTurnEvent) => void): Promise<ClaudeTransportTurnResult> {
    this.#assistantMessageId = null;
    return new Promise((resolve, reject) => {
      this.#active = { onEvent, resolve, reject };
    });
  }

  runTurn(
    text: ClaudeUserContent,
    userMessageId: string,
    onEvent: (event: ClaudeTurnEvent) => void,
  ): Promise<ClaudeTransportTurnResult> {
    this.turns.push({ text, userMessageId });
    this.#assistantMessageId = null;
    return new Promise((resolve, reject) => {
      this.#active = { onEvent, resolve, reject };
    });
  }

  supportsNativeSteer(): boolean {
    return this.nativeSteer;
  }

  canSteerActiveTurn(): boolean {
    if (!this.nativeSteer) return false;
    if (this.#active !== undefined) return this.rootToolRunning;
    return this.idleLive && this.idleHandler !== null;
  }

  steer(
    text: ClaudeUserContent,
    messageId: string,
    onTakeover?: (started: boolean) => void,
  ): Promise<void> {
    if (!this.canSteerActiveTurn()) return Promise.reject(new ClaudeSteerMissedTurnError());
    this.steers.push({ text, messageId, priority: "next" });
    if (onTakeover) this.#steerTakeovers.set(messageId, onTakeover);
    return new Promise((resolve, reject) => {
      this.#pendingSteers.set(messageId, { resolve, reject });
    });
  }

  /** Claude drains the written steer into a native turn (`command_lifecycle` `started`). */
  startSteer(messageId: string): void {
    this.#takeOverSteer(messageId, true);
  }

  /** Claude ends the written steer without a native turn, or the transport stops awaiting it. */
  releaseSteer(messageId: string): void {
    this.#takeOverSteer(messageId, false);
  }

  #takeOverSteer(messageId: string, started: boolean): void {
    const onTakeover = this.#steerTakeovers.get(messageId);
    this.#steerTakeovers.delete(messageId);
    onTakeover?.(started);
  }

  recordSteer(messageId: string): void {
    const pending = this.#pendingSteers.get(messageId);
    if (!pending) throw new Error(`No pending Claude steer ${messageId}`);
    this.#pendingSteers.delete(messageId);
    pending.resolve();
  }

  #rejectPendingSteers(): void {
    const error = new ClaudeSteerMissedTurnError();
    for (const pending of this.#pendingSteers.values()) pending.reject(error);
    this.#pendingSteers.clear();
    for (const messageId of [...this.#steerTakeovers.keys()]) this.releaseSteer(messageId);
  }

  event(event: ClaudeTurnEvent): void {
    if (this.#active) {
      this.#active.onEvent(event);
      return;
    }
    if (this.idleLive && this.idleHandler) {
      this.idleHandler.onEvent(event);
      return;
    }
    throw new Error("No active fake Claude Turn");
  }

  threadEvent(event: ClaudeTurnEvent): void {
    this.threadHandler?.(event);
  }

  approval(request: ClaudeApprovalRequest): void {
    this.event({ type: "interaction.requested", request });
  }

  question(request: ClaudeQuestionRequest): void {
    this.event({ type: "interaction.requested", request });
  }

  delta(text: string, messageId = this.#assistantMessageId ?? "synthetic-assistant"): void {
    this.#assistantMessageId = messageId;
    this.event({ type: "text.delta", messageId, delta: text });
  }

  reasoning(messageId: string, delta: string): void {
    this.#assistantMessageId = messageId;
    this.event({ type: "reasoning.delta", messageId, delta });
  }

  completeReasoning(messageId: string): void {
    this.event({ type: "reasoning.completed", messageId });
  }

  finish(result: ClaudeTransportTurnResult): void {
    if (this.#active) {
      // A written steer stays Claude's to deliver after the Turn ends, like the SDK transport.
      this.#active.resolve(result);
      this.#active = undefined;
      this.#assistantMessageId = null;
      return;
    }
    if (this.idleLive && this.idleHandler) {
      this.idleHandler.onTerminal(result);
      this.#assistantMessageId = null;
      return;
    }
    throw new Error("No active fake Claude Turn");
  }

  fault(error: unknown): void {
    this.#rejectPendingSteers();
    this.#active?.reject(error);
    this.#active = undefined;
    this.#assistantMessageId = null;
  }
}

function fixture(
  options: ClaudeCodeAdapterOptions = {},
  {
    bypassPermissionsAvailable = true,
    accountCreditsSupported = false,
  }: { bypassPermissionsAvailable?: boolean; accountCreditsSupported?: boolean } = {},
) {
  const history: unknown[] = [];
  const transports: FakeClaudeTransport[] = [];
  const inspectors: Array<{
    close: ReturnType<typeof vi.fn>;
    inspect: ReturnType<typeof vi.fn>;
  }> = [];
  const inspectInstallation = vi.fn();
  const readNativeTitle = vi.fn(
    async (_input: { cwd: string; sessionId: string }): Promise<string | null> => null,
  );
  let uuid = 0;
  const dependencies: ClaudeAdapterDependencies = {
    randomUUID: () => `claude-id-${++uuid}`,
    bypassPermissionsAvailable: vi.fn(() => bypassPermissionsAvailable),
    inspectInstallation,
    createInspector: vi.fn(() => {
      const inspector = {
        inspectAccount: vi.fn(async () =>
          accountCreditsSupported
            ? { credits: { usedPercent: 10, periodType: "five_hour" as const } }
            : null,
        ),
        close: vi.fn(async () => undefined),
        inspect: vi.fn(async () => ({
          models: [
            {
              value: "default",
              displayName: "Default",
              description: "ignored",
              resolvedModel: "runtime-default",
              supportsAutoMode: true,
            },
            {
              value: "sonnet",
              displayName: "Family alias",
              description: "ignored",
              resolvedModel: "runtime-custom",
              supportedEffortLevels: ["low", "adaptive-v2", "high"],
            },
          ],
          canSelectModel: true,
          canSelectPermissionMode: true,
        })),
      };
      inspectors.push(inspector);
      return inspector;
    }),
    deleteSession: vi.fn(async () => undefined),
    forkSession: vi.fn(async () => ({ sessionId: "derived-session" })),
    getSessionInfo: vi.fn(async () => ({ cwd: "/synthetic" })),
    readNativeTitle,
    readSessionMessages: vi.fn(async () => structuredClone(history)),
    readSubagentMessages: vi.fn(async () => []),
    createTransport: vi.fn((input) => {
      const transport = new FakeClaudeTransport(
        input.sessionId,
        input.permissionMode,
        input.onPermissionModeChanged,
        input.onPlanLimit,
      );
      transports.push(transport);
      return transport;
    }),
  };
  const adapter = new ClaudeCodeAdapter(
    { closeTimeoutMs: 50, continuationQuiescenceMs: 50, cancelTimeoutMs: 5_000, ...options },
    dependencies,
  );
  return {
    adapter,
    dependencies,
    history,
    inspectors,
    inspectInstallation,
    readNativeTitle,
    transports,
  };
}

async function openSession(
  adapter: ClaudeCodeAdapter,
  environment?: NodeJS.ProcessEnv,
): Promise<HarnessSession> {
  const opened = await adapter.open({
    kind: "create",
    cwd: "/synthetic",
    ...(environment ? { environment } : {}),
  });
  if (!opened.ok) throw new Error(opened.error.message);
  return opened.value;
}

function deferred<T>() {
  let resolve: (value: T) => void = () => undefined;
  const promise = new Promise<T>((promiseResolve) => {
    resolve = promiseResolve;
  });
  return { promise, resolve };
}

function textTurn(id: string) {
  return {
    type: "turn.start" as const,
    turnId: hostTurnIdSchema.parse(id),
    input: [{ type: "text" as const, text: id }],
  };
}

/** Lifecycle assertions skip Host usage metering events, which have their own tests. */
async function nextOutput(iterator: AsyncIterator<HarnessOutput>) {
  for (;;) {
    const output = await iterator.next();
    if (
      output.done ||
      output.value.kind !== "event" ||
      (output.value.event.type !== "usage.request" && output.value.event.type !== "usage.history")
    ) {
      return output;
    }
  }
}

function hasUserMessageItem(output: HarnessOutput): boolean {
  if (output.kind !== "event") return false;
  if (output.event.type === "item.started") return output.event.item.type === "userMessage";
  if (output.event.type === "item.completed")
    return output.event.snapshot.item.type === "userMessage";
  return false;
}

async function nextEvent(iterator: AsyncIterator<HarnessOutput>) {
  const output = await nextOutput(iterator);
  if (output.done) throw new Error("Harness output ended unexpectedly");
  if (output.value.kind !== "event") throw new Error("Expected a Harness event output");
  return output.value.event;
}

async function nextInteraction(iterator: AsyncIterator<HarnessOutput>) {
  const output = await nextOutput(iterator);
  if (output.done) throw new Error("Harness output ended unexpectedly");
  if (output.value.kind !== "interaction") throw new Error("Expected a Harness Interaction");
  return output.value.interaction;
}

describe("Claude Code Composer cache countdown", () => {
  const usageWithTtl = (promptCacheTtlSeconds?: 300 | 3600) => ({
    inputTokens: 10,
    outputTokens: 5,
    cacheCreationInputTokens: promptCacheTtlSeconds ? 20 : 0,
    cacheReadInputTokens: 70,
    ...(promptCacheTtlSeconds ? { promptCacheTtlSeconds } : {}),
  });

  it.each([true, false])(
    "publishes only for native subscription quota (supported: %s)",
    async (accountCreditsSupported) => {
      const { adapter, transports } = fixture({}, { accountCreditsSupported });
      await adapter.inspectAccount();
      const session = await openSession(adapter);
      const outputs: HarnessOutput[] = [];
      const collecting = (async () => {
        for await (const output of session.outputs) outputs.push(output);
      })();
      try {
        await session.execute(textTurn("cache-countdown"));
        const transport = transports[0];
        if (!transport) throw new Error("Expected a Claude transport");
        const before = Math.floor(Date.now() / 1000);
        transport.event({
          type: "message.completed",
          messageId: "reply",
          lastRequestUsage: usageWithTtl(3600),
        });
        transport.finish({ status: "succeeded" });
        await vi.waitFor(() =>
          expect(
            outputs.some(
              (output) => output.kind === "event" && output.event.type === "turn.completed",
            ),
          ).toBe(true),
        );
        const usages = outputs.flatMap((output) =>
          output.kind === "event" && output.event.type === "session.usage.changed"
            ? [output.event.usage]
            : [],
        );
        if (accountCreditsSupported) {
          expect(usages).toContainEqual(
            expect.objectContaining({
              composerIndicators: [
                {
                  kind: "countdown",
                  id: "prompt-cache",
                  expiresAtUnix: expect.any(Number),
                  label: { en: "Prompt cache", es: "Caché de prompts", "zh-CN": "提示词缓存" },
                },
              ],
            }),
          );
          const expiry = usages.find((usage) => usage?.composerIndicators?.length)
            ?.composerIndicators?.[0]?.expiresAtUnix;
          expect(expiry).toBeGreaterThanOrEqual(before + 3600);
          expect(expiry).toBeLessThanOrEqual(Math.floor(Date.now() / 1000) + 3600);
        } else {
          expect(usages.every((usage) => !usage?.composerIndicators?.length)).toBe(true);
        }
      } finally {
        await adapter.close();
        await collecting;
      }
    },
  );

  it.each([
    ["5m write", 300 as const, 1_800_000_300],
    ["1h write", 3600 as const, 1_800_003_600],
    ["unknown TTL omits fake countdown", undefined, undefined],
  ])("computes live countdown from observed TTL (%s)", async (_label, ttl, expectedExpiry) => {
    const { adapter, transports } = fixture({}, { accountCreditsSupported: true });
    await adapter.inspectAccount();
    const session = await openSession(adapter);
    const outputs: HarnessOutput[] = [];
    const collecting = (async () => {
      for await (const output of session.outputs) outputs.push(output);
    })();
    try {
      await session.execute(textTurn("cache-ttl-live"));
      const transport = transports[0];
      if (!transport) throw new Error("Expected a Claude transport");
      const clock = vi.spyOn(Date, "now").mockReturnValue(1_800_000_000_000);
      try {
        transport.event({
          type: "message.completed",
          messageId: "reply-1",
          lastRequestUsage: usageWithTtl(ttl),
        });
      } finally {
        clock.mockRestore();
      }
      transport.finish({ status: "succeeded" });
      await vi.waitFor(() =>
        expect(
          outputs.some(
            (output) => output.kind === "event" && output.event.type === "turn.completed",
          ),
        ).toBe(true),
      );
      const indicator = outputs
        .flatMap((output) =>
          output.kind === "event" && output.event.type === "session.usage.changed"
            ? (output.event.usage?.composerIndicators ?? [])
            : [],
        )
        .at(-1);
      expect(indicator?.expiresAtUnix).toBe(expectedExpiry);
    } finally {
      await adapter.close();
      await collecting;
    }
  });

  it("inherits the observed live TTL across cache-read-only continuation turns", async () => {
    const { adapter, transports } = fixture({}, { accountCreditsSupported: true });
    await adapter.inspectAccount();
    const session = await openSession(adapter);
    const outputs: HarnessOutput[] = [];
    const collecting = (async () => {
      for await (const output of session.outputs) outputs.push(output);
    })();
    const latestExpiry = () =>
      outputs
        .flatMap((output) =>
          output.kind === "event" && output.event.type === "session.usage.changed"
            ? (output.event.usage?.composerIndicators ?? [])
            : [],
        )
        .at(-1)?.expiresAtUnix;
    try {
      await session.execute(textTurn("cache-inherit"));
      const transport = transports[0];
      if (!transport) throw new Error("Expected a Claude transport");
      const clock = vi.spyOn(Date, "now").mockReturnValueOnce(1_800_000_000_000);
      try {
        transport.event({
          type: "message.completed",
          messageId: "reply-write",
          lastRequestUsage: { ...usageWithTtl(3600), requestId: "req-write" },
        });
      } finally {
        clock.mockRestore();
      }
      await vi.waitFor(() => expect(latestExpiry()).toBe(1_800_003_600));

      const renewalClock = vi.spyOn(Date, "now").mockReturnValueOnce(1_800_000_120_000);
      try {
        transport.event({
          type: "message.completed",
          messageId: "reply-read",
          lastRequestUsage: { ...usageWithTtl(undefined), requestId: "req-read" },
        });
      } finally {
        renewalClock.mockRestore();
      }
      await vi.waitFor(() => expect(latestExpiry()).toBe(1_800_003_720));

      transport.finish({ status: "succeeded" });
      await vi.waitFor(() =>
        expect(
          outputs.some(
            (output) => output.kind === "event" && output.event.type === "turn.completed",
          ),
        ).toBe(true),
      );
    } finally {
      await adapter.close();
      await collecting;
    }
  });

  it("keeps the last per-request TTL when cumulative result.usage mixes 5m and 1h writes", async () => {
    const { adapter, transports } = fixture({}, { accountCreditsSupported: true });
    await adapter.inspectAccount();
    const session = await openSession(adapter);
    const outputs: HarnessOutput[] = [];
    const collecting = (async () => {
      for await (const output of session.outputs) outputs.push(output);
    })();
    const latestExpiry = () =>
      outputs
        .flatMap((output) =>
          output.kind === "event" && output.event.type === "session.usage.changed"
            ? (output.event.usage?.composerIndicators ?? [])
            : [],
        )
        .at(-1)?.expiresAtUnix;
    try {
      await session.execute(textTurn("cache-multi-request"));
      const transport = transports[0];
      if (!transport) throw new Error("Expected a Claude transport");
      const accumulator = new ClaudeNativeTurnAccumulator();
      const emit = (nativeMessage: unknown, nowMs?: number) => {
        const clock = nowMs !== undefined ? vi.spyOn(Date, "now").mockReturnValue(nowMs) : null;
        try {
          const { events, terminal } = accumulator.consume(nativeMessage);
          for (const event of events) transport.event(event);
          if (terminal) transport.finish(terminal);
        } finally {
          clock?.mockRestore();
        }
      };

      // Req 1 writes 5m cache.
      emit(
        {
          type: "assistant",
          uuid: "req-1",
          message: {
            id: "msg-req-1",
            model: "claude-sonnet-4-6",
            content: [{ type: "text", text: "Step 1" }],
            usage: {
              input_tokens: 10,
              output_tokens: 5,
              cache_creation_input_tokens: 20,
              cache_read_input_tokens: 0,
              cache_creation: { ephemeral_5m_input_tokens: 20, ephemeral_1h_input_tokens: 0 },
            },
          },
        },
        1_800_000_000_000,
      );
      await vi.waitFor(() => expect(latestExpiry()).toBe(1_800_000_300));

      // Req 2 in the same turn writes 1h cache.
      emit(
        {
          type: "assistant",
          uuid: "req-2",
          message: {
            id: "msg-req-2",
            model: "claude-sonnet-4-6",
            content: [{ type: "text", text: "Step 2" }],
            usage: {
              input_tokens: 10,
              output_tokens: 5,
              cache_creation_input_tokens: 40,
              cache_read_input_tokens: 20,
              cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 40 },
            },
          },
        },
        1_800_000_010_000,
      );
      await vi.waitFor(() => expect(latestExpiry()).toBe(1_800_003_610));

      // Cumulative result.usage sums both requests (5m + 1h); must not downgrade Req 2's 1h TTL.
      emit({
        type: "result",
        subtype: "success",
        is_error: false,
        terminal_reason: "completed",
        usage: {
          input_tokens: 20,
          output_tokens: 10,
          cache_creation_input_tokens: 60,
          cache_read_input_tokens: 20,
          cache_creation: { ephemeral_5m_input_tokens: 20, ephemeral_1h_input_tokens: 40 },
        },
      });
      await vi.waitFor(() =>
        expect(
          outputs.some(
            (output) => output.kind === "event" && output.event.type === "turn.completed",
          ),
        ).toBe(true),
      );
      expect(latestExpiry()).toBe(1_800_003_610);
    } finally {
      await adapter.close();
      await collecting;
    }
  });

  it("projects a session-scope model fallback notice without polluting the cache countdown or reading the transcript", async () => {
    const { adapter, transports, dependencies } = fixture({}, { accountCreditsSupported: true });
    await adapter.inspectAccount();
    const session = await openSession(adapter);
    const outputs: HarnessOutput[] = [];
    const collecting = (async () => {
      for await (const output of session.outputs) outputs.push(output);
    })();
    const latestExpiry = () =>
      outputs
        .flatMap((output) =>
          output.kind === "event" && output.event.type === "session.usage.changed"
            ? (output.event.usage?.composerIndicators ?? [])
            : [],
        )
        .at(-1)?.expiresAtUnix;
    try {
      await session.execute(textTurn("fallback-notice"));
      const transport = transports[0];
      if (!transport) throw new Error("Expected a Claude transport");
      const accumulator = new ClaudeNativeTurnAccumulator();
      const emit = (nativeMessage: unknown, nowMs?: number) => {
        const clock = nowMs !== undefined ? vi.spyOn(Date, "now").mockReturnValue(nowMs) : null;
        try {
          const { events, terminal } = accumulator.consume(nativeMessage);
          for (const event of events) transport.event(event);
          if (terminal) transport.finish(terminal);
        } finally {
          clock?.mockRestore();
        }
      };

      // The refused request observes a 1h cache write at t0.
      emit(
        {
          type: "assistant",
          uuid: "fb-req-1",
          message: {
            id: "msg-fb-req-1",
            model: "claude-opus-4-6",
            content: [{ type: "text", text: "Before refusal" }],
            usage: {
              input_tokens: 10,
              output_tokens: 5,
              cache_creation_input_tokens: 40,
              cache_read_input_tokens: 0,
              cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 40 },
            },
          },
        },
        1_800_000_000_000,
      );
      await vi.waitFor(() => expect(latestExpiry()).toBe(1_800_003_600));

      // Session-scope fallback push (real wire shape) later in the turn.
      emit(
        {
          type: "system",
          subtype: "model_refusal_fallback",
          trigger: "refusal",
          direction: "retry",
          scope: "session",
          original_model: "claude-opus-4-6",
          fallback_model: "claude-sonnet-4-6",
          request_id: "req-fb-1",
          uuid: "fb-sys-1",
          session_id: "synthetic",
        },
        1_800_000_050_000,
      );

      // The retried response continues on the fallback model.
      emit(
        {
          type: "assistant",
          uuid: "fb-req-2",
          message: {
            id: "msg-fb-req-2",
            model: "claude-sonnet-4-6",
            content: [{ type: "text", text: "After fallback" }],
            usage: {
              input_tokens: 10,
              output_tokens: 5,
              cache_creation_input_tokens: 20,
              cache_read_input_tokens: 0,
              cache_creation: { ephemeral_5m_input_tokens: 20, ephemeral_1h_input_tokens: 0 },
            },
          },
        },
        1_800_000_100_000,
      );
      emit({
        type: "result",
        subtype: "success",
        is_error: false,
        terminal_reason: "completed",
        usage: {
          input_tokens: 30,
          output_tokens: 10,
          cache_creation_input_tokens: 60,
          cache_read_input_tokens: 0,
          cache_creation: { ephemeral_5m_input_tokens: 20, ephemeral_1h_input_tokens: 40 },
        },
      });
      await vi.waitFor(() =>
        expect(
          outputs.some(
            (output) => output.kind === "event" && output.event.type === "turn.completed",
          ),
        ).toBe(true),
      );

      // The fallback notice is projected as its own chat text.
      expect(
        outputs.some(
          (output) =>
            output.kind === "event" &&
            output.event.type === "item.completed" &&
            output.event.snapshot.item.type === "agentMessage" &&
            output.event.snapshot.item.text.includes("Model fallback: **claude-opus-4-6"),
        ),
      ).toBe(true);
      // The notice never reset the countdown: it stayed anchored to the
      // observed 1h cache write (t0 + 3600), then the retry's own 5m write.
      expect(latestExpiry()).toBe(1_800_000_400);
      // The synthetic/local notice never reads the session transcript.
      expect(dependencies.readSessionMessages).not.toHaveBeenCalled();
    } finally {
      await adapter.close();
      await collecting;
    }
  });

  it("falls back to result.usage TTL only when no per-request TTL was observed in the turn", async () => {
    const { adapter, transports } = fixture({}, { accountCreditsSupported: true });
    await adapter.inspectAccount();
    const session = await openSession(adapter);
    const outputs: HarnessOutput[] = [];
    const collecting = (async () => {
      for await (const output of session.outputs) outputs.push(output);
    })();
    const latestExpiry = () =>
      outputs
        .flatMap((output) =>
          output.kind === "event" && output.event.type === "session.usage.changed"
            ? (output.event.usage?.composerIndicators ?? [])
            : [],
        )
        .at(-1)?.expiresAtUnix;
    const completedTurns = () =>
      outputs.filter((output) => output.kind === "event" && output.event.type === "turn.completed")
        .length;
    try {
      // Turn 1: observes 1h per-request TTL.
      await session.execute(textTurn("cache-fallback-turn-1"));
      const transport = transports[0];
      if (!transport) throw new Error("Expected a Claude transport");
      const clock1 = vi.spyOn(Date, "now").mockReturnValue(1_800_000_000_000);
      try {
        transport.event({
          type: "message.completed",
          messageId: "reply-turn-1",
          lastRequestUsage: { ...usageWithTtl(3600), requestId: "req-turn-1" },
        });
      } finally {
        clock1.mockRestore();
      }
      transport.finish({ status: "succeeded" });
      await vi.waitFor(() => expect(completedTurns()).toBe(1));
      expect(latestExpiry()).toBe(1_800_003_600);

      // Turn 2: no per-request TTL observed; result.usage supplies 5m fallback after per-turn reset.
      await session.execute(textTurn("cache-fallback-turn-2"));
      const clock2 = vi.spyOn(Date, "now").mockReturnValue(1_800_000_060_000);
      try {
        transport.event({
          type: "message.completed",
          messageId: "reply-turn-2",
          lastRequestUsage: { ...usageWithTtl(undefined), requestId: "req-turn-2" },
        });
      } finally {
        clock2.mockRestore();
      }
      transport.event({
        type: "usage.result",
        lastRequestUsage: usageWithTtl(300),
      });
      transport.finish({ status: "succeeded" });
      await vi.waitFor(() => expect(completedTurns()).toBe(2));
      expect(latestExpiry()).toBe(1_800_000_360);
    } finally {
      await adapter.close();
      await collecting;
    }
  });

  it("uses the recorded response time when subscription quota arrives later, excluding local output", async () => {
    const { adapter, transports } = fixture();
    const session = await openSession(adapter);
    const outputs: HarnessOutput[] = [];
    const collecting = (async () => {
      for await (const output of session.outputs) outputs.push(output);
    })();
    try {
      await session.execute(textTurn("cache-late-quota"));
      const transport = transports[0];
      if (!transport) throw new Error("Expected a Claude transport");
      transport.event({ type: "message.completed", messageId: "local", localCommand: true });
      transport.planLimit({ fiveHour: { utilizationPercent: 10 } });
      await vi.waitFor(() =>
        expect(
          outputs.some(
            (output) => output.kind === "event" && output.event.type === "session.usage.changed",
          ),
        ).toBe(true),
      );
      expect(
        outputs.some(
          (output) =>
            output.kind === "event" &&
            output.event.type === "session.usage.changed" &&
            output.event.usage?.composerIndicators?.length,
        ),
      ).toBe(false);
      // Account inspection can establish that the current authentication has no quota.
      await adapter.inspectAccount();
      const clock = vi.spyOn(Date, "now").mockReturnValueOnce(1_800_000_000_000);
      try {
        transport.event({
          type: "message.completed",
          messageId: "reply",
          lastRequestUsage: usageWithTtl(3600),
        });
      } finally {
        clock.mockRestore();
      }
      transport.planLimit({ fiveHour: { utilizationPercent: 11 } });
      await vi.waitFor(() =>
        expect(outputs).toContainEqual({
          kind: "event",
          event: expect.objectContaining({
            type: "session.usage.changed",
            usage: expect.objectContaining({
              composerIndicators: [expect.objectContaining({ expiresAtUnix: 1_800_003_600 })],
            }),
          }),
        }),
      );
      const countBeforeDuplicate = outputs.filter(
        (output) => output.kind === "event" && output.event.type === "session.usage.changed",
      ).length;
      session.publishPlanLimit({ fiveHour: { utilizationPercent: 11 } });
      session.replacePlanLimit({ fiveHour: { utilizationPercent: 11 } });
      await Promise.resolve();
      expect(
        outputs.filter(
          (output) => output.kind === "event" && output.event.type === "session.usage.changed",
        ),
      ).toHaveLength(countBeforeDuplicate);
      transport.finish({ status: "succeeded" });
    } finally {
      await adapter.close();
      await collecting;
    }
  });

  it.each([true, false])(
    "uses the latest quota evidence when account inspection completes (native push during inspection: %s)",
    async (pushDuringInspection) => {
      const { adapter, dependencies, transports } = fixture();
      const accountResult = deferred<null>();
      const createInspector = dependencies.createInspector;
      dependencies.createInspector = (input) => ({
        ...createInspector(input),
        inspectAccount: () => accountResult.promise,
      });
      const session = await openSession(adapter);
      const outputs: HarnessOutput[] = [];
      const collecting = (async () => {
        for await (const output of session.outputs) outputs.push(output);
      })();
      try {
        await session.execute(textTurn("cache-account-race"));
        const transport = transports[0];
        if (!transport) throw new Error("Expected a Claude transport");
        transport.event({
          type: "message.completed",
          messageId: "reply",
          lastRequestUsage: usageWithTtl(3600),
        });
        const planLimit = { fiveHour: { utilizationPercent: 10 } };
        if (!pushDuringInspection) transport.planLimit(planLimit);
        const inspection = adapter.inspectAccount();
        if (pushDuringInspection) transport.planLimit(planLimit);
        accountResult.resolve(null);
        await expect(inspection).resolves.toBeNull();
        transport.finish({ status: "succeeded" });
        await vi.waitFor(() =>
          expect(
            outputs.some(
              (output) => output.kind === "event" && output.event.type === "turn.completed",
            ),
          ).toBe(true),
        );
        const usages = outputs.flatMap((output) =>
          output.kind === "event" && output.event.type === "session.usage.changed"
            ? [output.event.usage]
            : [],
        );
        expect(usages.at(-1)?.composerIndicators).toHaveLength(pushDuringInspection ? 1 : 0);
        if (pushDuringInspection) {
          expect(adapter.credits()).toEqual({ usedPercent: 10, periodType: "five_hour" });
        }
      } finally {
        accountResult.resolve(null);
        await adapter.close();
        await collecting;
      }
    },
  );

  it.each([
    [
      "1h write",
      { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 8643 },
      Date.parse("2026-08-01T11:00:00Z") / 1000,
    ],
    [
      "5m write",
      { ephemeral_5m_input_tokens: 1200, ephemeral_1h_input_tokens: 0 },
      Date.parse("2026-08-01T10:05:00Z") / 1000,
    ],
    [
      "mixed 5m + 1h write uses 5m",
      { ephemeral_5m_input_tokens: 120, ephemeral_1h_input_tokens: 8643 },
      Date.parse("2026-08-01T10:05:00Z") / 1000,
    ],
    ["missing TTL omits fake countdown", undefined, undefined],
  ])(
    "restores the last main assistant response from native history without restarting the clock (%s)",
    async (_label, cacheCreation, expectedExpiry) => {
      const { adapter, history } = fixture({}, { accountCreditsSupported: true });
      await adapter.inspectAccount();
      history.push(
        {
          type: "assistant",
          timestamp: "2026-08-01T10:00:00Z",
          message: cacheCreation ? { usage: { cache_creation: cacheCreation } } : {},
        },
        { type: "user", timestamp: "2026-08-01T10:10:00Z" },
        {
          type: "assistant",
          isSidechain: true,
          timestamp: "2026-08-01T10:20:00Z",
          message: {
            usage: {
              cache_creation: { ephemeral_5m_input_tokens: 50, ephemeral_1h_input_tokens: 0 },
            },
          },
        },
        {
          type: "assistant",
          parent_tool_use_id: "tool",
          timestamp: "2026-08-01T10:30:00Z",
          message: {
            usage: {
              cache_creation: { ephemeral_5m_input_tokens: 50, ephemeral_1h_input_tokens: 0 },
            },
          },
        },
        { type: "assistant", timestamp: "invalid" },
      );
      try {
        const opened = await adapter.open({
          kind: "resume",
          cwd: "/synthetic",
          nativeRef: nativeSessionRefSchema.parse({
            harnessId: "claude-code",
            nativeSessionId: "cache-history",
            formatVersion: 1,
          }),
        });
        if (!opened.ok) throw new Error(opened.error.message);
        expect(opened.value.initialUsage?.composerIndicators?.[0]?.expiresAtUnix).toBe(
          expectedExpiry,
        );
      } finally {
        await adapter.close();
      }
    },
  );
});

describe("Claude Code usage metering", () => {
  const usage = {
    input_tokens: 10,
    cache_creation_input_tokens: 8643,
    cache_read_input_tokens: 21000,
    cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 8643 },
    output_tokens: 247,
  };

  it.each([false, true])(
    "distinguishes a missing transcript from an empty one (exists: %s)",
    async (exists) => {
      const directory = await mkdtemp(path.join(tmpdir(), "claude-metering-history-"));
      const adapter = new ClaudeCodeAdapter({ environment: { CLAUDE_CONFIG_DIR: directory } });
      try {
        if (exists) {
          const project = path.join(
            directory,
            "projects",
            directory.replace(/[^A-Za-z0-9]/gu, "-"),
          );
          await mkdir(project, { recursive: true });
          await writeFile(path.join(project, "source-session.jsonl"), "");
        }
        // Opening is lazy: exercise the real transcript reader without launching a model request.
        const opened = await adapter.open({
          kind: "resume",
          cwd: directory,
          nativeRef: nativeSessionRefSchema.parse({
            harnessId: "claude-code",
            nativeSessionId: "source-session",
            formatVersion: 1,
          }),
        });
        if (!opened.ok) throw new Error(opened.error.message);
        const iterator = opened.value.outputs[Symbol.asyncIterator]();
        expect((await iterator.next()).value).toEqual({
          kind: "event",
          event: { type: "usage.history", complete: exists },
        });
      } finally {
        await adapter.close();
        await rm(directory, { recursive: true, force: true });
      }
    },
  );

  it("replays the transcript on resume, then meters live requests", async () => {
    const { adapter, history, transports } = fixture();
    history.push(
      { type: "user", uuid: "u1", message: { role: "user", content: "hi" } },
      {
        type: "assistant",
        uuid: "a1",
        message: { id: "msg_old", model: "claude-opus-5-5", usage, content: [] },
      },
    );
    const opened = await adapter.open({
      kind: "resume",
      cwd: "/synthetic",
      nativeRef: nativeSessionRefSchema.parse({
        harnessId: "claude-code",
        nativeSessionId: "source-session",
        formatVersion: 1,
      }),
    });
    if (!opened.ok) throw new Error(opened.error.message);
    const iterator = opened.value.outputs[Symbol.asyncIterator]();
    expect((await iterator.next()).value).toEqual({
      kind: "event",
      event: {
        type: "usage.request",
        request: {
          requestId: "msg_old",
          historical: true,
          model: "claude-opus-5-5",
          inputTokens: 29653,
          cachedInputTokens: 21000,
          cacheWriteInputTokens: 8643,
          cacheWrite1hInputTokens: 8643,
          outputTokens: 247,
        },
      },
    });
    expect((await iterator.next()).value).toEqual({
      kind: "event",
      event: { type: "usage.history", complete: true },
    });

    await opened.value.execute(textTurn("turn-1"));
    const transport = transports[0];
    if (!transport) throw new Error("Claude transport was not created");
    const live = {
      requestId: "msg_live",
      model: "claude-opus-5-5",
      inputTokens: 5,
      cachedInputTokens: 0,
      cacheWriteInputTokens: 0,
      outputTokens: 3,
      startedAtMs: 10,
      completedAtMs: 20,
    };
    transport.event({ type: "usage.request", record: { kind: "request", request: live } });
    transport.event({ type: "usage.request", record: { kind: "missing" } });
    const metered = [];
    while (metered.length < 2) {
      const next = await iterator.next();
      if (next.done) throw new Error("Harness output ended unexpectedly");
      if (
        next.value.kind === "event" &&
        (next.value.event.type === "usage.request" || next.value.event.type === "usage.history")
      )
        metered.push(next.value.event);
    }
    expect(metered).toEqual([
      { type: "usage.request", request: live },
      { type: "usage.history", complete: false },
    ]);

    // A request settling while no Turn is active, such as a background continuation.
    transport.finish({ status: "succeeded" });
    const idle = { ...live, requestId: "msg_idle" };
    await vi.waitFor(() => expect(transport.idleHandler).not.toBeNull());
    transport.idleHandler?.onEvent({
      type: "usage.request",
      record: { kind: "request", request: idle },
    });
    for (;;) {
      const next = await iterator.next();
      if (next.done) throw new Error("Harness output ended unexpectedly");
      if (next.value.kind === "event" && next.value.event.type === "usage.request") {
        expect(next.value.event.request).toEqual(idle);
        break;
      }
    }
    await opened.value.close();
    await adapter.close();
  });
});

describe("planLimitFromAccountCredits", () => {
  it("round-trips a five-hour window with a seven-day sidecar", () => {
    const credits = projectClaudePlanLimitToCredits({
      fiveHour: { utilizationPercent: 62, resetsAtUnix: 1_756_130_400 },
      sevenDay: { utilizationPercent: 18, resetsAtUnix: 1_756_648_800 },
    });
    expect(planLimitFromAccountCredits(credits)).toEqual({
      fiveHour: { utilizationPercent: 62, resetsAtUnix: 1_756_130_400 },
      sevenDay: { utilizationPercent: 18, resetsAtUnix: 1_756_648_800 },
    });
  });

  it("returns null when there is no snapshot", () => {
    expect(planLimitFromAccountCredits(null)).toBeNull();
    expect(planLimitFromAccountCredits(undefined)).toBeNull();
  });

  it("ignores model-scoped seven-day product windows when seeding the account cache", () => {
    expect(
      planLimitFromAccountCredits({
        usedPercent: 10,
        periodType: "five_hour",
        productUsage: [
          {
            product: "Sonnet · 7-day",
            periodType: "seven_day",
            scope: { id: "Sonnet", label: "Sonnet" },
            usagePercent: 91,
          },
        ],
      }),
    ).toEqual({ fiveHour: { utilizationPercent: 10 } });
  });

  it("does not treat a scoped primary seven-day window as the account weekly limit", () => {
    expect(
      planLimitFromAccountCredits({
        usedPercent: 91,
        periodType: "seven_day",
        scope: { id: "Sonnet", label: "Sonnet" },
        label: "Sonnet · 7-day",
      }),
    ).toBeNull();
  });
});

describe("projectClaudePlanLimitToCredits", () => {
  it("returns null when nothing has been observed", () => {
    expect(projectClaudePlanLimitToCredits(null)).toBeNull();
    expect(projectClaudePlanLimitToCredits({})).toBeNull();
  });

  it("leads with the five-hour window and folds the seven-day window into productUsage", () => {
    expect(
      projectClaudePlanLimitToCredits({
        fiveHour: { utilizationPercent: 62, resetsAtUnix: 1_756_130_400 },
        sevenDay: { utilizationPercent: 18, resetsAtUnix: 1_756_648_800 },
      }),
    ).toEqual({
      usedPercent: 62,
      periodType: "five_hour",
      resetsAt: new Date(1_756_130_400 * 1000).toISOString(),
      productUsage: [
        {
          product: "7-day window",
          periodType: "seven_day",
          usagePercent: 18,
          resetsAt: new Date(1_756_648_800 * 1000).toISOString(),
        },
      ],
    });
  });

  it("omits resetsAt and productUsage when neither is available", () => {
    expect(projectClaudePlanLimitToCredits({ fiveHour: { utilizationPercent: 8 } })).toEqual({
      usedPercent: 8,
      periodType: "five_hour",
    });
  });

  it("falls back to the seven-day window alone", () => {
    expect(
      projectClaudePlanLimitToCredits({
        sevenDay: { utilizationPercent: 41, resetsAtUnix: 1_756_648_800 },
      }),
    ).toEqual({
      usedPercent: 41,
      periodType: "seven_day",
      resetsAt: new Date(1_756_648_800 * 1000).toISOString(),
    });
  });
});

describe("Claude Code HarnessAdapter", () => {
  it("reports background work while its native process has background tasks", async () => {
    const { adapter, transports } = fixture();
    const session = await openSession(adapter);
    expect(session.hasBackgroundWork?.()).toBe(false);
    const iterator = session.outputs[Symbol.asyncIterator]();
    await session.execute(textTurn("background-work"));
    await nextEvent(iterator);
    const transport = transports[0];
    if (!transport) throw new Error("Fake Claude transport was not created");
    transport.backgroundTaskIds.add("bash-task");
    expect(session.hasBackgroundWork?.()).toBe(true);
    transport.backgroundTaskIds.delete("bash-task");
    expect(session.hasBackgroundWork?.()).toBe(false);
    await session.close();
  });

  it("passes per-Session delegation environment to the SDK transport", async () => {
    const { adapter, dependencies } = fixture();
    const session = await openSession(adapter, {
      CODEXHOST_CLI_PATH: "/opt/codexhost",
      CODEXHOST_RUNTIME_ENDPOINT: "http://127.0.0.1:43123",
      CODEXHOST_RUNTIME_TOKEN: "token",
      CODEXHOST_THREAD_ID: "thread-1",
    });
    await session.execute(textTurn("environment-turn"));
    expect(dependencies.createTransport).toHaveBeenCalledWith(
      expect.objectContaining({
        environment: expect.objectContaining({
          CODEXHOST_CLI_PATH: "/opt/codexhost",
          CODEXHOST_RUNTIME_ENDPOINT: "http://127.0.0.1:43123",
          CODEXHOST_RUNTIME_TOKEN: "token",
          CODEXHOST_THREAD_ID: "thread-1",
        }),
      }),
    );
    await adapter.close();
  });
  it.each(["create", "resume"] as const)(
    "preserves native environment with scoped delegation on %s",
    async (kind) => {
      const nativeEnvironment = {
        HOME: "/native-user",
        PATH: "/usr/bin:/bin:/native-tools",
        HTTPS_PROXY: "http://127.0.0.1:2080",
        CLAUDE_CONFIG_DIR: "/native-user/claude-config",
      };
      const { adapter, dependencies } = fixture({ environment: nativeEnvironment });
      try {
        for (const threadId of ["first-thread", "second-thread"]) {
          const environment = {
            CODEXHOST_RUNTIME_ENDPOINT: "http://127.0.0.1:43123",
            CODEXHOST_RUNTIME_TOKEN: `synthetic-${threadId}`,
            CODEXHOST_THREAD_ID: threadId,
          };
          const opened = await adapter.open({
            cwd: "/synthetic",
            environment,
            ...(kind === "resume"
              ? {
                  kind,
                  nativeRef: nativeSessionRefSchema.parse({
                    harnessId: "claude-code",
                    nativeSessionId: `native-${threadId}`,
                    formatVersion: 1,
                  }),
                }
              : { kind }),
          });
          if (!opened.ok) throw new Error(opened.error.message);
          await opened.value.execute(textTurn(`environment-${threadId}`));
          expect(dependencies.createTransport).toHaveBeenLastCalledWith(
            expect.objectContaining({ environment: { ...nativeEnvironment, ...environment } }),
          );
          expect(environment).not.toHaveProperty("HOME");
          await opened.value.close();
        }
        expect(nativeEnvironment).not.toHaveProperty("CODEXHOST_THREAD_ID");
      } finally {
        await adapter.close();
      }
    },
  );

  it.each(["create", "resume"] as const)(
    "uses the native sandbox declaration for scoped %s permission checks and transport",
    async (kind) => {
      const nativeEnvironment = { HOME: "/native-user", IS_SANDBOX: "1" };
      const scoped = { CODEXHOST_THREAD_ID: "root-caller" };
      const expected = { ...nativeEnvironment, ...scoped };
      const { adapter, dependencies } = fixture({ environment: nativeEnvironment });
      vi.spyOn(dependencies, "bypassPermissionsAvailable").mockImplementation((environment) =>
        claudeBypassPermissionsAvailable(environment ?? nativeEnvironment, { getuid: () => 0 }),
      );
      try {
        const opened = await adapter.open({
          cwd: "/synthetic",
          environment: scoped,
          permissionModeId: harnessPermissionModeIdSchema.parse("bypassPermissions"),
          ...(kind === "resume"
            ? {
                kind,
                nativeRef: nativeSessionRefSchema.parse({
                  harnessId: "claude-code",
                  nativeSessionId: "native-root",
                  formatVersion: 1,
                }),
              }
            : { kind }),
        });
        expect(opened.ok).toBe(true);
        if (!opened.ok) throw new Error(opened.error.message);
        await opened.value.execute(textTurn(`sandbox-${kind}`));
        expect(dependencies.bypassPermissionsAvailable).toHaveBeenLastCalledWith(expected);
        expect(dependencies.createTransport).toHaveBeenLastCalledWith(
          expect.objectContaining({
            environment: expected,
            permissionMode: "bypassPermissions",
          }),
        );
        await opened.value.close();
      } finally {
        await adapter.close();
      }
    },
  );

  it.each([false, true])(
    "still rejects root without an effective sandbox (explicit override=%s)",
    async (override) => {
      const nativeEnvironment = { HOME: "/native-user", ...(override ? { IS_SANDBOX: "1" } : {}) };
      const scoped = {
        CODEXHOST_THREAD_ID: "root-caller",
        ...(override ? { IS_SANDBOX: "0" } : {}),
      };
      const { adapter, dependencies } = fixture({ environment: nativeEnvironment });
      vi.spyOn(dependencies, "bypassPermissionsAvailable").mockImplementation((environment) =>
        claudeBypassPermissionsAvailable(environment ?? nativeEnvironment, { getuid: () => 0 }),
      );
      try {
        expect(
          await adapter.open({
            kind: "create",
            cwd: "/synthetic",
            environment: scoped,
            permissionModeId: harnessPermissionModeIdSchema.parse("bypassPermissions"),
          }),
        ).toMatchObject({ ok: false, error: { code: "unsupported" } });
        expect(dependencies.createTransport).not.toHaveBeenCalled();
      } finally {
        await adapter.close();
      }
    },
  );

  it("opens and closes unused Sessions without creating a Transport", async () => {
    const { adapter, dependencies } = fixture();
    const session = await openSession(adapter);
    const other = await openSession(adapter);

    expect(session.initialState.nativeRef).toBeUndefined();
    expect(session.nativeWriterRef).toEqual({
      harnessId: "claude-code",
      nativeSessionId: "claude-id-1",
      formatVersion: 1,
    });
    expect(other.nativeWriterRef?.nativeSessionId).not.toBe(
      session.nativeWriterRef?.nativeSessionId,
    );
    expect(dependencies.createTransport).not.toHaveBeenCalled();
    await session.close();
    await other.close();
    expect(dependencies.createTransport).not.toHaveBeenCalled();
  });

  it("rolls back the last Turn through Claude's Native Fork", async () => {
    const { adapter, dependencies, history } = fixture();
    const sourceRef = nativeSessionRefSchema.parse({
      harnessId: "claude-code",
      nativeSessionId: "source-session",
      formatVersion: 1,
    });
    history.push(
      {
        type: "user",
        uuid: "user-1",
        session_id: "source-session",
        message: { role: "user", content: "first" },
      },
      {
        type: "assistant",
        uuid: "assistant-1",
        session_id: "source-session",
        message: { role: "assistant", content: [{ type: "text", text: "answer" }] },
      },
      {
        type: "user",
        uuid: "user-2",
        session_id: "source-session",
        message: { role: "user", content: "second" },
      },
      {
        type: "assistant",
        uuid: "assistant-2",
        session_id: "source-session",
        message: { role: "assistant", content: [{ type: "text", text: "answer" }] },
      },
    );
    vi.mocked(dependencies.readSessionMessages).mockImplementation(async ({ sessionId }) =>
      sessionId === "derived-session"
        ? [
            {
              type: "user",
              uuid: "derived-user-1",
              session_id: "derived-session",
              message: { role: "user", content: "first" },
            },
            {
              type: "assistant",
              uuid: "derived-assistant-1",
              session_id: "derived-session",
              message: { role: "assistant", content: [{ type: "text", text: "answer" }] },
            },
          ]
        : structuredClone(history),
    );

    const opened = await adapter.open({ kind: "rollbackLastTurn", sourceRef, cwd: "/synthetic" });
    if (!opened.ok) throw new Error(opened.error.message);
    expect(dependencies.forkSession).toHaveBeenCalledWith({
      checkpointId: "assistant-1",
      cwd: path.resolve("/synthetic"),
      sourceSessionId: "source-session",
    });
    await expect(opened.value.readSnapshot()).resolves.toMatchObject({
      ok: true,
      value: { turns: [{ nativeTurnRef: { nativeSessionId: "derived-session" } }] },
    });
    await opened.value.close();
    await adapter.close();
  });

  it("rejects an empty last-Turn rollback without creating a Transport", async () => {
    const { adapter, dependencies, transports } = fixture();
    const sourceRef = nativeSessionRefSchema.parse({
      harnessId: "claude-code",
      nativeSessionId: "source-session",
      formatVersion: 1,
    });

    await expect(
      adapter.open({ kind: "rollbackLastTurn", sourceRef, cwd: "/synthetic" }),
    ).resolves.toMatchObject({ ok: false, error: { code: "sessionNotFound" } });
    expect(dependencies.createTransport).not.toHaveBeenCalled();
    expect(transports).toHaveLength(0);
    await adapter.close();
  });

  it("inspects the runtime Model catalog and publishes Claude Code Thinking control", async () => {
    const { adapter, dependencies, inspectors } = fixture();

    const first = await adapter.inspect({ cwd: "/synthetic" });
    expect(first).toMatchObject({
      status: "ready",
      catalog: {
        models: [
          {
            ref: CLAUDE_DEFAULT_MODEL_REF,
            label: "Default",
            resolvedModelLabel: "runtime-default",
          },
          { label: "Family alias", resolvedModelLabel: "runtime-custom" },
        ],
        defaultModel: CLAUDE_DEFAULT_MODEL_REF,
        thinkingOptions: [
          { id: "off", label: "Off" },
          { id: "auto", label: "Auto" },
          { id: "low", label: "Low" },
          { id: "medium", label: "Medium" },
          { id: "high", label: "High" },
          { id: "xhigh", label: "Extra High" },
          { id: "max", label: "Max" },
          { id: "ultracode", label: "Ultracode" },
        ],
        defaultThinkingOptionId: "auto",
      },
      permissionModes: {
        defaultModeId: "default",
        modes: [
          { id: "plan" },
          { id: "default" },
          { id: "acceptEdits" },
          { id: "auto" },
          { id: "bypassPermissions", dangerous: true },
        ],
      },
      capabilities: {
        configuration: {
          selectModel: true,
          selectThinkingOption: true,
          selectPermissionMode: true,
        },
        history: { fork: true, forkAcrossCwd: false, rollbackLastTurn: true },
        subagents: { observe: true, readTranscript: true },
      },
    });
    await expect(adapter.inspect({ cwd: "/synthetic" })).resolves.toEqual(first);
    expect(dependencies.inspectInstallation).toHaveBeenCalledOnce();
    expect(dependencies.createInspector).toHaveBeenCalledOnce();
    expect(inspectors[0]?.close).toHaveBeenCalledOnce();

    await adapter.inspect({ cwd: "/synthetic", refresh: true });
    expect(dependencies.createInspector).toHaveBeenCalledTimes(2);
    expect(dependencies.createTransport).not.toHaveBeenCalled();

    const session = await openSession(adapter);
    expect(session.capabilities).toEqual({
      configuration: {
        selectModel: true,
        selectThinkingOption: true,
        selectPermissionMode: true,
        permissionModeScope: "live",
      },
      history: { fork: true, forkAcrossCwd: false, rollbackLastTurn: true },
      subagents: { observe: true, readTranscript: true },
      nativeAutoTitle: true,
      persistentPlan: true,
      composerSuggestions: true,
      confirmedSteer: "textAndImages",
      // No CLI has reported its init capabilities yet.
      steer: false,
    });
    const iterator = session.outputs[Symbol.asyncIterator]();
    await expect(
      session.execute({
        type: "thinking.select",
        thinkingOptionId: harnessThinkingOptionIdSchema.parse("high"),
      }),
    ).resolves.toEqual({ ok: true, value: { completed: true } });
    await expect(nextEvent(iterator)).resolves.toMatchObject({
      type: "session.state.changed",
      state: {
        effectiveThinkingOptionId: "high",
        availableThinkingOptions: [
          { id: "off" },
          { id: "auto" },
          { id: "low" },
          { id: "medium" },
          { id: "high" },
          { id: "xhigh" },
          { id: "max" },
          { id: "ultracode" },
        ],
      },
    });
    expect(dependencies.createTransport).not.toHaveBeenCalled();
    const configured = await adapter.open({
      kind: "create",
      cwd: "/synthetic",
      model: encodeClaudeModelRef("sonnet"),
    });
    expect(configured.ok).toBe(true);
    if (configured.ok) await configured.value.close();
    expect(dependencies.createTransport).not.toHaveBeenCalled();
    await session.close();
  });

  it("sends Desktop image attachments as image blocks, and steers only images that fit", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "claude-adapter-image-"));
    try {
      const png = (width: number, height: number) => {
        const data = Buffer.alloc(33);
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(data);
        data.writeUInt32BE(13, 8);
        data.write("IHDR", 12, "latin1");
        data.writeUInt32BE(width, 16);
        data.writeUInt32BE(height, 20);
        return data;
      };
      const small = png(1, 1);
      const wide = png(3000, 10);
      const shot = path.join(directory, "shot.png");
      const panorama = path.join(directory, "panorama.png");
      const missing = path.join(directory, "gone.png");
      await writeFile(shot, small);
      await writeFile(panorama, wide);
      const prompt = (files: string[], request: string) =>
        "# Files mentioned by the user:\n\n" +
        files
          .map((file) => `## ${path.basename(file)}: ${file}\nImage attachment: true\n\n`)
          .join("") +
        `## My request:\n${request}`;
      const block = (data: Buffer) => ({
        type: "image",
        source: { type: "base64", media_type: "image/png", data: data.toString("base64") },
      });
      const { adapter, transports } = fixture();
      const session = await openSession(adapter);

      // A Turn Claude starts is shrunk natively; an unreadable file stays path text.
      const started = prompt([missing, panorama], "describe");
      await expect(
        session.execute({
          type: "turn.start",
          turnId: hostTurnIdSchema.parse("turn-1"),
          input: [{ type: "text", text: started }],
        }),
      ).resolves.toMatchObject({ ok: true });
      const transport = transports[0];
      if (!transport) throw new Error("Fake Claude transport was not created");
      expect(transport.turns[0]?.text).toEqual([{ type: "text", text: started }, block(wide)]);

      // A steer joining the running Turn is sent unchanged, so an oversized image stays a path.
      const steered = prompt([shot, panorama], "and this");
      const steering = session.execute({
        type: "turn.steer",
        turnId: hostTurnIdSchema.parse("turn-1"),
        input: [{ type: "text", text: steered }],
      });
      await vi.waitFor(() => expect(transport.steers).toHaveLength(1));
      expect(transport.steers[0]?.text).toEqual([{ type: "text", text: steered }, block(small)]);
      transport.recordSteer(transport.steers[0]?.messageId ?? "");
      await expect(steering).resolves.toEqual({ ok: true, value: { accepted: true } });
      const groupCommand = {
        type: "turn.steer" as const,
        turnId: hostTurnIdSchema.parse("turn-1"),
        input: [{ type: "text" as const, text: "group correction" }],
      };
      await expect(
        session.execute({ ...groupCommand, imagePaths: [shot, panorama] }),
      ).resolves.toMatchObject({ ok: false });
      const group = session.execute({ ...groupCommand, imagePaths: [shot] });
      await vi.waitFor(() =>
        expect(transport.steers[1]?.text).toEqual([
          { type: "text", text: "group correction" },
          block(small),
        ]),
      );
      transport.recordSteer(transport.steers[1]!.messageId);
      await expect(group).resolves.toMatchObject({ ok: true });
      transport.finish({ status: "succeeded" });
      await session.close();
      await adapter.close();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("declares and accepts native steering only when the CLI confirms steers", async () => {
    const { adapter, transports } = fixture();
    const session = await openSession(adapter);
    const outputs: HarnessOutput[] = [];
    const consuming = (async () => {
      for await (const output of session.outputs) outputs.push(output);
    })();
    await session.execute(textTurn("turn-1"));
    await vi.waitFor(() => expect(transports[0]?.turns).toHaveLength(1));
    expect(session.capabilities.steer).toBe(true);
    const transport = transports[0];
    if (!transport) throw new Error("Fake transport was not created");
    // Without a running root tool call the steer could run as the next Turn instead.
    transport.rootToolRunning = false;
    expect(session.capabilities.steer).toBe(false);
    transport.rootToolRunning = true;
    transport.nativeSteer = false;
    expect(session.capabilities.steer).toBe(false);
    await expect(
      session.execute({
        type: "turn.steer",
        turnId: hostTurnIdSchema.parse("turn-1"),
        input: [{ type: "text", text: "not confirmed" }],
      }),
    ).resolves.toMatchObject({ ok: false, error: { code: "unsupported" } });
    expect(transport.steers).toHaveLength(0);
    transport.finish({ status: "succeeded" });
    await session.close();
    await consuming;
    await adapter.close();
  });

  it("completes a root tool window Turn at its result once the steer folded in", async () => {
    const { adapter, transports } = fixture();
    const session = await openSession(adapter);
    const iterator = session.outputs[Symbol.asyncIterator]();
    await session.execute(textTurn("turn-1"));
    const transport = transports[0];
    if (!transport) throw new Error("Fake Claude transport was not created");
    const steered = session.execute({
      type: "turn.steer",
      turnId: hostTurnIdSchema.parse("turn-1"),
      input: [{ type: "text", text: "fold this in" }],
    });
    await vi.waitFor(() => expect(transport.steers).toHaveLength(1));
    const messageId = transport.steers[0]?.messageId ?? "";
    transport.recordSteer(messageId);
    await expect(steered).resolves.toEqual({ ok: true, value: { accepted: true } });
    // Claude drains it after the tool call, before the Root result.
    transport.startSteer(messageId);
    transport.delta("Folded answer.", "folded-answer");
    transport.finish({ status: "succeeded" });
    const outputs = eventOutputs(
      await nextOutputMatching(
        iterator,
        (output) => output.kind === "event" && output.event.type === "turn.completed",
      ),
    );
    expect(outputs.at(-1)).toMatchObject({
      type: "turn.completed",
      turnId: "turn-1",
      outcome: { status: "succeeded" },
    });
    expect(transport.idleLive).toBe(false);
    await session.close();
  });

  it("inserts a steer into the active Turn and does not emit a userMessage item", async () => {
    const { adapter, transports } = fixture();
    const session = await openSession(adapter);
    const outputs: HarnessOutput[] = [];
    const consuming = (async () => {
      for await (const output of session.outputs) outputs.push(output);
    })();
    const started = session.execute(textTurn("turn-1"));
    await vi.waitFor(() => expect(transports[0]?.turns).toHaveLength(1));
    await started;
    const steer = session.execute({
      type: "turn.steer",
      turnId: hostTurnIdSchema.parse("turn-1"),
      input: [{ type: "text", text: "steer this" }],
    });
    await vi.waitFor(() => expect(transports[0]?.steers).toHaveLength(1));
    expect(transports[0]?.steers).toEqual([
      { text: "steer this", messageId: "claude-id-3", priority: "next" },
    ]);
    transports[0]?.recordSteer("claude-id-3");
    await expect(steer).resolves.toEqual({ ok: true, value: { accepted: true } });
    expect(outputs.some(hasUserMessageItem)).toBe(false);
    await expect(session.execute(textTurn("turn-2"))).resolves.toMatchObject({
      ok: false,
      error: { code: "sessionBusy" },
    });
    expect(transports[0]?.turns).toHaveLength(1);
    await expect(
      session.execute({
        type: "turn.steer",
        turnId: hostTurnIdSchema.parse("turn-2"),
        input: [{ type: "text", text: "other" }],
      }),
    ).resolves.toMatchObject({ ok: false, error: { code: "invalidState" } });
    await expect(
      session.execute({
        type: "turn.steer",
        turnId: hostTurnIdSchema.parse("turn-1"),
        input: [{ type: "text", text: "" }],
      }),
    ).resolves.toMatchObject({ ok: false, error: { code: "invalidRequest" } });
    expect(transports[0]?.steers).toHaveLength(1);
    const late = session.execute({
      type: "turn.steer",
      turnId: hostTurnIdSchema.parse("turn-1"),
      input: [{ type: "text", text: "late" }],
    });
    await vi.waitFor(() => expect(transports[0]?.steers).toHaveLength(2));
    // The first steer folds in after the tool call, before the Root result.
    transports[0]?.startSteer("claude-id-3");
    transports[0]?.finish({ status: "succeeded" });
    // Claude already holds the written input and runs it next, so it is still accepted.
    transports[0]?.recordSteer("claude-id-4");
    await expect(late).resolves.toEqual({ ok: true, value: { accepted: true } });
    // The late steer is not drained yet: the Turn stays held and runs it as its next Segment.
    expect(
      outputs.some((output) => output.kind === "event" && output.event.type === "turn.completed"),
    ).toBe(false);
    expect(transports[0]?.idleLive).toBe(true);
    transports[0]?.startSteer("claude-id-4");
    transports[0]?.event({ type: "segment.started" });
    transports[0]?.delta("Late answer.", "late-answer");
    transports[0]?.finish({ status: "succeeded" });
    await vi.waitFor(() =>
      expect(
        outputs.some((output) => output.kind === "event" && output.event.type === "turn.completed"),
      ).toBe(true),
    );
    await expect(
      session.execute({
        type: "turn.steer",
        turnId: hostTurnIdSchema.parse("turn-1"),
        input: [{ type: "text", text: "idle" }],
      }),
    ).resolves.toMatchObject({ ok: false, error: { code: "invalidState" } });
    await session.close();
    await expect(
      session.execute({
        type: "turn.steer",
        turnId: hostTurnIdSchema.parse("turn-1"),
        input: [{ type: "text", text: "closed" }],
      }),
    ).resolves.toMatchObject({ ok: false, error: { code: "invalidState" } });
    expect(outputs.some(hasUserMessageItem)).toBe(false);
    await consuming;
    await adapter.close();
  });

  it("keeps a cancelled Turn open to interrupt the native turn of its written steer", async () => {
    const { adapter, transports } = fixture({ continuationQuiescenceMs: 10 });
    const session = await openSession(adapter);
    const outputs: HarnessOutput[] = [];
    const consuming = (async () => {
      for await (const output of session.outputs) outputs.push(output);
    })();
    const completed = (turnId: string) =>
      outputs.some(
        (output) =>
          output.kind === "event" &&
          output.event.type === "turn.completed" &&
          output.event.turnId === turnId,
      );
    await session.execute(textTurn("turn-1"));
    const transport = transports[0];
    if (!transport) throw new Error("Fake Claude transport was not created");
    const steered = session.execute({
      type: "turn.steer",
      turnId: hostTurnIdSchema.parse("turn-1"),
      input: [{ type: "text", text: "steer then stop" }],
    });
    await vi.waitFor(() => expect(transport.steers).toHaveLength(1));
    const messageId = transport.steers[0]?.messageId ?? "";
    transport.recordSteer(messageId);
    await expect(steered).resolves.toEqual({ ok: true, value: { accepted: true } });

    await expect(
      session.execute({ type: "turn.cancel", turnId: hostTurnIdSchema.parse("turn-1") }),
    ).resolves.toEqual({ ok: true, value: { cancellationRequested: true } });
    // Claude Code 2.1.316 ends the interrupted Root with its result, then still runs the
    // written steer as its next native turn: the interrupt does not drop queued input.
    transport.finish({ status: "cancelled", reason: "aborted_tools" });
    await Promise.resolve();
    expect(completed("turn-1")).toBe(false);
    // A new Turn must not take over the stream that still owes the steer's native turn.
    await expect(session.execute(textTurn("turn-2"))).resolves.toMatchObject({
      ok: false,
      error: { code: "sessionBusy" },
    });

    transport.startSteer(messageId);
    await vi.waitFor(() => expect(transport.abortContinuation).toHaveBeenCalledTimes(2));
    transport.event({ type: "segment.started" });
    transport.delta("Stale steer answer.", "stale-steer-answer");
    transport.finish({ status: "cancelled", reason: "aborted_streaming" });
    await vi.waitFor(() => expect(completed("turn-1")).toBe(true));
    expect(
      outputs.find((output) => output.kind === "event" && output.event.type === "turn.completed"),
    ).toMatchObject({ event: { turnId: "turn-1", outcome: { status: "cancelled" } } });

    await expect(session.execute(textTurn("turn-2"))).resolves.toEqual({
      ok: true,
      value: { turnId: "turn-2" },
    });
    transport.delta("Fresh answer.", "fresh-answer");
    transport.finish({ status: "succeeded" });
    await vi.waitFor(() => expect(completed("turn-2")).toBe(true));
    const turnTwoText = outputs
      .flatMap((output) =>
        output.kind === "event" &&
        output.event.type === "item.completed" &&
        output.event.turnId === "turn-2" &&
        output.event.snapshot.item.type === "agentMessage"
          ? [output.event.snapshot.item.text]
          : [],
      )
      .join("");
    expect(turnTwoText).toBe("Fresh answer.");
    expect(
      outputs.some(
        (output) => output.kind === "event" && output.event.type === "turn.autonomous.started",
      ),
    ).toBe(false);
    await session.close();
    await consuming;
    await adapter.close();
  });

  it("preserves cancellation when a native steer starts before its idle accumulator exists", async () => {
    const { adapter, dependencies } = fixture({ continuationQuiescenceMs: 10 });
    const fakeQuery = new FakeQuery();
    let transport: ClaudeSdkTransport | undefined;
    let writtenInput: AsyncIterator<SDKUserMessage> | undefined;
    dependencies.createTransport = (input) => {
      transport = new ClaudeSdkTransport({
        ...input,
        command: process.execPath,
        closeTimeoutMs: 50,
        queryFactory: ({ prompt }) => {
          if (typeof prompt === "string") throw new Error("Expected streaming input");
          writtenInput = prompt[Symbol.asyncIterator]();
          return fakeQuery as unknown as Query;
        },
      });
      return transport;
    };
    const session = await openSession(adapter);
    const outputs: HarnessOutput[] = [];
    const consuming = (async () => {
      for await (const output of session.outputs) outputs.push(output);
    })();
    const completed = (turnId: string) =>
      outputs.find(
        (output) =>
          output.kind === "event" &&
          output.event.type === "turn.completed" &&
          output.event.turnId === turnId,
      );
    try {
      await session.execute(textTurn("turn-1"));
      if (!writtenInput) throw new Error("SDK streaming input was not created");
      await writtenInput.next();
      fakeQuery.push({
        type: "system",
        subtype: "init",
        capabilities: ["msg_lifecycle_v1"],
      } as unknown as SDKMessage);
      fakeQuery.push({
        type: "assistant",
        parent_tool_use_id: null,
        message: {
          role: "assistant",
          content: [
            { type: "tool_use", id: "toolu_root", name: "Bash", input: { command: "sleep 1" } },
          ],
        },
      } as unknown as SDKMessage);
      await vi.waitFor(() => expect(transport?.canSteerActiveTurn()).toBe(true));
      const steered = session.execute({
        type: "turn.steer",
        turnId: hostTurnIdSchema.parse("turn-1"),
        input: [{ type: "text", text: "steer then stop" }],
      });
      const steer = await writtenInput.next();
      const messageId = steer.value?.uuid;
      expect(messageId).toBeTruthy();
      fakeQuery.push({
        type: "command_lifecycle",
        command_uuid: messageId,
        state: "queued",
      } as unknown as SDKMessage);
      await expect(steered).resolves.toEqual({ ok: true, value: { accepted: true } });
      await session.execute({ type: "turn.cancel", turnId: hostTurnIdSchema.parse("turn-1") });
      expect(fakeQuery.interrupt).toHaveBeenCalledOnce();
      fakeQuery.push({
        type: "result",
        subtype: "error_during_execution",
        is_error: true,
        terminal_reason: "aborted_tools",
      } as unknown as SDKMessage);
      await vi.waitFor(() => expect(transport?.canSteerActiveTurn()).toBe(true));
      expect(completed("turn-1")).toBeUndefined();
      await expect(session.execute(textTurn("turn-2"))).resolves.toMatchObject({
        ok: false,
        error: { code: "sessionBusy" },
      });

      // This receipt is the first idle frame: its takeover callback interrupts before
      // the consume loop would normally create the continuation's accumulator.
      fakeQuery.push({
        type: "command_lifecycle",
        command_uuid: messageId,
        state: "started",
      } as unknown as SDKMessage);
      await vi.waitFor(() => expect(fakeQuery.interrupt).toHaveBeenCalledTimes(2));
      fakeQuery.push({ type: "system", subtype: "init" } as unknown as SDKMessage);
      fakeQuery.push({
        type: "result",
        subtype: "error_during_execution",
        is_error: true,
        terminal_reason: "aborted_streaming",
      } as unknown as SDKMessage);
      await vi.waitFor(() =>
        expect(completed("turn-1")).toMatchObject({
          event: { outcome: { status: "cancelled" } },
        }),
      );
      await expect(session.execute(textTurn("turn-2"))).resolves.toMatchObject({ ok: true });
      fakeQuery.push({
        type: "result",
        subtype: "success",
        is_error: false,
        terminal_reason: "completed",
      } as unknown as SDKMessage);
      await vi.waitFor(() =>
        expect(completed("turn-2")).toMatchObject({
          event: { outcome: { status: "succeeded" } },
        }),
      );
      expect(
        outputs.some(
          (output) => output.kind === "event" && output.event.type === "turn.autonomous.started",
        ),
      ).toBe(false);
    } finally {
      await session.close();
      await consuming;
      await adapter.close();
    }
  });

  it("omits Auto when no runtime Model explicitly supports it", async () => {
    const { adapter, dependencies } = fixture();
    vi.mocked(dependencies.createInspector).mockReturnValueOnce({
      inspect: vi.fn(async () => ({
        models: [{ value: "default", displayName: "Custom Model" }],
        canSelectModel: true,
        canSelectPermissionMode: true,
      })),
      close: vi.fn(async () => undefined),
    });

    await expect(adapter.inspect({ cwd: "/no-auto" })).resolves.toMatchObject({
      status: "ready",
      permissionModes: {
        defaultModeId: "default",
        modes: [
          { id: "plan" },
          { id: "default" },
          { id: "acceptEdits" },
          { id: "bypassPermissions" },
        ],
      },
      capabilities: { configuration: { selectPermissionMode: true } },
    });
  });

  it("coalesces concurrent inspection and does not cache failures or unsupported capability", async () => {
    const { adapter, dependencies } = fixture();
    const pending = deferred<{
      models: unknown[];
      canSelectModel: boolean;
      canSelectPermissionMode: boolean;
    }>();
    const close = vi.fn(async () => undefined);
    vi.mocked(dependencies.createInspector)
      .mockReturnValueOnce({ inspect: () => pending.promise, close })
      .mockReturnValueOnce({
        inspect: async () => {
          throw new Error("synthetic startup failure");
        },
        close,
      })
      .mockReturnValueOnce({
        inspect: async () => ({
          models: [],
          canSelectModel: false,
          canSelectPermissionMode: false,
        }),
        close,
      })
      .mockReturnValueOnce({
        inspect: async () => ({
          models: [],
          canSelectModel: false,
          canSelectPermissionMode: false,
        }),
        close,
      });

    const first = adapter.inspect({ cwd: "/coalesced" });
    const second = adapter.inspect({ cwd: "/coalesced" });
    expect(dependencies.createInspector).toHaveBeenCalledOnce();
    pending.resolve({
      models: [{ value: "default", displayName: "Default" }],
      canSelectModel: true,
      canSelectPermissionMode: true,
    });
    await expect(Promise.all([first, second])).resolves.toHaveLength(2);

    await expect(adapter.inspect({ cwd: "/failure" })).resolves.toMatchObject({
      status: "error",
    });
    await expect(adapter.inspect({ cwd: "/failure" })).resolves.toMatchObject({
      status: "unavailable",
      error: { code: "unavailable", retryable: false },
    });
    await expect(adapter.inspect({ cwd: "/unsupported" })).resolves.toMatchObject({
      status: "unavailable",
      error: { code: "unavailable", retryable: false },
    });
    expect(dependencies.createInspector).toHaveBeenCalledTimes(4);
    expect(close).toHaveBeenCalledTimes(4);

    // Explicit refresh: true bypasses an in-flight inspection instead of reusing it.
    const inFlightPending = deferred<{
      models: Array<{ value: string; displayName: string }>;
      canSelectModel: boolean;
      canSelectPermissionMode: boolean;
    }>();
    dependencies.createInspector
      .mockReturnValueOnce({
        inspect: () => inFlightPending.promise,
        close,
      })
      .mockReturnValueOnce({
        inspect: async () => ({
          models: [
            { value: "default", displayName: "Default" },
            { value: "claude-sonnet-4-6", displayName: "Sonnet 4.6" },
          ],
          canSelectModel: true,
          canSelectPermissionMode: true,
        }),
        close,
      });
    const staleInFlight = adapter.inspect({ cwd: "/refresh-in-flight" });
    const forcedRefresh = adapter.inspect({ cwd: "/refresh-in-flight", refresh: true });
    expect(dependencies.createInspector).toHaveBeenCalledTimes(6);
    await expect(forcedRefresh).resolves.toMatchObject({
      status: "ready",
      catalog: {
        models: expect.arrayContaining([expect.objectContaining({ label: "Sonnet 4.6" })]),
      },
    });
    inFlightPending.resolve({
      models: [{ value: "default", displayName: "Default" }],
      canSelectModel: true,
      canSelectPermissionMode: true,
    });
    await staleInFlight;
    await expect(adapter.inspect({ cwd: "/refresh-in-flight" })).resolves.toMatchObject({
      status: "ready",
      catalog: {
        models: expect.arrayContaining([expect.objectContaining({ label: "Sonnet 4.6" })]),
      },
    });
  });

  it("reports a missing installation without starting a Transport", async () => {
    const { adapter, dependencies, inspectInstallation } = fixture();
    inspectInstallation.mockImplementationOnce(() => {
      throw new ClaudeCodeExecutableError("Claude Code is not installed");
    });

    await expect(adapter.inspect()).resolves.toMatchObject({
      status: "notInstalled",
      error: { code: "notInstalled", retryable: false },
    });
    expect(dependencies.createTransport).not.toHaveBeenCalled();
  });

  it("restores a Subagent prompt from Parent history when native Child history omits it", async () => {
    const { adapter, dependencies, history } = fixture();
    history.push(
      {
        type: "assistant",
        uuid: "root-agent",
        session_id: "source-session",
        message: {
          role: "assistant",
          content: [
            {
              type: "tool_use",
              id: "agent-call",
              name: "Agent",
              input: { prompt: "inspect files", description: "Inspect files" },
            },
          ],
        },
      },
      {
        type: "user",
        uuid: "root-agent-result",
        session_id: "source-session",
        message: {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: "agent-call",
              content: "done\nagentId: native-agent-1 (use SendMessage to continue)",
            },
          ],
        },
      },
    );
    vi.mocked(dependencies.readSubagentMessages).mockResolvedValueOnce([
      {
        type: "assistant",
        uuid: "subagent-answer",
        session_id: "source-session",
        message: { role: "assistant", content: [{ type: "text", text: "Inspection done" }] },
      },
    ]);

    await expect(
      adapter.subagents.readSnapshot({
        parent: nativeSessionRefSchema.parse({
          harnessId: "claude-code",
          nativeSessionId: "source-session",
          formatVersion: 1,
        }),
        nativeSubagentId: "native-agent-1",
        cwd: "/synthetic",
      }),
    ).resolves.toMatchObject({
      ok: true,
      value: {
        turns: [
          {
            input: [{ type: "text", text: "inspect files" }],
            items: [{ item: { type: "agentMessage", text: "Inspection done" } }],
          },
        ],
      },
    });
    expect(dependencies.readSessionMessages).toHaveBeenCalledWith({
      cwd: "/synthetic",
      sessionId: "source-session",
    });
  });

  it.each([false, true])(
    "reads and resumes Native history without starting a Transport until the next Turn (steered=%s)",
    async (steered) => {
      const { adapter, dependencies, history, transports } = fixture();
      const sourceRef = nativeSessionRefSchema.parse({
        harnessId: "claude-code",
        nativeSessionId: "source-session",
        formatVersion: 1,
      });
      history.push(
        {
          type: "user",
          uuid: "source-user",
          session_id: "source-session",
          message: { role: "user", content: "source prompt" },
        },
        ...(steered
          ? [queuedCommand("source-attachment", "sdk-steer", "source steer", "source-session")]
          : []),
        {
          type: "assistant",
          uuid: "source-assistant",
          session_id: "source-session",
          message: {
            role: "assistant",
            content: [{ type: "text", text: "source response" }],
            stop_reason: "end_turn",
          },
        },
      );

      const opened = await adapter.open({
        kind: "resume",
        cwd: "/synthetic",
        nativeRef: sourceRef,
        knownTurnRefs: [nativeTurnRefSchema.parse({ ...sourceRef, nativeTurnKey: "source-user" })],
      });
      if (!opened.ok) throw new Error(opened.error.message);
      expect(opened.value.initialState).toEqual({ nativeRef: sourceRef });
      await expect(opened.value.readSnapshot()).resolves.toMatchObject({
        ok: true,
        value: {
          turns: [
            {
              nativeTurnRef: { nativeTurnKey: "source-user" },
              checkpoint: { checkpointId: "source-assistant" },
              input: [{ type: "text", text: "source prompt" }],
              items: [
                ...(steered
                  ? [
                      {
                        item: {
                          type: "userMessage",
                          itemId: "source-attachment",
                          input: [{ text: "source steer" }],
                        },
                      },
                    ]
                  : []),
                { item: { type: "agentMessage", text: "source response" } },
              ],
            },
          ],
        },
      });
      expect(dependencies.createTransport).not.toHaveBeenCalled();

      const iterator = opened.value.outputs[Symbol.asyncIterator]();
      await expect(opened.value.execute(textTurn("continued"))).resolves.toMatchObject({
        ok: true,
      });
      expect(dependencies.createTransport).toHaveBeenCalledWith(
        expect.objectContaining({
          cwd: path.resolve("/synthetic"),
          sessionId: "source-session",
          openMode: "resume",
        }),
      );
      expect(await nextEvent(iterator)).toMatchObject({
        type: "session.state.changed",
        state: { nativeRef: sourceRef },
      });
      expect((await nextEvent(iterator)).type).toBe("turn.started");
      expect((await nextEvent(iterator)).type).toBe("item.started");
      transports[0]?.finish({ status: "succeeded" });
      await nextEvent(iterator);
      await nextEvent(iterator);
      await opened.value.close();
    },
  );

  it("defers resumed Query startup until the next Turn and applies the final configuration", async () => {
    const { adapter, dependencies, transports } = fixture();
    const sourceRef = nativeSessionRefSchema.parse({
      harnessId: "claude-code",
      nativeSessionId: "resume-for-selection",
      formatVersion: 1,
    });
    const opened = await adapter.open({ kind: "resume", cwd: "/synthetic", nativeRef: sourceRef });
    if (!opened.ok) throw new Error(opened.error.message);
    const session = opened.value;
    const iterator = session.outputs[Symbol.asyncIterator]();
    const alias = encodeClaudeModelRef("sonnet");

    await expect(session.execute({ type: "model.select", model: alias })).resolves.toEqual({
      ok: true,
      value: { completed: true },
    });
    await expect(nextEvent(iterator)).resolves.toMatchObject({
      type: "session.state.changed",
      state: { nativeRef: sourceRef, effectiveModel: alias },
    });
    await expect(
      session.execute({
        type: "thinking.select",
        thinkingOptionId: harnessThinkingOptionIdSchema.parse("high"),
      }),
    ).resolves.toEqual({ ok: true, value: { completed: true } });
    await nextEvent(iterator);
    await expect(
      session.execute({
        type: "permissionMode.select",
        permissionModeId: harnessPermissionModeIdSchema.parse("auto"),
      }),
    ).resolves.toEqual({ ok: true, value: { completed: true } });
    await nextEvent(iterator);
    expect(dependencies.createTransport).not.toHaveBeenCalled();

    await expect(session.execute(textTurn("configured-turn"))).resolves.toMatchObject({ ok: true });
    expect(dependencies.createTransport).toHaveBeenCalledWith(
      expect.objectContaining({
        model: "sonnet",
        openMode: "resume",
        sessionId: "resume-for-selection",
        thinkingOptionId: "high",
        permissionMode: "auto",
      }),
    );
    expect(transports[0]?.setModel).not.toHaveBeenCalled();
    expect(transports[0]?.setThinkingOption).not.toHaveBeenCalled();
    expect(transports[0]?.setPermissionMode).not.toHaveBeenCalled();
    await nextEvent(iterator);
    await nextEvent(iterator);
    await nextEvent(iterator);
    transports[0]?.finish({ status: "succeeded" });
    await nextEvent(iterator);
    await nextEvent(iterator);
    await session.close();
  });

  it("forks an exact Native prefix from a worktree while later source history continues", async () => {
    const { adapter, dependencies } = fixture();
    vi.mocked(dependencies.getSessionInfo).mockResolvedValueOnce({
      cwd: "/synthetic/.claude/worktrees/topic",
    });
    const sourceRef = nativeSessionRefSchema.parse({
      harnessId: "claude-code",
      nativeSessionId: "source-session",
      formatVersion: 1,
    });
    const checkpoint = nativeCheckpointRefSchema.parse({
      harnessId: "claude-code",
      nativeSessionId: "source-session",
      checkpointId: "source-assistant-1",
      formatVersion: 1,
    });
    const histories = new Map<string, unknown[]>([
      [
        "source-session",
        [
          {
            type: "user",
            uuid: "source-user-1",
            session_id: "source-session",
            message: { role: "user", content: "first prompt" },
          },
          {
            type: "assistant",
            uuid: "source-assistant-1",
            session_id: "source-session",
            message: { role: "assistant", content: [{ type: "text", text: "first response" }] },
          },
          {
            type: "user",
            uuid: "source-user-2",
            session_id: "source-session",
            message: { role: "user", content: "second prompt" },
          },
          {
            type: "assistant",
            uuid: "source-assistant-2",
            session_id: "source-session",
            message: { role: "assistant", content: [{ type: "text", text: "second response" }] },
          },
        ],
      ],
    ]);
    vi.mocked(dependencies.readSessionMessages).mockImplementation(async ({ sessionId }) =>
      structuredClone(histories.get(sessionId) ?? []),
    );
    vi.mocked(dependencies.forkSession).mockImplementationOnce(async () => {
      histories.get("source-session")?.push(
        {
          type: "user",
          uuid: "source-user-3",
          session_id: "source-session",
          message: { role: "user", content: "active prompt" },
        },
        {
          type: "assistant",
          uuid: "source-assistant-3",
          session_id: "source-session",
          message: { role: "assistant", content: [{ type: "text", text: "active response" }] },
        },
      );
      histories.set("derived-session", [
        {
          type: "user",
          uuid: "derived-user-1",
          session_id: "derived-session",
          message: { role: "user", content: "first prompt" },
        },
        {
          type: "assistant",
          uuid: "derived-assistant-1",
          session_id: "derived-session",
          message: { role: "assistant", content: [{ type: "text", text: "first response" }] },
        },
      ]);
      return { sessionId: "derived-session" };
    });

    const opened = await adapter.open({ kind: "fork", cwd: "/synthetic", sourceRef, checkpoint });
    if (!opened.ok) throw new Error(opened.error.message);
    expect(opened.value.initialState).toMatchObject({
      nativeRef: { nativeSessionId: "derived-session" },
    });
    await expect(opened.value.readSnapshot()).resolves.toMatchObject({
      ok: true,
      value: {
        turns: [
          {
            nativeTurnRef: { nativeTurnKey: "derived-user-1" },
            checkpoint: { checkpointId: "derived-assistant-1" },
            input: [{ text: "first prompt" }],
          },
        ],
      },
    });
    expect(dependencies.forkSession).toHaveBeenCalledWith({
      checkpointId: "source-assistant-1",
      cwd: path.resolve("/synthetic"),
      sourceSessionId: "source-session",
    });
    expect(dependencies.deleteSession).not.toHaveBeenCalled();
    expect(dependencies.createTransport).not.toHaveBeenCalled();
    await opened.value.close();
  });

  it("rejects missing resumed history and stale Fork Checkpoints without a Native Fork", async () => {
    const { adapter, dependencies, history } = fixture();
    const sourceRef = nativeSessionRefSchema.parse({
      harnessId: "claude-code",
      nativeSessionId: "source-session",
      formatVersion: 1,
    });
    const checkpoint = nativeCheckpointRefSchema.parse({
      harnessId: "claude-code",
      nativeSessionId: "source-session",
      checkpointId: "stale-checkpoint",
      formatVersion: 1,
    });

    const resumed = await adapter.open({ kind: "resume", cwd: "/synthetic", nativeRef: sourceRef });
    if (!resumed.ok) throw new Error(resumed.error.message);
    await expect(resumed.value.readSnapshot()).resolves.toMatchObject({
      ok: false,
      error: { code: "sessionNotFound" },
    });
    const foreignCheckpoint = nativeCheckpointRefSchema.parse({
      harnessId: "claude-code",
      nativeSessionId: "other-session",
      checkpointId: "foreign-checkpoint",
      formatVersion: 1,
    });
    await expect(
      adapter.open({
        kind: "fork",
        cwd: "/synthetic",
        sourceRef,
        checkpoint: foreignCheckpoint,
      }),
    ).resolves.toMatchObject({ ok: false, error: { code: "invalidRequest" } });
    history.push(
      {
        type: "user",
        uuid: "source-user",
        session_id: "source-session",
        message: { role: "user", content: "source prompt" },
      },
      {
        type: "assistant",
        uuid: "source-assistant",
        session_id: "source-session",
        message: { role: "assistant", content: [{ type: "text", text: "source response" }] },
      },
    );
    await expect(
      adapter.open({ kind: "fork", cwd: "/synthetic", sourceRef, checkpoint }),
    ).resolves.toMatchObject({ ok: false, error: { code: "checkpointNotFound" } });
    expect(dependencies.forkSession).not.toHaveBeenCalled();
    expect(dependencies.createTransport).not.toHaveBeenCalled();
    await resumed.value.close();
  });

  it("deletes a Native Fork whose remapped history is not the requested prefix", async () => {
    const { adapter, dependencies } = fixture();
    const sourceRef = nativeSessionRefSchema.parse({
      harnessId: "claude-code",
      nativeSessionId: "source-session",
      formatVersion: 1,
    });
    const checkpoint = nativeCheckpointRefSchema.parse({
      harnessId: "claude-code",
      nativeSessionId: "source-session",
      checkpointId: "source-assistant",
      formatVersion: 1,
    });
    const sourceHistory = [
      {
        type: "user",
        uuid: "source-user",
        session_id: "source-session",
        message: { role: "user", content: "source prompt" },
      },
      {
        type: "assistant",
        uuid: "source-assistant",
        session_id: "source-session",
        message: { role: "assistant", content: [{ type: "text", text: "source response" }] },
      },
    ];
    const derivedHistory = [
      {
        type: "user",
        uuid: "derived-user",
        session_id: "derived-session",
        message: { role: "user", content: "wrong prompt" },
      },
      {
        type: "assistant",
        uuid: "derived-assistant",
        session_id: "derived-session",
        message: { role: "assistant", content: [{ type: "text", text: "wrong response" }] },
      },
    ];
    vi.mocked(dependencies.readSessionMessages).mockImplementation(async ({ sessionId }) =>
      structuredClone(sessionId === "derived-session" ? derivedHistory : sourceHistory),
    );

    await expect(
      adapter.open({ kind: "fork", cwd: "/synthetic", sourceRef, checkpoint }),
    ).resolves.toMatchObject({ ok: false, error: { code: "protocolError" } });
    expect(dependencies.deleteSession).toHaveBeenCalledWith({
      cwd: path.resolve("/synthetic"),
      sessionId: "derived-session",
    });
    expect(dependencies.createTransport).not.toHaveBeenCalled();
  });

  it("starts lazily and emits a complete text lifecycle", async () => {
    const { adapter, transports } = fixture();
    const session = await openSession(adapter);
    const iterator = session.outputs[Symbol.asyncIterator]();

    await expect(session.execute(textTurn("turn-1"))).resolves.toEqual({
      ok: true,
      value: { turnId: "turn-1" },
    });
    expect(transports[0]?.start).toHaveBeenCalledOnce();
    expect(await nextEvent(iterator)).toMatchObject({
      type: "session.state.changed",
      state: { effectiveModel: CLAUDE_DEFAULT_MODEL_REF },
    });
    expect((await nextEvent(iterator)).type).toBe("turn.started");
    expect((await nextEvent(iterator)).type).toBe("item.started");
    transports[0]?.delta("hello");
    expect(await nextEvent(iterator)).toMatchObject({
      type: "item.updated",
      update: { type: "text.append", text: "hello" },
    });
    transports[0]?.event({
      type: "message.completed",
      messageId: "synthetic-assistant",
      checkpointId: "native-assistant",
    });
    transports[0]?.finish({ status: "succeeded" });
    expect(await nextEvent(iterator)).toMatchObject({
      type: "item.completed",
      snapshot: { item: { text: "hello" }, outcome: { status: "succeeded" } },
    });
    expect(await nextEvent(iterator)).toMatchObject({
      type: "turn.completed",
      nativeTurnRef: {
        harnessId: "claude-code",
        nativeSessionId: transports[0]?.sessionId,
        nativeTurnKey: transports[0]?.turns[0]?.userMessageId,
        formatVersion: 1,
      },
      outcome: {
        status: "succeeded",
        checkpoint: {
          harnessId: "claude-code",
          nativeSessionId: transports[0]?.sessionId,
          checkpointId: "native-assistant",
          formatVersion: 1,
        },
      },
    });
    await session.close();
  });

  it("declares native auto titles and publishes the persisted title after a successful Turn", async () => {
    const { adapter, readNativeTitle, transports } = fixture();
    readNativeTitle.mockResolvedValue("毕设数据来源的 C 开头项");
    const session = await openSession(adapter);
    expect(session.capabilities.nativeAutoTitle).toBe(true);
    expect(readNativeTitle).not.toHaveBeenCalled();
    const iterator = session.outputs[Symbol.asyncIterator]();
    const completeTurn = async (id: string) => {
      await session.execute(textTurn(id));
      for (;;) {
        if ((await nextEvent(iterator)).type === "turn.started") break;
      }
      transports[0]?.finish({ status: "succeeded" });
      for (;;) {
        if ((await nextEvent(iterator)).type === "turn.completed") break;
      }
    };

    await completeTurn("first-turn");
    expect(readNativeTitle).toHaveBeenCalledExactlyOnceWith({
      cwd: path.resolve("/synthetic"),
      sessionId: transports[0]?.sessionId,
    });
    await expect(nextEvent(iterator)).resolves.toEqual({
      type: "session.title.changed",
      title: "毕设数据来源的 C 开头项",
    });

    // A published title is never re-read; the Host keeps the first native title.
    await completeTurn("second-turn");
    expect(readNativeTitle).toHaveBeenCalledTimes(1);
    await session.close();
  });

  it("retries the native title read after later Turns until Claude Code has persisted one", async () => {
    const { adapter, readNativeTitle, transports } = fixture();
    readNativeTitle.mockResolvedValueOnce(null).mockResolvedValue("MLP 的概念");
    const session = await openSession(adapter);
    const iterator = session.outputs[Symbol.asyncIterator]();
    const completeTurn = async (id: string) => {
      await session.execute(textTurn(id));
      for (;;) {
        if ((await nextEvent(iterator)).type === "turn.started") break;
      }
      transports[0]?.finish({ status: "succeeded" });
      for (;;) {
        if ((await nextEvent(iterator)).type === "turn.completed") break;
      }
    };

    await completeTurn("untitled-turn");
    expect(readNativeTitle).toHaveBeenCalledTimes(1);
    await completeTurn("titled-turn");
    expect(readNativeTitle).toHaveBeenCalledTimes(2);

    await expect(nextEvent(iterator)).resolves.toEqual({
      type: "session.title.changed",
      title: "MLP 的概念",
    });
    await session.close();
  });

  it("republishes the stored native title when a known Session opens", async () => {
    const { adapter, readNativeTitle } = fixture();
    readNativeTitle.mockResolvedValue("剩余的 issue");
    const sourceRef = nativeSessionRefSchema.parse({
      harnessId: "claude-code",
      nativeSessionId: "resumed-with-title",
      formatVersion: 1,
    });

    const opened = await adapter.open({ kind: "resume", cwd: "/synthetic", nativeRef: sourceRef });
    if (!opened.ok) throw new Error(opened.error.message);

    expect(readNativeTitle).toHaveBeenCalledExactlyOnceWith({
      cwd: path.resolve("/synthetic"),
      sessionId: "resumed-with-title",
    });
    await expect(nextEvent(opened.value.outputs[Symbol.asyncIterator]())).resolves.toEqual({
      type: "session.title.changed",
      title: "剩余的 issue",
    });
    await opened.value.close();
  });

  it("exposes Claude compact as a command whose native events drive the standard UI lifecycle", async () => {
    const { adapter, transports } = fixture();
    const session = await openSession(adapter);
    const iterator = session.outputs[Symbol.asyncIterator]();
    const commands = session.commands;
    if (!commands) throw new Error("Claude Code Session did not expose commands");

    await expect(commands.list()).resolves.toMatchObject({
      ok: true,
      value: {
        commands: [
          { id: "claude.compact", invocation: "/compact" },
          { id: "claude.init", invocation: "/init", argumentMode: "none" },
          { id: "claude.recap", invocation: "/recap", argumentMode: "none" },
        ],
      },
    });
    await expect(
      commands.execute({
        turnId: hostTurnIdSchema.parse("manual-compact"),
        commandId: "claude.compact",
        arguments: { text: "Keep implementation details" },
      }),
    ).resolves.toEqual({ ok: true, value: { turnId: "manual-compact" } });

    expect((await nextEvent(iterator)).type).toBe("session.state.changed");
    expect(await nextEvent(iterator)).toEqual({
      type: "turn.started",
      turnId: "manual-compact",
    });
    const transport = transports[0];
    if (!transport) throw new Error("Fake Claude transport was not created");
    transport.contextUsage = { usedTokens: 30, maxTokens: 200, model: "runtime-default" };
    transport.event({ type: "compaction.started" });
    const started = await nextEvent(iterator);
    if (started.type !== "item.started" || started.item.type !== "contextCompaction") {
      throw new Error("Manual compaction did not start a Context Compaction Item");
    }
    expect(started).toMatchObject({
      type: "item.started",
      turnId: "manual-compact",
      item: { type: "contextCompaction" },
    });
    transport.event({ type: "compaction.completed", outcome: "succeeded" });
    expect(await nextEvent(iterator)).toMatchObject({
      type: "item.completed",
      turnId: "manual-compact",
      snapshot: {
        item: { type: "contextCompaction", itemId: started.item.itemId },
        outcome: { status: "succeeded" },
      },
    });
    transport.finish({ status: "succeeded" });
    expect(await nextEvent(iterator)).toEqual({
      type: "turn.completed",
      turnId: "manual-compact",
      outcome: { status: "succeeded" },
    });
    expect(transport.compactCalls).toEqual([
      {
        userMessageId: expect.any(String),
        customInstructions: "Keep implementation details",
      },
    ]);
    expect(transport.turns).toEqual([]);
    await session.close();
  });

  it("validates Claude compact arguments and rejects it while busy", async () => {
    const { adapter, transports } = fixture();
    const session = await openSession(adapter);
    const commands = session.commands;
    if (!commands) throw new Error("Claude Code Session did not expose commands");

    await expect(
      commands.execute({
        turnId: hostTurnIdSchema.parse("invalid-compact"),
        commandId: "claude.compact",
        arguments: { text: 1 },
      }),
    ).resolves.toMatchObject({ ok: false, error: { code: "invalidRequest" } });
    await expect(
      commands.execute({
        turnId: hostTurnIdSchema.parse("unknown-argument"),
        commandId: "claude.compact",
        arguments: { text: "ok", extra: true },
      }),
    ).resolves.toMatchObject({ ok: false, error: { code: "invalidRequest" } });
    await expect(
      commands.execute({
        turnId: hostTurnIdSchema.parse("init-with-args"),
        commandId: "claude.init",
        arguments: { text: "nope" },
      }),
    ).resolves.toMatchObject({ ok: false, error: { code: "invalidRequest" } });
    await expect(
      commands.execute({
        turnId: hostTurnIdSchema.parse("unknown-command"),
        commandId: "claude.unknown",
      }),
    ).resolves.toMatchObject({ ok: false, error: { code: "unsupported" } });

    const iterator = session.outputs[Symbol.asyncIterator]();
    await session.execute(textTurn("busy"));
    expect((await nextEvent(iterator)).type).toBe("session.state.changed");
    expect((await nextEvent(iterator)).type).toBe("turn.started");
    await expect(
      commands.execute({
        turnId: hostTurnIdSchema.parse("rejected-compact"),
        commandId: "claude.compact",
      }),
    ).resolves.toMatchObject({ ok: false, error: { code: "sessionBusy" } });
    transports[0]?.finish({ status: "succeeded" });
    for (;;) {
      if ((await nextEvent(iterator)).type === "turn.completed") break;
    }
    await session.close();
  });

  it("cancels a running Claude compact temporary Turn", async () => {
    const { adapter, transports } = fixture();
    const session = await openSession(adapter);
    const iterator = session.outputs[Symbol.asyncIterator]();
    const commands = session.commands;
    if (!commands) throw new Error("Claude Code Session did not expose commands");
    const turnId = hostTurnIdSchema.parse("cancel-compact");

    await commands.execute({ turnId, commandId: "claude.compact" });
    expect((await nextEvent(iterator)).type).toBe("session.state.changed");
    expect(await nextEvent(iterator)).toEqual({ type: "turn.started", turnId });
    const transport = transports[0];
    if (!transport) throw new Error("Fake Claude transport was not created");
    transport.event({ type: "compaction.started" });
    await nextEvent(iterator);

    await expect(session.execute({ type: "turn.cancel", turnId })).resolves.toEqual({
      ok: true,
      value: { cancellationRequested: true },
    });
    transport.finish({ status: "cancelled", reason: "aborted_streaming" });
    expect(await nextEvent(iterator)).toMatchObject({
      type: "item.completed",
      snapshot: {
        item: { type: "contextCompaction" },
        outcome: { status: "cancelled" },
      },
    });
    expect(await nextEvent(iterator)).toMatchObject({
      type: "turn.completed",
      turnId,
      outcome: { status: "cancelled" },
    });
    expect(transport.abort).toHaveBeenCalledOnce();
    await session.close();
  });

  it("runs Claude init as a command Turn that writes through native tools", async () => {
    const { adapter, transports } = fixture();
    const session = await openSession(adapter);
    const iterator = session.outputs[Symbol.asyncIterator]();
    const commands = session.commands;
    if (!commands) throw new Error("Claude Code Session did not expose commands");
    const turnId = hostTurnIdSchema.parse("manual-init");

    await expect(commands.execute({ turnId, commandId: "claude.init" })).resolves.toEqual({
      ok: true,
      value: { turnId },
    });
    expect((await nextEvent(iterator)).type).toBe("session.state.changed");
    expect(await nextEvent(iterator)).toEqual({ type: "turn.started", turnId });
    expect(await nextEvent(iterator)).toMatchObject({
      type: "item.started",
      turnId,
      item: { type: "agentMessage", text: "" },
    });
    const transport = transports[0];
    if (!transport) throw new Error("Fake Claude transport was not created");
    transport.delta("Created CLAUDE.md", "init-assistant");
    expect(await nextEvent(iterator)).toMatchObject({
      type: "item.updated",
      update: { type: "text.append", text: "Created CLAUDE.md" },
    });
    transport.finish({ status: "succeeded" });
    expect(await nextEvent(iterator)).toMatchObject({
      type: "item.completed",
      snapshot: { item: { type: "agentMessage", text: "Created CLAUDE.md" } },
    });
    expect(await nextEvent(iterator)).toEqual({
      type: "turn.completed",
      turnId,
      outcome: { status: "succeeded" },
    });
    expect(transport.initCalls).toEqual([expect.any(String)]);
    expect(transport.turns).toEqual([]);
    expect(transport.compactCalls).toEqual([]);
    await session.close();
  });

  it("projects Claude recap local output as a one-line Agent Message", async () => {
    const { adapter, transports } = fixture();
    const session = await openSession(adapter);
    const iterator = session.outputs[Symbol.asyncIterator]();
    const commands = session.commands;
    if (!commands) throw new Error("Claude Code Session did not expose commands");
    const turnId = hostTurnIdSchema.parse("manual-recap");

    await expect(commands.execute({ turnId, commandId: "claude.recap" })).resolves.toEqual({
      ok: true,
      value: { turnId },
    });
    expect((await nextEvent(iterator)).type).toBe("session.state.changed");
    expect(await nextEvent(iterator)).toEqual({ type: "turn.started", turnId });
    expect((await nextEvent(iterator)).type).toBe("item.started");
    const transport = transports[0];
    if (!transport) throw new Error("Fake Claude transport was not created");
    transport.delta("Built compact command and subagent projection.", "recap-assistant");
    expect(await nextEvent(iterator)).toMatchObject({
      type: "item.updated",
      update: { type: "text.append", text: "Built compact command and subagent projection." },
    });
    transport.finish({ status: "succeeded" });
    expect(await nextEvent(iterator)).toMatchObject({
      type: "item.completed",
      snapshot: {
        item: {
          type: "agentMessage",
          text: "Built compact command and subagent projection.",
        },
      },
    });
    expect(await nextEvent(iterator)).toEqual({
      type: "turn.completed",
      turnId,
      outcome: { status: "succeeded" },
    });
    expect(transport.recapCalls).toEqual([expect.any(String)]);
    expect(transport.turns).toEqual([]);
    await session.close();
  });

  it.each([false, true])(
    "adds signed narration as commentary before the answer (complete-only: %s)",
    async (completeOnly) => {
      const { adapter, history, transports } = fixture();
      const session = await openSession(adapter);
      const iterator = session.outputs[Symbol.asyncIterator]();

      await session.execute(textTurn("narration-commentary"));
      await nextEvent(iterator);
      await nextEvent(iterator);
      const liveStarted = await nextEvent(iterator);
      if (liveStarted.type !== "item.started" || liveStarted.item.type !== "agentMessage") {
        throw new Error("Claude live Agent Message did not start");
      }
      const transport = transports[0];
      const nativeTurnKey = transport?.turns[0]?.userMessageId;
      if (!transport || !nativeTurnKey) throw new Error("Fake Claude Turn did not start");

      const narrationId = "native-message:thinking:0";
      if (!completeOnly) {
        transport.reasoning(narrationId, "Checking the files");
        expect(await nextEvent(iterator)).toMatchObject({
          type: "item.started",
          item: { type: "reasoning" },
        });
        expect(await nextEvent(iterator)).toMatchObject({
          type: "item.updated",
          update: { type: "text.append", text: "Checking the files" },
        });
        transport.completeReasoning(narrationId);
        expect(await nextEvent(iterator)).toMatchObject({
          type: "item.completed",
          snapshot: { item: { type: "reasoning", text: "Checking the files" } },
        });
      }
      transport.event({
        type: "narration.completed",
        messageId: narrationId,
        text: "Checking the files first.",
        ...(completeOnly ? { completeOnly: true } : {}),
      });
      await nextEvent(iterator);
      const narration = await nextEvent(iterator);
      expect(narration).toMatchObject({
        type: "item.completed",
        snapshot: {
          item: {
            type: "agentMessage",
            itemId: liveStarted.item.itemId,
            text: "Checking the files first.",
            phase: "commentary",
          },
          outcome: { status: "succeeded" },
        },
      });

      const reasoningId = "native-message:thinking:1";
      transport.reasoning(reasoningId, "One more thought");
      const answer = await nextEvent(iterator);
      if (answer.type !== "item.started" || answer.item.type !== "agentMessage") {
        throw new Error("Claude live answer did not start");
      }
      expect(answer.item.itemId).not.toBe(liveStarted.item.itemId);
      expect(answer.item).not.toHaveProperty("phase");
      const reasoning = await nextEvent(iterator);
      if (reasoning.type !== "item.started" || reasoning.item.type !== "reasoning") {
        throw new Error("Claude ordinary Reasoning did not start");
      }
      transport.completeReasoning(reasoningId);
      transport.delta("The answer.", "native-message");
      transport.finish({ status: "succeeded" });
      while ((await nextEvent(iterator)).type !== "turn.completed") {
        // Wait for the live Turn to settle before reading history.
      }

      history.push(
        {
          type: "user",
          uuid: nativeTurnKey,
          session_id: transport.sessionId,
          message: { role: "user", content: "narration-commentary" },
        },
        {
          type: "assistant",
          uuid: "native-assistant",
          session_id: transport.sessionId,
          message: {
            id: "native-message",
            role: "assistant",
            content: [
              {
                type: "thinking",
                thinking: "Checking the files first.",
                signature: "Eg0KC0IJbmFycmF0aW9u",
              },
              { type: "thinking", thinking: "One more thought" },
              { type: "text", text: "The answer." },
            ],
            stop_reason: "end_turn",
          },
        },
      );
      const snapshot = await session.readSnapshot();
      if (!snapshot.ok) throw new Error(snapshot.error.message);
      expect(snapshot.value.turns[0]?.items.map(({ item }) => item)).toEqual([
        { ...liveStarted.item, phase: "commentary", text: "Checking the files first." },
        { ...reasoning.item, text: "One more thought" },
        { ...answer.item, text: "The answer." },
      ]);
      await session.close();
    },
  );

  it("uses one Item identity for a live response and its native history snapshot", async () => {
    const { adapter, history, transports } = fixture();
    const session = await openSession(adapter);
    const iterator = session.outputs[Symbol.asyncIterator]();

    await session.execute(textTurn("stable-live-history-item"));
    await nextEvent(iterator);
    await nextEvent(iterator);
    const liveStarted = await nextEvent(iterator);
    if (liveStarted.type !== "item.started" || liveStarted.item.type !== "agentMessage") {
      throw new Error("Claude live Agent Message did not start");
    }
    const transport = transports[0];
    const nativeTurnKey = transport?.turns[0]?.userMessageId;
    if (!transport || !nativeTurnKey) throw new Error("Fake Claude Turn did not start");

    transport.reasoning("native-message", "one thought");
    const liveReasoningStarted = await nextEvent(iterator);
    if (
      liveReasoningStarted.type !== "item.started" ||
      liveReasoningStarted.item.type !== "reasoning"
    ) {
      throw new Error("Claude live Reasoning did not start");
    }
    await nextEvent(iterator);
    transport.completeReasoning("native-message");
    await nextEvent(iterator);
    transport.delta("one response", "native-message");
    await nextEvent(iterator);
    transport.event({
      type: "message.completed",
      messageId: "native-message",
      checkpointId: "native-assistant",
    });
    transport.finish({ status: "succeeded" });
    await nextEvent(iterator);
    await nextEvent(iterator);

    history.push(
      {
        type: "user",
        uuid: nativeTurnKey,
        session_id: transport.sessionId,
        message: { role: "user", content: "stable-live-history-item" },
      },
      {
        type: "assistant",
        uuid: "native-thinking",
        session_id: transport.sessionId,
        message: {
          id: "native-message",
          role: "assistant",
          content: [{ type: "thinking", thinking: "one thought" }],
          stop_reason: "end_turn",
        },
      },
      {
        type: "assistant",
        uuid: "native-assistant",
        session_id: transport.sessionId,
        message: {
          id: "native-message",
          role: "assistant",
          content: [{ type: "text", text: "one response" }],
          stop_reason: "end_turn",
        },
      },
    );

    const snapshot = await session.readSnapshot();
    if (!snapshot.ok) throw new Error(snapshot.error.message);
    expect(snapshot.value.turns[0]?.items.map(({ item }) => item.itemId)).toEqual([
      liveReasoningStarted.item.itemId,
      liveStarted.item.itemId,
    ]);
    await session.close();
  });

  it("uses one Tool Item identity for a live Turn and its native history snapshot", async () => {
    const { adapter, history, transports } = fixture();
    const session = await openSession(adapter);
    const iterator = session.outputs[Symbol.asyncIterator]();

    await session.execute(textTurn("stable-live-tool-items"));
    await nextEvent(iterator);
    await nextEvent(iterator);
    await nextEvent(iterator);
    const transport = transports[0];
    const nativeTurnKey = transport?.turns[0]?.userMessageId;
    if (!transport || !nativeTurnKey) throw new Error("Fake Claude Turn did not start");

    transport.event({
      type: "tool.started",
      callId: "bash-live-1",
      toolName: "Bash",
      arguments: { command: "npm run dev" },
    });
    const firstStarted = await nextEvent(iterator);
    if (firstStarted.type !== "item.started" || firstStarted.item.type !== "commandExecution") {
      throw new Error("Claude live Bash command did not start");
    }
    transport.event({
      type: "tool.started",
      callId: "bash-live-2",
      toolName: "Bash",
      arguments: { command: "npm run build" },
    });
    const secondStarted = await nextEvent(iterator);
    if (secondStarted.type !== "item.started" || secondStarted.item.type !== "commandExecution") {
      throw new Error("Claude live background Bash did not start");
    }
    transport.event({
      type: "tool.completed",
      callId: "bash-live-1",
      toolName: "Bash",
      outputText: "built",
      isError: false,
    });
    await nextEvent(iterator);
    transport.event({
      type: "tool.completed",
      callId: "bash-live-2",
      toolName: "Bash",
      outputText: "Command running in background with ID: bash-task-1.",
      isError: false,
      backgroundTaskId: "bash-task-1",
    });
    expect(await nextEvent(iterator)).toMatchObject({ type: "item.detached" });
    transport.event({
      type: "message.completed",
      messageId: "native-assistant",
      checkpointId: "native-assistant",
    });
    transport.finish({ status: "succeeded" });
    await nextEvent(iterator);
    await nextEvent(iterator);

    history.push(
      {
        type: "user",
        uuid: nativeTurnKey,
        session_id: transport.sessionId,
        message: { role: "user", content: "stable-live-tool-items" },
      },
      {
        type: "assistant",
        uuid: "native-assistant",
        session_id: transport.sessionId,
        message: {
          id: "native-message",
          role: "assistant",
          content: [
            {
              type: "tool_use",
              id: "bash-live-1",
              name: "Bash",
              input: { command: "npm run dev" },
            },
            {
              type: "tool_use",
              id: "bash-live-2",
              name: "Bash",
              input: { command: "npm run build" },
            },
          ],
          stop_reason: "end_turn",
        },
      },
      {
        type: "user",
        uuid: "native-tool-results",
        session_id: transport.sessionId,
        toolUseResult: { stdout: "built" },
        message: {
          role: "user",
          content: [
            { type: "tool_result", tool_use_id: "bash-live-1", content: "built" },
            {
              type: "tool_result",
              tool_use_id: "bash-live-2",
              content: "Command running in background with ID: bash-task-1.",
            },
          ],
        },
      },
    );

    const snapshot = await session.readSnapshot();
    if (!snapshot.ok) throw new Error(snapshot.error.message);
    const commands = snapshot.value.turns[0]?.items.filter(
      ({ item }) => item.type === "commandExecution",
    );
    expect(commands?.map(({ item }) => item.itemId)).toEqual([
      firstStarted.type === "item.started" ? firstStarted.item.itemId : "",
      secondStarted.type === "item.started" ? secondStarted.item.itemId : "",
    ]);
    await session.close();
  });

  it("settles a detached background command from its task notification, not as a Subagent", async () => {
    const { adapter, transports } = fixture();
    const session = await openSession(adapter);
    const directory = await mkdtemp(path.join(tmpdir(), "claude-live-bg-"));
    try {
      const outputFile = path.join(directory, "task-1.output");
      await writeFile(outputFile, "ticked\n");
      const iterator = session.outputs[Symbol.asyncIterator]();
      await session.execute(textTurn("background-command"));
      await nextEvent(iterator);
      await nextEvent(iterator);
      await nextEvent(iterator);
      const transport = transports[0];
      if (!transport) throw new Error("Fake Claude transport was not created");

      transport.event({
        type: "tool.started",
        callId: "bash-call",
        toolName: "Bash",
        arguments: { command: "sleep 3" },
      });
      await nextEvent(iterator);
      transport.event({
        type: "tool.completed",
        callId: "bash-call",
        toolName: "Bash",
        outputText: "Command running in background with ID: bash-task.",
        isError: false,
        backgroundTaskId: "bash-task",
      });
      expect(await nextEvent(iterator)).toMatchObject({ type: "item.detached" });

      // Desktop's "stop all background terminals" stops the detached command's task.
      await session.stopBackgroundWork?.();
      expect(transport.stopBackgroundTaskCalls).toEqual(["bash-task"]);

      // Its native notification completes the command with the task's output file.
      transport.threadEvent({
        type: "subagent.settled",
        nativeSubagentId: "bash-task",
        callId: "bash-call",
        status: "interrupted",
        outputFile,
      });
      expect(await nextEvent(iterator)).toMatchObject({
        type: "item.updated",
        update: { type: "output.append", text: "ticked\n" },
      });
      expect(await nextEvent(iterator)).toMatchObject({
        type: "item.completed",
        snapshot: {
          item: { output: "ticked\n" },
          outcome: { status: "cancelled", reason: "Background command stopped" },
        },
      });

      // The same notification shape still settles Subagents it does not name.
      transport.threadEvent({
        type: "subagent.settled",
        nativeSubagentId: "agent-task",
        callId: "agent-call",
        status: "completed",
      });
      expect(await nextEvent(iterator)).toMatchObject({
        type: "subagent.state.changed",
        nativeSubagentId: "agent-task",
      });
    } finally {
      await rm(directory, { recursive: true, force: true });
      await adapter.close();
    }
  });

  it.each(["close", "fault"] as const)(
    "completes notified background commands before the output channel ends on Session %s",
    async (ending) => {
      const { adapter, transports } = fixture();
      const session = await openSession(adapter);
      const outputs: HarnessOutput[] = [];
      const consuming = (async () => {
        for await (const output of session.outputs) outputs.push(output);
      })();
      const pendingOpen = Promise.withResolvers<FsPromises.FileHandle>();
      void pendingOpen.promise.catch(() => undefined);
      let opening = false;
      try {
        await session.execute(textTurn("closing-background-command"));
        const transport = transports[0];
        if (!transport) throw new Error("Fake Claude transport was not created");
        transport.event({
          type: "tool.started",
          callId: "bash-call",
          toolName: "Bash",
          arguments: { command: "sleep 3" },
        });
        transport.event({
          type: "tool.completed",
          callId: "bash-call",
          toolName: "Bash",
          outputText: "Command running in background with ID: bash-task.",
          isError: false,
          backgroundTaskId: "bash-task",
        });
        vi.mocked(open).mockImplementationOnce(() => {
          opening = true;
          return pendingOpen.promise;
        });
        transport.threadEvent({
          type: "subagent.settled",
          nativeSubagentId: "bash-task",
          callId: "bash-call",
          status: "completed",
          outputFile: path.join(tmpdir(), "claude-pending-output"),
        });
        await vi.waitFor(() => expect(opening).toBe(true));
        if (ending === "close") await session.close();
        else transport.fault(new Error("synthetic Query fault"));
        await consuming;
        const commands = outputs.flatMap((output) =>
          output.kind === "event" &&
          output.event.type === "item.completed" &&
          output.event.snapshot.item.type === "commandExecution"
            ? [output.event]
            : [],
        );
        expect(commands).toMatchObject([{ snapshot: { outcome: { status: "succeeded" } } }]);
      } finally {
        pendingOpen.reject(Object.assign(new Error("Output unavailable"), { code: "ENOENT" }));
        await adapter.close();
        await consuming;
        vi.mocked(open).mockReset();
      }
    },
  );

  it.each([false, true])("waits for transcript persistence (timeout: %s)", async (timeout) => {
    const { adapter, transports, history, dependencies } = fixture();
    const session = await openSession(adapter);
    try {
      await session.execute(textTurn("delayed-history"));
      const transport = transports[0];
      if (!transport) throw new Error("Fake Claude transport was not created");
      transport.event({ type: "message.completed", messageId: "answer", checkpointId: "answer" });
      transport.finish({ status: "succeeded" });
      await Promise.resolve();
      const sent = transport.turns[0];
      if (!sent) throw new Error("Fake Claude Turn was not submitted");
      const persisted = [
        {
          type: "user",
          uuid: sent.userMessageId,
          session_id: transport.sessionId,
          message: { role: "user", content: "delayed-history" },
        },
        {
          type: "assistant",
          uuid: "answer",
          session_id: transport.sessionId,
          message: { role: "assistant", content: "done" },
        },
      ];
      vi.mocked(dependencies.readSessionMessages).mockClear();
      if (!timeout)
        vi.mocked(dependencies.readSessionMessages)
          .mockResolvedValueOnce([])
          .mockResolvedValue(persisted);
      const result = await session.readSnapshot();
      if (timeout) {
        expect(result).toMatchObject({
          ok: false,
          error: { code: "sessionBusy", retryable: true },
        });
        history.push(...persisted);
        await expect(session.readSnapshot()).resolves.toMatchObject({
          ok: true,
          value: { turns: [{ input: [{ text: "delayed-history" }] }] },
        });
      } else {
        expect(result).toMatchObject({
          ok: true,
          value: { turns: [{ input: [{ text: "delayed-history" }] }] },
        });
        expect(dependencies.readSessionMessages).toHaveBeenCalledTimes(2);
      }
    } finally {
      await adapter.close();
    }
  });

  it("confirms persisted queued input by its source identity", async () => {
    const { adapter, transports, history } = fixture();
    const session = await openSession(adapter);
    try {
      await session.execute(textTurn("queued-history"));
      const transport = transports[0];
      if (!transport) throw new Error("Fake Claude transport was not created");
      const sent = transport.turns[0];
      if (!sent) throw new Error("Fake Claude Turn was not submitted");
      transport.event({ type: "message.completed", messageId: "answer", checkpointId: "answer" });
      transport.finish({ status: "succeeded" });
      await Promise.resolve();
      history.push(
        {
          type: "user",
          uuid: "root-input",
          session_id: transport.sessionId,
          message: { role: "user", content: "original request" },
        },
        queuedCommand(
          "queued-attachment",
          sent.userMessageId,
          "queued-history",
          transport.sessionId,
        ),
        {
          type: "assistant",
          uuid: "answer",
          session_id: transport.sessionId,
          message: { role: "assistant", content: "done" },
        },
      );
      await expect(session.readSnapshot()).resolves.toMatchObject({
        ok: true,
        value: {
          turns: [
            {
              items: expect.arrayContaining([
                {
                  item: {
                    type: "userMessage",
                    itemId: "queued-attachment",
                    input: [{ type: "text", text: "queued-history" }],
                  },
                  outcome: { status: "succeeded" },
                },
              ]),
            },
          ],
        },
      });
    } finally {
      await adapter.close();
    }
  });

  it("separates history read failures from malformed queued input", async () => {
    const { adapter, dependencies, transports, history } = fixture();
    const session = await openSession(adapter);
    try {
      await session.execute(textTurn("malformed-queued-history"));
      const transport = transports[0];
      if (!transport) throw new Error("Fake Claude transport was not created");
      transport.event({ type: "message.completed", messageId: "answer", checkpointId: "answer" });
      transport.finish({ status: "succeeded" });
      await Promise.resolve();
      vi.mocked(dependencies.readSessionMessages).mockRejectedValueOnce(
        new Error("synthetic read failure"),
      );
      await expect(session.readSnapshot()).resolves.toMatchObject({
        ok: false,
        error: { code: "nativeFailure", retryable: true },
      });
      history.push(
        {
          type: "user",
          uuid: "root-input",
          session_id: transport.sessionId,
          message: { role: "user", content: "original request" },
        },
        queuedCommand("queued-attachment", "", "queued-history", transport.sessionId),
        {
          type: "assistant",
          uuid: "answer",
          session_id: transport.sessionId,
          message: { role: "assistant", content: "done" },
        },
      );
      await expect(session.readSnapshot()).resolves.toMatchObject({
        ok: false,
        error: { code: "protocolError", retryable: false },
      });
    } finally {
      await adapter.close();
    }
  });

  it("projects automatic Compaction and defers Usage refresh until Turn completion", async () => {
    const { adapter, transports } = fixture();
    const session = await openSession(adapter);
    const iterator = session.outputs[Symbol.asyncIterator]();

    await session.execute(textTurn("automatic-compaction"));
    await nextEvent(iterator);
    await nextEvent(iterator);
    await nextEvent(iterator);
    const transport = transports[0];
    if (!transport) throw new Error("Fake Claude transport was not created");

    transport.event({ type: "compaction.started" });
    const started = await nextEvent(iterator);
    if (started.type !== "item.started" || started.item.type !== "contextCompaction") {
      throw new Error("Claude Context Compaction Item did not start");
    }

    transport.contextUsage = { usedTokens: 30, maxTokens: 200, model: "runtime-default" };
    transport.event({ type: "compaction.completed", outcome: "succeeded" });
    expect(await nextEvent(iterator)).toMatchObject({
      type: "item.completed",
      snapshot: {
        item: { type: "contextCompaction", itemId: started.item.itemId },
        outcome: { status: "succeeded" },
      },
    });
    expect(transport.getContextUsage).not.toHaveBeenCalled();

    transport.delta("continued", "assistant-after-compaction");
    expect(await nextEvent(iterator)).toMatchObject({
      type: "item.updated",
      update: { type: "text.append", text: "continued" },
    });
    transport.finish({ status: "succeeded" });
    expect(await nextEvent(iterator)).toMatchObject({
      type: "item.completed",
      snapshot: { item: { type: "agentMessage", text: "continued" } },
    });
    expect(await nextEvent(iterator)).toMatchObject({
      type: "turn.completed",
      outcome: { status: "succeeded" },
    });
    expect(transport.getContextUsage).not.toHaveBeenCalled();
    await session.close();
  });

  it("closes an active Compaction Item when the Turn is cancelled", async () => {
    const { adapter, transports } = fixture();
    const session = await openSession(adapter);
    const iterator = session.outputs[Symbol.asyncIterator]();

    await session.execute(textTurn("cancel-compaction"));
    await nextEvent(iterator);
    await nextEvent(iterator);
    await nextEvent(iterator);
    const transport = transports[0];
    if (!transport) throw new Error("Fake Claude transport was not created");
    transport.event({ type: "compaction.started" });
    await nextEvent(iterator);

    await session.execute({ type: "turn.cancel", turnId: textTurn("cancel-compaction").turnId });
    transport.finish({ status: "cancelled", reason: "aborted_streaming" });
    expect(await nextEvent(iterator)).toMatchObject({
      type: "item.completed",
      snapshot: {
        item: { type: "contextCompaction" },
        outcome: { status: "cancelled" },
      },
    });
    expect(await nextEvent(iterator)).toMatchObject({
      type: "item.completed",
      snapshot: { item: { type: "agentMessage" }, outcome: { status: "cancelled" } },
    });
    expect(await nextEvent(iterator)).toMatchObject({
      type: "turn.completed",
      outcome: { status: "cancelled" },
    });
    await session.close();
  });

  it("keeps native Assistant responses in separate Agent Items", async () => {
    const { adapter, transports } = fixture();
    const session = await openSession(adapter);
    const iterator = session.outputs[Symbol.asyncIterator]();

    await session.execute(textTurn("message-boundaries"));
    await nextEvent(iterator);
    await nextEvent(iterator);
    const firstStarted = await nextEvent(iterator);
    const transport = transports[0];
    if (!transport || firstStarted.type !== "item.started") {
      throw new Error("Fake Claude transport or first Agent Item was not created");
    }

    transport.delta("first", "assistant-1");
    await nextEvent(iterator);
    transport.delta("second", "assistant-2");
    expect(await nextEvent(iterator)).toMatchObject({
      type: "item.completed",
      snapshot: { item: { itemId: firstStarted.item.itemId, text: "first" } },
    });
    const secondStarted = await nextEvent(iterator);
    expect(secondStarted).toMatchObject({
      type: "item.started",
      item: { type: "agentMessage", text: "" },
    });
    await nextEvent(iterator);

    transport.delta("third", "assistant-3");
    expect(await nextEvent(iterator)).toMatchObject({
      type: "item.completed",
      snapshot: { item: { type: "agentMessage", text: "second" } },
    });
    const thirdStarted = await nextEvent(iterator);
    await nextEvent(iterator);
    if (secondStarted.type !== "item.started" || thirdStarted.type !== "item.started") {
      throw new Error("Expected Agent Item starts");
    }
    expect(
      new Set([firstStarted.item.itemId, secondStarted.item.itemId, thirdStarted.item.itemId]).size,
    ).toBe(3);

    transport.finish({ status: "succeeded" });
    expect(await nextEvent(iterator)).toMatchObject({
      type: "item.completed",
      snapshot: { item: { itemId: thirdStarted.item.itemId, text: "third" } },
    });
    expect(await nextEvent(iterator)).toMatchObject({
      type: "turn.completed",
      outcome: { status: "succeeded" },
    });
    await session.close();
  });

  it("projects distinct visible Reasoning lifecycles before final text", async () => {
    const { adapter, transports } = fixture();
    const session = await openSession(adapter);
    const iterator = session.outputs[Symbol.asyncIterator]();

    await session.execute(textTurn("reasoning"));
    await nextEvent(iterator);
    await nextEvent(iterator);
    await nextEvent(iterator);
    const transport = transports[0];
    if (!transport) throw new Error("Fake Claude transport was not created");

    transport.reasoning("assistant-1", "first ");
    const firstStarted = await nextEvent(iterator);
    expect(firstStarted).toMatchObject({ type: "item.started", item: { type: "reasoning" } });
    expect(await nextEvent(iterator)).toMatchObject({
      type: "item.updated",
      update: { type: "text.append", text: "first " },
    });
    transport.reasoning("assistant-1", "analysis");
    await nextEvent(iterator);
    transport.completeReasoning("assistant-1");
    expect(await nextEvent(iterator)).toMatchObject({
      type: "item.completed",
      snapshot: { item: { type: "reasoning", text: "first analysis" } },
    });

    transport.reasoning("assistant-2", "second analysis");
    const secondStarted = await nextEvent(iterator);
    expect(secondStarted).toMatchObject({ type: "item.started", item: { type: "reasoning" } });
    if (firstStarted.type !== "item.started" || secondStarted.type !== "item.started") {
      throw new Error("Expected Reasoning Item starts");
    }
    expect(secondStarted.item.itemId).not.toBe(firstStarted.item.itemId);
    await nextEvent(iterator);
    transport.completeReasoning("assistant-2");
    await nextEvent(iterator);
    transport.delta("answer");
    await nextEvent(iterator);
    transport.finish({ status: "succeeded" });
    expect(await nextEvent(iterator)).toMatchObject({
      type: "item.completed",
      snapshot: { item: { type: "agentMessage", text: "answer" } },
    });
    expect(await nextEvent(iterator)).toMatchObject({
      type: "turn.completed",
      outcome: { status: "succeeded" },
    });
    await session.close();
  });

  it("projects bounded Bash and failed Generic Tool lifecycles in native order", async () => {
    const { adapter, transports } = fixture({ toolOutputLimit: 4 });
    const session = await openSession(adapter);
    const iterator = session.outputs[Symbol.asyncIterator]();

    await session.execute(textTurn("tools"));
    await nextEvent(iterator);
    await nextEvent(iterator);
    await nextEvent(iterator);
    const transport = transports[0];
    if (!transport) throw new Error("Fake Claude transport was not created");

    transport.delta("before", "assistant-before-tool");
    await nextEvent(iterator);
    transport.event({
      type: "tool.started",
      callId: "bash-1",
      toolName: "Bash",
      arguments: { command: "printf complete" },
    });
    expect(await nextEvent(iterator)).toMatchObject({
      type: "item.completed",
      snapshot: { item: { type: "agentMessage", text: "before" } },
    });
    expect(await nextEvent(iterator)).toMatchObject({
      type: "item.started",
      item: {
        type: "commandExecution",
        command: "printf complete",
        cwd: path.resolve("/synthetic"),
      },
    });
    transport.event({ type: "tool.progress", callId: "bash-1", elapsedMs: 20 });
    transport.event({
      type: "tool.completed",
      callId: "bash-1",
      toolName: "Bash",
      outputText: "complete",
      isError: false,
    });
    expect(await nextEvent(iterator)).toMatchObject({
      type: "item.completed",
      snapshot: {
        item: {
          type: "commandExecution",
          output: "comp",
          outputTruncated: true,
          durationMs: expect.any(Number),
        },
        outcome: { status: "succeeded" },
      },
    });

    transport.event({
      type: "tool.started",
      callId: "read-1",
      toolName: "Read",
      arguments: { file_path: "sample.txt" },
    });
    expect(await nextEvent(iterator)).toMatchObject({
      type: "item.started",
      item: { type: "toolExecution", toolName: "Read" },
    });
    transport.event({
      type: "tool.completed",
      callId: "read-1",
      toolName: "Read",
      outputText: "failed output",
      isError: true,
    });
    expect(await nextEvent(iterator)).toMatchObject({
      type: "item.completed",
      snapshot: {
        item: {
          type: "toolExecution",
          output: { content: [{ type: "text", text: "fail" }], truncated: true },
        },
        outcome: { status: "failed", error: { code: "nativeFailure" } },
      },
    });

    transport.finish({ status: "succeeded" });
    expect(await nextEvent(iterator)).toMatchObject({
      type: "turn.completed",
      outcome: { status: "succeeded" },
    });
    await session.close();
  });

  it("projects Claude MCP tools and WebSearch as MCP and web search Items", async () => {
    const { adapter, transports } = fixture();
    const session = await openSession(adapter);
    const iterator = session.outputs[Symbol.asyncIterator]();

    await session.execute(textTurn("tools"));
    await nextEvent(iterator);
    await nextEvent(iterator);
    await nextEvent(iterator);
    const transport = transports[0];
    if (!transport) throw new Error("Fake Claude transport was not created");

    transport.event({
      type: "tool.started",
      callId: "mcp-1",
      toolName: "mcp__docs__search__v2",
      arguments: { q: "codex" },
    });
    expect(await nextEvent(iterator)).toMatchObject({
      type: "item.started",
      item: {
        type: "mcpToolCall",
        server: "docs",
        tool: "search__v2",
        arguments: { q: "codex" },
      },
    });
    transport.event({
      type: "tool.completed",
      callId: "mcp-1",
      toolName: "mcp__docs__search__v2",
      outputText: "server unavailable",
      isError: true,
    });
    expect(await nextEvent(iterator)).toMatchObject({
      type: "item.completed",
      snapshot: {
        item: {
          type: "mcpToolCall",
          output: { content: [{ type: "text", text: "server unavailable" }] },
          durationMs: expect.any(Number),
        },
        outcome: { status: "failed", error: { code: "nativeFailure" } },
      },
    });

    // A reported server whose Tool-name segment contains `__` decides the split.
    transport.event({ type: "segment.started", mcpServers: ["team..docs"] });
    transport.event({
      type: "tool.started",
      callId: "mcp-2",
      toolName: "mcp__team__docs__search",
      arguments: {},
    });
    expect(await nextEvent(iterator)).toMatchObject({
      type: "item.started",
      item: { type: "mcpToolCall", server: "team__docs", tool: "search" },
    });
    transport.event({
      type: "tool.completed",
      callId: "mcp-2",
      toolName: "mcp__team__docs__search",
      outputText: "found",
      isError: false,
    });
    expect(await nextEvent(iterator)).toMatchObject({
      type: "item.completed",
      snapshot: { item: { type: "mcpToolCall", server: "team__docs", tool: "search" } },
    });

    transport.event({
      type: "tool.started",
      callId: "search-1",
      toolName: "WebSearch",
      arguments: { query: "codex app server" },
    });
    expect(await nextEvent(iterator)).toMatchObject({
      type: "item.started",
      item: { type: "webSearch", query: "codex app server" },
    });
    transport.event({
      type: "tool.completed",
      callId: "search-1",
      toolName: "WebSearch",
      outputText: "Web search results",
      isError: false,
    });
    expect(await nextEvent(iterator)).toMatchObject({
      type: "item.completed",
      snapshot: {
        item: {
          type: "webSearch",
          query: "codex app server",
          output: { content: [{ type: "text", text: "Web search results" }] },
        },
        outcome: { status: "succeeded" },
      },
    });

    transport.event({
      type: "tool.started",
      callId: "monitor-1",
      toolName: "Monitor",
      arguments: { command: "tail -f log", description: "log events" },
    });
    expect(await nextEvent(iterator)).toMatchObject({
      type: "item.started",
      item: { type: "toolExecution", toolName: "Monitor" },
    });
    transport.event({
      type: "tool.completed",
      callId: "monitor-1",
      toolName: "Monitor",
      outputText: "Monitor started",
      isError: false,
    });
    expect(await nextEvent(iterator)).toMatchObject({
      type: "item.completed",
      snapshot: {
        item: { type: "toolExecution", toolName: "Monitor" },
        outcome: { status: "succeeded" },
      },
    });

    transport.finish({ status: "succeeded" });
    await session.close();
  });

  it("projects Claude Task tools as accumulated Todo snapshots", async () => {
    const { adapter, transports } = fixture();
    const session = await openSession(adapter);
    const iterator = session.outputs[Symbol.asyncIterator]();

    await session.execute(textTurn("tasks"));
    await nextEvent(iterator);
    await nextEvent(iterator);
    await nextEvent(iterator);
    const transport = transports[0];
    if (!transport) throw new Error("Fake Claude transport was not created");

    transport.event({
      type: "tool.started",
      callId: "create-1",
      toolName: "TaskCreate",
      arguments: {
        subject: "Run tests",
        description: "Run focused tests",
        activeForm: "Running tests",
      },
    });
    expect(await nextEvent(iterator)).toMatchObject({
      type: "item.started",
      item: { type: "toolExecution", toolName: "Todo", arguments: {} },
    });
    transport.event({
      type: "tool.completed",
      callId: "create-1",
      toolName: "TaskCreate",
      structuredResult: { task: { id: "1", subject: "Run tests" } },
      isError: false,
    });
    expect(await nextEvent(iterator)).toMatchObject({
      type: "item.completed",
      snapshot: {
        item: {
          type: "toolExecution",
          toolName: "Todo",
          arguments: { todos: [{ id: "1", content: "Run tests", status: "pending" }] },
        },
      },
    });

    transport.event({
      type: "tool.started",
      callId: "update-1",
      toolName: "TaskUpdate",
      arguments: { taskId: "1", status: "in_progress" },
    });
    expect(await nextEvent(iterator)).toMatchObject({
      type: "item.started",
      item: { type: "toolExecution", toolName: "Todo", arguments: {} },
    });
    transport.event({
      type: "tool.completed",
      callId: "update-1",
      toolName: "TaskUpdate",
      isError: false,
    });
    expect(await nextEvent(iterator)).toMatchObject({
      type: "item.completed",
      snapshot: {
        item: {
          type: "toolExecution",
          toolName: "Todo",
          arguments: { todos: [{ id: "1", content: "Run tests", status: "in_progress" }] },
        },
      },
    });

    transport.finish({ status: "succeeded" });
    await nextEvent(iterator);
    await session.close();
  });

  it("continues a resumed Session's Claude task list from its history", async () => {
    const { adapter, history, transports } = fixture();
    const sourceRef = nativeSessionRefSchema.parse({
      harnessId: "claude-code",
      nativeSessionId: "tasks-session",
      formatVersion: 1,
    });
    const record = (type: "user" | "assistant", uuid: string, content: unknown) => ({
      type,
      uuid,
      session_id: "tasks-session",
      message: { role: type, content },
    });
    history.push(
      record("user", "user-1", "plan"),
      record("assistant", "create", [
        { type: "tool_use", id: "create-1", name: "TaskCreate", input: { subject: "Write code" } },
      ]),
      {
        ...record("user", "create-result", [
          { type: "tool_result", tool_use_id: "create-1", content: "Task #1 created" },
        ]),
        toolUseResult: { task: { id: "1", subject: "Write code" } },
      },
    );
    const opened = await adapter.open({ kind: "resume", cwd: "/synthetic", nativeRef: sourceRef });
    if (!opened.ok) throw new Error(opened.error.message);
    const session = opened.value;
    expect((await session.readSnapshot()).ok).toBe(true);

    const iterator = session.outputs[Symbol.asyncIterator]();
    await session.execute(textTurn("continue"));
    await nextEvent(iterator);
    await nextEvent(iterator);
    await nextEvent(iterator);
    const transport = transports[0];
    if (!transport) throw new Error("Fake Claude transport was not created");
    transport.event({
      type: "tool.started",
      callId: "update-1",
      toolName: "TaskUpdate",
      arguments: { taskId: "1", status: "in_progress" },
    });
    await nextEvent(iterator);
    transport.event({
      type: "tool.completed",
      callId: "update-1",
      toolName: "TaskUpdate",
      isError: false,
    });
    expect(await nextEvent(iterator)).toMatchObject({
      type: "item.completed",
      snapshot: {
        item: {
          toolName: "Todo",
          arguments: { todos: [{ id: "1", content: "Write code", status: "in_progress" }] },
        },
      },
    });

    transport.finish({ status: "succeeded" });
    await nextEvent(iterator);
    await session.close();
  });

  it("projects Claude Agent delegation as one common Subagent Item", async () => {
    const { adapter, transports } = fixture();
    const session = await openSession(adapter);
    const iterator = session.outputs[Symbol.asyncIterator]();

    await session.execute(textTurn("delegate"));
    await nextEvent(iterator);
    await nextEvent(iterator);
    await nextEvent(iterator);
    const transport = transports[0];
    if (!transport) throw new Error("Fake Claude transport was not created");

    transport.delta("delegating", "assistant-before-agent");
    await nextEvent(iterator);
    transport.event({
      type: "subagent.started",
      operation: "spawn",
      callId: "agent-1",
      description: "Inspect implementation",
      role: "Explore",
      background: true,
    });
    expect(await nextEvent(iterator)).toMatchObject({
      type: "item.completed",
      snapshot: { item: { type: "agentMessage", text: "delegating" } },
    });
    expect(await nextEvent(iterator)).toMatchObject({
      type: "item.started",
      item: {
        type: "subagentDelegation",
        operation: "spawn",
        subagents: [
          {
            subagentId: "agent-1",
            description: "Inspect implementation",
            role: "Explore",
            background: true,
            status: "running",
          },
        ],
      },
    });
    transport.event({ type: "subagent.transcript.changed", callId: "agent-1" });
    transport.event({
      type: "subagent.updated",
      callId: "agent-1",
      status: "running",
      nativeSubagentId: "native-agent-1",
      resultSummary: "Reading files",
    });
    expect(await nextEvent(iterator)).toMatchObject({
      type: "item.updated",
      update: {
        type: "subagents.replace",
        subagents: [
          {
            status: "running",
            nativeSubagentId: "native-agent-1",
            resultSummary: "Reading files",
          },
        ],
      },
    });
    expect(await nextEvent(iterator)).toMatchObject({
      type: "subagent.transcript.changed",
      nativeSubagentId: "native-agent-1",
    });
    transport.event({ type: "subagent.transcript.changed", callId: "agent-1" });
    expect(await nextEvent(iterator)).toMatchObject({
      type: "subagent.transcript.changed",
      nativeSubagentId: "native-agent-1",
    });
    transport.event({
      type: "subagent.completed",
      callId: "agent-1",
      isError: false,
      resultSummary: "Agent launched successfully",
    });
    expect(await nextEvent(iterator)).toMatchObject({
      type: "item.updated",
      update: {
        type: "subagents.replace",
        subagents: [{ status: "completed", resultSummary: "Agent launched successfully" }],
      },
    });
    expect(await nextEvent(iterator)).toMatchObject({
      type: "item.completed",
      snapshot: {
        item: { type: "subagentDelegation", subagents: [{ status: "completed" }] },
        outcome: { status: "succeeded" },
      },
    });

    transport.finish({ status: "succeeded" });
    expect(await nextEvent(iterator)).toMatchObject({
      type: "turn.completed",
      outcome: { status: "succeeded" },
    });
    await session.close();
  });

  it("keeps an async Agent spawn running after its launch Tool Result", async () => {
    const { adapter, transports } = fixture();
    const session = await openSession(adapter);
    const iterator = session.outputs[Symbol.asyncIterator]();

    await session.execute(textTurn("delegate in background"));
    await nextEvent(iterator);
    await nextEvent(iterator);
    await nextEvent(iterator);
    const transport = transports[0];
    if (!transport) throw new Error("Fake Claude transport was not created");
    transport.event({
      type: "subagent.started",
      operation: "spawn",
      callId: "agent-1",
      description: "Inspect implementation",
      background: true,
    });
    await nextEvent(iterator);
    transport.event({
      type: "subagent.completed",
      callId: "agent-1",
      isError: false,
      continuesInBackground: true,
      nativeSubagentId: "native-agent-1",
      resultSummary: "Async agent launched successfully",
    });
    expect(await nextEvent(iterator)).toMatchObject({
      type: "item.updated",
      update: {
        type: "subagents.replace",
        subagents: [
          {
            status: "running",
            nativeSubagentId: "native-agent-1",
            resultSummary: "Async agent launched successfully",
          },
        ],
      },
    });
    expect(await nextEvent(iterator)).toMatchObject({
      type: "item.completed",
      snapshot: {
        item: { type: "subagentDelegation", subagents: [{ status: "running" }] },
        outcome: { status: "succeeded" },
      },
    });
    transport.finish({ status: "succeeded" });
    expect(await nextEvent(iterator)).toMatchObject({
      type: "item.completed",
      snapshot: { item: { type: "agentMessage" } },
    });
    await expect(session.execute(textTurn("follow-up"))).resolves.toMatchObject({
      ok: false,
      error: { code: "sessionBusy" },
    });
    transport.autonomousTurn({
      nativeTurnKey: "task-notification-1",
      events: [
        {
          type: "subagent.settled",
          nativeSubagentId: "native-agent-1",
          status: "completed",
          resultSummary: "Inspection complete",
        },
        {
          type: "text.delta",
          messageId: "continuation-assistant",
          delta: "Inspection complete",
        },
        {
          type: "message.completed",
          messageId: "continuation-assistant",
          checkpointId: "continuation-checkpoint",
        },
      ],
      result: { status: "succeeded" },
    });
    expect(await nextEvent(iterator)).toMatchObject({
      type: "subagent.state.changed",
      nativeSubagentId: "native-agent-1",
      status: "completed",
      resultSummary: "Inspection complete",
    });
    expect(await nextEvent(iterator)).toMatchObject({
      type: "item.started",
      item: { type: "agentMessage", text: "" },
    });
    expect(await nextEvent(iterator)).toMatchObject({
      type: "item.updated",
      update: { type: "text.append", text: "Inspection complete" },
    });
    expect(await nextEvent(iterator)).toMatchObject({
      type: "item.completed",
      snapshot: { item: { type: "agentMessage", text: "Inspection complete" } },
    });
    expect(await nextEvent(iterator)).toMatchObject({
      type: "turn.completed",
      outcome: { status: "succeeded" },
      nativeTurnRef: { nativeTurnKey: transport.turns[0]?.userMessageId },
    });
    await session.close();
  });

  it("stops background Subagents natively before cancelling a held Root Turn", async () => {
    const { adapter, transports } = fixture({ continuationQuiescenceMs: 10 });
    const session = await openSession(adapter);
    const iterator = session.outputs[Symbol.asyncIterator]();

    await session.execute(textTurn("delegate in background"));
    await nextEvent(iterator);
    await nextEvent(iterator);
    await nextEvent(iterator);
    const transport = transports[0];
    if (!transport) throw new Error("Fake Claude transport was not created");
    transport.event({
      type: "subagent.started",
      operation: "spawn",
      callId: "agent-1",
      description: "Inspect implementation",
      background: true,
    });
    await nextEvent(iterator);
    transport.event({
      type: "subagent.completed",
      callId: "agent-1",
      isError: false,
      continuesInBackground: true,
      nativeSubagentId: "native-agent-1",
      resultSummary: "Async agent launched successfully",
    });
    await nextEvent(iterator);
    await nextEvent(iterator);
    transport.finish({ status: "succeeded" });
    await nextEvent(iterator);

    await expect(
      session.execute({
        type: "turn.cancel",
        turnId: hostTurnIdSchema.parse("delegate in background"),
      }),
    ).resolves.toEqual({ ok: true, value: { cancellationRequested: true } });
    expect(transport.stopTasks).toHaveBeenCalledWith(["native-agent-1"]);
    expect(await nextEvent(iterator)).toMatchObject({
      type: "subagent.state.changed",
      nativeSubagentId: "native-agent-1",
      status: "interrupted",
    });
    expect(await nextEvent(iterator)).toMatchObject({
      type: "turn.completed",
      outcome: { status: "cancelled" },
    });
    expect(transport.abort).not.toHaveBeenCalled();
    expect(transport.abortContinuation).not.toHaveBeenCalled();
    await session.close();
  });

  async function holdForBackgroundAgent(options: ClaudeCodeAdapterOptions = {}) {
    const { adapter, transports } = fixture(options);
    const session = await openSession(adapter);
    const iterator = session.outputs[Symbol.asyncIterator]();
    await session.execute(textTurn("delegate in background"));
    await nextEvent(iterator);
    await nextEvent(iterator);
    await nextEvent(iterator);
    const transport = transports[0];
    if (!transport) throw new Error("Fake Claude transport was not created");
    transport.event({
      type: "subagent.started",
      operation: "spawn",
      callId: "agent-1",
      description: "Inspect implementation",
      background: true,
    });
    await nextEvent(iterator);
    transport.event({
      type: "subagent.completed",
      callId: "agent-1",
      isError: false,
      continuesInBackground: true,
      nativeSubagentId: "native-agent-1",
      resultSummary: "Async agent launched successfully",
    });
    await nextEvent(iterator);
    await nextEvent(iterator);
    return { adapter, iterator, session, transport, transports };
  }

  async function holdForUndrainedSteer(options: ClaudeCodeAdapterOptions = {}) {
    const { adapter, transports } = fixture(options);
    const session = await openSession(adapter);
    const iterator = session.outputs[Symbol.asyncIterator]();
    await session.execute(textTurn("pending-steer"));
    const transport = transports[0];
    if (!transport) throw new Error("Fake Claude transport was not created");
    const steered = session.execute({
      type: "turn.steer",
      turnId: hostTurnIdSchema.parse("pending-steer"),
      input: [{ type: "text", text: "then cancel" }],
    });
    await vi.waitFor(() => expect(transport.steers).toHaveLength(1));
    const messageId = transport.steers[0]?.messageId ?? "";
    transport.recordSteer(messageId);
    await expect(steered).resolves.toEqual({ ok: true, value: { accepted: true } });
    transport.finish({ status: "succeeded" });
    await vi.waitFor(() => expect(transport.idleLive).toBe(true));
    return { adapter, iterator, messageId, session, transport };
  }

  const cancelDelegation = {
    type: "turn.cancel",
    turnId: hostTurnIdSchema.parse("delegate in background"),
  } as const;

  it("closes Claude Code when it does not confirm a background stop", async () => {
    const { iterator, session, transport, transports } = await holdForBackgroundAgent({
      continuationQuiescenceMs: 10,
    });
    transport.finish({ status: "succeeded" });
    await nextEvent(iterator);
    transport.stopTasks.mockRejectedValueOnce(
      new Error("Claude background task stop was not confirmed"),
    );

    await expect(session.execute(cancelDelegation)).resolves.toEqual({
      ok: true,
      value: { cancellationRequested: true },
    });
    const outputs = eventOutputs(
      await nextOutputMatching(
        iterator,
        (output) => output.kind === "event" && output.event.type === "turn.completed",
      ),
    );
    expect(transport.close).toHaveBeenCalled();
    expect(outputs).toContainEqual(
      expect.objectContaining({ type: "subagent.state.changed", status: "interrupted" }),
    );
    expect(outputs.at(-1)).toMatchObject({
      type: "turn.completed",
      outcome: { status: "cancelled" },
    });

    // The next Turn resumes the native Session on a new process.
    await session.execute(textTurn("next"));
    expect(transports).toHaveLength(2);
    await session.close();
  });

  it("interrupts the answer Claude starts on its own after a background stop", async () => {
    const { iterator, session, transport } = await holdForBackgroundAgent({
      continuationQuiescenceMs: 200,
    });
    transport.finish({ status: "succeeded" });
    await nextEvent(iterator);

    await session.execute(cancelDelegation);
    // Claude Code answers the stopped Subagent's notification in a new Root Segment.
    transport.event({ type: "segment.started" });
    await vi.waitFor(() => expect(transport.abortContinuation).toHaveBeenCalledOnce());
    transport.delta("The agent was stopped.", "continuation");
    transport.finish({ status: "cancelled", reason: "aborted_streaming" });

    const outputs = eventOutputs(
      await nextOutputMatching(
        iterator,
        (output) => output.kind === "event" && output.event.type === "turn.completed",
      ),
    );
    expect(outputs.at(-1)).toMatchObject({
      type: "turn.completed",
      outcome: { status: "cancelled" },
    });
    expect(outputs).toContainEqual(
      expect.objectContaining({
        type: "item.completed",
        snapshot: expect.objectContaining({
          item: expect.objectContaining({ type: "agentMessage", text: "The agent was stopped." }),
          outcome: expect.objectContaining({ status: "cancelled" }),
        }),
      }),
    );
    expect(transport.autonomousTurnHandler).not.toBeNull();
    expect(transport.idleLive).toBe(false);
    await session.close();
  });

  it("steers a held Turn's continuation without stopping its background Subagent", async () => {
    const { iterator, session, transport } = await holdForBackgroundAgent();
    transport.finish({ status: "succeeded" });
    await nextEvent(iterator);
    // The Turn is held on the background Subagent; its continuation is idle-live.
    expect(transport.idleLive).toBe(true);
    expect(session.capabilities.steer).toBe(true);

    const steered = session.execute({
      type: "turn.steer",
      turnId: hostTurnIdSchema.parse("delegate in background"),
      input: [{ type: "text", text: "status update please" }],
    });
    await vi.waitFor(() => expect(transport.steers).toHaveLength(1));
    expect(transport.steers).toEqual([
      {
        text: "status update please",
        messageId: expect.any(String),
        priority: "next",
      },
    ]);
    transport.recordSteer(transport.steers[0]?.messageId ?? "");
    await expect(steered).resolves.toEqual({ ok: true, value: { accepted: true } });
    // Message delivery must not take the cancellation path that stops background work.
    expect(transport.stopTasks).not.toHaveBeenCalled();
    expect(transport.abort).not.toHaveBeenCalled();
    expect(transport.abortContinuation).not.toHaveBeenCalled();

    // The answer arrives as the held Turn's next Segment; the Turn keeps waiting.
    transport.startSteer(transport.steers[0]?.messageId ?? "");
    transport.event({ type: "segment.started" });
    transport.delta("The background Agent is still running.", "steer-answer");
    transport.finish({ status: "succeeded" });
    await nextOutputMatching(
      iterator,
      (output) =>
        output.kind === "event" &&
        output.event.type === "item.completed" &&
        output.event.snapshot.item.type === "agentMessage" &&
        output.event.snapshot.item.text.includes("still running"),
    );
    expect(transport.idleLive).toBe(true);
    expect(transport.stopTasks).not.toHaveBeenCalled();

    // Once the background Subagent settles, the steered Turn completes successfully.
    transport.threadEvent({
      type: "subagent.settled",
      nativeSubagentId: "native-agent-1",
      status: "completed",
      resultSummary: "Agent finished",
    });
    const outputs = eventOutputs(
      await nextOutputMatching(
        iterator,
        (output) => output.kind === "event" && output.event.type === "turn.completed",
      ),
    );
    expect(outputs.at(-1)).toMatchObject({
      type: "turn.completed",
      outcome: { status: "succeeded" },
    });
    await session.close();
  });

  it("runs a steer written during a held Turn's final continuation as that Turn's next Segment", async () => {
    const { iterator, session, transport } = await holdForBackgroundAgent({
      continuationQuiescenceMs: 200,
    });
    transport.finish({ status: "succeeded" });
    await nextEvent(iterator);
    vi.useFakeTimers();
    try {
      // Every background Subagent settles and Claude streams its final continuation text.
      transport.threadEvent({
        type: "subagent.settled",
        nativeSubagentId: "native-agent-1",
        status: "completed",
        resultSummary: "Agent finished",
      });
      transport.event({ type: "segment.started" });
      transport.delta("All background work is done.", "final-summary");
      expect(session.capabilities.steer).toBe(true);

      const steered = session.execute({
        type: "turn.steer",
        turnId: hostTurnIdSchema.parse("delegate in background"),
        input: [{ type: "text", text: "one more thing" }],
      });
      await vi.advanceTimersByTimeAsync(0);
      const messageId = transport.steers[0]?.messageId ?? "";
      transport.recordSteer(messageId);
      await expect(steered).resolves.toEqual({ ok: true, value: { accepted: true } });

      // The continuation keeps streaming, and no tool call lets the steer fold in: it ends first,
      // and Claude starts the steer as its next native turn after quiescence would have elapsed.
      transport.delta(" Wrapping up.", "final-summary");
      transport.finish({ status: "succeeded" });
      await vi.advanceTimersByTimeAsync(1_000);
      expect(transport.idleLive).toBe(true);

      transport.startSteer(messageId);
      transport.event({ type: "segment.started" });
      transport.delta("Here is the one more thing.", "steer-answer");
      transport.finish({ status: "succeeded" });
      await vi.advanceTimersByTimeAsync(1_000);
      const outputs = eventOutputs(
        await nextOutputMatching(
          iterator,
          (output) => output.kind === "event" && output.event.type === "turn.completed",
        ),
      );
      expect(outputs.filter((event) => event.type === "turn.started")).toEqual([]);
      expect(
        outputs.some(
          (event) =>
            event.type === "item.completed" &&
            event.snapshot.item.type === "agentMessage" &&
            event.snapshot.item.text.includes("one more thing"),
        ),
      ).toBe(true);
      expect(outputs.at(-1)).toMatchObject({
        type: "turn.completed",
        turnId: "delegate in background",
        outcome: { status: "succeeded" },
      });
    } finally {
      vi.useRealTimers();
    }
    await session.close();
  });

  it("refuses to steer a held Turn whose cancellation is in flight", async () => {
    const { iterator, session, transport } = await holdForBackgroundAgent();
    transport.finish({ status: "succeeded" });
    await nextEvent(iterator);
    expect(session.capabilities.steer).toBe(true);

    await expect(
      session.execute({
        type: "turn.cancel",
        turnId: hostTurnIdSchema.parse("delegate in background"),
      }),
    ).resolves.toEqual({ ok: true, value: { cancellationRequested: true } });

    // The Turn is being cancelled and owes no further input.
    expect(session.capabilities.steer).toBe(false);
    await expect(
      session.execute({
        type: "turn.steer",
        turnId: hostTurnIdSchema.parse("delegate in background"),
        input: [{ type: "text", text: "too late" }],
      }),
    ).resolves.toMatchObject({ ok: false, error: { code: "invalidState" } });
    expect(transport.steers).toHaveLength(0);
    await session.close();
  });

  it("keeps a held Turn open while a written steer awaits its native Segment", async () => {
    const { iterator, session, transport } = await holdForBackgroundAgent({
      continuationQuiescenceMs: 200,
    });
    transport.finish({ status: "succeeded" });
    await nextEvent(iterator);
    vi.useFakeTimers();
    try {
      // The background Subagent settles and continuation quiescence starts counting down.
      transport.threadEvent({
        type: "subagent.settled",
        nativeSubagentId: "native-agent-1",
        status: "completed",
        resultSummary: "Agent finished",
      });

      const steered = session.execute({
        type: "turn.steer",
        turnId: hostTurnIdSchema.parse("delegate in background"),
        input: [{ type: "text", text: "hold the Turn open" }],
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(transport.steers).toHaveLength(1);

      // Quiescence passes without the written steer being taken over; the Turn must stay open.
      await vi.advanceTimersByTimeAsync(200);
      await expect(session.execute(textTurn("next"))).resolves.toMatchObject({
        ok: false,
        error: { code: "sessionBusy" },
      });

      const messageId = transport.steers[0]?.messageId ?? "";
      transport.recordSteer(messageId);
      await expect(steered).resolves.toEqual({ ok: true, value: { accepted: true } });
      transport.startSteer(messageId);
      transport.event({ type: "segment.started" });
      transport.delta("Still holding.", "quiescence-answer");
      transport.finish({ status: "succeeded" });
      await vi.advanceTimersByTimeAsync(200);
      const outputs = eventOutputs(
        await nextOutputMatching(
          iterator,
          (output) => output.kind === "event" && output.event.type === "turn.completed",
        ),
      );
      expect(outputs.at(-1)).toMatchObject({
        type: "turn.completed",
        outcome: { status: "succeeded" },
      });
    } finally {
      vi.useRealTimers();
    }
    await session.close();
  });

  it("settles a held Turn once a written steer ends without a native turn", async () => {
    const { iterator, session, transport } = await holdForBackgroundAgent({
      continuationQuiescenceMs: 200,
    });
    transport.finish({ status: "succeeded" });
    await nextEvent(iterator);
    vi.useFakeTimers();
    try {
      transport.threadEvent({
        type: "subagent.settled",
        nativeSubagentId: "native-agent-1",
        status: "completed",
        resultSummary: "Agent finished",
      });
      const steered = session.execute({
        type: "turn.steer",
        turnId: hostTurnIdSchema.parse("delegate in background"),
        input: [{ type: "text", text: "never drained" }],
      });
      await vi.advanceTimersByTimeAsync(0);
      const messageId = transport.steers[0]?.messageId ?? "";
      // The transport stops awaiting it: no `queued` receipt in time, or a terminal state.
      transport.recordSteer(messageId);
      await expect(steered).resolves.toEqual({ ok: true, value: { accepted: true } });
      await vi.advanceTimersByTimeAsync(1_000);
      expect(transport.idleLive).toBe(true);

      transport.releaseSteer(messageId);
      await vi.advanceTimersByTimeAsync(200);
      const outputs = eventOutputs(
        await nextOutputMatching(
          iterator,
          (output) => output.kind === "event" && output.event.type === "turn.completed",
        ),
      );
      expect(outputs.at(-1)).toMatchObject({
        type: "turn.completed",
        outcome: { status: "succeeded" },
      });
      expect(transport.idleLive).toBe(false);
    } finally {
      vi.useRealTimers();
    }
    await session.close();
  });

  it("keeps cancellation pending until an undrained steer is released", async () => {
    const { iterator, session, transport } = await holdForBackgroundAgent({
      continuationQuiescenceMs: 10,
    });
    try {
      transport.finish({ status: "succeeded" });
      await nextEvent(iterator);
      transport.threadEvent({
        type: "subagent.settled",
        nativeSubagentId: "native-agent-1",
        status: "completed",
        resultSummary: "Agent finished",
      });
      const steered = session.execute({
        type: "turn.steer",
        turnId: hostTurnIdSchema.parse("delegate in background"),
        input: [{ type: "text", text: "then cancel" }],
      });
      await vi.waitFor(() => expect(transport.steers).toHaveLength(1));
      const messageId = transport.steers[0]?.messageId ?? "";
      transport.recordSteer(messageId);
      await expect(steered).resolves.toEqual({ ok: true, value: { accepted: true } });

      await expect(
        session.execute({
          type: "turn.cancel",
          turnId: hostTurnIdSchema.parse("delegate in background"),
        }),
      ).resolves.toEqual({ ok: true, value: { cancellationRequested: true } });
      transport.releaseSteer(messageId);
      const outputs = eventOutputs(
        await nextOutputMatching(
          iterator,
          (output) => output.kind === "event" && output.event.type === "turn.completed",
        ),
      );
      expect(outputs.at(-1)).toMatchObject({
        type: "turn.completed",
        outcome: { status: "cancelled" },
      });
    } finally {
      await session.close();
    }
  });

  it("closes a cancellation that waits for a steer which never takes over", async () => {
    const { adapter, iterator, session, transport } = await holdForUndrainedSteer({
      continuationQuiescenceMs: 10,
      cancelTimeoutMs: 1_000,
    });
    try {
      vi.useFakeTimers();
      await expect(session.execute(cancelDelegationFor("pending-steer"))).resolves.toEqual({
        ok: true,
        value: { cancellationRequested: true },
      });
      await vi.advanceTimersByTimeAsync(1_000);
      const outputs = eventOutputs(
        await nextOutputMatching(
          iterator,
          (output) => output.kind === "event" && output.event.type === "turn.completed",
        ),
      );
      expect(transport.close).toHaveBeenCalledOnce();
      expect(outputs.some((event) => event.type === "turn.autonomous.started")).toBe(false);
      expect(outputs.at(-1)).toMatchObject({
        type: "turn.completed",
        turnId: "pending-steer",
        outcome: { status: "cancelled" },
      });
    } finally {
      vi.useRealTimers();
      await session.close();
      await adapter.close();
    }
  });

  it("interrupts a pending steer that starts after cancellation begins", async () => {
    const { adapter, iterator, messageId, session, transport } = await holdForUndrainedSteer({
      continuationQuiescenceMs: 10,
    });
    try {
      await expect(session.execute(cancelDelegationFor("pending-steer"))).resolves.toEqual({
        ok: true,
        value: { cancellationRequested: true },
      });
      transport.startSteer(messageId);
      await vi.waitFor(() => expect(transport.abortContinuation).toHaveBeenCalledOnce());
      transport.event({ type: "segment.started" });
      transport.finish({ status: "cancelled", reason: "aborted_streaming" });

      const outputs = eventOutputs(
        await nextOutputMatching(
          iterator,
          (output) => output.kind === "event" && output.event.type === "turn.completed",
        ),
      );
      expect(outputs.filter((event) => event.type === "turn.started")).toHaveLength(1);
      expect(outputs.at(-1)).toMatchObject({
        type: "turn.completed",
        turnId: "pending-steer",
        outcome: { status: "cancelled" },
      });
    } finally {
      await session.close();
      await adapter.close();
    }
  });

  it("keeps the cancellation escalation when an undrained steer ends while a started steer owes its result", async () => {
    const { adapter, iterator, messageId, session, transport } = await holdForUndrainedSteer({
      continuationQuiescenceMs: 10,
      cancelTimeoutMs: 1_000,
    });
    try {
      vi.useFakeTimers();
      const secondSteer = session.execute({
        type: "turn.steer",
        turnId: hostTurnIdSchema.parse("pending-steer"),
        input: [{ type: "text", text: "cancel instead" }],
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(transport.steers).toHaveLength(2);
      const secondMessageId = transport.steers[1]?.messageId ?? "";
      transport.recordSteer(secondMessageId);
      await expect(secondSteer).resolves.toEqual({ ok: true, value: { accepted: true } });
      // The first steer is drained into a native turn that still owes its result.
      transport.startSteer(messageId);

      await expect(session.execute(cancelDelegationFor("pending-steer"))).resolves.toEqual({
        ok: true,
        value: { cancellationRequested: true },
      });
      // The undrained steer ends without a native turn; the started one is still unresolved.
      transport.releaseSteer(secondMessageId);
      await vi.advanceTimersByTimeAsync(999);
      expect(transport.close).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(transport.close).toHaveBeenCalledOnce();
      const outputs = eventOutputs(
        await nextOutputMatching(
          iterator,
          (output) => output.kind === "event" && output.event.type === "turn.completed",
        ),
      );
      expect(outputs.at(-1)).toMatchObject({
        type: "turn.completed",
        turnId: "pending-steer",
        outcome: { status: "cancelled" },
      });
    } finally {
      vi.useRealTimers();
      await session.close();
      await adapter.close();
    }
  });

  it("clears the cancellation escalation when its last undrained steer is released before the deadline", async () => {
    const { adapter, iterator, messageId, session, transport } = await holdForUndrainedSteer({
      continuationQuiescenceMs: 200,
      cancelTimeoutMs: 1_000,
    });
    try {
      vi.useFakeTimers();
      await expect(session.execute(cancelDelegationFor("pending-steer"))).resolves.toEqual({
        ok: true,
        value: { cancellationRequested: true },
      });
      await vi.advanceTimersByTimeAsync(990);
      transport.releaseSteer(messageId);
      // Past the original escalation deadline the transport stays open.
      await vi.advanceTimersByTimeAsync(20);
      expect(transport.close).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(200);
      const outputs = eventOutputs(
        await nextOutputMatching(
          iterator,
          (output) => output.kind === "event" && output.event.type === "turn.completed",
        ),
      );
      expect(transport.close).not.toHaveBeenCalled();
      expect(outputs.at(-1)).toMatchObject({
        type: "turn.completed",
        turnId: "pending-steer",
        outcome: { status: "cancelled" },
      });
    } finally {
      vi.useRealTimers();
      await session.close();
      await adapter.close();
    }
  });

  it("fails a held Turn when its transport faults before releasing a pending steer", async () => {
    const { adapter, dependencies } = fixture({ continuationQuiescenceMs: 10 });
    const fakeQuery = new FakeQuery();
    let transport: ClaudeSdkTransport | undefined;
    dependencies.createTransport = (input) => {
      transport = new ClaudeSdkTransport({
        ...input,
        command: process.execPath,
        closeTimeoutMs: 50,
        steerQueuedTimeoutMs: 60_000,
        queryFactory: () => fakeQuery as unknown as Query,
      });
      return transport;
    };
    const session = await openSession(adapter);
    const iterator = session.outputs[Symbol.asyncIterator]();
    try {
      await session.execute(textTurn("faulted-steer"));
      if (!transport) throw new Error("Claude SDK transport was not created");
      fakeQuery.push({
        type: "system",
        subtype: "init",
        capabilities: ["msg_lifecycle_v1"],
      } as unknown as SDKMessage);
      await vi.waitFor(() => expect(transport?.supportsNativeSteer()).toBe(true));
      fakeQuery.push({
        type: "assistant",
        parent_tool_use_id: null,
        message: {
          role: "assistant",
          content: [
            { type: "tool_use", id: "toolu_root", name: "Bash", input: { command: "sleep 1" } },
          ],
        },
      } as unknown as SDKMessage);
      await vi.waitFor(() => expect(transport?.canSteerActiveTurn()).toBe(true));
      const steered = session
        .execute({
          type: "turn.steer",
          turnId: hostTurnIdSchema.parse("faulted-steer"),
          input: [{ type: "text", text: "wait for me" }],
        })
        .catch(() => undefined);

      fakeQuery.push({
        type: "user",
        uuid: "00000000-0000-4000-8000-000000000072",
        session_id: "00000000-0000-4000-8000-000000000001",
        parent_tool_use_id: null,
        message: {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "toolu_root", content: "done" }],
        },
      } as unknown as SDKMessage);
      await vi.waitFor(() => expect(transport?.canSteerActiveTurn()).toBe(false));
      fakeQuery.push({
        type: "result",
        subtype: "success",
        is_error: false,
        terminal_reason: "completed",
      } as unknown as SDKMessage);
      await nextOutputMatching(
        iterator,
        (output) =>
          output.kind === "event" &&
          output.event.type === "item.completed" &&
          output.event.snapshot.item.type === "agentMessage",
      );

      fakeQuery.close();
      await steered;
      const outputs = eventOutputs(
        await nextOutputMatching(
          iterator,
          (output) => output.kind === "event" && output.event.type === "turn.completed",
        ),
      );
      expect(outputs.at(-1)).toMatchObject({
        type: "turn.completed",
        turnId: "faulted-steer",
        outcome: { status: "failed" },
      });
    } finally {
      await session.close();
      await adapter.close();
    }
  });

  function cancelDelegationFor(turnId: string) {
    return { type: "turn.cancel" as const, turnId: hostTurnIdSchema.parse(turnId) };
  }

  it("does not leave a held Turn waiting on an undrained steer when the Session closes", async () => {
    const { iterator, session, transport } = await holdForBackgroundAgent();
    transport.finish({ status: "succeeded" });
    await nextEvent(iterator);
    const steered = session.execute({
      type: "turn.steer",
      turnId: hostTurnIdSchema.parse("delegate in background"),
      input: [{ type: "text", text: "then close" }],
    });
    await vi.waitFor(() => expect(transport.steers).toHaveLength(1));
    transport.recordSteer(transport.steers[0]?.messageId ?? "");
    await expect(steered).resolves.toEqual({ ok: true, value: { accepted: true } });

    await session.close();
    const outputs: HarnessOutput[] = [];
    for (;;) {
      const output = await iterator.next();
      if (output.done) break;
      outputs.push(output.value);
    }
    expect(eventOutputs(outputs).at(-1)).toMatchObject({ type: "turn.completed" });
  });

  function agentApproval(transport: FakeClaudeTransport, requestId: string): void {
    transport.event({
      type: "interaction.requested",
      request: { type: "approval", requestId, title: "Inspect implementation: Bash" },
      agentScoped: true,
    });
  }

  async function lateResponse(session: HarnessSession, interactionId: HostInteractionId) {
    return session.execute({
      type: "interaction.respond",
      interactionId,
      response: { type: "approval", actionId: "allowOnce" },
    });
  }

  it("answers a foreground Agent approval and closes a pending one when the Turn ends", async () => {
    const { adapter, transports } = fixture();
    const session = await openSession(adapter);
    const iterator = session.outputs[Symbol.asyncIterator]();
    await session.execute(textTurn("delegate in foreground"));
    await nextEvent(iterator);
    await nextEvent(iterator);
    await nextEvent(iterator);
    const transport = transports[0];
    if (!transport) throw new Error("Fake Claude transport was not created");
    transport.event({
      type: "subagent.started",
      operation: "spawn",
      callId: "agent-1",
      description: "Inspect implementation",
      background: false,
    });
    await nextEvent(iterator);

    agentApproval(transport, "agent-approval-1");
    const answered = await nextInteraction(iterator);
    await expect(lateResponse(session, answered.interactionId)).resolves.toMatchObject({
      ok: true,
    });
    expect(transport.respondToInteraction).toHaveBeenLastCalledWith({
      type: "approval",
      requestId: "agent-approval-1",
      decision: "allowOnce",
    });
    expect(await nextEvent(iterator)).toMatchObject({
      type: "interaction.closed",
      interactionId: answered.interactionId,
      reason: "responded",
    });

    agentApproval(transport, "agent-approval-2");
    const pending = await nextInteraction(iterator);
    transport.event({
      type: "subagent.completed",
      callId: "agent-1",
      isError: false,
      nativeSubagentId: "native-agent-1",
      resultSummary: "Inspected",
    });
    transport.finish({ status: "succeeded" });
    const outputs = eventOutputs(
      await nextOutputMatching(
        iterator,
        (output) => output.kind === "event" && output.event.type === "turn.completed",
      ),
    );
    // Without background work the Turn is not held, so the agent approval closes with it.
    expect(outputs).toContainEqual(
      expect.objectContaining({
        type: "interaction.closed",
        interactionId: pending.interactionId,
        reason: "superseded",
      }),
    );
    expect(outputs.at(-1)).toMatchObject({
      type: "turn.completed",
      outcome: { status: "succeeded" },
    });
    expect(transport.idleLive).toBe(false);
    await expect(lateResponse(session, pending.interactionId)).resolves.toMatchObject({
      ok: false,
      error: { code: "invalidState" },
    });
    expect(transport.respondToInteraction).toHaveBeenCalledOnce();
    await session.close();
  });

  it("keeps a background Agent approval answerable while the Turn is held", async () => {
    const { iterator, session, transport } = await holdForBackgroundAgent();
    transport.finish({ status: "succeeded" });
    await nextEvent(iterator);
    expect(transport.idleLive).toBe(true);

    agentApproval(transport, "agent-approval");
    const interaction = await nextInteraction(iterator);
    await expect(lateResponse(session, interaction.interactionId)).resolves.toMatchObject({
      ok: true,
    });
    expect(transport.respondToInteraction).toHaveBeenLastCalledWith({
      type: "approval",
      requestId: "agent-approval",
      decision: "allowOnce",
    });
    expect(await nextEvent(iterator)).toMatchObject({
      type: "interaction.closed",
      interactionId: interaction.interactionId,
      reason: "responded",
    });
    await session.close();
  });

  it("closes a pending agent approval when a held Turn is cancelled", async () => {
    const { iterator, session, transport } = await holdForBackgroundAgent({
      continuationQuiescenceMs: 10,
    });
    transport.finish({ status: "succeeded" });
    await nextEvent(iterator);
    agentApproval(transport, "agent-approval");
    const interaction = await nextInteraction(iterator);

    await session.execute(cancelDelegation);
    const outputs = eventOutputs(
      await nextOutputMatching(
        iterator,
        (output) => output.kind === "event" && output.event.type === "turn.completed",
      ),
    );
    expect(outputs).toContainEqual(
      expect.objectContaining({
        type: "interaction.closed",
        interactionId: interaction.interactionId,
        reason: "cancelled",
      }),
    );
    expect(outputs.at(-1)).toMatchObject({
      type: "turn.completed",
      outcome: { status: "cancelled" },
    });
    // The held Turn is over, so the native callback is denied and a late answer is rejected.
    expect(transport.idleLive).toBe(false);
    await expect(lateResponse(session, interaction.interactionId)).resolves.toMatchObject({
      ok: false,
      error: { code: "invalidState" },
    });
    expect(transport.respondToInteraction).not.toHaveBeenCalled();
    await session.close();
  });

  it("closes a pending agent approval when the user cancels during the Root answer", async () => {
    const { iterator, session, transport } = await holdForBackgroundAgent({
      continuationQuiescenceMs: 10,
    });
    agentApproval(transport, "agent-approval");
    const interaction = await nextInteraction(iterator);

    await session.execute(cancelDelegation);
    transport.finish({ status: "cancelled", reason: "aborted_streaming" });
    const outputs = eventOutputs(
      await nextOutputMatching(
        iterator,
        (output) => output.kind === "event" && output.event.type === "turn.completed",
      ),
    );
    expect(outputs).toContainEqual(
      expect.objectContaining({
        type: "interaction.closed",
        interactionId: interaction.interactionId,
        reason: "cancelled",
      }),
    );
    expect(outputs.at(-1)).toMatchObject({
      type: "turn.completed",
      outcome: { status: "cancelled" },
    });
    await expect(lateResponse(session, interaction.interactionId)).resolves.toMatchObject({
      ok: false,
      error: { code: "invalidState" },
    });
    await session.close();
  });

  it("closes a pending agent approval when Claude Code disconnects during a held Turn", async () => {
    const { adapter, transports, dependencies } = fixture();
    const session = await openSession(adapter);
    const iterator = session.outputs[Symbol.asyncIterator]();
    await session.execute(textTurn("delegate in background"));
    await nextEvent(iterator);
    await nextEvent(iterator);
    await nextEvent(iterator);
    const transport = transports[0];
    if (!transport) throw new Error("Fake Claude transport was not created");
    transport.event({
      type: "subagent.started",
      operation: "spawn",
      callId: "agent-1",
      description: "Inspect implementation",
      background: true,
    });
    transport.event({
      type: "subagent.completed",
      callId: "agent-1",
      isError: false,
      continuesInBackground: true,
      nativeSubagentId: "native-agent-1",
      resultSummary: "Async agent launched successfully",
    });
    transport.finish({ status: "succeeded" });
    await vi.waitFor(() => expect(transport.idleLive).toBe(true));
    agentApproval(transport, "agent-approval");
    const interaction = (
      await nextOutputMatching(iterator, (output) => output.kind === "interaction")
    ).at(-1);
    if (interaction?.kind !== "interaction") throw new Error("Expected the agent approval");

    // The native process exits: the Transport reports a fault.
    const input = vi.mocked(dependencies.createTransport).mock.calls[0]?.[0];
    input?.onFault(new Error("Claude Code exited"));
    const outputs = eventOutputs(
      await nextOutputMatching(
        iterator,
        (output) => output.kind === "event" && output.event.type === "turn.completed",
      ),
    );
    expect(outputs).toContainEqual(
      expect.objectContaining({
        type: "interaction.closed",
        interactionId: interaction.interaction.interactionId,
        reason: "cancelled",
      }),
    );
    expect(outputs.at(-1)).toMatchObject({ type: "turn.completed", outcome: { status: "failed" } });
    await expect(
      lateResponse(session, interaction.interaction.interactionId),
    ).resolves.toMatchObject({ ok: false });
    expect(transport.respondToInteraction).not.toHaveBeenCalled();
    await session.close();
  });

  it("still fails an unproven interruption after stopping background Subagents", async () => {
    const { iterator, session, transport } = await holdForBackgroundAgent({
      continuationQuiescenceMs: 10,
    });

    await session.execute(cancelDelegation);
    expect(transport.stopTasks).toHaveBeenCalledWith(["native-agent-1"]);
    transport.finish({ status: "failed", kind: "cancellationUnproven" });
    const outputs = eventOutputs(
      await nextOutputMatching(
        iterator,
        (output) => output.kind === "event" && output.event.type === "turn.completed",
      ),
    );
    expect(outputs.at(-1)).toMatchObject({ type: "turn.completed", outcome: { status: "failed" } });
    await session.close();
  });

  it("stops background Subagents when the user cancels during the Root answer", async () => {
    const { iterator, session, transport } = await holdForBackgroundAgent({
      continuationQuiescenceMs: 300,
    });

    await expect(session.execute(cancelDelegation)).resolves.toEqual({
      ok: true,
      value: { cancellationRequested: true },
    });
    expect(transport.stopTasks).toHaveBeenCalledWith(["native-agent-1"]);
    expect(transport.abortContinuation).toHaveBeenCalledOnce();
    // The interrupted Root result does not end the Turn before Claude Code goes quiet.
    transport.finish({ status: "cancelled", reason: "aborted_streaming" });
    await vi.waitFor(() => expect(transport.idleLive).toBe(true));

    const outputs = eventOutputs(
      await nextOutputMatching(
        iterator,
        (output) => output.kind === "event" && output.event.type === "turn.completed",
      ),
    );
    expect(outputs).toContainEqual(
      expect.objectContaining({
        type: "subagent.state.changed",
        nativeSubagentId: "native-agent-1",
        status: "interrupted",
      }),
    );
    expect(outputs.at(-1)).toMatchObject({
      type: "turn.completed",
      outcome: { status: "cancelled" },
    });
    expect(transport.idleLive).toBe(false);
    await session.close();
  });

  it("keeps an existing Agent running when SendMessage returns", async () => {
    const { adapter, transports } = fixture();
    const session = await openSession(adapter);
    const iterator = session.outputs[Symbol.asyncIterator]();

    await session.execute(textTurn("send"));
    await nextEvent(iterator);
    await nextEvent(iterator);
    await nextEvent(iterator);
    const transport = transports[0];
    if (!transport) throw new Error("Fake Claude transport was not created");
    transport.event({
      type: "subagent.started",
      operation: "send",
      callId: "send-1",
      nativeSubagentId: "native-agent-1",
      description: "Analyze directory",
      background: true,
    });
    expect(await nextEvent(iterator)).toMatchObject({
      type: "item.started",
      item: { type: "subagentDelegation", operation: "send" },
    });
    transport.event({
      type: "subagent.completed",
      callId: "send-1",
      isError: false,
      resultSummary: "Message sent successfully",
    });
    expect(await nextEvent(iterator)).toMatchObject({
      type: "item.updated",
      update: { type: "subagents.replace", subagents: [{ status: "running" }] },
    });
    expect(await nextEvent(iterator)).toMatchObject({
      type: "item.completed",
      snapshot: {
        item: { type: "subagentDelegation", subagents: [{ status: "running" }] },
        outcome: { status: "succeeded" },
      },
    });
    transport.finish({ status: "succeeded" });
    expect(await nextEvent(iterator)).toMatchObject({
      type: "item.completed",
      snapshot: { item: { type: "agentMessage" } },
    });
    transport.autonomousTurn({
      nativeTurnKey: "task-notification-send",
      events: [
        {
          type: "subagent.settled",
          nativeSubagentId: "native-agent-1",
          status: "completed",
          resultSummary: "Directory analyzed",
        },
        {
          type: "text.delta",
          messageId: "send-continuation",
          delta: "Directory analyzed",
        },
        { type: "message.completed", messageId: "send-continuation" },
      ],
      result: { status: "succeeded" },
    });
    expect(await nextEvent(iterator)).toMatchObject({
      type: "subagent.state.changed",
      nativeSubagentId: "native-agent-1",
      status: "completed",
    });
    expect(await nextEvent(iterator)).toMatchObject({
      type: "item.started",
      item: { type: "agentMessage", text: "" },
    });
    expect(await nextEvent(iterator)).toMatchObject({
      type: "item.updated",
      update: { type: "text.append", text: "Directory analyzed" },
    });
    expect(await nextEvent(iterator)).toMatchObject({
      type: "item.completed",
      snapshot: { item: { type: "agentMessage", text: "Directory analyzed" } },
    });
    expect(await nextEvent(iterator)).toMatchObject({ type: "turn.completed" });
    await session.close();
  });

  it("publishes an autonomous Root Turn after background task completion", async () => {
    const { adapter, transports } = fixture();
    const session = await openSession(adapter);
    const iterator = session.outputs[Symbol.asyncIterator]();

    await session.execute(textTurn("background"));
    await nextEvent(iterator);
    await nextEvent(iterator);
    await nextEvent(iterator);
    const transport = transports[0];
    if (!transport) throw new Error("Fake Claude transport was not created");
    transport.delta("Background task launched");
    await nextEvent(iterator);
    transport.finish({ status: "succeeded" });
    await nextEvent(iterator);
    await nextEvent(iterator);

    transport.autonomousTurn({
      nativeTurnKey: "task-notification-1",
      events: [
        {
          type: "subagent.settled",
          nativeSubagentId: "native-agent-1",
          status: "completed",
          resultSummary: "Analysis complete",
        },
        {
          type: "text.delta",
          messageId: "autonomous-assistant",
          delta: "Background analysis result",
        },
        {
          type: "message.completed",
          messageId: "autonomous-assistant",
          checkpointId: "autonomous-checkpoint",
        },
      ],
      result: { status: "succeeded" },
    });
    expect(await nextEvent(iterator)).toMatchObject({ type: "turn.autonomous.started", input: [] });
    expect(await nextEvent(iterator)).toMatchObject({ type: "turn.started" });
    expect(await nextEvent(iterator)).toMatchObject({
      type: "item.started",
      item: { type: "agentMessage", text: "" },
    });
    expect(await nextEvent(iterator)).toMatchObject({
      type: "subagent.state.changed",
      nativeSubagentId: "native-agent-1",
      status: "completed",
      resultSummary: "Analysis complete",
    });
    expect(await nextEvent(iterator)).toMatchObject({
      type: "item.updated",
      update: { type: "text.append", text: "Background analysis result" },
    });
    expect(await nextEvent(iterator)).toMatchObject({
      type: "item.completed",
      snapshot: { item: { type: "agentMessage", text: "Background analysis result" } },
    });
    expect(await nextEvent(iterator)).toMatchObject({
      type: "turn.completed",
      outcome: { status: "succeeded" },
      nativeTurnRef: { nativeTurnKey: "task-notification-1" },
    });
    await session.close();
  });

  it.each(["prompt", "command"] as const)(
    "preserves an autonomous Turn starting during %s admission",
    async (kind) => {
      const { adapter, transports } = fixture();
      const session = await openSession(adapter);
      const events: Array<Extract<HarnessOutput, { kind: "event" }>["event"]> = [];
      const drain = (async () => {
        for await (const output of session.outputs) {
          if (output.kind === "event") events.push(output.event);
        }
      })();
      try {
        await session.execute(textTurn("warmup"));
        const transport = transports[0];
        const handler = transport?.autonomousTurnHandler;
        if (!transport || !handler || !session.commands) throw new Error("Missing test transport");
        transport.finish({ status: "succeeded" });
        await vi.waitFor(() =>
          expect(events.some((event) => event.type === "turn.completed")).toBe(true),
        );
        events.length = 0;
        // Even a warm transport yields at await: native Root output can arrive
        // after the admission check but before the request installs its Turn.
        const admission =
          kind === "prompt"
            ? session.execute(textTurn("racing-request"))
            : session.commands.execute({
                turnId: hostTurnIdSchema.parse("racing-request"),
                commandId: "claude.compact",
              });
        handler.start("racing-continuation", "racing-continuation");
        await expect(admission).resolves.toMatchObject({
          ok: false,
          error: { code: "sessionBusy", retryable: true },
        });
        handler.onEvent({ type: "text.delta", messageId: "continuation", delta: "PRESERVED" });
        handler.onTerminal({ status: "succeeded" });
        await vi.waitFor(() =>
          expect(events.some((event) => event.type === "turn.completed")).toBe(true),
        );
        expect(events).toContainEqual(
          expect.objectContaining({
            type: "item.updated",
            update: { type: "text.append", text: "PRESERVED" },
          }),
        );
        expect(events.filter((event) => event.type === "turn.completed")).toEqual([
          expect.objectContaining({
            nativeTurnRef: {
              harnessId: "claude-code",
              nativeSessionId: transport.sessionId,
              nativeTurnKey: "racing-continuation",
              formatVersion: 1,
            },
            outcome: { status: "succeeded" },
          }),
        ]);
        expect(transport.turns).toHaveLength(1);
        expect(transport.compactCalls).toHaveLength(0);
        await expect(session.execute(textTurn("after-continuation"))).resolves.toMatchObject({
          ok: true,
        });
        transport.finish({ status: "succeeded" });
      } finally {
        await session.close();
        await drain;
      }
    },
  );

  it("never merges a native Segment into a requested Turn that still runs", async () => {
    const { adapter, transports } = fixture();
    const session = await openSession(adapter);
    const events: Array<Extract<HarnessOutput, { kind: "event" }>["event"]> = [];
    const drain = (async () => {
      for await (const output of session.outputs) {
        if (output.kind === "event") events.push(output.event);
      }
    })();
    try {
      await session.execute(textTurn("requested"));
      const transport = transports[0];
      const handler = transport?.autonomousTurnHandler;
      if (!transport || !handler) throw new Error("Fake Claude transport was not created");
      handler.start("stray-segment", "stray-segment");
      handler.onEvent({ type: "text.delta", messageId: "stray-assistant", delta: "STRAY" });
      handler.onTerminal({ status: "succeeded" });
      transport.delta("OWN");
      transport.finish({ status: "succeeded" });
      await vi.waitFor(() =>
        expect(events.some((event) => event.type === "turn.completed")).toBe(true),
      );
      expect(events.some((event) => event.type === "turn.autonomous.started")).toBe(false);
      expect(
        events.flatMap((event) =>
          event.type === "item.updated" && event.update.type === "text.append"
            ? [event.update.text]
            : [],
        ),
      ).toEqual(["OWN"]);
      expect(events.filter((event) => event.type === "turn.completed")).toEqual([
        expect.objectContaining({ turnId: "requested", outcome: { status: "succeeded" } }),
      ]);
    } finally {
      await session.close();
      await drain;
    }
  });

  it.each(["completed", "failed", "interrupted"] as const)(
    "finishes an autonomous Turn after its newly created child is %s",
    async (status) => {
      const { adapter, transports } = fixture();
      const session = await openSession(adapter);
      const events: Array<Extract<HarnessOutput, { kind: "event" }>["event"]> = [];
      const drain = (async () => {
        for await (const output of session.outputs) {
          if (output.kind === "event") events.push(output.event);
        }
      })();
      try {
        await session.execute(textTurn("initial"));
        const transport = transports[0];
        if (!transport) throw new Error("Fake Claude transport was not created");
        transport.finish({ status: "succeeded" });
        await vi.waitFor(() =>
          expect(events.some((event) => event.type === "turn.completed")).toBe(true),
        );
        events.length = 0;
        transport.autonomousTurn({
          nativeTurnKey: "continuation-with-child",
          events: [
            {
              type: "subagent.started",
              operation: "spawn",
              callId: "spawn-child",
              description: "Inspect",
              background: true,
            },
            {
              type: "subagent.completed",
              callId: "spawn-child",
              isError: false,
              continuesInBackground: true,
              nativeSubagentId: "fast-child",
            },
            {
              type: "subagent.settled",
              nativeSubagentId: "fast-child",
              status,
              resultSummary: "Child finished",
            },
          ],
          result: { status: "succeeded" },
        });
        await vi.waitFor(() =>
          expect(events.some((event) => event.type === "turn.completed")).toBe(true),
        );
        expect(events.filter((event) => event.type === "subagent.state.changed")).toEqual([
          {
            type: "subagent.state.changed",
            nativeSubagentId: "fast-child",
            status,
            resultSummary: "Child finished",
          },
        ]);
        const creation = events.findIndex(
          (event) =>
            event.type === "item.completed" && event.snapshot.item.type === "subagentDelegation",
        );
        const settlement = events.findIndex((event) => event.type === "subagent.state.changed");
        expect(creation).toBeGreaterThanOrEqual(0);
        expect(settlement).toBeGreaterThan(creation);
        expect(await session.execute(textTurn("next-user-turn"))).toMatchObject({ ok: true });
        transport.finish({ status: "succeeded" });
      } finally {
        await session.close();
        await drain;
      }
    },
  );

  it("publishes a background Subagent settlement that arrives outside any Turn", async () => {
    const { adapter, transports } = fixture();
    const session = await openSession(adapter);
    const iterator = session.outputs[Symbol.asyncIterator]();

    await session.execute(textTurn("delegate in background"));
    await nextEvent(iterator);
    await nextEvent(iterator);
    await nextEvent(iterator);
    const transport = transports[0];
    if (!transport) throw new Error("Fake Claude transport was not created");
    transport.delta("Background task launched");
    await nextEvent(iterator);
    transport.finish({ status: "succeeded" });
    await nextEvent(iterator);
    await nextEvent(iterator);

    // The Turn is complete and idle. Claude may enqueue the task notification
    // without a continuation, so the settlement no longer rides a Turn.
    transport.threadEvent({
      type: "subagent.settled",
      nativeSubagentId: "native-agent-late",
      status: "completed",
      resultSummary: "Analysis complete",
    });
    expect(await nextEvent(iterator)).toMatchObject({
      type: "subagent.state.changed",
      nativeSubagentId: "native-agent-late",
      status: "completed",
      resultSummary: "Analysis complete",
    });
    await session.close();
  });

  it("holds the Root Turn until background Subagents and continuations finish", async () => {
    const { adapter, transports } = fixture();
    const session = await openSession(adapter);
    const iterator = session.outputs[Symbol.asyncIterator]();

    await session.execute(textTurn("launch three agents"));
    await nextEvent(iterator);
    await nextEvent(iterator);
    await nextEvent(iterator);
    const transport = transports[0];
    if (!transport) throw new Error("Fake Claude transport was not created");
    transport.delta("Started three agents");
    await nextEvent(iterator);
    for (const [index, nativeSubagentId] of [
      "native-agent-a",
      "native-agent-b",
      "native-agent-c",
    ].entries()) {
      const callId = `agent-${index + 1}`;
      transport.event({
        type: "subagent.started",
        operation: "spawn",
        callId,
        description: `Inspect ${nativeSubagentId}`,
        background: true,
      });
      await nextEvent(iterator);
      if (index === 0) await nextEvent(iterator);
      transport.event({
        type: "subagent.completed",
        callId,
        isError: false,
        continuesInBackground: true,
        nativeSubagentId,
        resultSummary: "Async agent launched successfully",
      });
      await nextEvent(iterator);
      await nextEvent(iterator);
    }
    transport.finish({ status: "succeeded" });
    await expect(session.execute(textTurn("follow-up"))).resolves.toMatchObject({
      ok: false,
      error: { code: "sessionBusy" },
    });

    for (const [index, nativeSubagentId] of [
      "native-agent-a",
      "native-agent-b",
      "native-agent-c",
    ].entries()) {
      transport.autonomousTurn({
        nativeTurnKey: `task-notification-${index + 1}`,
        events: [
          {
            type: "subagent.settled",
            nativeSubagentId,
            status: "completed",
            resultSummary: `${nativeSubagentId} done`,
          },
          {
            type: "text.delta",
            messageId: `continuation-${index + 1}`,
            delta: `${nativeSubagentId} done`,
          },
          { type: "message.completed", messageId: `continuation-${index + 1}` },
        ],
        result: { status: "succeeded" },
      });
      expect(await nextEvent(iterator)).toMatchObject({
        type: "subagent.state.changed",
        nativeSubagentId,
        status: "completed",
      });
      expect(await nextEvent(iterator)).toMatchObject({
        type: "item.started",
        item: { type: "agentMessage" },
      });
      expect(await nextEvent(iterator)).toMatchObject({
        type: "item.updated",
        update: { type: "text.append", text: `${nativeSubagentId} done` },
      });
      expect(await nextEvent(iterator)).toMatchObject({
        type: "item.completed",
        snapshot: { item: { type: "agentMessage", text: `${nativeSubagentId} done` } },
      });
      if (index < 2) {
        continue;
      }
      expect(await nextEvent(iterator)).toMatchObject({
        type: "turn.completed",
        outcome: { status: "succeeded" },
        nativeTurnRef: { nativeTurnKey: transport.turns[0]?.userMessageId },
      });
    }
    await session.close();
  });

  it("releases a held Root Turn when a background Subagent settles without a continuation", async () => {
    const { adapter, transports } = fixture();
    const session = await openSession(adapter);
    const iterator = session.outputs[Symbol.asyncIterator]();

    await session.execute(textTurn("launch in background"));
    await nextEvent(iterator);
    await nextEvent(iterator);
    await nextEvent(iterator);
    const transport = transports[0];
    if (!transport) throw new Error("Fake Claude transport was not created");
    transport.event({
      type: "subagent.started",
      operation: "spawn",
      callId: "agent-1",
      description: "Inspect directory",
      background: true,
    });
    await nextEvent(iterator);
    transport.event({
      type: "subagent.completed",
      callId: "agent-1",
      isError: false,
      continuesInBackground: true,
      nativeSubagentId: "native-agent-1",
    });
    await nextEvent(iterator);
    await nextEvent(iterator);
    transport.delta("The Subagent is running", "root-1");
    await nextEvent(iterator);
    transport.event({ type: "message.completed", messageId: "root-1" });
    await nextEvent(iterator);
    transport.finish({ status: "succeeded" });
    await new Promise((resolve) => {
      setTimeout(resolve, 0);
    });

    // The idle notification may carry only the original callId. It still has to
    // release the held Turn after the native Root result has already arrived.
    transport.event({ type: "subagent.updated", callId: "agent-1", status: "completed" });
    await new Promise((resolve) => {
      setTimeout(resolve, 80);
    });

    await expect(session.execute(textTurn("after-settlement"))).resolves.toMatchObject({
      ok: true,
    });
    transport.finish({ status: "succeeded" });
    await session.close();
  });

  it("holds the Root Turn when background Subagents settle before the native result", async () => {
    const { adapter, transports } = fixture();
    const session = await openSession(adapter);
    const iterator = session.outputs[Symbol.asyncIterator]();

    await session.execute(textTurn("launch three agents"));
    await nextEvent(iterator);
    await nextEvent(iterator);
    await nextEvent(iterator);
    const transport = transports[0];
    if (!transport) throw new Error("Fake Claude transport was not created");
    const nativeSubagentIds = ["a419753fbeb78d5bd", "a4c17172923f00231", "a78414260bd2f9554"];
    for (const [index, nativeSubagentId] of nativeSubagentIds.entries()) {
      const callId = `agent-${index + 1}`;
      transport.event({
        type: "subagent.started",
        operation: "spawn",
        callId,
        description: nativeSubagentId,
        background: true,
      });
      await nextEvent(iterator);
      transport.event({
        type: "subagent.completed",
        callId,
        isError: false,
        continuesInBackground: true,
        nativeSubagentId,
        resultSummary: "Async agent launched successfully",
      });
      await nextEvent(iterator);
      await nextEvent(iterator);
    }
    // Claude reports every Subagent as settled before the Root Segment ends, but
    // it answers for each of them in a later Segment.
    for (const nativeSubagentId of [...nativeSubagentIds].reverse()) {
      transport.event({
        type: "subagent.settled",
        nativeSubagentId,
        status: "completed",
        resultSummary: `${nativeSubagentId} finished`,
      });
      expect(await nextEvent(iterator)).toMatchObject({
        type: "subagent.state.changed",
        nativeSubagentId,
        status: "completed",
      });
    }
    transport.delta("三个agent全部启动完毕");
    await nextEvent(iterator);
    transport.finish({ status: "succeeded" });
    expect(await nextEvent(iterator)).toMatchObject({
      type: "item.completed",
      snapshot: { item: { type: "agentMessage", text: "三个agent全部启动完毕" } },
    });
    await expect(session.execute(textTurn("follow-up"))).resolves.toMatchObject({
      ok: false,
      error: { code: "sessionBusy" },
    });

    for (const [index, nativeSubagentId] of nativeSubagentIds.entries()) {
      transport.event({ type: "segment.started" });
      transport.delta(`${nativeSubagentId} 已完成`, `continuation-${index + 1}`);
      expect(await nextEvent(iterator)).toMatchObject({ type: "item.started" });
      expect(await nextEvent(iterator)).toMatchObject({
        type: "item.updated",
        update: { type: "text.append", text: `${nativeSubagentId} 已完成` },
      });
      transport.event({ type: "message.completed", messageId: `continuation-${index + 1}` });
      expect(await nextEvent(iterator)).toMatchObject({ type: "item.completed" });
      transport.finish({ status: "succeeded" });
    }
    expect(await nextEvent(iterator)).toMatchObject({
      type: "turn.completed",
      outcome: { status: "succeeded" },
    });
    await session.close();
  });

  it("does not complete the Root Turn when a Subagent settles during a continuation", async () => {
    const { adapter, transports } = fixture();
    const session = await openSession(adapter);
    const iterator = session.outputs[Symbol.asyncIterator]();

    await session.execute(textTurn("launch two agents"));
    await nextEvent(iterator);
    await nextEvent(iterator);
    await nextEvent(iterator);
    const transport = transports[0];
    if (!transport) throw new Error("Fake Claude transport was not created");
    for (const [index, nativeSubagentId] of ["native-agent-1", "native-agent-2"].entries()) {
      transport.event({
        type: "subagent.started",
        operation: "spawn",
        callId: `agent-${index + 1}`,
        description: `Inspect ${nativeSubagentId}`,
        background: true,
      });
      await nextEvent(iterator);
      transport.event({
        type: "subagent.completed",
        callId: `agent-${index + 1}`,
        isError: false,
        continuesInBackground: true,
        nativeSubagentId,
        resultSummary: "Async agent launched successfully",
      });
      await nextEvent(iterator);
      await nextEvent(iterator);
    }
    transport.event({
      type: "subagent.settled",
      nativeSubagentId: "native-agent-1",
      callId: "agent-1",
      status: "completed",
    });
    await nextEvent(iterator);
    transport.finish({ status: "succeeded" });
    expect(await nextEvent(iterator)).toMatchObject({
      type: "item.completed",
      snapshot: { item: { type: "agentMessage" } },
    });
    await expect(session.execute(textTurn("follow-up"))).resolves.toMatchObject({
      ok: false,
      error: { code: "sessionBusy" },
    });

    transport.event({ type: "segment.started" });
    transport.delta("Agent 1 已完成，等待 Agent 2", "continuation-1");
    expect(await nextEvent(iterator)).toMatchObject({ type: "item.started" });
    await nextEvent(iterator);
    // The second Subagent settles while Claude is still answering for the first.
    transport.event({
      type: "subagent.settled",
      nativeSubagentId: "native-agent-2",
      callId: "agent-2",
      status: "completed",
    });
    expect(await nextEvent(iterator)).toMatchObject({
      type: "subagent.state.changed",
      nativeSubagentId: "native-agent-2",
    });
    transport.event({ type: "message.completed", messageId: "continuation-1" });
    expect(await nextEvent(iterator)).toMatchObject({
      type: "item.completed",
      snapshot: { item: { text: "Agent 1 已完成，等待 Agent 2" } },
    });
    transport.finish({ status: "succeeded" });
    await expect(session.execute(textTurn("follow-up"))).resolves.toMatchObject({
      ok: false,
      error: { code: "sessionBusy" },
    });

    transport.event({ type: "segment.started" });
    transport.delta("Agent 2 已完成", "continuation-2");
    expect(await nextEvent(iterator)).toMatchObject({ type: "item.started" });
    await nextEvent(iterator);
    transport.event({ type: "message.completed", messageId: "continuation-2" });
    expect(await nextEvent(iterator)).toMatchObject({
      type: "item.completed",
      snapshot: { item: { text: "Agent 2 已完成" } },
    });
    transport.finish({ status: "succeeded" });
    expect(await nextEvent(iterator)).toMatchObject({
      type: "turn.completed",
      outcome: { status: "succeeded" },
    });
    await session.close();
  });

  it("does not complete a held Turn when Root output arrives without a new Segment", async () => {
    const { adapter, transports } = fixture();
    const session = await openSession(adapter);
    const iterator = session.outputs[Symbol.asyncIterator]();

    await session.execute(textTurn("launch in background"));
    await nextEvent(iterator);
    await nextEvent(iterator);
    await nextEvent(iterator);
    const transport = transports[0];
    if (!transport) throw new Error("Fake Claude transport was not created");
    transport.event({
      type: "subagent.started",
      operation: "spawn",
      callId: "agent-1",
      description: "Inspect directory",
      background: true,
    });
    await nextEvent(iterator);
    transport.event({
      type: "subagent.completed",
      callId: "agent-1",
      isError: false,
      continuesInBackground: true,
      nativeSubagentId: "native-agent-1",
      resultSummary: "Async agent launched successfully",
    });
    await nextEvent(iterator);
    await nextEvent(iterator);
    transport.event({
      type: "subagent.settled",
      nativeSubagentId: "native-agent-1",
      callId: "agent-1",
      status: "completed",
    });
    await nextEvent(iterator);
    transport.delta("started", "root-1");
    await nextEvent(iterator);
    transport.event({ type: "message.completed", messageId: "root-1" });
    await nextEvent(iterator);
    transport.finish({ status: "succeeded" });
    await expect(session.execute(textTurn("follow-up"))).resolves.toMatchObject({
      ok: false,
      error: { code: "sessionBusy" },
    });

    transport.delta("Inspection complete", "continuation");
    expect(await nextEvent(iterator)).toMatchObject({ type: "item.started" });
    expect(await nextEvent(iterator)).toMatchObject({
      type: "item.updated",
      update: { type: "text.append", text: "Inspection complete" },
    });
    await new Promise((resolve) => {
      setTimeout(resolve, 80);
    });
    await expect(session.execute(textTurn("still-busy"))).resolves.toMatchObject({
      ok: false,
      error: { code: "sessionBusy" },
    });
    transport.event({ type: "message.completed", messageId: "continuation" });
    expect(await nextEvent(iterator)).toMatchObject({
      type: "item.completed",
      snapshot: { item: { type: "agentMessage", text: "Inspection complete" } },
    });
    transport.finish({ status: "succeeded" });
    expect(await nextEvent(iterator)).toMatchObject({
      type: "turn.completed",
      outcome: { status: "succeeded" },
    });
    await session.close();
  });

  it("completes after interleaved Root end_turn once background Subagents settle", async () => {
    const { adapter, transports } = fixture();
    const session = await openSession(adapter);
    const iterator = session.outputs[Symbol.asyncIterator]();

    await session.execute(textTurn("launch three agents in background"));
    await nextEvent(iterator);
    await nextEvent(iterator);
    await nextEvent(iterator);
    const transport = transports[0];
    if (!transport) throw new Error("Fake Claude transport was not created");
    for (const [index, nativeSubagentId] of [
      "a8b5bcd3a4bf6c508",
      "a47086db7e0c568b6",
      "a372e8a990c9aadf9",
    ].entries()) {
      const callId = `agent-${index + 1}`;
      transport.event({
        type: "subagent.started",
        operation: "spawn",
        callId,
        description: nativeSubagentId,
        background: true,
      });
      await nextEvent(iterator);
      transport.event({
        type: "subagent.completed",
        callId,
        isError: false,
        continuesInBackground: true,
        nativeSubagentId,
        resultSummary: "Async agent launched successfully",
      });
      await nextEvent(iterator);
      await nextEvent(iterator);
    }

    transport.delta("已并行启动 3 个子 agent", "root-1");
    await nextEvent(iterator);
    transport.event({ type: "message.completed", messageId: "root-1" });
    expect(await nextEvent(iterator)).toMatchObject({
      type: "item.completed",
      snapshot: { item: { text: "已并行启动 3 个子 agent" } },
    });
    transport.finish({ status: "succeeded" });
    await expect(session.execute(textTurn("follow-up"))).resolves.toMatchObject({
      ok: false,
      error: { code: "sessionBusy" },
    });

    transport.delta("等待三个子 agent 返回检查结果。", "root-2");
    expect(await nextEvent(iterator)).toMatchObject({
      type: "item.started",
      item: { type: "agentMessage", text: "" },
    });
    expect(await nextEvent(iterator)).toMatchObject({
      type: "item.updated",
      update: { type: "text.append", text: "等待三个子 agent 返回检查结果。" },
    });
    transport.event({ type: "message.completed", messageId: "root-2" });
    expect(await nextEvent(iterator)).toMatchObject({
      type: "item.completed",
      snapshot: { item: { text: "等待三个子 agent 返回检查结果。" } },
    });
    transport.finish({ status: "succeeded" });
    await expect(session.execute(textTurn("still-busy"))).resolves.toMatchObject({
      ok: false,
      error: { code: "sessionBusy" },
    });

    for (const nativeSubagentId of [
      "a8b5bcd3a4bf6c508",
      "a47086db7e0c568b6",
      "a372e8a990c9aadf9",
    ]) {
      transport.event({
        type: "subagent.settled",
        nativeSubagentId,
        status: "completed",
        resultSummary: `${nativeSubagentId} finished`,
      });
      expect(await nextEvent(iterator)).toMatchObject({
        type: "subagent.state.changed",
        nativeSubagentId,
        status: "completed",
      });
    }

    transport.delta("三份子 agent 已完成，结果一致。", "root-3");
    expect(await nextEvent(iterator)).toMatchObject({
      type: "item.started",
      item: { type: "agentMessage", text: "" },
    });
    expect(await nextEvent(iterator)).toMatchObject({
      type: "item.updated",
      update: { type: "text.append", text: "三份子 agent 已完成，结果一致。" },
    });
    transport.event({ type: "message.completed", messageId: "root-3" });
    expect(await nextEvent(iterator)).toMatchObject({
      type: "item.completed",
      snapshot: { item: { text: "三份子 agent 已完成，结果一致。" } },
    });
    await expect(session.execute(textTurn("after-items"))).resolves.toMatchObject({
      ok: false,
      error: { code: "sessionBusy" },
    });
    transport.finish({ status: "succeeded" });
    expect(await nextEvent(iterator)).toMatchObject({
      type: "turn.completed",
      outcome: { status: "succeeded" },
    });
    await session.close();
  });

  it("does not complete a user Turn while launched background Agents are unsettled", async () => {
    const { adapter, transports } = fixture();
    const session = await openSession(adapter);
    const iterator = session.outputs[Symbol.asyncIterator]();
    const agents = ["a0e467bb4be68bd08", "a22cd5f001d3795e3", "a5eb0835279350422"] as const;

    await session.execute(textTurn("launch three agents"));
    await nextEvent(iterator);
    await nextEvent(iterator);
    await nextEvent(iterator);
    const transport = transports[0];
    if (!transport) throw new Error("Fake Claude transport was not created");
    for (const [index, nativeSubagentId] of agents.entries()) {
      const callId = `agent-${index + 1}`;
      transport.event({
        type: "subagent.started",
        operation: "spawn",
        callId,
        description: nativeSubagentId,
        background: true,
      });
      await nextEvent(iterator);
      transport.event({
        type: "subagent.completed",
        callId,
        isError: false,
        continuesInBackground: true,
        nativeSubagentId,
        resultSummary: "Async agent launched successfully",
      });
      await nextEvent(iterator);
      await nextEvent(iterator);
    }
    transport.delta("已启动 3 个子 agent", "root-1");
    await nextEvent(iterator);
    transport.event({ type: "message.completed", messageId: "root-1" });
    expect(await nextEvent(iterator)).toMatchObject({
      type: "item.completed",
      snapshot: { item: { text: "已启动 3 个子 agent" } },
    });
    transport.finish({ status: "succeeded" });
    await expect(session.execute(textTurn("follow-up"))).resolves.toMatchObject({
      ok: false,
      error: { code: "sessionBusy" },
    });

    transport.event({
      type: "subagent.settled",
      nativeSubagentId: agents[0],
      status: "completed",
    });
    expect(await nextEvent(iterator)).toMatchObject({
      type: "subagent.state.changed",
      nativeSubagentId: agents[0],
      status: "completed",
    });
    transport.delta("第 1 个子 agent 已完成，另外 2 个仍在执行中。", "root-2");
    expect(await nextEvent(iterator)).toMatchObject({ type: "item.started" });
    expect(await nextEvent(iterator)).toMatchObject({
      type: "item.updated",
      update: { type: "text.append", text: "第 1 个子 agent 已完成，另外 2 个仍在执行中。" },
    });
    transport.event({ type: "message.completed", messageId: "root-2" });
    expect(await nextEvent(iterator)).toMatchObject({
      type: "item.completed",
      snapshot: { item: { text: "第 1 个子 agent 已完成，另外 2 个仍在执行中。" } },
    });
    transport.finish({ status: "succeeded" });
    await expect(session.execute(textTurn("still-busy"))).resolves.toMatchObject({
      ok: false,
      error: { code: "sessionBusy" },
    });

    for (const nativeSubagentId of agents.slice(1)) {
      transport.event({ type: "subagent.settled", nativeSubagentId, status: "completed" });
      expect(await nextEvent(iterator)).toMatchObject({
        type: "subagent.state.changed",
        nativeSubagentId,
        status: "completed",
      });
    }
    transport.delta("第 3 个子 agent 已完成。", "root-3");
    expect(await nextEvent(iterator)).toMatchObject({ type: "item.started" });
    expect(await nextEvent(iterator)).toMatchObject({ type: "item.updated" });
    transport.event({ type: "message.completed", messageId: "root-3" });
    expect(await nextEvent(iterator)).toMatchObject({
      type: "item.completed",
      snapshot: { item: { text: "第 3 个子 agent 已完成。" } },
    });
    await expect(session.execute(textTurn("after-items"))).resolves.toMatchObject({
      ok: false,
      error: { code: "sessionBusy" },
    });
    transport.finish({ status: "succeeded" });
    expect(await nextEvent(iterator)).toMatchObject({
      type: "turn.completed",
      outcome: { status: "succeeded" },
    });
    await session.close();
  });

  it("occupies a background spawn from Tool Use and settles it by callId", async () => {
    const { adapter, transports } = fixture();
    const session = await openSession(adapter);
    const iterator = session.outputs[Symbol.asyncIterator]();

    await session.execute(textTurn("launch without agent id"));
    await nextEvent(iterator);
    await nextEvent(iterator);
    await nextEvent(iterator);
    const transport = transports[0];
    if (!transport) throw new Error("Fake Claude transport was not created");
    transport.event({
      type: "subagent.started",
      operation: "spawn",
      callId: "call_without_id",
      description: "Inspect directory",
      background: true,
    });
    await nextEvent(iterator);
    transport.event({
      type: "subagent.completed",
      callId: "call_without_id",
      isError: false,
      continuesInBackground: true,
      resultSummary: "Async agent launched successfully",
    });
    await nextEvent(iterator);
    await nextEvent(iterator);
    transport.delta("started", "root-1");
    await nextEvent(iterator);
    transport.event({ type: "message.completed", messageId: "root-1" });
    await nextEvent(iterator);
    transport.finish({ status: "succeeded" });
    await expect(session.execute(textTurn("follow-up"))).resolves.toMatchObject({
      ok: false,
      error: { code: "sessionBusy" },
    });

    transport.event({
      type: "subagent.settled",
      nativeSubagentId: "late-agent-id",
      callId: "call_without_id",
      status: "completed",
      resultSummary: "Inspection complete",
    });
    expect(await nextEvent(iterator)).toMatchObject({
      type: "subagent.state.changed",
      nativeSubagentId: "late-agent-id",
      status: "completed",
    });
    transport.delta("done", "root-2");
    expect(await nextEvent(iterator)).toMatchObject({ type: "item.started" });
    expect(await nextEvent(iterator)).toMatchObject({
      type: "item.updated",
      update: { type: "text.append", text: "done" },
    });
    transport.event({ type: "message.completed", messageId: "root-2" });
    expect(await nextEvent(iterator)).toMatchObject({
      type: "item.completed",
      snapshot: { item: { text: "done" } },
    });
    transport.finish({ status: "succeeded" });
    expect(await nextEvent(iterator)).toMatchObject({
      type: "turn.completed",
      outcome: { status: "succeeded" },
    });
    await session.close();
  });

  it("holds the Root Turn for an Agent that Claude runs asynchronously without run_in_background", async () => {
    const { adapter, transports } = fixture();
    const session = await openSession(adapter);
    const iterator = session.outputs[Symbol.asyncIterator]();

    await session.execute(textTurn("launch default async agent"));
    await nextEvent(iterator);
    await nextEvent(iterator);
    await nextEvent(iterator);
    const transport = transports[0];
    if (!transport) throw new Error("Fake Claude transport was not created");
    transport.event({
      type: "subagent.started",
      operation: "spawn",
      callId: "call_default_async",
      description: "Explore",
      background: false,
    });
    await nextEvent(iterator);
    transport.event({
      type: "subagent.completed",
      callId: "call_default_async",
      isError: false,
      continuesInBackground: true,
      nativeSubagentId: "native-default-async",
      resultSummary: "Async agent launched successfully",
    });
    await nextEvent(iterator);
    await nextEvent(iterator);
    transport.delta("started", "root-1");
    await nextEvent(iterator);
    transport.event({ type: "message.completed", messageId: "root-1", checkpointId: "root-1" });
    await nextEvent(iterator);
    transport.finish({ status: "succeeded" });
    await expect(session.execute(textTurn("follow-up"))).resolves.toMatchObject({
      ok: false,
      error: { code: "sessionBusy" },
    });

    transport.event({
      type: "subagent.settled",
      nativeSubagentId: "native-default-async",
      callId: "call_default_async",
      status: "completed",
    });
    expect(await nextEvent(iterator)).toMatchObject({
      type: "subagent.state.changed",
      nativeSubagentId: "native-default-async",
      status: "completed",
    });
    transport.delta("report", "root-2");
    expect(await nextEvent(iterator)).toMatchObject({ type: "item.started" });
    expect(await nextEvent(iterator)).toMatchObject({ type: "item.updated" });
    transport.event({ type: "message.completed", messageId: "root-2", checkpointId: "root-2" });
    expect(await nextEvent(iterator)).toMatchObject({ type: "item.completed" });
    transport.finish({ status: "succeeded" });
    // The continuation stays on the requested Turn, so its Fork Checkpoint is the report.
    expect(await nextEvent(iterator)).toMatchObject({
      type: "turn.completed",
      outcome: { status: "succeeded", checkpoint: { checkpointId: "root-2" } },
    });
    await session.close();
  });

  it("emits a reliable File Change immediately after a successful Edit", async () => {
    const { adapter, transports } = fixture();
    const session = await openSession(adapter);
    const iterator = session.outputs[Symbol.asyncIterator]();

    await session.execute(textTurn("edit"));
    await nextEvent(iterator);
    await nextEvent(iterator);
    await nextEvent(iterator);
    const transport = transports[0];
    if (!transport) throw new Error("Fake Claude transport was not created");

    transport.event({
      type: "tool.started",
      callId: "edit-1",
      toolName: "Edit",
      arguments: { file_path: "/synthetic/sample.txt" },
    });
    expect(await nextEvent(iterator)).toMatchObject({
      type: "item.started",
      item: { type: "toolExecution", toolName: "Edit" },
    });
    transport.event({
      type: "tool.completed",
      callId: "edit-1",
      toolName: "Edit",
      outputText: "edited",
      isError: false,
      fileChange: {
        path: "/synthetic/sample.txt",
        kind: "update",
        hunks: [
          {
            oldStart: 1,
            oldLines: 1,
            newStart: 1,
            newLines: 1,
            lines: ["-old", "+new"],
          },
        ],
      },
    });
    expect(await nextEvent(iterator)).toMatchObject({
      type: "item.completed",
      snapshot: { item: { type: "toolExecution", toolName: "Edit" } },
    });
    expect(await nextEvent(iterator)).toMatchObject({
      type: "item.started",
      item: {
        type: "fileChange",
        changes: [
          {
            path: "sample.txt",
            kind: "update",
            unifiedDiff: "--- a/sample.txt\n+++ b/sample.txt\n@@ -1,1 +1,1 @@\n-old\n+new\n",
          },
        ],
      },
    });
    expect(await nextEvent(iterator)).toMatchObject({
      type: "item.completed",
      snapshot: { item: { type: "fileChange" }, outcome: { status: "succeeded" } },
    });

    transport.finish({ status: "succeeded" });
    expect(await nextEvent(iterator)).toMatchObject({
      type: "item.completed",
      snapshot: { item: { type: "agentMessage", text: "" } },
    });
    expect(await nextEvent(iterator)).toMatchObject({
      type: "turn.completed",
      outcome: { status: "succeeded" },
    });
    await session.close();
  });

  it("keeps successful Edit without native patch evidence Tool-only", async () => {
    const { adapter, transports } = fixture();
    const session = await openSession(adapter);
    const iterator = session.outputs[Symbol.asyncIterator]();

    await session.execute(textTurn("edit-no-patch"));
    await nextEvent(iterator);
    await nextEvent(iterator);
    await nextEvent(iterator);
    const transport = transports[0];
    if (!transport) throw new Error("Fake Claude transport was not created");
    transport.event({
      type: "tool.started",
      callId: "edit-1",
      toolName: "Edit",
      arguments: { file_path: "sample.txt" },
    });
    await nextEvent(iterator);
    transport.event({
      type: "tool.completed",
      callId: "edit-1",
      toolName: "Edit",
      isError: false,
    });
    expect(await nextEvent(iterator)).toMatchObject({
      type: "item.completed",
      snapshot: { item: { type: "toolExecution" } },
    });
    transport.finish({ status: "succeeded" });
    expect(await nextEvent(iterator)).toMatchObject({
      type: "item.completed",
      snapshot: { item: { type: "agentMessage" } },
    });
    expect(await nextEvent(iterator)).toMatchObject({ type: "turn.completed" });
    await session.close();
  });

  it("closes active Tools before cancellation and continues on the same Session", async () => {
    const { adapter, transports } = fixture();
    const session = await openSession(adapter);
    const iterator = session.outputs[Symbol.asyncIterator]();

    await session.execute(textTurn("cancel-tool"));
    await nextEvent(iterator);
    await nextEvent(iterator);
    await nextEvent(iterator);
    const transport = transports[0];
    if (!transport) throw new Error("Fake Claude transport was not created");
    transport.event({
      type: "tool.started",
      callId: "bash-1",
      toolName: "Bash",
      arguments: { command: "sleep 10" },
    });
    await nextEvent(iterator);
    await expect(
      session.execute({ type: "turn.cancel", turnId: hostTurnIdSchema.parse("cancel-tool") }),
    ).resolves.toEqual({ ok: true, value: { cancellationRequested: true } });
    transport.finish({ status: "cancelled", reason: "aborted_tools" });
    expect(await nextEvent(iterator)).toMatchObject({
      type: "item.completed",
      snapshot: {
        item: { type: "commandExecution" },
        outcome: { status: "cancelled" },
      },
    });
    expect(await nextEvent(iterator)).toMatchObject({
      type: "item.completed",
      snapshot: { item: { type: "agentMessage" }, outcome: { status: "cancelled" } },
    });
    expect(await nextEvent(iterator)).toMatchObject({
      type: "turn.completed",
      outcome: { status: "cancelled" },
    });

    await expect(session.execute(textTurn("after-cancel-tool"))).resolves.toMatchObject({
      ok: true,
    });
    await nextEvent(iterator);
    await nextEvent(iterator);
    transport.delta("continued");
    await nextEvent(iterator);
    transport.finish({ status: "succeeded" });
    await nextEvent(iterator);
    expect(await nextEvent(iterator)).toMatchObject({
      type: "turn.completed",
      outcome: { status: "succeeded" },
    });
    expect(transports).toHaveLength(1);
    await session.close();
  });

  it("fails a successful native result that leaves a Tool unresolved", async () => {
    const { adapter, transports } = fixture();
    const session = await openSession(adapter);
    const iterator = session.outputs[Symbol.asyncIterator]();

    await session.execute(textTurn("unresolved-tool"));
    await nextEvent(iterator);
    await nextEvent(iterator);
    await nextEvent(iterator);
    const transport = transports[0];
    if (!transport) throw new Error("Fake Claude transport was not created");
    transport.event({
      type: "tool.started",
      callId: "read-1",
      toolName: "Read",
      arguments: {},
    });
    await nextEvent(iterator);
    transport.finish({ status: "succeeded" });
    expect(await nextEvent(iterator)).toMatchObject({
      type: "item.completed",
      snapshot: { item: { type: "toolExecution" }, outcome: { status: "failed" } },
    });
    expect(await nextEvent(iterator)).toMatchObject({
      type: "item.completed",
      snapshot: { item: { type: "agentMessage" }, outcome: { status: "failed" } },
    });
    expect(await nextEvent(iterator)).toMatchObject({
      type: "turn.completed",
      outcome: { status: "failed", error: { code: "protocolError" } },
    });
    await session.close();
  });

  it("applies a create-time Model lazily and publishes the exact native ID before the Turn", async () => {
    const { adapter, dependencies, transports } = fixture();
    const id = " provider/模型 [1m] & (test) ";
    const selected = encodeClaudeModelRef(id);
    const thinkingOptionId = harnessThinkingOptionIdSchema.parse("max");
    const opened = await adapter.open({
      kind: "create",
      cwd: "/synthetic",
      model: selected,
      thinkingOptionId,
    });
    if (!opened.ok) throw new Error(opened.error.message);
    const session = opened.value;
    expect(dependencies.createTransport).not.toHaveBeenCalled();
    const iterator = session.outputs[Symbol.asyncIterator]();

    await expect(session.execute(textTurn("selected-first"))).resolves.toMatchObject({ ok: true });
    expect(dependencies.createTransport).toHaveBeenCalledWith(
      expect.objectContaining({
        model: id,
        openMode: "create",
        thinkingOptionId: "max",
      }),
    );
    expect(await nextEvent(iterator)).toMatchObject({
      type: "session.state.changed",
      state: {
        effectiveModel: selected,
        effectiveThinkingOptionId: "max",
      },
    });
    expect((await nextEvent(iterator)).type).toBe("turn.started");
    expect((await nextEvent(iterator)).type).toBe("item.started");
    transports[0]?.finish({ status: "succeeded" });
    await nextEvent(iterator);
    await nextEvent(iterator);
    await session.close();
  });

  it("selects an Idle alias and restores default without Model readback", async () => {
    const { adapter, transports } = fixture();
    const session = await openSession(adapter);
    const iterator = session.outputs[Symbol.asyncIterator]();
    await session.execute(textTurn("initialize-selection"));
    await nextEvent(iterator);
    await nextEvent(iterator);
    await nextEvent(iterator);
    const transport = transports[0];
    if (!transport) throw new Error("Fake Claude transport was not created");
    transport.finish({ status: "succeeded" });
    await nextEvent(iterator);
    await nextEvent(iterator);

    const contextReadsBeforeSelection = transport.getContextUsage.mock.calls.length;
    const alias = encodeClaudeModelRef("sonnet");
    const selectingAlias = session.execute({ type: "model.select", model: alias });
    const aliasState = await nextEvent(iterator);
    expect(aliasState).toMatchObject({
      type: "session.state.changed",
      state: { effectiveModel: alias },
    });
    expect(aliasState).not.toHaveProperty("state.resolvedModelLabel");
    await expect(selectingAlias).resolves.toEqual({ ok: true, value: { completed: true } });
    expect(transport.setModel).toHaveBeenLastCalledWith("sonnet", "auto");

    const resetting = session.execute({ type: "model.select", model: CLAUDE_DEFAULT_MODEL_REF });
    const defaultState = await nextEvent(iterator);
    expect(defaultState).toMatchObject({
      type: "session.state.changed",
      state: { effectiveModel: CLAUDE_DEFAULT_MODEL_REF },
    });
    expect(defaultState).not.toHaveProperty("state.resolvedModelLabel");
    await expect(resetting).resolves.toEqual({ ok: true, value: { completed: true } });
    expect(transport.setModel).toHaveBeenLastCalledWith(undefined, "auto");
    expect(transport.getContextUsage).toHaveBeenCalledTimes(contextReadsBeforeSelection);
    await session.close();
  });

  it("resumes a stored Fable alias using the latest catalog Model and its Thinking options", async () => {
    const { adapter, dependencies, transports } = fixture();
    const cwd = "/synthetic";
    const currentId = "claude-fable-5-2";
    dependencies.createInspector = () => ({
      close: async () => undefined,
      inspect: async () => ({
        canSelectModel: true,
        canSelectPermissionMode: true,
        models: [
          {
            value: "claude-fable-5",
            displayName: "Fable 5",
            supportedEffortLevels: ["low", "medium", "high"],
            supportsThinkingOff: false,
          },
          {
            value: "claude-fable-5-1",
            displayName: "Fable 5.1",
            supportedEffortLevels: ["low", "medium", "high", "xhigh"],
            supportsThinkingOff: false,
          },
          {
            value: currentId,
            displayName: "Fable 5.2",
            supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"],
            supportsThinkingOff: false,
          },
        ],
      }),
    });
    const inspection = await adapter.inspect({ cwd });
    if (inspection.status !== "ready" || !inspection.catalog) throw new Error("Missing catalog");
    const model = adapter.normalizeStoredModelRef(
      encodeClaudeModelRef("claude-model-v1.ZmFibGU"), // Base64url of the saved native ID `fable`.
      inspection.catalog,
    );
    if (model?.id !== currentId) throw new Error("Stored Fable alias did not resolve");

    const opened = await adapter.open({
      kind: "resume",
      cwd,
      model,
      nativeRef: nativeSessionRefSchema.parse({
        harnessId: "claude-code",
        nativeSessionId: "restored-fable-session",
        formatVersion: 1,
      }),
    });
    if (!opened.ok) throw new Error(opened.error.message);
    const session = opened.value;
    const events = session.outputs[Symbol.asyncIterator]();
    await expect(
      session.execute({
        type: "thinking.select",
        thinkingOptionId: harnessThinkingOptionIdSchema.parse("max"),
      }),
    ).resolves.toMatchObject({ ok: true });
    const optionIds = ["auto", "low", "medium", "high", "xhigh", "max", "ultracode"];
    await expect(nextEvent(events)).resolves.toMatchObject({
      type: "session.state.changed",
      state: {
        effectiveModel: model,
        effectiveThinkingOptionId: "max",
        availableThinkingOptions: optionIds.map((id) => ({ id })),
      },
    });
    await expect(session.execute(textTurn("restored-fable"))).resolves.toMatchObject({ ok: true });
    expect(dependencies.createTransport).toHaveBeenCalledWith(
      expect.objectContaining({ openMode: "resume", model: currentId, thinkingOptionId: "max" }),
    );
    expect(transports[0]?.turns.map(({ text }) => text)).toEqual(["restored-fable"]);
    transports[0]?.finish({ status: "succeeded" });
    await session.close();
  });

  it("fits Thinking to the selected Model's catalog options", async () => {
    const { adapter, dependencies, transports } = fixture();
    await adapter.inspect({ cwd: "/synthetic" });
    const sonnet = encodeClaudeModelRef("sonnet");
    const xhigh = harnessThinkingOptionIdSchema.parse("xhigh");

    // A requested effort the Model does not list never reaches Claude Code.
    const opened = await adapter.open({
      kind: "create",
      cwd: "/synthetic",
      model: sonnet,
      thinkingOptionId: xhigh,
    });
    if (!opened.ok) throw new Error(opened.error.message);
    const session = opened.value;
    const iterator = session.outputs[Symbol.asyncIterator]();
    await expect(
      session.execute({ type: "thinking.select", thinkingOptionId: xhigh }),
    ).resolves.toMatchObject({ ok: false, error: { code: "invalidRequest" } });
    await session.execute(textTurn("fitted"));
    expect(dependencies.createTransport).toHaveBeenLastCalledWith(
      expect.objectContaining({ model: "sonnet", thinkingOptionId: "high" }),
    );
    const transport = transports[0];
    if (!transport) throw new Error("Fake Claude transport was not created");
    transport.finish({ status: "succeeded" });

    await expect(
      session.execute({ type: "model.select", model: CLAUDE_DEFAULT_MODEL_REF }),
    ).resolves.toMatchObject({ ok: true });
    await expect(
      session.execute({ type: "thinking.select", thinkingOptionId: xhigh }),
    ).resolves.toMatchObject({ ok: true });
    expect(transport.setThinkingOption).toHaveBeenLastCalledWith("xhigh");

    await expect(session.execute({ type: "model.select", model: sonnet })).resolves.toMatchObject({
      ok: true,
    });
    expect(transport.setModel).toHaveBeenLastCalledWith("sonnet", "high");
    const nextState = async (matches: (state: HarnessSessionState) => boolean) => {
      for (;;) {
        const event = await nextEvent(iterator);
        if (event.type === "session.state.changed" && matches(event.state)) return event.state;
      }
    };
    await nextState(({ effectiveThinkingOptionId }) => effectiveThinkingOptionId === "xhigh");
    await expect(
      nextState(({ effectiveModel }) => effectiveModel?.id === sonnet.id),
    ).resolves.toMatchObject({
      effectiveThinkingOptionId: "high",
      availableThinkingOptions: [{ id: "off" }, { id: "auto" }, { id: "low" }, { id: "high" }],
    });
    await session.close();
  });

  it("fits Thinking to the catalog of the Session's own folder", async () => {
    const { adapter, dependencies } = fixture();
    const createInspector = dependencies.createInspector;
    dependencies.createInspector = (input) => {
      const inspector = createInspector(input);
      if (input.cwd !== path.resolve("/other")) return inspector;
      return {
        ...inspector,
        inspect: async () => ({
          ...(await inspector.inspect()),
          models: [{ value: "sonnet", displayName: "Sonnet", supportedEffortLevels: ["xhigh"] }],
        }),
      };
    };
    const sonnet = encodeClaudeModelRef("sonnet");
    const xhigh = harnessThinkingOptionIdSchema.parse("xhigh");
    const openIn = async (cwd: string) => {
      const opened = await adapter.open({
        kind: "create",
        cwd,
        model: sonnet,
        thinkingOptionId: xhigh,
      });
      if (!opened.ok) throw new Error(opened.error.message);
      return opened.value;
    };

    await adapter.inspect({ cwd: "/synthetic" });
    await adapter.inspect({ cwd: "/other" });
    await adapter.inspect();
    const synthetic = await openIn("/synthetic");
    const other = await openIn("/other");
    await synthetic.execute(textTurn("synthetic"));
    await other.execute(textTurn("other"));
    expect(vi.mocked(dependencies.createTransport).mock.calls.map(([input]) => input)).toEqual([
      expect.objectContaining({ cwd: path.resolve("/synthetic"), thinkingOptionId: "high" }),
      expect.objectContaining({ cwd: path.resolve("/other"), thinkingOptionId: "xhigh" }),
    ]);
    await synthetic.close();
    await other.close();
  });

  it("refits Thinking when the catalog arrives after the Session opened", async () => {
    const { adapter, dependencies } = fixture();
    const opened = await adapter.open({
      kind: "create",
      cwd: "/synthetic",
      model: encodeClaudeModelRef("sonnet"),
      thinkingOptionId: harnessThinkingOptionIdSchema.parse("xhigh"),
    });
    if (!opened.ok) throw new Error(opened.error.message);
    const session = opened.value;

    await adapter.inspect({ cwd: "/synthetic" });
    // The stored choice now matches what is shown, so a later Model switch starts from it.
    await expect(
      session.execute({ type: "model.select", model: CLAUDE_DEFAULT_MODEL_REF }),
    ).resolves.toMatchObject({ ok: true });
    await session.execute(textTurn("refitted"));
    expect(dependencies.createTransport).toHaveBeenLastCalledWith(
      expect.objectContaining({ thinkingOptionId: "high" }),
    );
    await session.close();
  });

  it("publishes catalog Thinking options even when the selected option stays valid", async () => {
    const { adapter, dependencies } = fixture();
    dependencies.createInspector = () => ({
      close: async () => undefined,
      inspect: async () => ({
        canSelectModel: true,
        canSelectPermissionMode: true,
        models: [
          {
            value: "default",
            displayName: "Default",
            supportsThinkingOff: false,
            supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"],
          },
        ],
      }),
    });
    const session = await openSession(adapter);
    const iterator = session.outputs[Symbol.asyncIterator]();
    await session.execute({
      type: "thinking.select",
      thinkingOptionId: harnessThinkingOptionIdSchema.parse("high"),
    });
    await expect(nextEvent(iterator)).resolves.toMatchObject({
      type: "session.state.changed",
      state: {
        effectiveThinkingOptionId: "high",
        availableThinkingOptions: expect.arrayContaining([expect.objectContaining({ id: "off" })]),
      },
    });

    await adapter.inspect({ cwd: "/synthetic" });
    await session.close(); // A missing update fails immediately instead of waiting for a timeout.
    const optionIds = ["auto", "low", "medium", "high", "xhigh", "max", "ultracode"];
    await expect(nextEvent(iterator)).resolves.toMatchObject({
      type: "session.state.changed",
      state: {
        effectiveThinkingOptionId: "high",
        availableThinkingOptions: optionIds.map((id) => ({ id })),
      },
    });
  });

  it("dynamically switches Thinking on an Idle Query", async () => {
    const { adapter, transports } = fixture();
    const session = await openSession(adapter);
    const iterator = session.outputs[Symbol.asyncIterator]();
    await session.execute(textTurn("initialize-thinking"));
    await nextEvent(iterator);
    await nextEvent(iterator);
    await nextEvent(iterator);
    const transport = transports[0];
    if (!transport) throw new Error("Fake Claude transport was not created");
    transport.finish({ status: "succeeded" });
    await nextEvent(iterator);
    await nextEvent(iterator);

    await expect(
      session.execute({
        type: "thinking.select",
        thinkingOptionId: harnessThinkingOptionIdSchema.parse("high"),
      }),
    ).resolves.toEqual({ ok: true, value: { completed: true } });
    await expect(nextEvent(iterator)).resolves.toMatchObject({
      type: "session.state.changed",
      state: { effectiveThinkingOptionId: "high" },
    });
    expect(transport.setThinkingOption).toHaveBeenCalledWith("high");
    await session.close();
  });

  it("uses bypass permissions for unattended delegation sessions", async () => {
    const { adapter, dependencies } = fixture();
    const opened = await adapter.open({
      kind: "create",
      cwd: "/synthetic",
      executionPolicy: "unattended-full-access",
    });
    if (!opened.ok) throw new Error(opened.error.message);

    await opened.value.execute(textTurn("unattended"));
    expect(dependencies.createTransport).toHaveBeenCalledWith(
      expect.objectContaining({
        permissionMode: "bypassPermissions",
        allowDangerouslySkipPermissions: true,
      }),
    );
    await opened.value.close();
  });

  it("falls back to auto Permission Mode for unattended sessions when bypass is unavailable", async () => {
    const { adapter, dependencies, transports } = fixture(
      {},
      { bypassPermissionsAvailable: false },
    );
    const opened = await adapter.open({
      kind: "create",
      cwd: "/synthetic",
      executionPolicy: "unattended-full-access",
    });
    if (!opened.ok) throw new Error(opened.error.message);

    await opened.value.execute(textTurn("unattended-without-bypass"));
    expect(dependencies.createTransport).toHaveBeenCalledWith(
      expect.objectContaining({
        permissionMode: "auto",
        allowDangerouslySkipPermissions: false,
      }),
    );
    transports[0]?.finish({ status: "succeeded" });
    await opened.value.close();
  });

  it("defers cold Permission Mode selection and dynamically switches a started Query", async () => {
    const { adapter, dependencies, transports } = fixture();
    const plan = harnessPermissionModeIdSchema.parse("plan");
    const opened = await adapter.open({
      kind: "create",
      cwd: "/synthetic",
      permissionModeId: plan,
    });
    if (!opened.ok) throw new Error(opened.error.message);
    const session = opened.value;
    const iterator = session.outputs[Symbol.asyncIterator]();
    const auto = harnessPermissionModeIdSchema.parse("auto");

    await expect(
      session.execute({ type: "permissionMode.select", permissionModeId: auto }),
    ).resolves.toEqual({ ok: true, value: { completed: true } });
    await expect(nextEvent(iterator)).resolves.toMatchObject({
      type: "session.state.changed",
      state: { effectivePermissionModeId: "auto" },
    });
    expect(dependencies.createTransport).not.toHaveBeenCalled();

    await session.execute(textTurn("permission-start"));
    expect(dependencies.createTransport).toHaveBeenCalledWith(
      expect.objectContaining({ permissionMode: "auto" }),
    );
    expect(transports[0]?.setPermissionMode).not.toHaveBeenCalled();
    await nextEvent(iterator);
    await nextEvent(iterator);
    await nextEvent(iterator);
    transports[0]?.finish({ status: "succeeded" });
    await nextEvent(iterator);
    await nextEvent(iterator);

    transports[0]?.changePermissionMode("acceptEdits");
    await expect(nextEvent(iterator)).resolves.toMatchObject({
      type: "session.state.changed",
      state: { effectivePermissionModeId: "acceptEdits" },
    });

    transports[0]?.setPermissionMode.mockRejectedValueOnce(new Error("policy rejected"));
    await expect(
      session.execute({
        type: "permissionMode.select",
        permissionModeId: harnessPermissionModeIdSchema.parse("bypassPermissions"),
      }),
    ).resolves.toMatchObject({ ok: false, error: { code: "nativeFailure" } });
    expect(transports[0]?.permissionMode).toBe("acceptEdits");
    transports[0]?.setPermissionMode.mockRejectedValueOnce(
      new Error("Cannot set permission mode to auto: auto mode unavailable for this model"),
    );
    await expect(
      session.execute({ type: "permissionMode.select", permissionModeId: auto }),
    ).resolves.toMatchObject({
      ok: false,
      error: {
        code: "nativeFailure",
        message: "Auto mode is unavailable for the current Claude Code Model",
      },
    });
    await expect(
      session.execute({
        type: "permissionMode.select",
        permissionModeId: harnessPermissionModeIdSchema.parse("dontAsk"),
      }),
    ).resolves.toMatchObject({ ok: false, error: { code: "invalidRequest" } });
    await session.close();
  });

  it("switches Permission Mode on the current Session while a Turn is active", async () => {
    const { adapter, transports } = fixture();
    const session = await openSession(adapter);
    await session.execute(textTurn("permission-active"));

    await expect(
      session.execute({
        type: "permissionMode.select",
        permissionModeId: harnessPermissionModeIdSchema.parse("auto"),
      }),
    ).resolves.toEqual({ ok: true, value: { completed: true } });
    expect(transports[0]?.setPermissionMode).toHaveBeenCalledWith("auto");
    transports[0]?.finish({ status: "succeeded" });
    await session.close();
  });

  it("passes the native bypass prerequisite from the Session environment", async () => {
    const available = fixture();
    const sandboxed = { IS_SANDBOX: "1" };
    const session = await openSession(available.adapter, sandboxed);
    await session.execute(textTurn("bypass-prerequisite"));
    expect(available.dependencies.bypassPermissionsAvailable).toHaveBeenCalledWith(
      expect.objectContaining(sandboxed),
    );
    expect(available.dependencies.createTransport).toHaveBeenCalledWith(
      expect.objectContaining({ allowDangerouslySkipPermissions: true }),
    );
    available.transports[0]?.finish({ status: "succeeded" });
    await session.close();

    const unavailable = fixture({}, { bypassPermissionsAvailable: false });
    const rootSession = await openSession(unavailable.adapter);
    await rootSession.execute(textTurn("root-prerequisite"));
    expect(unavailable.dependencies.createTransport).toHaveBeenCalledWith(
      expect.objectContaining({ allowDangerouslySkipPermissions: false }),
    );
    unavailable.transports[0]?.finish({ status: "succeeded" });
    await rootSession.close();
  });

  it("omits bypass permissions from the catalog when Claude Code cannot use it", async () => {
    const { adapter } = fixture({}, { bypassPermissionsAvailable: false });

    const inspection = await adapter.inspect({ cwd: "/synthetic" });
    expect(inspection).toMatchObject({
      status: "ready",
      permissionModes: {
        defaultModeId: "default",
        modes: [{ id: "plan" }, { id: "default" }, { id: "acceptEdits" }, { id: "auto" }],
      },
    });
  });

  it("rejects unavailable bypass permissions for create and live selection", async () => {
    const { adapter, dependencies, transports } = fixture(
      {},
      { bypassPermissionsAvailable: false },
    );
    const bypass = harnessPermissionModeIdSchema.parse("bypassPermissions");
    const unavailable = {
      ok: false,
      error: {
        code: "unsupported",
        message: expect.stringContaining("IS_SANDBOX=1"),
        retryable: false,
      },
    };

    await expect(
      adapter.open({ kind: "create", cwd: "/synthetic", permissionModeId: bypass }),
    ).resolves.toMatchObject(unavailable);
    expect(dependencies.createTransport).not.toHaveBeenCalled();

    const session = await openSession(adapter);
    await session.execute(textTurn("root-live-selection"));
    await expect(
      session.execute({ type: "permissionMode.select", permissionModeId: bypass }),
    ).resolves.toMatchObject(unavailable);
    expect(transports[0]?.setPermissionMode).not.toHaveBeenCalled();
    expect(transports[0]?.permissionMode).toBe("default");
    transports[0]?.finish({ status: "succeeded" });
    await session.close();
  });

  it("keeps a restored Thread usable when its saved bypass mode is unavailable", async () => {
    const { adapter, dependencies, transports } = fixture(
      {},
      { bypassPermissionsAvailable: false },
    );
    const opened = await adapter.open({
      kind: "resume",
      cwd: "/synthetic",
      nativeRef: nativeSessionRefSchema.parse({
        harnessId: "claude-code",
        nativeSessionId: "restored-bypass-session",
        formatVersion: 1,
      }),
    });
    if (!opened.ok) throw new Error(opened.error.message);
    const session = opened.value;
    const iterator = session.outputs[Symbol.asyncIterator]();

    // Host restores a saved Thread mode through a cold selection before the first Turn.
    await expect(
      session.execute({
        type: "permissionMode.select",
        permissionModeId: harnessPermissionModeIdSchema.parse("bypassPermissions"),
      }),
    ).resolves.toEqual({ ok: true, value: { completed: true } });
    await expect(nextEvent(iterator)).resolves.toMatchObject({
      type: "session.state.changed",
      state: { effectivePermissionModeId: "default" },
    });

    await session.execute(textTurn("restored-cold-selection"));
    expect(dependencies.createTransport).toHaveBeenCalledWith(
      expect.objectContaining({
        permissionMode: "default",
        allowDangerouslySkipPermissions: false,
      }),
    );
    transports[0]?.finish({ status: "succeeded" });
    await session.close();
  });

  it("restores an unavailable bypass Permission Mode as the native default", async () => {
    const { adapter, dependencies, transports } = fixture(
      {},
      { bypassPermissionsAvailable: false },
    );
    const opened = await adapter.open({
      kind: "resume",
      cwd: "/synthetic",
      nativeRef: nativeSessionRefSchema.parse({
        harnessId: "claude-code",
        nativeSessionId: "bypass-session",
        formatVersion: 1,
      }),
      permissionModeId: harnessPermissionModeIdSchema.parse("bypassPermissions"),
    });
    if (!opened.ok) throw new Error(opened.error.message);

    await opened.value.execute(textTurn("restored-bypass"));
    expect(dependencies.createTransport).toHaveBeenCalledWith(
      expect.objectContaining({
        openMode: "resume",
        permissionMode: "default",
        allowDangerouslySkipPermissions: false,
      }),
    );
    transports[0]?.finish({ status: "succeeded" });
    await opened.value.close();
  });

  it("explains native bypass permission rejections", async () => {
    const { adapter, transports } = fixture();
    const session = await openSession(adapter);
    await session.execute(textTurn("native-bypass-rejection"));
    const bypass = harnessPermissionModeIdSchema.parse("bypassPermissions");

    transports[0]?.setPermissionMode.mockRejectedValueOnce(
      new Error(
        "Cannot set permission mode to bypassPermissions because the session was not launched with --dangerously-skip-permissions",
      ),
    );
    await expect(
      session.execute({ type: "permissionMode.select", permissionModeId: bypass }),
    ).resolves.toMatchObject({
      ok: false,
      error: {
        code: "nativeFailure",
        message: expect.stringContaining("started this Session without bypass permissions"),
        retryable: false,
      },
    });

    transports[0]?.setPermissionMode.mockRejectedValueOnce(
      new Error(
        "Cannot set permission mode to bypassPermissions because it is disabled by settings or configuration",
      ),
    );
    await expect(
      session.execute({ type: "permissionMode.select", permissionModeId: bypass }),
    ).resolves.toMatchObject({
      ok: false,
      error: {
        code: "nativeFailure",
        message: expect.stringContaining("permissions.disableBypassPermissionsMode"),
        retryable: false,
      },
    });

    transports[0]?.setPermissionMode.mockRejectedValueOnce(new Error("connection closed"));
    await expect(
      session.execute({ type: "permissionMode.select", permissionModeId: bypass }),
    ).resolves.toMatchObject({
      ok: false,
      error: {
        code: "nativeFailure",
        message: "Claude Code rejected the Permission Mode selection: connection closed",
        retryable: true,
      },
    });
    expect(transports[0]?.permissionMode).toBe("default");
    transports[0]?.setPermissionMode.mockRejectedValueOnce(
      new Error("new policy refusal api_key=secret-value"),
    );
    await expect(
      session.execute({ type: "permissionMode.select", permissionModeId: bypass }),
    ).resolves.toMatchObject({
      ok: false,
      error: {
        message:
          "Claude Code rejected the Permission Mode selection: new policy refusal api_key=[redacted]",
      },
    });
    transports[0]?.finish({ status: "succeeded" });
    await session.close();
  });

  it("selects Model and Thinking during a Turn and preserves native Model rejection", async () => {
    const { adapter, transports } = fixture();
    const session = await openSession(adapter);
    const iterator = session.outputs[Symbol.asyncIterator]();
    await session.execute(textTurn("initialize-failure"));
    await nextEvent(iterator);
    await nextEvent(iterator);
    await nextEvent(iterator);
    const transport = transports[0];
    if (!transport) throw new Error("Fake Claude transport was not created");
    const alias = encodeClaudeModelRef("sonnet");
    await expect(session.execute({ type: "model.select", model: alias })).resolves.toMatchObject({
      ok: true,
    });
    expect(transport.setModel).toHaveBeenCalledWith("sonnet", "auto");
    expect(await nextEvent(iterator)).toMatchObject({
      type: "session.state.changed",
      state: { effectiveModel: alias },
    });
    await expect(
      session.execute({
        type: "thinking.select",
        thinkingOptionId: harnessThinkingOptionIdSchema.parse("high"),
      }),
    ).resolves.toMatchObject({ ok: true });
    expect(transport.setThinkingOption).toHaveBeenCalledWith("high");
    expect(await nextEvent(iterator)).toMatchObject({
      type: "session.state.changed",
      state: { effectiveThinkingOptionId: "high" },
    });
    transport.finish({ status: "succeeded" });
    await nextEvent(iterator);
    await nextEvent(iterator);

    transport.setModel.mockRejectedValueOnce(new Error("policy rejected"));
    await expect(session.execute({ type: "model.select", model: alias })).resolves.toMatchObject({
      ok: false,
      error: { code: "nativeFailure" },
    });

    const contextReadsBeforeSelection = transport.getContextUsage.mock.calls.length;
    await expect(session.execute({ type: "model.select", model: alias })).resolves.toEqual({
      ok: true,
      value: { completed: true },
    });
    await expect(nextEvent(iterator)).resolves.toMatchObject({
      type: "session.state.changed",
      state: { effectiveModel: alias },
    });
    expect(transport.getContextUsage).toHaveBeenCalledTimes(contextReadsBeforeSelection);
    await session.close();
  });

  it("does not query Context automatically at Assistant, Tool, or Turn boundaries", async () => {
    const { adapter, transports } = fixture();
    const session = await openSession(adapter);
    const iterator = session.outputs[Symbol.asyncIterator]();

    await session.execute(textTurn("passive-usage"));
    await nextEvent(iterator);
    await nextEvent(iterator);
    await nextEvent(iterator);
    const transport = transports[0];
    if (!transport) throw new Error("Fake Claude transport was not created");

    transport.event({
      type: "message.completed",
      messageId: "assistant-usage",
      lastRequestUsage: {
        requestId: "request-usage",
        model: "claude-sonnet-4-6",
        provider: "firstParty",
        inputTokens: 10,
        outputTokens: 5,
        cacheCreationInputTokens: 20,
        cacheReadInputTokens: 70,
      },
    });
    expect(await nextEvent(iterator)).toMatchObject({
      type: "session.usage.changed",
      usage: { cacheHitRatePercent: 70, inputTokens: 100, outputTokens: 5 },
    });

    transport.event({
      type: "tool.started",
      callId: "tool-1",
      toolName: "Read",
      arguments: {},
    });
    await nextEvent(iterator);
    transport.event({
      type: "tool.completed",
      callId: "tool-1",
      toolName: "Read",
      isError: false,
    });
    await nextEvent(iterator);
    transport.finish({ status: "succeeded" });
    for (;;) {
      if ((await nextEvent(iterator)).type === "turn.completed") break;
    }
    expect(transport.getContextUsage).not.toHaveBeenCalled();
    await session.close();
  });

  it("deduplicates completed requests and calibrates estimates with Result totals", async () => {
    const { adapter, transports } = fixture();
    const session = await openSession(adapter);
    const iterator = session.outputs[Symbol.asyncIterator]();

    await session.execute(textTurn("usage-result"));
    await nextEvent(iterator);
    await nextEvent(iterator);
    await nextEvent(iterator);
    const transport = transports[0];
    if (!transport) throw new Error("Fake Claude transport was not created");
    const request = {
      requestId: "request-1",
      model: "claude-sonnet-4-6",
      provider: "firstParty",
      inputTokens: 10,
      outputTokens: 5,
      cacheCreationInputTokens: 20,
      cacheReadInputTokens: 70,
    } as const;

    transport.event({
      type: "message.completed",
      messageId: "assistant-1",
      lastRequestUsage: request,
    });
    const estimate = await nextEvent(iterator);
    expect(estimate).toMatchObject({
      type: "session.usage.changed",
      usage: { inputTokens: 100, outputTokens: 5, cacheHitRatePercent: 70 },
    });
    transport.event({
      type: "message.completed",
      messageId: "assistant-1",
      lastRequestUsage: request,
    });
    await Promise.resolve();

    transport.event({
      type: "usage.result",
      totalCostUsd: 1.373,
      modelUsage: [
        { model: "claude-sonnet-4-6", inputTokens: 100, outputTokens: 40 },
        { model: "claude-haiku-4-5", inputTokens: 20, outputTokens: 5 },
      ],
      lastRequestUsage: {
        inputTokens: 10,
        outputTokens: 45,
        cacheCreationInputTokens: 0,
        cacheReadInputTokens: 990,
      },
    });
    expect(await nextEvent(iterator)).toEqual({
      type: "session.usage.changed",
      observedForTurnId: "usage-result",
      usage: {
        totalCostUsd: 1.373,
        inputTokens: 120,
        outputTokens: 45,
        cacheHitRatePercent: 99,
      },
    });
    transport.finish({ status: "succeeded" });
    for (;;) {
      if ((await nextEvent(iterator)).type === "turn.completed") break;
    }
    expect(transport.getContextUsage).not.toHaveBeenCalled();
    await session.close();
  });

  it.each([500_000, 1_000_000])(
    "uses the effective %i-token Session window instead of Result capacity",
    async (maxTokens) => {
      const { adapter, transports } = fixture();
      const session = await openSession(adapter);
      const iterator = session.outputs[Symbol.asyncIterator]();

      await session.execute(textTurn("result-context"));
      await nextEvent(iterator);
      await nextEvent(iterator);
      await nextEvent(iterator);
      const transport = transports[0];
      if (!transport) throw new Error("Fake Claude transport was not created");

      transport.event({
        type: "message.completed",
        messageId: "assistant-1",
        lastRequestUsage: {
          requestId: "request-1",
          model: "claude-sonnet-4-6",
          inputTokens: 10,
          outputTokens: 5,
          cacheCreationInputTokens: 20,
          cacheReadInputTokens: 70_000,
        },
      });
      const estimate = await nextEvent(iterator);
      expect(estimate).toMatchObject({ type: "session.usage.changed" });
      expect(estimate).not.toHaveProperty("usage.contextWindowTokens");
      transport.contextUsage = { usedTokens: 70_000, maxTokens, model: "claude-sonnet-4-6" };

      transport.event({
        type: "usage.result",
        modelUsage: [
          {
            model: "claude-haiku-4-5",
            inputTokens: 900_000,
            outputTokens: 1,
            promptTokens: 900_000,
            contextWindowTokens: 200_000,
          },
          {
            model: "claude-sonnet-4-6",
            inputTokens: 10,
            outputTokens: 5,
            promptTokens: 70_030,
            contextWindowTokens: 1_000_000,
          },
        ],
      });
      const resultUsage = await nextEvent(iterator);
      expect(resultUsage).toMatchObject({ type: "session.usage.changed" });
      expect(resultUsage).not.toHaveProperty("usage.contextWindowTokens");
      expect(await nextEvent(iterator)).toMatchObject({
        type: "session.usage.changed",
        usage: { contextUsedTokens: 70_030, contextWindowTokens: maxTokens },
      });
      expect(transport.getContextUsage).toHaveBeenCalledExactlyOnceWith("summary");

      // A full refresh is not skipped just because the summary succeeded.
      transport.contextUsage = { usedTokens: 80_000, maxTokens, model: "claude-sonnet-4-6" };
      await session.refreshUsage?.();
      expect(transport.getContextUsage).toHaveBeenLastCalledWith("full");
      expect(await nextEvent(iterator)).toMatchObject({
        usage: { contextUsedTokens: 80_000, contextWindowTokens: maxTokens },
      });
      transport.finish({ status: "succeeded" });
      for (;;) {
        if ((await nextEvent(iterator)).type === "turn.completed") break;
      }
      await session.close();
    },
  );

  it("does not publish Result capacity when a summary fails or block Turn completion", async () => {
    const { adapter, transports } = fixture();
    const session = await openSession(adapter);
    const iterator = session.outputs[Symbol.asyncIterator]();
    await session.execute(textTurn("context-summary-failure"));
    await nextEvent(iterator);
    await nextEvent(iterator);
    await nextEvent(iterator);
    const transport = transports[0];
    if (!transport) throw new Error("Fake Claude transport was not created");
    const pending = deferred<ClaudeTransportContextUsage | null>();
    transport.getContextUsage.mockImplementationOnce(() => pending.promise);
    transport.event({
      type: "message.completed",
      messageId: "assistant-1",
      lastRequestUsage: {
        inputTokens: 10,
        outputTokens: 5,
        cacheCreationInputTokens: 0,
        cacheReadInputTokens: 70_000,
      },
    });
    await nextEvent(iterator);
    transport.event({
      type: "usage.result",
      modelUsage: [
        {
          model: "claude-opus-4-6",
          inputTokens: 10,
          outputTokens: 5,
          contextWindowTokens: 1_000_000,
        },
      ],
    });
    transport.finish({ status: "succeeded" });
    for (;;) {
      const event = await nextEvent(iterator);
      expect(event).not.toHaveProperty("usage.contextWindowTokens");
      if (event.type === "turn.completed") break;
    }
    expect(transport.getContextUsage).toHaveBeenCalledExactlyOnceWith("summary");
    pending.resolve(null);
    // A failed summary does not cool down the explicit full refresh.
    transport.contextUsage = { usedTokens: 80_000, maxTokens: 500_000, model: "claude-opus-4-6" };
    await session.refreshUsage?.();
    expect(transport.getContextUsage).toHaveBeenLastCalledWith("full");
    expect(await nextEvent(iterator)).toMatchObject({
      usage: { contextUsedTokens: 80_000, contextWindowTokens: 500_000 },
    });
    await session.close();
  });

  it("queries native context summary mid-turn on a resumed Session and cools down summary failures without blocking full refresh", async () => {
    const { adapter, history, transports } = fixture();
    history.push({
      type: "assistant",
      request_id: "prior-req-1",
      uuid: "prior-assistant-1",
      session_id: "resumed-context-session",
      parent_tool_use_id: null,
      provider: "firstParty",
      message: {
        id: "prior-msg-1",
        model: "claude-opus-5-5",
        usage: {
          input_tokens: 1_000,
          output_tokens: 200,
          cache_creation_input_tokens: 0,
          cache_read_input_tokens: 80_000,
        },
      },
    });
    const opened = await adapter.open({
      kind: "resume",
      cwd: "/synthetic",
      nativeRef: nativeSessionRefSchema.parse({
        harnessId: "claude-code",
        nativeSessionId: "resumed-context-session",
        formatVersion: 1,
      }),
    });
    if (!opened.ok) throw new Error(opened.error.message);
    const session = opened.value;
    const iterator = session.outputs[Symbol.asyncIterator]();

    await session.execute(textTurn("resumed-mid-turn"));
    for (;;) {
      const event = await nextEvent(iterator);
      if (event.type === "item.started") break;
    }
    const transport = transports[0];
    if (!transport) throw new Error("Fake Claude transport was not created");
    transport.contextUsage = {
      usedTokens: 90_000,
      maxTokens: 1_000_000,
      model: "claude-opus-5-5",
    };

    // First live request on a resumed Session triggers lightweight summary lookup mid-turn.
    transport.event({
      type: "message.completed",
      messageId: "assistant-resumed-1",
      lastRequestUsage: {
        requestId: "resumed-req-1",
        model: "claude-opus-5-5",
        inputTokens: 100,
        outputTokens: 50,
        cacheCreationInputTokens: 900,
        cacheReadInputTokens: 119_000,
      },
    });
    const estimate = await nextEvent(iterator);
    expect(estimate).toMatchObject({ type: "session.usage.changed" });
    expect(estimate).not.toHaveProperty("usage.contextWindowTokens");
    expect(await nextEvent(iterator)).toMatchObject({
      type: "session.usage.changed",
      observedForTurnId: "resumed-mid-turn",
      usage: { contextUsedTokens: 120_000, contextWindowTokens: 1_000_000 },
    });
    expect(transport.getContextUsage).toHaveBeenCalledExactlyOnceWith("summary");

    // Subsequent live requests update contextUsedTokens locally without re-querying getContextUsage.
    transport.event({
      type: "message.completed",
      messageId: "assistant-resumed-2",
      lastRequestUsage: {
        requestId: "resumed-req-2",
        model: "claude-opus-5-5",
        inputTokens: 200,
        outputTokens: 80,
        cacheCreationInputTokens: 800,
        cacheReadInputTokens: 134_000,
      },
    });
    expect(await nextEvent(iterator)).toMatchObject({
      type: "session.usage.changed",
      observedForTurnId: "resumed-mid-turn",
      usage: { contextUsedTokens: 135_000, contextWindowTokens: 1_000_000 },
    });
    expect(transport.getContextUsage).toHaveBeenCalledTimes(1);

    transport.finish({ status: "succeeded" });
    for (;;) {
      if ((await nextEvent(iterator)).type === "turn.completed") break;
    }
    await session.close();

    // A failed mid-turn summary cools down repeated automatic summaries without blocking explicit refreshUsage().
    const failing = fixture();
    const failingOpened = await failing.adapter.open({
      kind: "resume",
      cwd: "/synthetic",
      nativeRef: nativeSessionRefSchema.parse({
        harnessId: "claude-code",
        nativeSessionId: "resumed-failing-summary",
        formatVersion: 1,
      }),
    });
    if (!failingOpened.ok) throw new Error(failingOpened.error.message);
    const failingSession = failingOpened.value;
    const failingIterator = failingSession.outputs[Symbol.asyncIterator]();
    await failingSession.execute(textTurn("resumed-summary-cooldown"));
    for (;;) {
      const event = await nextEvent(failingIterator);
      if (event.type === "item.started") break;
    }
    const failingTransport = failing.transports[0];
    if (!failingTransport) throw new Error("Fake Claude transport was not created");
    failingTransport.getContextUsage.mockResolvedValueOnce(null);

    failingTransport.event({
      type: "message.completed",
      messageId: "assistant-fail-1",
      lastRequestUsage: {
        requestId: "fail-req-1",
        inputTokens: 50,
        outputTokens: 10,
        cacheCreationInputTokens: 0,
        cacheReadInputTokens: 9_950,
      },
    });
    await nextEvent(failingIterator);
    await vi.waitFor(() => {
      expect(failingTransport.getContextUsage).toHaveBeenCalledExactlyOnceWith("summary");
    });

    // Second request within cooldown must not spam summary calls.
    failingTransport.event({
      type: "message.completed",
      messageId: "assistant-fail-2",
      lastRequestUsage: {
        requestId: "fail-req-2",
        inputTokens: 50,
        outputTokens: 10,
        cacheCreationInputTokens: 0,
        cacheReadInputTokens: 19_950,
      },
    });
    await nextEvent(failingIterator);
    await Promise.resolve();
    expect(failingTransport.getContextUsage).toHaveBeenCalledTimes(1);

    // Explicit full refresh still runs immediately despite summary failure cooldown.
    failingTransport.contextUsage = {
      usedTokens: 25_000,
      maxTokens: 200_000,
      model: "claude-opus-5-5",
    };
    await failingSession.refreshUsage?.();
    expect(failingTransport.getContextUsage).toHaveBeenLastCalledWith("full");
    expect(await nextEvent(failingIterator)).toMatchObject({
      usage: { contextUsedTokens: 25_000, contextWindowTokens: 200_000 },
    });

    failingTransport.finish({ status: "succeeded" });
    for (;;) {
      if ((await nextEvent(failingIterator)).type === "turn.completed") break;
    }

    // Starting a new Turn resets the summary failure cooldown immediately (<5s).
    const resetFixture = fixture();
    const resetOpened = await resetFixture.adapter.open({
      kind: "resume",
      cwd: "/synthetic",
      nativeRef: nativeSessionRefSchema.parse({
        harnessId: "claude-code",
        nativeSessionId: "resumed-summary-turn-reset",
        formatVersion: 1,
      }),
    });
    if (!resetOpened.ok) throw new Error(resetOpened.error.message);
    const resetSession = resetOpened.value;
    const resetIterator = resetSession.outputs[Symbol.asyncIterator]();
    await resetSession.execute(textTurn("resumed-turn-1"));
    for (;;) {
      const event = await nextEvent(resetIterator);
      if (event.type === "item.started") break;
    }
    const resetTransport = resetFixture.transports[0];
    if (!resetTransport) throw new Error("Fake Claude transport was not created");
    resetTransport.getContextUsage.mockResolvedValueOnce(null);
    resetTransport.event({
      type: "message.completed",
      messageId: "assistant-turn1",
      lastRequestUsage: {
        requestId: "turn1-req-1",
        inputTokens: 50,
        outputTokens: 10,
        cacheCreationInputTokens: 0,
        cacheReadInputTokens: 9_950,
      },
    });
    await nextEvent(resetIterator);
    await vi.waitFor(() => {
      expect(resetTransport.getContextUsage).toHaveBeenCalledTimes(1);
    });
    resetTransport.finish({ status: "succeeded" });
    for (;;) {
      if ((await nextEvent(resetIterator)).type === "turn.completed") break;
    }

    resetTransport.contextUsage = {
      usedTokens: 40_000,
      maxTokens: 1_000_000,
      model: "claude-opus-5-5",
    };
    await resetSession.execute(textTurn("resumed-turn-2"));
    for (;;) {
      const event = await nextEvent(resetIterator);
      if (event.type === "item.started") break;
    }
    resetTransport.event({
      type: "message.completed",
      messageId: "assistant-turn2",
      lastRequestUsage: {
        requestId: "turn2-req-1",
        inputTokens: 100,
        outputTokens: 20,
        cacheCreationInputTokens: 0,
        cacheReadInputTokens: 49_900,
      },
    });
    await nextEvent(resetIterator);
    expect(await nextEvent(resetIterator)).toMatchObject({
      type: "session.usage.changed",
      observedForTurnId: "resumed-turn-2",
      usage: { contextUsedTokens: 50_000, contextWindowTokens: 1_000_000 },
    });
    expect(resetTransport.getContextUsage).toHaveBeenCalledTimes(2);
    expect(resetTransport.getContextUsage).toHaveBeenLastCalledWith("summary");
    resetTransport.finish({ status: "succeeded" });
    for (;;) {
      if ((await nextEvent(resetIterator)).type === "turn.completed") break;
    }
    await resetSession.close();
    await failingSession.close();
  });

  it("keeps passive Usage isolated across concurrent Claude Sessions", async () => {
    const { adapter, transports } = fixture();
    const sessionA = await openSession(adapter);
    const iteratorA = sessionA.outputs[Symbol.asyncIterator]();
    await sessionA.execute(textTurn("session-a"));
    await nextEvent(iteratorA);
    await nextEvent(iteratorA);
    await nextEvent(iteratorA);

    const sessionB = await openSession(adapter);
    const iteratorB = sessionB.outputs[Symbol.asyncIterator]();
    await sessionB.execute(textTurn("session-b"));
    await nextEvent(iteratorB);
    await nextEvent(iteratorB);
    await nextEvent(iteratorB);
    const transportA = transports[0];
    const transportB = transports[1];
    if (!transportA || !transportB) throw new Error("Fake Claude transports were not created");

    transportA.event({
      type: "message.completed",
      messageId: "assistant-a",
      lastRequestUsage: {
        requestId: "shared-looking-id",
        inputTokens: 10,
        outputTokens: 1,
        cacheCreationInputTokens: 0,
        cacheReadInputTokens: 90,
      },
    });
    transportB.event({
      type: "message.completed",
      messageId: "assistant-b",
      lastRequestUsage: {
        requestId: "shared-looking-id",
        inputTokens: 80,
        outputTokens: 7,
        cacheCreationInputTokens: 0,
        cacheReadInputTokens: 20,
      },
    });
    expect(await nextEvent(iteratorA)).toMatchObject({
      usage: { inputTokens: 100, outputTokens: 1, cacheHitRatePercent: 90 },
    });
    expect(await nextEvent(iteratorB)).toMatchObject({
      usage: { inputTokens: 100, outputTokens: 7, cacheHitRatePercent: 20 },
    });

    transportA.finish({ status: "succeeded" });
    transportB.finish({ status: "succeeded" });
    for (;;) if ((await nextEvent(iteratorA)).type === "turn.completed") break;
    for (;;) if ((await nextEvent(iteratorB)).type === "turn.completed") break;
    await sessionA.close();
    await sessionB.close();
  });

  it("refreshes exact Context on demand, stops after success, and reuses the TTL", async () => {
    const { adapter, transports } = fixture();
    const session = await openSession(adapter);
    const iterator = session.outputs[Symbol.asyncIterator]();

    await session.execute(textTurn("exact-context"));
    await nextEvent(iterator);
    await nextEvent(iterator);
    await nextEvent(iterator);
    const transport = transports[0];
    if (!transport) throw new Error("Fake Claude transport was not created");
    transport.contextUsage = { usedTokens: 80, maxTokens: 200, model: "runtime-default" };

    await session.refreshUsage?.();
    expect(transport.getContextUsage).toHaveBeenCalledOnce();
    expect(await nextEvent(iterator)).toEqual({
      type: "session.usage.changed",
      observedForTurnId: "exact-context",
      usage: { contextUsedTokens: 80, contextWindowTokens: 200 },
    });
    await session.refreshUsage?.();
    expect(transport.getContextUsage).toHaveBeenCalledOnce();

    transport.finish({ status: "succeeded" });
    for (;;) {
      if ((await nextEvent(iterator)).type === "turn.completed") break;
    }
    await session.close();
  });

  it("keeps concurrent exact Context refreshes isolated between Sessions", async () => {
    const { adapter, transports } = fixture();
    const sessionA = await openSession(adapter);
    const iteratorA = sessionA.outputs[Symbol.asyncIterator]();
    await sessionA.execute(textTurn("context-a"));
    await nextEvent(iteratorA);
    await nextEvent(iteratorA);
    await nextEvent(iteratorA);
    const sessionB = await openSession(adapter);
    const iteratorB = sessionB.outputs[Symbol.asyncIterator]();
    await sessionB.execute(textTurn("context-b"));
    await nextEvent(iteratorB);
    await nextEvent(iteratorB);
    await nextEvent(iteratorB);
    const transportA = transports[0];
    const transportB = transports[1];
    if (!transportA || !transportB) throw new Error("Fake Claude transports were not created");
    transportA.contextUsage = { usedTokens: 30, maxTokens: 100, model: "a" };
    transportB.contextUsage = { usedTokens: 90, maxTokens: 200, model: "b" };

    await Promise.all([sessionA.refreshUsage?.(), sessionB.refreshUsage?.()]);
    expect(transportA.getContextUsage).toHaveBeenCalledOnce();
    expect(transportB.getContextUsage).toHaveBeenCalledOnce();
    expect(await nextEvent(iteratorA)).toMatchObject({
      usage: { contextUsedTokens: 30, contextWindowTokens: 100 },
    });
    expect(await nextEvent(iteratorB)).toMatchObject({
      usage: { contextUsedTokens: 90, contextWindowTokens: 200 },
    });

    transportA.finish({ status: "succeeded" });
    transportB.finish({ status: "succeeded" });
    for (;;) if ((await nextEvent(iteratorA)).type === "turn.completed") break;
    for (;;) if ((await nextEvent(iteratorB)).type === "turn.completed") break;
    await sessionA.close();
    await sessionB.close();
  });

  it("deduplicates concurrent exact Context reads and applies failure cooldown", async () => {
    vi.useFakeTimers();
    try {
      const { adapter, transports } = fixture();
      const session = await openSession(adapter);
      const iterator = session.outputs[Symbol.asyncIterator]();
      await session.execute(textTurn("exact-context-failure"));
      await nextEvent(iterator);
      await nextEvent(iterator);
      await nextEvent(iterator);
      const transport = transports[0];
      if (!transport) throw new Error("Fake Claude transport was not created");
      transport.getContextUsage.mockResolvedValue(null);

      const first = session.refreshUsage?.();
      const second = session.refreshUsage?.();
      await vi.advanceTimersByTimeAsync(3_000);
      await Promise.all([first, second]);
      expect(transport.getContextUsage).toHaveBeenCalledTimes(3);
      await session.refreshUsage?.();
      expect(transport.getContextUsage).toHaveBeenCalledTimes(3);

      transport.finish({ status: "succeeded" });
      for (;;) {
        if ((await nextEvent(iterator)).type === "turn.completed") break;
      }
      await session.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("discards exact Context that resolves after the Model generation changes", async () => {
    const { adapter, transports } = fixture();
    const session = await openSession(adapter);
    const iterator = session.outputs[Symbol.asyncIterator]();
    await session.execute(textTurn("stale-context"));
    await nextEvent(iterator);
    await nextEvent(iterator);
    await nextEvent(iterator);
    const transport = transports[0];
    if (!transport) throw new Error("Fake Claude transport was not created");
    transport.finish({ status: "succeeded" });
    await nextEvent(iterator);
    await nextEvent(iterator);

    const pending = deferred<ClaudeTransportContextUsage | null>();
    transport.getContextUsage.mockImplementationOnce(() => pending.promise);
    const refresh = session.refreshUsage?.();
    const alias = encodeClaudeModelRef("sonnet");
    await expect(session.execute({ type: "model.select", model: alias })).resolves.toEqual({
      ok: true,
      value: { completed: true },
    });
    await nextEvent(iterator);
    pending.resolve({ usedTokens: 10, maxTokens: 100, model: "old" });
    await refresh;
    expect(transport.getContextUsage).toHaveBeenCalledOnce();
    await session.close();
  });

  it("recovers request Usage from the transcript when the live Assistant Usage is sparse", async () => {
    vi.useFakeTimers();
    try {
      const { adapter, history, transports } = fixture();
      const session = await openSession(adapter);
      const iterator = session.outputs[Symbol.asyncIterator]();
      await session.execute(textTurn("transcript-cache-hit"));
      await nextEvent(iterator);
      await nextEvent(iterator);
      await nextEvent(iterator);
      const transport = transports[0];
      if (!transport) throw new Error("Fake Claude transport was not created");

      transport.event({ type: "message.completed", messageId: "native-request-1" });
      await vi.advanceTimersByTimeAsync(0);
      history.push({
        type: "assistant",
        request_id: "request-1",
        uuid: "assistant-checkpoint-1",
        session_id: "claude-id-1",
        parent_tool_use_id: null,
        provider: "firstParty",
        message: {
          id: "native-request-1",
          model: "claude-sonnet-4-6",
          role: "assistant",
          content: [{ type: "text", text: "working" }],
          usage: {
            input_tokens: 10,
            output_tokens: 2,
            cache_creation_input_tokens: 20,
            cache_read_input_tokens: 70,
          },
        },
      });
      await vi.advanceTimersByTimeAsync(100);
      expect(await nextEvent(iterator)).toMatchObject({
        type: "session.usage.changed",
        usage: { cacheHitRatePercent: 70, inputTokens: 100, outputTokens: 2 },
      });
      transport.finish({ status: "succeeded" });
      for (;;) {
        if ((await nextEvent(iterator)).type === "turn.completed") break;
      }
      await session.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("omits cache hit rate when last-request cache fields are incomplete", async () => {
    const { adapter, transports } = fixture();
    const session = await openSession(adapter);
    const iterator = session.outputs[Symbol.asyncIterator]();

    await session.execute(textTurn("usage-incomplete-cache"));
    await nextEvent(iterator);
    await nextEvent(iterator);
    await nextEvent(iterator);
    const transport = transports[0];
    if (!transport) throw new Error("Fake Claude transport was not created");
    transport.event({
      type: "usage.result",
      totalCostUsd: 0.5,
      modelUsage: [{ model: "claude-sonnet-4-6", inputTokens: 10, outputTokens: 2 }],
    });
    expect(await nextEvent(iterator)).toEqual({
      type: "session.usage.changed",
      observedForTurnId: "usage-incomplete-cache",
      usage: { totalCostUsd: 0.5, inputTokens: 10, outputTokens: 2 },
    });
    transport.finish({ status: "succeeded" });
    expect((await nextEvent(iterator)).type).toBe("item.completed");
    expect((await nextEvent(iterator)).type).toBe("turn.completed");
    await session.close();
  });

  it.each(["plan-limit replacement", "usage result"])(
    "publishes identical %s usage for each Turn",
    async (source) => {
      const { adapter, transports } = fixture();
      const session = await openSession(adapter);
      const iterator = session.outputs[Symbol.asyncIterator]();

      try {
        for (const [index, turnId] of ["usage-first", "usage-second"].entries()) {
          await session.execute(textTurn(turnId));
          for (let event = 0; event < (index === 0 ? 3 : 2); event += 1) await nextEvent(iterator);
          const transport = transports.at(-1);
          if (!transport) throw new Error("Fake Claude transport was not created");
          if (source === "plan-limit replacement") {
            session.replacePlanLimit({ fiveHour: { utilizationPercent: 45 } });
          } else {
            transport.event({
              type: "usage.result",
              modelUsage: [{ model: "claude-sonnet-4-6", inputTokens: 10, outputTokens: 2 }],
            });
          }
          transport.finish({ status: "succeeded" });
          expect(await nextEvent(iterator)).toMatchObject({
            type: "session.usage.changed",
            observedForTurnId: turnId,
          });
          expect((await nextEvent(iterator)).type).toBe("item.completed");
          expect((await nextEvent(iterator)).type).toBe("turn.completed");
        }
      } finally {
        await adapter.close();
      }
    },
  );

  it("publishes a Claude.ai five-hour plan window and preserves it across a later seven-day window", async () => {
    const { adapter, transports } = fixture();
    const session = await openSession(adapter);
    const iterator = session.outputs[Symbol.asyncIterator]();

    await session.execute(textTurn("plan-turn"));
    await nextEvent(iterator);
    await nextEvent(iterator);
    await nextEvent(iterator);
    const transport = transports[0];
    if (!transport) throw new Error("Fake Claude transport was not created");

    transport.planLimit({
      fiveHour: { utilizationPercent: 45, resetsAtUnix: 1_756_130_400 },
    });
    expect(await nextEvent(iterator)).toEqual({
      type: "session.usage.changed",
      observedForTurnId: "plan-turn",
      usage: { planFiveHourUsedPercent: 45, planFiveHourResetsAtUnix: 1_756_130_400 },
    });

    transport.planLimit({ sevenDay: { utilizationPercent: 12 } });
    expect(await nextEvent(iterator)).toEqual({
      type: "session.usage.changed",
      observedForTurnId: "plan-turn",
      usage: {
        planFiveHourUsedPercent: 45,
        planFiveHourResetsAtUnix: 1_756_130_400,
        planSevenDayUsedPercent: 12,
      },
    });

    transport.finish({ status: "succeeded" });
    await nextEvent(iterator);
    await nextEvent(iterator);
    await session.close();
  });

  it("publishes both plan windows from a single rate-limit event", async () => {
    const { adapter, transports } = fixture();
    const session = await openSession(adapter);
    const iterator = session.outputs[Symbol.asyncIterator]();

    await session.execute(textTurn("plan-both-windows"));
    await nextEvent(iterator);
    await nextEvent(iterator);
    await nextEvent(iterator);
    const transport = transports[0];
    if (!transport) throw new Error("Fake Claude transport was not created");

    transport.planLimit({
      fiveHour: { utilizationPercent: 28, resetsAtUnix: 1_787_674_200 },
      sevenDay: { utilizationPercent: 10, resetsAtUnix: 1_787_940_000 },
    });
    expect(await nextEvent(iterator)).toEqual({
      type: "session.usage.changed",
      observedForTurnId: "plan-both-windows",
      usage: {
        planFiveHourUsedPercent: 28,
        planFiveHourResetsAtUnix: 1_787_674_200,
        planSevenDayUsedPercent: 10,
        planSevenDayResetsAtUnix: 1_787_940_000,
      },
    });

    transport.finish({ status: "succeeded" });
    await nextEvent(iterator);
    await nextEvent(iterator);
    await session.close();
  });

  it("never publishes plan-window fields for an API-key Session that receives no rate-limit event", async () => {
    const { adapter, transports } = fixture();
    const session = await openSession(adapter);
    const iterator = session.outputs[Symbol.asyncIterator]();

    await session.execute(textTurn("api-key-turn"));
    await nextEvent(iterator);
    await nextEvent(iterator);
    await nextEvent(iterator);
    const transport = transports[0];
    if (!transport) throw new Error("Fake Claude transport was not created");
    transport.event({ type: "usage.result", totalCostUsd: 0.2 });
    const resultUsage = await nextEvent(iterator);
    transport.finish({ status: "succeeded" });

    expect((await nextEvent(iterator)).type).toBe("item.completed");
    expect((await nextEvent(iterator)).type).toBe("turn.completed");
    for (const event of [resultUsage]) {
      if (event.type !== "session.usage.changed" || event.usage === null) {
        throw new Error("Expected a Session Usage snapshot");
      }
      expect(event.usage).not.toHaveProperty("planFiveHourUsedPercent");
      expect(event.usage).not.toHaveProperty("planSevenDayUsedPercent");
    }
    await session.close();
  });

  it.each([
    { fiveHour: { utilizationPercent: Number.NaN } },
    { fiveHour: { utilizationPercent: 40, resetsAtUnix: Number.MAX_SAFE_INTEGER } },
    { sevenDay: { utilizationPercent: 12, resetsAtUnix: Number.MAX_SAFE_INTEGER } },
  ])(
    "drops a malformed plan-limit observation without touching the latest still-applicable Usage: %j",
    async (planLimit) => {
      const { adapter, transports } = fixture();
      const session = await openSession(adapter);
      const iterator = session.outputs[Symbol.asyncIterator]();

      await session.execute(textTurn("plan-malformed"));
      await nextEvent(iterator);
      await nextEvent(iterator);
      await nextEvent(iterator);
      const transport = transports[0];
      if (!transport) throw new Error("Fake Claude transport was not created");

      transport.planLimit({ fiveHour: { utilizationPercent: 30 } });
      expect(await nextEvent(iterator)).toEqual({
        type: "session.usage.changed",
        observedForTurnId: "plan-malformed",
        usage: { planFiveHourUsedPercent: 30 },
      });

      expect(() => transport.planLimit(planLimit)).not.toThrow();
      expect(adapter.credits()).toEqual({ usedPercent: 30, periodType: "five_hour" });
      transport.planLimit({ sevenDay: { utilizationPercent: 12 } });
      expect(await nextEvent(iterator)).toEqual({
        type: "session.usage.changed",
        observedForTurnId: "plan-malformed",
        usage: { planFiveHourUsedPercent: 30, planSevenDayUsedPercent: 12 },
      });
      transport.finish({ status: "succeeded" });
      expect((await nextEvent(iterator)).type).toBe("item.completed");
      expect((await nextEvent(iterator)).type).toBe("turn.completed");
      await session.close();
    },
  );

  it("has no plan usage on the Adapter before any rate-limit event is observed", () => {
    const { adapter } = fixture();
    expect(adapter.credits()).toBeNull();
  });

  it("seeds the credits cache from an account inspection so a restarted chat can show quota without a new message", async () => {
    const { adapter } = fixture({}, { accountCreditsSupported: true });
    expect(adapter.credits()).toBeNull();
    await expect(adapter.inspectAccount()).resolves.toEqual({
      credits: { usedPercent: 10, periodType: "five_hour" },
    });
    expect(adapter.credits()).toEqual({ usedPercent: 10, periodType: "five_hour" });
  });

  it("refreshCredits inspects the account and returns the seeded snapshot", async () => {
    const { adapter } = fixture({}, { accountCreditsSupported: true });
    await expect(adapter.refreshCredits()).resolves.toEqual({
      usedPercent: 10,
      periodType: "five_hour",
    });
    expect(adapter.credits()).toEqual({ usedPercent: 10, periodType: "five_hour" });
  });

  it("seeds credits at most once via refreshCredits, relies on passive pushes afterward, and keeps inspectAccount fresh", async () => {
    const { adapter, dependencies, transports } = fixture({}, { accountCreditsSupported: true });
    const responses = [
      { credits: { usedPercent: 10, periodType: "five_hour" as const } },
      { credits: { usedPercent: 20, periodType: "five_hour" as const } },
    ];
    let inspectCalls = 0;
    const createInspector = dependencies.createInspector;
    dependencies.createInspector = (input) => ({
      ...createInspector(input),
      inspectAccount: async () => responses[inspectCalls++] ?? null,
    });
    try {
      await expect(adapter.refreshCredits()).resolves.toEqual({
        usedPercent: 10,
        periodType: "five_hour",
      });
      expect(inspectCalls).toBe(1);

      // Subsequent runtime refreshCredits calls reuse cached credits without spawning a probe.
      await expect(adapter.refreshCredits()).resolves.toEqual({
        usedPercent: 10,
        periodType: "five_hour",
      });
      expect(inspectCalls).toBe(1);

      // Explicit Settings inspection still probes live account credits.
      await expect(adapter.inspectAccount()).resolves.toEqual({
        credits: { usedPercent: 20, periodType: "five_hour" },
      });
      expect(inspectCalls).toBe(2);
      expect(adapter.credits()).toEqual({ usedPercent: 20, periodType: "five_hour" });

      const session = await openSession(adapter);
      const iterator = session.outputs[Symbol.asyncIterator]();
      await session.execute(textTurn("passive-plan-limit-push"));
      await nextEvent(iterator);
      await nextEvent(iterator);
      await nextEvent(iterator);
      const transport = transports[0];
      if (!transport) throw new Error("Fake Claude transport was not created");

      // Single-window passive push updates credits without re-arming active probes.
      transport.planLimit({ fiveHour: { utilizationPercent: 46 } });
      await nextEvent(iterator);

      await expect(adapter.refreshCredits()).resolves.toEqual({
        usedPercent: 46,
        periodType: "five_hour",
      });
      expect(inspectCalls).toBe(2);

      transport.finish({ status: "succeeded" });
      await session.close();
    } finally {
      await adapter.close();
    }
  });

  it("does not re-probe via refreshCredits after an empty cold-start inspection or a prior passive push", async () => {
    const { adapter, dependencies } = fixture({}, { accountCreditsSupported: true });
    let inspectCalls = 0;
    const createInspector = dependencies.createInspector;
    dependencies.createInspector = (input) => ({
      ...createInspector(input),
      inspectAccount: async () => {
        inspectCalls += 1;
        return inspectCalls === 1
          ? null
          : { credits: { usedPercent: 15, periodType: "five_hour" as const } };
      },
    });
    try {
      await expect(adapter.refreshCredits()).resolves.toBeNull();
      await expect(adapter.refreshCredits()).resolves.toBeNull();
      expect(inspectCalls).toBe(1);

      // Explicit inspection still refreshes and seeds cache.
      await expect(adapter.inspectAccount()).resolves.toEqual({
        credits: { usedPercent: 15, periodType: "five_hour" },
      });
      expect(inspectCalls).toBe(2);
    } finally {
      await adapter.close();
    }

    // If a live session already received a passive push, refreshCredits skips cold-start probing.
    const passive = fixture({}, { accountCreditsSupported: true });
    let passiveInspectCalls = 0;
    const baseInspector = passive.dependencies.createInspector;
    passive.dependencies.createInspector = (input) => ({
      ...baseInspector(input),
      inspectAccount: async () => {
        passiveInspectCalls += 1;
        return null;
      },
    });
    try {
      const session = await openSession(passive.adapter);
      const iterator = session.outputs[Symbol.asyncIterator]();
      await session.execute(textTurn("passive-before-refresh"));
      await nextEvent(iterator);
      await nextEvent(iterator);
      await nextEvent(iterator);
      passive.transports[0]?.planLimit({ fiveHour: { utilizationPercent: 33 } });
      await nextEvent(iterator);

      await expect(passive.adapter.refreshCredits()).resolves.toEqual({
        usedPercent: 33,
        periodType: "five_hour",
      });
      expect(passiveInspectCalls).toBe(0);

      passive.transports[0]?.finish({ status: "succeeded" });
      await session.close();
    } finally {
      await passive.adapter.close();
    }
  });

  it("keeps a previously observed weekly window when inspection only returns the five-hour window", async () => {
    const { adapter, transports } = fixture({}, { accountCreditsSupported: true });
    const session = await openSession(adapter);
    const iterator = session.outputs[Symbol.asyncIterator]();
    await session.execute(textTurn("inspect-partial-windows"));
    await nextEvent(iterator);
    await nextEvent(iterator);
    await nextEvent(iterator);
    const transport = transports[0];
    if (!transport) throw new Error("Fake Claude transport was not created");

    transport.planLimit({
      fiveHour: { utilizationPercent: 44 },
      sevenDay: { utilizationPercent: 18 },
    });
    expect(await nextEvent(iterator)).toEqual({
      type: "session.usage.changed",
      observedForTurnId: "inspect-partial-windows",
      usage: { planFiveHourUsedPercent: 44, planSevenDayUsedPercent: 18 },
    });
    await adapter.inspectAccount();
    expect(adapter.credits()).toEqual({
      usedPercent: 10,
      periodType: "five_hour",
      productUsage: [{ product: "7-day window", periodType: "seven_day", usagePercent: 18 }],
    });
    expect(await nextEvent(iterator)).toEqual({
      type: "session.usage.changed",
      observedForTurnId: "inspect-partial-windows",
      usage: { planFiveHourUsedPercent: 10, planSevenDayUsedPercent: 18 },
    });
    transport.finish({ status: "succeeded" });
    await session.close();
  });

  it("does not let a slower account inspection overwrite a native plan-limit push", async () => {
    const { adapter, dependencies, transports } = fixture({}, { accountCreditsSupported: true });
    const accountResult = deferred<{ credits: { usedPercent: number; periodType: "five_hour" } }>();
    const createInspector = dependencies.createInspector;
    dependencies.createInspector = (input) => ({
      ...createInspector(input),
      inspectAccount: () => accountResult.promise,
    });
    const session = await openSession(adapter);
    const iterator = session.outputs[Symbol.asyncIterator]();
    await session.execute(textTurn("inspect-race"));
    await nextEvent(iterator);
    await nextEvent(iterator);
    await nextEvent(iterator);
    const transport = transports[0];
    if (!transport) throw new Error("Fake Claude transport was not created");

    const inspection = adapter.inspectAccount();
    transport.planLimit({ fiveHour: { utilizationPercent: 44 } });
    await nextEvent(iterator);
    accountResult.resolve({ credits: { usedPercent: 10, periodType: "five_hour" } });
    await expect(inspection).resolves.toEqual({
      credits: { usedPercent: 10, periodType: "five_hour" },
    });
    expect(adapter.credits()).toEqual({ usedPercent: 44, periodType: "five_hour" });
    transport.finish({ status: "succeeded" });
    await session.close();
  });

  it("uses custom Provider quota without spawning Claude CLI and throttles composer refreshes", async () => {
    vi.useFakeTimers();
    try {
      const { adapter, dependencies } = fixture({}, { accountCreditsSupported: true });
      const firstCredits = {
        usedPercent: 12,
        periodType: "five_hour" as const,
        resetsAt: "2026-12-02T05:20:00Z",
        productUsage: [
          {
            product: "7-day window",
            periodType: "seven_day" as const,
            usagePercent: 13,
            resetsAt: "2026-12-05T07:00:00Z",
          },
          {
            product: "Fable · 7-day",
            periodType: "seven_day" as const,
            scope: { id: "Fable", label: "Fable" },
            usagePercent: 0,
            resetsAt: "2026-12-05T07:00:00Z",
          },
        ],
      };
      const updatedCredits = { ...firstCredits, usedPercent: 18 };
      const responses = [
        [
          { label: "TEAM · #1", plan: "Max 5x", credits: firstCredits },
          {
            label: "TEAM · #2",
            plan: "Max 20x",
            credits: { usedPercent: 5, periodType: "five_hour" as const },
          },
        ],
        [{ label: "TEAM · #1", plan: "Max 5x", credits: updatedCredits }],
        [],
        [
          {
            label: "TEAM · #1",
            plan: "Max 5x",
            credits: { usedPercent: 22, periodType: "five_hour" as const },
          },
        ],
      ];
      let calls = 0;
      dependencies.inspectCustomProviderAccounts = vi.fn(async () => responses[calls++] ?? []);

      await expect(adapter.inspectAccounts()).resolves.toEqual(responses[0]);
      expect(dependencies.createInspector).not.toHaveBeenCalled();
      expect(adapter.credits()).toEqual(firstCredits);
      expect(adapter.balance()).toBeNull();

      // Within the 60s cooldown window, refreshCredits reuses the cached snapshot.
      await expect(adapter.refreshCredits()).resolves.toEqual(firstCredits);
      expect(calls).toBe(1);

      // After the cooldown expires, refreshCredits fetches updated custom Provider quota via HTTP.
      await vi.advanceTimersByTimeAsync(60_000);
      await expect(adapter.refreshCredits()).resolves.toEqual(updatedCredits);
      expect(calls).toBe(2);
      expect(dependencies.createInspector).not.toHaveBeenCalled();

      // A failed or empty refresh clears stale credits without spawning Claude CLI, and recovers later.
      await vi.advanceTimersByTimeAsync(60_000);
      await expect(adapter.refreshCredits()).resolves.toBeNull();
      expect(adapter.credits()).toBeNull();
      expect(dependencies.createInspector).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(60_000);
      await expect(adapter.refreshCredits()).resolves.toEqual({
        usedPercent: 22,
        periodType: "five_hour",
      });
      await adapter.close();
      expect(adapter.credits()).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("exposes custom Provider prepaid balance and falls back to native SDK when custom Provider returns none", async () => {
    const { adapter, dependencies } = fixture({}, { accountCreditsSupported: true });
    dependencies.inspectCustomProviderAccounts = vi
      .fn()
      .mockResolvedValueOnce([
        { label: "WALLET", balance: { amount: 42.5, currency: "USD", label: "WALLET" } },
      ])
      .mockResolvedValueOnce([]);

    await expect(adapter.refreshBalance()).resolves.toEqual({
      amount: 42.5,
      currency: "USD",
      label: "WALLET",
    });
    expect(adapter.credits()).toBeNull();
    expect(adapter.balance()).toEqual({ amount: 42.5, currency: "USD", label: "WALLET" });
    expect(dependencies.createInspector).not.toHaveBeenCalled();

    // When custom Provider stops returning accounts, explicit inspection falls back to native SDK.
    await expect(adapter.inspectAccount()).resolves.toEqual({
      credits: { usedPercent: 10, periodType: "five_hour" },
    });
    expect(dependencies.createInspector).toHaveBeenCalledOnce();
    expect(adapter.balance()).toBeNull();
    expect(adapter.credits()).toEqual({ usedPercent: 10, periodType: "five_hour" });
    await adapter.close();
  });

  it("does not let an older concurrent custom Provider refresh overwrite a newer inspection", async () => {
    vi.useFakeTimers();
    try {
      const { adapter, dependencies } = fixture({}, { accountCreditsSupported: true });
      const olderRefresh =
        deferred<
          readonly { label: string; credits: { usedPercent: number; periodType: "five_hour" } }[]
        >();
      const newerInspection =
        deferred<
          readonly { label: string; credits: { usedPercent: number; periodType: "five_hour" } }[]
        >();
      let call = 0;
      dependencies.inspectCustomProviderAccounts = vi.fn(() => {
        call += 1;
        if (call === 1) {
          return Promise.resolve([
            { label: "TEAM", credits: { usedPercent: 12, periodType: "five_hour" as const } },
          ]);
        }
        return call === 2 ? olderRefresh.promise : newerInspection.promise;
      });

      await adapter.inspectAccounts();
      expect(adapter.credits()).toEqual({ usedPercent: 12, periodType: "five_hour" });

      await vi.advanceTimersByTimeAsync(60_000);
      const refreshTask = adapter.refreshCredits();
      const inspectTask = adapter.inspectAccounts();

      newerInspection.resolve([
        { label: "TEAM", credits: { usedPercent: 22, periodType: "five_hour" } },
      ]);
      await inspectTask;
      expect(adapter.credits()).toEqual({ usedPercent: 22, periodType: "five_hour" });

      olderRefresh.resolve([
        { label: "TEAM", credits: { usedPercent: 18, periodType: "five_hour" } },
      ]);
      await refreshTask;
      expect(adapter.credits()).toEqual({ usedPercent: 22, periodType: "five_hour" });
      await adapter.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("clears published custom plan windows on open sessions when custom Provider quota disappears", async () => {
    vi.useFakeTimers();
    try {
      const { adapter, dependencies, transports } = fixture({}, { accountCreditsSupported: true });
      dependencies.inspectCustomProviderAccounts = vi
        .fn()
        .mockResolvedValueOnce([
          {
            label: "TEAM",
            credits: {
              usedPercent: 12,
              periodType: "five_hour" as const,
              productUsage: [
                { product: "7-day window", periodType: "seven_day" as const, usagePercent: 13 },
              ],
            },
          },
        ])
        .mockResolvedValueOnce([]);

      const session = await openSession(adapter);
      const planOnlySession = await openSession(adapter);
      const iterator = session.outputs[Symbol.asyncIterator]();
      const planOnlyIterator = planOnlySession.outputs[Symbol.asyncIterator]();
      await session.execute(textTurn("clear-custom-plan"));
      await nextEvent(iterator);
      await nextEvent(iterator);
      await nextEvent(iterator);
      const transport = transports[0];
      if (!transport) throw new Error("Fake Claude transport was not created");

      transport.event({
        type: "usage.result",
        modelUsage: [{ model: "claude-opus-5-5", inputTokens: 100, outputTokens: 20 }],
      });
      expect(await nextEvent(iterator)).toMatchObject({
        type: "session.usage.changed",
        usage: { inputTokens: 100, outputTokens: 20 },
      });

      await adapter.inspectAccounts();
      expect(await nextEvent(iterator)).toMatchObject({
        type: "session.usage.changed",
        usage: {
          inputTokens: 100,
          outputTokens: 20,
          planFiveHourUsedPercent: 12,
          planSevenDayUsedPercent: 13,
        },
      });
      expect(await nextEvent(planOnlyIterator)).toMatchObject({
        type: "session.usage.changed",
        usage: { planFiveHourUsedPercent: 12, planSevenDayUsedPercent: 13 },
      });

      await vi.advanceTimersByTimeAsync(60_000);
      await expect(adapter.refreshCredits()).resolves.toBeNull();
      const cleared = await nextEvent(iterator);
      expect(cleared).toMatchObject({
        type: "session.usage.changed",
        usage: { inputTokens: 100, outputTokens: 20 },
      });
      if (cleared.type !== "session.usage.changed" || !cleared.usage) {
        throw new Error("Expected non-null usage event");
      }
      expect(cleared.usage.planFiveHourUsedPercent).toBeUndefined();
      expect(cleared.usage.planSevenDayUsedPercent).toBeUndefined();
      // A session whose snapshot only held plan windows emits usage: null to revoke it.
      expect(await nextEvent(planOnlyIterator)).toEqual({
        type: "session.usage.changed",
        usage: null,
      });

      // Subsequent usage updates do not re-emit cleared custom plan windows.
      transport.event({
        type: "usage.result",
        modelUsage: [{ model: "claude-opus-5-5", inputTokens: 150, outputTokens: 30 }],
      });
      const subsequent = await nextEvent(iterator);
      expect(subsequent).toMatchObject({
        type: "session.usage.changed",
        usage: { inputTokens: 150, outputTokens: 30 },
      });
      if (subsequent.type !== "session.usage.changed" || !subsequent.usage) {
        throw new Error("Expected non-null usage event");
      }
      expect(subsequent.usage.planFiveHourUsedPercent).toBeUndefined();
      expect(subsequent.usage.planSevenDayUsedPercent).toBeUndefined();

      // Re-seed custom 5h + 7d windows, then switch to a native single-window push:
      // the custom 7d window must be replaced, while later native pushes merge normally.
      dependencies.inspectCustomProviderAccounts = vi.fn(async () => [
        {
          label: "TEAM",
          credits: {
            usedPercent: 12,
            periodType: "five_hour" as const,
            productUsage: [
              { product: "7-day window", periodType: "seven_day" as const, usagePercent: 13 },
            ],
          },
        },
      ]);
      await adapter.inspectAccounts();
      await nextEvent(iterator);
      await nextEvent(planOnlyIterator);

      transport.planLimit({ fiveHour: { utilizationPercent: 44 } });
      const switched = await nextEvent(iterator);
      if (switched.type !== "session.usage.changed" || !switched.usage) {
        throw new Error("Expected switched usage event");
      }
      expect(switched.usage.planFiveHourUsedPercent).toBe(44);
      expect(switched.usage.planSevenDayUsedPercent).toBeUndefined();
      const switchedPeer = await nextEvent(planOnlyIterator);
      if (switchedPeer.type !== "session.usage.changed" || !switchedPeer.usage) {
        throw new Error("Expected switched peer usage event");
      }
      expect(switchedPeer.usage.planFiveHourUsedPercent).toBe(44);
      expect(switchedPeer.usage.planSevenDayUsedPercent).toBeUndefined();

      transport.planLimit({ sevenDay: { utilizationPercent: 20 } });
      expect(await nextEvent(iterator)).toMatchObject({
        type: "session.usage.changed",
        usage: { planFiveHourUsedPercent: 44, planSevenDayUsedPercent: 20 },
      });

      transport.finish({ status: "succeeded" });
      await planOnlySession.close();
      await session.close();
      await adapter.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("retries cold-start custom Provider quota with exponential backoff without latching #creditsSeeded or spawning Claude CLI", async () => {
    vi.useFakeTimers();
    try {
      const { adapter, dependencies } = fixture({}, { accountCreditsSupported: true });
      const recoveredCredits = { usedPercent: 18, periodType: "five_hour" as const };
      let calls = 0;
      dependencies.probeCustomProviderAccounts = vi.fn(async () => {
        calls += 1;
        if (calls <= 3) return { status: "transientError" as const, accounts: [] as const };
        return {
          status: "ready" as const,
          accounts: [{ label: "TEAM", plan: "Max 5x", credits: recoveredCredits }],
        };
      });

      // Failure #1 -> 15s backoff.
      await expect(adapter.refreshCredits()).resolves.toBeNull();
      expect(calls).toBe(1);
      expect(dependencies.createInspector).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(10_000);
      await expect(adapter.refreshCredits()).resolves.toBeNull();
      expect(calls).toBe(1);

      // Failure #2 at +15s -> 30s backoff.
      await vi.advanceTimersByTimeAsync(5_000);
      await expect(adapter.refreshCredits()).resolves.toBeNull();
      expect(calls).toBe(2);

      await vi.advanceTimersByTimeAsync(25_000);
      await expect(adapter.refreshCredits()).resolves.toBeNull();
      expect(calls).toBe(2);

      // Failure #3 at +30s -> 60s capped backoff.
      await vi.advanceTimersByTimeAsync(5_000);
      await expect(adapter.refreshCredits()).resolves.toBeNull();
      expect(calls).toBe(3);

      await vi.advanceTimersByTimeAsync(50_000);
      await expect(adapter.refreshCredits()).resolves.toBeNull();
      expect(calls).toBe(3);

      // Recovery at +60s succeeds without ever spawning Claude CLI.
      await vi.advanceTimersByTimeAsync(10_000);
      await expect(adapter.refreshCredits()).resolves.toEqual(recoveredCredits);
      expect(calls).toBe(4);
      expect(adapter.credits()).toEqual(recoveredCredits);
      expect(dependencies.createInspector).not.toHaveBeenCalled();

      await adapter.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("falls back to native SDK only when unconfigured, skips native SDK on confirmed empty custom Provider, and preserves prepaid balance across transient failures", async () => {
    vi.useFakeTimers();
    try {
      const unconfigured = fixture({}, { accountCreditsSupported: true });
      unconfigured.dependencies.probeCustomProviderAccounts = vi.fn(async () => ({
        status: "unconfigured" as const,
        accounts: [] as const,
      }));
      await expect(unconfigured.adapter.refreshCredits()).resolves.toEqual({
        usedPercent: 10,
        periodType: "five_hour",
      });
      expect(unconfigured.dependencies.createInspector).toHaveBeenCalledOnce();
      await unconfigured.adapter.close();

      const confirmedEmpty = fixture({}, { accountCreditsSupported: true });
      confirmedEmpty.dependencies.probeCustomProviderAccounts = vi.fn(async () => ({
        status: "empty" as const,
        accounts: [] as const,
      }));
      await expect(confirmedEmpty.adapter.refreshCredits()).resolves.toBeNull();
      await expect(confirmedEmpty.adapter.inspectAccounts()).resolves.toEqual([]);
      expect(confirmedEmpty.adapter.credits()).toBeNull();
      expect(confirmedEmpty.dependencies.createInspector).not.toHaveBeenCalled();
      await confirmedEmpty.adapter.close();

      // Prepaid balance retries on cold-start transient failure and stays preserved on refresh failure.
      const wallet = fixture({}, { accountCreditsSupported: true });
      const initialBalance = { amount: 42.5, currency: "USD", label: "WALLET" };
      const updatedBalance = { amount: 39.25, currency: "USD", label: "WALLET" };
      const probe = vi
        .fn()
        .mockResolvedValueOnce({ status: "transientError" as const, accounts: [] as const })
        .mockResolvedValueOnce({
          status: "ready" as const,
          accounts: [{ label: "WALLET", balance: initialBalance }],
        })
        .mockResolvedValueOnce({ status: "transientError" as const, accounts: [] as const })
        .mockResolvedValueOnce({
          status: "ready" as const,
          accounts: [{ label: "WALLET", balance: updatedBalance }],
        });
      wallet.dependencies.probeCustomProviderAccounts = probe;

      await expect(wallet.adapter.refreshBalance()).resolves.toBeNull();
      expect(wallet.dependencies.createInspector).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(15_000);
      await expect(wallet.adapter.refreshBalance()).resolves.toEqual(initialBalance);
      expect(wallet.adapter.balance()).toEqual(initialBalance);

      await vi.advanceTimersByTimeAsync(60_000);
      await expect(wallet.adapter.refreshBalance()).resolves.toEqual(initialBalance);
      expect(wallet.adapter.balance()).toEqual(initialBalance);

      await vi.advanceTimersByTimeAsync(15_000);
      await expect(wallet.adapter.refreshBalance()).resolves.toEqual(updatedBalance);
      expect(wallet.adapter.balance()).toEqual(updatedBalance);
      expect(wallet.dependencies.createInspector).not.toHaveBeenCalled();

      await wallet.adapter.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("preserves last-known-good custom Provider quota across transient refresh failures and retries after backoff", async () => {
    vi.useFakeTimers();
    try {
      const { adapter, dependencies, transports } = fixture({}, { accountCreditsSupported: true });
      const initialCredits = {
        usedPercent: 18,
        periodType: "five_hour" as const,
        productUsage: [
          { product: "7-day window", periodType: "seven_day" as const, usagePercent: 25 },
        ],
      };
      const updatedCredits = { ...initialCredits, usedPercent: 24 };
      const probe = vi
        .fn()
        .mockResolvedValueOnce({
          status: "ready" as const,
          accounts: [{ label: "TEAM", credits: initialCredits }],
        })
        .mockResolvedValueOnce({ status: "transientError" as const, accounts: [] as const })
        .mockResolvedValueOnce({ status: "transientError" as const, accounts: [] as const })
        .mockResolvedValueOnce({
          status: "ready" as const,
          accounts: [{ label: "TEAM", credits: updatedCredits }],
        });
      dependencies.probeCustomProviderAccounts = probe;

      const session = await openSession(adapter);
      const iterator = session.outputs[Symbol.asyncIterator]();
      await session.execute(textTurn("preserve-custom-quota"));
      await nextEvent(iterator);
      await nextEvent(iterator);
      await nextEvent(iterator);

      await expect(adapter.inspectAccounts()).resolves.toEqual([
        { label: "TEAM", credits: initialCredits },
      ]);
      expect(await nextEvent(iterator)).toMatchObject({
        type: "session.usage.changed",
        usage: { planFiveHourUsedPercent: 18, planSevenDayUsedPercent: 25 },
      });

      // After 60s, a transient refresh error preserves cached credits and session plan windows.
      await vi.advanceTimersByTimeAsync(60_000);
      await expect(adapter.refreshCredits()).resolves.toEqual(initialCredits);
      expect(adapter.credits()).toEqual(initialCredits);
      expect(probe).toHaveBeenCalledTimes(2);
      expect(dependencies.createInspector).not.toHaveBeenCalled();

      // Within the 15s backoff window, refreshCredits reuses preserved credits without re-probing.
      await vi.advanceTimersByTimeAsync(10_000);
      await expect(adapter.refreshCredits()).resolves.toEqual(initialCredits);
      expect(probe).toHaveBeenCalledTimes(2);

      // Explicit inspectAccounts() during a transient outage returns [] to Settings without wiping Composer credits.
      await expect(adapter.inspectAccounts()).resolves.toEqual([]);
      expect(probe).toHaveBeenCalledTimes(3);
      expect(adapter.credits()).toEqual(initialCredits);
      expect(dependencies.createInspector).not.toHaveBeenCalled();

      // Second consecutive transient failure backs off to 30s, then background refreshCredits recovers.
      await vi.advanceTimersByTimeAsync(20_000);
      await expect(adapter.refreshCredits()).resolves.toEqual(initialCredits);
      expect(probe).toHaveBeenCalledTimes(3);

      await vi.advanceTimersByTimeAsync(10_000);
      await expect(adapter.refreshCredits()).resolves.toEqual(updatedCredits);
      expect(probe).toHaveBeenCalledTimes(4);
      expect(adapter.credits()).toEqual(updatedCredits);
      expect(await nextEvent(iterator)).toMatchObject({
        type: "session.usage.changed",
        usage: { planFiveHourUsedPercent: 24, planSevenDayUsedPercent: 25 },
      });

      transports[0]?.finish({ status: "succeeded" });
      for (;;) {
        if ((await nextEvent(iterator)).type === "turn.completed") break;
      }
      await session.close();
      await adapter.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("clears cached custom Provider credits and balance on transient failure when Provider identity changes", async () => {
    vi.useFakeTimers();
    try {
      // 1. Prepaid balance: switching from Key A to Key B while Key B returns 503 revokes A's balance.
      const wallet = fixture({}, { accountCreditsSupported: true });
      const keyABalance = { amount: 42, currency: "USD", label: "KEY-A" };
      const keyBBalance = { amount: 99, currency: "USD", label: "KEY-B" };
      wallet.dependencies.probeCustomProviderAccounts = vi
        .fn()
        .mockResolvedValueOnce({
          status: "ready" as const,
          accounts: [{ label: "KEY-A", balance: keyABalance }],
          providerIdentity: "identity-a",
        })
        .mockResolvedValueOnce({
          status: "transientError" as const,
          accounts: [] as const,
          providerIdentity: "identity-a",
        })
        .mockResolvedValueOnce({
          status: "transientError" as const,
          accounts: [] as const,
          providerIdentity: "identity-b",
        })
        .mockResolvedValueOnce({
          status: "ready" as const,
          accounts: [{ label: "KEY-B", balance: keyBBalance }],
          providerIdentity: "identity-b",
        });

      await expect(wallet.adapter.refreshBalance()).resolves.toEqual(keyABalance);
      expect(wallet.adapter.balance()).toEqual(keyABalance);

      // Same identity transient error preserves Key A's balance.
      await vi.advanceTimersByTimeAsync(60_000);
      await expect(wallet.adapter.refreshBalance()).resolves.toEqual(keyABalance);

      // Switching to Key B on transient error revokes Key A's balance and resets backoff to 15s.
      await vi.advanceTimersByTimeAsync(15_000);
      await expect(wallet.adapter.refreshBalance()).resolves.toBeNull();
      expect(wallet.adapter.balance()).toBeNull();
      expect(wallet.dependencies.createInspector).not.toHaveBeenCalled();

      // Key B recovers after fresh 15s backoff (not 30s inherited from Key A).
      await vi.advanceTimersByTimeAsync(15_000);
      await expect(wallet.adapter.refreshBalance()).resolves.toEqual(keyBBalance);
      expect(wallet.adapter.balance()).toEqual(keyBBalance);
      await wallet.adapter.close();

      // 2. Seat credits + open sessions: explicit inspectAccounts() with a new identity revokes A's plan windows.
      const seats = fixture({}, { accountCreditsSupported: true });
      const keyACredits = { usedPercent: 18, periodType: "five_hour" as const };
      const keyBCredits = { usedPercent: 5, periodType: "five_hour" as const };
      seats.dependencies.probeCustomProviderAccounts = vi
        .fn()
        .mockResolvedValueOnce({
          status: "ready" as const,
          accounts: [{ label: "TEAM-A", credits: keyACredits }],
          providerIdentity: "identity-a",
        })
        .mockResolvedValueOnce({
          status: "transientError" as const,
          accounts: [] as const,
          providerIdentity: "identity-b",
        })
        .mockResolvedValueOnce({
          status: "ready" as const,
          accounts: [{ label: "TEAM-B", credits: keyBCredits }],
          providerIdentity: "identity-b",
        });

      const session = await openSession(seats.adapter);
      const iterator = session.outputs[Symbol.asyncIterator]();
      await seats.adapter.inspectAccounts();
      expect(await nextEvent(iterator)).toMatchObject({
        type: "session.usage.changed",
        usage: { planFiveHourUsedPercent: 18 },
      });

      await expect(seats.adapter.inspectAccounts()).resolves.toEqual([]);
      expect(seats.adapter.credits()).toBeNull();
      expect(await nextEvent(iterator)).toEqual({
        type: "session.usage.changed",
        usage: null,
      });

      await vi.advanceTimersByTimeAsync(15_000);
      await expect(seats.adapter.refreshCredits()).resolves.toEqual(keyBCredits);
      expect(await nextEvent(iterator)).toMatchObject({
        type: "session.usage.changed",
        usage: { planFiveHourUsedPercent: 5 },
      });

      await session.close();
      await seats.adapter.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("skips official account inspection for non-official ANTHROPIC_BASE_URL without compatible quota and preserves official or custom quota paths", async () => {
    const configDir = await mkdtemp(path.join(tmpdir(), "claude-base-url-quota-"));
    try {
      // 1. Non-official local gateway returning 404 skips official inspector.inspectAccount().
      const notFoundFetch = vi.fn<typeof fetch>(
        async () => new Response("Not Found", { status: 404 }),
      );
      const localGateway = fixture({}, { accountCreditsSupported: true });
      localGateway.dependencies.probeCustomProviderAccounts = (signal) =>
        probeClaudeCustomProviderAccounts({
          environment: {
            CLAUDE_CONFIG_DIR: configDir,
            ANTHROPIC_BASE_URL: "http://127.0.0.1:8317",
            ANTHROPIC_AUTH_TOKEN: "sk-local",
          },
          fetch: notFoundFetch,
          ...(signal ? { signal } : {}),
        });
      await expect(localGateway.adapter.inspectAccounts()).resolves.toEqual([]);
      await expect(localGateway.adapter.refreshCredits()).resolves.toBeNull();
      expect(localGateway.adapter.credits()).toBeNull();
      expect(localGateway.dependencies.createInspector).not.toHaveBeenCalled();
      expect(notFoundFetch).toHaveBeenCalledTimes(2);
      await localGateway.adapter.close();

      // 2. Non-official relay with compatible quota endpoint returns custom quota and skips official inspector.
      const compatibleFetch = vi.fn<typeof fetch>(async (url) => {
        if (String(url).endsWith("/quota-api/seats")) {
          return new Response(
            JSON.stringify({
              object: "key_seats",
              name: "RELAY",
              seats: [{ no: 1, tier: "Max 5x", w5h: { used: 0.35 } }],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response("Not Found", { status: 404 });
      });
      const compatibleRelay = fixture({}, { accountCreditsSupported: true });
      compatibleRelay.dependencies.probeCustomProviderAccounts = (signal) =>
        probeClaudeCustomProviderAccounts({
          environment: {
            CLAUDE_CONFIG_DIR: configDir,
            ANTHROPIC_BASE_URL: "  https://relay.example.test/v1/  ",
            ANTHROPIC_AUTH_TOKEN: "sk-relay",
          },
          fetch: compatibleFetch,
          ...(signal ? { signal } : {}),
        });
      await expect(compatibleRelay.adapter.inspectAccounts()).resolves.toEqual([
        {
          label: "RELAY",
          plan: "Max 5x",
          credits: { usedPercent: 35, periodType: "five_hour" },
        },
      ]);
      expect(compatibleRelay.dependencies.createInspector).not.toHaveBeenCalled();
      await compatibleRelay.adapter.close();

      // 3. Unset or official ANTHROPIC_BASE_URL probes official inspector, and switching settings.json
      // to a non-official gateway without compatible quota clears stale official credits without probing again.
      const switching = fixture({}, { accountCreditsSupported: true });
      const switchingFetch = vi.fn<typeof fetch>(
        async () => new Response("Not Found", { status: 404 }),
      );
      let currentEnv: NodeJS.ProcessEnv = { CLAUDE_CONFIG_DIR: configDir };
      switching.dependencies.probeCustomProviderAccounts = (signal) =>
        probeClaudeCustomProviderAccounts({
          environment: currentEnv,
          fetch: switchingFetch,
          ...(signal ? { signal } : {}),
        });
      const session = await openSession(switching.adapter);
      const iterator = session.outputs[Symbol.asyncIterator]();

      await expect(switching.adapter.inspectAccount()).resolves.toEqual({
        credits: { usedPercent: 10, periodType: "five_hour" },
      });
      expect(switching.dependencies.createInspector).toHaveBeenCalledTimes(1);
      expect(await nextEvent(iterator)).toMatchObject({
        type: "session.usage.changed",
        usage: { planFiveHourUsedPercent: 10 },
      });

      currentEnv = {
        CLAUDE_CONFIG_DIR: configDir,
        ANTHROPIC_BASE_URL: "  https://api.anthropic.com/  ",
      };
      await expect(switching.adapter.inspectAccount()).resolves.toEqual({
        credits: { usedPercent: 10, periodType: "five_hour" },
      });
      expect(switching.dependencies.createInspector).toHaveBeenCalledTimes(2);
      expect(switchingFetch).not.toHaveBeenCalled();

      await writeFile(
        path.join(configDir, "settings.json"),
        JSON.stringify({
          env: {
            ANTHROPIC_BASE_URL: "http://127.0.0.1:8317/",
          },
        }),
      );
      await expect(switching.adapter.inspectAccounts()).resolves.toEqual([]);
      expect(switching.adapter.credits()).toBeNull();
      expect(switching.dependencies.createInspector).toHaveBeenCalledTimes(2);
      expect(await nextEvent(iterator)).toEqual({
        type: "session.usage.changed",
        usage: null,
      });

      await session.close();
      await switching.adapter.close();
    } finally {
      await rm(configDir, { recursive: true, force: true });
    }
  });

  it("projects the five-hour window as the primary credits pill, with the seven-day window riding along", async () => {
    const { adapter, transports } = fixture();
    const session = await openSession(adapter);
    const iterator = session.outputs[Symbol.asyncIterator]();

    await session.execute(textTurn("credits-turn"));
    await nextEvent(iterator);
    await nextEvent(iterator);
    await nextEvent(iterator);
    const transport = transports[0];
    if (!transport) throw new Error("Fake Claude transport was not created");

    transport.planLimit({
      fiveHour: { utilizationPercent: 62, resetsAtUnix: 1_756_130_400 },
      sevenDay: { utilizationPercent: 18, resetsAtUnix: 1_756_648_800 },
    });
    await nextEvent(iterator);

    expect(adapter.credits()).toEqual({
      usedPercent: 62,
      periodType: "five_hour",
      resetsAt: new Date(1_756_130_400 * 1000).toISOString(),
      productUsage: [
        {
          product: "7-day window",
          periodType: "seven_day",
          usagePercent: 18,
          resetsAt: new Date(1_756_648_800 * 1000).toISOString(),
        },
      ],
    });

    transport.finish({ status: "succeeded" });
    await nextEvent(iterator);
    await nextEvent(iterator);
    await session.close();
  });

  it("falls back to the seven-day window alone when no five-hour observation has arrived", async () => {
    const { adapter, transports } = fixture();
    const session = await openSession(adapter);
    const iterator = session.outputs[Symbol.asyncIterator]();

    await session.execute(textTurn("seven-day-only"));
    await nextEvent(iterator);
    await nextEvent(iterator);
    await nextEvent(iterator);
    const transport = transports[0];
    if (!transport) throw new Error("Fake Claude transport was not created");

    transport.planLimit({ sevenDay: { utilizationPercent: 41 } });
    await nextEvent(iterator);

    expect(adapter.credits()).toEqual({ usedPercent: 41, periodType: "seven_day" });

    transport.finish({ status: "succeeded" });
    await nextEvent(iterator);
    await nextEvent(iterator);
    await session.close();
  });

  it("shares one account-wide plan-limit cache across concurrent Sessions", async () => {
    const { adapter, transports } = fixture();
    const sessionA = await openSession(adapter);
    const iteratorA = sessionA.outputs[Symbol.asyncIterator]();
    await sessionA.execute(textTurn("session-a"));
    await nextEvent(iteratorA);
    await nextEvent(iteratorA);
    await nextEvent(iteratorA);
    const transportA = transports[0];
    if (!transportA) throw new Error("Fake Claude transport was not created");

    const sessionB = await openSession(adapter);
    const iteratorB = sessionB.outputs[Symbol.asyncIterator]();
    await sessionB.execute(textTurn("session-b"));
    await nextEvent(iteratorB);
    await nextEvent(iteratorB);
    await nextEvent(iteratorB);
    const transportB = transports[1];
    if (!transportB) throw new Error("Fake Claude transport was not created");

    transportA.planLimit({ fiveHour: { utilizationPercent: 33 } });
    await nextEvent(iteratorA);

    // Session B never observed a rate-limit event itself, but reads the same account-wide value.
    expect(adapter.credits()).toEqual({ usedPercent: 33, periodType: "five_hour" });

    transportA.finish({ status: "succeeded" });
    await nextEvent(iteratorA);
    await nextEvent(iteratorA);
    transportB.finish({ status: "succeeded" });
    await nextEvent(iteratorB);
    await nextEvent(iteratorB);
    await sessionA.close();
    await sessionB.close();
  });

  it("reuses one Transport and Native Session for sequential Turns", async () => {
    const { adapter, dependencies, transports } = fixture();
    const session = await openSession(adapter);
    const iterator = session.outputs[Symbol.asyncIterator]();

    await session.execute(textTurn("turn-1"));
    await nextEvent(iterator);
    await nextEvent(iterator);
    await nextEvent(iterator);
    transports[0]?.finish({ status: "succeeded" });
    await nextEvent(iterator);
    await nextEvent(iterator);

    await session.execute(textTurn("turn-2"));
    await nextEvent(iterator);
    await nextEvent(iterator);
    transports[0]?.finish({ status: "succeeded" });
    await nextEvent(iterator);
    await nextEvent(iterator);

    expect(dependencies.createTransport).toHaveBeenCalledOnce();
    expect(transports[0]?.start).toHaveBeenCalledOnce();
    expect(transports[0]?.turns.map(({ text }) => text)).toEqual(["turn-1", "turn-2"]);
    expect(new Set(transports[0]?.turns.map(({ userMessageId }) => userMessageId)).size).toBe(2);
    await session.close();
  });

  it("rejects a concurrent Turn without disturbing the active Turn", async () => {
    const { adapter, transports } = fixture();
    const session = await openSession(adapter);

    await session.execute(textTurn("turn-1"));
    await expect(session.execute(textTurn("turn-2"))).resolves.toMatchObject({
      ok: false,
      error: { code: "sessionBusy" },
    });
    transports[0]?.finish({ status: "succeeded" });
    await session.close();
  });

  it.each(["approve", "stay", "cancel"] as const)(
    "presents ExitPlanMode as an explicit plan review and maps %s to the native permission decision",
    async (choice) => {
      const { adapter, transports } = fixture();
      const session = await openSession(adapter);
      const iterator = session.outputs[Symbol.asyncIterator]();
      await session.execute(textTurn("plan-review"));
      await nextEvent(iterator);
      await nextEvent(iterator);
      await nextEvent(iterator);
      const transport = transports[0];
      if (!transport) throw new Error("Fake Claude transport was not created");
      transport.changePermissionMode("plan");
      await nextEvent(iterator);
      const plan = `# Implementation plan\n${"Read, edit, verify.\n".repeat(100)}`;
      transport.event({
        type: "interaction.requested",
        request: { type: "planApproval", requestId: "exit-plan", plan },
      });
      const planStarted = await nextEvent(iterator);
      expect(planStarted).toMatchObject({
        type: "item.started",
        item: { type: "agentMessage", text: plan },
      });
      if (planStarted.type !== "item.started") throw new Error("Expected plan Item");
      expect(await nextEvent(iterator)).toMatchObject({
        type: "item.completed",
        snapshot: { item: planStarted.item, outcome: { status: "succeeded" } },
      });
      const interaction = await nextInteraction(iterator);
      expect(interaction).toMatchObject({
        type: "question",
        title: "Review plan",
        questions: [
          {
            id: "plan-decision",
            type: "choice",
            multiple: false,
            allowOther: false,
            optional: false,
            options: [
              { value: "stay", label: "Stay in plan mode" },
              { value: "approve", label: "Approve plan and exit plan mode" },
            ],
          },
        ],
      });
      if (interaction.type !== "question") throw new Error("Expected a plan review Question");
      expect(interaction.questions[0]?.prompt).not.toContain(plan);
      expect(interaction.questions[0]?.prompt.length).toBeLessThan(300);
      expect(interaction.questions[0]?.prompt).toContain(
        "restore the permission mode used before planning",
      );
      for (const response of [
        { type: "approval" as const, actionId: "allowOnce" },
        { type: "question" as const, answers: { "plan-decision": ["allowOnce"] } },
        { type: "question" as const, answers: { "plan-decision": ["approve", "stay"] } },
        { type: "question" as const, answers: {} },
      ]) {
        await expect(
          session.execute({
            type: "interaction.respond",
            interactionId: interaction.interactionId,
            response,
          }),
        ).resolves.toMatchObject({ ok: false, error: { code: "invalidRequest" } });
      }
      expect(transport.respondToInteraction).not.toHaveBeenCalled();
      await expect(
        session.execute({
          type: "interaction.respond",
          interactionId: interaction.interactionId,
          response:
            choice === "cancel"
              ? { type: "question", answers: {}, cancelled: true }
              : { type: "question", answers: { "plan-decision": [choice] } },
        }),
      ).resolves.toMatchObject({ ok: true });
      expect(transport.respondToInteraction).toHaveBeenLastCalledWith({
        type: "approval",
        requestId: "exit-plan",
        decision: choice === "approve" ? "allowOnce" : "deny",
      });
      expect(transport.setPermissionMode).not.toHaveBeenCalled();
      expect(await nextEvent(iterator)).toMatchObject({
        type: "interaction.closed",
        interactionId: interaction.interactionId,
      });
      await expect(
        session.execute({
          type: "interaction.respond",
          interactionId: interaction.interactionId,
          response: { type: "question", answers: { "plan-decision": ["approve"] } },
        }),
      ).resolves.toMatchObject({ ok: false, error: { code: "invalidState" } });
      transport.finish({ status: "succeeded" });
      await session.close();
    },
  );

  it("does not offer plan approval when Claude provides no plan text", async () => {
    const { adapter, transports } = fixture();
    const session = await openSession(adapter);
    const iterator = session.outputs[Symbol.asyncIterator]();
    await session.execute(textTurn("missing-plan"));
    await nextEvent(iterator);
    await nextEvent(iterator);
    await nextEvent(iterator);
    transports[0]?.event({
      type: "interaction.requested",
      request: { type: "planApproval", requestId: "exit-plan", plan: null },
    });
    const interaction = await nextInteraction(iterator);
    expect(interaction).toMatchObject({
      type: "question",
      questions: [{ options: [{ value: "stay" }] }],
    });
    if (interaction.type !== "question" || interaction.questions[0]?.type !== "choice")
      throw new Error("Expected plan choice");
    expect(interaction.questions[0].options).toHaveLength(1);
    expect(interaction.questions[0].prompt).toContain("did not provide plan text");
    await expect(
      session.execute({
        type: "interaction.respond",
        interactionId: interaction.interactionId,
        response: { type: "question", answers: { "plan-decision": ["approve"] } },
      }),
    ).resolves.toMatchObject({ ok: false, error: { code: "invalidRequest" } });
    expect(transports[0]?.respondToInteraction).not.toHaveBeenCalled();
    transports[0]?.finish({ status: "succeeded" });
    await session.close();
  });

  it("maps independent native Approvals to bounded Host actions and exact responses", async () => {
    const { adapter, transports } = fixture();
    const session = await openSession(adapter);
    const iterator = session.outputs[Symbol.asyncIterator]();

    await session.execute(textTurn("approvals"));
    await nextEvent(iterator);
    await nextEvent(iterator);
    await nextEvent(iterator);
    transports[0]?.approval({
      type: "approval",
      requestId: "transport-approval-1",
      title: "Allow Edit?",
      description: "One-shot edit permission",
    });
    transports[0]?.approval({
      type: "approval",
      requestId: "transport-approval-2",
      title: "Allow Bash?",
    });
    const allowInteraction = await nextInteraction(iterator);
    const denyInteraction = await nextInteraction(iterator);
    expect(allowInteraction).toMatchObject({
      type: "approval",
      title: "Allow Edit?",
      description: "One-shot edit permission",
      subject: { type: "nativeAction" },
      actions: [
        { id: "allowOnce", label: "Allow once", effect: "allowOnce" },
        { id: "deny", label: "Deny", effect: "deny" },
      ],
    });
    expect(denyInteraction).toMatchObject({ type: "approval", title: "Allow Bash?" });
    expect(allowInteraction.interactionId).not.toBe(denyInteraction.interactionId);
    expect(JSON.stringify(allowInteraction)).not.toContain("transport-approval-1");

    await expect(
      session.execute({
        type: "interaction.respond",
        interactionId: allowInteraction.interactionId,
        response: { type: "question", answers: {}, cancelled: true },
      }),
    ).resolves.toMatchObject({ ok: false, error: { code: "invalidRequest" } });
    await expect(
      session.execute({
        type: "interaction.respond",
        interactionId: allowInteraction.interactionId,
        response: { type: "approval", actionId: "allowForSession" },
      }),
    ).resolves.toMatchObject({ ok: false, error: { code: "invalidRequest" } });

    await expect(
      session.execute({
        type: "interaction.respond",
        interactionId: denyInteraction.interactionId,
        response: { type: "approval", actionId: "deny" },
      }),
    ).resolves.toEqual({ ok: true, value: { accepted: true } });
    expect(transports[0]?.respondToInteraction).toHaveBeenLastCalledWith({
      type: "approval",
      requestId: "transport-approval-2",
      decision: "deny",
    });
    expect(await nextEvent(iterator)).toMatchObject({
      type: "interaction.closed",
      interactionId: denyInteraction.interactionId,
      reason: "responded",
    });

    await expect(
      session.execute({
        type: "interaction.respond",
        interactionId: allowInteraction.interactionId,
        response: { type: "approval", actionId: "allowOnce" },
      }),
    ).resolves.toEqual({ ok: true, value: { accepted: true } });
    expect(transports[0]?.respondToInteraction).toHaveBeenLastCalledWith({
      type: "approval",
      requestId: "transport-approval-1",
      decision: "allowOnce",
    });
    expect(await nextEvent(iterator)).toMatchObject({
      type: "interaction.closed",
      interactionId: allowInteraction.interactionId,
      reason: "responded",
    });
    await expect(
      session.execute({
        type: "interaction.respond",
        interactionId: allowInteraction.interactionId,
        response: { type: "approval", actionId: "allowOnce" },
      }),
    ).resolves.toMatchObject({ ok: false, error: { code: "invalidState" } });

    transports[0]?.finish({ status: "succeeded" });
    await nextEvent(iterator);
    await nextEvent(iterator);
    await session.close();
  });

  it("maps declared native suggestion scopes without exposing suggestions", async () => {
    const { adapter, transports } = fixture();
    const session = await openSession(adapter);
    const iterator = session.outputs[Symbol.asyncIterator]();

    await session.execute(textTurn("approval-scopes"));
    await nextEvent(iterator);
    await nextEvent(iterator);
    await nextEvent(iterator);
    transports[0]?.approval({
      type: "approval",
      requestId: "session-approval",
      title: "Allow Edit?",
      suggestedScope: "session",
    });
    transports[0]?.approval({
      type: "approval",
      requestId: "always-approval",
      title: "Allow Bash?",
      suggestedScope: "always",
    });
    const sessionInteraction = await nextInteraction(iterator);
    const alwaysInteraction = await nextInteraction(iterator);
    expect(sessionInteraction).toMatchObject({
      type: "approval",
      actions: expect.arrayContaining([
        {
          id: "allowForSession",
          label: "Allow this conversation",
          effect: "allowForSession",
        },
      ]),
    });
    expect(alwaysInteraction).toMatchObject({
      type: "approval",
      actions: expect.arrayContaining([
        { id: "allowAlways", label: "Always allow", effect: "allowAlways" },
      ]),
    });
    expect(JSON.stringify([sessionInteraction, alwaysInteraction])).not.toContain(
      "session-approval",
    );

    await expect(
      session.execute({
        type: "interaction.respond",
        interactionId: sessionInteraction.interactionId,
        response: { type: "approval", actionId: "allowAlways" },
      }),
    ).resolves.toMatchObject({ ok: false, error: { code: "invalidRequest" } });
    await session.execute({
      type: "interaction.respond",
      interactionId: sessionInteraction.interactionId,
      response: { type: "approval", actionId: "allowForSession" },
    });
    expect(transports[0]?.respondToInteraction).toHaveBeenLastCalledWith({
      type: "approval",
      requestId: "session-approval",
      decision: "allowForSession",
    });
    await nextEvent(iterator);
    await session.execute({
      type: "interaction.respond",
      interactionId: alwaysInteraction.interactionId,
      response: { type: "approval", actionId: "allowAlways" },
    });
    expect(transports[0]?.respondToInteraction).toHaveBeenLastCalledWith({
      type: "approval",
      requestId: "always-approval",
      decision: "allowAlways",
    });
    await nextEvent(iterator);

    transports[0]?.finish({ status: "succeeded" });
    await nextEvent(iterator);
    await nextEvent(iterator);
    await session.close();
  });

  it("closes a pending Approval before Session-close Turn terminals", async () => {
    const { adapter, transports } = fixture();
    const session = await openSession(adapter);
    const iterator = session.outputs[Symbol.asyncIterator]();

    await session.execute(textTurn("close-approval"));
    await nextEvent(iterator);
    await nextEvent(iterator);
    await nextEvent(iterator);
    transports[0]?.approval({
      type: "approval",
      requestId: "close-approval-request",
      title: "Allow pending action?",
    });
    const interaction = await nextInteraction(iterator);

    await session.close();
    const terminalEvents = [];
    for (;;) {
      const output = await iterator.next();
      if (output.done) break;
      if (output.value.kind === "event") terminalEvents.push(output.value.event);
    }
    const closedIndex = terminalEvents.findIndex(
      (event) =>
        event.type === "interaction.closed" && event.interactionId === interaction.interactionId,
    );
    const turnIndex = terminalEvents.findIndex((event) => event.type === "turn.completed");
    expect(closedIndex).toBeGreaterThanOrEqual(0);
    expect(closedIndex).toBeLessThan(turnIndex);
    expect(
      terminalEvents.filter(
        (event) =>
          event.type === "interaction.closed" && event.interactionId === interaction.interactionId,
      ),
    ).toHaveLength(1);
    expect(transports[0]?.close).toHaveBeenCalledOnce();
  });

  it("round-trips native multiple, multi-select, and Other Questions then continues", async () => {
    const { adapter, transports } = fixture();
    const session = await openSession(adapter);
    const iterator = session.outputs[Symbol.asyncIterator]();

    await session.execute(textTurn("question"));
    await nextEvent(iterator);
    await nextEvent(iterator);
    await nextEvent(iterator);
    transports[0]?.question({
      type: "question",
      requestId: "question-request",
      questions: [
        {
          question: "Which path?",
          header: "Path",
          options: [
            { label: "Alpha", description: "First" },
            { label: "Beta", description: "Second" },
          ],
          multiSelect: false,
        },
        {
          question: "Which features?",
          header: "Features",
          options: [
            { label: "Search", description: "Enable search" },
            { label: "Export", description: "Enable export" },
          ],
          multiSelect: true,
        },
      ],
    });
    const interaction = await nextInteraction(iterator);
    expect(interaction).toMatchObject({
      type: "question",
      title: "Claude Code",
      questions: [
        {
          id: "question-1",
          type: "choice",
          multiple: false,
          allowOther: true,
          options: [{ value: "Alpha", description: "First" }, { value: "Beta" }],
        },
        {
          id: "question-2",
          type: "choice",
          multiple: true,
          allowOther: true,
        },
      ],
    });
    await expect(
      session.execute({
        type: "interaction.respond",
        interactionId: interaction.interactionId,
        response: { type: "question", answers: { "question-1": ["Alpha"] } },
      }),
    ).resolves.toMatchObject({ ok: false, error: { code: "invalidRequest" } });
    await expect(
      session.execute({
        type: "interaction.respond",
        interactionId: interaction.interactionId,
        response: {
          type: "question",
          answers: {
            "question-1": ["Alpha"],
            "question-2": ["Search", "Custom feature"],
          },
        },
      }),
    ).resolves.toEqual({ ok: true, value: { accepted: true } });
    expect(transports[0]?.respondToInteraction).toHaveBeenCalledWith({
      type: "question",
      requestId: "question-request",
      answers: {
        "Which path?": "Alpha",
        "Which features?": "Search, Custom feature",
      },
    });
    expect(await nextEvent(iterator)).toMatchObject({
      type: "interaction.closed",
      interactionId: interaction.interactionId,
      reason: "responded",
    });
    await expect(
      session.execute({
        type: "interaction.respond",
        interactionId: interaction.interactionId,
        response: { type: "question", answers: {}, cancelled: true },
      }),
    ).resolves.toMatchObject({ ok: false, error: { code: "invalidState" } });
    transports[0]?.finish({ status: "succeeded" });
    await nextEvent(iterator);
    await nextEvent(iterator);

    await session.execute(textTurn("continued"));
    await nextEvent(iterator);
    await nextEvent(iterator);
    transports[0]?.delta("continued");
    await nextEvent(iterator);
    transports[0]?.finish({ status: "succeeded" });
    await nextEvent(iterator);
    await nextEvent(iterator);
    expect(transports[0]?.start).toHaveBeenCalledOnce();
    await session.close();
  });

  it("maps Desktop dismissal to native Question cancellation", async () => {
    const { adapter, transports } = fixture();
    const session = await openSession(adapter);
    const iterator = session.outputs[Symbol.asyncIterator]();

    await session.execute(textTurn("dismissed"));
    await nextEvent(iterator);
    await nextEvent(iterator);
    await nextEvent(iterator);
    transports[0]?.question({
      type: "question",
      requestId: "dismiss-request",
      questions: [
        {
          question: "Continue?",
          header: "Continue",
          options: [
            { label: "Yes", description: "Continue" },
            { label: "No", description: "Stop" },
          ],
          multiSelect: false,
        },
      ],
    });
    const interaction = await nextInteraction(iterator);
    await expect(
      session.execute({
        type: "interaction.respond",
        interactionId: interaction.interactionId,
        response: { type: "question", answers: {}, cancelled: true },
      }),
    ).resolves.toEqual({ ok: true, value: { accepted: true } });
    expect(transports[0]?.respondToInteraction).toHaveBeenCalledWith({
      type: "question",
      requestId: "dismiss-request",
      cancelled: true,
    });
    expect(await nextEvent(iterator)).toMatchObject({
      type: "interaction.closed",
      reason: "cancelled",
    });
    transports[0]?.finish({ status: "succeeded" });
    await nextEvent(iterator);
    await nextEvent(iterator);
    await session.close();
  });

  it("maps proven cancellation and continues on the same Transport", async () => {
    const { adapter, transports } = fixture();
    const session = await openSession(adapter);
    const iterator = session.outputs[Symbol.asyncIterator]();

    await session.execute(textTurn("cancelled"));
    await nextEvent(iterator);
    await nextEvent(iterator);
    await nextEvent(iterator);
    transports[0]?.approval({
      type: "approval",
      requestId: "cancel-request",
      title: "Allow pending native action?",
    });
    const cancelledInteraction = await nextInteraction(iterator);
    const cancel = {
      type: "turn.cancel" as const,
      turnId: hostTurnIdSchema.parse("cancelled"),
    };
    await expect(session.execute(cancel)).resolves.toEqual({
      ok: true,
      value: { cancellationRequested: true },
    });
    await expect(session.execute(cancel)).resolves.toEqual({
      ok: true,
      value: { cancellationRequested: true },
    });
    expect(transports[0]?.abort).toHaveBeenCalledOnce();
    transports[0]?.event({
      type: "interaction.closed",
      requestId: "cancel-request",
      reason: "cancelled",
    });
    expect(await nextEvent(iterator)).toMatchObject({
      type: "interaction.closed",
      interactionId: cancelledInteraction.interactionId,
      reason: "cancelled",
    });
    transports[0]?.finish({ status: "cancelled", reason: "aborted_streaming" });
    expect(await nextEvent(iterator)).toMatchObject({
      type: "item.completed",
      snapshot: { outcome: { status: "cancelled" } },
    });
    expect(await nextEvent(iterator)).toMatchObject({
      type: "turn.completed",
      outcome: { status: "cancelled" },
    });

    await expect(session.execute(textTurn("continued"))).resolves.toMatchObject({ ok: true });
    await nextEvent(iterator);
    await nextEvent(iterator);
    transports[0]?.finish({ status: "succeeded" });
    await nextEvent(iterator);
    await nextEvent(iterator);
    expect(transports).toHaveLength(1);
    await session.close();
  });

  it("kills a hung interrupt and continues on a resumed Transport", async () => {
    const { adapter, dependencies, transports } = fixture({ cancelTimeoutMs: 20 });
    const session = await openSession(adapter);
    const iterator = session.outputs[Symbol.asyncIterator]();

    await session.execute(textTurn("hung"));
    expect((await nextEvent(iterator)).type).toBe("session.state.changed");
    expect((await nextEvent(iterator)).type).toBe("turn.started");
    expect((await nextEvent(iterator)).type).toBe("item.started");
    transports[0]?.abort.mockImplementation(async () => new Promise(() => undefined));

    await expect(
      session.execute({ type: "turn.cancel", turnId: hostTurnIdSchema.parse("hung") }),
    ).resolves.toEqual({
      ok: true,
      value: { cancellationRequested: true },
    });
    expect(await nextEvent(iterator)).toMatchObject({
      type: "item.completed",
      snapshot: { outcome: { status: "cancelled" } },
    });
    expect(await nextEvent(iterator)).toMatchObject({
      type: "turn.completed",
      outcome: { status: "cancelled", reason: "Cancelled by user" },
    });
    expect(transports[0]?.close).toHaveBeenCalled();

    await expect(session.execute(textTurn("after-kill"))).resolves.toMatchObject({ ok: true });
    expect(transports).toHaveLength(2);
    expect(dependencies.createTransport).toHaveBeenLastCalledWith(
      expect.objectContaining({ openMode: "resume" }),
    );
    expect((await nextEvent(iterator)).type).toBe("session.state.changed");
    expect((await nextEvent(iterator)).type).toBe("turn.started");
    expect((await nextEvent(iterator)).type).toBe("item.started");
    transports[1]?.finish({ status: "succeeded" });
    expect((await nextEvent(iterator)).type).toBe("item.completed");
    expect((await nextEvent(iterator)).type).toBe("turn.completed");
    await session.close();
  });

  it("escalates an acked interrupt that never ends the Turn", async () => {
    const { adapter, transports } = fixture({ cancelTimeoutMs: 20 });
    const session = await openSession(adapter);
    const iterator = session.outputs[Symbol.asyncIterator]();

    await session.execute(textTurn("acked"));
    expect((await nextEvent(iterator)).type).toBe("session.state.changed");
    expect((await nextEvent(iterator)).type).toBe("turn.started");
    expect((await nextEvent(iterator)).type).toBe("item.started");

    await expect(
      session.execute({ type: "turn.cancel", turnId: hostTurnIdSchema.parse("acked") }),
    ).resolves.toEqual({
      ok: true,
      value: { cancellationRequested: true },
    });
    expect(transports[0]?.abort).toHaveBeenCalledOnce();
    expect(await nextEvent(iterator)).toMatchObject({
      type: "item.completed",
      snapshot: { outcome: { status: "cancelled" } },
    });
    expect(await nextEvent(iterator)).toMatchObject({
      type: "turn.completed",
      outcome: { status: "cancelled", reason: "Cancelled by user" },
    });
    expect(transports[0]?.close).toHaveBeenCalled();

    await expect(session.execute(textTurn("after-escalate"))).resolves.toMatchObject({ ok: true });
    expect(transports).toHaveLength(2);
    expect((await nextEvent(iterator)).type).toBe("session.state.changed");
    expect((await nextEvent(iterator)).type).toBe("turn.started");
    expect((await nextEvent(iterator)).type).toBe("item.started");
    transports[1]?.finish({ status: "succeeded" });
    expect((await nextEvent(iterator)).type).toBe("item.completed");
    expect((await nextEvent(iterator)).type).toBe("turn.completed");
    await session.close();
  });

  it("keeps an escalated cancellation busy until the old Transport closes", async () => {
    const { adapter, transports } = fixture({ cancelTimeoutMs: 10 });
    const session = await openSession(adapter);
    const events: HarnessOutput[] = [];
    const consuming = (async () => {
      for await (const output of session.outputs) events.push(output);
    })();
    await session.execute(textTurn("retiring"));
    const transport = transports[0];
    if (!transport) throw new Error("Expected an active Transport");
    const stopped = Promise.withResolvers<undefined>();
    transport.close.mockImplementation(() => stopped.promise);
    await session.execute({ type: "turn.cancel", turnId: hostTurnIdSchema.parse("retiring") });
    await vi.waitFor(() => expect(transport.close).toHaveBeenCalled());
    // A late cancelled frame also does not prove that owned processes have exited.
    transport.finish({ status: "cancelled", reason: "aborted_streaming" });
    await Promise.resolve();
    try {
      await expect(session.readSnapshot()).resolves.toMatchObject({
        ok: false,
        error: { code: "sessionBusy" },
      });
      expect(
        events.some((output) => output.kind === "event" && output.event.type === "turn.completed"),
      ).toBe(false);
      await expect(session.execute(textTurn("too-early"))).resolves.toMatchObject({
        ok: false,
        error: { code: "sessionBusy" },
      });
      expect(transports).toHaveLength(1);
    } finally {
      stopped.resolve(undefined);
      await session.close();
      await consuming;
    }
  });

  it("does not confirm Session close while a hard-cancelled Transport is still stopping", async () => {
    const { adapter, transports } = fixture({ cancelTimeoutMs: 10 });
    const session = await openSession(adapter);
    await session.execute(textTurn("retiring-close"));
    const transport = transports[0];
    if (!transport) throw new Error("Expected an active Transport");
    const stopped = Promise.withResolvers<undefined>();
    transport.close.mockImplementation(() => stopped.promise);
    await session.execute({
      type: "turn.cancel",
      turnId: hostTurnIdSchema.parse("retiring-close"),
    });
    await vi.waitFor(() => expect(transport.close).toHaveBeenCalled());
    let closed = false;
    const closing = session.close().then(() => {
      closed = true;
    });
    try {
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(closed).toBe(false);
    } finally {
      stopped.resolve(undefined);
      await closing;
    }
  });

  it("waits on the same native close after a Session close times out", async () => {
    const { adapter, transports } = fixture({ closeTimeoutMs: 10 });
    const session = await openSession(adapter);
    await session.execute(textTurn("timed-out-close"));
    const transport = transports[0];
    if (!transport) throw new Error("Expected an active Transport");
    const stopped = Promise.withResolvers<undefined>();
    // An overlapping close would return success even though native cleanup is still pending.
    transport.close.mockReturnValueOnce(stopped.promise).mockResolvedValue(undefined);
    try {
      await expect(session.close()).rejects.toThrow("could not stop safely");
      await expect(session.close()).rejects.toThrow("could not stop safely");
    } finally {
      stopped.resolve(undefined);
      await session.close();
    }
  });

  it("bounds the Windows Session settle headroom by an explicit close timeout", async () => {
    // Windows adds headroom over the shutdown budget so the Transport's own failure surfaces
    // instead of a generic timeout. The headroom never exceeds the budget itself: a fixed 2s
    // would swamp an explicit short timeout.
    const original = Object.getOwnPropertyDescriptor(process, "platform");
    Object.defineProperty(process, "platform", { value: "win32", configurable: true });
    try {
      const { adapter, transports } = fixture({ closeTimeoutMs: 20 });
      const session = await openSession(adapter);
      await session.execute(textTurn("windows-close-budget"));
      const transport = transports[0];
      if (!transport) throw new Error("Expected an active Transport");
      const stopped = Promise.withResolvers<undefined>();
      transport.close.mockReturnValue(stopped.promise);
      vi.useFakeTimers();
      const closing = session.close();
      let settled = false;
      void closing.then(
        () => {
          settled = true;
        },
        () => {
          settled = true;
        },
      );
      await vi.advanceTimersByTimeAsync(39);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await expect(closing).rejects.toThrow("Claude Code Session close timed out");
      stopped.resolve(undefined);
      await session.close();
    } finally {
      vi.useRealTimers();
      if (original) Object.defineProperty(process, "platform", original);
    }
  });

  it("retains a failed hard-cancel Transport and retries shutdown without allowing reuse", async () => {
    const { adapter, transports } = fixture({ cancelTimeoutMs: 10 });
    const session = await openSession(adapter);
    const events: HarnessOutput[] = [];
    const consuming = (async () => {
      for await (const output of session.outputs) events.push(output);
    })();
    await session.execute(textTurn("failed-close"));
    const transport = transports[0];
    if (!transport) throw new Error("Expected an active Transport");
    transport.close.mockRejectedValue(new Error("native process remains alive"));
    await session.execute({ type: "turn.cancel", turnId: hostTurnIdSchema.parse("failed-close") });
    await vi.waitFor(() => expect(transport.close).toHaveBeenCalled());
    await expect(session.execute(textTurn("unsafe-retry"))).resolves.toMatchObject({ ok: false });
    expect(transports).toHaveLength(1);
    await expect(session.close()).rejects.toThrow("could not stop safely");
    await consuming;
    expect(
      events.some((output) => output.kind === "event" && output.event.type === "session.faulted"),
    ).toBe(true);

    const rechecked = Promise.withResolvers<undefined>();
    transport.close.mockReturnValue(rechecked.promise);
    const confirmed = session.close();
    expect(session.close()).toBe(confirmed);
    await expect(session.execute(textTurn("still-unsafe"))).resolves.toMatchObject({ ok: false });
    rechecked.resolve(undefined);
    await expect(confirmed).resolves.toBeUndefined();
    expect(session.close()).toBe(confirmed);
    await expect(session.readSnapshot()).resolves.toMatchObject({ ok: false });
  });

  it("maps failed native results without faulting a reusable Session", async () => {
    const { adapter, transports } = fixture();
    const session = await openSession(adapter);
    const iterator = session.outputs[Symbol.asyncIterator]();

    await session.execute(textTurn("failed"));
    await nextEvent(iterator);
    await nextEvent(iterator);
    await nextEvent(iterator);
    transports[0]?.finish({ status: "failed", kind: "authentication" });
    expect(await nextEvent(iterator)).toMatchObject({
      type: "item.completed",
      snapshot: { outcome: { status: "failed", error: { code: "authenticationRequired" } } },
    });
    expect(await nextEvent(iterator)).toMatchObject({
      type: "turn.completed",
      outcome: { status: "failed", error: { code: "authenticationRequired" } },
    });
    await expect(session.execute(textTurn("retry"))).resolves.toMatchObject({ ok: true });
    transports[0]?.finish({ status: "succeeded" });
    await session.close();
  });

  it("projects rate-limit, quota-exhausted (with resetsAt), and billing failures without faulting", async () => {
    const { adapter, transports } = fixture();
    const session = await openSession(adapter);
    const iterator = session.outputs[Symbol.asyncIterator]();
    const cases = [
      {
        terminal: { status: "failed" as const, kind: "rateLimited" as const },
        expected: {
          code: "rateLimited",
          message: "Claude Code rate limit reached",
          retryable: true,
        },
      },
      {
        terminal: {
          status: "failed" as const,
          kind: "quotaExhausted" as const,
          resetsAtUnix: 1_787_674_200,
        },
        expected: {
          code: "quotaExhausted",
          message: "Claude Code usage limit reached (resets at 2026-08-25T16:10:00.000Z)",
          retryable: true,
          resetsAt: "2026-08-25T16:10:00.000Z",
        },
      },
      {
        terminal: { status: "failed" as const, kind: "billing" as const },
        expected: {
          code: "quotaExhausted",
          message: "Claude Code billing or credit limit reached",
          retryable: false,
        },
      },
    ];

    for (const [index, entry] of cases.entries()) {
      await session.execute(textTurn(`limit-${index}`));
      if (index === 0) await nextEvent(iterator);
      await nextEvent(iterator);
      await nextEvent(iterator);
      transports[0]?.finish(entry.terminal);
      expect(await nextEvent(iterator)).toMatchObject({
        type: "item.completed",
        snapshot: { outcome: { status: "failed", error: entry.expected } },
      });
      expect(await nextEvent(iterator)).toMatchObject({
        type: "turn.completed",
        outcome: { status: "failed", error: entry.expected },
      });
    }
    await expect(session.execute(textTurn("after-limits"))).resolves.toMatchObject({ ok: true });
    transports[0]?.finish({ status: "succeeded" });
    await session.close();
  });

  it("finalizes an active Turn before a Query fault", async () => {
    const { adapter, transports } = fixture();
    const session = await openSession(adapter);
    const iterator = session.outputs[Symbol.asyncIterator]();

    await session.execute(textTurn("faulted"));
    await nextEvent(iterator);
    await nextEvent(iterator);
    await nextEvent(iterator);
    transports[0]?.approval({
      type: "approval",
      requestId: "fault-request",
      title: "Allow pending native action?",
    });
    await nextInteraction(iterator);
    transports[0]?.fault(new Error("synthetic Query fault"));

    expect(await nextEvent(iterator)).toMatchObject({
      type: "interaction.closed",
      reason: "cancelled",
    });
    expect((await nextEvent(iterator)).type).toBe("item.completed");
    expect((await nextEvent(iterator)).type).toBe("turn.completed");
    expect(await nextEvent(iterator)).toMatchObject({
      type: "session.faulted",
      error: { code: "processExited" },
    });
    await expect(iterator.next()).resolves.toEqual({ done: true, value: undefined });
  });

  it("rejects missing installation before acceptance without outputs", async () => {
    const dependencies: ClaudeAdapterDependencies = {
      randomUUID: () => "claude-id",
      bypassPermissionsAvailable: () => true,
      inspectInstallation: () => undefined,
      createInspector: () => ({
        inspect: async () => ({
          models: [],
          canSelectModel: false,
          canSelectPermissionMode: false,
        }),
        close: async () => undefined,
      }),
      deleteSession: async () => undefined,
      forkSession: async () => ({ sessionId: "derived-session" }),
      getSessionInfo: async () => ({ cwd: "/synthetic" }),
      readSessionMessages: async () => [],
      readSubagentMessages: async () => [],
      createTransport: () => ({
        sessionId: "claude-id",
        steer: async () => undefined,
        setAutonomousTurnHandler: () => undefined,
        setIdleTurnHandler: () => undefined,
        setThreadEventHandler: () => undefined,
        setIdleLive: () => undefined,
        hasBackgroundTasks: () => false,
        stopBackgroundTask: async () => undefined,
        stopTasks: async () => undefined,
        start: async () => {
          throw new ClaudeCodeExecutableError("Claude Code is not installed");
        },
        getContextUsage: async () => null,
        getPermissionMode: () => "default",
        setModel: async () => undefined,
        setThinkingOption: async () => undefined,
        setPermissionMode: async () => undefined,
        compact: async () => ({ status: "succeeded" }),
        init: async () => ({ status: "succeeded" }),
        recap: async () => ({ status: "succeeded" }),
        runTurn: async () => ({ status: "succeeded" }),
        respondToInteraction: async () => undefined,
        abort: async () => undefined,
        abortContinuation: async () => undefined,
        close: async () => undefined,
      }),
    };
    const adapter = new ClaudeCodeAdapter({}, dependencies);
    const session = await openSession(adapter);
    const iterator = session.outputs[Symbol.asyncIterator]();

    await expect(session.execute(textTurn("missing"))).resolves.toMatchObject({
      ok: false,
      error: { code: "notInstalled" },
    });
    await session.close();
    // Only the empty usage history of the new Session precedes the end of outputs.
    await expect(nextOutput(iterator)).resolves.toEqual({ done: true, value: undefined });
  });

  it("closes an in-flight Inspector before Adapter close resolves", async () => {
    const { adapter, dependencies } = fixture();
    const pending = deferred<{
      models: unknown[];
      canSelectModel: boolean;
      canSelectPermissionMode: boolean;
    }>();
    const close = vi.fn(async () => {
      pending.resolve({
        models: [],
        canSelectModel: false,
        canSelectPermissionMode: false,
      });
    });
    vi.mocked(dependencies.createInspector).mockReturnValueOnce({
      inspect: () => pending.promise,
      close,
    });

    const inspecting = adapter.inspect({ cwd: "/closing" });
    await expect(adapter.close()).resolves.toBeUndefined();
    await expect(inspecting).resolves.toMatchObject({
      status: "unavailable",
      error: { code: "unavailable", retryable: false },
    });
    expect(close).toHaveBeenCalled();
    await expect(adapter.inspect()).resolves.toMatchObject({
      status: "unavailable",
      error: { code: "invalidState" },
    });
  });

  it("closes all Sessions idempotently", async () => {
    const { adapter } = fixture();
    await openSession(adapter);
    await openSession(adapter);

    await expect(Promise.all([adapter.close(), adapter.close()])).resolves.toEqual([
      undefined,
      undefined,
    ]);
  });
});

async function nextOutputMatching(
  iterator: AsyncIterator<HarnessOutput>,
  predicate: (output: HarnessOutput) => boolean,
): Promise<HarnessOutput[]> {
  const outputs: HarnessOutput[] = [];
  for (;;) {
    const output = await iterator.next();
    if (output.done) throw new Error("Harness output ended unexpectedly");
    outputs.push(output.value);
    if (predicate(output.value)) return outputs;
  }
}

const eventOutputs = (outputs: HarnessOutput[]) =>
  outputs.flatMap((output) => (output.kind === "event" ? [output.event] : []));

describe("Claude Code Ultracode selection", () => {
  const ultracode = harnessThinkingOptionIdSchema.parse("ultracode");

  it("aborts the message and keeps Ultracode selected when Claude Code rejects it at startup", async () => {
    const { adapter, dependencies, transports } = fixture();
    const createTransport = dependencies.createTransport;
    vi.mocked(createTransport).mockImplementation((input) => {
      const transport = new FakeClaudeTransport(
        input.sessionId,
        input.permissionMode,
        input.onPermissionModeChanged,
        input.onPlanLimit,
      );
      transport.start.mockRejectedValueOnce(
        new ClaudeUltracodeUnavailableError("workflowsDisabled"),
      );
      transports.push(transport);
      return transport;
    });
    const session = await openSession(adapter);
    await expect(
      session.execute({ type: "thinking.select", thinkingOptionId: ultracode }),
    ).resolves.toEqual({ ok: true, value: { completed: true } });

    for (const turn of ["first", "second"]) {
      await expect(session.execute(textTurn(turn))).resolves.toEqual({
        ok: false,
        error: {
          code: "configurationRequired",
          message: expect.stringContaining("Dynamic workflows"),
          retryable: true,
        },
      });
    }
    expect(vi.mocked(createTransport).mock.calls.map(([input]) => input.thinkingOptionId)).toEqual([
      ultracode,
      ultracode,
    ]);
    expect(transports.every((transport) => transport.turns.length === 0)).toBe(true);
    await session.close();
  });

  it("keeps the confirmed option when a live switch to Ultracode is rejected", async () => {
    const { adapter, transports } = fixture();
    const session = await openSession(adapter);
    const iterator = session.outputs[Symbol.asyncIterator]();
    await session.execute(textTurn("start"));
    await nextEvent(iterator);
    await nextEvent(iterator);
    await nextEvent(iterator);
    const transport = transports[0];
    if (!transport) throw new Error("Fake Claude transport was not created");
    transport.finish({ status: "succeeded" });
    await nextEvent(iterator);
    await nextEvent(iterator);

    transport.setThinkingOption.mockRejectedValueOnce(
      new ClaudeUltracodeUnavailableError("unsupportedVersion"),
    );
    await expect(
      session.execute({ type: "thinking.select", thinkingOptionId: ultracode }),
    ).resolves.toEqual({
      ok: false,
      error: {
        code: "unsupported",
        message: expect.stringContaining("2.1.154"),
        retryable: false,
      },
    });
    transport.setModel.mockRejectedValueOnce(
      new ClaudeUltracodeUnavailableError("modelUnsupported"),
    );
    await expect(
      session.execute({ type: "model.select", model: encodeClaudeModelRef("haiku") }),
    ).resolves.toMatchObject({ ok: false, error: { code: "unsupported" } });
    await expect(
      session.execute({
        type: "thinking.select",
        thinkingOptionId: harnessThinkingOptionIdSchema.parse("high"),
      }),
    ).resolves.toEqual({ ok: true, value: { completed: true } });
    // Neither rejected selection was published.
    expect(await nextEvent(iterator)).toMatchObject({
      type: "session.state.changed",
      state: { effectiveThinkingOptionId: "high", effectiveModel: CLAUDE_DEFAULT_MODEL_REF },
    });
    await session.close();
  });
});

describe("Claude Code Workflow runs", () => {
  async function launchWorkflow(options: ClaudeCodeAdapterOptions = {}) {
    const { adapter, transports } = fixture(options);
    const session = await openSession(adapter);
    const iterator = session.outputs[Symbol.asyncIterator]();
    await session.execute(textTurn("run a workflow"));
    await nextEvent(iterator);
    await nextEvent(iterator);
    await nextEvent(iterator);
    const transport = transports[0];
    if (!transport) throw new Error("Fake Claude transport was not created");
    transport.event({ type: "workflow.started", callId: "workflow-call" });
    transport.event({
      type: "workflow.updated",
      callId: "workflow-call",
      taskId: "workflow-task",
      description: "Count lines",
    });
    const started = eventOutputs(
      await nextOutputMatching(
        iterator,
        (output) =>
          output.kind === "event" &&
          output.event.type === "item.started" &&
          output.event.item.type === "subagentDelegation",
      ),
    ).at(-1);
    expect(started).toMatchObject({
      type: "item.started",
      item: {
        type: "subagentDelegation",
        operation: "spawn",
        prompt: "Count lines",
        subagents: [],
      },
    });
    transport.event({
      type: "workflow.launched",
      callId: "workflow-call",
      isError: false,
      background: true,
      taskId: "workflow-task",
    });
    transport.event({
      type: "workflow.updated",
      callId: "workflow-call",
      agents: [
        {
          index: 1,
          label: "count:a.txt",
          state: "running",
          agentId: "agent-a",
          phaseTitle: "Count",
        },
      ],
    });
    expect(await nextEvent(iterator)).toMatchObject({
      type: "item.updated",
      update: {
        type: "subagents.replace",
        subagents: [
          {
            subagentId: "workflow-call:1",
            nativeSubagentId: "agent-a",
            description: "count:a.txt",
            role: "Count",
            status: "running",
          },
        ],
      },
    });
    expect(await nextEvent(iterator)).toEqual({
      type: "subagent.transcript.changed",
      nativeSubagentId: "agent-a",
    });
    return { iterator, session, transport };
  }

  it("holds the Turn for a launched run and keeps agent approvals answerable", async () => {
    const { iterator, session, transport } = await launchWorkflow();
    transport.event({
      type: "interaction.requested",
      request: { type: "approval", requestId: "agent-approval", title: "count:a.txt: Bash" },
      agentScoped: true,
    });
    const interaction = await nextInteraction(iterator);
    expect(interaction).toMatchObject({ type: "approval", title: "count:a.txt: Bash" });
    transport.delta("The workflow is running", "root-1");
    transport.event({ type: "message.completed", messageId: "root-1" });
    transport.finish({ status: "succeeded" });
    const rootOutputs = eventOutputs(
      await nextOutputMatching(
        iterator,
        (output) =>
          output.kind === "event" &&
          output.event.type === "item.completed" &&
          output.event.snapshot.item.type === "agentMessage",
      ),
    );
    expect(rootOutputs.some(({ type }) => type === "interaction.closed")).toBe(false);
    await expect(session.execute(textTurn("follow-up"))).resolves.toMatchObject({
      ok: false,
      error: { code: "sessionBusy" },
    });

    // Agent activity during the held Turn refreshes the running agent's transcript.
    transport.event({ type: "workflow.activity", callId: "workflow-call" });
    expect(await nextEvent(iterator)).toEqual({
      type: "subagent.transcript.changed",
      nativeSubagentId: "agent-a",
    });
    await expect(
      session.execute({
        type: "interaction.respond",
        interactionId: interaction.interactionId,
        response: { type: "approval", actionId: "allowOnce" },
      }),
    ).resolves.toMatchObject({ ok: true });
    expect(transport.respondToInteraction).toHaveBeenLastCalledWith({
      type: "approval",
      requestId: "agent-approval",
      decision: "allowOnce",
    });
    expect(await nextEvent(iterator)).toMatchObject({
      type: "interaction.closed",
      interactionId: interaction.interactionId,
      reason: "responded",
    });

    transport.event({
      type: "subagent.settled",
      nativeSubagentId: "workflow-task",
      callId: "workflow-call",
      status: "completed",
      resultSummary: "Count lines",
    });
    expect(await nextEvent(iterator)).toMatchObject({
      type: "item.completed",
      snapshot: {
        outcome: { status: "succeeded" },
        item: {
          type: "subagentDelegation",
          subagents: [{ nativeSubagentId: "agent-a", status: "completed" }],
        },
      },
    });
    expect(await nextEvent(iterator)).toEqual({
      type: "subagent.transcript.changed",
      nativeSubagentId: "agent-a",
    });

    transport.delta("Total: 3 lines", "continuation-1");
    transport.event({ type: "message.completed", messageId: "continuation-1" });
    transport.finish({ status: "succeeded" });
    const completion = eventOutputs(
      await nextOutputMatching(
        iterator,
        (output) => output.kind === "event" && output.event.type === "turn.completed",
      ),
    );
    expect(completion.at(-1)).toMatchObject({
      type: "turn.completed",
      outcome: { status: "succeeded" },
    });
    expect(transport.idleLive).toBe(false);
    await session.close();
  });

  it("stops a held run natively when the user cancels the Turn", async () => {
    const { iterator, session, transport } = await launchWorkflow({
      continuationQuiescenceMs: 10,
    });
    transport.finish({ status: "succeeded" });
    await new Promise((resolve) => {
      setTimeout(resolve, 0);
    });

    await expect(
      session.execute({
        type: "turn.cancel",
        turnId: hostTurnIdSchema.parse("run a workflow"),
      }),
    ).resolves.toEqual({ ok: true, value: { cancellationRequested: true } });
    // The stop is confirmed natively before the Turn ends.
    expect(transport.stopTasks).toHaveBeenCalledWith(["workflow-task"]);
    expect(transport.abort).not.toHaveBeenCalled();
    transport.event({
      type: "subagent.settled",
      nativeSubagentId: "workflow-task",
      status: "interrupted",
    });
    const outputs = eventOutputs(
      await nextOutputMatching(
        iterator,
        (output) => output.kind === "event" && output.event.type === "turn.completed",
      ),
    );
    expect(outputs).toContainEqual(
      expect.objectContaining({
        type: "item.completed",
        snapshot: expect.objectContaining({
          outcome: { status: "cancelled", reason: "Workflow stopped" },
          item: expect.objectContaining({
            type: "subagentDelegation",
            subagents: [expect.objectContaining({ status: "interrupted" })],
          }),
        }),
      }),
    );
    expect(outputs.at(-1)).toMatchObject({
      type: "turn.completed",
      outcome: { status: "cancelled" },
    });
    await session.close();
  });

  it("fails a successful Root result that leaves the Workflow tool unanswered", async () => {
    const { adapter, transports } = fixture();
    const session = await openSession(adapter);
    const iterator = session.outputs[Symbol.asyncIterator]();
    await session.execute(textTurn("broken workflow"));
    await nextEvent(iterator);
    await nextEvent(iterator);
    await nextEvent(iterator);
    const transport = transports[0];
    if (!transport) throw new Error("Fake Claude transport was not created");
    transport.event({ type: "workflow.started", callId: "workflow-call" });
    transport.finish({ status: "succeeded" });

    const outputs = eventOutputs(
      await nextOutputMatching(
        iterator,
        (output) => output.kind === "event" && output.event.type === "turn.completed",
      ),
    );
    expect(outputs.at(-1)).toMatchObject({
      type: "turn.completed",
      outcome: { status: "failed", error: { code: "protocolError" } },
    });
    expect(outputs.some((event) => event.type === "item.started")).toBe(false);
    await session.close();
  });

  it("reads a persisted Claude Session snapshot cold without creating a transport", async () => {
    const { adapter, dependencies, history } = fixture();
    history.push(
      {
        type: "user",
        uuid: "claude-u1",
        session_id: "claude-cold-1",
        message: { role: "user", content: "cold prompt" },
      },
      {
        type: "assistant",
        uuid: "claude-a1",
        session_id: "claude-cold-1",
        message: {
          id: "msg-1",
          role: "assistant",
          stop_reason: "end_turn",
          content: [{ type: "text", text: "cold claude reply" }],
        },
      },
    );
    const nativeRef = nativeSessionRefSchema.parse({
      harnessId: "claude-code",
      nativeSessionId: "claude-cold-1",
      formatVersion: 1,
    });
    const result = await adapter.readSnapshot({ nativeRef, cwd: "/synthetic" });
    expect(result).toMatchObject({
      ok: true,
      value: {
        turns: [{ nativeTurnRef: { nativeTurnKey: "claude-u1" } }],
      },
    });
    expect(JSON.stringify(result)).toContain("cold claude reply");
    expect(dependencies.createTransport).not.toHaveBeenCalled();
    expect(dependencies.readSessionMessages).toHaveBeenCalledWith({
      sessionId: "claude-cold-1",
      cwd: "/synthetic",
    });
    await adapter.close();
  });
});
