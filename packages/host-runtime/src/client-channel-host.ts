import type {
  HarnessAdapter,
  HostApprovalInteraction,
  HostQuestionInteraction,
} from "@codexhost/harness-adapter";
import type { StoredSectionPlacementV1, StoredThreadSummaryV1 } from "@codexhost/mapping-store";
import {
  decodeExternalTransportSelection,
  decodeThreadInjectItemsRequest,
  historicalPlanUpdate,
  jsonRpcRequestSchema,
  type JsonObject,
  type JsonValue,
  type TodoPlan,
} from "@codexhost/protocol-core";
import {
  CLIENT_CHANNEL_METHODS,
  COMPOSER_SUGGESTION_METHOD,
  composerSuggestionParamsSchema,
  NATIVE_CODEX_GOAL_METHOD,
  THREAD_ARCHIVE_CONFIRM_METHOD,
  THREAD_TREE_ATTACH_METHOD,
  THREAD_TREE_DETACH_METHOD,
  VOICE_CONFIG_GET_METHOD,
  VOICE_CONFIG_SET_METHOD,
  VOICE_PREPARE_METHOD,
  VOICE_INPUT_BUTTON_SET_METHOD,
  VOICE_LOCAL_MODEL_STATUS_METHOD,
  VOICE_LOCAL_MODEL_DOWNLOAD_METHOD,
  VOICE_LOCAL_MODEL_CANCEL_METHOD,
  VOICE_LOCAL_MODEL_REMOVE_METHOD,
  voiceInputButtonSetParamsSchema,
  WORKTREE_CREATE_METHOD,
  WORKTREE_INSPECT_METHOD,
  voiceConfigUpdateParamsSchema,
  worktreeCreateParamsSchema,
  worktreeInspectParamsSchema,
  threadArchiveConfirmParamsSchema,
  clientThreadSnapshotSchema,
  threadTitleInputSchema,
  clientProjectlessWorkspaceSchema,
  clientWorkspaceReadCapabilitiesSchema,
  harnessModelRefSchema,
  sameHarnessModelRef,
  harnessCommandReferences,
  restoreHarnessCommandMentions,
  harnessInstallationRequestTimeoutMs,
  jsonValueSchema,
  nativeCodexGoalInvocation,
  type ClientChannelResponse,
  type ClientInteraction,
  type ClientSnapshotOptions,
  type ClientThreadSnapshot,
  type ThreadHandoffMetadata,
  type ThreadRoleSnapshot,
} from "@codexhost/shared-contracts";
import { NativeThreadTitles, type NativeTitleDiagnostic } from "./native-thread-title.js";
import { ThreadTitleGenerator } from "./cross-harness-thread-title.js";

import type { ConsoleHostReply } from "./app-server-host.js";
import {
  VoiceConfigValidationError,
  getVoiceConfig,
  setVoiceConfig,
  setVoiceInputButtonHidden,
  prepareVoice,
  transcribeVoice,
  voiceStatus,
} from "./voice-transcription.js";
import { getVoiceLocalModelManager } from "./voice-local-model.js";
import { DelegationControlError } from "./delegation-types.js";
import { createManagedWorktree, inspectWorktreeDirectory } from "./delegation-worktree.js";
import { ItemDeltaOffsetTracker, type ClientChannelEvents } from "./client-channel-events.js";
import { ClientChannelRequestError } from "./client-channel-error.js";
import { ClientCommandReceipts } from "./client-command-receipts.js";
import { compactClientSnapshot, ExternalSnapshotPage } from "./client-snapshot-compaction.js";
import { copyAsJson } from "./client-snapshot-copy.js";
import { ExternalComposerSuggestions } from "./external-composer-suggestions.js";
import { listExternalTurns } from "./external-thread-history.js";
import type { ExternalThreadQueueSnapshot } from "./external-thread-queue.js";
import type {
  ExternalThread,
  ExternalThreadColdRead,
  ExternalThreadLocation,
} from "./external-thread-runtime.js";
import { ownTurns } from "./external-thread-side-chat.js";
import { activePreviewFields } from "./external-turn-projection.js";
import { threadSectionFields } from "./external-thread-repository.js";
import { readExternalWorkspaceSnapshot } from "./native-workspace-snapshot.js";
import { listNativeProjects } from "./native-project-list.js";
import type { DesktopProjectSync } from "./desktop-project-sync.js";
import {
  NativeClientChannel,
  type NativeClientChannelDependencies,
} from "./native-client-channel.js";
import { classifyCreateRequestRoute } from "./route-observation.js";
import {
  allocateProjectlessWorkspace,
  projectlessWorkspaceAllocationError,
} from "./projectless-workspace.js";
import { officialCodexModelSelection } from "./official-codex-model-ref.js";
import { nativeThreadSkillInput } from "./codex-runtime/native-thread-controls.js";
import { isGroupMethod } from "./group-room-requests.js";
import { isScheduleMethod } from "./schedule-requests.js";
import { mergeDeveloperInstructionsWithHostSkills } from "./host-skills-prompt.js";
import { shouldInjectSidebarBrowserPrompt } from "./sidebar-browser-prompt.js";
import { isArtifactsMethod } from "./artifacts/requests.js";
import { isUiCardsMethod } from "./ui-cards-requests.js";

