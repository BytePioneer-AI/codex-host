// SPDX-License-Identifier: LGPL-3.0-or-later
// HarnessSession implementation for Meta Muse (muse.ai).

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
  type HostAgentMessageItem,
  type HostCommand,
  type HostThreadSnapshot,
  type HostTurnSnapshot,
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
  type TurnStartAccepted,
  type TurnStartCommand,
  type TurnSteerAccepted,
  type TurnSteerCommand,
} from "@codexhost/harness-adapter";
import {
  hostItemIdSchema,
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
  listPendingSentinelApprovals,
  mapApprovalToHostInteraction,
  normalizeMuseApproval,
  submitSentinelApprovalDecision,
  type MappedMuseApproval,
} from "./approvals.js";
import {
  MUSE_CHAT_CAPABILITIES,
  applyTextReplace,
  consumeStreamingMuseChunk,
  extractAckIds,
  extractAssistantMessageId,
  extractAssistantText,
  extractCleanedAssistantText,
  extractEventSessionId,
  extractMediaPresentations,
  extractReplyToMessageId,
  formatMediaPresentationText,
  isIdleAgentStatus,
  isNeedsApprovalStatus,
  normalizeChatEvent,
  parseHistoryMessages,
  projectHistoryToSnapshot,
  stripMuseInlinePlaceholders,
  type MuseChatEvent,
} from "./chat-projection.js";
import { toHarnessError } from "./errors.js";
import type { MuseNativeGateway, MuseSubscriptionHandle } from "./gateway.js";

const DEFAULT_CANCEL_GRACE_MS = 10_000;
const DEFAULT_SETTLE_DELAY_MS = 150;

