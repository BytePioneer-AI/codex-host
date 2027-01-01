// SPDX-License-Identifier: LGPL-3.0-only
// Imported Calpico Dot room session (`room:<dotId>:<roomId>`) with Celsius WS live updates,
// adaptive polling fallback, autonomous turns, and strict done-bubble guards.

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
  type HostCommand,
  type HostItemOutcome,
  type HostItemSnapshot,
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
  type TurnOutcome,
  type TurnStartAccepted,
  type TurnStartCommand,
  type TurnSteerAccepted,
  type TurnSteerCommand,
} from "@codexhost/harness-adapter";
import {
  hostItemIdSchema,
  nativeSessionRefSchema,
  nativeTurnRefSchema,
  type HarnessId,
  type HostItemId,
  type HostTurnId,
  type NativeSessionRef,
} from "@codexhost/shared-contracts";

import type { CodexReadOnlyAuthProvider } from "./auth.js";
import {
  MAX_CALPICO_ROOM_MESSAGES_LIMIT,
  isCalpicoAssistantMessage,
  type CalpicoClient,
  type CalpicoDot,
  type CalpicoRoomMessage,
} from "./calpico-client.js";
import {
  OPENAI_DOTS_DEFAULT_MODEL_LABEL,
  OPENAI_DOTS_DEFAULT_MODEL_REF,
  formatRoomSessionId,
} from "./catalog.js";
import { CelsiusClient, type CelsiusRoomEvent } from "./celsius-client.js";
import { OpenAiDotsError, isDotsAuthError, makeHarnessError, toHarnessError } from "./errors.js";

export const DEFAULT_ROOM_WS_POLL_MS = 8_000;
export const DEFAULT_ROOM_DEGRADED_POLL_MS = 1_800;
export const DEFAULT_ROOM_WS_SILENT_THRESHOLD_MS = 45_000;
export const DEFAULT_ROOM_SETTLE_DELAY_MS = 1_200;
export const DEFAULT_ROOM_CANCEL_GRACE_MS = 5_000;

