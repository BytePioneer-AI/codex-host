import {
  ARTIFACTS_CHANGED_WEB_EVENT,
  ARTIFACTS_COMMENTS_LIST_METHOD,
  ARTIFACTS_DIFF_VERSIONS_METHOD,
  ARTIFACTS_GET_MANIFEST_METHOD,
  ARTIFACTS_GET_METHOD,
  ARTIFACTS_LIST_BY_SOURCE_UI_CARDS_METHOD,
  ARTIFACTS_LIST_EVENTS_FOR_SCOPE_METHOD,
  ARTIFACTS_LIST_METHOD,
  ARTIFACTS_LIST_VERSIONS_METHOD,
  ARTIFACTS_OPEN_LOCAL_METHOD,
  ARTIFACTS_READ_FILE_METHOD,
  ARTIFACTS_RPC_METHODS,
  ARTIFACTS_SHARES_LIST_METHOD,
  ARTIFACT_ERROR_CODES,
  remotePeerHostIdSchema,
} from "@codexhost/shared-contracts";
import type { ChHostClient } from "../ch-host-client.ts";
import { remoteGroupRoomIdentity } from "../groups.ts";
import { remoteSessionIdentity } from "../remote-sessions.ts";
import { RpcError, type EventHub, type RpcContext, type RpcRegistry } from "../transport.ts";

export { ARTIFACTS_CHANGED_WEB_EVENT };

export const ARTIFACTS_BOUNDED_READ_RPC_METHODS = [
  ARTIFACTS_LIST_METHOD,
  ARTIFACTS_GET_METHOD,
  ARTIFACTS_GET_MANIFEST_METHOD,
  ARTIFACTS_READ_FILE_METHOD,
  ARTIFACTS_LIST_VERSIONS_METHOD,
  ARTIFACTS_DIFF_VERSIONS_METHOD,
  ARTIFACTS_LIST_EVENTS_FOR_SCOPE_METHOD,
  ARTIFACTS_LIST_BY_SOURCE_UI_CARDS_METHOD,
  ARTIFACTS_COMMENTS_LIST_METHOD,
  ARTIFACTS_SHARES_LIST_METHOD,
] as const;

export type ArtifactsHostClient = Pick<ChHostClient, "request"> & {
  readonly realtime?: Pick<NonNullable<ChHostClient["realtime"]>, "subscribe"> | undefined;
};

export interface ArtifactsPeerChangeEvent {
  readonly hostId: string;
  readonly artifactId?: string | undefined;
  readonly threadId?: string | undefined;
  readonly roomId?: string | undefined;
}

export interface ArtifactsPeerSource {
  peerHost(hostId: string): ArtifactsHostClient | undefined;
  onArtifactsChange?(listener: (event: ArtifactsPeerChangeEvent) => void): () => void;
}

function asRecord(value: unknown): Record<string, unknown> {
  if (typeof value === "object" && value !== null && !Array.isArray(value)) {
    return { ...(value as Record<string, unknown>) };
  }
  return {};
}

function rewriteRemoteThreadField(
  params: Record<string, unknown>,
  field: "threadId" | "originThreadId",
  targetHostId: string | undefined,
): string | undefined {
  const raw = params[field];
  if (typeof raw !== "string") return targetHostId;
  const remoteThread = remoteSessionIdentity(raw);
  if (remoteThread === undefined) return targetHostId;
  if (targetHostId !== undefined && targetHostId !== remoteThread.hostId) {
    throw new RpcError("remote/host-mismatch", `Remote ${field} hostId mismatch`);
  }
  params[field] = remoteThread.threadId;
  return remoteThread.hostId;
}

function rewriteRemoteRoomField(
  params: Record<string, unknown>,
  field: "roomId" | "originRoomId",
  targetHostId: string | undefined,
): string | undefined {
  const raw = params[field];
  if (typeof raw !== "string") return targetHostId;
  const remoteRoom = remoteGroupRoomIdentity(raw);
  if (remoteRoom === undefined) return targetHostId;
  if (targetHostId !== undefined && targetHostId !== remoteRoom.hostId) {
    throw new RpcError("remote/host-mismatch", `Remote ${field} hostId mismatch`);
  }
  params[field] = remoteRoom.roomId;
  return remoteRoom.hostId;
}

function isRemoteHostCaller(
  context: Pick<RpcContext, "relay" | "auth" | "loopback"> | undefined,
): boolean {
  if (!context) return false;
  return (
    context.relay || (context.auth !== undefined ? !context.auth.local : context.loopback === false)
  );
}

