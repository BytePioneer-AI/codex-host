/** Controlling-side calls to a paired computer's `/api/peer/v1/computer`. */
import * as c from "@codexhost/shared-contracts";
import { peerFetch, type PeerHostClient } from "./peer-host-client.ts";
import type { PeerHostManager } from "./peer-host-manager.ts";
import { peerRequestError } from "./peer-request-error.ts";
import { RpcError } from "./transport.ts";

import { signComputer } from "./peer-computer-identity.ts";
import type { KeyObject } from "node:crypto";

function failure(code: c.PeerComputerErrorCode, message: string): c.PeerComputerResponse {
  return { ok: false, error: { code, message } };
}

export async function callPeerComputer(
  client: PeerHostClient,
  request: Pick<
    c.PeerComputerRequest,
    | "operation"
    | "discovery"
    | "tool"
    | "arguments"
    | "command"
    | "cwd"
    | "shell"
    | "fileAction"
    | "path"
    | "destination"
    | "data"
    | "text"
    | "encoding"
    | "recursive"
    | "lineStart"
    | "lineEnd"
    | "maxBytes"
  >,
  sourceId: string | undefined,
  options: { key?: KeyObject | undefined; timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<c.PeerComputerResponse> {
  if (!client.isHttpReady) return failure("offline", "Remote computer is not connected");
  const signal = options.signal
    ? AbortSignal.any([options.signal, client.closeSignal])
    : client.closeSignal;
  let response: Response;
  try {
    const target = client.manifest?.nodeId;
    if (!sourceId || !target || !options.key || !client.manifest?.computerPublicKey)
      return failure("unsupported", "Signed computer control requires updated devices");
    const timeoutMs = options.timeoutMs ?? c.PEER_COMPUTER_TIMEOUT_MS;
    const body = JSON.stringify({
      ...request,
      hopCount: c.PEER_COMPUTER_MAX_HOPS,
      sourceId,
      timeoutMs,
    });
    if (Buffer.byteLength(body) > c.PEER_COMPUTER_BODY_BYTES)
      return failure("requestTooLarge", "Serialized computer request exceeds 256 KiB");
    response = await peerFetch(client.record, "/api/peer/v1/computer", {
      method: "POST",
      body,
      headers: { "content-type": "application/json", ...signComputer(options.key, target, body) },
      signal,
      timeoutMs,
      ...client.outboundFetchOptions(),
    });
  } catch (error) {
    if (error instanceof RpcError && error.code === "remote/timeout")
      return failure("timeout", "Computer request timed out");
    const status =
      error instanceof RpcError &&
      "httpStatus" in error.details &&
      typeof error.details.httpStatus === "number"
        ? error.details.httpStatus
        : undefined;
    if (status === 403 || status === 401)
      return failure("unauthorizedPeer", "Computer access denied");
    if (status === 413)
      return failure("requestTooLarge", "Serialized computer request exceeds 256 KiB");
    if (status === 404)
      return failure("unsupported", "Remote computer does not support computer use");
    if (error instanceof RpcError && error.code === "remote/offline") {
      return failure("offline", "Remote computer is offline");
    }
    const details =
      error instanceof RpcError ? (error.details as { hostCode?: unknown }) : undefined;
    const code = details && typeof details.hostCode === "string" ? details.hostCode : undefined;
    if (code && c.PEER_COMPUTER_ERROR_CODES.includes(code as c.PeerComputerErrorCode)) {
      return failure(
        code as c.PeerComputerErrorCode,
        error instanceof Error ? error.message : code,
      );
    }
    return failure("protocolError", "Computer use request to the remote computer failed");
  }
  let payload: unknown;
  try {
    payload = await response.json();
  } catch (error) {
    if (error instanceof SyntaxError)
      return failure("protocolError", "Remote computer returned invalid JSON");
    if (signal.aborted || peerRequestError(error).code === "remote/timeout")
      return failure("timeout", "Computer response timed out");
    return failure("offline", "Computer response interrupted");
  }
  const parsed = c.peerComputerResponseSchema.safeParse(payload);
  return parsed.success
    ? parsed.data
    : failure("protocolError", "Remote computer returned an invalid computer use reply");
}

/** Loopback bridge entry used by the local Host Runtime (`codexhost computer`, MCP tools). */
export async function handlePeerComputerBridgeRequest(
  request: c.PeerComputerBridgeRequest,
  peerManager: Pick<PeerHostManager, "client"> & Partial<Pick<PeerHostManager, "selfNodeId">>,
  signal: AbortSignal,
  key?: KeyObject,
): Promise<c.PeerComputerResponse> {
  const client = peerManager.client(request.hostId);
  if (!client) return failure("offline", "Unknown remote computer");
  return callPeerComputer(
    client,
    {
      operation: request.operation,
      ...(request.tool === undefined ? {} : { tool: request.tool }),
      ...(request.arguments === undefined ? {} : { arguments: request.arguments }),
      ...(request.command === undefined ? {} : { command: request.command }),
      ...(request.cwd === undefined ? {} : { cwd: request.cwd }),
      ...(request.shell === undefined ? {} : { shell: request.shell }),
      ...(request.fileAction === undefined ? {} : { fileAction: request.fileAction }),
      ...(request.path === undefined ? {} : { path: request.path }),
      ...(request.destination === undefined ? {} : { destination: request.destination }),
      ...(request.data === undefined ? {} : { data: request.data }),
      ...(request.text === undefined ? {} : { text: request.text }),
      ...(request.encoding === undefined ? {} : { encoding: request.encoding }),
      ...(request.recursive === undefined ? {} : { recursive: request.recursive }),
      ...(request.lineStart === undefined ? {} : { lineStart: request.lineStart }),
      ...(request.lineEnd === undefined ? {} : { lineEnd: request.lineEnd }),
      ...(request.maxBytes === undefined ? {} : { maxBytes: request.maxBytes }),
    },
    peerManager.selfNodeId?.(),
    { key, signal, ...(request.timeoutMs === undefined ? {} : { timeoutMs: request.timeoutMs }) },
  );
}

/** Candidate list before a signed capability check. */
export function localPeerOptions(
  clients: Iterable<PeerHostClient>,
): c.DelegationRemoteHostOption[] {
  return [...clients]
    .filter(
      (p) =>
        p.record.enabled &&
        p.state === "connected" &&
        (p.manifest?.capabilities?.delegation === 1 ||
          p.manifest?.computerPublicKey ||
          p.manifest?.capabilities?.computerUse === 1),
    )
    .map((p) => ({
      hostId: c.remotePeerHostId(p.record.peerId),
      name: p.record.name,
      ...(p.record.color !== undefined ? { color: p.record.color } : {}),
      ...(p.manifest?.hostname ? { hostname: p.manifest.hostname } : {}),
      ...(p.manifest?.capabilities?.delegation === 1 ? {} : { delegation: false }),
      ...(p.manifest?.computerPublicKey || p.manifest?.capabilities?.computerUse === 1
        ? { computerUse: true }
        : {}),
    }));
}

/** Menu discovery never starts a driver or shell and never changes delegation availability. */
export async function authorizedComputerHosts(
  hosts: c.DelegationRemoteHostOption[],
  manager: Pick<PeerHostManager, "client" | "selfNodeId">,
  key: KeyObject | undefined,
) {
  const options = await Promise.all(
    hosts.map(async (host) => {
      if (!host.computerUse) return host;
      const client = manager.client(host.hostId);
      const result =
        client && key
          ? await callPeerComputer(
              client,
              { operation: "status", discovery: true },
              manager.selfNodeId(),
              { key, timeoutMs: 1800 },
            )
          : undefined;
      const status = result?.ok ? c.peerComputerStatusSchema.safeParse(result.value) : undefined;
      if (
        status?.success &&
        status.data.enabled &&
        Object.values(status.data.capabilities).some(Boolean)
      )
        return host;
      if (host.delegation === false) return undefined;
      const option = { ...host };
      delete option.computerUse;
      return option;
    }),
  );
  return options.filter((option) => option !== undefined);
}
