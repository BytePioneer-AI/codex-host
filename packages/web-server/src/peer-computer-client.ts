/** Controlling-side calls to a paired computer's `/api/peer/v1/computer`. */
import * as c from "@codexhost/shared-contracts";
import { peerFetch, type PeerHostClient } from "./peer-host-client.ts";
import type { PeerHostManager } from "./peer-host-manager.ts";
import { RpcError } from "./transport.ts";

const DEFAULT_TIMEOUT_MS = 90_000;

function failure(code: c.PeerComputerErrorCode, message: string): c.PeerComputerResponse {
  return { ok: false, error: { code, message } };
}

export async function callPeerComputer(
  client: PeerHostClient,
  request: Pick<c.PeerComputerRequest, "operation" | "tool" | "arguments">,
  options: { timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<c.PeerComputerResponse> {
  if (!client.isHttpReady) return failure("offline", "Remote computer is not connected");
  if (request.operation !== "status" && client.manifest?.capabilities?.computerUse !== 1) {
    return failure(
      "disabled",
      "Remote computer has not allowed computer use, or its codexhost is too old",
    );
  }
  const signal = options.signal
    ? AbortSignal.any([options.signal, client.closeSignal])
    : client.closeSignal;
  let response: Response;
  try {
    response = await peerFetch(client.record, "/api/peer/v1/computer", {
      method: "POST",
      body: {
        ...request,
        hopCount: c.PEER_COMPUTER_MAX_HOPS,
        sourceId: client.record.peerId,
      } satisfies c.PeerComputerRequest,
      signal,
      timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      ...client.outboundFetchOptions(),
    });
  } catch (error) {
    const status =
      error instanceof RpcError &&
      "httpStatus" in error.details &&
      typeof error.details.httpStatus === "number"
        ? error.details.httpStatus
        : undefined;
    if (status === 404)
      return failure("unsupported", "Remote computer does not support computer use");
    if (error instanceof RpcError && error.code === "remote/offline") {
      return failure("offline", "Remote computer is offline");
    }
    return failure("driverFailed", "Computer use request to the remote computer failed");
  }
  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    return failure("driverFailed", "Remote computer returned invalid JSON");
  }
  const parsed = c.peerComputerResponseSchema.safeParse(payload);
  return parsed.success
    ? parsed.data
    : failure("driverFailed", "Remote computer returned an invalid computer use reply");
}

/** Loopback bridge entry used by the local Host Runtime (`codexhost computer`, MCP tools). */
export async function handlePeerComputerBridgeRequest(
  request: c.PeerComputerBridgeRequest,
  peerManager: Pick<PeerHostManager, "client">,
  signal: AbortSignal,
): Promise<c.PeerComputerResponse> {
  const client = peerManager.client(request.hostId);
  if (!client) return failure("offline", "Unknown remote computer");
  return callPeerComputer(
    client,
    {
      operation: request.operation,
      ...(request.tool === undefined ? {} : { tool: request.tool }),
      ...(request.arguments === undefined ? {} : { arguments: request.arguments }),
    },
    { signal, ...(request.timeoutMs === undefined ? {} : { timeoutMs: request.timeoutMs }) },
  );
}