const OFFICIAL_METHODS: Readonly<Record<string, "native" | "host">> = {
  "codexhost/thread/collaboration-mode/select": "native",
  "thread/read": "native",
  [NATIVE_CODEX_GOAL_METHOD]: "native",
  "thread/resume": "native",
  "thread/realtime/start": "native",
  "thread/realtime/stop": "native",
  "thread/fork": "native",
  "thread/inject_items": "native",
  "thread/revert": "native",
  "codexhost/thread/rewind": "native",
  "thread/turns/list": "native",
  "thread/items/list": "native",
  "thread/images/read": "native",
  "thread/timeline/list": "native",
  "thread/name/set": "native",
  "thread/metadata/update": "native",
  "thread/archive": "native",
  "thread/unarchive": "native",
  "thread/delete": "native",
  "turn/start": "native",
  "turn/steer": "native",
  "turn/interrupt": "native",
  "thread/queue/list": "native",
  "thread/queue/add": "native",
  "thread/queue/update": "native",
  "thread/queue/delete": "native",
  "thread/queue/reorder": "native",
  "thread/queue/start": "native",
  "codexhost/thread/queue/send-now": "native",
  "codexhost/thread/model/select": "host",
  "codexhost/thread/thinking/select": "host",
  "codexhost/thread/permission-mode/select": "host",
  "codexhost/thread/commands/inspect": "host",
  "codexhost/thread/command/execute": "host",
  "codexhost/thread/pins/set": "host",
  "codexhost/thread/pins/reorder": "host",
  [THREAD_TREE_ATTACH_METHOD]: "host",
  [THREAD_TREE_DETACH_METHOD]: "host",
  "codexhost/thread/usage/inspect": "host",
  "codexhost/thread/inspect": "native",
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The client channel invalidates on plan notifications but only carries their data in snapshots.
 * Search visible Turns only, so inherited Side Chat steps and ephemeral commands stay private. */
function clientTurnPlan(
  threadId: string,
  turns: readonly JsonObject[],
  plans: ReadonlyMap<string, TodoPlan>,
  persistent: boolean,
  live?: JsonObject | null,
) {
  if (!live && !plans.size) return undefined;
  const eligible = persistent ? turns : turns.slice(-1);
  if (live && eligible.some((turn) => turn.id === live.turnId)) return live;
  return historicalPlanUpdate(threadId, eligible, plans)?.params;
}

export async function prepareClientNativeThreadStart(
  params: JsonObject,
  environment: NodeJS.ProcessEnv,
) {
  const nativeParams = { ...params };
  if (isRecord(params.model)) {
    const model = harnessModelRefSchema.safeParse(params.model);
    if (!model.success) return { error: { code: -32602, message: "Invalid official Model Ref" } };
    Object.assign(nativeParams, officialCodexModelSelection(model.data));
  }
  if (params.projectlessWorkspace !== undefined) {
    const choice = clientProjectlessWorkspaceSchema.safeParse(params.projectlessWorkspace);
    if (!choice.success || params.cwd !== undefined || params.ephemeral === true)
      return { error: { code: -32602, message: "Invalid projectless workspace choice" } };
    try {
      nativeParams.cwd = (
        await allocateProjectlessWorkspace(environment, choice.data.prompt ?? "")
      ).cwd;
    } catch (error) {
      return { error: projectlessWorkspaceAllocationError(error) };
    }
    delete nativeParams.projectlessWorkspace;
  }
  const allowUiCards = nativeParams.ephemeral !== true;
  const allowSidebarBrowser = shouldInjectSidebarBrowserPrompt({
    origin: "client",
    isEphemeral: params.ephemeral === true,
  });
  const mergedInstructions = mergeDeveloperInstructionsWithHostSkills(
    nativeParams.developerInstructions,
    {
      uiCards: allowUiCards,
      sidebarBrowser: allowSidebarBrowser,
      artifacts: allowSidebarBrowser,
      environment,
    },
  );
  if (mergedInstructions !== undefined) {
    nativeParams.developerInstructions = mergedInstructions;
  }
  return { params: nativeParams };
}

/** A Host approval or question request still awaiting its first accepted answer. */
export interface PendingClientInteraction {
  readonly thread: ExternalThread;
  readonly interaction: HostApprovalInteraction | HostQuestionInteraction;
  readonly projection: { readonly request: JsonObject; parseResponse(result: unknown): unknown };
}

/** Pending interactions keyed by Host request ID, answered through the Desktop response path. */
export interface ClientInteractionSource {
  readonly approvals: ReadonlyMap<number, PendingClientInteraction>;
  questions(): ReadonlyMap<number, PendingClientInteraction>;
  isApprovalRequestId(value: unknown): value is number;
  isQuestionRequestId(value: unknown): value is number;
  respondApproval(response: JsonValue): Promise<boolean>;
  respondQuestion(response: JsonValue): Promise<boolean>;
}

export function toConsoleHostReply(
  message: JsonValue,
  options?: { readonly includeErrorData?: boolean },
): ConsoleHostReply {
  if (isRecord(message) && "result" in message) {
    return { result: (message.result ?? null) as JsonValue };
  }
  const error = isRecord(message) && isRecord(message.error) ? message.error : undefined;
  return {
    error: {
      code: typeof error?.code === "number" ? error.code : -32603,
      message: typeof error?.message === "string" ? error.message : "Host request failed",
      ...(options?.includeErrorData && error?.data !== undefined
        ? { data: error.data as JsonValue }
        : {}),
    },
  };
}

export function createControlRequestAbort(
  timeoutMs: number,
  signal: AbortSignal | undefined,
  onTimeout: () => void,
): { readonly signal: AbortSignal; dispose(): void } {
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  if (signal?.aborted) controller.abort();
  else signal?.addEventListener("abort", onAbort, { once: true });
  const timer = setTimeout(() => {
    controller.abort();
    onTimeout();
  }, timeoutMs);
  return {
    signal: controller.signal,
    dispose: () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    },
  };
}

