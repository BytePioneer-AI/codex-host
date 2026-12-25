import { RpcError } from "./transport.ts";

export interface RemoteGroupCapabilityFlags {
  readonly leaderMode?: boolean | undefined;
  readonly lightweightMode?: boolean | undefined;
  readonly sharedMemoryMaxBytes?: boolean | undefined;
}

export interface RemoteGroupUpdateCapabilityInput {
  readonly leaderMemberId?: unknown;
  readonly lightweightMode?: unknown;
  readonly memoryMaxBytes?: unknown;
}

export function assertRemoteGroupUpdateCapabilities(
  peer: RemoteGroupCapabilityFlags | undefined,
  parsed: RemoteGroupUpdateCapabilityInput,
): void {
  if (peer === undefined) return;
  if (parsed.leaderMemberId !== undefined && peer.leaderMode !== true) {
    throw new RpcError(
      "groups/unsupported",
      "Remote peer does not support leader mode; update the remote host.",
    );
  }
  if (parsed.lightweightMode !== undefined && peer.lightweightMode !== true) {
    throw new RpcError(
      "groups/unsupported",
      "Remote peer does not support lightweight mode; update the remote host.",
    );
  }
  if (parsed.memoryMaxBytes !== undefined && peer.sharedMemoryMaxBytes !== true) {
    throw new RpcError(
      "groups/unsupported",
      "Remote peer does not support configurable shared room memory limits; update the remote host.",
    );
  }
}
