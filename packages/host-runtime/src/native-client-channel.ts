import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type { JsonObject, JsonValue } from "@codexhost/protocol-core";
import {
  clientThreadSnapshotSchema,
  isArchivedOfficialThread,
  jsonValueSchema,
  NATIVE_CODEX_GOAL_METHOD,
  type ClientChannelCursor,
  type ClientInteraction,
  type ClientSnapshotOptions,
  type ClientThreadSnapshot,
  type ComposerSuggestionParams,
  type GroupInteractionQuestionAnswer,
  type ThreadHandoffMetadata,
  type ThreadRoleSnapshot,
} from "@codexhost/shared-contracts";
import { extractClientQuestionAnswerItems } from "./group-interactions.js";

import { ItemDeltaOffsetTracker, type ClientChannelEvents } from "./client-channel-events.js";
import { ClientChannelRequestError } from "./client-channel-error.js";
import { compactClientSnapshot } from "./client-snapshot-compaction.js";
import {
  canUseCodexApprovalPolicy,
  CODEX_APPROVE_FOR_ME_MODE,
  CODEX_DANGER_FULL_ACCESS_PROFILE,
  codexApproveForMeSettings,
  codexDangerFullAccessSettings,
  isApprovalPolicyRejectionError,
  nativePermissionSettingsMatch,
} from "./codex-runtime/native-permission-presets.js";
import {
  canInheritOfficialForkModel,
  nativeCollaborationMode,
  nativeCollaborationSettingsMatch,
  nativeThreadConfiguration,
  updateNativeThreadSettings,
} from "./codex-runtime/native-thread-controls.js";
import { requestNativeGoal } from "./codex-runtime/native-goal.js";
import { ComposerSuggestions } from "./codex-runtime/composer-suggestions.js";
import { sendNativeQueuedMessage } from "./native-queued-steering.js";
import { submitNativeQueuedInput } from "./native-queued-input.js";
import {
  EPHEMERAL_TURNS_UNSUPPORTED_ERROR,
  FIRST_HISTORY_NOT_READY_MESSAGE,
  NativeFirstHistoryRead,
  firstHistoryPending,
  isUnmaterializedTurnsError,
} from "./native-first-history.js";
import { requestNativeHistory } from "./native-deferred-turns.js";
import { NativeClientItems } from "./native-client-items.js";
import { CHANGED_METHODS, RESUME_BEFORE } from "./native-client-request-policy.js";
import {
  NativeRealtimeVoice,
  NativeRealtimeVoiceGate,
} from "./codex-runtime/native-realtime-voice.js";
import { NativeThreadProgress } from "./native-thread-progress.js";
import { NATIVE_ASYNC_QUESTION_WINDOW, NativeAsyncQuestions } from "./native-async-questions.js";
import { browserOriginApproval, isPersistentBrowserOrigin } from "./native-elicitation.js";
import { nativeInteraction, nativeResponse } from "./native-interactions.js";
import { isNativeThreadActivityMethod } from "./native-thread-idle-release.js";

export type NativeClientReply =
  { result: JsonValue } | { error: { code: number; message: string } };

const readOnlyActivitySnapshotContext = new AsyncLocalStorage<boolean>();

/**
 * Mark an activity-monitoring snapshot read as strictly read-only so NativeClientChannel
 * inspects state via `thread/read` + `thread/turns/list` without issuing `thread/resume`
 * and pinning cold official Threads into `codex app-server` memory.
 */
export function runInReadOnlyActivitySnapshot<T>(operation: () => Promise<T>): Promise<T> {
  return readOnlyActivitySnapshotContext.run(true, operation);
}

export interface NativeSnapshotExtras {
  readonly includeQueue?: boolean | undefined;
  readonly readOnly?: boolean | undefined;
  readonly handoff?: Promise<ThreadHandoffMetadata | undefined> | undefined;
  readonly roleSnapshot?: Promise<ThreadRoleSnapshot | undefined> | undefined;
  readonly clientIdForTurn?: ((turnId: string) => string | undefined) | undefined;
}

export interface NativeClientChannelDependencies {
  readonly events: ClientChannelEvents;
  readonly asyncQuestions?: NativeAsyncQuestions;
  refreshBeforeRequest?(): Promise<void> | undefined;
  hasActiveOrPendingTurn?(threadId: string): boolean;
  request(method: string, params: JsonObject, beforeSend?: () => void): Promise<NativeClientReply>;
  /** Also reports the JSON-RPC id this connection sends, so `thread/sample` can be cancelled. */
  requestWithId?(
    method: string,
    params: JsonObject,
    onRequestId: (id: string | number) => void,
  ): Promise<NativeClientReply>;
  respond(
    requestId: string | number,
    result: JsonValue,
    error?: { code: number; message: string },
  ): Promise<void>;
  desktopConnected?(): boolean;
  readThreadHandoff?(threadId: string): Promise<ThreadHandoffMetadata | null>;
  readThreadRoleSnapshot?(threadId: string): Promise<ThreadRoleSnapshot | null>;
  recoverZeroTurnHandoffArchive?(
    threadId: string,
    error: { code: number; message: string },
  ): Promise<boolean>;
  runThreadOperation?<T>(
    threadId: string,
    operation: () => Promise<T>,
    options?: { touch?: boolean },
  ): Promise<T>;
  onQuestionAnswered?(event: {
    readonly threadId: string;
    readonly requestId: string | number;
    readonly turnId?: string | undefined;
    readonly allowSticky: boolean;
    readonly items: readonly GroupInteractionQuestionAnswer[];
  }): void;
}

interface PendingNativeInteraction {
  readonly checkingBrowserPolicy?: boolean;
  readonly requestId: string;
  readonly nativeRequestId: string | number;
  readonly threadId: string;
  readonly method: string;
  readonly params: JsonObject;
  readonly kind: "approval" | "question";
  readonly interaction: ClientInteraction["interaction"];
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isJsonObject = (value: unknown): value is JsonObject => isRecord(value);

const requestKey = (id: string | number): string => JSON.stringify([typeof id, id]);
const NATIVE_REQUEST_PREFIX = "codexhost:native-interaction:";
const BROWSER_POLICY_TIMEOUT_MS = 2_000;

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function threadIdFromParams(params: Record<string, unknown>): string | undefined {
  const direct = stringValue(params.threadId);
  if (direct) return direct;
  const thread = isRecord(params.thread) ? stringValue(params.thread.id) : undefined;
  if (thread) return thread;
  const turn = isRecord(params.turn) ? stringValue(params.turn.threadId) : undefined;
  if (turn) return turn;
  const item = isRecord(params.item) ? stringValue(params.item.threadId) : undefined;
  return item;
}

function resultObject(reply: NativeClientReply): JsonObject | undefined {
  return "result" in reply && isJsonObject(reply.result) ? reply.result : undefined;
}

function resultThread(reply: NativeClientReply): JsonObject | undefined {
  const result = resultObject(reply);
  return result && isJsonObject(result.thread) ? result.thread : undefined;
}

function relatedRelationFromNativeThread(
  thread: Record<string, unknown>,
): { parentId: string; kind: "subagent" | "sidechat" } | undefined {
  if (thread.ephemeral === true) return undefined;
  if (typeof thread.attachedToThreadId === "string" && thread.attachedToThreadId.length > 0) {
    return { parentId: thread.attachedToThreadId, kind: "sidechat" };
  }
  const source = isRecord(thread.source) ? thread.source : undefined;
  const subAgent =
    source && isRecord(source.subAgent)
      ? source.subAgent
      : source && isRecord(source.subagent)
        ? source.subagent
        : undefined;
  const spawn =
    subAgent && isRecord(subAgent.thread_spawn)
      ? subAgent.thread_spawn
      : subAgent && isRecord(subAgent.threadSpawn)
        ? subAgent.threadSpawn
        : undefined;
  const parentId =
    spawn && typeof spawn.parent_thread_id === "string" && spawn.parent_thread_id.length > 0
      ? spawn.parent_thread_id
      : spawn && typeof spawn.parentThreadId === "string" && spawn.parentThreadId.length > 0
        ? spawn.parentThreadId
        : undefined;
  if (parentId) return { parentId, kind: "subagent" };
  return undefined;
}

function turnIdFromPage(turn: unknown): string | undefined {
  if (!isRecord(turn) || typeof turn.id !== "string") return undefined;
  return turn.status === "inProgress" ? turn.id : undefined;
}

interface NativeReadOptions {
  onRetry?: () => void;
  /** First-turn scope of one foreground snapshot; set only by `#snapshot`. */
  firstHistory?: NativeFirstHistoryRead;
}
const EMPTY_ROLLOUT_ERROR =
  /^failed to (?:read thread|load thread history for thread ([^\s:]+)): thread-store internal error: failed to read session metadata ([\s\S]+): rollout at \2 is empty$/u;
const LIST_TURNS_UNSUPPORTED_ERROR = "list_turns is not supported yet";
const EPHEMERAL_QUEUE_UNSUPPORTED_ERROR = (threadId: string) =>
  `ephemeral thread does not support queued submissions: ${threadId}`;
const HISTORY_MATERIALIZATION_UNSUPPORTED_ERRORS = new Set([
  LIST_TURNS_UNSUPPORTED_ERROR,
  "paginated_threads is not supported yet",
]);

/** Native Codex side of the Host client channel. It is attached to the shared
 * service's existing official session; it never creates an app-server. */
export class NativeClientChannel {
  readonly #host: NativeClientChannelDependencies;
  readonly #knownThreads = new Set<string>();
  readonly #ephemeralThreads = new Set<string>();
  readonly #resumedThreads = new Set<string>();
  readonly #startedThreads = new Set<string>();
  readonly #configuration = new Map<string, ReturnType<typeof nativeThreadConfiguration>>();
  readonly #lastConfirmedConfiguration = new Map<
    string,
    ReturnType<typeof nativeThreadConfiguration>
  >();
  readonly #collaborationModes = new Map<string, "plan" | "default">();
  readonly #unconfirmedModes = new Map<
    string,
    { settings: JsonObject; canRead: boolean; firstTurn?: "ready" | "started" }
  >();
  readonly #settingsListeners = new Set<(value: JsonValue) => void>();
  readonly #changingMode = new Set<string>();
  readonly #sending = new Map<string, number>();
  readonly #knownRuntimeStatus = new Map<string, string>();
  readonly #knownQueueEmpty = new Set<string>();
  readonly #items = new NativeClientItems();
  // Native thread reads omit plans. Keep the latest notification for the loaded turn.
  readonly #plans = new Map<string, NonNullable<ClientThreadSnapshot["turnPlan"]>>();
  readonly #progress = new NativeThreadProgress();
  readonly #voice = new NativeRealtimeVoice();
  readonly #voiceGate: NativeRealtimeVoiceGate;
  readonly #deltaTracker = new ItemDeltaOffsetTracker();
  readonly #asyncQuestions: NativeAsyncQuestions;
  readonly #ownsAsyncQuestions: boolean;
  readonly #pending = new Map<string, PendingNativeInteraction>();
  readonly #pendingNativeIds = new Map<string, string>();
  readonly #unconfirmedResponses = new Set<string>();
  readonly #interactionErrors = new Map<string, string>();
  readonly #goalWrites = new Set<string>();
  readonly #reverts = new Set<string>();
  readonly #relatedChildren = new Map<
    string,
    { parentId: string; kind: "subagent" | "sidechat" }
  >();
  #generationToken = 0;