export interface ClientChannelHostDependencies {
  readonly projectSync?: DesktopProjectSync | undefined;
  readonly events: ClientChannelEvents;
  readonly interactions: ClientInteractionSource;
  environment(): NodeJS.ProcessEnv;
  waitForPlugins(): Promise<void>;
  listRecords(): Promise<readonly StoredThreadSummaryV1[]>;
  listSectionPlacements(): Promise<readonly StoredSectionPlacementV1[]>;
  listProjectlessThreadIds?(): Promise<readonly string[]>;
  locateExternalThread(threadId: string): Promise<ExternalThreadLocation>;
  loadedThread(threadId: string): ExternalThread | undefined;
  readColdExternalThread?(threadId: string): Promise<ExternalThreadColdRead>;
  refreshExternalThread?(thread: ExternalThread): Promise<unknown>;
  markExternalHistoryRead?(
    threadId: string,
    turns: readonly Readonly<Record<string, unknown>>[],
    options?: { allowCold?: boolean },
  ): void;
  /** History served to clients, including the live snapshot of a non-ephemeral active Turn. */
  clientHistoryTurns(thread: ExternalThread): JsonObject[];
  queueSnapshot(threadId: string): ExternalThreadQueueSnapshot;
  /** Reads persisted handoff provenance without waking a cold Thread. */
  readThreadHandoff?(threadId: string): Promise<ThreadHandoffMetadata | null>;
  /** Reads persisted official Codex Role identity without waking a cold Thread. */
  readThreadRoleSnapshot?(threadId: string): Promise<ThreadRoleSnapshot | null>;
  onNativeTurnStart?(): void;
  onNativeDirectInput?(threadId: string): void;
  onNativeThreadDeleted?(threadId: string): void | Promise<void>;
  onNativeThreadArchived?(threadId: string): void | Promise<void>;
  /** Native Codex calls use the shared service's already-attached official client. */
  readonly native?: NativeClientChannelDependencies;
  /** Installed external Harness adapters used for ephemeral title fallback sampling. */
  titleAdapters?(): ReadonlyMap<string, HarnessAdapter>;
  diagnoseNativeTitle?(event: NativeTitleDiagnostic): void;
  /** Runs one client request through the shared Desktop request handling. */
  submit(
    method: string,
    params: JsonObject,
    timeoutMs: number | undefined,
    signal?: AbortSignal,
  ): Promise<ConsoleHostReply>;
}

/**
 * Client channel adapter of the shared Host: restricted RPC, absolute Thread
 * snapshots, interaction answers and invalidation of Threads clients may read.
 */
export class ClientChannelHost {
  readonly clientEvents: ClientChannelEvents;
  readonly #host: ClientChannelHostDependencies;
  readonly #native: NativeClientChannel | undefined;
  readonly #titles: NativeThreadTitles | undefined;
  readonly #titleGenerator: ThreadTitleGenerator;
  readonly #clientOwnedThreads = new Set<string>();
  readonly #clientReceipts = new ClientCommandReceipts();
  readonly #snapshotPages = new WeakMap<ExternalThread, ExternalSnapshotPage>();
  readonly externalSuggestions = new ExternalComposerSuggestions((suggestion) =>
    this.clientEvents.composerSuggestion(suggestion),
  );
  readonly #deltaTracker = new ItemDeltaOffsetTracker();