export const ROOM_DOTS_SESSION_CAPABILITIES: HarnessSessionCapabilities = {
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

export interface RoomDotsSessionOptions {
  readonly harnessId: HarnessId;
  readonly dotId: string;
  readonly roomId: string;
  readonly dotMeta?:
    Pick<CalpicoDot, "displayName" | "ownerAccountUserId" | "dotAccountUserId"> | undefined;
  /**
   * When true (`open({ kind: "create" })`), `initialState` omits `nativeRef` so speculative
   * prewarm drafts do not claim the Dot room mapping until the first `turn.start` succeeds.
   */
  readonly deferNativeRefUntilFirstTurn?: boolean | undefined;
  readonly auth: CodexReadOnlyAuthProvider;
  readonly calpico: CalpicoClient;
  readonly environment?: Readonly<Record<string, string | undefined>> | undefined;
  readonly origin?: string | undefined;
  readonly wsPollIntervalMs?: number | undefined;
  readonly degradedPollIntervalMs?: number | undefined;
  readonly wsSilentThresholdMs?: number | undefined;
  readonly settleDelayMs?: number | undefined;
  readonly cancelGraceMs?: number | undefined;
  readonly celsiusPingIntervalMs?: number | undefined;
  readonly celsiusReconnectMinMs?: number | undefined;
  readonly celsiusReconnectMaxMs?: number | undefined;
  readonly now?: (() => Date) | undefined;
  readonly onTurnCompleted?: (() => void) | undefined;
  readonly onClose?: (() => void) | undefined;
}

interface RoomBubbleState {
  readonly messageId: string;
  readonly itemId: HostItemId;
  text: string;
  done: boolean;
}

interface ActiveRoomTurn {
  readonly turnId: HostTurnId;
  readonly requestId: string;
  readonly startedAtMs: number;
  userMessageId?: string | undefined;
  firstAssistantMessageId?: string | undefined;
  cancelling: boolean;
  settled: boolean;
  readonly bubbles: Map<string, RoomBubbleState>;
  pollTimer?: ReturnType<typeof setTimeout> | undefined;
  settleTimer?: ReturnType<typeof setTimeout> | undefined;
  cancelTimer?: ReturnType<typeof setTimeout> | undefined;
}

function toRoomItemId(messageId: string): HostItemId {
  return hostItemIdSchema.parse(`room-msg-${messageId}`.slice(0, 200));
}

function sortMessagesChronologically(
  messages: readonly CalpicoRoomMessage[],
): CalpicoRoomMessage[] {
  return [...messages].sort((left, right) => {
    if (left.createdAtMs !== right.createdAtMs) return left.createdAtMs - right.createdAtMs;
    return left.id.localeCompare(right.id);
  });
}

export function projectRoomMessagesToSnapshot(
  messages: readonly CalpicoRoomMessage[],
  options: {
    readonly harnessId: HarnessId;
    readonly nativeSessionId: string;
    readonly roomId: string;
    readonly ownerAccountUserId?: string | undefined;
    readonly dotAccountUserId?: string | undefined;
    readonly ownedRequestIds?: ReadonlySet<string> | undefined;
    readonly state?: HarnessSessionState | undefined;
  },
): HostThreadSnapshot {
  const ordered = sortMessagesChronologically(messages);
  const turns: HostTurnSnapshot[] = [];

  let currentTurn: {
    nativeTurnKey: string;
    input: Array<{ type: "text"; text: string }>;
    items: HostItemSnapshot[];
    startedAtMs?: number | undefined;
    completedAtMs?: number | undefined;
  } | null = null;

  const flush = () => {
    if (!currentTurn) return;
    turns.push({
      nativeTurnRef: nativeTurnRefSchema.parse({
        harnessId: options.harnessId,
        nativeSessionId: options.nativeSessionId,
        nativeTurnKey: currentTurn.nativeTurnKey,
        formatVersion: 1,
      }),
      input: currentTurn.input,
      items: currentTurn.items,
      outcome: { status: "succeeded" },
      ...(currentTurn.startedAtMs ? { startedAtMs: currentTurn.startedAtMs } : {}),
      ...(currentTurn.completedAtMs ? { completedAtMs: currentTurn.completedAtMs } : {}),
    });
    currentTurn = null;
  };

  for (const message of ordered) {
    const isAssistant = isCalpicoAssistantMessage(message, {
      ownerAccountUserId: options.ownerAccountUserId,
      dotAccountUserId: options.dotAccountUserId,
      ownedRequestIds: options.ownedRequestIds,
    });

    if (!isAssistant) {
      flush();
      currentTurn = {
        nativeTurnKey: `room-turn-${message.id}`,
        input: message.text ? [{ type: "text", text: message.text }] : [],
        items: [],
        startedAtMs: message.createdAtMs || undefined,
      };
    } else {
      if (!currentTurn) {
        currentTurn = {
          nativeTurnKey: `room-auto-${message.id}`,
          input: [],
          items: [],
          startedAtMs: message.createdAtMs || undefined,
        };
      }
      currentTurn.items.push({
        item: {
          type: "agentMessage",
          itemId: toRoomItemId(message.id),
          text: message.text,
        },
        outcome: { status: "succeeded" },
      });
      if (message.updatedAtMs || message.createdAtMs) {
        currentTurn.completedAtMs = message.updatedAtMs || message.createdAtMs;
      }
    }
  }
  flush();

  return {
    turns,
    ...(options.state ? { state: options.state } : {}),
  };
}

export class RoomDotsSession implements HarnessSession {
  readonly harnessId: HarnessId;
  readonly capabilities: HarnessSessionCapabilities = ROOM_DOTS_SESSION_CAPABILITIES;
  readonly initialState: HarnessSessionState;
  readonly initialUsage = null;
  readonly outputs: AsyncIterable<HarnessOutput>;

  readonly #dotId: string;
  readonly #roomId: string;
  readonly #calpico: CalpicoClient;
  readonly #celsius: CelsiusClient;
  readonly #wsPollIntervalMs: number;
  readonly #degradedPollIntervalMs: number;
  readonly #wsSilentThresholdMs: number;
  readonly #settleDelayMs: number;
  readonly #cancelGraceMs: number;
  readonly #now: () => Date;
  readonly #onTurnCompleted?: (() => void) | undefined;
  readonly #onClose?: (() => void) | undefined;
  readonly #channel = new HarnessOutputChannel<HarnessOutput>();
  readonly #nativeRef: NativeSessionRef;
  readonly #resolvedModelLabel: string;

  #nativeRefPublished: boolean;
  #ownerAccountUserId?: string | undefined;
  #dotAccountUserId?: string | undefined;
  #activeTurn: ActiveRoomTurn | null = null;
  #baselineSeeded = false;
  #knownMessageIds = new Set<string>();
  #knownMessageText = new Map<string, string>();
  #ownedRequestIds = new Set<string>();
  #retiredMessageIds = new Set<string>();
  #pollInFlight = false;
  #closed = false;
  #faulted = false;

  constructor(options: RoomDotsSessionOptions) {
    this.harnessId = options.harnessId;
    this.#dotId = options.dotId;
    this.#roomId = options.roomId;
    this.#calpico = options.calpico;
    this.#ownerAccountUserId = options.dotMeta?.ownerAccountUserId;
    this.#dotAccountUserId = options.dotMeta?.dotAccountUserId;
    this.#wsPollIntervalMs = options.wsPollIntervalMs ?? DEFAULT_ROOM_WS_POLL_MS;
    this.#degradedPollIntervalMs = options.degradedPollIntervalMs ?? DEFAULT_ROOM_DEGRADED_POLL_MS;
    this.#wsSilentThresholdMs = options.wsSilentThresholdMs ?? DEFAULT_ROOM_WS_SILENT_THRESHOLD_MS;
    this.#settleDelayMs = options.settleDelayMs ?? DEFAULT_ROOM_SETTLE_DELAY_MS;
    this.#cancelGraceMs = options.cancelGraceMs ?? DEFAULT_ROOM_CANCEL_GRACE_MS;
    this.#now = options.now ?? (() => new Date());
    this.#onTurnCompleted = options.onTurnCompleted;
    this.#onClose = options.onClose;

    this.#nativeRef = nativeSessionRefSchema.parse({
      harnessId: this.harnessId,
      nativeSessionId: formatRoomSessionId(this.#dotId, this.#roomId),
      formatVersion: 1,
    });
    this.#nativeRefPublished = options.deferNativeRefUntilFirstTurn !== true;
    this.#resolvedModelLabel = options.dotMeta?.displayName
      ? `OpenAI Dots (${options.dotMeta.displayName})`
      : OPENAI_DOTS_DEFAULT_MODEL_LABEL;
    this.initialState = this.#buildState();
    this.outputs = this.#channel.outputs;

    this.#celsius = new CelsiusClient({
      auth: options.auth,
      calpico: options.calpico,
      roomId: this.#roomId,
      origin: options.origin,
      environment: options.environment,
      pingIntervalMs: options.celsiusPingIntervalMs,
      reconnectMinMs: options.celsiusReconnectMinMs,
      reconnectMaxMs: options.celsiusReconnectMaxMs,
      now: this.#now,
      onEvent: (event) => this.#handleCelsiusEvent(event),
      onAuthFailure: (error) => this.#handleFatalAuthError(error),
      onStatusChange: () => {
        if (this.#activeTurn && !this.#activeTurn.settled) {
          this.#rescheduleAdaptivePoll(this.#activeTurn);
        }
      },
    });
  }

  /** Exposed for focused diagnostics and tests. */
  get celsius(): CelsiusClient {
    return this.#celsius;
  }

  notifyAccountCreditsChanged(): void {
    if (this.#closed) return;
    this.#channel.emit({
      kind: "event",
      event: { type: "session.accountCredits.changed" },
    });
  }

  /** Computes the current adaptive poll cadence (8s with healthy WS, 1.8s when disconnected or silent >45s). */
  currentPollIntervalMs(): number {
    if (!this.#celsius.isConnected) return this.#degradedPollIntervalMs;
    const nowMs = this.#now().getTime();
    const silentMs = nowMs - this.#celsius.lastEventAtMs;
    if (silentMs > this.#wsSilentThresholdMs) return this.#degradedPollIntervalMs;
    return this.#wsPollIntervalMs;
  }

  async readSnapshot(): Promise<HarnessResult<HostThreadSnapshot>> {
    if (this.#closed || this.#faulted) {
      return {
        ok: false,
        error: makeHarnessError("invalidState", "OpenAI Dots room session is closed"),
      };
    }
    if (!this.#nativeRefPublished) {
      return { ok: true, value: { turns: [], state: this.#buildState() } };
    }
    try {
      await this.#ensureDotRoleMetadata();
      const page = await this.#calpico.listRoomMessages(this.#roomId, {
        limit: MAX_CALPICO_ROOM_MESSAGES_LIMIT,
      });
      this.#seedBaselineFromMessages(page.items);
      return {
        ok: true,
        value: projectRoomMessagesToSnapshot(page.items, {
          harnessId: this.harnessId,
          nativeSessionId: this.#nativeRef.nativeSessionId,
          roomId: this.#roomId,
          ownerAccountUserId: this.#ownerAccountUserId,
          dotAccountUserId: this.#dotAccountUserId,
          ownedRequestIds: this.#ownedRequestIds,
          state: this.#buildState(),
        }),
      };
    } catch (error) {
      if (isDotsAuthError(error)) {
        this.#handleFatalAuthError(
          error instanceof OpenAiDotsError
            ? error
            : new OpenAiDotsError("Authentication required", "auth_unauthorized", { status: 401 }),
        );
      }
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
        error: makeHarnessError("invalidState", "OpenAI Dots room session is no longer active"),
      };
    }

    switch (command.type) {
      case "turn.start":
        return this.#handleTurnStart(command);
      case "turn.cancel":
        return this.#handleTurnCancel(command);
      case "turn.steer":
        return unsupportedSteer("OpenAI Dots rooms do not support native mid-turn steer");
      case "interaction.respond":
        return {
          ok: false,
          error: makeHarnessError(
            "unsupported",
            "OpenAI Dots rooms do not expose host interaction prompts",
          ),
        };
      case "model.select":
        return {
          ok: false,
          error: makeHarnessError(
            "unsupported",
            "Imported OpenAI Dots rooms use the Dot's cloud configuration and do not support model switching",
          ),
        };
      case "thinking.select":
        return {
          ok: false,
          error: makeHarnessError(
            "unsupported",
            "Imported OpenAI Dots rooms do not support thinking effort switching",
          ),
        };
      case "permissionMode.select":
        return {
          ok: false,
          error: makeHarnessError(
            "unsupported",
            "OpenAI Dots rooms do not support local permission modes",
          ),
        };
    }
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    this.#clearActiveTurnTimers(this.#activeTurn);
    this.#activeTurn = null;
    this.#celsius.close();
    this.#channel.end();
    this.#onClose?.();
  }

  #buildState(): HarnessSessionState {
    return {
      ...(this.#nativeRefPublished ? { nativeRef: this.#nativeRef } : {}),
      effectiveModel: OPENAI_DOTS_DEFAULT_MODEL_REF,
      resolvedModelLabel: this.#resolvedModelLabel,
    };
  }

  async #ensureDotRoleMetadata(): Promise<void> {
    if (this.#ownerAccountUserId || this.#dotAccountUserId) return;
    try {
      const listed = await this.#calpico.listDots({ limit: 25 });
      const matched = listed.items.find(
        (dot) => dot.id === this.#dotId || dot.messagingRoomId === this.#roomId,
      );
      if (matched) {
        this.#ownerAccountUserId = matched.ownerAccountUserId;
        this.#dotAccountUserId = matched.dotAccountUserId;
      }
    } catch {
      // Best-effort metadata enrichment; message classifier also inspects prefixes and metadata.
    }
  }

  #seedBaselineFromMessages(messages: readonly CalpicoRoomMessage[]): void {
    this.#baselineSeeded = true;
    for (const msg of messages) {
      this.#knownMessageIds.add(msg.id);
      this.#knownMessageText.set(msg.id, msg.text);
    }
  }

  async #handleTurnStart(command: TurnStartCommand): Promise<HarnessResult<TurnStartAccepted>> {
    if (this.#activeTurn) {
      return {
        ok: false,
        error: makeHarnessError("sessionBusy", "Another Turn is already active on this room"),
      };
    }

    const text = command.input.map((part) => part.text).join("\n");
    const requestId = randomUUID();
    const idempotencyToken = randomUUID();
    const active: ActiveRoomTurn = {
      turnId: command.turnId,
      requestId,
      startedAtMs: this.#now().getTime(),
      cancelling: false,
      settled: false,
      bubbles: new Map(),
    };
    this.#activeTurn = active;

    try {
      await this.#ensureDotRoleMetadata();
      if (!this.#baselineSeeded) {
        const baseline = await this.#calpico.listRoomMessages(this.#roomId, {
          limit: MAX_CALPICO_ROOM_MESSAGES_LIMIT,
        });
        this.#seedBaselineFromMessages(baseline.items);
      }

      this.#ownedRequestIds.add(requestId);
      const posted = await this.#calpico.postRoomMessage(this.#roomId, text, {
        requestId,
        idempotencyToken,
      });

      if (this.#closed || this.#activeTurn !== active) {
        return { ok: true, value: { turnId: command.turnId } };
      }

      if (posted) {
        active.userMessageId = posted.id;
        this.#knownMessageIds.add(posted.id);
        this.#knownMessageText.set(posted.id, posted.text);
      }

      if (!this.#nativeRefPublished) {
        this.#nativeRefPublished = true;
        this.#channel.emit({
          kind: "event",
          event: { type: "session.state.changed", state: this.#buildState() },
        });
      }

      this.#channel.emit({
        kind: "event",
        event: { type: "turn.started", turnId: command.turnId },
      });

      this.#celsius.start();
      this.#rescheduleAdaptivePoll(active);
      return { ok: true, value: { turnId: command.turnId } };
    } catch (error) {
      if (this.#activeTurn === active) {
        this.#clearActiveTurnTimers(active);
        this.#activeTurn = null;
      }
      if (isDotsAuthError(error)) {
        this.#handleFatalAuthError(
          error instanceof OpenAiDotsError
            ? error
            : new OpenAiDotsError("Authentication required", "auth_unauthorized", { status: 401 }),
        );
      }
      return { ok: false, error: toHarnessError(error, "turn.start") };
    }
  }

  async #handleTurnCancel(command: TurnCancelCommand): Promise<HarnessResult<TurnCancelAccepted>> {
    const active = this.#activeTurn;
    if (!active || active.turnId !== command.turnId || active.settled) {
      return {
        ok: false,
        error: makeHarnessError("invalidState", "No matching active Turn to cancel"),
      };
    }

    if (!active.cancelling) {
      active.cancelling = true;
      const controller = new AbortController();
      active.cancelTimer = setTimeout(() => {
        controller.abort();
        if (this.#activeTurn === active && !active.settled) {
          this.#settleActiveTurn(active, { status: "cancelled", reason: "Paused Dot runtime" });
        }
      }, this.#cancelGraceMs);
      active.cancelTimer.unref?.();

      void this.#calpico
        .pauseDotRuntime(this.#dotId, { signal: controller.signal })
        .catch(() => undefined)
        .finally(() => {
          if (this.#activeTurn === active && !active.settled) {
            this.#settleActiveTurn(active, { status: "cancelled", reason: "Paused Dot runtime" });
          }
        });
    }
    return { ok: true, value: { cancellationRequested: true } };
  }

  #rescheduleAdaptivePoll(active: ActiveRoomTurn): void {
    if (this.#closed || this.#faulted || active.settled || this.#activeTurn !== active) return;
    if (active.pollTimer) {
      clearTimeout(active.pollTimer);
      active.pollTimer = undefined;
    }
    const delayMs = this.currentPollIntervalMs();
    active.pollTimer = setTimeout(() => {
      active.pollTimer = undefined;
      void this.#pollRoomMessages(active);
    }, delayMs);
    active.pollTimer.unref?.();
  }

  async #pollRoomMessages(active: ActiveRoomTurn): Promise<void> {
    if (this.#closed || this.#faulted || active.settled || this.#activeTurn !== active) return;
    if (this.#pollInFlight) {
      this.#rescheduleAdaptivePoll(active);
      return;
    }
    this.#pollInFlight = true;
    try {
      const page = await this.#calpico.listRoomMessages(this.#roomId, {
        limit: MAX_CALPICO_ROOM_MESSAGES_LIMIT,
      });
      if (this.#closed || this.#faulted || active.settled || this.#activeTurn !== active) return;
      for (const msg of sortMessagesChronologically(page.items)) {
        this.#ingestRoomMessage(msg);
      }
    } catch (error) {
      if (isDotsAuthError(error)) {
        this.#handleFatalAuthError(
          error instanceof OpenAiDotsError
            ? error
            : new OpenAiDotsError("Authentication required", "auth_unauthorized", { status: 401 }),
        );
        return;
      }
    } finally {
      this.#pollInFlight = false;
    }
    if (!this.#closed && !this.#faulted && !active.settled && this.#activeTurn === active) {
      this.#rescheduleAdaptivePoll(active);
    }
  }

  #handleCelsiusEvent(event: CelsiusRoomEvent): void {
    if (this.#closed || this.#faulted) return;
    if (event.kind === "message" && event.message) {
      this.#ingestRoomMessage(event.message);
      return;
    }
    if (event.kind === "activity" && this.#activeTurn && !this.#activeTurn.settled) {
      void this.#pollRoomMessages(this.#activeTurn);
    }
  }

  #ingestRoomMessage(message: CalpicoRoomMessage): void {
    if (this.#closed || this.#faulted) return;
    if (this.#retiredMessageIds.has(message.id)) return;

    const isAssistant = isCalpicoAssistantMessage(message, {
      ownerAccountUserId: this.#ownerAccountUserId,
      dotAccountUserId: this.#dotAccountUserId,
      ownedRequestIds: this.#ownedRequestIds,
    });

    const previouslyKnown = this.#knownMessageIds.has(message.id);
    const previousText = this.#knownMessageText.get(message.id);
    this.#knownMessageIds.add(message.id);
    this.#knownMessageText.set(message.id, message.text);

    if (!isAssistant) {
      if (
        this.#activeTurn &&
        !this.#activeTurn.userMessageId &&
        message.requestId === this.#activeTurn.requestId
      ) {
        this.#activeTurn.userMessageId = message.id;
      }
      return;
    }

    // Ignore unchanged historical assistant messages that existed before this turn.
    if (
      previouslyKnown &&
      previousText === message.text &&
      !this.#activeTurn?.bubbles.has(message.id)
    ) {
      return;
    }

    const active = this.#activeTurn;
    if (active && !active.settled) {
      this.#applyAssistantMessageToActiveTurn(active, message);
      return;
    }

    // No active turn: project unseen assistant message as an autonomous turn.
    if (!previouslyKnown && message.text.trim()) {
      const snapshot: HostTurnSnapshot = {
        nativeTurnRef: nativeTurnRefSchema.parse({
          harnessId: this.harnessId,
          nativeSessionId: this.#nativeRef.nativeSessionId,
          nativeTurnKey: `room-auto-${message.id}`,
          formatVersion: 1,
        }),
        input: [],
        items: [
          {
            item: {
              type: "agentMessage",
              itemId: toRoomItemId(message.id),
              text: message.text,
            },
            outcome: { status: "succeeded" },
          },
        ],
        outcome: { status: "succeeded" },
        ...(message.createdAtMs ? { startedAtMs: message.createdAtMs } : {}),
        ...(message.updatedAtMs ? { completedAtMs: message.updatedAtMs } : {}),
      };
      this.#channel.emit({
        kind: "event",
        event: { type: "turn.autonomous.completed", snapshot },
      });
    }
  }

  #applyAssistantMessageToActiveTurn(active: ActiveRoomTurn, message: CalpicoRoomMessage): void {
    let bubble = active.bubbles.get(message.id);
    if (bubble) {
      // Strictly prevent emitting `item.updated` for a bubble that has already been marked `done`.
      if (bubble.done) return;
    } else {
      if (!active.firstAssistantMessageId) {
        active.firstAssistantMessageId = message.id;
      }
      bubble = {
        messageId: message.id,
        itemId: toRoomItemId(message.id),
        text: "",
        done: false,
      };
      active.bubbles.set(message.id, bubble);
      this.#channel.emit({
        kind: "event",
        event: {
          type: "item.started",
          turnId: active.turnId,
          item: {
            type: "agentMessage",
            itemId: bubble.itemId,
            text: "",
          },
        },
      });
    }

    if (message.text !== bubble.text) {
      if (message.text.startsWith(bubble.text)) {
        const suffix = message.text.slice(bubble.text.length);
        if (suffix) {
          this.#channel.emit({
            kind: "event",
            event: {
              type: "item.updated",
              turnId: active.turnId,
              itemId: bubble.itemId,
              update: { type: "text.append", text: suffix },
            },
          });
        }
      } else {
        this.#channel.emit({
          kind: "event",
          event: {
            type: "item.updated",
            turnId: active.turnId,
            itemId: bubble.itemId,
            update: { type: "text.replace", text: message.text },
          },
        });
      }
      bubble.text = message.text;
    }

    this.#resetSettleTimer(active);
  }

  #resetSettleTimer(active: ActiveRoomTurn): void {
    if (active.settleTimer) {
      clearTimeout(active.settleTimer);
      active.settleTimer = undefined;
    }
    active.settleTimer = setTimeout(() => {
      active.settleTimer = undefined;
      if (this.#activeTurn === active && !active.settled) {
        this.#settleActiveTurn(active, { status: "succeeded" });
      }
    }, this.#settleDelayMs);
    active.settleTimer.unref?.();
  }

  #settleActiveTurn(active: ActiveRoomTurn, outcome: TurnOutcome): void {
    if (active.settled) return;
    active.settled = true;
    this.#clearActiveTurnTimers(active);

    const itemOutcome: HostItemOutcome =
      outcome.status === "cancelled"
        ? { status: "cancelled" }
        : outcome.status === "failed"
          ? { status: "failed", error: outcome.error }
          : { status: "succeeded" };

    for (const bubble of active.bubbles.values()) {
      if (outcome.status === "cancelled") {
        this.#retiredMessageIds.add(bubble.messageId);
      }
      if (bubble.done) continue;
      bubble.done = true;
      this.#channel.emit({
        kind: "event",
        event: {
          type: "item.completed",
          turnId: active.turnId,
          snapshot: {
            item: {
              type: "agentMessage",
              itemId: bubble.itemId,
              text: bubble.text,
            },
            outcome: itemOutcome,
          },
        },
      });
    }

    if (this.#activeTurn === active) {
      this.#activeTurn = null;
    }

    const turnKey = active.userMessageId ?? active.firstAssistantMessageId;
    const nativeTurnRef = turnKey
      ? nativeTurnRefSchema.parse({
          harnessId: this.harnessId,
          nativeSessionId: this.#nativeRef.nativeSessionId,
          nativeTurnKey: `room-turn-${turnKey}`,
          formatVersion: 1,
        })
      : undefined;

    this.#channel.emit({
      kind: "event",
      event: {
        type: "turn.completed",
        turnId: active.turnId,
        ...(nativeTurnRef ? { nativeTurnRef } : {}),
        outcome,
      },
    });

    if (outcome.status === "succeeded") {
      this.#onTurnCompleted?.();
    }
  }

  #handleFatalAuthError(error: OpenAiDotsError): void {
    if (this.#closed || this.#faulted) return;
    this.#faulted = true;
    this.#celsius.close();
    const harnessError: HarnessError = toHarnessError(error, "auth");
    const active = this.#activeTurn;
    if (active && !active.settled) {
      this.#settleActiveTurn(active, { status: "failed", error: harnessError });
    }
    this.#channel.emit({
      kind: "event",
      event: { type: "session.faulted", error: harnessError },
    });
  }

  #clearActiveTurnTimers(active: ActiveRoomTurn | null): void {
    if (!active) return;
    if (active.pollTimer) {
      clearTimeout(active.pollTimer);
      active.pollTimer = undefined;
    }
    if (active.settleTimer) {
      clearTimeout(active.settleTimer);
      active.settleTimer = undefined;
    }
    if (active.cancelTimer) {
      clearTimeout(active.cancelTimer);
      active.cancelTimer = undefined;
    }
  }
}
