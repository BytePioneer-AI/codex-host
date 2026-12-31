// SPDX-License-Identifier: LGPL-3.0-only

import { randomUUID } from "node:crypto";

import {
  HarnessOutputChannel,
  unsupportedSteer,
  type HarnessError,
  type HarnessOutput,
  type HarnessResult,
  type HarnessSession,
  type HarnessSessionCapabilities,
  type HarnessSessionState,
  type HostApprovalInteraction,
  type HostCommand,
  type HostItemOutcome,
  type HostQuestionInteraction,
  type HostThreadSnapshot,
  type InteractionRespondAccepted,
  type InteractionRespondCommand,
  type ModelSelectCommand,
  type ModelSelectCompleted,
  type PermissionModeSelectCommand,
  type PermissionModeSelectCompleted,
  type ThinkingSelectCommand,
  type ThinkingSelectCompleted,
  type TurnCancelAccepted,
  type TurnCancelCommand,
  type TurnOutcome,
  type TurnStartAccepted,
  type TurnStartCommand,
  type TurnSteerAccepted,
  type TurnSteerCommand,
} from "@codexhost/harness-adapter";
import {
  hostInteractionIdSchema,
  hostItemIdSchema,
  hostTurnIdSchema,
  harnessModelRefSchema,
  nativeSessionRefSchema,
  nativeTurnRefSchema,
  type HarnessId,
  type HostInteractionId,
  type HostItemId,
  type HostTurnId,
  type NativeSessionRef,
} from "@codexhost/shared-contracts";

import {
  dispatchApprovalResponse,
  dispatchQuestionResponse,
  toHostApprovalInteraction,
  toHostQuestionInteraction,
} from "./approvals.js";
import type { GrokConnectClient } from "./connect-client.js";
import { makeHarnessError, toHarnessError } from "./errors.js";
import {
  asRecord,
  asString,
  decodeTranscriptToTurns,
  grokSeq,
  nextTranscriptPageCursor,
  parseTranscriptPage,
  type GrokPendingApproval,
  type GrokPendingQuestion,
  type ParsedGrokTranscriptEntry,
} from "./transcript-decoder.js";

const SNAPSHOT_PAGE_LIMIT = 100;
const MAX_SNAPSHOT_PAGES = 100;
import type { GrokWatchEvent, GrokWatchManager } from "./watch-manager.js";

export const GROK_BOT_SESSION_CAPABILITIES: HarnessSessionCapabilities = {
  configuration: {
    selectModel: false,
    selectThinkingOption: false,
    selectPermissionMode: false,
    permissionModeScope: "live",
  },
  history: { fork: false, forkAcrossCwd: false, rollbackLastTurn: false },
  autonomousTurns: { observe: true },
  steer: false,
};

export interface GrokBotSessionOptions {
  readonly harnessId: HarnessId;
  readonly agentId?: string | undefined;
  readonly isNewAgent?: boolean | undefined;
  readonly sessionId?: string | undefined;
  readonly watchManager: GrokWatchManager;
  readonly getClient: () => Promise<GrokConnectClient>;
  readonly ensureAgent: () => Promise<string>;
  readonly onClose?: (() => void) | undefined;
  readonly onTurnCompleted?: (() => void) | undefined;
  readonly pollIntervalMs?: number | undefined;
  readonly settleDelayMs?: number | undefined;
}

type PendingInteractionRecord =
  | {
      readonly kind: "approval";
      readonly key: string;
      readonly interactionId: HostInteractionId;
      readonly turnId: HostTurnId;
      readonly interaction: HostApprovalInteraction;
      readonly native: GrokPendingApproval;
    }
  | {
      readonly kind: "question";
      readonly key: string;
      readonly interactionId: HostInteractionId;
      readonly turnId: HostTurnId;
      readonly interaction: HostQuestionInteraction;
      readonly native: GrokPendingQuestion;
    };

interface StartedItemState {
  readonly itemId: HostItemId;
  readonly type: "agentMessage" | "toolExecution" | "reasoning";
  text: string;
  completed: boolean;
  toolName?: string | undefined;
  readonly startedOrder: number;
  readonly seq: bigint;
}

interface ActiveTurnState {
  readonly turnId: HostTurnId;
  readonly messageId: string;
  echoEntryId?: string | undefined;
  anchorSeq: bigint;
  acceptedByServer: boolean;
  isAgentRunning: boolean;
  eventOrder: number;
  lastCompletedReplyOrder: number;
  lastCompletedReplySeq: bigint;
  readonly startedItems: Map<string, StartedItemState>;
  settleTimer?: ReturnType<typeof setTimeout> | undefined;
  pollTimer?: ReturnType<typeof setInterval> | undefined;
  pollingInFlight: boolean;
  lastEntryId?: string | undefined;
}