  constructor(host: ClientChannelHostDependencies) {
    this.#host = host;
    this.#native = host.native ? new NativeClientChannel(host.native) : undefined;
    this.#titles = host.native
      ? new NativeThreadTitles(host.native, undefined, host.diagnoseNativeTitle)
      : undefined;
    this.#titleGenerator = new ThreadTitleGenerator({
      ...(this.#titles ? { nativeGenerate: (input) => this.#titles!.generate(input) } : {}),
      loadedThread: (threadId) => host.loadedThread(threadId),
      ...(host.titleAdapters ? { adapters: host.titleAdapters } : {}),
    });
    this.clientEvents = host.events;
  }

  /** A Thread located as external stays visible to client invalidations. */
  noteExternalThread(threadId: string): void {
    this.#clientOwnedThreads.add(threadId);
  }

  /** Desktop-bound notifications about a client-visible Thread invalidate that Thread. */
  observeDesktopMessage(value: JsonValue): void {
    if (isRecord(value) && typeof value.method === "string" && isRecord(value.params)) {
      const params = value.params;
      const thread = isRecord(params.thread) ? params.thread : undefined;
      const id = typeof params.threadId === "string" ? params.threadId : thread?.id;
      if (typeof id !== "string") return;
      if (value.method === "thread/deleted") {
        this.#clientOwnedThreads.delete(id);
        this.#deltaTracker.clearThread(id);
        this.clientEvents.changed(id, value.method);
        return;
      }
      if (
        this.#clientOwnedThreads.has(id) ||
        thread?.modelProvider === "codexhost" ||
        this.#host.loadedThread(id)
      ) {
        this.#clientOwnedThreads.add(id);
        const turn =
          value.method === "turn/completed" && isRecord(params.turn) ? params.turn : undefined;
        if (typeof turn?.id === "string")
          this.clientEvents.changed(id, value.method, turn.id, turn.status);
        else this.clientEvents.changed(id, value.method);
        this.#deltaTracker.observe(id, value.method, params as JsonObject, this.clientEvents);
        if (value.method === "turn/started" || value.method === "thread/queue/changed")
          this.externalSuggestions.cancelSample(id);
        else if (typeof turn?.id === "string" && turn.status === "completed")
          this.#sampleSuggestion(id, turn.id);
      }
    }
  }

  #sampleSuggestion(threadId: string, turnId: string): void {
    const loaded = this.#host.loadedThread(threadId);
    if (loaded && this.#host.queueSnapshot(threadId).items.length === 0)
      void this.externalSuggestions.sample(loaded, turnId, () =>
        this.#host.clientHistoryTurns(loaded),
      );
  }

  /** Native app-server notifications are invalidations and server requests for
   * the same Web snapshot/response boundary. */
  observeNativeMessage(value: JsonValue): void {
    if (this.#titles?.observe(value)) return;
    if (isRecord(value) && value.method === "project/changed") this.clientEvents.projectsChanged();
    this.#native?.observeMessage(value);
  }

  observeNativeThreadStarted(result: JsonObject): void {
    this.#native?.observeStartedThread(result);
  }

  observeNativeThreadUnsubscribed(threadId: string): void {
    this.#native?.observeThreadUnsubscribed(threadId);
  }

  resetNativeSession(): void {
    this.#titles?.reset();
    this.#titleGenerator.reset("codex");
    this.#native?.resetGeneration();
  }

  nativeQuestions(threadId: string) {
    return (this.#native?.interactions(threadId) ?? []).flatMap((pending) => {
      const params = pending.request.params;
      return pending.kind === "question" &&
        pending.request.method === "item/tool/requestUserInput" &&
        typeof pending.requestId === "string" &&
        isRecord(params) &&
        typeof params.turnId === "string"
        ? [{ requestId: pending.requestId, turnId: params.turnId, request: params as JsonObject }]
        : [];
    });
  }

  nativeInteractions(threadId: string): ClientInteraction[] {
    return this.#native?.interactions(threadId) ?? [];
  }

  hasNativeInteractions(threadId: string): boolean {
    return (this.#native?.interactions(threadId)?.length ?? 0) > 0;
  }

  nativePendingInteractionKind(threadId: string): "approval" | "question" | undefined {
    const items = this.#native?.interactions(threadId) ?? [];
    let fallback: "question" | undefined;
    for (const item of items) {
      if (item.kind === "approval") return "approval";
      if (item.kind === "question") fallback = "question";
    }
    return fallback;
  }

  pendingNativeInteractionThreadIds(): string[] {
    return this.#native?.pendingInteractionThreadIds() ?? [];
  }

  nativeChannel(): NativeClientChannel {
    if (!this.#native) throw new Error("Native client channel is unavailable");
    return this.#native;
  }

  /** Route only to the confirmed external owner or this service's shared native client. */
  async handleClientRequest(
    method: string,
    input: unknown,
    options?: { readonly signal?: AbortSignal },
  ): Promise<ConsoleHostReply> {
    if (!(CLIENT_CHANNEL_METHODS as readonly string[]).includes(method))
      return { error: { code: -32601, message: "Client method is not available" } };
    const parsed = jsonRpcRequestSchema.safeParse({ id: "client", method, params: input ?? {} });
    if (!parsed.success || !isRecord(parsed.data.params))
      return { error: { code: -32602, message: "Invalid client parameters" } };
    const params = parsed.data.params as JsonObject;
    if (method === THREAD_ARCHIVE_CONFIRM_METHOD) {
      const confirm = threadArchiveConfirmParamsSchema.safeParse(params);
      if (!confirm.success)
        return { error: { code: -32602, message: "Invalid archive confirmation params" } };
      return this.#host.submit(method, confirm.data, undefined);
    }
    if (method === COMPOSER_SUGGESTION_METHOD) {
      const input = composerSuggestionParamsSchema.safeParse(params);
      if (!input.success)
        return { error: { code: -32602, message: "Invalid composer suggestion params" } };
      this.externalSuggestions.update(input.data);
      if (!this.#native) return { result: {} };
      if (
        input.data.action !== "release" &&
        (await this.#host.locateExternalThread(input.data.threadId)).kind !== "official"
      )
        return { result: {} };
      return this.#native.composerSuggestion(input.data);
    }
    if (method === "codexhost/thread/title/generate") {
      const title = threadTitleInputSchema.safeParse(params);
      if (!title.success)
        return { error: { code: -32602, message: "Invalid title generation input" } };
      return { result: await this.#titleGenerator.generate(title.data) };
    }
    if (method === "codexhost/voice/status")
      return {
        result: jsonValueSchema.parse(
          await voiceStatus(this.#host.environment(), {
            includeAudioFormat: params.includeAudioFormat === true,
          }),
        ),
      };
    if (method === VOICE_CONFIG_GET_METHOD)
      return { result: jsonValueSchema.parse(await getVoiceConfig(this.#host.environment())) };
    if (method === VOICE_CONFIG_SET_METHOD) {
      const config = voiceConfigUpdateParamsSchema.safeParse(params);
      if (!config.success)
        return { error: { code: -32602, message: "Invalid voice configuration" } };
      try {
        return {
          result: jsonValueSchema.parse(
            await setVoiceConfig(config.data, this.#host.environment()),
          ),
        };
      } catch (error) {
        if (error instanceof VoiceConfigValidationError) {
          return { error: { code: -32062, message: error.message } };
        }
        throw error;
      }
    }
    if (method === VOICE_PREPARE_METHOD) {
      // The recording never waits for this.
      void prepareVoice(this.#host.environment()).catch(() => undefined);
      return { result: {} };
    }
    if (method === VOICE_INPUT_BUTTON_SET_METHOD) {
      const parsed = voiceInputButtonSetParamsSchema.safeParse(params);
      if (!parsed.success)
        return { error: { code: -32602, message: "Invalid voice input button settings" } };
      return {
        result: jsonValueSchema.parse(
          await setVoiceInputButtonHidden(parsed.data.hidden, this.#host.environment()),
        ),
      };
    }
    if (method === VOICE_LOCAL_MODEL_STATUS_METHOD) {
      return {
        result: jsonValueSchema.parse(
          getVoiceLocalModelManager(this.#host.environment()).getStatus(),
        ),
      };
    }
    if (method === VOICE_LOCAL_MODEL_DOWNLOAD_METHOD) {
      return {
        result: jsonValueSchema.parse(
          await getVoiceLocalModelManager(this.#host.environment()).download(),
        ),
      };
    }
    if (method === VOICE_LOCAL_MODEL_CANCEL_METHOD) {
      return {
        result: jsonValueSchema.parse(
          await getVoiceLocalModelManager(this.#host.environment()).cancel(),
        ),
      };
    }
    if (method === VOICE_LOCAL_MODEL_REMOVE_METHOD) {
      return {
        result: jsonValueSchema.parse(
          await getVoiceLocalModelManager(this.#host.environment()).remove(),
        ),
      };
    }
    if (method === "codexhost/voice/transcribe")
      return {
        result: jsonValueSchema.parse(await transcribeVoice(params, this.#host.environment())),
      };
    if (method === WORKTREE_INSPECT_METHOD) {
      const inspected = worktreeInspectParamsSchema.safeParse(params);
      if (!inspected.success)
        return { error: { code: -32602, message: "Invalid worktree inspect parameters" } };
      return {
        result: jsonValueSchema.parse(
          await inspectWorktreeDirectory(inspected.data.cwd, {
            environment: this.#host.environment(),
          }),
        ),
      };
    }
    if (method === WORKTREE_CREATE_METHOD) {
      const createInput = worktreeCreateParamsSchema.safeParse(params);
      if (!createInput.success)
        return { error: { code: -32602, message: "Invalid worktree create parameters" } };
      try {
        return {
          result: jsonValueSchema.parse(
            await createManagedWorktree({
              ...createInput.data,
              environment: this.#host.environment(),
            }),
          ),
        };
      } catch (error) {
        if (error instanceof DelegationControlError) {
          return {
            error: {
              code: error.code === "INVALID_ARGUMENT" ? -32602 : -32090,
              message: error.message,
            },
          };
        }
        throw error;
      }
    }
    if (method === "codexhost/workspace/read") {
      const capabilities = clientWorkspaceReadCapabilitiesSchema.safeParse(params);
      if (!capabilities.success)
        return { error: { code: -32602, message: "Invalid workspace read capabilities" } };
      await this.#host.waitForPlugins();
      const nativeThreadIds = Array.isArray(params.threadIds)
        ? params.threadIds.filter((value): value is string => typeof value === "string")
        : [];
      const projects =
        params.nativeProjects === true && this.#native
          ? await listNativeProjects(this.#native)
          : undefined;
      return {
        result: jsonValueSchema.parse(
          await readExternalWorkspaceSnapshot(
            this.#host.environment(),
            await this.#host.listRecords(),
            await this.#host.listSectionPlacements(),
            nativeThreadIds,
            projects,
            (await this.#host.listProjectlessThreadIds?.()) ?? [],
            capabilities.data.allowEmptyNativeFallback,
          ),
        ),
      };
    }
    if (method === "experimentalFeature/list")
      return this.#native
        ? this.#native.request(method, params)
        : { error: { code: -32078, message: "Native Codex is unavailable" } };
    if (method === "collaborationMode/list")
      return (
        this.#native?.request(method, {}) ?? {
          error: { code: -32601, message: "Native Codex is unavailable" },
        }
      );
    let native = method.startsWith("project/");
    if (method === "thread/inject_items") {
      try {
        if (!decodeThreadInjectItemsRequest(parsed.data)) {
          return { error: { code: -32602, message: "Invalid thread/inject_items params" } };
        }
      } catch (error) {
        return {
          error: {
            code: -32602,
            message: error instanceof Error ? error.message : "Invalid thread/inject_items params",
          },
        };
      }
    }
    if (method === "thread/start" && params.roleSlug === undefined) {
      const route = classifyCreateRequestRoute(parsed.data);
      native = !route || route.selectedHarness === "codex";
      if (native && !this.#native)
        return {
          error: {
            code: -32078,
            message: "Only external Harness Threads are available to this client",
          },
        };
    }
    if (
      typeof params.threadId === "string" &&
      method !== "codexhost/thread/sections/move" &&
      method !== THREAD_TREE_DETACH_METHOD &&
      !isGroupMethod(method) &&
      !isScheduleMethod(method) &&
      !isUiCardsMethod(method) &&
      !isArtifactsMethod(method)
    ) {
      const location = await this.#host.locateExternalThread(params.threadId);
      if (location.kind === "error") return { error: location.error };
      if (method.startsWith("thread/realtime/") && location.kind !== "official")
        return { error: { code: -32078, message: "Voice requires a local native Codex Thread" } };
      if (method === NATIVE_CODEX_GOAL_METHOD && location.kind !== "official")
        return { error: { code: -32078, message: "Goals require a local native Codex Thread" } };
      const official = location.kind === "official" ? OFFICIAL_METHODS[method] : undefined;
      native = native || official === "native";
      if (method === "codexhost/thread/collaboration-mode/select" && !native)
        return { error: { code: -32602, message: "Plan mode requires a native Codex Thread" } };
      if (location.kind !== "external" && !native && official !== "host")
        return { error: { code: -32078, message: "Thread is not owned by this external Host" } };
      if (
        location.kind === "external" &&
        ["turn/start", "turn/steer", "codexhost/thread/command/execute"].includes(method)
      )
        this.externalSuggestions.messageSent(params.threadId, params.composerSuggestions);
    } else if (
      (method === NATIVE_CODEX_GOAL_METHOD ||
        method.startsWith("thread/") ||
        method.startsWith("turn/") ||
        method === "codexhost/thread/collaboration-mode/select" ||
        method === "codexhost/thread/rewind") &&
      method !== "thread/list" &&
      method !== "thread/start"
    ) {
      return { error: { code: -32602, message: "threadId is required" } };
    }
    const normalize = (reply: ConsoleHostReply): ConsoleHostReply => {
      return "error" in reply && [-32090, -32093].includes(reply.error.code)
        ? {
            error: {
              code: reply.error.code,
              message:
                "CH did not confirm an outcome; the operation may have executed. Do not retry automatically.",
            },
          }
        : reply;
    };
    const submit = async (): Promise<ConsoleHostReply> => {
      const timeoutMs = harnessInstallationRequestTimeoutMs(method, params);
      return normalize(
        await (options?.signal
          ? this.#host.submit(method, params, timeoutMs, options.signal)
          : this.#host.submit(method, params, timeoutMs)),
      );
    };
    const nativeChannel = this.#native;
    const nativeSubmit = async (): Promise<ConsoleHostReply> => {
      if (!nativeChannel)
        return {
          error: {
            code: -32078,
            message: "Only external Harness Threads are available to this client",
          },
        };
      let nativeParams = params;
      const skillNames = new Set<string>();
      if (Array.isArray(params.input))
        nativeParams = {
          ...params,
          input: params.input.map((part) => {
            if (!isRecord(part) || part.type !== "text" || typeof part.text !== "string")
              return part;
            for (const reference of harnessCommandReferences(part.text))
              if (reference.invocation.startsWith("$"))
                skillNames.add(reference.invocation.slice(1));
            return { ...part, text: restoreHarnessCommandMentions(part.text) };
          }),
        };
      if (
        ["turn/start", "turn/steer", "thread/queue/add", "thread/queue/update"].includes(method) &&
        typeof params.threadId === "string" &&
        Array.isArray(nativeParams.input)
      ) {
        const input = nativeParams.input;
        const missingSkills = [...skillNames].filter(
          (name) =>
            !input.some((part) => isRecord(part) && part.type === "skill" && part.name === name),
        );
        if (missingSkills.length) {
          const read = await nativeChannel.request("thread/read", {
            threadId: params.threadId,
            includeTurns: false,
          });
          if ("error" in read) return normalize(read);
          const thread =
            isRecord(read.result) && isRecord(read.result.thread) ? read.result.thread : {};
          if (typeof thread.cwd !== "string" || !thread.cwd)
            return { error: { code: -32078, message: "Codex Thread has no Skill workspace" } };
          const listed = await nativeChannel.request("skills/list", { cwds: [thread.cwd] });
          if ("error" in listed) return normalize(listed);
          const catalog = isRecord(listed.result) ? (listed.result as JsonObject) : {};
          const skills: JsonObject[] = [];
          for (const name of missingSkills) {
            const skill = nativeThreadSkillInput(catalog, name);
            if (!skill)
              return { error: { code: -32078, message: `Codex Skill '${name}' is unavailable` } };
            skills.push(skill);
          }
          nativeParams = { ...nativeParams, input: [...input, ...skills] };
        }
      }
      if (
        ["turn/start", "turn/steer", "thread/queue/add", "thread/queue/update"].includes(method) &&
        Array.isArray(nativeParams.input)
      ) {
        const text = nativeParams.input
          .filter((part) => isRecord(part) && part.type === "text")
          .map((part) => (isRecord(part) ? part.text : ""))
          .join("\n");
        if (nativeCodexGoalInvocation.test(text.trim()))
          return { error: { code: -32078, message: "Submit /goal as a native Codex command." } };
        const command = /^\/(compact|review)(?:\s+([\s\S]*))?$/u.exec(text.trim());
        if (command?.[1] && typeof params.threadId === "string") {
          if (method !== "turn/start" || params.delivery === "queue")
            return {
              error: { code: -32078, message: "Codex compact/review cannot be queued or steered" },
            };
          if (!nativeParams.input.every((part) => isRecord(part) && part.type === "text"))
            return {
              error: { code: -32602, message: "Codex compact/review only accepts text arguments" },
            };
          return normalize(
            await this.#host.submit(
              "codexhost/thread/command/execute",
              {
                threadId: params.threadId,
                commandId: command[1],
                ...(command[2] ? { arguments: { text: command[2] } } : {}),
              },
              undefined,
            ),
          );
        }
      }
      if (method === "thread/start") {
        const prepared = await prepareClientNativeThreadStart(params, this.#host.environment());
        if (prepared.error) return { error: prepared.error };
        nativeParams = prepared.params;
      }
      if (method === "turn/start") this.#host.onNativeTurnStart?.();
      if (
        typeof params.threadId === "string" &&
        (method === "turn/start" ||
          method === "turn/steer" ||
          method === "thread/queue/add" ||
          method === "thread/queue/start" ||
          method === "codexhost/thread/queue/send-now" ||
          (method === NATIVE_CODEX_GOAL_METHOD &&
            (params.action === "create" || params.action === "resume" || params.action === "edit")))
      ) {
        this.#host.onNativeDirectInput?.(params.threadId);
      }
      const reply = normalize(await nativeChannel.request(method, nativeParams));
      if (this.#host.projectSync && method.startsWith("project/") && !("error" in reply)) {
        try {
          void this.#host.projectSync
            .onProjectCommitted(method, nativeParams, reply.result)
            .catch(() => {
              // Desktop project sync must never block or fail a confirmed native project mutation.
            });
        } catch {
          // Guard synchronous throws as well as rejected promises.
        }
      }
      if (method === "thread/delete" && !("error" in reply) && typeof params.threadId === "string")
        await this.#host.onNativeThreadDeleted?.(params.threadId);
      if (method === "thread/archive" && !("error" in reply) && typeof params.threadId === "string")
        await this.#host.onNativeThreadArchived?.(params.threadId);
      return reply;
    };
    const operation = native ? nativeSubmit : submit;
    if (native && method === "codexhost/thread/queue/send-now")
      return this.#clientReceipts.run(
        JSON.stringify([method, params.threadId, params.itemId]),
        params,
        operation,
      );
    return method === "turn/start" && typeof params.clientUserMessageId === "string"
      ? this.#clientReceipts.run(
          JSON.stringify([params.threadId, params.clientUserMessageId]),
          params,
          operation,
        )
      : operation();
  }

  /** Absolute, bounded state; notifications invalidate fields rather than replaying text deltas. */
  async clientSnapshot(
    threadId: string,
    options: ClientSnapshotOptions = {},
  ): Promise<ClientThreadSnapshot> {
    const location = await this.#host.locateExternalThread(threadId);
    if (location.kind === "error")
      throw new ClientChannelRequestError(location.error.code, location.error.message);
    if (location.kind === "official") {
      if (!this.#native) throw new Error("Thread is not owned by this local Host");
      const handoff = this.#host.readThreadHandoff?.(threadId).then((value) => value ?? undefined);
      const roleSnapshot = this.#host
        .readThreadRoleSnapshot?.(threadId)
        .then((value) => value ?? undefined);
      // Absorb early rejections if `snapshot()` throws before awaiting these in `Promise.all`.
      handoff?.catch(() => {});
      roleSnapshot?.catch(() => {});
      return this.#native.snapshot(threadId, options, {
        includeQueue: true,
        handoff,
        roleSnapshot,
        clientIdForTurn: (turnId) => this.#clientReceipts.clientIdForTurn(threadId, turnId),
      });
    }
    let thread = this.#host.loadedThread(threadId);
    if (!thread && this.#host.readColdExternalThread) {
      const cold = await this.#host.readColdExternalThread(threadId);
      if (cold.kind === "error") {
        throw new ClientChannelRequestError(cold.error.code, cold.error.message);
      }
      if (cold.kind === "loaded") {
        thread = cold.thread;
      } else if (cold.kind === "cold") {
        const handoff = (await this.#host.readThreadHandoff?.(threadId)) ?? undefined;
        const turns = ownTurns(cold.record, cold.turns);
        const snapshot = clientThreadSnapshotSchema.parse(
          copyAsJson({
            cursor: this.clientEvents.cursor,
            activeTurnId: null,
            turnPlan: clientTurnPlan(threadId, turns, cold.historicalPlans, cold.persistentPlan),
            thread: { ...cold.thread, roleSnapshot: cold.thread.roleSnapshot ?? null, turns: [] },
            turnsPage: listExternalTurns(turns, {
              limit: 5,
              sortDirection: "desc",
              itemsView: "full",
            }),
            configuration: cold.configuration,
            queue: this.#host.queueSnapshot(threadId),
            interactions: [],
            ...(handoff ? { handoff } : {}),
          }),
        );
        for (const turn of snapshot.turnsPage.data) {
          if (typeof turn.id !== "string" || !Array.isArray(turn.items)) continue;
          const clientId = this.#clientReceipts.clientIdForTurn(threadId, turn.id);
          const user = turn.items.find(
            (item: unknown) => isRecord(item) && item.type === "userMessage",
          ) as Record<string, unknown> | undefined;
          if (clientId && user && typeof user.clientId !== "string") user.clientId = clientId;
        }
        if (options.acknowledgeHistory) {
          this.#host.markExternalHistoryRead?.(cold.record.hostThreadId, snapshot.turnsPage.data, {
            allowCold: true,
          });
        }
        return compactClientSnapshot(snapshot, options);
      }
    }
    if (!thread) {
      const prepared = await this.handleClientRequest(
        options.acknowledgeHistory ? "thread/turns/list" : "thread/items/list",
        options.acknowledgeHistory
          ? {
              threadId,
              limit: 5,
              sortDirection: "desc",
              itemsView: "full",
            }
          : {
              threadId,
              limit: 1,
              sortDirection: "desc",
            },
      );
      if ("error" in prepared)
        throw new ClientChannelRequestError(prepared.error.code, prepared.error.message);
      thread = this.#host.loadedThread(threadId);
    }
    if (!thread) throw new Error("Thread is not owned by this local Host");
    if (!thread.historyHydrated && !thread.running && !thread.admittingTurnId) {
      await this.#host.refreshExternalThread?.(thread);
    }
    const handoff = (await this.#host.readThreadHandoff?.(threadId)) ?? undefined;
    // Keep section changes that arrive during the placement read replayable.
    const cursor = this.clientEvents.cursor;
    let placements: readonly StoredSectionPlacementV1[] | undefined;
    try {
      placements = await this.#host.listSectionPlacements();
    } catch {
      // Unavailable placement data is not a confirmed removal.
    }
    const sectionFields = placements
      ? threadSectionFields(placements.find((entry) => entry.hostThreadId === threadId))
      : undefined;
    const interactions = [
      ...[...this.#host.interactions.approvals]
        .filter(([, pending]) => pending.thread === thread)
        .map(([requestId, pending]) => ({
          requestId,
          threadId,
          kind: "approval",
          interaction: pending.interaction,
          request: pending.projection.request,
        })),
      ...[...this.#host.interactions.questions()]
        .filter(([, pending]) => pending.thread === thread)
        .map(([requestId, pending]) => ({
          requestId,
          threadId,
          kind: "question",
          interaction: pending.interaction,
          request: pending.projection.request,
        })),
    ];
    const state = thread.stateObserver.state;
    const saved = decodeExternalTransportSelection(thread.harnessId, thread.transportModelId);
    const effectiveModel = state.effectiveModel ?? thread.requestedModel ?? saved?.model;
    const effectiveThinkingOptionId =
      state.effectiveThinkingOptionId ??
      (sameHarnessModelRef(effectiveModel, saved?.model) ? saved?.thinkingOptionId : undefined);
    const effectivePermissionModeId = state.effectivePermissionModeId ?? saved?.permissionModeId;
    const turns = this.#host.clientHistoryTurns(thread);
    const page = listExternalTurns(turns, {
      limit: 5,
      sortDirection: "desc",
      itemsView: "full",
    });
    const snapshot = clientThreadSnapshotSchema.parse(
      copyAsJson({
        cursor,
        activeTurnId: thread.activeTurnId,
        turnPlan: clientTurnPlan(
          threadId,
          turns,
          thread.historicalPlans,
          thread.session.capabilities.persistentPlan === true,
          thread.livePlan,
        ),
        command: thread.clientCommand
          ? {
              ...thread.clientCommand,
              turn:
                thread.activeTurnId && thread.activeTurnId === thread.clientCommand.turn.id
                  ? (thread.projectedTurns.get(thread.activeTurnId)?.projector.snapshotTurn() ??
                    thread.clientCommand.turn)
                  : thread.clientCommand.turn,
            }
          : undefined,
        thread: {
          ...thread.thread,
          roleSnapshot: thread.thread.roleSnapshot ?? null,
          ...activePreviewFields(thread),
          section: sectionFields?.section,
          sectionEnteredAt: sectionFields?.sectionEnteredAt,
          turns: [],
        },
        turnsPage: { nextCursor: page.nextCursor, data: [] },
        configuration: {
          effectiveModel,
          effectiveThinkingOptionId,
          effectivePermissionModeId,
        },
        queue: this.#host.queueSnapshot(threadId),
        interactions,
        ...(handoff ? { handoff } : {}),
      }),
    );
    let cache = this.#snapshotPages.get(thread);
    if (!cache) {
      cache = new ExternalSnapshotPage();
      this.#snapshotPages.set(thread, cache);
    }
    snapshot.turnsPage.data = cache.capture(page.data, snapshot, options, (id) =>
      this.#clientReceipts.clientIdForTurn(threadId, id),
    );
    if (options.acknowledgeHistory) {
      this.#host.markExternalHistoryRead?.(thread.id, snapshot.turnsPage.data);
    }
    return snapshot;
  }

  async respondClient(input: ClientChannelResponse): Promise<{ resolved: boolean }> {
    if (input.epoch !== this.clientEvents.epoch)
      throw new Error("Host generation changed; refresh the pending interaction");
    const id = input.requestId;
    const interactions = this.#host.interactions;
    const approval = interactions.isApprovalRequestId(id)
      ? interactions.approvals.get(id)
      : undefined;
    const question = interactions.isQuestionRequestId(id)
      ? interactions.questions().get(id)
      : undefined;
    const pending = approval ?? question;
    if (!pending) {
      if (this.#native) {
        const resolved = await this.#native.respond(
          input.requestId,
          input.threadId,
          jsonValueSchema.parse(input.result),
        );
        if (resolved) return { resolved: true };
        if (this.#native.isStaleRequestId(input.requestId))
          throw new Error("Host generation changed; refresh the pending interaction");
      }
      return { resolved: true };
    }
    if (pending.thread.id !== input.threadId)
      throw new Error("Interaction does not belong to this Thread");
    pending.projection.parseResponse(input.result); // Reject malformed client responses before claiming.
    const response = jsonValueSchema.parse({ id, result: input.result });
    if (approval) await interactions.respondApproval(response);
    else await interactions.respondQuestion(response);
    return { resolved: true };
  }
}
