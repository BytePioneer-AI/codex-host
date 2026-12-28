import {
  carriesHostThreadListCursor,
  decodeThreadArchiveRequest,
  decodeThreadForkRequest,
  decodeThreadListRequest,
  decodeThreadMetadataUpdateRequest,
  decodeThreadRevertRequest,
  decodeThreadRewindRequest,
  decodeThreadRollbackRequest,
  decodeThreadSectionMoveRequest,
  type DecodedThreadForkRequest,
  type DecodedThreadListRequest,
  type DecodedThreadMetadataUpdateRequest,
  type DecodedThreadRevertRequest,
  type DecodedThreadRollbackRequest,
  type DecodedThreadSectionMoveRequest,
  type ExternalHarnessId,
  type JsonObject,
  type JsonRpcRequest,
  type JsonValue,
} from "@codexhost/protocol-core";
import {
  EXTERNAL_SIDE_CHAT_DELETE_METHOD,
  RELATED_THREADS_HOST_READ_METHOD,
  THREAD_ARCHIVE_CONFIRM_METHOD,
  THREAD_HANDOFF_CAPABILITIES_METHOD,
  THREAD_HANDOFF_METHOD,
  THREAD_QUESTIONS_LIST_METHOD,
  THREAD_QUESTIONS_PENDING_METHOD,
  THREAD_QUESTION_RESPOND_METHOD,
  harnessCommandsInspectParamsSchema,
  type HarnessId,
  type AgentRole,
} from "@codexhost/shared-contracts";

import { bumpSectionMutationEpoch } from "./external-thread-sections.js";
import {
  errorMessage,
  rpcEnvelope,
  rpcError,
  routingParams,
  type HostRequestOrigin,
} from "./desktop-rpc.js";
import { externalThreadEmptyOfficialResult } from "./external-thread-official-defaults.js";
import type {
  ExternalThread,
  ExternalThreadColdRead,
  ExternalThreadLocation,
  ExternalThreadResolution,
} from "./external-thread-runtime.js";
import {
  classifyCreateRequestRoute,
  classifyThreadPurpose,
  type CreateRequestRouteObservation,
  type RequestRouteObservation,
  type RequestRouteObservationTracker,
} from "./route-observation.js";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const EXPLICIT_EXTERNAL_THREAD_METHODS = new Set([
  "thread/archive",
  "thread/delete",
  "thread/fork",
  "thread/inject_items",
  "thread/items/list",
  "thread/metadata/update",
  "thread/name/set",
  "thread/read",
  "thread/resume",
  "thread/revert",
  "codexhost/thread/rewind",
  "thread/rollback",
  "thread/searchOccurrences",
  "thread/section/move",
  "thread/turns/list",
  "thread/unarchive",
  "thread/unsubscribe",
]);

type ExternalLocation = Extract<ExternalThreadLocation, { kind: "external" }>;