export class GrokBotSession implements HarnessSession {
  readonly harnessId: HarnessId;
  readonly capabilities: HarnessSessionCapabilities = GROK_BOT_SESSION_CAPABILITIES;
  readonly initialState: HarnessSessionState;
  readonly initialUsage = null;
  readonly outputs: AsyncIterable<HarnessOutput>;

  readonly #channel = new HarnessOutputChannel<HarnessOutput>();
  readonly #options: GrokBotSessionOptions;
  readonly #isNewAgent: boolean;
  readonly #sessionId: string;
  readonly #pollIntervalMs: number;
  readonly #settleDelayMs: number;
  readonly #pendingInteractions = new Map<HostInteractionId, PendingInteractionRecord>();
  readonly #seenAutonomousEntries = new Set<string>();

  #agentId: string | undefined;
  #nativeRef: NativeSessionRef | undefined;
  #unsubscribeWatch: (() => void) | undefined;
  #streamHealthy = false;
  #activeTurn: ActiveTurnState | null = null;
  #pendingStartMessageId: string | null = null;
  #pendingSeededEntries: readonly ParsedGrokTranscriptEntry[] | null = null;
  #closed = false;
  #faulted = false;

  constructor(options: GrokBotSessionOptions) {
    this.harnessId = options.harnessId;
    this.#options = options;
    this.#isNewAgent = Boolean(options.isNewAgent);
    this.#agentId = options.agentId;
    this.#sessionId = options.sessionId ?? "";
    this.#pollIntervalMs = options.pollIntervalMs ?? 4_000;
    this.#settleDelayMs = options.settleDelayMs ?? 1_500;
    this.outputs = this.#channel.outputs;

    const defaultModel = harnessModelRefSchema.parse({ id: "grok-bot-default" });
    if (options.agentId) {
      this.#nativeRef = nativeSessionRefSchema.parse({
        harnessId: options.harnessId,
        nativeSessionId: options.agentId,
        formatVersion: 1,
      });
      this.initialState = {
        nativeRef: this.#nativeRef,
        effectiveModel: defaultModel,
        resolvedModelLabel: "Grok Bot",
      };
      this.#subscribeWatch(options.agentId);
    } else {
      this.initialState = {
        effectiveModel: defaultModel,
        resolvedModelLabel: "Grok Bot",
      };
    }
  }

  #subscribeWatch(agentId: string): void {
    if (this.#unsubscribeWatch || this.#closed) return;
    this.#unsubscribeWatch = this.#options.watchManager.subscribe({
      agentId,
      sessionId: this.#sessionId,
      skipInitialSeed: this.#isNewAgent,
      onEvent: (event) => this.#handleWatchEvent(event),
      onHealthChange: (healthy) => this.#handleStreamHealth(healthy),
    });
  }

  #handleStreamHealth(healthy: boolean): void {
    this.#streamHealthy = healthy;
    const turn = this.#activeTurn;
    if (!turn || !turn.acceptedByServer) return;
    if (healthy) {
      this.#stopTurnPolling(turn);
    } else {
      this.#ensureTurnPolling(turn);
      if (!turn.settleTimer && this.#canSettleTurn(turn)) {
        this.#armSettle(turn);
      }
    }
  }

  async readSnapshot(): Promise<HarnessResult<HostThreadSnapshot>> {
    if (this.#closed || this.#faulted) {
      return {
        ok: false,
        error: makeHarnessError("invalidState", "Grok Bot session is closed or faulted"),
      };
    }
    if (!this.#agentId) return { ok: true, value: { turns: [] } };
    try {
      const client = await this.#options.getClient();
      const byId = new Map<string, ParsedGrokTranscriptEntry>();
      let beforeSeq: string | undefined;
      for (let pageIndex = 0; pageIndex < MAX_SNAPSHOT_PAGES; pageIndex += 1) {
        const page =
          asRecord(
            await client.listTranscriptEntries({
              agentId: this.#agentId,
              sessionId: this.#sessionId,
              limit: SNAPSHOT_PAGE_LIMIT,
              ...(beforeSeq ? { beforeSeq } : {}),
            }),
          ) ?? {};
        const batch = parseTranscriptPage(page, this.#agentId, this.#sessionId);
        for (const entry of batch) {
          const existing = byId.get(entry.entryId);
          if (!existing || grokSeq(entry.updatedSeq) > grokSeq(existing.updatedSeq)) {
            byId.set(entry.entryId, entry);
          }
        }
        beforeSeq = nextTranscriptPageCursor(page, batch, beforeSeq);
        if (!beforeSeq) break;
      }
      return {
        ok: true,
        value: {
          turns: decodeTranscriptToTurns([...byId.values()], this.harnessId, this.#agentId),
          ...(this.#nativeRef ? { state: { nativeRef: this.#nativeRef } } : {}),
        },
      };
    } catch (error) {
      return { ok: false, error: toHarnessError(error, "readSnapshot") };
    }
  }

  execute(command: TurnStartCommand): Promise<HarnessResult<TurnStartAccepted>>;
  execute(command: TurnSteerCommand): Promise<HarnessResult<TurnSteerAccepted>>;
  execute(command: TurnCancelCommand): Promise<HarnessResult<TurnCancelAccepted>>;
  execute(command: InteractionRespondCommand): Promise<HarnessResult<InteractionRespondAccepted>>;
  execute(command: ModelSelectCommand): Promise<HarnessResult<ModelSelectCompleted>>;
  execute(command: ThinkingSelectCommand): Promise<HarnessResult<ThinkingSelectCompleted>>;
  execute(
    command: PermissionModeSelectCommand,
  ): Promise<HarnessResult<PermissionModeSelectCompleted>>;
  async execute(command: HostCommand): Promise<HarnessResult<unknown>> {
    if (this.#closed || this.#faulted) {
      return {
        ok: false,
        error: makeHarnessError("invalidState", "Grok Bot session is closed or faulted"),
      };
    }
    switch (command.type) {
      case "turn.start":
        return this.#startTurn(command);
      case "turn.steer":
        return unsupportedSteer("Grok Bot");
      case "turn.cancel":
        return this.#cancelTurn(command);
      case "interaction.respond":
        return this.#respondInteraction(command);
      case "model.select":
        return {
          ok: false,
          error: makeHarnessError("unsupported", "Grok Bot does not support switching models"),
        };
      case "thinking.select":
        return {
          ok: false,
          error: makeHarnessError(
            "unsupported",
            "Grok Bot does not support switching thinking options",
          ),
        };
      case "permissionMode.select":
        return {
          ok: false,
          error: makeHarnessError("unsupported", "Grok Bot does not support permission modes"),
        };
    }
  }

  async #startTurn(command: TurnStartCommand): Promise<HarnessResult<TurnStartAccepted>> {
    const text = command.input
      .map((part) => part.text)
      .join("\n")
      .trim();
    if (!text) {
      return {
        ok: false,
        error: makeHarnessError("invalidRequest", "Turn input text must not be empty"),
      };
    }
    if (this.#activeTurn) {
      return {
        ok: false,
        error: makeHarnessError("sessionBusy", "Another Grok Bot turn is already running", {
          retryable: true,
        }),
      };
    }

    let agentId = this.#agentId;
    if (!agentId) {
      try {
        agentId = await this.#options.ensureAgent();
        this.#agentId = agentId;
        this.#nativeRef = nativeSessionRefSchema.parse({
          harnessId: this.harnessId,
          nativeSessionId: agentId,
          formatVersion: 1,
        });
        this.#channel.emit({
          kind: "event",
          event: { type: "session.state.changed", state: { nativeRef: this.#nativeRef } },
        });
        this.#subscribeWatch(agentId);
      } catch (error) {
        return { ok: false, error: toHarnessError(error, "createAgent") };
      }
    }

    const messageId = `ch_${randomUUID().replaceAll("-", "").slice(0, 16)}`;
    let echoEntryId: string | undefined;
    this.#pendingStartMessageId = messageId;
    this.#pendingSeededEntries = null;
    let seededEntriesDuringSend: readonly ParsedGrokTranscriptEntry[] | null = null;
    try {
      const client = await this.#options.getClient();
      const response = await client.sendUserMessage({
        agentId,
        messageId,
        text,
        sessionId: this.#sessionId,
      });
      const delivery = response["delivery"];
      const refusal = asRecord(response["refusal"]);
      if (
        delivery === 3 ||
        delivery === "GROK_BOT_USER_MESSAGE_DELIVERY_REFUSED" ||
        Boolean(refusal?.["message"] || refusal?.["failure_code"] || refusal?.["failureCode"])
      ) {
        return {
          ok: false,
          error: makeHarnessError(
            "nativeFailure",
            asString(
              refusal?.["message"] ?? refusal?.["failure_code"] ?? refusal?.["failureCode"],
            ) || "Message refused by Grok Bot server",
            { stage: "sendUserMessage" },
          ),
        };
      }
      const echo = asString(response["echoEntryId"] ?? response["echo_entry_id"]).trim();
      if (echo) echoEntryId = echo;
      seededEntriesDuringSend = this.#pendingSeededEntries;
    } catch (error) {
      return { ok: false, error: toHarnessError(error, "sendUserMessage") };
    } finally {
      if (this.#pendingStartMessageId === messageId) {
        this.#pendingStartMessageId = null;
        this.#pendingSeededEntries = null;
      }
    }

    const turn: ActiveTurnState = {
      turnId: command.turnId,
      messageId,
      ...(echoEntryId ? { echoEntryId } : {}),
      anchorSeq: 0n,
      acceptedByServer: true,
      isAgentRunning: true,
      eventOrder: 0,
      lastCompletedReplyOrder: -1,
      lastCompletedReplySeq: 0n,
      startedItems: new Map(),
      pollingInFlight: false,
    };
    this.#activeTurn = turn;
    this.#channel.emit({ kind: "event", event: { type: "turn.started", turnId: command.turnId } });
    if (seededEntriesDuringSend) {
      this.#applyAnchoredEntries(turn, seededEntriesDuringSend);
    }
    if (this.#activeTurn === turn && !this.#streamHealthy) this.#ensureTurnPolling(turn);
    return { ok: true, value: { turnId: command.turnId } };
  }

  async #cancelTurn(command: TurnCancelCommand): Promise<HarnessResult<TurnCancelAccepted>> {
    const turn = this.#activeTurn;
    if (!turn || turn.turnId !== command.turnId) {
      return {
        ok: false,
        error: makeHarnessError("invalidRequest", "No matching active turn to cancel"),
      };
    }
    const agentId = this.#agentId;
    if (agentId) {
      try {
        const client = await this.#options.getClient();
        await client.interruptAgentRun({ agentId, sessionId: this.#sessionId });
      } catch {
        // Best-effort remote interrupt
      }
    }
    if (this.#activeTurn === turn) {
      this.#finishTurn(turn, { status: "cancelled", reason: "Cancelled by user" });
    }
    return { ok: true, value: { cancellationRequested: true } };
  }

  async #respondInteraction(
    command: InteractionRespondCommand,
  ): Promise<HarnessResult<InteractionRespondAccepted>> {
    const record = this.#pendingInteractions.get(command.interactionId);
    if (!record) {
      return {
        ok: false,
        error: makeHarnessError("invalidRequest", "Unknown or closed interaction ID"),
      };
    }
    if (record.kind !== command.response.type) {
      return {
        ok: false,
        error: makeHarnessError("invalidRequest", "Interaction response type mismatch"),
      };
    }
    try {
      const client = await this.#options.getClient();
      const validationError =
        record.kind === "approval"
          ? await dispatchApprovalResponse(
              client,
              record.native,
              record.interaction,
              command.response as Extract<typeof command.response, { type: "approval" }>,
            )
          : await dispatchQuestionResponse(
              client,
              record.native,
              record.interaction,
              command.response as Extract<typeof command.response, { type: "question" }>,
            );
      if (validationError) return { ok: false, error: validationError };
    } catch (error) {
      return { ok: false, error: toHarnessError(error, "interaction.respond") };
    }

    if (this.#pendingInteractions.delete(command.interactionId)) {
      this.#channel.emit({
        kind: "event",
        event: {
          type: "interaction.closed",
          interactionId: command.interactionId,
          turnId: record.turnId,
          reason:
            command.response.type === "question" && command.response.cancelled
              ? "cancelled"
              : "responded",
        },
      });
    }
    return { ok: true, value: { accepted: true } };
  }

  #ensureTurnPolling(turn: ActiveTurnState): void {
    if (turn.pollTimer || this.#closed) return;
    const pollOnce = () => {
      if (this.#activeTurn !== turn || turn.pollingInFlight || this.#closed) return;
      turn.pollingInFlight = true;
      void this.#pollTurnHistory(turn).finally(() => {
        turn.pollingInFlight = false;
      });
    };
    turn.pollTimer = setInterval(pollOnce, this.#pollIntervalMs);
    turn.pollTimer.unref();
    pollOnce();
  }

  #stopTurnPolling(turn: ActiveTurnState): void {
    if (turn.pollTimer) {
      clearInterval(turn.pollTimer);
      turn.pollTimer = undefined;
    }
  }

  async #pollTurnHistory(turn: ActiveTurnState): Promise<void> {
    const agentId = this.#agentId;
    if (!agentId || this.#activeTurn !== turn || this.#closed) return;
    try {
      const client = await this.#options.getClient();
      if (!turn.echoEntryId) {
        const status = asRecord(
          await client
            .getSendStatus({ agentId, messageId: turn.messageId, sessionId: this.#sessionId })
            .catch(() => null),
        );
        const echo = asString(status?.["echoEntryId"] ?? status?.["echo_entry_id"]).trim();
        if (echo) turn.echoEntryId = echo;
      }
      if (this.#activeTurn !== turn || this.#closed) return;

      const page = await client.listTranscriptEntries({
        agentId,
        sessionId: this.#sessionId,
        limit: 40,
      });
      if (this.#activeTurn !== turn || this.#closed) return;
      const entries = parseTranscriptPage(page, agentId, this.#sessionId);
      this.#applyAnchoredEntries(turn, entries);
    } catch {
      // Transient polling errors continue until stream recovers or user cancels
    }
  }

  #applyAnchoredEntries(
    turn: ActiveTurnState,
    entries: readonly ParsedGrokTranscriptEntry[],
  ): boolean {
    const anchorIndex = entries.findIndex(
      (entry) =>
        entry.role === "user" &&
        (entry.entryId === turn.messageId ||
          entry.clientNonce === turn.messageId ||
          (turn.echoEntryId !== undefined && entry.entryId === turn.echoEntryId)),
    );
    if (anchorIndex < 0) return false;

    turn.echoEntryId = entries[anchorIndex]!.entryId;
    turn.anchorSeq = grokSeq(entries[anchorIndex]!.seq);
    for (const entry of entries.slice(anchorIndex + 1)) {
      if (entry.role === "user") break;
      this.#applyEntryToTurn(turn, entry);
    }
    return true;
  }

  #handleWatchEvent(event: GrokWatchEvent): void {
    if (this.#closed || this.#faulted) return;
    const turn = this.#activeTurn;

    if (event.type === "seeded") {
      if (turn) {
        this.#applyAnchoredEntries(turn, event.entries);
      } else if (this.#pendingStartMessageId) {
        this.#pendingSeededEntries = event.entries;
      }
      return;
    }
    if (event.type === "gapRecovered") {
      for (const entry of event.entries) {
        const active = this.#activeTurn;
        if (active) this.#applyEntryToTurn(active, entry);
        else this.#handleIdleEntry(entry);
      }
      return;
    }
    if (event.type === "entry") {
      if (turn) this.#applyEntryToTurn(turn, event.entry);
      else this.#handleIdleEntry(event.entry);
      return;
    }
    if (event.type === "agentState" && turn) {
      turn.isAgentRunning = event.isRunning || event.isComposing;
      if (turn.isAgentRunning) return;
      if (this.#canSettleTurn(turn)) {
        this.#finishTurn(turn, { status: "succeeded" });
      }
      return;
    }
    if (event.type === "turnFailed" && turn) {
      if (
        event.messageId &&
        event.messageId !== turn.messageId &&
        event.messageId !== turn.echoEntryId
      ) {
        return;
      }
      this.#finishTurn(turn, {
        status: "failed",
        error: makeHarnessError(
          "nativeFailure",
          event.summary || `Grok Bot turn failed (${event.code})`,
          { stage: "turnFailed" },
        ),
      });
    }
  }

  #applyEntryToTurn(turn: ActiveTurnState, entry: ParsedGrokTranscriptEntry): void {
    if (this.#activeTurn !== turn) return;

    if (entry.role === "user") {
      if (
        entry.entryId === turn.messageId ||
        entry.clientNonce === turn.messageId ||
        (turn.echoEntryId && entry.entryId === turn.echoEntryId)
      ) {
        turn.echoEntryId = entry.entryId;
        turn.anchorSeq = grokSeq(entry.seq);
      }
      return;
    }
    if (turn.anchorSeq > 0n && grokSeq(entry.seq) > 0n && grokSeq(entry.seq) <= turn.anchorSeq) {
      return;
    }

    if (entry.settledApprovalKey)
      this.#closeInteractionByKey(entry.settledApprovalKey, "responded");
    if (entry.approval && !this.#hasPendingKey(entry.approval.key)) {
      const interactionId = hostInteractionIdSchema.parse(`appr:${entry.approval.id}`);
      const interaction = toHostApprovalInteraction(entry.approval, turn.turnId, interactionId);
      this.#pendingInteractions.set(interactionId, {
        kind: "approval",
        key: entry.approval.key,
        interactionId,
        turnId: turn.turnId,
        interaction,
        native: entry.approval,
      });
      this.#channel.emit({ kind: "interaction", interaction });
      this.#clearSettle(turn);
    }
    if (entry.question && !this.#hasPendingKey(entry.question.key)) {
      const interactionId = hostInteractionIdSchema.parse(`q:${entry.question.id}`);
      const interaction = toHostQuestionInteraction(entry.question, turn.turnId, interactionId);
      this.#pendingInteractions.set(interactionId, {
        kind: "question",
        key: entry.question.key,
        interactionId,
        turnId: turn.turnId,
        interaction,
        native: entry.question,
      });
      this.#channel.emit({ kind: "interaction", interaction });
      this.#clearSettle(turn);
    }

    if (entry.role === "tool" && entry.toolCall) {
      this.#projectToolEntry(turn, entry);
      return;
    }
    if (entry.role !== "assistant") return;

    if (entry.reasoning) {
      if (entry.isStreaming) this.#clearSettle(turn);
      const rKey = `reasoning:${entry.entryId}`;
      const existingReasoning = turn.startedItems.get(rKey);
      if (!existingReasoning) {
        const itemId = hostItemIdSchema.parse(rKey);
        turn.startedItems.set(rKey, {
          itemId,
          type: "reasoning",
          text: entry.reasoning,
          completed: !entry.isStreaming,
          startedOrder: ++turn.eventOrder,
          seq: grokSeq(entry.seq),
        });
        this.#channel.emit({
          kind: "event",
          event: {
            type: "item.started",
            turnId: turn.turnId,
            item: { type: "reasoning", itemId, text: entry.reasoning },
          },
        });
        if (!entry.isStreaming) {
          this.#channel.emit({
            kind: "event",
            event: {
              type: "item.completed",
              turnId: turn.turnId,
              snapshot: {
                item: { type: "reasoning", itemId, text: entry.reasoning },
                outcome: { status: "succeeded" },
              },
            },
          });
        }
      } else if (!existingReasoning.completed && !entry.isStreaming) {
        existingReasoning.text = entry.reasoning;
        existingReasoning.completed = true;
        this.#channel.emit({
          kind: "event",
          event: {
            type: "item.completed",
            turnId: turn.turnId,
            snapshot: {
              item: {
                type: "reasoning",
                itemId: existingReasoning.itemId,
                text: existingReasoning.text,
              },
              outcome: { status: "succeeded" },
            },
          },
        });
        if (this.#canSettleTurn(turn)) this.#armSettle(turn);
      }
    }

    if (!entry.text) return;
    this.#rememberDeliveredEntry(entry.entryId);
    turn.lastEntryId = entry.entryId;
    const key = `msg:${entry.entryId}`;
    let itemRecord = turn.startedItems.get(key);
    if (!itemRecord) {
      const itemId = hostItemIdSchema.parse(key);
      itemRecord = {
        itemId,
        type: "agentMessage",
        text: entry.text,
        completed: false,
        startedOrder: ++turn.eventOrder,
        seq: grokSeq(entry.seq),
      };
      turn.startedItems.set(key, itemRecord);
      this.#channel.emit({
        kind: "event",
        event: {
          type: "item.started",
          turnId: turn.turnId,
          item: { type: "agentMessage", itemId, text: entry.text },
        },
      });
    } else if (!itemRecord.completed && entry.text !== itemRecord.text) {
      const update = entry.text.startsWith(itemRecord.text)
        ? { type: "text.append" as const, text: entry.text.slice(itemRecord.text.length) }
        : { type: "text.replace" as const, text: entry.text };
      itemRecord.text = entry.text;
      this.#channel.emit({
        kind: "event",
        event: { type: "item.updated", turnId: turn.turnId, itemId: itemRecord.itemId, update },
      });
    }

    if (!entry.isStreaming && !itemRecord.completed) {
      itemRecord.completed = true;
      turn.lastCompletedReplyOrder = ++turn.eventOrder;
      const entrySeq = grokSeq(entry.seq);
      if (entrySeq > turn.lastCompletedReplySeq) {
        turn.lastCompletedReplySeq = entrySeq;
      }
      this.#channel.emit({
        kind: "event",
        event: {
          type: "item.completed",
          turnId: turn.turnId,
          snapshot: {
            item: { type: "agentMessage", itemId: itemRecord.itemId, text: itemRecord.text },
            outcome: { status: "succeeded" },
          },
        },
      });
      if (this.#canSettleTurn(turn)) this.#armSettle(turn);
    } else if (entry.isStreaming && !itemRecord.completed) {
      this.#clearSettle(turn);
    }
  }

  #projectToolEntry(turn: ActiveTurnState, entry: ParsedGrokTranscriptEntry): void {
    const tool = entry.toolCall!;
    const key = `tool:${entry.entryId}`;
    const existing = turn.startedItems.get(key);
    const entrySeq = grokSeq(entry.seq);
    const predatesCompletedReply =
      turn.lastCompletedReplyOrder >= 0 &&
      entrySeq > 0n &&
      turn.lastCompletedReplySeq > 0n &&
      entrySeq <= turn.lastCompletedReplySeq;
    const itemId = existing?.itemId ?? hostItemIdSchema.parse(key);
    if (!existing) {
      turn.startedItems.set(key, {
        itemId,
        type: "toolExecution",
        text: tool.summary ?? "",
        completed: false,
        toolName: tool.name,
        startedOrder: ++turn.eventOrder,
        seq: entrySeq,
      });
      this.#channel.emit({
        kind: "event",
        event: {
          type: "item.started",
          turnId: turn.turnId,
          item: {
            type: "toolExecution",
            itemId,
            toolName: tool.name,
            namespace: "grok-bot",
            arguments: null,
          },
        },
      });
      if (tool.status === "running" && !predatesCompletedReply) {
        this.#clearSettle(turn);
      }
    }
    const record = turn.startedItems.get(key)!;
    if (tool.status !== "running" && !record.completed) {
      record.completed = true;
      this.#channel.emit({
        kind: "event",
        event: {
          type: "item.completed",
          turnId: turn.turnId,
          snapshot: {
            item: {
              type: "toolExecution",
              itemId,
              toolName: tool.name,
              namespace: "grok-bot",
              arguments: null,
              ...(tool.summary
                ? { output: { content: [{ type: "text", text: tool.summary }] } }
                : {}),
            },
            outcome:
              tool.status === "failed"
                ? {
                    status: "failed",
                    error: makeHarnessError("nativeFailure", tool.summary ?? "Cloud tool failed"),
                  }
                : { status: "succeeded" },
          },
        },
      });
      if (this.#canSettleTurn(turn)) {
        this.#armSettle(turn);
      }
    }
  }

  #rememberDeliveredEntry(entryId: string): void {
    if (this.#seenAutonomousEntries.has(entryId)) return;
    this.#seenAutonomousEntries.add(entryId);
    if (this.#seenAutonomousEntries.size > 512) {
      const oldest = this.#seenAutonomousEntries.values().next().value;
      if (oldest) this.#seenAutonomousEntries.delete(oldest);
    }
  }

  #handleIdleEntry(entry: ParsedGrokTranscriptEntry): void {
    const hasNewApproval = Boolean(entry.approval && !this.#hasPendingKey(entry.approval.key));
    const hasNewQuestion = Boolean(entry.question && !this.#hasPendingKey(entry.question.key));
    if (hasNewApproval || hasNewQuestion) {
      this.#openAutonomousInteractionTurn(entry);
      return;
    }
    this.#maybeEmitAutonomous(entry);
  }

  #openAutonomousInteractionTurn(entry: ParsedGrokTranscriptEntry): void {
    const turnId = hostTurnIdSchema.parse(
      `grok-cont-${randomUUID().replaceAll("-", "").slice(0, 12)}`,
    );
    const turn: ActiveTurnState = {
      turnId,
      messageId: `cont_${randomUUID().replaceAll("-", "").slice(0, 16)}`,
      anchorSeq: 0n,
      acceptedByServer: true,
      isAgentRunning: true,
      eventOrder: 0,
      lastCompletedReplyOrder: -1,
      lastCompletedReplySeq: 0n,
      startedItems: new Map(),
      pollingInFlight: false,
    };
    this.#activeTurn = turn;
    this.#channel.emit({
      kind: "event",
      event: { type: "turn.autonomous.started", turnId, input: [] },
    });
    this.#channel.emit({
      kind: "event",
      event: { type: "turn.started", turnId },
    });
    this.#applyEntryToTurn(turn, entry);
  }

  #maybeEmitAutonomous(entry: ParsedGrokTranscriptEntry): void {
    if (!this.#agentId || entry.role !== "assistant" || entry.isStreaming || !entry.text) return;
    if (this.#seenAutonomousEntries.has(entry.entryId)) return;
    this.#rememberDeliveredEntry(entry.entryId);
    const snapshot = decodeTranscriptToTurns([entry], this.harnessId, this.#agentId)[0];
    if (snapshot) {
      this.#channel.emit({ kind: "event", event: { type: "turn.autonomous.completed", snapshot } });
    }
  }

  #hasCompletedAssistantReply(turn: ActiveTurnState): boolean {
    for (const item of turn.startedItems.values()) {
      if (item.type === "agentMessage" && item.completed) return true;
    }
    return false;
  }

  #clearSettle(turn: ActiveTurnState): void {
    if (turn.settleTimer) {
      clearTimeout(turn.settleTimer);
      turn.settleTimer = undefined;
    }
  }

  #hasBlockingItemAfterReply(turn: ActiveTurnState): boolean {
    for (const item of turn.startedItems.values()) {
      if (item.completed) continue;
      if (item.type === "agentMessage" || item.type === "reasoning") {
        return true;
      }
      if (item.seq > 0n && turn.lastCompletedReplySeq > 0n) {
        if (item.seq > turn.lastCompletedReplySeq) return true;
        continue;
      }
      if (item.startedOrder > turn.lastCompletedReplyOrder) return true;
    }
    return false;
  }

  #canSettleTurn(turn: ActiveTurnState): boolean {
    if (this.#activeTurn !== turn || this.#pendingInteractions.size > 0) return false;
    if (!this.#hasCompletedAssistantReply(turn)) return false;
    if (this.#hasBlockingItemAfterReply(turn)) return false;
    return true;
  }

  #armSettle(turn: ActiveTurnState): void {
    this.#clearSettle(turn);
    if (!this.#canSettleTurn(turn)) return;
    const delayMs = !turn.isAgentRunning ? Math.min(this.#settleDelayMs, 250) : this.#settleDelayMs;
    turn.settleTimer = setTimeout(() => {
      turn.settleTimer = undefined;
      if (this.#canSettleTurn(turn)) {
        this.#finishTurn(turn, { status: "succeeded" });
      }
    }, delayMs);
    turn.settleTimer.unref();
  }

  #hasPendingKey(key: string): boolean {
    for (const record of this.#pendingInteractions.values()) {
      if (record.key === key) return true;
    }
    return false;
  }

  #closeInteractionByKey(
    key: string,
    reason: "responded" | "cancelled" | "expired" | "superseded",
  ): void {
    let closedAny = false;
    for (const [id, record] of [...this.#pendingInteractions.entries()]) {
      if (record.key !== key) continue;
      closedAny = true;
      this.#pendingInteractions.delete(id);
      this.#channel.emit({
        kind: "event",
        event: { type: "interaction.closed", interactionId: id, turnId: record.turnId, reason },
      });
    }
    const turn = this.#activeTurn;
    if (
      closedAny &&
      turn &&
      this.#pendingInteractions.size === 0 &&
      this.#hasCompletedAssistantReply(turn)
    ) {
      this.#armSettle(turn);
    }
  }

  #closeAllInteractionsForTurn(
    turnId: HostTurnId,
    reason: "cancelled" | "expired" | "superseded",
  ): void {
    for (const [id, record] of [...this.#pendingInteractions.entries()]) {
      if (record.turnId !== turnId) continue;
      this.#pendingInteractions.delete(id);
      this.#channel.emit({
        kind: "event",
        event: { type: "interaction.closed", interactionId: id, turnId, reason },
      });
    }
  }

  #finishTurn(turn: ActiveTurnState, outcome: TurnOutcome): void {
    if (this.#activeTurn !== turn) return;
    this.#activeTurn = null;
    this.#clearSettle(turn);
    this.#stopTurnPolling(turn);
    this.#closeAllInteractionsForTurn(turn.turnId, "cancelled");

    const itemOutcome: HostItemOutcome =
      outcome.status === "failed"
        ? { status: "failed", error: outcome.error }
        : outcome.status === "cancelled"
          ? { status: "cancelled", ...(outcome.reason ? { reason: outcome.reason } : {}) }
          : { status: "succeeded" };

    for (const item of turn.startedItems.values()) {
      if (item.completed) continue;
      item.completed = true;
      this.#channel.emit({
        kind: "event",
        event: {
          type: "item.completed",
          turnId: turn.turnId,
          snapshot: {
            item:
              item.type === "agentMessage"
                ? { type: "agentMessage", itemId: item.itemId, text: item.text }
                : item.type === "reasoning"
                  ? { type: "reasoning", itemId: item.itemId, text: item.text }
                  : {
                      type: "toolExecution",
                      itemId: item.itemId,
                      toolName: item.toolName ?? "tool",
                      namespace: "grok-bot",
                      arguments: null,
                      ...(item.text
                        ? { output: { content: [{ type: "text", text: item.text }] } }
                        : {}),
                    },
            outcome: itemOutcome,
          },
        },
      });
    }

    const nativeTurnKey = turn.echoEntryId
      ? `u:${turn.echoEntryId}`
      : turn.lastEntryId
        ? `a:${turn.lastEntryId}`
        : `m:${turn.messageId}`;
    const nativeTurnRef =
      outcome.status === "succeeded" && this.#agentId
        ? nativeTurnRefSchema.parse({
            harnessId: this.harnessId,
            nativeSessionId: this.#agentId,
            nativeTurnKey,
            formatVersion: 1,
          })
        : undefined;

    this.#channel.emit({
      kind: "event",
      event: {
        type: "turn.completed",
        turnId: turn.turnId,
        ...(nativeTurnRef ? { nativeTurnRef } : {}),
        outcome,
      },
    });
    if (outcome.status === "succeeded") {
      this.#options.onTurnCompleted?.();
    }
  }

  notifyAccountCreditsChanged(): void {
    if (this.#closed || this.#faulted) return;
    this.#channel.emit({
      kind: "event",
      event: { type: "session.accountCredits.changed" },
    });
  }

  fault(error: HarnessError): void {
    if (this.#closed || this.#faulted) return;
    this.#faulted = true;
    if (this.#activeTurn) this.#finishTurn(this.#activeTurn, { status: "failed", error });
    this.#channel.emit({ kind: "event", event: { type: "session.faulted", error } });
    this.#cleanupResources();
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    if (this.#activeTurn) {
      this.#finishTurn(this.#activeTurn, { status: "cancelled", reason: "Session closed" });
    }
    this.#cleanupResources();
  }

  #cleanupResources(): void {
    this.#unsubscribeWatch?.();
    this.#unsubscribeWatch = undefined;
    this.#channel.end();
    this.#options.onClose?.();
  }
}
