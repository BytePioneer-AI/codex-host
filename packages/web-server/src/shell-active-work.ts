/** Lets the local desktop shell ask whether any task is running, even while its page is hibernated. */
import type { IncomingMessage, ServerResponse } from "node:http";

import type { RequestAuth } from "./auth.ts";
import type { ChHostClient } from "./ch-host-client.ts";
import type { RequestTrust } from "./request-trust.ts";
import { isLocalShellNotificationRequest } from "./shell-notification-stream.ts";

export const SHELL_ACTIVE_WORK_PATH = "/api/shell/active-work";
const HOST_TIMEOUT_MS = 4_000;

/**
 * Serves `{ active }` from the Host's running-task count, the same count that guards update
 * restarts: it covers every Harness, subagents, and turns waiting for an approval or answer.
 */
export async function serveShellActiveWork(
  host: Pick<ChHostClient, "realtime"> | undefined,
  trust: Pick<RequestTrust, "isRelay" | "sameOrigin">,
  request: IncomingMessage,
  response: ServerResponse,
  authEnabled: boolean,
  requestAuth: Pick<RequestAuth, "credential" | "local"> | undefined,
): Promise<void> {
  response.setHeader("Cache-Control", "no-store");
  if (!isLocalShellNotificationRequest(request, trust, authEnabled, requestAuth)) {
    response.writeHead(403).end();
    return;
  }
  if (request.method !== "GET") {
    response.writeHead(405, { Allow: "GET" }).end();
    return;
  }
  const channel = host?.realtime;
  if (channel === undefined) {
    response.writeHead(503).end();
    return;
  }
  let active: boolean;
  try {
    const status = await channel.request<{ runningTaskCount?: unknown }>(
      "codexhost/update/status",
      {},
      HOST_TIMEOUT_MS,
    );
    active = typeof status.runningTaskCount === "number" && status.runningTaskCount > 0;
  } catch {
    response.writeHead(503).end();
    return;
  }
  response.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ active }));
}