/** The Host state and Thread handlers that Desktop Thread routing dispatches to. */
export interface DesktopThreadRoutingHost {
  readonly watchRebindV1: boolean;
  writeJson(value: JsonValue): Promise<void>;
  /** Detaches `run` so it answers `request`, keeping the Host's failure fallback. */
  dispatchReply(request: JsonRpcRequest, run: () => Promise<void>, threadId?: string): void;
  readonly routeCallbacks: {
    readonly onCreateRequestRoute?:
      ((observation: CreateRequestRouteObservation) => void) | undefined;
    readonly onRequestRoute?: ((observation: RequestRouteObservation) => void) | undefined;
  };
  readonly routeObservationTracker: RequestRouteObservationTracker;
  /** Native Turn starts awaiting their response, keyed by JSON-RPC request ID. */
  readonly pendingOfficialTurnStarts: Map<
    unknown,
    {
      threadId: string;
      completedTurnIds: Set<string>;
      roleCompaction?: { threadId: string; token: number };
    }
  >;
  locateExternalThread(threadId: string): Promise<ExternalThreadLocation>;
  resolveExternalThread(
    threadId: string,
    options?: {
      skipInitialSnapshot?: boolean;
      cwd?: string;
      runtimeWorkspaceRoots?: readonly string[];
      recreateEmptySessionOnNotFound?: boolean;
    },
  ): Promise<ExternalThreadResolution>;
  replayExternalSteer(request: JsonRpcRequest, threadId: string): Promise<boolean>;
  readColdExternalThread(threadId: string): Promise<ExternalThreadColdRead>;
  /** Answers the request when the Thread could not be resolved; returns whether it did. */
  writeResolutionError(
    request: JsonRpcRequest,
    resolution: ExternalThreadLocation | ExternalThreadResolution | ExternalThreadColdRead,
  ): Promise<boolean>;
  forwardOfficialRequest(request: JsonRpcRequest, frame: Buffer<ArrayBufferLike>): Promise<void>;
  archiveOfficialThread(
    request: JsonRpcRequest,
    frame: Buffer<ArrayBufferLike>,
    threadId: string,
  ): Promise<void>;
  startExternalThread(
    request: JsonRpcRequest,
    harnessId: ExternalHarnessId,
    role?: AgentRole,
    inheritedRoleModel?: boolean,
  ): Promise<void>;
  forkExternalThreadFromRenderer(request: JsonRpcRequest): Promise<void>;
  handoffThread(request: JsonRpcRequest): Promise<void>;
  inspectThread(request: JsonRpcRequest): Promise<void>;
  inspectThreadUsage(request: JsonRpcRequest): Promise<void>;
  listThreadOwnership(request: JsonRpcRequest): Promise<void>;
  readRelatedThreadForHost(request: JsonRpcRequest): Promise<void>;
  confirmThreadArchived(request: JsonRpcRequest): Promise<void>;
  inspectThreadSteering(request: JsonRpcRequest): Promise<void>;
  handleSharedQuestionRequest(request: JsonRpcRequest): Promise<void>;
  handleSharedQuestionsPending(request: JsonRpcRequest): Promise<void>;
  selectThreadModel(request: JsonRpcRequest): Promise<void>;
  selectThreadThinking(request: JsonRpcRequest): Promise<void>;
  selectThreadPermissionMode(request: JsonRpcRequest): Promise<void>;
  writeHarnessCommandCatalog(
    request: JsonRpcRequest,
    harnessId: HarnessId,
    cwd?: string,
    inspectedThreadId?: string,
  ): Promise<void>;
  inspectThreadCommands(request: JsonRpcRequest, origin: HostRequestOrigin): Promise<void>;
  executeThreadCommand(request: JsonRpcRequest): Promise<void>;
  sendQueuedExternalTurnNow(request: JsonRpcRequest, thread: ExternalThread): Promise<void>;
  hasExternalQueuedItems(threadId: string): boolean;
  handleStoredQueueRequest(request: JsonRpcRequest, threadId: string): Promise<void>;
  handleExternalQueueRequest(request: JsonRpcRequest, thread: ExternalThread): Promise<void>;
  listSectionThreads(
    request: JsonRpcRequest,
    frame: Buffer<ArrayBufferLike>,
    query: DecodedThreadListRequest,
  ): Promise<void>;
  listThreads(
    request: JsonRpcRequest,
    listRequest: DecodedThreadListRequest,
    origin: HostRequestOrigin,
  ): Promise<void>;
  runSectionOperation<T>(run: () => Promise<T>): Promise<T>;
  moveThreadSection(request: JsonRpcRequest, move: DecodedThreadSectionMoveRequest): Promise<void>;
  setExternalThreadArchived(
    request: JsonRpcRequest,
    location: ExternalLocation,
    archived: boolean,
  ): Promise<void>;
  updateExternalThreadMetadata(
    request: JsonRpcRequest,
    location: ExternalLocation,
    update: DecodedThreadMetadataUpdateRequest,
  ): Promise<void>;
  forkExternalThread(
    request: JsonRpcRequest,
    source: ExternalThread,
    fork: DecodedThreadForkRequest,
  ): Promise<void>;
  revertExternalThread(
    request: JsonRpcRequest,
    thread: ExternalThread,
    revert: DecodedThreadRevertRequest,
  ): Promise<void>;
  rewindExternalThread(
    request: JsonRpcRequest,
    thread: ExternalThread,
    rewind: DecodedThreadRevertRequest,
  ): Promise<void>;
  rollbackExternalThread(
    request: JsonRpcRequest,
    derived: ExternalThread,
    rollback: DecodedThreadRollbackRequest,
  ): Promise<void>;
  listExternalHistory(
    request: JsonRpcRequest,
    thread: ExternalThread,
    params: JsonObject,
    historyFresh: boolean,
  ): Promise<void>;
  listColdExternalHistory(
    request: JsonRpcRequest,
    cold: Extract<ExternalThreadColdRead, { kind: "cold" }>,
    params: JsonObject,
  ): Promise<void>;
  searchExternalThreadOccurrences(
    request: JsonRpcRequest,
    thread: ExternalThread,
    historyFresh: boolean,
  ): Promise<void>;
  searchColdExternalThreadOccurrences(
    request: JsonRpcRequest,
    cold: Extract<ExternalThreadColdRead, { kind: "cold" }>,
  ): Promise<void>;
  startExternalTurn(request: JsonRpcRequest, thread: ExternalThread): Promise<void>;
  steerExternalTurn(request: JsonRpcRequest, thread: ExternalThread): Promise<void>;
  interruptExternalTurn(
    request: JsonRpcRequest,
    thread: ExternalThread,
    requestedTurnId: JsonValue | undefined,
  ): Promise<void>;
  readExternalThreadMetadata(request: JsonRpcRequest, location: ExternalLocation): Promise<void>;
  readExternalThread(
    request: JsonRpcRequest,
    thread: ExternalThread,
    includeTurns: boolean,
    historyFresh: boolean,
  ): Promise<void>;
  readColdExternalThreadReply(
    request: JsonRpcRequest,
    cold: Extract<ExternalThreadColdRead, { kind: "cold" }>,
  ): Promise<void>;
  resumeExternalThread(
    request: JsonRpcRequest,
    thread: ExternalThread,
    params: JsonObject,
    historyFresh: boolean,
  ): Promise<void>;
  setExternalThreadName(
    request: JsonRpcRequest,
    location: ExternalLocation,
    name: JsonValue | undefined,
  ): Promise<void>;
  deleteExternalThread(
    request: JsonRpcRequest,
    location: ExternalLocation,
    mode: "check" | "delete",
  ): Promise<void>;
  injectExternalThreadItems(request: JsonRpcRequest, location: ExternalLocation): Promise<void>;
  cleanExternalBackgroundTerminals(request: JsonRpcRequest, threadId: string): Promise<void>;
  startExternalCompaction(request: JsonRpcRequest, threadId: string): Promise<void>;
}

