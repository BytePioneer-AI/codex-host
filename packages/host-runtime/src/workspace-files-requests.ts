/** Scope authorization, JSON-RPC dispatch, and shared-Host proxying for read-only workspace files. */
import type { JsonObject, JsonRpcRequest } from "@codexhost/protocol-core";
import {
  REMOTE_PEER_HOST_ID_PREFIX,
  WORKSPACE_FILES_LIST_METHOD,
  WORKSPACE_FILES_READ_METHOD,
  WORKSPACE_FILES_STAT_METHOD,
  isWorkspaceFilesRpcMethod,
  jsonValueSchema,
  workspaceFileScopeSchema,
  workspaceFilesListParamsSchema,
  workspaceFilesReadParamsSchema,
  workspaceFilesStatParamsSchema,
  type GroupRoom,
  type WorkspaceFileScope,
} from "@codexhost/shared-contracts";
import { DelegationControlError } from "./delegation-types.js";
import { rpcEnvelope, rpcError } from "./desktop-rpc.js";
import type { ExternalThreadLocation } from "./external-thread-runtime.js";
import type { GroupRoomRpc } from "./group-room-requests.js";
import type { ScheduleEngine } from "./schedule-engine.js";
import { dispatchProxiedOrLocalControlRequest } from "./schedule-host-bridge.js";
import type { SharedThreadBridge } from "./shared-thread-bridge.js";
import { createHostControlDispatchers, type UiCardsService } from "./ui-cards-host-bridge.js";
import {
  listWorkspaceDirectory,
  readWorkspaceFile,
  statWorkspaceEntry,
  type WorkspaceFilesFsOps,
} from "./workspace-files.js";

export type WorkspaceThreadScopeResolution =
  | { readonly kind: "local"; readonly cwd?: string | undefined }
  | { readonly kind: "remote" }
  | { readonly kind: "not-found" };

export interface WorkspaceFilesScopeResolver {
  getGroupRoom(roomId: string): Promise<GroupRoom | null>;
  resolveThreadScope(threadId: string): Promise<WorkspaceThreadScopeResolution>;
}

/**
 * Resolve an authoritative Host scope (`groupRoom` or `thread`) to its permitted local workspace
 * root directory. Rejects missing/deleted rooms, removed members, and remote scopes.
 */
export async function resolveWorkspaceFileScopeRoot(
  scope: WorkspaceFileScope,
  resolver: WorkspaceFilesScopeResolver,
): Promise<string> {
  if (scope.kind === "groupRoom") {
    if (scope.roomId.startsWith("remote:") || scope.roomId.startsWith(REMOTE_PEER_HOST_ID_PREFIX)) {
      throw new DelegationControlError(
        "UNSUPPORTED",
        "Workspace file RPCs require a local Group Room.",
        { reason: "UNSUPPORTED" },
      );
    }
    const room = await resolver.getGroupRoom(scope.roomId);
    if (!room) {
      throw new DelegationControlError(
        "INVALID_ARGUMENT",
        `Group Room not found: ${scope.roomId}`,
        { reason: "SCOPE_NOT_FOUND" },
      );
    }
    if (room.remote !== undefined) {
      throw new DelegationControlError(
        "UNSUPPORTED",
        "Workspace file RPCs require a local Group Room.",
        { reason: "UNSUPPORTED" },
      );
    }
    if (scope.memberId !== undefined) {
      const member = room.members.find(
        (candidate) => candidate.memberId === scope.memberId && candidate.status !== "removed",
      );
      if (!member) {
        throw new DelegationControlError(
          "INVALID_ARGUMENT",
          "Target member is not an active seat in this Group Room.",
          { reason: "SCOPE_NOT_FOUND" },
        );
      }
      if (member.hostId !== undefined && member.hostId !== "local") {
        throw new DelegationControlError(
          "UNSUPPORTED",
          "Workspace file RPCs require a local Group Room member.",
          { reason: "UNSUPPORTED" },
        );
      }
      return member.cwd ?? room.defaultCwd;
    }
    return room.defaultCwd;
  }

  if (scope.threadId.startsWith(REMOTE_PEER_HOST_ID_PREFIX)) {
    throw new DelegationControlError("UNSUPPORTED", "Workspace file RPCs require a local Thread.", {
      reason: "UNSUPPORTED",
    });
  }
  const thread = await resolver.resolveThreadScope(scope.threadId);
  if (thread.kind === "remote") {
    throw new DelegationControlError("UNSUPPORTED", "Workspace file RPCs require a local Thread.", {
      reason: "UNSUPPORTED",
    });
  }
  if (thread.kind === "not-found") {
    throw new DelegationControlError("INVALID_ARGUMENT", `Thread not found: ${scope.threadId}`, {
      reason: "SCOPE_NOT_FOUND",
    });
  }
  if (!thread.cwd || thread.cwd.trim().length === 0) {
    throw new DelegationControlError("UNSUPPORTED", "Thread workspace root is unavailable.", {
      reason: "WORKSPACE_UNAVAILABLE",
    });
  }
  return thread.cwd;
}