function parseTargetParams(rawArgs: unknown): {
  readonly params: Record<string, unknown>;
  readonly targetHostId: string | undefined;
  readonly rawHostId: string | undefined;
} {
  const params = asRecord(rawArgs);
  let targetHostId: string | undefined;
  let rawHostId: string | undefined;

  if (typeof params.hostId === "string") {
    const trimmed = params.hostId.trim();
    delete params.hostId;
    if (trimmed.length > 0 && trimmed !== "local") {
      rawHostId = trimmed;
      const parsed = remotePeerHostIdSchema.safeParse(trimmed);
      if (parsed.success) {
        targetHostId = parsed.data;
      }
    }
  } else if (params.hostId === undefined) {
    delete params.hostId;
  }

  targetHostId = rewriteRemoteThreadField(params, "threadId", targetHostId);
  targetHostId = rewriteRemoteThreadField(params, "originThreadId", targetHostId);
  targetHostId = rewriteRemoteRoomField(params, "roomId", targetHostId);
  targetHostId = rewriteRemoteRoomField(params, "originRoomId", targetHostId);

  return { params, targetHostId, rawHostId };
}

function resolveTarget(
  rawArgs: unknown,
  localHost: ArtifactsHostClient,
  peers?: ArtifactsPeerSource,
): {
  readonly host: ArtifactsHostClient;
  readonly params: Record<string, unknown>;
  readonly targetHostId: string | undefined;
} {
  const { params, targetHostId, rawHostId } = parseTargetParams(rawArgs);
  if (rawHostId !== undefined && targetHostId === undefined) {
    throw new RpcError("remote/host-invalid", "Invalid remote hostId");
  }
  if (targetHostId === undefined) {
    return { host: localHost, params, targetHostId: undefined };
  }
  const peerHost = peers?.peerHost(targetHostId);
  if (!peerHost) {
    throw new RpcError("remote/host-unavailable", `Remote Host ${targetHostId} is unavailable`);
  }
  return { host: peerHost, params, targetHostId };
}

/**
 * Bridges Web UI `codexhost/artifacts/*` RPCs and `codexhost/artifacts-changed`
 * EventHub notifications across the local shared Host and paired remote Peers.
 */
export class WebArtifacts {
  private readonly unsubscribeLocal: (() => void) | undefined;
  private readonly unsubscribeRemote: (() => void) | undefined;
  private closed = false;

  constructor(
    private readonly host: ArtifactsHostClient,
    private readonly events: Pick<EventHub, "emit">,
    private readonly peers?: ArtifactsPeerSource,
  ) {
    this.unsubscribeLocal = host.realtime?.subscribe((event) => {
      if (this.closed) return;
      if (event.type === "artifacts-changed") {
        this.events.emit(ARTIFACTS_CHANGED_WEB_EVENT, {
          ...(event.artifactId !== undefined ? { artifactId: event.artifactId } : {}),
          ...(event.threadId !== undefined ? { threadId: event.threadId } : {}),
          ...(event.roomId !== undefined ? { roomId: event.roomId } : {}),
        });
      } else if (event.type === "hello") {
        this.events.emit(ARTIFACTS_CHANGED_WEB_EVENT, {});
      }
    });
    this.unsubscribeRemote = peers?.onArtifactsChange?.((event) => {
      if (this.closed) return;
      this.events.emit(ARTIFACTS_CHANGED_WEB_EVENT, {
        hostId: event.hostId,
        ...(event.artifactId !== undefined ? { artifactId: event.artifactId } : {}),
        ...(event.threadId !== undefined ? { threadId: event.threadId } : {}),
        ...(event.roomId !== undefined ? { roomId: event.roomId } : {}),
      });
    });
  }

  register(rpc: RpcRegistry): void {
    for (const method of ARTIFACTS_RPC_METHODS) {
      rpc.register(method, async (args, context) => {
        if (method === ARTIFACTS_OPEN_LOCAL_METHOD) {
          if (isRemoteHostCaller(context)) {
            throw new RpcError(
              ARTIFACT_ERROR_CODES.LOCAL_OPEN_UNAVAILABLE,
              "Opening local files is only available on the local host.",
            );
          }
          const parsedTarget = parseTargetParams(args);
          if (parsedTarget.targetHostId !== undefined || parsedTarget.rawHostId !== undefined) {
            throw new RpcError(
              ARTIFACT_ERROR_CODES.LOCAL_OPEN_UNAVAILABLE,
              "Opening local files is only available on the local host.",
            );
          }
        }
        const { host, params } = resolveTarget(args, this.host, this.peers);
        try {
          return await host.request(method, params);
        } catch (error) {
          if (error instanceof RpcError && "hostData" in error.details) {
            const hostData = asRecord(error.details.hostData);
            if (
              typeof hostData.code === "string" &&
              (hostData.code.startsWith("ARTIFACT_") ||
                hostData.code.startsWith("WORKSPACE_SYNC_") ||
                hostData.code.startsWith("SHARE_"))
            ) {
              throw new RpcError(hostData.code, error.message, hostData);
            }
          }
          throw error;
        }
      });
    }
  }

  close(): void {
    this.closed = true;
    this.unsubscribeLocal?.();
    this.unsubscribeRemote?.();
  }
}

export function createWebArtifacts(
  host: ArtifactsHostClient,
  events: Pick<EventHub, "emit">,
  peers?: ArtifactsPeerSource,
): WebArtifacts {
  return new WebArtifacts(host, events, peers);
}