export const MUSE_SESSION_CAPABILITIES: HarnessSessionCapabilities = {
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

export interface MuseAppSessionOptions {
  readonly harnessId: HarnessId;
  readonly gateway: MuseNativeGateway;
  readonly nodeId: string;
  readonly cwdMetadata: string;
  readonly initialNativeRef?: NativeSessionRef | undefined;
  readonly cancelGraceMs?: number | undefined;
  readonly settleDelayMs?: number | undefined;
  readonly onTurnCompleted?: (() => void) | undefined;
  readonly onClose?: (() => void) | undefined;
}

interface BubbleState {
  readonly itemId: HostItemId;
  rawText: string;
  emittedRawLen: number;
  trimOverlapAfterMarker: boolean;
  readonly mediaTexts: string[];
  text: string;
  done: boolean;
}

interface ActiveTurn {
  readonly turnId: HostTurnId;
  readonly startedAtSeq: number;
  ackReceived: boolean;
  cancelling: boolean;
  settled: boolean;
  userMessageId?: string | undefined;
  firstAssistantMessageId?: string | undefined;
  readonly bubbles: Map<string, BubbleState>;
  readonly approvals: Map<HostInteractionId, MappedMuseApproval>;
  sendHandle?: MuseSubscriptionHandle | undefined;
  releaseActiveTurn?: (() => void) | undefined;
  settleTimer?: ReturnType<typeof setTimeout> | undefined;
  cancelTimer?: ReturnType<typeof setTimeout> | undefined;
}

export class MuseAppSession implements HarnessSession {
  readonly harnessId: HarnessId;
  readonly capabilities: HarnessSessionCapabilities = MUSE_SESSION_CAPABILITIES;
  readonly initialState: HarnessSessionState;
  readonly initialUsage = null;
  readonly outputs: AsyncIterable<HarnessOutput>;

  readonly #gateway: MuseNativeGateway;
  readonly #nodeId: string;
  readonly #cancelGraceMs: number;
  readonly #settleDelayMs: number;
  readonly #onTurnCompleted?: (() => void) | undefined;
  readonly #onClose?: (() => void) | undefined;
  readonly #channel = new HarnessOutputChannel<HarnessOutput>();

  #nativeRef?: NativeSessionRef | undefined;
  #draftSessionId?: string | undefined;
  #subscribeHandle: MuseSubscriptionHandle | null = null;
  #subscribedSessionId?: string | undefined;
  #subscribing: Promise<void> | null = null;
  #activeTurn: ActiveTurn | null = null;
  #lastCompletedTurnId: HostTurnId | null = null;
  #lastSeq = 0;
  #seenAutonomousIds = new Set<string>();
  #retiredUserMessageIds = new Set<string>();
  #retiredAssistantMessageIds = new Set<string>();
  #closed = false;
  readonly #onGatewayPhase: (phase: string) => void;

  constructor(options: MuseAppSessionOptions) {
    this.harnessId = options.harnessId;
    this.#gateway = options.gateway;
    this.#nodeId = options.nodeId;
    this.#cancelGraceMs = options.cancelGraceMs ?? DEFAULT_CANCEL_GRACE_MS;
    this.#settleDelayMs = options.settleDelayMs ?? DEFAULT_SETTLE_DELAY_MS;
    this.#onTurnCompleted = options.onTurnCompleted;
    this.#onClose = options.onClose;
    this.#nativeRef = options.initialNativeRef;
    this.initialState = {
      effectiveModel: harnessModelRefSchema.parse({ id: "muse-default" }),
      resolvedModelLabel: "Meta Muse",
      ...(options.initialNativeRef ? { nativeRef: options.initialNativeRef } : {}),
    };
    this.outputs = this.#channel.outputs;
    void options.cwdMetadata;

    this.#onGatewayPhase = (phase: string) => {
      if (!this.#closed && phase === "ready") void this.#onGatewayReconnected();
    };
    this.#gateway.on("phase", this.#onGatewayPhase);
  }

  get nativeSessionId(): string | undefined {
    return this.#nativeRef?.nativeSessionId;
  }

  /** Emits an account credits refresh signal to Host subscribers for this open Session. */
  notifyAccountCreditsChanged(): void {
    if (this.#closed) return;
    this.#channel.emit({
      kind: "event",
      event: { type: "session.accountCredits.changed" },
    });
  }

  async #onGatewayReconnected(): Promise<void> {
    if (this.#closed) return;
    this.#subscribeHandle = null;
    if (this.#nativeRef) {
      await this.#ensureSubscribed().catch(() => undefined);
      await this.#backfillFromHistory().catch(() => undefined);
    }
  }

  async #ensureSubscribed(): Promise<void> {
    if (this.#closed) return;
    const desiredSessionId = this.#nativeRef?.nativeSessionId;
    if (this.#subscribeHandle && this.#subscribedSessionId === desiredSessionId) return;
    if (this.#subscribeHandle && this.#subscribedSessionId !== desiredSessionId) {
      this.#subscribeHandle.cancel("upgrading to session-scoped subscription");
      this.#subscribeHandle = null;
      this.#subscribedSessionId = undefined;
    }
    if (this.#subscribing) return this.#subscribing;
    const task = (async () => {
      const handle = await this.#gateway.subscribe(
        "chat.subscribe",
        {
          capabilities: [...MUSE_CHAT_CAPABILITIES],
          ...(desiredSessionId ? { session_id: desiredSessionId } : {}),
        },
        (raw) => {
          const event = normalizeChatEvent(raw);
          if (event) this.#handleChatEvent(event);
        },
      );
      await handle.ack;
      if (this.#closed) {
        handle.cancel("session closed");
        return;
      }
      this.#subscribeHandle = handle;
      this.#subscribedSessionId = desiredSessionId;
      void handle.done.then(
        () => {
          if (this.#subscribeHandle === handle) {
            this.#subscribeHandle = null;
            this.#subscribedSessionId = undefined;
          }
        },
        () => {
          if (this.#subscribeHandle === handle) {
            this.#subscribeHandle = null;
            this.#subscribedSessionId = undefined;
          }
        },
      );
    })().finally(() => {
      if (this.#subscribing === task) this.#subscribing = null;
    });
    this.#subscribing = task;
    return task;
  }

  #publishNativeRef(sessionId: string): void {
    if (!sessionId || this.#nativeRef) return;
    this.#nativeRef = nativeSessionRefSchema.parse({
      harnessId: this.harnessId,
      nativeSessionId: sessionId,
      formatVersion: 1,
    });
    this.#channel.emit({
      kind: "event",
      event: { type: "session.state.changed", state: { nativeRef: this.#nativeRef } },
    });
  }

  async readSnapshot(): Promise<HarnessResult<HostThreadSnapshot>> {
    if (this.#closed) {
      return { ok: false, error: invalidState("Meta Muse session is closed") };
    }
    if (!this.#nativeRef) return { ok: true, value: { turns: [] } };
    try {
      const raw = await this.#gateway.request("chat.history", {
        session_id: this.#nativeRef.nativeSessionId,
        limit: 100,
      });
      const messages = parseHistoryMessages(raw);
      for (const message of messages) {
        if (message.seq > this.#lastSeq) this.#lastSeq = message.seq;
      }
      return {
        ok: true,
        value: projectHistoryToSnapshot(this.harnessId, this.#nativeRef.nativeSessionId, messages),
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
    if (this.#closed) {
      return { ok: false, error: invalidState("Meta Muse session is no longer active") };
    }
    switch (command.type) {
      case "turn.start":
        return this.#startTurn(command);
      case "turn.cancel":
        return this.#cancelTurn(command);
      case "interaction.respond":
        return this.#respondInteraction(command);
      case "turn.steer":
        return unsupportedSteer("Meta Muse");
      case "model.select":
        return unsupported("Meta Muse does not support selecting models");
      case "thinking.select":
        return unsupported("Meta Muse does not support selecting thinking options");
      case "permissionMode.select":
        return unsupported("Meta Muse does not support local permission modes");
    }
  }

  async #startTurn(command: TurnStartCommand): Promise<HarnessResult<TurnStartAccepted>> {
    if (this.#activeTurn) {
      return {
        ok: false,
        error: {
          code: "sessionBusy",
          message: "Another Meta Muse Turn is active",
          retryable: true,
        },
      };
    }
    const text = command.input
      .map((part) => part.text)
      .join("\n")
      .trim();
    if (!text) {
      return {
        ok: false,
        error: {
          code: "invalidRequest",
          message: "Turn input must be non-empty",
          retryable: false,
        },
      };
    }

    const turn: ActiveTurn = {
      turnId: command.turnId,
      startedAtSeq: this.#lastSeq,
      ackReceived: false,
      cancelling: false,
      settled: false,
      bubbles: new Map(),
      approvals: new Map(),
    };
    this.#activeTurn = turn;
    turn.releaseActiveTurn = this.#gateway.beginActiveTurn();

    try {
      const isNewDraft = !this.#nativeRef;
      if (!isNewDraft) {
        await this.#ensureSubscribed();
      }
      if (this.#closed || this.#activeTurn !== turn || turn.settled) {
        turn.releaseActiveTurn?.();
        turn.releaseActiveTurn = undefined;
        return { ok: false, error: invalidState("Meta Muse session is no longer active") };
      }

      // New Threads allocate a fresh client UUID so muse.ai creates an isolated side-chat
      // (`is_thread: true`) instead of routing into the account's shared primary chat.
      const targetSessionId =
        this.#nativeRef?.nativeSessionId ?? (this.#draftSessionId ??= randomUUID());

      const sendHandle = await this.#gateway.subscribe(
        "chat.stream",
        {
          items: [{ type: "text", text }],
          node_id: this.#nodeId,
          capabilities: [...MUSE_CHAT_CAPABILITIES],
          session_id: targetSessionId,
        },
        (raw) => {
          const event = normalizeChatEvent(raw);
          if (event) this.#handleChatEvent(event);
        },
      );
      if (this.#closed || this.#activeTurn !== turn || turn.settled) {
        sendHandle.cancel("session closed");
        turn.releaseActiveTurn?.();
        turn.releaseActiveTurn = undefined;
        return { ok: false, error: invalidState("Meta Muse session is no longer active") };
      }
      turn.sendHandle = sendHandle;
      const ack = await sendHandle.ack;
      turn.ackReceived = true;
      const { sessionId, userMessageId } = extractAckIds(ack);
      this.#publishNativeRef(sessionId || targetSessionId);
      if (userMessageId) turn.userMessageId = userMessageId;
      this.#lastCompletedTurnId = null;

      if (turn.settled || this.#closed) {
        if (userMessageId) this.#retiredUserMessageIds.add(userMessageId);
        void sendHandle.done.catch(() => undefined);
        return { ok: true, value: { turnId: command.turnId } };
      }

      this.#channel.emit({ kind: "event", event: { type: "turn.started", turnId: turn.turnId } });

      if (turn.cancelling && this.#nativeRef?.nativeSessionId) {
        void this.#gateway
          .request(
            "chat.cancel",
            { session_id: this.#nativeRef.nativeSessionId },
            { timeoutMs: 5_000 },
          )
          .catch(() => undefined);
      }

      // Side-chats (`is_thread: true`) only stream deltas on a session-scoped `chat.subscribe`,
      // which 404s before `chat.stream` creates the session. Subscribe right after ack and
      // backfill in case a fast reply finished before the subscription opened. Failures here
      // must not reject the already-accepted turn or callers will resubmit `chat.stream`.
      if (isNewDraft) {
        try {
          await this.#ensureSubscribed();
        } catch {
          // Turn remains active; history backfill and reconnect recovery will pick up events.
        }
        void this.#backfillFromHistory().catch(() => undefined);
      }

      void sendHandle.done.catch(() => undefined);
      return { ok: true, value: { turnId: command.turnId } };
    } catch (error) {
      if (this.#activeTurn === turn && !turn.ackReceived) {
        this.#activeTurn = null;
        turn.sendHandle?.cancel("start failed");
        this.#clearTurnTimers(turn);
        turn.releaseActiveTurn?.();
        turn.releaseActiveTurn = undefined;
        return { ok: false, error: toHarnessError(error, "turn.start") };
      }
      if (turn.ackReceived) {
        return { ok: true, value: { turnId: command.turnId } };
      }
      return { ok: false, error: toHarnessError(error, "turn.start") };
    }
  }

  async #cancelTurn(command: TurnCancelCommand): Promise<HarnessResult<TurnCancelAccepted>> {
    const turn = this.#activeTurn;
    if (!turn || turn.turnId !== command.turnId) {
      return { ok: false, error: invalidState("No matching active Turn to cancel") };
    }
    if (turn.cancelling) return { ok: true, value: { cancellationRequested: true } };
    turn.cancelling = true;
    const sessionId = this.#nativeRef?.nativeSessionId;
    if (sessionId) {
      void this.#gateway
        .request("chat.cancel", { session_id: sessionId }, { timeoutMs: 5_000 })
        .catch(() => undefined);
    }
    turn.cancelTimer = setTimeout(() => {
      if (this.#activeTurn === turn && !turn.settled) {
        this.#finishTurn(turn, { status: "cancelled", reason: "Cancelled by user" });
      }
    }, this.#cancelGraceMs);
    turn.cancelTimer.unref();
    return { ok: true, value: { cancellationRequested: true } };
  }

  async #respondInteraction(
    command: InteractionRespondCommand,
  ): Promise<HarnessResult<InteractionRespondAccepted>> {
    const turn = this.#activeTurn;
    if (!turn) return { ok: false, error: invalidState("No active Turn for interaction") };
    const mapped = turn.approvals.get(command.interactionId);
    if (!mapped) {
      return {
        ok: false,
        error: {
          code: "invalidRequest",
          message: `Unknown or closed interaction '${command.interactionId}'`,
          retryable: false,
        },
      };
    }
    if (command.response.type !== "approval") {
      return {
        ok: false,
        error: {
          code: "invalidRequest",
          message: "Expected an approval response for Sentinel egress interaction",
          retryable: false,
        },
      };
    }
    try {
      const validationError = await submitSentinelApprovalDecision(
        this.#gateway,
        mapped,
        command.response,
      );
      if (validationError) return { ok: false, error: validationError };
      turn.approvals.delete(command.interactionId);
      this.#channel.emit({
        kind: "event",
        event: {
          type: "interaction.closed",
          interactionId: command.interactionId,
          turnId: turn.turnId,
          reason: "responded",
        },
      });
      return { ok: true, value: { accepted: true } };
    } catch (error) {
      return { ok: false, error: toHarnessError(error, "interaction.respond") };
    }
  }

  #handleChatEvent(event: MuseChatEvent): void {
    if (this.#closed) return;
    if (event.seq > 0) {
      if (event.seq <= this.#lastSeq) return;
      this.#lastSeq = event.seq;
    }

    const eventSessionId = extractEventSessionId(event.payload);
    const expectedSessionId = this.#nativeRef?.nativeSessionId ?? this.#draftSessionId;
    if (expectedSessionId && eventSessionId && eventSessionId !== expectedSessionId) {
      return;
    }
    if (!this.#nativeRef && eventSessionId && this.#activeTurn) {
      this.#publishNativeRef(eventSessionId);
    }

    const messageId = extractAssistantMessageId(event.payload);
    const replyTo = extractReplyToMessageId(event.payload);

    const turn = this.#activeTurn;
    if (!turn && event.name === "delta.presentation" && this.#lastCompletedTurnId) {
      this.#emitBackgroundMedia(this.#lastCompletedTurnId, event.payload);
      return;
    }
    if (!turn && (event.name === "message.assistant" || event.name === "delta.message_done")) {
      if (this.#isRetiredMessage(messageId, replyTo)) return;
      this.#emitAutonomousMessage(event);
      return;
    }
    if (!turn || turn.settled) return;
    if (this.#isEventForOtherTurn(turn, messageId, replyTo)) return;

    if (event.name.startsWith("approval.")) {
      const approval = normalizeMuseApproval(event.payload);
      if (approval) this.#emitApproval(turn, approval);
      return;
    }
    if (event.name === "agent.status") {
      if (isNeedsApprovalStatus(event.payload)) void this.#pollSentinelApprovals(turn);
      else if (
        isIdleAgentStatus(event.payload) &&
        turn.bubbles.size > 0 &&
        [...turn.bubbles.values()].every((bubble) => bubble.done) &&
        turn.approvals.size === 0
      ) {
        this.#armTurnSettle(turn);
      }
      return;
    }

    if (event.name === "delta.message_start" && messageId) {
      this.#ensureBubble(turn, messageId);
      return;
    }
    if (event.name === "delta.text_append" && messageId) {
      const delta = typeof event.payload.text === "string" ? event.payload.text : "";
      if (!delta) return;
      const bubble = this.#ensureBubble(turn, messageId);
      if (bubble.done) return;
      bubble.rawText += delta;
      const chunk = consumeStreamingMuseChunk(bubble.rawText.slice(bubble.emittedRawLen), {
        previousText: bubble.text,
        trimOverlapAfterMarker: bubble.trimOverlapAfterMarker,
      });
      bubble.emittedRawLen += chunk.consumedLength;
      bubble.trimOverlapAfterMarker = chunk.removedTrailingMarker;
      if (chunk.text) {
        this.#syncBubbleText(turn, bubble, bubble.text + chunk.text);
      }
      return;
    }
    if (event.name === "delta.text_replace" && messageId) {
      const bubble = this.#ensureBubble(turn, messageId);
      if (bubble.done) return;
      bubble.rawText = applyTextReplace(bubble.rawText, event.payload);
      const chunk = consumeStreamingMuseChunk(bubble.rawText);
      bubble.emittedRawLen = chunk.consumedLength;
      bubble.trimOverlapAfterMarker = chunk.removedTrailingMarker;
      this.#syncBubbleText(turn, bubble, appendMissingMedia(chunk.text, bubble.mediaTexts));
      return;
    }
    if (event.name === "delta.presentation") {
      const mediaText = formatMediaPresentationText(extractMediaPresentations(event.payload));
      const targetId = messageId || [...turn.bubbles.keys()].at(-1) || "";
      if (mediaText && targetId) {
        const bubble = this.#ensureBubble(turn, targetId);
        if (bubble.done) return;
        if (!bubble.mediaTexts.includes(mediaText)) {
          bubble.mediaTexts.push(mediaText);
          const nextText = bubble.text ? `${bubble.text}\n\n${mediaText}` : mediaText;
          this.#syncBubbleText(turn, bubble, nextText);
        }
      }
      return;
    }
    if ((event.name === "delta.message_done" || event.name === "message.assistant") && messageId) {
      this.#handleBubbleDone(turn, messageId, event.payload);
    }
  }

  #handleBubbleDone(turn: ActiveTurn, messageId: string, payload: Record<string, unknown>): void {
    const status = String(payload.status ?? "completed").toLowerCase();
    if (status === "cancelled" || status === "interrupted") {
      this.#finishTurn(turn, { status: "cancelled", reason: "Cancelled" });
      return;
    }
    if (status === "failed" || status === "error") {
      this.#finishTurn(turn, {
        status: "failed",
        error: {
          code: "nativeFailure",
          message: String(payload.error ?? "Meta Muse assistant turn failed"),
          retryable: false,
        },
      });
      return;
    }
    const bubble = this.#ensureBubble(turn, messageId);
    if (!bubble.done) {
      const displayText =
        typeof payload.display_text === "string" && payload.display_text.trim()
          ? stripMuseInlinePlaceholders(payload.display_text.trim())
          : "";
      const baseText =
        extractCleanedAssistantText(payload) ||
        displayText ||
        stripMuseInlinePlaceholders(bubble.rawText);
      const finalText = appendMissingMedia(baseText, bubble.mediaTexts);
      if (baseText !== bubble.rawText) {
        bubble.rawText = baseText;
      }
      bubble.emittedRawLen = bubble.rawText.length;
      bubble.trimOverlapAfterMarker = false;
      if (finalText !== bubble.text) {
        this.#syncBubbleText(turn, bubble, finalText);
      }
      bubble.done = true;
      this.#channel.emit({
        kind: "event",
        event: {
          type: "item.completed",
          turnId: turn.turnId,
          snapshot: {
            item: { type: "agentMessage", itemId: bubble.itemId, text: bubble.text },
            outcome: { status: "succeeded" },
          },
        },
      });
    }
    if (turn.approvals.size === 0) this.#armTurnSettle(turn);
  }

  #emitBackgroundMedia(turnId: HostTurnId, payload: Record<string, unknown>): void {
    const text =
      formatMediaPresentationText(extractMediaPresentations(payload)) ||
      extractAssistantText(payload);
    if (!text) return;
    const itemId = hostItemIdSchema.parse(`muse-bg:${randomUUID().slice(0, 12)}`) as HostItemId;
    const item: HostAgentMessageItem = { type: "agentMessage", itemId, text };
    this.#channel.emit({ kind: "event", event: { type: "item.background.started", turnId, item } });
    this.#channel.emit({
      kind: "event",
      event: {
        type: "item.completed",
        turnId,
        snapshot: { item, outcome: { status: "succeeded" } },
      },
    });
  }

  #emitUpdate(
    turnId: HostTurnId,
    itemId: HostItemId,
    update: { type: "text.append"; text: string } | { type: "text.replace"; text: string },
  ): void {
    this.#channel.emit({
      kind: "event",
      event: { type: "item.updated", turnId, itemId, update },
    });
  }

  #syncBubbleText(turn: ActiveTurn, bubble: BubbleState, nextText: string): void {
    if (nextText === bubble.text) return;
    const previous = bubble.text;
    bubble.text = nextText;
    if (nextText.startsWith(previous)) {
      const delta = nextText.slice(previous.length);
      if (delta) this.#emitUpdate(turn.turnId, bubble.itemId, { type: "text.append", text: delta });
      return;
    }
    this.#emitUpdate(turn.turnId, bubble.itemId, { type: "text.replace", text: nextText });
  }

  #ensureBubble(turn: ActiveTurn, messageId: string): BubbleState {
    let bubble = turn.bubbles.get(messageId);
    if (bubble) return bubble;
    if (!turn.firstAssistantMessageId) turn.firstAssistantMessageId = messageId;
    const itemId = hostItemIdSchema.parse(`muse-msg:${messageId}`) as HostItemId;
    bubble = {
      itemId,
      rawText: "",
      emittedRawLen: 0,
      trimOverlapAfterMarker: false,
      mediaTexts: [],
      text: "",
      done: false,
    };
    turn.bubbles.set(messageId, bubble);
    this.#channel.emit({
      kind: "event",
      event: {
        type: "item.started",
        turnId: turn.turnId,
        item: { type: "agentMessage", itemId, text: "" },
      },
    });
    return bubble;
  }

  #emitApproval(turn: ActiveTurn, approval: ReturnType<typeof normalizeMuseApproval>): void {
    if (!approval) return;
    const mapped = mapApprovalToHostInteraction(approval, turn.turnId);
    if (turn.approvals.has(mapped.interaction.interactionId)) return;
    turn.approvals.set(mapped.interaction.interactionId, mapped);
    if (turn.settleTimer) {
      clearTimeout(turn.settleTimer);
      turn.settleTimer = undefined;
    }
    this.#channel.emit({ kind: "interaction", interaction: mapped.interaction });
  }

  async #pollSentinelApprovals(turn: ActiveTurn): Promise<void> {
    try {
      const pending = await listPendingSentinelApprovals(this.#gateway);
      if (this.#activeTurn !== turn || turn.settled) return;
      for (const approval of pending) this.#emitApproval(turn, approval);
    } catch {
      // Non-fatal; approval may arrive via event stream.
    }
  }

  #emitAutonomousMessage(event: MuseChatEvent): void {
    const messageId = extractAssistantMessageId(event.payload);
    if (!messageId || this.#seenAutonomousIds.has(messageId)) return;
    const text = extractAssistantText(event.payload);
    if (!text) return;
    const replyTo = extractReplyToMessageId(event.payload);
    if (
      replyTo !== messageId &&
      event.payload.autonomous !== true &&
      event.name !== "message.assistant"
    ) {
      return;
    }
    this.#seenAutonomousIds.add(messageId);
    const sessionId = this.#nativeRef?.nativeSessionId ?? extractEventSessionId(event.payload);
    if (!sessionId) return;
    this.#publishNativeRef(sessionId);

    const snapshot: HostTurnSnapshot = {
      nativeTurnRef: nativeTurnRefSchema.parse({
        harnessId: this.harnessId,
        nativeSessionId: sessionId,
        nativeTurnKey: `msg:${messageId}`,
        formatVersion: 1,
      }),
      input: [],
      items: [
        {
          item: {
            type: "agentMessage",
            itemId: hostItemIdSchema.parse(`muse-msg:${messageId}`) as HostItemId,
            text,
          },
          outcome: { status: "succeeded" },
        },
      ],
      outcome: { status: "succeeded" },
      ...(event.tsMs ? { completedAtMs: event.tsMs } : {}),
    };
    this.#channel.emit({ kind: "event", event: { type: "turn.autonomous.completed", snapshot } });
  }

  async #backfillFromHistory(): Promise<void> {
    const turn = this.#activeTurn;
    if (!turn || turn.settled || !this.#nativeRef) return;
    const raw = await this.#gateway.request("chat.history", {
      session_id: this.#nativeRef.nativeSessionId,
      limit: 50,
    });
    for (const msg of parseHistoryMessages(raw)) {
      if (msg.role !== "assistant" || msg.seq <= turn.startedAtSeq) continue;
      if (this.#isEventForOtherTurn(turn, msg.id, msg.replyToMessageId ?? "")) continue;
      if (msg.seq > this.#lastSeq) this.#lastSeq = msg.seq;
      const bubble = this.#ensureBubble(turn, msg.id);
      if (bubble.done) continue;
      if (msg.text) {
        const nextText = appendMissingMedia(msg.text, bubble.mediaTexts);
        if (nextText !== bubble.text) {
          bubble.rawText = msg.text;
          bubble.emittedRawLen = bubble.rawText.length;
          bubble.trimOverlapAfterMarker = false;
          this.#syncBubbleText(turn, bubble, nextText);
        }
      } else if (msg.completed && bubble.rawText) {
        const flushed = appendMissingMedia(
          stripMuseInlinePlaceholders(bubble.rawText),
          bubble.mediaTexts,
        );
        bubble.emittedRawLen = bubble.rawText.length;
        bubble.trimOverlapAfterMarker = false;
        if (flushed !== bubble.text) {
          this.#syncBubbleText(turn, bubble, flushed);
        }
      }
      if (msg.completed) {
        bubble.done = true;
        this.#channel.emit({
          kind: "event",
          event: {
            type: "item.completed",
            turnId: turn.turnId,
            snapshot: {
              item: { type: "agentMessage", itemId: bubble.itemId, text: bubble.text },
              outcome: { status: "succeeded" },
            },
          },
        });
      }
    }
    if (
      turn.bubbles.size > 0 &&
      [...turn.bubbles.values()].every((bubble) => bubble.done) &&
      turn.approvals.size === 0
    ) {
      this.#finishTurn(turn, { status: "succeeded" });
    }
  }

  #armTurnSettle(turn: ActiveTurn): void {
    if (turn.settleTimer) clearTimeout(turn.settleTimer);
    turn.settleTimer = setTimeout(() => {
      turn.settleTimer = undefined;
      if (this.#activeTurn === turn && !turn.settled && turn.approvals.size === 0) {
        this.#finishTurn(turn, { status: "succeeded" });
      }
    }, this.#settleDelayMs);
    turn.settleTimer.unref();
  }

  #isRetiredMessage(messageId: string, replyTo: string): boolean {
    if (messageId && this.#retiredAssistantMessageIds.has(messageId)) return true;
    if (replyTo && replyTo !== messageId) {
      if (this.#retiredUserMessageIds.has(replyTo)) return true;
      if (this.#retiredAssistantMessageIds.has(replyTo)) return true;
    }
    return false;
  }

  #isEventForOtherTurn(turn: ActiveTurn, messageId: string, replyTo: string): boolean {
    if (this.#isRetiredMessage(messageId, replyTo)) return true;
    if (
      turn.userMessageId &&
      replyTo &&
      replyTo !== messageId &&
      replyTo !== turn.userMessageId &&
      !turn.bubbles.has(replyTo)
    ) {
      return true;
    }
    return false;
  }

  #clearTurnTimers(turn: ActiveTurn): void {
    if (turn.settleTimer) clearTimeout(turn.settleTimer);
    if (turn.cancelTimer) clearTimeout(turn.cancelTimer);
    turn.settleTimer = undefined;
    turn.cancelTimer = undefined;
  }

  #finishTurn(
    turn: ActiveTurn,
    outcome:
      | { status: "succeeded" }
      | { status: "cancelled"; reason?: string }
      | { status: "failed"; error: HarnessError },
  ): void {
    if (turn.settled) return;
    turn.settled = true;
    this.#clearTurnTimers(turn);
    turn.sendHandle?.cancel("turn settled");
    turn.sendHandle = undefined;

    for (const interactionId of turn.approvals.keys()) {
      this.#channel.emit({
        kind: "event",
        event: {
          type: "interaction.closed",
          interactionId,
          turnId: turn.turnId,
          reason: "cancelled",
        },
      });
    }
    turn.approvals.clear();

    for (const bubble of turn.bubbles.values()) {
      if (bubble.done) continue;
      if (bubble.rawText || bubble.mediaTexts.length > 0) {
        const flushed = appendMissingMedia(
          stripMuseInlinePlaceholders(bubble.rawText),
          bubble.mediaTexts,
        );
        bubble.emittedRawLen = bubble.rawText.length;
        bubble.trimOverlapAfterMarker = false;
        if (flushed !== bubble.text) {
          this.#syncBubbleText(turn, bubble, flushed);
        }
      }
      bubble.done = true;
      this.#channel.emit({
        kind: "event",
        event: {
          type: "item.completed",
          turnId: turn.turnId,
          snapshot: {
            item: { type: "agentMessage", itemId: bubble.itemId, text: bubble.text },
            outcome:
              outcome.status === "succeeded"
                ? { status: "succeeded" }
                : outcome.status === "cancelled"
                  ? { status: "cancelled", ...(outcome.reason ? { reason: outcome.reason } : {}) }
                  : { status: "failed", error: outcome.error },
          },
        },
      });
    }

    const nativeTurnRef =
      this.#nativeRef && (turn.firstAssistantMessageId || turn.userMessageId)
        ? nativeTurnRefSchema.parse({
            harnessId: this.harnessId,
            nativeSessionId: this.#nativeRef.nativeSessionId,
            nativeTurnKey: `msg:${turn.firstAssistantMessageId ?? turn.userMessageId}`,
            formatVersion: 1,
          })
        : undefined;

    if (turn.userMessageId) this.#retiredUserMessageIds.add(turn.userMessageId);
    for (const messageId of turn.bubbles.keys()) {
      this.#retiredAssistantMessageIds.add(messageId);
    }

    if (this.#activeTurn === turn) this.#activeTurn = null;
    if (outcome.status === "succeeded") this.#lastCompletedTurnId = turn.turnId;
    turn.releaseActiveTurn?.();
    turn.releaseActiveTurn = undefined;

    this.#channel.emit({
      kind: "event",
      event: {
        type: "turn.completed",
        turnId: turn.turnId,
        ...(nativeTurnRef ? { nativeTurnRef } : {}),
        outcome,
      },
    });

    if (outcome.status === "succeeded" && !this.#closed) {
      this.#onTurnCompleted?.();
    }
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    this.#gateway.off("phase", this.#onGatewayPhase);
    if (this.#activeTurn && !this.#activeTurn.settled) {
      this.#finishTurn(this.#activeTurn, { status: "cancelled", reason: "Session closed" });
    }
    this.#subscribeHandle?.cancel("session closed");
    this.#subscribeHandle = null;
    this.#channel.end();
    this.#onClose?.();
  }
}

function appendMissingMedia(baseText: string, mediaTexts: readonly string[]): string {
  let out = baseText;
  for (const mediaText of mediaTexts) {
    if (!mediaText || out.includes(mediaText)) continue;
    out = out ? `${out}\n\n${mediaText}` : mediaText;
  }
  return out;
}

function unsupported(message: string): { ok: false; error: HarnessError } {
  return { ok: false, error: { code: "unsupported", message, retryable: false } };
}

function invalidState(message: string): HarnessError {
  return { code: "invalidState", message, retryable: false };
}