export interface HandleWorkspaceFilesRequestOptions {
  readonly resolver: WorkspaceFilesScopeResolver;
  readonly fsOps?: WorkspaceFilesFsOps | undefined;
}

export async function handleWorkspaceFilesRequest(
  request: JsonRpcRequest,
  options: HandleWorkspaceFilesRequestOptions,
): Promise<JsonObject> {
  if (!isWorkspaceFilesRpcMethod(request.method)) {
    return rpcError(request, -32601, "Unknown workspace files method");
  }
  try {
    const rawParams = request.params ?? {};
    let result: unknown;
    if (request.method === WORKSPACE_FILES_LIST_METHOD) {
      const parsed = workspaceFilesListParamsSchema.safeParse(rawParams);
      if (!parsed.success) {
        throw new DelegationControlError(
          "INVALID_ARGUMENT",
          "Invalid workspace files list request",
          { reason: "INVALID_PARAMS" },
        );
      }
      const workspaceRoot = await resolveWorkspaceFileScopeRoot(
        parsed.data.scope,
        options.resolver,
      );
      result = await listWorkspaceDirectory({
        workspaceRoot,
        path: parsed.data.path,
        limit: parsed.data.limit,
        fsOps: options.fsOps,
      });
    } else if (request.method === WORKSPACE_FILES_STAT_METHOD) {
      const parsed = workspaceFilesStatParamsSchema.safeParse(rawParams);
      if (!parsed.success) {
        throw new DelegationControlError(
          "INVALID_ARGUMENT",
          "Invalid workspace files stat request",
          { reason: "INVALID_PARAMS" },
        );
      }
      const workspaceRoot = await resolveWorkspaceFileScopeRoot(
        parsed.data.scope,
        options.resolver,
      );
      result = await statWorkspaceEntry({
        workspaceRoot,
        path: parsed.data.path,
        fsOps: options.fsOps,
      });
    } else if (request.method === WORKSPACE_FILES_READ_METHOD) {
      const parsed = workspaceFilesReadParamsSchema.safeParse(rawParams);
      if (!parsed.success) {
        throw new DelegationControlError(
          "INVALID_ARGUMENT",
          "Invalid workspace files read request",
          { reason: "INVALID_PARAMS" },
        );
      }
      const workspaceRoot = await resolveWorkspaceFileScopeRoot(
        parsed.data.scope,
        options.resolver,
      );
      result = await readWorkspaceFile({
        workspaceRoot,
        path: parsed.data.path,
        mode: parsed.data.mode,
        offset: parsed.data.offset,
        limit: parsed.data.limit,
        fsOps: options.fsOps,
      });
    }
    return rpcEnvelope(request, { result: jsonValueSchema.parse(result) });
  } catch (error) {
    if (!(error instanceof DelegationControlError)) {
      return rpcEnvelope(request, {
        error: {
          code: -32000,
          message: "Workspace file operation failed.",
          data: { reason: "IO_ERROR" },
        },
      });
    }
    const code = error.code === "INVALID_ARGUMENT" ? -32602 : -32000;
    if (error.details !== undefined) {
      return rpcEnvelope(request, {
        error: {
          code,
          message: error.message,
          data: jsonValueSchema.parse(error.details),
        },
      });
    }
    return rpcError(request, code, error.message);
  }
}

export interface AppServerWorkspaceFilesDispatchOptions {
  readonly proxy: SharedThreadBridge | undefined;
  readonly requestParams: (request: JsonRpcRequest) => JsonObject;
  readonly externalOnly: boolean;
  readonly getGroupRoom: (roomId: string) => Promise<GroupRoom | null>;
  readonly locateExternalThread: (threadId: string) => Promise<ExternalThreadLocation>;
  readonly readLocalNativeThread: (threadId: string) => Promise<Record<string, unknown> | null>;
  readonly writeJson: (value: JsonObject) => Promise<void>;
  readonly fsOps?: WorkspaceFilesFsOps | undefined;
}

/**
 * Route Desktop `codexhost/workspace/files/*` requests either to the shared Thread owner
 * (for Group Rooms and shared External Threads) or locally (for direct Hosts and native Threads).
 */