/**
 * Routes Thread-scoped Desktop requests (`thread/*`, `turn/*`, `codexhost/thread/*`) to the
 * External Thread owner or leaves them to native Codex.
 */
export class DesktopThreadRouting {
  readonly #host: DesktopThreadRoutingHost;

  constructor(host: DesktopThreadRoutingHost) {
    this.#host = host;
  }

  /** Returns false when native Codex should receive the request. */
  async handle(
    request: JsonRpcRequest,
    frame: Buffer<ArrayBufferLike>,
    origin: HostRequestOrigin,
    role?: AgentRole,
    inheritedRoleModel?: boolean,
  ): Promise<boolean> {
    if (request.method === THREAD_ARCHIVE_CONFIRM_METHOD) {
      this.#host.dispatchReply(request, () => this.#host.confirmThreadArchived(request));
      return true;
    }
    if (request.method === "codexhost/thread/fork") {
      await this.#host.forkExternalThreadFromRenderer(request);
      return true;
    }
    if (request.method === THREAD_HANDOFF_CAPABILITIES_METHOD) {
      await this.#host.writeJson(
        rpcEnvelope(request, { result: { watchRebindV1: this.#host.watchRebindV1 } }),
      );
      return true;
    }
    if (request.method === THREAD_HANDOFF_METHOD) {
      this.#host.dispatchReply(request, () => this.#host.handoffThread(request));
      return true;
    }
    if (request.method === "codexhost/thread/inspect") {
      await this.#host.inspectThread(request);
      return true;
    }
    if (request.method === "codexhost/thread/usage/inspect") {
      await this.#host.inspectThreadUsage(request);
      return true;
    }
    if (request.method === "codexhost/thread/ownership/list") {
      await this.#host.listThreadOwnership(request);
      return true;
    }
    if (request.method === RELATED_THREADS_HOST_READ_METHOD) {
      await this.#host.readRelatedThreadForHost(request);
      return true;
    }
    if (request.method === THREAD_QUESTIONS_PENDING_METHOD) {
      this.#host.dispatchReply(request, () => this.#host.handleSharedQuestionsPending(request));
      return true;
    }
    if (
      request.method === THREAD_QUESTIONS_LIST_METHOD ||
      request.method === THREAD_QUESTION_RESPOND_METHOD
    ) {
      const threadId = routingParams(request).threadId;
      this.#host.dispatchReply(
        request,
        () => this.#host.handleSharedQuestionRequest(request),
        request.method === THREAD_QUESTION_RESPOND_METHOD && typeof threadId === "string"
          ? threadId
          : undefined,
      );
      return true;
    }
    if (request.method === "codexhost/thread/steering/inspect") {
      await this.#host.inspectThreadSteering(request);
      return true;
    }
    if (request.method === "codexhost/thread/model/select") {
      await this.#host.selectThreadModel(request);
      return true;
    }
    if (request.method === "codexhost/thread/thinking/select") {
      await this.#host.selectThreadThinking(request);
      return true;
    }
    if (request.method === "codexhost/thread/permission-mode/select") {
      await this.#host.selectThreadPermissionMode(request);
      return true;
    }
    if (request.method === "codexhost/harness/commands/inspect") {
      const params = harnessCommandsInspectParamsSchema.safeParse(request.params);
      if (!params.success) {
        await this.#host.writeJson(
          rpcError(request, -32602, "Invalid Harness command inspection params"),
        );
      } else {
        await this.#host.writeHarnessCommandCatalog(
          request,
          params.data.harnessId,
          params.data.cwd,
        );
      }
      return true;
    }
    if (request.method === "codexhost/thread/commands/inspect") {
      await this.#host.inspectThreadCommands(request, origin);
      return true;
    }
    if (request.method === "codexhost/thread/command/execute") {
      await this.#host.executeThreadCommand(request);
      return true;
    }
    if (request.method === "codexhost/thread/queue/send-now") {
      const params = routingParams(request);
      const resolution =
        typeof params.threadId === "string"
          ? await this.#host.resolveExternalThread(params.threadId)
          : ({ kind: "official" } as const);
      if (await this.#host.writeResolutionError(request, resolution)) return true;
      if (resolution.kind !== "external") {
        await this.#host.writeJson(
          rpcError(request, -32078, "Thread is not owned by this external Host"),
        );
        return true;
      }
      this.#host.dispatchReply(
        request,
        () => this.#host.sendQueuedExternalTurnNow(request, resolution.thread),
        resolution.thread.id,
      );
      return true;
    }
    if (request.method.startsWith("thread/queue/")) {
      const threadId = routingParams(request).threadId;
      if (typeof threadId !== "string") return false;
      const storedRequest =
        request.method === "thread/queue/list" || request.method === "thread/queue/delete";
      if (storedRequest) {
        const location = await this.#host.locateExternalThread(threadId);
        if (await this.#host.writeResolutionError(request, location)) return true;
        if (location.kind !== "external") return false;
        // A faulted Side Chat must allow explicit queue cleanup even if it cannot resume.
        // Ordinary Threads still restore on reconnect unless listing an empty unloaded queue.
        if (
          (location.record.attachedToThreadId && !location.record.ephemeral) ||
          (request.method === "thread/queue/list" &&
            !location.thread &&
            !this.#host.hasExternalQueuedItems(threadId))
        ) {
          await this.#host.handleStoredQueueRequest(request, threadId);
          return true;
        }
      }
      const resolution = await this.#host.resolveExternalThread(threadId);
      if (await this.#host.writeResolutionError(request, resolution)) return true;
      if (resolution.kind === "external") {
        this.#host.dispatchReply(
          request,
          () =>
            storedRequest
              ? this.#host.handleStoredQueueRequest(request, resolution.thread.id)
              : this.#host.handleExternalQueueRequest(request, resolution.thread),
          resolution.thread.id,
        );
        return true;
      }
    }
    if (request.method === "thread/list") {
      let listRequest: DecodedThreadListRequest;
      try {
        const decoded = decodeThreadListRequest(request);
        if (!decoded) throw new Error("Expected thread/list request");
        listRequest = decoded;
      } catch (error) {
        // Only a Host cursor makes the list Host-owned. Any other shape is native Codex's to judge.
        if (carriesHostThreadListCursor(request)) {
          await this.#host.writeJson(rpcError(request, -32602, errorMessage(error)));
        } else {
          await this.#host.forwardOfficialRequest(request, frame);
        }
        return true;
      }
      if (
        !listRequest.supportsExternal ||
        (listRequest.sortKey === "section_position" && typeof listRequest.sectionId !== "string")
      ) {
        await this.#host.forwardOfficialRequest(request, frame);
        return true;
      }
      this.#host.dispatchReply(request, () =>
        listRequest.sortKey === "section_position"
          ? this.#host.listSectionThreads(request, frame, listRequest)
          : this.#host.listThreads(request, listRequest, origin),
      );
      return true;
    }
    if (request.method === "thread/section/move") {
      let move: DecodedThreadSectionMoveRequest;
      try {
        const decoded = decodeThreadSectionMoveRequest(request);
        if (!decoded) throw new Error("Expected thread/section/move request");
        move = decoded;
      } catch (error) {
        // Either Thread may be External: the moved one or the one it is placed before.
        const params = routingParams(request);
        let external = false;
        for (const threadId of [params.threadId, params.beforeThreadId]) {
          if (typeof threadId !== "string") continue;
          const location = await this.#host.locateExternalThread(threadId);
          if (await this.#host.writeResolutionError(request, location)) return true;
          if (location.kind === "external") external = true;
        }
        if (external) {
          await this.#host.writeJson(rpcError(request, -32602, errorMessage(error)));
        } else {
          await this.#host.forwardOfficialRequest(request, frame);
        }
        return true;
      }
      // Moves read and rewrite one shared order, so they apply one at a time.
      const task = this.#host
        .runSectionOperation(() => this.#host.moveThreadSection(request, move))
        .finally(() => bumpSectionMutationEpoch());
      this.#host.dispatchReply(request, () => task);
      return true;
    }
    if (request.method === "thread/archive" || request.method === "thread/unarchive") {
      const threadId = routingParams(request).threadId;
      const location =
        typeof threadId === "string"
          ? await this.#host.locateExternalThread(threadId)
          : ({ kind: "official" } as const);
      if (await this.#host.writeResolutionError(request, location)) return true;
      if (location.kind === "official") {
        bumpSectionMutationEpoch();
        if (request.method === "thread/archive" && typeof threadId === "string") {
          await this.#host.archiveOfficialThread(request, frame, threadId);
        } else {
          await this.#host.forwardOfficialRequest(request, frame);
        }
        return true;
      }
      if (location.kind === "external") {
        try {
          if (!decodeThreadArchiveRequest(request)) {
            throw new Error(`Expected ${request.method} request`);
          }
        } catch (error) {
          await this.#host.writeJson(rpcError(request, -32602, errorMessage(error)));
          return true;
        }
        await this.#host.setExternalThreadArchived(
          request,
          location,
          request.method === "thread/archive",
        );
      }
      return true;
    }
    if (request.method === "thread/metadata/update") {
      const threadId = routingParams(request).threadId;
      const location =
        typeof threadId === "string"
          ? await this.#host.locateExternalThread(threadId)
          : ({ kind: "official" } as const);
      if (await this.#host.writeResolutionError(request, location)) return true;
      if (location.kind === "official") {
        await this.#host.forwardOfficialRequest(request, frame);
        return true;
      }
      if (location.kind === "external") {
        let update: DecodedThreadMetadataUpdateRequest;
        try {
          const decoded = decodeThreadMetadataUpdateRequest(request);
          if (!decoded) throw new Error("Expected thread/metadata/update request");
          update = decoded;
        } catch (error) {
          await this.#host.writeJson(rpcError(request, -32602, errorMessage(error)));
          return true;
        }
        await this.#host.updateExternalThreadMetadata(request, location, update);
      }
      return true;
    }
    let createRoute: CreateRequestRouteObservation | null;
    try {
      createRoute = classifyCreateRequestRoute(request);
    } catch (error) {
      await this.#host.writeJson(rpcError(request, -32602, errorMessage(error)));
      return true;
    }
    if (createRoute) {
      this.#host.routeCallbacks.onCreateRequestRoute?.(createRoute);
      this.#host.routeCallbacks.onRequestRoute?.(
        this.#host.routeObservationTracker.registerCreate(
          request.id,
          createRoute,
          classifyThreadPurpose(request),
        ),
      );
    }
    if (createRoute && createRoute.selectedHarness !== "codex") {
      await this.#host.startExternalThread(
        request,
        createRoute.selectedHarness,
        role,
        inheritedRoleModel,
      );
      return true;
    }
    if (request.method === "thread/fork") {
      const params = isRecord(request.params) ? request.params : {};
      const resolution =
        typeof params.threadId === "string"
          ? await this.#host.resolveExternalThread(params.threadId)
          : ({ kind: "official" } as const);
      if (resolution.kind === "error") {
        await this.#host.writeJson(
          rpcError(request, resolution.error.code, resolution.error.message),
        );
        return true;
      }
      if (resolution.kind === "external") {
        let fork: DecodedThreadForkRequest;
        try {
          const decoded = decodeThreadForkRequest(request);
          if (!decoded) throw new Error("Expected thread/fork request");
          fork = decoded;
        } catch (error) {
          await this.#host.writeJson(rpcError(request, -32602, errorMessage(error)));
          return true;
        }
        await this.#host.forkExternalThread(request, resolution.thread, fork);
        return true;
      }
    }
    if (request.method === "thread/revert") {
      const params = isRecord(request.params) ? request.params : {};
      const resolution =
        typeof params.threadId === "string"
          ? await this.#host.resolveExternalThread(params.threadId)
          : ({ kind: "official" } as const);
      if (resolution.kind === "error") {
        await this.#host.writeJson(
          rpcError(request, resolution.error.code, resolution.error.message),
        );
        return true;
      }
      if (resolution.kind === "external") {
        let revert: DecodedThreadRevertRequest;
        try {
          const decoded = decodeThreadRevertRequest(request);
          if (!decoded) throw new Error("Expected thread/revert request");
          revert = decoded;
        } catch (error) {
          await this.#host.writeJson(rpcError(request, -32602, errorMessage(error)));
          return true;
        }
        await this.#host.revertExternalThread(request, resolution.thread, revert);
        return true;
      }
    }
    if (request.method === "codexhost/thread/rewind") {
      const params = isRecord(request.params) ? request.params : {};
      const resolution =
        typeof params.threadId === "string"
          ? await this.#host.resolveExternalThread(params.threadId)
          : ({ kind: "official" } as const);
      if (resolution.kind === "error") {
        await this.#host.writeJson(
          rpcError(request, resolution.error.code, resolution.error.message),
        );
        return true;
      }
      if (resolution.kind === "external") {
        let rewind: DecodedThreadRevertRequest;
        try {
          const decoded = decodeThreadRewindRequest(request);
          if (!decoded) throw new Error("Expected codexhost/thread/rewind request");
          rewind = decoded;
        } catch (error) {
          await this.#host.writeJson(rpcError(request, -32602, errorMessage(error)));
          return true;
        }
        await this.#host.rewindExternalThread(request, resolution.thread, rewind);
        return true;
      }
    }
    if (request.method === "thread/rollback") {
      const params = isRecord(request.params) ? request.params : {};
      const resolution =
        typeof params.threadId === "string"
          ? await this.#host.resolveExternalThread(params.threadId)
          : ({ kind: "official" } as const);
      if (resolution.kind === "error") {
        await this.#host.writeJson(
          rpcError(request, resolution.error.code, resolution.error.message),
        );
        return true;
      }
      if (resolution.kind === "external") {
        let rollback: DecodedThreadRollbackRequest;
        try {
          const decoded = decodeThreadRollbackRequest(request);
          if (!decoded) throw new Error("Expected thread/rollback request");
          rollback = decoded;
        } catch (error) {
          await this.#host.writeJson(rpcError(request, -32602, errorMessage(error)));
          return true;
        }
        await this.#host.rollbackExternalThread(request, resolution.thread, rollback);
        return true;
      }
    }
    if (request.method === "thread/turns/list" || request.method === "thread/items/list") {
      const params = routingParams(request);
      if (typeof params.threadId === "string") {
        const cold = await this.#host.readColdExternalThread(params.threadId);
        if (await this.#host.writeResolutionError(request, cold)) return true;
        if (cold.kind === "cold") {
          await this.#host.listColdExternalHistory(request, cold, params);
          return true;
        }
        if (cold.kind === "loaded") {
          await this.#host.listExternalHistory(request, cold.thread, params, false);
          return true;
        }
        if (cold.kind === "official") return false;
      }
      const resolution =
        typeof params.threadId === "string"
          ? await this.#host.resolveExternalThread(params.threadId)
          : ({ kind: "official" } as const);
      if (await this.#host.writeResolutionError(request, resolution)) return true;
      if (resolution.kind === "external") {
        await this.#host.listExternalHistory(
          request,
          resolution.thread,
          params,
          resolution.historyFresh,
        );
        return true;
      }
    }
    if (request.method === "thread/searchOccurrences") {
      const params = routingParams(request);
      if (typeof params.threadId === "string") {
        const cold = await this.#host.readColdExternalThread(params.threadId);
        if (await this.#host.writeResolutionError(request, cold)) {
          return true;
        }
        if (cold.kind === "cold") {
          this.#host.dispatchReply(
            request,
            () => this.#host.searchColdExternalThreadOccurrences(request, cold),
            params.threadId,
          );
          return true;
        }
        if (cold.kind === "loaded") {
          this.#host.dispatchReply(
            request,
            () => this.#host.searchExternalThreadOccurrences(request, cold.thread, false),
            params.threadId,
          );
          return true;
        }
        if (cold.kind === "official") {
          return false;
        }
      }
      const resolution =
        typeof params.threadId === "string"
          ? await this.#host.resolveExternalThread(params.threadId)
          : ({ kind: "official" } as const);
      if (await this.#host.writeResolutionError(request, resolution)) {
        return true;
      }
      if (resolution.kind === "external") {
        this.#host.dispatchReply(
          request,
          () =>
            this.#host.searchExternalThreadOccurrences(
              request,
              resolution.thread,
              resolution.historyFresh,
            ),
          resolution.thread.id,
        );
        return true;
      }
    }
    if (request.method === "turn/start") {
      const params = routingParams(request);
      const threadId = params.threadId;
      if (
        typeof threadId === "string" &&
        (await this.#host.replayExternalSteer(request, threadId))
      ) {
        return true;
      }
      const requestedRoots = Array.isArray(params.runtimeWorkspaceRoots)
        ? params.runtimeWorkspaceRoots.filter(
            (value): value is string => typeof value === "string" && value.trim().length > 0,
          )
        : undefined;
      const resolution =
        typeof threadId === "string"
          ? await this.#host.resolveExternalThread(threadId, {
              skipInitialSnapshot: true,
              ...(requestedRoots?.length ? { runtimeWorkspaceRoots: requestedRoots } : {}),
            })
          : ({ kind: "official" } as const);
      if (typeof threadId === "string") {
        this.#host.routeCallbacks.onRequestRoute?.(
          this.#host.routeObservationTracker.observeTurn(
            threadId,
            resolution.kind === "external" ? resolution.thread.harnessId : "codex",
          ),
        );
      }
      if (await this.#host.writeResolutionError(request, resolution)) return true;
      if (resolution.kind === "external") {
        this.#host.dispatchReply(
          request,
          () => this.#host.startExternalTurn(request, resolution.thread),
          resolution.thread.id,
        );
        return true;
      }
      if (typeof threadId === "string") {
        this.#host.pendingOfficialTurnStarts.set(request.id, {
          threadId,
          completedTurnIds: new Set(),
        });
      }
    }
    if (request.method === "turn/steer") {
      const params = routingParams(request);
      if (
        typeof params.threadId === "string" &&
        (await this.#host.replayExternalSteer(request, params.threadId))
      ) {
        return true;
      }
      const resolution =
        typeof params.threadId === "string"
          ? await this.#host.resolveExternalThread(params.threadId)
          : ({ kind: "official" } as const);
      if (await this.#host.writeResolutionError(request, resolution)) return true;
      if (resolution.kind === "external") {
        this.#host.dispatchReply(
          request,
          () => this.#host.steerExternalTurn(request, resolution.thread),
          resolution.thread.id,
        );
        return true;
      }
    }
    if (request.method === "turn/interrupt") {
      const params = routingParams(request);
      const resolution =
        typeof params.threadId === "string"
          ? await this.#host.resolveExternalThread(params.threadId)
          : ({ kind: "official" } as const);
      if (await this.#host.writeResolutionError(request, resolution)) return true;
      if (resolution.kind === "external") {
        await this.#host.interruptExternalTurn(request, resolution.thread, params.turnId);
        return true;
      }
    }
    if (request.method === "thread/read") {
      const params = routingParams(request);
      const location =
        typeof params.threadId === "string"
          ? await this.#host.locateExternalThread(params.threadId)
          : ({ kind: "official" } as const);
      if (location.kind === "error") {
        await this.#host.writeJson(rpcError(request, location.error.code, location.error.message));
        return true;
      }
      if (location.kind === "official") {
        await this.#host.forwardOfficialRequest(request, frame);
        return true;
      }
      if (params.includeTurns !== true) {
        await this.#host.readExternalThreadMetadata(request, location);
        return true;
      }
      if (location.record.historyMode === "paginated") {
        await this.#host.writeJson(
          rpcError(request, -32602, "Paginated External Threads require thread/turns/list"),
        );
        return true;
      }
      if (typeof params.threadId === "string") {
        const cold = await this.#host.readColdExternalThread(params.threadId);
        if (await this.#host.writeResolutionError(request, cold)) return true;
        if (cold.kind === "cold") {
          await this.#host.readColdExternalThreadReply(request, cold);
          return true;
        }
        if (cold.kind === "loaded") {
          await this.#host.readExternalThread(request, cold.thread, true, false);
          return true;
        }
        if (cold.kind === "official") {
          await this.#host.forwardOfficialRequest(request, frame);
          return true;
        }
      }
    }
    if (request.method === "thread/read" || request.method === "thread/resume") {
      const params = routingParams(request);
      const requestedCwd =
        request.method === "thread/resume" &&
        typeof params.cwd === "string" &&
        params.cwd.length > 0
          ? params.cwd
          : undefined;
      const requestedRoots =
        request.method === "thread/resume" && Array.isArray(params.runtimeWorkspaceRoots)
          ? params.runtimeWorkspaceRoots.filter(
              (value): value is string => typeof value === "string" && value.length > 0,
            )
          : undefined;
      // Reading or resuming a never-run Thread rebuilds its Native Session instead of reporting
      // the missing Session forever, as a group wake does. Nothing was persisted in it.
      const resolution =
        typeof params.threadId === "string"
          ? await this.#host.resolveExternalThread(params.threadId, {
              recreateEmptySessionOnNotFound: true,
              ...(requestedRoots?.length ? { runtimeWorkspaceRoots: requestedRoots } : {}),
              ...(requestedCwd ? { cwd: requestedCwd } : {}),
            })
          : ({ kind: "official" } as const);
      if (await this.#host.writeResolutionError(request, resolution)) return true;
      if (resolution.kind === "external") {
        if (request.method === "thread/read") {
          await this.#host.readExternalThread(
            request,
            resolution.thread,
            params.includeTurns === true,
            resolution.historyFresh,
          );
        } else {
          await this.#host.resumeExternalThread(
            request,
            resolution.thread,
            params,
            resolution.historyFresh,
          );
        }
        return true;
      }
    }
    if (request.method === "thread/unsubscribe") {
      const params = routingParams(request);
      if (typeof params.threadId === "string") {
        const location = await this.#host.locateExternalThread(params.threadId);
        if (await this.#host.writeResolutionError(request, location)) return true;
        if (location.kind === "official") {
          await this.#host.forwardOfficialRequest(request, frame);
          return true;
        }
        if (location.kind === "external") {
          await this.#host.writeJson(
            rpcEnvelope(request, {
              result: { status: location.thread ? "notSubscribed" : "notLoaded" },
            }),
          );
          return true;
        }
      }
    }
    if (
      request.method === "thread/name/set" ||
      request.method === "thread/delete" ||
      request.method === EXTERNAL_SIDE_CHAT_DELETE_METHOD
    ) {
      const params = routingParams(request);
      const location =
        typeof params.threadId === "string"
          ? await this.#host.locateExternalThread(params.threadId)
          : ({ kind: "official" } as const);
      if (await this.#host.writeResolutionError(request, location)) return true;
      if (request.method === EXTERNAL_SIDE_CHAT_DELETE_METHOD) {
        // Never forward this request to native Codex or interpret an unknown mode as consent.
        if (location.kind === "external" && !location.record.ephemeral) {
          const parentId = location.record.attachedToThreadId;
          if (
            parentId &&
            parentId === params.parentId &&
            location.record.archived === params.archived &&
            (params.mode === "check" || params.mode === "delete")
          ) {
            await this.#host.deleteExternalThread(request, location, params.mode);
            return true;
          }
          // Only the external source's owner can rule out archived and live attachments
          // independently of the aggregate list. This path can never delete the source.
          if (
            params.mode === "checkParent" &&
            location.record.state === "ready" &&
            params.parentId === undefined &&
            !parentId &&
            !location.record.subagent
          ) {
            await this.#host.deleteExternalThread(request, location, "check");
            return true;
          }
        }
        await this.#host.writeJson(rpcError(request, -32602, "Invalid Side Chat deletion target"));
        return true;
      }
      if (location.kind === "external") {
        if (request.method === "thread/name/set") {
          await this.#host.setExternalThreadName(request, location, params.name);
        } else {
          await this.#host.deleteExternalThread(request, location, "delete");
        }
        return true;
      }
    }
    if (request.method === "thread/inject_items") {
      const threadId = routingParams(request).threadId;
      if (typeof threadId === "string") {
        // Awaited here so a following `turn/start` already finds the held text.
        const location = await this.#host.locateExternalThread(threadId);
        if (await this.#host.writeResolutionError(request, location)) return true;
        if (location.kind === "external") {
          await this.#host.injectExternalThreadItems(request, location);
          return true;
        }
        // Client Channel already dispatched native requests. A queued external target
        // may have been deleted since that ownership check.
        if (origin === "client") {
          await this.#host.writeJson(rpcError(request, -32078, "External Thread is unavailable"));
          return true;
        }
      }
    }
    if (
      request.method === "thread/backgroundTerminals/clean" &&
      isRecord(request.params) &&
      typeof request.params.threadId === "string"
    ) {
      const location = await this.#host.locateExternalThread(request.params.threadId);
      if (await this.#host.writeResolutionError(request, location)) return true;
      if (location.kind === "external") {
        await this.#host.cleanExternalBackgroundTerminals(request, request.params.threadId);
        return true;
      }
    }
    if (
      request.method === "thread/compact/start" &&
      isRecord(request.params) &&
      typeof request.params.threadId === "string"
    ) {
      const location = await this.#host.locateExternalThread(request.params.threadId);
      if (await this.#host.writeResolutionError(request, location)) return true;
      if (location.kind === "external") {
        await this.#host.startExternalCompaction(request, request.params.threadId);
        return true;
      }
    }
    if (
      request.method.startsWith("thread/") &&
      !EXPLICIT_EXTERNAL_THREAD_METHODS.has(request.method) &&
      isRecord(request.params) &&
      typeof request.params.threadId === "string"
    ) {
      const location = await this.#host.locateExternalThread(request.params.threadId);
      if (await this.#host.writeResolutionError(request, location)) return true;
      if (location.kind === "external") {
        const emptyResult = externalThreadEmptyOfficialResult(request.method);
        await this.#host.writeJson(
          emptyResult
            ? rpcEnvelope(request, { result: emptyResult })
            : rpcError(request, -32076, `External Thread does not support ${request.method}`),
        );
        return true;
      }
    }
    return false;
  }
}