  #suggestions: ComposerSuggestions;

  constructor(host: NativeClientChannelDependencies) {
    this.#host = host;
    this.#voiceGate = new NativeRealtimeVoiceGate(
      this.#voice,
      this.#unconfirmedModes,
      this.#startedThreads,
      this.#changingMode,
      this.#reverts,
      this.#sending,
      (method, params) => this.#dispatchRequest(method, params),
    );
    this.#ownsAsyncQuestions = host.asyncQuestions === undefined;
    this.#asyncQuestions = host.asyncQuestions ?? new NativeAsyncQuestions();
    this.#suggestions = new ComposerSuggestions({
      publish: (suggestion) => this.#host.events.composerSuggestion(suggestion),
      request: (method, params, onRequestId) =>
        this.#sendSuggestionRequest(method, params, onRequestId),
      isBusy: (threadId) =>
        this.#sending.has(threadId) ||
        this.#reverts.has(threadId) ||
        [...this.#pending.values()].some((item) => item.threadId === threadId),
    });
  }

  noteThread(threadId: string): void {
    this.#knownThreads.add(threadId);
  }

  #noteEphemeral(threadId: string, ephemeral: unknown): void {
    if (ephemeral === true) {
      this.#ephemeralThreads.add(threadId);
      this.#knownThreads.delete(threadId);
    } else if (ephemeral === false) {
      this.#ephemeralThreads.delete(threadId);
    }
  }

  observeMessage(value: JsonValue): void {
    if (!isRecord(value) || typeof value.method !== "string") return;
    const params = isRecord(value.params) ? (value.params as JsonObject) : {};
    const threadId = threadIdFromParams(params);
    if (threadId && value.method === "thread/started" && isRecord(params.thread)) {
      this.#noteEphemeral(threadId, params.thread.ephemeral);
    }
    const statusUnloaded =
      value.method === "thread/status/changed" &&
      isRecord(params.status) &&
      params.status.type === "notLoaded";
    if (threadId && this.#ephemeralThreads.has(threadId)) {
      if (value.method === "thread/deleted") {
        this.#forgetThread(threadId);
      } else if (value.method === "thread/closed" || statusUnloaded) {
        this.#clearLoadedThreadState(threadId);
        this.#lastConfirmedConfiguration.delete(threadId);
        this.#ephemeralThreads.delete(threadId);
      }
      return;
    }
    if (
      value.method === "thread/prediction/updated" ||
      value.method === "thread/sample/textDelta"
    ) {
      this.#suggestions.observeMessage(value.method, params);
      return;
    }
    this.#suggestions.observeMessage(value.method, params);
    this.#progress.observe(value);
    this.#items.observe(value.method, params);
    for (const listener of this.#settingsListeners) listener(value);
    const asyncQuestionsChanged = this.#asyncQuestions.observe(value.method, params);
    if (threadId) {
      if (value.method === "turn/started" && isRecord(params.turn)) {
        const turnId = stringValue(params.turn.id);
        if (turnId && this.#plans.get(threadId)?.turnId !== turnId) {
          this.#plans.set(threadId, { turnId, plan: [] });
        }
      } else if (value.method === "turn/plan/updated") {
        const current = this.#plans.get(threadId);
        const parsed = clientThreadSnapshotSchema.shape.turnPlan.safeParse(params);
        if (parsed.success && parsed.data && (!current || current.turnId === parsed.data.turnId)) {
          this.#plans.set(threadId, parsed.data);
        }
      }
      this.#voice.observe(threadId, value.method, params);
      if (value.method === "thread/deleted") {
        const related = this.#relatedChildren.get(threadId);
        this.#forgetThread(threadId);
        this.#host.events.changed(threadId, value.method);
        if (related) {
          this.#host.events.relatedThreadsChanged(related.parentId, related.kind, threadId);
        }
        return;
      }
      this.noteThread(threadId);
      if (value.method === "thread/started" && isRecord(params.thread)) {
        const related = relatedRelationFromNativeThread(params.thread);
        if (related) {
          this.#relatedChildren.set(threadId, related);
        }
      }
      if (value.method === "thread/settings/updated" && isJsonObject(params.threadSettings)) {
        this.#updateConfiguration(threadId, params.threadSettings);
        const mode = nativeCollaborationMode(params.threadSettings);
        if (mode) {
          this.#collaborationModes.set(threadId, mode);
          const pending = this.#unconfirmedModes.get(threadId);
          if (pending && nativeCollaborationSettingsMatch(pending.settings, params.threadSettings))
            this.#unconfirmedModes.delete(threadId);
        }
      }
      if (value.method === "thread/started") this.#startedThreads.add(threadId);
      if (
        value.method === "thread/status/changed" &&
        isRecord(params.status) &&
        typeof params.status.type === "string"
      ) {
        this.#knownRuntimeStatus.set(threadId, params.status.type);
      }
      if (value.method.startsWith("thread/queue/")) {
        if (Array.isArray(params.data) && params.data.length === 0) {
          this.#knownQueueEmpty.add(threadId);
        } else {
          this.#knownQueueEmpty.delete(threadId);
        }
      }
      if (value.method === "thread/closed" || statusUnloaded) {
        this.#clearLoadedThreadState(threadId);
      }
      const completedTurn =
        value.method === "turn/completed" && isRecord(params.turn) ? params.turn : undefined;
      const endedTurn = completedTurn?.id;
      if (value.method === "turn/completed") {
        // Wait for an explicit idle status/read before treating the Thread as idle again.
        this.#knownRuntimeStatus.delete(threadId);
      }
      let clearedPending = false;
      if (value.method === "thread/closed" || typeof endedTurn === "string") {
        for (const pending of this.#pending.values()) {
          if (
            pending.kind === "question" &&
            pending.threadId === threadId &&
            (value.method === "thread/closed" || pending.params.turnId === endedTurn)
          ) {
            this.#deletePending(pending.requestId);
            clearedPending = true;
          }
        }
      }
      if (value.method === "turn/started") {
        this.#knownRuntimeStatus.set(threadId, "active");
        this.#interactionErrors.delete(threadId);
        const pending = this.#unconfirmedModes.get(threadId);
        if (pending) pending.firstTurn = "started";
      }
      if (!statusUnloaded) {
        const isContextCompaction =
          value.method === "item/completed" &&
          isRecord(params.item) &&
          params.item.type === "contextCompaction";
        if (
          value.method === "turn/completed" &&
          typeof endedTurn === "string" &&
          endedTurn.length > 0
        ) {
          this.#host.events.changed(threadId, value.method, endedTurn, completedTurn?.status);
        } else if (isContextCompaction) {
          this.#host.events.changed(threadId, "thread/compacted");
        } else {
          this.#host.events.changed(threadId, value.method);
        }
        this.#deltaTracker.observe(threadId, value.method, params, this.#host.events);
      }
      if (clearedPending) this.#host.events.changed(threadId, "serverRequest/resolved");
      if (asyncQuestionsChanged)
        this.#host.events.changed(threadId, "codexhost/thread/questions/updated");
      const related = this.#relatedChildren.get(threadId);
      if (
        related &&
        (value.method === "thread/started" ||
          value.method === "thread/status/changed" ||
          value.method === "thread/name/updated" ||
          value.method === "thread/archived" ||
          value.method === "thread/unarchived" ||
          value.method === "turn/started" ||
          value.method === "turn/completed")
      ) {
        this.#host.events.relatedThreadsChanged(related.parentId, related.kind, threadId);
      }
    }
    if (value.method === "serverRequest/resolved") {
      const requestId = params.requestId;
      if (typeof requestId === "string" || typeof requestId === "number") {
        const publicId =
          this.#pendingNativeIds.get(requestKey(requestId)) ??
          (typeof requestId === "string" && this.#pending.has(requestId) ? requestId : undefined);
        if (publicId) {
          const pending = this.#pending.get(publicId);
          this.#deletePending(publicId);
          if (pending) this.#host.events.changed(pending.threadId, value.method);
        }
      }
      return;
    }
    if (typeof value.id !== "string" && typeof value.id !== "number") return;
    const interaction = nativeInteraction(value.method, params);
    if (!interaction) {
      if (this.#host.desktopConnected?.()) return;
      const message = `Web cannot answer official Codex request '${value.method}'. Open Codex Desktop to handle it.`;
      const requestId = value.id;
      void this.#host
        .respond(requestId, null, { code: -32601, message })
        .then(() => {
          this.#progress.observeRequestAnswered(requestId);
          if (threadId) this.#host.events.changed(threadId, "serverRequest/resolved");
        })
        .catch(() => undefined);
      if (threadId) {
        this.#interactionErrors.set(threadId, message);
        this.#host.events.changed(threadId, "nativeInteractionError");
      }
      return;
    }
    if (!threadId) return;
    if (this.#pendingNativeIds.has(requestKey(value.id))) return;
    const publicId = `${NATIVE_REQUEST_PREFIX}${this.#generationToken}:${randomUUID()}`;
    const checkingBrowserPolicy =
      value.method === "mcpServer/elicitation/request" &&
      interaction.kind === "approval" &&
      isPersistentBrowserOrigin(params);
    this.#pending.set(publicId, {
      checkingBrowserPolicy,
      requestId: publicId,
      nativeRequestId: value.id,
      threadId,
      method: value.method,
      params,
      ...interaction,
    });
    this.#pendingNativeIds.set(requestKey(value.id), publicId);
    if (checkingBrowserPolicy) void this.#checkBrowserPolicy(publicId);
  }

  // Clients bind the menu on the first snapshot. Keep the request tracked while
  // checking policy so resolution or a backend restart can still retire it.
  async #checkBrowserPolicy(publicId: string): Promise<void> {
    const requirements = await Promise.race([
      this.#host
        .request("configRequirements/read", {})
        .then((reply) => resultObject(reply)?.requirements)
        .catch(() => undefined),
      delay(BROWSER_POLICY_TIMEOUT_MS, undefined, { ref: false }),
    ]);
    const pending = this.#pending.get(publicId);
    if (!pending || pending.interaction.type !== "approval") return;
    this.#pending.set(publicId, {
      ...pending,
      checkingBrowserPolicy: false,
      interaction: browserOriginApproval(pending.interaction, requirements),
    });
    this.#host.events.changed(pending.threadId, pending.method);
  }

  #updateConfiguration(threadId: string, settings: JsonObject): void {
    const next = nativeThreadConfiguration(settings);
    const previous =
      this.#configuration.get(threadId) ?? this.#lastConfirmedConfiguration.get(threadId);
    const collaborationEffort =
      isRecord(settings.collaborationMode) && isRecord(settings.collaborationMode.settings)
        ? settings.collaborationMode.settings.reasoning_effort
        : undefined;
    const effortOmitted =
      settings.effort === undefined &&
      settings.reasoningEffort === undefined &&
      collaborationEffort === undefined;
    const sameModel =
      previous?.resolvedModelLabel !== undefined &&
      previous.resolvedModelLabel === next.resolvedModelLabel;
    const merged =
      effortOmitted &&
      sameModel &&
      next.effectiveThinkingOptionId === undefined &&
      previous?.effectiveThinkingOptionId !== undefined
        ? { ...next, effectiveThinkingOptionId: previous.effectiveThinkingOptionId }
        : next;
    this.#configuration.set(threadId, merged);
    if (
      merged.effectiveModel !== undefined ||
      merged.effectiveThinkingOptionId !== undefined ||
      merged.effectivePermissionModeId !== undefined
    ) {
      this.#lastConfirmedConfiguration.set(threadId, merged);
    }
  }

  #clearLoadedThreadState(threadId: string): void {
    this.#plans.delete(threadId);
    this.#collaborationModes.delete(threadId);
    this.#unconfirmedModes.delete(threadId);
    this.#resumedThreads.delete(threadId);
    this.#startedThreads.delete(threadId);
    this.#configuration.delete(threadId);
    this.#knownRuntimeStatus.delete(threadId);
    this.#knownQueueEmpty.delete(threadId);
    this.#deltaTracker.clearThread(threadId);
  }

  #forgetThread(threadId: string): void {
    this.#suggestions.forget(threadId);
    this.#knownThreads.delete(threadId);
    this.#ephemeralThreads.delete(threadId);
    this.#relatedChildren.delete(threadId);
    this.#lastConfirmedConfiguration.delete(threadId);
    this.#interactionErrors.delete(threadId);
    this.#clearLoadedThreadState(threadId);
    for (const pending of this.#pending.values()) {
      if (pending.threadId === threadId) this.#deletePending(pending.requestId);
    }
  }

  #deletePending(publicId: string): void {
    const pending = this.#pending.get(publicId);
    if (!pending) return;
    this.#pending.delete(publicId);
    this.#pendingNativeIds.delete(requestKey(pending.nativeRequestId));
  }

  private observeResponse(method: string, params: JsonObject, reply: NativeClientReply): void {
    if ("error" in reply) return;
    const thread = resultThread(reply);
    const opensThread = ["thread/resume", "thread/start", "thread/fork"].includes(method);
    if (method === "thread/fork" && thread?.id === params.threadId) return;
    const threadId = threadIdFromParams(params);
    if (method === "thread/delete") {
      if (threadId) this.#forgetThread(threadId);
      return;
    }
    const result = resultObject(reply) ?? {};
    const mode = nativeCollaborationMode(result);
    if (thread && typeof thread.id === "string") {
      this.#noteEphemeral(thread.id, thread.ephemeral);
      if (!this.#ephemeralThreads.has(thread.id)) this.noteThread(thread.id);
      if (opensThread) this.#resumedThreads.add(thread.id);
      if (method === "thread/start") this.#startedThreads.add(thread.id);
      if (isRecord(thread.status) && typeof thread.status.type === "string") {
        this.#knownRuntimeStatus.set(thread.id, thread.status.type);
      }
      const related = relatedRelationFromNativeThread(thread);
      if (related) {
        this.#relatedChildren.set(thread.id, related);
        if (method === "thread/fork" || method === "thread/start") {
          this.#host.events.relatedThreadsChanged(related.parentId, related.kind, thread.id);
        }
      }
    }
    if (threadId) {
      if (!this.#ephemeralThreads.has(threadId)) this.noteThread(threadId);
      if (method === "thread/resume") this.#resumedThreads.add(threadId);
      if (method === "thread/queue/list") {
        if (Array.isArray(result.data) && result.data.length === 0) {
          this.#knownQueueEmpty.add(threadId);
        } else {
          this.#knownQueueEmpty.delete(threadId);
        }
      } else if (
        method === "thread/queue/add" ||
        method === "thread/queue/update" ||
        method === "thread/queue/delete" ||
        method === "thread/queue/reorder" ||
        method === "thread/queue/start" ||
        method === "codexhost/thread/queue/send-now"
      ) {
        this.#knownQueueEmpty.delete(threadId);
      }
      if (method === "turn/start" || method === "thread/queue/start") {
        this.#knownRuntimeStatus.set(threadId, "active");
        this.#suggestions.invalidateThread(threadId);
      }
      if (method === "thread/archive" || method === "thread/unsubscribe") {
        if (this.#ephemeralThreads.delete(threadId)) {
          this.#lastConfirmedConfiguration.delete(threadId);
        }
        this.#resumedThreads.delete(threadId);
        this.#startedThreads.delete(threadId);
        this.#knownRuntimeStatus.delete(threadId);
        this.#knownQueueEmpty.delete(threadId);
        this.#deltaTracker.clearThread(threadId);
        if (method === "thread/unsubscribe") {
          this.#configuration.delete(threadId);
          this.#collaborationModes.delete(threadId);
          this.#unconfirmedModes.delete(threadId);
        }
      }
    }
    const configuredThreadId =
      typeof thread?.id === "string" ? thread.id : method === "thread/fork" ? undefined : threadId;
    if (opensThread && configuredThreadId) {
      this.#updateConfiguration(configuredThreadId, result);
      const resolvedMode =
        mode ??
        (method === "thread/start" ||
        (method === "thread/resume" &&
          (result.collaborationMode === null ||
            (!Object.hasOwn(result, "collaborationMode") &&
              !this.#unconfirmedModes.has(configuredThreadId))))
          ? "default"
          : undefined);
      if (resolvedMode) this.#collaborationModes.set(configuredThreadId, resolvedMode);
      if (method === "thread/fork" && !this.#ephemeralThreads.has(configuredThreadId))
        this.#host.events.changed(configuredThreadId, method);
    }
    if (method === "thread/list") {
      const data = resultObject(reply)?.data;
      if (Array.isArray(data)) {
        for (const item of data) {
          if (!isRecord(item) || typeof item.id !== "string") continue;
          this.#noteEphemeral(item.id, item.ephemeral);
          if (!this.#ephemeralThreads.has(item.id)) this.noteThread(item.id);
          const related = relatedRelationFromNativeThread(item);
          if (related) this.#relatedChildren.set(item.id, related);
        }
      }
    }
  }

  async composerSuggestion(input: ComposerSuggestionParams): Promise<NativeClientReply> {
    if (input.action === "release") this.#suggestions.releaseConsumer(input.consumerId);
    else if (input.action === "subscribe")
      this.#suggestions.subscribe(input.threadId, input.consumerId);
    else this.#suggestions.unsubscribe(input.threadId, input.consumerId);
    return { result: {} };
  }

  async #sendSuggestionRequest(
    method: string,
    params: JsonObject,
    onRequestId?: (id: string | number) => void,
  ): Promise<NativeClientReply> {
    const generation = this.#generationToken;
    const refreshing = this.#host.refreshBeforeRequest?.();
    if (refreshing) {
      try {
        await refreshing;
      } catch {
        return { error: { code: -32090, message: "Native Codex is unavailable" } };
      }
    }
    if (generation !== this.#generationToken) throw new Error("Native generation changed");
    const reply =
      onRequestId !== undefined && this.#host.requestWithId !== undefined
        ? await this.#host.requestWithId(method, params, onRequestId)
        : await this.#host.request(method, params);
    if (generation !== this.#generationToken) throw new Error("Native generation changed");
    return reply;
  }

  async request(method: string, params: JsonObject): Promise<NativeClientReply> {
    const refreshing = this.#host.refreshBeforeRequest?.();
    if (refreshing) {
      try {
        await refreshing;
      } catch {
        return { error: { code: -32090, message: "Native Codex is unavailable" } };
      }
    }
    const threadId = threadIdFromParams(params);
    if (threadId && this.#host.runThreadOperation) {
      return this.#host.runThreadOperation(threadId, () => this.#request(method, params), {
        touch: isNativeThreadActivityMethod(method),
      });
    }
    return this.#request(method, params);
  }

  async #request(
    method: string,
    params: JsonObject,
    options?: NativeReadOptions,
  ): Promise<NativeClientReply> {
    const threadId = threadIdFromParams(params);
    const voiceGateReply = this.#voiceGate.request(method, params);
    if (voiceGateReply) return voiceGateReply;
    if (method === "codexhost/thread/collaboration-mode/select") {
      if (!threadId || (params.mode !== "plan" && params.mode !== "default"))
        return { error: { code: -32602, message: "A Thread and a valid Codex mode are required" } };
      const pending = this.#unconfirmedModes.get(threadId);
      if (
        pending &&
        (!pending.canRead || pending.firstTurn === "started" || !this.#startedThreads.has(threadId))
      )
        return {
          error: { code: -32078, message: "Refresh the Thread to confirm Codex plan mode" },
        };
      if (this.#changingMode.has(threadId))
        return { error: { code: -32078, message: "Codex is already changing plan mode" } };
      if (this.#reverts.has(threadId))
        return { error: { code: -32078, message: "Wait for Codex revert to finish" } };
      if (this.#sending.has(threadId))
        return {
          error: {
            code: -32078,
            message: "Wait for Codex to finish sending before changing plan mode",
          },
        };
      this.#changingMode.add(threadId);
      try {
        return await this.#selectCollaborationMode(threadId, params.mode);
      } finally {
        this.#changingMode.delete(threadId);
      }
    }
    if (method === "thread/revert") {
      const beforeTurnId = stringValue(params.beforeTurnId);
      if (!threadId || !beforeTurnId) {
        return { error: { code: -32602, message: "threadId and beforeTurnId are required" } };
      }
      if (this.#reverts.has(threadId)) {
        return { error: { code: -32078, message: "A Codex revert is already in progress" } };
      }
      if (this.#changingMode.has(threadId)) {
        return {
          error: { code: -32078, message: "Wait for Codex to confirm plan mode before reverting" },
        };
      }
      if (this.#sending.has(threadId)) {
        return {
          error: { code: -32078, message: "Wait for Codex to finish sending before reverting" },
        };
      }
      this.#reverts.add(threadId);
      try {
        return await this.#revertThread(threadId, beforeTurnId, this.#generationToken);
      } finally {
        this.#reverts.delete(threadId);
      }
    }
    if (method === "codexhost/thread/rewind") {
      const beforeTurnId = stringValue(params.beforeTurnId);
      const expectedLastTurnId = stringValue(params.expectedLastTurnId);
      if (params.expectedLastTurnId !== undefined && !expectedLastTurnId)
        return { error: { code: -32602, message: "Invalid expectedLastTurnId" } };
      if (!threadId || !beforeTurnId) {
        return { error: { code: -32602, message: "threadId and beforeTurnId are required" } };
      }
      if (this.#reverts.has(threadId)) {
        return { error: { code: -32078, message: "A Codex rewind is already in progress" } };
      }
      if (this.#changingMode.has(threadId)) {
        return {
          error: { code: -32078, message: "Wait for Codex to confirm plan mode before rewinding" },
        };
      }
      if (this.#sending.has(threadId)) {
        return {
          error: { code: -32078, message: "Wait for Codex to finish sending before rewinding" },
        };
      }
      this.#reverts.add(threadId);
      try {
        return await this.#rewindThread(
          threadId,
          beforeTurnId,
          expectedLastTurnId,
          this.#generationToken,
        );
      } finally {
        this.#reverts.delete(threadId);
      }
    }
    const sending =
      threadId &&
      (method === "turn/start" ||
        method === "turn/steer" ||
        method === "thread/queue/add" ||
        method === "thread/queue/start" ||
        method === "codexhost/thread/queue/send-now");
    if (!sending) return this.#dispatchRequest(method, params, options);
    const pending = this.#unconfirmedModes.get(threadId);
    if (
      pending &&
      (pending.firstTurn !== "ready" ||
        !this.#startedThreads.has(threadId) ||
        this.#sending.has(threadId))
    )
      return { error: { code: -32078, message: "Refresh the Thread to confirm Codex plan mode" } };
    if (this.#changingMode.has(threadId))
      return {
        error: { code: -32078, message: "Wait for Codex to confirm plan mode before sending" },
      };
    if (this.#reverts.has(threadId))
      return {
        error: { code: -32078, message: "Wait for Codex revert to finish before sending" },
      };
    this.#sending.set(threadId, (this.#sending.get(threadId) ?? 0) + 1);
    try {
      return await this.#dispatchRequest(method, params, options);
    } finally {
      const remaining = (this.#sending.get(threadId) ?? 1) - 1;
      if (remaining) this.#sending.set(threadId, remaining);
      else this.#sending.delete(threadId);
    }
  }

  async #dispatchRequest(
    method: string,
    params: JsonObject,
    options?: NativeReadOptions,
  ): Promise<NativeClientReply> {
    const generation = this.#generationToken;
    const stale = (): NativeClientReply => ({
      error: {
        code: -32094,
        message:
          "Host generation changed; operation outcome may be unknown. Do not retry automatically.",
      },
    });
    const threadId = threadIdFromParams(params);
    if (method === NATIVE_CODEX_GOAL_METHOD && threadId) {
      const writing = params.action !== "get";
      if (writing && this.#goalWrites.has(threadId))
        return { error: { code: -32078, message: "A Codex goal change is already in progress" } };
      if (writing) this.#goalWrites.add(threadId);
      try {
        const request = async (method: string, params: JsonObject) => {
          if (generation !== this.#generationToken) return stale();
          const reply = await this.#request(method, params);
          return generation === this.#generationToken ? reply : stale();
        };
        return await requestNativeGoal(params, request, () =>
          this.#resumedThreads.has(threadId)
            ? Promise.resolve({ result: null })
            : request("thread/resume", { threadId, excludeTurns: true }),
        );
      } finally {
        if (writing) this.#goalWrites.delete(threadId);
      }
    }
    const queueItemId = stringValue(params.itemId);
    if (method === "codexhost/thread/queue/send-now" && (!threadId || !queueItemId))
      return { error: { code: -32602, message: "threadId and itemId are required" } };
    if (method === "codexhost/thread/inspect") {
      if (!threadId) return { error: { code: -32602, message: "threadId is required" } };
      if (!this.#configuration.has(threadId)) {
        await this.#request("thread/resume", { threadId, excludeTurns: true });
      }
      const handoff = (await this.#host.readThreadHandoff?.(threadId)) ?? undefined;
      const roleSnapshot = await this.#host.readThreadRoleSnapshot?.(threadId);
      return {
        result: jsonValueSchema.parse({
          owner: "codex",
          locked: false,
          ...this.#configuration.get(threadId),
          history: { fork: true, forkAcrossCwd: false, rollbackLastTurn: true },
          ...(handoff ? { handoff } : {}),
          ...(roleSnapshot ? { roleSnapshot } : {}),
        }),
      };
    }
    const alreadySubscribed = threadId !== undefined && this.#resumedThreads.has(threadId);
    const inheritForkModel =
      method === "thread/fork" &&
      canInheritOfficialForkModel(params) &&
      this.#knownThreads.has(params.threadId);
    if (threadId && (RESUME_BEFORE.has(method) || inheritForkModel) && !alreadySubscribed) {
      const resumed = await this.#host.request("thread/resume", { threadId, excludeTurns: true });
      if (generation !== this.#generationToken) return stale();
      this.observeResponse("thread/resume", { threadId }, resumed);
      // A native Fork can still read history if it cannot restore the source subscription.
      if ("error" in resumed && !inheritForkModel) return resumed;
    }
    if (threadId && (method === "thread/realtime/start" || method === "thread/realtime/stop")) {
      return this.#voice.request(threadId, method, params, (method, input) =>
        this.#host.request(method, input),
      );
    }
    if (method === "codexhost/thread/queue/send-now" && threadId && queueItemId) {
      return sendNativeQueuedMessage(
        (method, params) =>
          generation === this.#generationToken
            ? this.#dispatchRequest(method, params)
            : Promise.resolve(stale()),
        threadId,
        queueItemId,
      );
    }
    if (method === "turn/start" && params.delivery === "queue") {
      const knownIdleEmpty =
        alreadySubscribed &&
        threadId !== undefined &&
        this.#knownRuntimeStatus.get(threadId) === "idle" &&
        this.#knownQueueEmpty.has(threadId) &&
        (this.#sending.get(threadId) ?? 0) <= 1;
      return submitNativeQueuedInput(
        (method, params) =>
          generation === this.#generationToken
            ? this.#dispatchRequest(method, params)
            : Promise.resolve(stale()),
        params,
        {
          knownIdleEmpty,
          onBusyFallback: () => {
            if (!threadId) return;
            this.#knownRuntimeStatus.delete(threadId);
            this.#knownQueueEmpty.delete(threadId);
          },
        },
      );
    }
    const approveForMe =
      method === "thread/start" && params.permissions === CODEX_APPROVE_FOR_ME_MODE;
    let dangerFullAccess =
      method === "thread/start" &&
      params.permissions === CODEX_DANGER_FULL_ACCESS_PROFILE &&
      params.approvalPolicy === undefined;
    if (dangerFullAccess) {
      const requirements = await this.#host
        .request("configRequirements/read", {})
        .catch(() => undefined);
      if (generation !== this.#generationToken) return stale();
      if (
        requirements &&
        "result" in requirements &&
        !canUseCodexApprovalPolicy(requirements.result, "never")
      ) {
        dangerFullAccess = false;
      }
    }
    const nativeParams = approveForMe
      ? { ...params, ...codexApproveForMeSettings }
      : dangerFullAccess
        ? { ...params, ...codexDangerFullAccessSettings }
        : method === "thread/resume"
          ? { ...params, excludeTurns: true }
          : params;
    const read = () =>
      requestNativeHistory(method, nativeParams, (name, input) =>
        generation === this.#generationToken
          ? this.#host.request(name, input)
          : Promise.resolve(stale()),
      );
    let reply = await read();
    if (generation !== this.#generationToken) return stale();
    if (dangerFullAccess && "error" in reply && isApprovalPolicyRejectionError(reply.error)) {
      reply = await this.#host.request(method, params);
      if (generation !== this.#generationToken) return stale();
    }
    if (
      method === "thread/archive" &&
      threadId &&
      "error" in reply &&
      this.#host.recoverZeroTurnHandoffArchive
    ) {
      const recovered = await this.#host.recoverZeroTurnHandoffArchive(threadId, reply.error);
      if (generation !== this.#generationToken) return stale();
      if (recovered) {
        this.#forgetThread(threadId);
        this.#host.events.changed(threadId, "thread/deleted");
        return { result: { deleted: true } };
      }
    }
    if (approveForMe && "result" in reply) {
      const applied = resultObject(reply);
      if (!applied || !nativePermissionSettingsMatch(codexApproveForMeSettings, applied)) {
        let message = "Codex did not confirm Approve for me on the new Thread";
        const unusedThreadId = stringValue(resultThread(reply)?.id);
        if (unusedThreadId) {
          const discarded = await this.#request("thread/delete", { threadId: unusedThreadId });
          if (generation !== this.#generationToken) return stale();
          if ("error" in discarded)
            message += `. Could not discard unused Thread ${unusedThreadId}: ${discarded.error.message}`;
        }
        return { error: { code: -32078, message } };
      }
    }
    const initialTurnsPage =
      method === "thread/turns/list" && (params.cursor === undefined || params.cursor === null);
    const first = options?.firstHistory;
    const shouldRetryMaterialization = (current: NativeClientReply): boolean => {
      if (
        first &&
        initialTurnsPage &&
        threadId !== undefined &&
        firstHistoryPending(first.mode, threadId, current, (message) =>
          HISTORY_MATERIALIZATION_UNSUPPORTED_ERRORS.has(message),
        )
      )
        return true;
      if (!("error" in current)) return false;
      if (
        (method === "thread/read" || method === "thread/turns/list") &&
        current.error.code === -32603
      ) {
        const match = EMPTY_ROLLOUT_ERROR.exec(current.error.message);
        return match !== null && (match[1] === undefined || match[1] === threadId);
      }
      return (
        initialTurnsPage &&
        threadId !== undefined &&
        this.#startedThreads.has(threadId) &&
        current.error.code === -32601 &&
        HISTORY_MATERIALIZATION_UNSUPPORTED_ERRORS.has(current.error.message)
      );
    };
    // Codex can expose a newly started Thread's rollout path before its session
    // metadata and SQLite thread row finish flushing. Retry only those explicit
    // read errors within one bounded window; persistent errors and writes stay intact.
    // A first-turn snapshot shares one deadline across its reads and keeps the last real reply on expiry.
    if (first) {
      for (let attempt = 0; shouldRetryMaterialization(reply); attempt += 1) {
        options?.onRetry?.();
        if (!(await first.wait(attempt))) break;
        if (generation !== this.#generationToken) return stale();
        const retried = await first.within(read());
        if (generation !== this.#generationToken) return stale();
        if (!retried) break;
        reply = retried.value;
      }
    } else {
      for (const delayMs of [50, 100, 200, 400]) {
        if (!shouldRetryMaterialization(reply)) break;
        options?.onRetry?.();
        await delay(delayMs);
        if (generation !== this.#generationToken) return stale();
        reply = await read();
        if (generation !== this.#generationToken) return stale();
      }
    }
    // A failed candidate is neither observed nor projected: it stays a read error.
    if (first && initialTurnsPage && shouldRetryMaterialization(reply))
      return "error" in reply
        ? reply
        : { error: { code: -32603, message: FIRST_HISTORY_NOT_READY_MESSAGE } };
    if (method === "thread/turns/list" && threadId && "result" in reply)
      this.#startedThreads.delete(threadId);
    // A native Thread exists before its first user message materializes history.
    // Only that explicit initial-page response means empty history, not a failed read.
    // Before the first send (`new`), an ephemeral refusal is also an empty history;
    // other snapshots keep it as an error unless `thread/read` confirmed the Thread is ephemeral.
    if (
      initialTurnsPage &&
      threadId &&
      "error" in reply &&
      isUnmaterializedTurnsError(threadId, reply.error, {
        allowEphemeral: first?.mode === "new",
      })
    )
      reply = { result: { data: [], nextCursor: null } };
    if (
      method === "thread/turns/list" &&
      threadId &&
      "result" in reply &&
      isJsonObject(reply.result)
    )
      reply = { result: this.#items.project(threadId, reply.result) };
    this.observeResponse(method, params, reply);
    if (threadId && !("error" in reply)) {
      if (method === "turn/start" || method === "thread/queue/start") {
        const pending = this.#unconfirmedModes.get(threadId);
        if (pending) pending.firstTurn = "started";
      }
      if (method === "thread/delete") this.#host.events.changed(threadId, "thread/deleted");
      else if (CHANGED_METHODS.has(method) && !this.#ephemeralThreads.has(threadId))
        this.#host.events.changed(threadId, method);
    }
    return reply;
  }

  async #revertThread(
    threadId: string,
    beforeTurnId: string,
    generation: number,
  ): Promise<NativeClientReply> {
    const stale = (): NativeClientReply => ({
      error: {
        code: -32094,
        message: "Codex connection restarted during request; Do not retry automatically",
      },
    });
    if (!this.#resumedThreads.has(threadId)) {
      const resumed = await this.#host.request("thread/resume", { threadId, excludeTurns: true });
      if (generation !== this.#generationToken) return stale();
      this.observeResponse("thread/resume", { threadId }, resumed);
      if ("error" in resumed) return resumed;
    }
    const read = await this.#host.request("thread/read", { threadId, includeTurns: false });
    if (generation !== this.#generationToken) return stale();
    if ("error" in read) return read;
    const thread = resultThread(read);
    if (
      thread?.id !== threadId ||
      thread.parentThreadId ||
      thread.canAcceptDirectInput === false ||
      !isRecord(thread.status) ||
      thread.status.type !== "idle"
    ) {
      return {
        error: { code: -32081, message: "Cannot revert a non-idle or read-only Codex Thread" },
      };
    }
    const queue = await this.#host.request("thread/queue/list", { threadId, limit: 1 });
    if (generation !== this.#generationToken) return stale();
    if ("error" in queue) return queue;
    const queued = resultObject(queue)?.data;
    if (!Array.isArray(queued) || queued.length > 0) {
      return {
        error: { code: -32081, message: "Clear pending queued messages before editing history" },
      };
    }
    const listed = await this.#host.request("thread/turns/list", {
      threadId,
      limit: 1,
      sortDirection: "desc",
      itemsView: "summary",
    });
    if (generation !== this.#generationToken) return stale();
    let lastTurn: unknown;
    if ("error" in listed) {
      if (listed.error.code === -32601 && listed.error.message === LIST_TURNS_UNSUPPORTED_ERROR) {
        const full = await this.#host.request("thread/read", { threadId, includeTurns: true });
        if (generation !== this.#generationToken) return stale();
        if ("error" in full) return full;
        const fullThread = resultThread(full);
        lastTurn = Array.isArray(fullThread?.turns) ? fullThread.turns.at(-1) : undefined;
      } else {
        return listed;
      }
    } else {
      const data = resultObject(listed)?.data;
      lastTurn = Array.isArray(data) ? data[0] : undefined;
    }
    if (!isRecord(lastTurn) || lastTurn.id !== beforeTurnId) {
      return {
        error: {
          code: -32081,
          message: "Edit boundary changed; only the latest settled Turn can be reverted",
        },
      };
    }
    if (lastTurn.status === "inProgress") {
      return { error: { code: -32081, message: "Cannot revert an in-progress Turn" } };
    }
    const reply = await this.#host.request("thread/revert", { threadId, beforeTurnId });
    if (generation !== this.#generationToken) return stale();
    if ("error" in reply) return reply;
    for (const pending of this.#pending.values()) {
      if (pending.threadId === threadId && pending.params.turnId === beforeTurnId) {
        this.#deletePending(pending.requestId);
      }
    }
    if (this.#asyncQuestions.revertLastTurn(threadId, beforeTurnId)) {
      this.#host.events.changed(threadId, "codexhost/thread/questions/updated");
    }
    this.#host.events.changed(threadId, "thread/reverted");
    return reply;
  }

  async #rewindThread(
    threadId: string,
    beforeTurnId: string,
    expectedLastTurnId: string | undefined,
    generation: number,
  ): Promise<NativeClientReply> {
    const stale = (): NativeClientReply => ({
      error: {
        code: -32094,
        message: "Codex connection restarted during request; Do not retry automatically",
      },
    });
    if (!this.#resumedThreads.has(threadId)) {
      const resumed = await this.#host.request("thread/resume", { threadId, excludeTurns: true });
      if (generation !== this.#generationToken) return stale();
      this.observeResponse("thread/resume", { threadId }, resumed);
      if ("error" in resumed) return resumed;
    }
    const cursorBeforeRead = this.#host.events.cursor;
    const read = await this.#host.request("thread/read", { threadId, includeTurns: false });
    if (generation !== this.#generationToken) return stale();
    if ("error" in read) return read;
    const thread = resultThread(read);
    const status = isRecord(thread?.status) ? thread.status.type : undefined;
    // Codex can retain systemError even after a revert. Only a persisted failed tail
    // can authorize explicit rewind, never an edit/resend or a count-based rollback.
    const requiresFailedTail = status === "systemError";
    if (
      thread?.id !== threadId ||
      thread.parentThreadId ||
      isArchivedOfficialThread(thread) ||
      thread.canAcceptDirectInput === false ||
      (status !== "idle" && !requiresFailedTail) ||
      (requiresFailedTail &&
        (thread.historyMode !== "paginated" ||
          thread.canAcceptDirectInput !== true ||
          thread.ephemeral !== false ||
          relatedRelationFromNativeThread(thread)))
    ) {
      return {
        error: { code: -32081, message: "Cannot rewind a non-idle or read-only Codex Thread" },
      };
    }
    const queue = await this.#host.request("thread/queue/list", { threadId, limit: 1 });
    if (generation !== this.#generationToken) return stale();
    if ("error" in queue) return queue;
    const queued = resultObject(queue);
    if (!Array.isArray(queued?.data) || queued.data.length > 0 || queued.nextCursor) {
      return {
        error: { code: -32081, message: "Clear pending queued messages before rewinding history" },
      };
    }

    const removedTurnIds: string[] = [];
    let found = false;
    let cursor: string | null = null;
    const seenCursors = new Set<string>();
    while (!found) {
      const listed = await this.#host.request("thread/turns/list", {
        threadId,
        limit: 50,
        sortDirection: "desc",
        itemsView: "summary",
        ...(cursor ? { cursor } : {}),
      });
      if (generation !== this.#generationToken) return stale();
      if ("error" in listed) {
        if (
          !requiresFailedTail &&
          listed.error.code === -32601 &&
          listed.error.message === LIST_TURNS_UNSUPPORTED_ERROR
        ) {
          const full = await this.#host.request("thread/read", { threadId, includeTurns: true });
          if (generation !== this.#generationToken) return stale();
          if ("error" in full) return full;
          const fullThread = resultThread(full);
          const turns = Array.isArray(fullThread?.turns) ? fullThread.turns : [];
          for (let i = turns.length - 1; i >= 0; i -= 1) {
            const turn = turns[i];
            if (!isRecord(turn) || typeof turn.id !== "string") continue;
            if (turn.status === "inProgress") {
              return { error: { code: -32081, message: "Cannot rewind an in-progress Turn" } };
            }
            removedTurnIds.push(turn.id);
            if (turn.id === beforeTurnId) {
              found = true;
              break;
            }
          }
          break;
        }
        return listed;
      }
      const listedObj = resultObject(listed);
      const data = Array.isArray(listedObj?.data) ? listedObj.data : [];
      if (requiresFailedTail && !cursor) {
        const latest = data[0];
        if (
          !isRecord(latest) ||
          latest.status !== "failed" ||
          latest.id !== (expectedLastTurnId ?? beforeTurnId)
        )
          return {
            error: { code: -32081, message: "Cannot confirm the latest failed Codex Turn" },
          };
      }
      for (const turn of data) {
        if (
          requiresFailedTail &&
          (!isRecord(turn) ||
            !stringValue(turn.id) ||
            (turn.status !== "completed" &&
              turn.status !== "interrupted" &&
              turn.status !== "failed"))
        )
          return { error: { code: -32081, message: "Cannot confirm a finished Codex Turn" } };
        if (!isRecord(turn) || typeof turn.id !== "string") continue;
        if (turn.status === "inProgress") {
          return { error: { code: -32081, message: "Cannot rewind an in-progress Turn" } };
        }
        removedTurnIds.push(turn.id);
        if (turn.id === beforeTurnId) {
          found = true;
          break;
        }
      }
      if (found) break;
      const nextCursor = typeof listedObj?.nextCursor === "string" ? listedObj.nextCursor : null;
      if (!nextCursor || seenCursors.has(nextCursor)) break;
      seenCursors.add(nextCursor);
      cursor = nextCursor;
    }

    if (!found || (expectedLastTurnId && removedTurnIds[0] !== expectedLastTurnId)) {
      return {
        error: {
          code: -32081,
          message: "Rewind boundary changed; refresh conversation history",
        },
      };
    }

    let reply: NativeClientReply;
    if (requiresFailedTail) {
      reply = await this.#revertFailedTail(threadId, beforeTurnId, generation, cursorBeforeRead);
    } else {
      reply = await this.#host.request("thread/revert", { threadId, beforeTurnId });
      if ("error" in reply && reply.error.code === -32601 && generation === this.#generationToken) {
        // Only idle legacy Codex runtimes can fall back to a count-based rollback.
        reply = await this.#host.request("thread/rollback", {
          threadId,
          numTurns: removedTurnIds.length,
        });
      }
    }
    if (generation !== this.#generationToken) return stale();
    if ("error" in reply) return reply;

    const removedSet = new Set(removedTurnIds);
    for (const pending of this.#pending.values()) {
      if (
        pending.threadId === threadId &&
        typeof pending.params.turnId === "string" &&
        removedSet.has(pending.params.turnId)
      ) {
        this.#deletePending(pending.requestId);
      }
    }
    let questionsChanged = false;
    for (const removedId of removedTurnIds) {
      if (this.#asyncQuestions.revertLastTurn(threadId, removedId)) {
        questionsChanged = true;
      }
    }
    if (questionsChanged) {
      this.#host.events.changed(threadId, "codexhost/thread/questions/updated");
    }
    this.#host.events.changed(threadId, "thread/reverted");
    return reply;
  }

  async #revertFailedTail(
    threadId: string,
    beforeTurnId: string,
    generation: number,
    cursor: ClientChannelCursor,
  ): Promise<NativeClientReply> {
    // Replay changes since thread/read, then watch through the runtime's final send gate.
    let changed = false;
    const unsubscribe = this.#host.events.subscribe((event) => {
      if (
        event.type === "hello"
          ? event.reset
          : event.type === "changed" && event.threadId === threadId
      )
        changed = true;
    }, cursor);
    const check = () => {
      if (
        changed ||
        generation !== this.#generationToken ||
        !this.#resumedThreads.has(threadId) ||
        this.#host.hasActiveOrPendingTurn?.(threadId)
      )
        throw new ClientChannelRequestError(
          -32081,
          "Codex Thread changed while checking the failed Turn",
        );
    };
    try {
      check();
      return await this.#host.request("thread/revert", { threadId, beforeTurnId }, check);
    } catch (error) {
      if (error instanceof ClientChannelRequestError)
        return { error: { code: error.code, message: error.message } };
      throw error;
    } finally {
      unsubscribe();
    }
  }

  async #selectCollaborationMode(
    threadId: string,
    mode: "plan" | "default",
  ): Promise<NativeClientReply> {
    const generation = this.#generationToken;
    const unavailable = (message: string): NativeClientReply => ({
      error: { code: -32078, message },
    });
    if (!this.#resumedThreads.has(threadId)) {
      const resumed = await this.#request("thread/resume", { threadId, excludeTurns: true });
      if ("error" in resumed) return resumed;
    }
    const read = await this.#request("thread/read", { threadId, includeTurns: false });
    if ("error" in read) return read;
    const thread = resultThread(read);
    if (
      thread?.id !== threadId ||
      thread.parentThreadId ||
      thread.canAcceptDirectInput === false ||
      !isRecord(thread.status) ||
      thread.status.type !== "idle"
    )
      return unavailable("Plan mode can only change in an idle, editable Codex Thread");
    const queue = await this.#request("thread/queue/list", { threadId, limit: 1 });
    if ("error" in queue) return queue;
    const queued = resultObject(queue)?.data;
    if (!Array.isArray(queued) || queued.length > 0)
      return unavailable("Clear or finish queued messages before changing plan mode");
    const resumed = await this.#request("thread/resume", { threadId, excludeTurns: true });
    // Native Codex accepts settings for a just-started Thread before it has a rollout.
    if (
      "error" in resumed &&
      !(
        this.#startedThreads.has(threadId) &&
        resumed.error.code === -32600 &&
        resumed.error.message === `no rollout found for thread id ${threadId}`
      )
    )
      return resumed;
    if (generation !== this.#generationToken)
      return unavailable("Codex reconnected before the mode change. Refresh the conversation.");
    const previous = this.#unconfirmedModes.get(threadId);
    if (!previous && this.#collaborationModes.get(threadId) === mode) return { result: { mode } };
    const configuration = this.#configuration.get(threadId);
    if (!configuration?.resolvedModelLabel) return unavailable("Codex did not confirm the Model");
    const resumedResult = "error" in resumed ? undefined : resultObject(resumed);
    const resumedCollabEffort =
      resumedResult &&
      isRecord(resumedResult.collaborationMode) &&
      isRecord(resumedResult.collaborationMode.settings)
        ? resumedResult.collaborationMode.settings.reasoning_effort
        : undefined;
    const effortExplicitlyNull =
      resumedResult !== undefined &&
      (resumedResult.reasoningEffort === null ||
        resumedResult.effort === null ||
        resumedCollabEffort === null);
    const reasoningEffort =
      configuration.effectiveThinkingOptionId ?? (effortExplicitlyNull ? null : undefined);
    const settings = {
      collaborationMode: {
        mode,
        settings: {
          model: configuration.resolvedModelLabel,
          ...(reasoningEffort !== undefined ? { reasoning_effort: reasoningEffort } : {}),
          developer_instructions: null,
        },
      },
    };
    let rejected = false;
    let confirmed = false;
    const unconfirmed = { settings, canRead: false };
    try {
      const applied = await updateNativeThreadSettings(
        async (method, params) => {
          const reply = await this.#host.request(method, params);
          rejected = "error" in reply && reply.error.code !== -32093;
          // Native Codex serializes settings updates and resume for the same Thread.
          unconfirmed.canRead = !rejected;
          if (this.#unconfirmedModes.get(threadId) === unconfirmed) {
            if (rejected) this.#unconfirmedModes.delete(threadId);
            if (rejected || unconfirmed.canRead) this.#host.events.changed(threadId, method);
          }
          return reply;
        },
        this.#settingsListeners,
        threadId,
        settings,
        () => {
          confirmed = true;
        },
      );
      if (nativeCollaborationMode(applied) !== mode || generation !== this.#generationToken)
        return unavailable("Codex did not confirm the mode. Refresh the conversation.");
      if (this.#unconfirmedModes.get(threadId) === previous)
        this.#unconfirmedModes.delete(threadId);
      return { result: { mode } };
    } catch (error) {
      if (
        !rejected &&
        confirmed &&
        generation === this.#generationToken &&
        this.#collaborationModes.get(threadId) === mode
      ) {
        if (this.#unconfirmedModes.get(threadId) === previous)
          this.#unconfirmedModes.delete(threadId);
        return { result: { mode } };
      }
      if (!rejected && generation === this.#generationToken && this.#knownThreads.has(threadId))
        this.#unconfirmedModes.set(threadId, unconfirmed);
      return unavailable(error instanceof Error ? error.message : String(error));
    }
  }

  pendingInteractionThreadIds(): string[] {
    const prefix = `${NATIVE_REQUEST_PREFIX}${this.#generationToken}:`;
    const ids = new Set<string>();
    for (const pending of this.#pending.values()) ids.add(pending.threadId);
    for (const threadId of this.#asyncQuestions.pendingThreadIds(prefix)) ids.add(threadId);
    return [...ids];
  }

  interactions(threadId: string): ClientInteraction[] {
    const prefix = `${NATIVE_REQUEST_PREFIX}${this.#generationToken}:`;
    return [...this.#pending.values()]
      .filter((pending) => pending.threadId === threadId && !pending.checkingBrowserPolicy)
      .map<ClientInteraction>((pending) => ({
        requestId: pending.requestId,
        threadId,
        kind: pending.kind,
        interaction: pending.interaction,
        request: { method: pending.method, params: pending.params },
      }))
      .concat(this.#asyncQuestions.interactions(threadId, prefix));
  }

  async snapshot(
    threadId: string,
    options: ClientSnapshotOptions,
    extras?: NativeSnapshotExtras,
  ): Promise<ClientThreadSnapshot> {
    const refreshing = this.#host.refreshBeforeRequest?.();
    if (refreshing) {
      await refreshing.catch(() => {
        throw new ClientChannelRequestError(-32090, "Native Codex is unavailable");
      });
    }
    const run = () => this.#snapshot(threadId, options, extras);
    return this.#host.runThreadOperation
      ? this.#host.runThreadOperation(threadId, run, { touch: false })
      : run();
  }

  async #snapshot(
    threadId: string,
    options: ClientSnapshotOptions,
    extras?: NativeSnapshotExtras,
  ): Promise<ClientThreadSnapshot> {
    const cursor = this.#host.events.cursor;
    const generation = this.#generationToken;
    const assertGeneration = () => {
      if (generation !== this.#generationToken)
        throw new ClientChannelRequestError(-32094, "Host generation changed; refresh the Thread");
    };
    try {
      const readOnly =
        extras?.readOnly === true || readOnlyActivitySnapshotContext.getStore() === true;
      let nativeSendError: string | undefined;
      const unconfirmed = this.#unconfirmedModes.get(threadId);
      let modeRecovered = false;
      let beforeFirstTurn = false;
      if (
        !readOnly &&
        (!this.#resumedThreads.has(threadId) ||
          unconfirmed?.canRead ||
          (!this.#collaborationModes.has(threadId) && !unconfirmed))
      ) {
        const params = {
          threadId,
          excludeTurns: true,
          ...(options.nativeDeferImages ? { codexhostLargeHistory: true } : {}),
        };
        const resumed = unconfirmed?.canRead
          ? await this.#host.request("thread/resume", params)
          : await this.#request("thread/resume", params);
        assertGeneration();
        if ("error" in resumed) {
          if (
            resumed.error.code === -32600 &&
            /^thread \S+ already has (?:an active writer|a live local writer)$/iu.test(
              resumed.error.message,
            )
          )
            nativeSendError = `${resumed.error.message}. 请先在另一端关闭此会话。`;
          else if (
            unconfirmed?.canRead &&
            this.#startedThreads.has(threadId) &&
            resumed.error.code === -32600 &&
            resumed.error.message === `no rollout found for thread id ${threadId}`
          )
            beforeFirstTurn = true;
          else throw new ClientChannelRequestError(resumed.error.code, resumed.error.message);
        } else {
          const resumedResult = resultObject(resumed) ?? {};
          modeRecovered =
            unconfirmed?.canRead === true &&
            resultThread(resumed)?.id === threadId &&
            (nativeCollaborationMode(resumedResult) !== undefined ||
              resumedResult.collaborationMode === null);
          if (modeRecovered && this.#unconfirmedModes.get(threadId) === unconfirmed)
            this.observeResponse("thread/resume", params, resumed);
        }
      }
      const applyHistory = this.#asyncQuestions.captureHistory(threadId);
      const firstHistory =
        !readOnly && options.acknowledgeHistory && options.nativeFirstHistory
          ? new NativeFirstHistoryRead(options.nativeFirstHistory)
          : undefined;
      let readRetrying = false;
      let readFailed = false;
      const progressRevision = this.#progress.revision(threadId);
      const readPromise = this.#request(
        "thread/read",
        { threadId, includeTurns: false },
        {
          onRetry: () => {
            readRetrying = true;
          },
          ...(firstHistory ? { firstHistory } : {}),
        },
      ).then((reply) => {
        if ("error" in reply) readFailed = true;
        return reply;
      });
      readPromise.catch(() => {});
      // Yield two microtasks so a fast empty-rollout retry or immediate thread/read
      // failure defers sibling RPCs until metadata materializes, while real IPC
      // round-trips still dispatch thread/turns/list and thread/queue/list in parallel.
      await Promise.resolve();
      await Promise.resolve();
      if (readRetrying || readFailed) {
        const read = await readPromise;
        assertGeneration();
        if ("error" in read)
          throw new ClientChannelRequestError(read.error.code, read.error.message);
      }
      const knownEphemeral = this.#ephemeralThreads.has(threadId);
      const [read, rawTurnsReply, rawQueueReply, handoff, roleSnapshot] = await Promise.all([
        readPromise,
        knownEphemeral
          ? Promise.resolve<NativeClientReply>({ result: { data: [], nextCursor: null } })
          : this.#request(
              "thread/turns/list",
              {
                threadId,
                limit: NATIVE_ASYNC_QUESTION_WINDOW,
                sortDirection: "desc",
                itemsView: "full",
                ...(options.nativeDeferImages ? { deferImages: true } : {}),
              },
              firstHistory ? { firstHistory } : undefined,
            ),
        !readOnly && extras?.includeQueue
          ? nativeSendError || knownEphemeral
            ? Promise.resolve<NativeClientReply>({ result: { data: [] } })
            : this.#request("thread/queue/list", { threadId })
          : Promise.resolve<NativeClientReply | undefined>(undefined),
        extras?.handoff ?? Promise.resolve(undefined),
        extras?.roleSnapshot ?? Promise.resolve(undefined),
      ]);
      assertGeneration();
      if ("error" in read) throw new ClientChannelRequestError(read.error.code, read.error.message);
      const thread = resultThread(read);
      if (!thread || thread.id !== threadId)
        throw new Error("Native Codex did not return the requested Thread");
      if (typeof thread.modelProvider !== "string" || thread.modelProvider.length === 0)
        throw new Error("Native Codex Thread has no modelProvider");
      const ephemeral = thread.ephemeral === true;
      const threadStatusType =
        isRecord(thread.status) && typeof thread.status.type === "string"
          ? thread.status.type
          : undefined;
      if (!ephemeral && threadStatusType !== undefined)
        this.#progress.observeSnapshotStatus(threadId, threadStatusType, progressRevision);
      // Ephemeral native Threads never persist history or queues; ignore only those exact refusals.
      const turnsReply: NativeClientReply =
        ephemeral &&
        "error" in rawTurnsReply &&
        rawTurnsReply.error.code === -32600 &&
        rawTurnsReply.error.message === EPHEMERAL_TURNS_UNSUPPORTED_ERROR
          ? { result: { data: [], nextCursor: null } }
          : rawTurnsReply;
      const queueReply: NativeClientReply | undefined =
        ephemeral &&
        rawQueueReply &&
        "error" in rawQueueReply &&
        rawQueueReply.error.code === -32600 &&
        rawQueueReply.error.message === EPHEMERAL_QUEUE_UNSUPPORTED_ERROR(threadId)
          ? { result: { data: [] } }
          : rawQueueReply;
      if ("error" in turnsReply)
        throw new ClientChannelRequestError(turnsReply.error.code, turnsReply.error.message);
      if (queueReply && "error" in queueReply)
        throw new ClientChannelRequestError(queueReply.error.code, queueReply.error.message);
      const turnsResult = resultObject(turnsReply) ?? {};
      // A first-turn read never substitutes `[]` for a missing or contradictory page.
      if (
        firstHistory &&
        (!Array.isArray(turnsResult.data) ||
          (turnsResult.data.length === 0 && typeof turnsResult.nextCursor === "string"))
      )
        throw new ClientChannelRequestError(-32603, "Native Codex returned an invalid Turn page");
      const data = Array.isArray(turnsResult.data) ? turnsResult.data : [];
      // This is the cursorless newest page, so a full window proves older Turns exist.
      const history = applyHistory(data, { newestWindow: true });
      if (history.removed > 0)
        this.#host.events.changed(threadId, "codexhost/thread/questions/updated");
      const turnsPage = {
        data,
        nextCursor: typeof turnsResult.nextCursor === "string" ? turnsResult.nextCursor : null,
      };
      const activeTurnId = data.map(turnIdFromPage).find((id): id is string => id !== undefined);
      // The snapshot names the Turn that is running now; its start was not replayed.
      if (threadStatusType === "active" && activeTurnId)
        this.#progress.observeSnapshotActiveTurn(threadId, activeTurnId, progressRevision);
      const progressRevisionChanged = this.#progress.revision(threadId) !== progressRevision;
      const threadProgress =
        threadStatusType === "active"
          ? (this.#progress.snapshot(threadId) ?? {})
          : progressRevisionChanged
            ? this.#progress.snapshot(threadId)
            : undefined;
      let queueSnapshot: ClientThreadSnapshot["queue"];
      if (extras?.includeQueue && queueReply && "result" in queueReply) {
        const items =
          isRecord(queueReply.result) && Array.isArray(queueReply.result.data)
            ? queueReply.result.data.map((item) =>
                isRecord(item)
                  ? { ...item, clientUserMessageId: item.clientUserMessageId ?? item.id }
                  : item,
              )
            : [];
        const latestTurn = data[0];
        const latestStatus = isRecord(latestTurn) ? latestTurn.status : undefined;
        const pausedReason =
          items.length > 0 &&
          !activeTurnId &&
          (latestStatus === "interrupted" || latestStatus === "failed")
            ? latestStatus
            : null;
        queueSnapshot = { items, pausedReason } as ClientThreadSnapshot["queue"];
      }
      const configuration =
        this.#configuration.get(threadId) ??
        (readOnly ? this.#lastConfirmedConfiguration.get(threadId) : undefined);
      const nativeInteractionError = this.#interactionErrors.get(threadId);
      const pendingMode = this.#unconfirmedModes.get(threadId);
      const publishRecoveredMode = modeRecovered && pendingMode === unconfirmed;
      const turnPlan = this.#plans.get(threadId);
      const latestId = activeTurnId ?? (isRecord(data[0]) ? data[0].id : undefined);
      const snapshot = clientThreadSnapshotSchema.parse({
        ...(turnPlan?.plan.length && turnPlan.turnId === latestId ? { turnPlan } : {}),
        cursor,
        ...(activeTurnId ? { activeTurnId } : {}),
        thread: {
          ...thread,
          turns: [],
          ...(roleSnapshot ? { roleSnapshot } : {}),
          ...(nativeSendError ? { nativeSendError } : {}),
          ...(nativeInteractionError ? { nativeInteractionError } : {}),
        },
        turnsPage,
        // Only configuration confirmed by native resume or settings notifications is presented.
        configuration: {
          ...configuration,
          codexCollaborationMode:
            pendingMode && !publishRecoveredMode
              ? undefined
              : this.#collaborationModes.get(threadId),
        },
        ...(queueSnapshot ? { queue: queueSnapshot } : {}),
        interactions: this.interactions(threadId),
        ...(handoff ? { handoff } : {}),
        ...(threadProgress ? { threadProgress } : {}),
      });
      if (extras?.clientIdForTurn) {
        for (const turn of snapshot.turnsPage.data) {
          const clientId = extras.clientIdForTurn(turn.id);
          const user = turn.items.find((item) => item.type === "userMessage");
          if (clientId && user && typeof user.clientId !== "string") user.clientId = clientId;
        }
      }
      assertGeneration();
      if (publishRecoveredMode) this.#unconfirmedModes.delete(threadId);
      // The first Turn creates the rollout that resume needs to verify the mode.
      if (
        beforeFirstTurn &&
        pendingMode &&
        pendingMode === unconfirmed &&
        pendingMode.firstTurn !== "started"
      )
        pendingMode.firstTurn = "ready";
      return compactClientSnapshot(snapshot, options);
    } catch (error) {
      if (generation !== this.#generationToken)
        throw new ClientChannelRequestError(-32094, "Host generation changed; refresh the Thread");
      throw error;
    }
  }

  async respond(requestId: string | number, threadId: string, result: JsonValue): Promise<boolean> {
    const generation = this.#generationToken;
    const prefix = `${NATIVE_REQUEST_PREFIX}${generation}:`;
    if (typeof requestId === "string" && requestId.startsWith(`${prefix}async:`)) {
      const pendingAsync = this.#asyncQuestions.find(requestId, prefix);
      let resolved = false;
      try {
        resolved = await this.#asyncQuestions.respond(
          requestId,
          threadId,
          result,
          prefix,
          (method, params) =>
            generation === this.#generationToken
              ? this.#request(method, params)
              : Promise.resolve({
                  error: { code: -32094, message: "Host generation changed; refresh the Thread" },
                }),
        );
      } finally {
        this.#host.events.changed(threadId, "codexhost/thread/questions/updated");
      }
      if (resolved && pendingAsync) {
        const items = extractClientQuestionAnswerItems(
          { type: "question", questions: [pendingAsync.question] },
          result,
        );
        if (items.some((item) => item.answers.length > 0)) {
          this.#host.onQuestionAnswered?.({
            threadId,
            requestId,
            ...(pendingAsync.turnId !== undefined ? { turnId: pendingAsync.turnId } : {}),
            allowSticky: true,
            items,
          });
        }
      }
      return resolved;
    }
    if (typeof requestId === "string" && this.#unconfirmedResponses.has(requestId))
      throw new Error("Native interaction delivery outcome is unknown; do not resend the response");
    const pending = typeof requestId === "string" ? this.#pending.get(requestId) : undefined;
    if (!pending) return false;
    if (pending.threadId !== threadId)
      throw new Error("Interaction does not belong to this Thread");
    const response = nativeResponse(pending, result);
    // Claim before delivery: a transport failure has an ambiguous outcome and
    // must not permit a second native writer to answer the request.
    this.#deletePending(pending.requestId);
    this.#unconfirmedResponses.add(pending.requestId);
    await this.#host.respond(pending.nativeRequestId, response);
    this.#unconfirmedResponses.delete(pending.requestId);
    this.#progress.observeRequestAnswered(pending.nativeRequestId);
    this.#host.events.changed(pending.threadId, "serverRequest/resolved");
    if (pending.kind === "question" && pending.interaction.type === "question") {
      const items = extractClientQuestionAnswerItems(pending.interaction, response);
      if (items.some((item) => item.answers.length > 0)) {
        const turnId = stringValue(pending.params.turnId);
        this.#host.onQuestionAnswered?.({
          threadId: pending.threadId,
          requestId: pending.requestId,
          ...(turnId !== undefined ? { turnId } : {}),
          allowSticky: false,
          items,
        });
      }
    }
    return true;
  }

  observeStartedThread(result: JsonObject): void {
    this.observeResponse("thread/start", {}, { result });
  }

  observeThreadUnsubscribed(threadId: string): void {
    this.#suggestions.forget(threadId);
    this.#progress.resetTransient(threadId);
    if (this.#ephemeralThreads.delete(threadId)) {
      this.#lastConfirmedConfiguration.delete(threadId);
    }
    this.#clearLoadedThreadState(threadId);
  }

  resetGeneration(): void {
    const threads = [...this.#knownThreads];
    this.#generationToken += 1;
    this.#suggestions.reset();
    this.#voice.reset();
    this.#voiceGate.reset();
    this.#knownThreads.clear();
    this.#ephemeralThreads.clear();
    this.#resumedThreads.clear();
    this.#startedThreads.clear();
    this.#pending.clear();
    this.#pendingNativeIds.clear();
    this.#unconfirmedResponses.clear();
    this.#interactionErrors.clear();
    this.#configuration.clear();
    this.#lastConfirmedConfiguration.clear();
    this.#collaborationModes.clear();
    this.#unconfirmedModes.clear();
    this.#knownRuntimeStatus.clear();
    this.#knownQueueEmpty.clear();
    for (const listener of this.#settingsListeners) listener(null);
    this.#items.clear();
    this.#plans.clear();
    this.#progress.resetTransient();
    this.#deltaTracker.clear();
    if (this.#ownsAsyncQuestions) this.#asyncQuestions.clear();
    for (const threadId of threads) this.#host.events.changed(threadId, "thread/status/changed");
  }

  isNativeRequestId(value: string | number): value is string {
    return typeof value === "string" && value.startsWith(NATIVE_REQUEST_PREFIX);
  }

  isStaleRequestId(value: string | number): boolean {
    if (!this.isNativeRequestId(value)) return false;
    const prefix = `${NATIVE_REQUEST_PREFIX}${this.#generationToken}:`;
    return !value.startsWith(prefix);
  }
}