export async function dispatchAppServerWorkspaceFilesRequest(
  request: JsonRpcRequest,
  options: AppServerWorkspaceFilesDispatchOptions,
): Promise<void> {
  const rawParams = options.requestParams(request);
  const scopeParsed = workspaceFileScopeSchema.safeParse(rawParams.scope);
  let targetProxy: SharedThreadBridge | undefined;
  if (options.proxy && scopeParsed.success) {
    if (scopeParsed.data.kind === "groupRoom") {
      targetProxy = options.proxy;
    } else if (!scopeParsed.data.threadId.startsWith(REMOTE_PEER_HOST_ID_PREFIX)) {
      const owned = await options.proxy.ownership([scopeParsed.data.threadId]);
      if (owned.has(scopeParsed.data.threadId)) {
        targetProxy = options.proxy;
      }
    }
  }

  const resolver: WorkspaceFilesScopeResolver = {
    getGroupRoom: options.getGroupRoom,
    resolveThreadScope: async (threadId) => {
      const location = await options.locateExternalThread(threadId);
      if (location.kind === "external") {
        return { kind: "local", cwd: location.record.cwd };
      }
      if (location.kind === "error" || options.externalOnly) {
        return { kind: "not-found" };
      }
      const nativeThread = await options.readLocalNativeThread(threadId);
      if (!nativeThread) return { kind: "not-found" };
      const cwd = typeof nativeThread.cwd === "string" ? nativeThread.cwd : undefined;
      return { kind: "local", cwd };
    },
  };

  await dispatchProxiedOrLocalControlRequest(
    request,
    targetProxy,
    options.requestParams,
    (req) => handleWorkspaceFilesRequest(req, { resolver, fsOps: options.fsOps }),
    options.writeJson,
  );
}

function defaultRequestParams(request: JsonRpcRequest): JsonObject {
  const params = request.params;
  if (typeof params !== "object" || params === null || Array.isArray(params)) {
    throw new Error(`${request.method} params must be an object`);
  }
  return params as JsonObject;
}

export function dispatchDesktopWorkspaceFilesControlRequest(
  request: JsonRpcRequest,
  host: {
    readonly handleWorkspaceFilesRequest?: ((request: JsonRpcRequest) => Promise<void>) | undefined;
    dispatchReply(request: JsonRpcRequest, run: () => Promise<void>): void;
    writeJson(value: JsonObject): Promise<void>;
  },
): boolean {
  if (!isWorkspaceFilesRpcMethod(request.method)) return false;
  host.dispatchReply(request, async () => {
    if (!host.handleWorkspaceFilesRequest) {
      await host.writeJson(
        rpcError(request, -32601, "Workspace file RPCs are unavailable on this Host"),
      );
      return;
    }
    await host.handleWorkspaceFilesRequest(request);
  });
  return true;
}

/**
 * Bundles AppServerHost's group, schedule, UI-card, and workspace-file control dispatchers so
 * shared `proxy`, `requestParams`, `writeJson`, and `diagnose` wiring stays in one place.
 */
export function createAppServerControlDispatchers(input: {
  readonly proxy: SharedThreadBridge | undefined;
  readonly requestParams?: (request: JsonRpcRequest) => JsonObject;
  readonly groups: GroupRoomRpc;
  readonly schedules: ScheduleEngine;
  readonly uiCards: UiCardsService;
  readonly artifacts: Parameters<typeof createHostControlDispatchers>[0]["artifacts"];
  readonly options: {
    readonly externalOnly?: boolean | undefined;
    readonly environment?: NodeJS.ProcessEnv | undefined;
  };
  readonly getGroupRoom: (roomId: string) => Promise<GroupRoom | null>;
  readonly locateExternalThread: (threadId: string) => Promise<ExternalThreadLocation>;
  readonly readLocalNativeThread: (threadId: string) => Promise<Record<string, unknown> | null>;
  readonly writeJson: (value: JsonObject) => Promise<void>;
  readonly diagnose: (error: unknown) => void;
}) {
  const requestParams = input.requestParams ?? defaultRequestParams;
  const externalOnly = input.options.externalOnly === true;
  return {
    ...createHostControlDispatchers({ ...input, requestParams }),
    handleWorkspaceFilesRequest: (request: JsonRpcRequest) =>
      dispatchAppServerWorkspaceFilesRequest(request, { ...input, requestParams, externalOnly }),
    writeJson: input.writeJson,
    diagnose: input.diagnose,
    environment: input.options.environment ?? process.env,
  };
}
