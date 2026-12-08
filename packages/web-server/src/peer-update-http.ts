/**
 * Authenticated Peer self-update HTTP endpoints (`/api/peer/v1/update`),
 * called after the Web server's Peer Token authentication and same-origin gates.
 *
 * Never accepts arbitrary commands, URLs, or package specifiers; delegates strictly
 * to the local Host Runtime's `codexhost/update/*` coordinator.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import * as c from "@codexhost/shared-contracts";
import type { ChHostClient } from "./ch-host-client.ts";
import { PeerEndpointError } from "./peer-manifest.ts";

const MAX_UPDATE_BODY_BYTES = 8 * 1024;

const ACTIVE_UPDATE_PHASES = new Set<c.UpdatePhase>([
  "prepared",
  "downloading",
  "waiting-for-exit",
  "installing",
  "restarting",
]);

function isActiveUpdatePhase(phase: c.UpdatePhase | undefined): boolean {
  return phase !== undefined && ACTIVE_UPDATE_PHASES.has(phase);
}

function sendJson(response: ServerResponse, status: number, body: unknown): void {
  if (response.destroyed || response.writableEnded || response.headersSent) return;
  response
    .writeHead(status, {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    })
    .end(JSON.stringify(body));
}

async function readBoundedJsonBody(request: IncomingMessage): Promise<unknown> {
  const contentLength = Number(request.headers["content-length"]);
  if (Number.isFinite(contentLength) && contentLength > MAX_UPDATE_BODY_BYTES) {
    throw new PeerEndpointError(413, "Peer update request body is too large");
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    const buf = chunk as Buffer;
    size += buf.length;
    if (size > MAX_UPDATE_BODY_BYTES) {
      throw new PeerEndpointError(413, "Peer update request body is too large");
    }
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks, size).toString("utf8").trim();
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch {
    throw new PeerEndpointError(400, "Invalid JSON request body");
  }
}

export interface PeerUpdateController {
  serve(request: IncomingMessage, response: ServerResponse): Promise<void>;
}

export interface PeerUpdateHandlerOptions {
  chHost?: Pick<ChHostClient, "realtime"> | undefined;
  currentVersion?: string | undefined;
}

/** Create a per-server handler with an in-process serialization guard for `POST /api/peer/v1/update`. */
export function createPeerUpdateController(
  options: PeerUpdateHandlerOptions,
): PeerUpdateController {
  let startInFlight = false;

  const handleGet = async (response: ServerResponse): Promise<void> => {
    const realtime = options.chHost?.realtime;
    if (!realtime) {
      sendJson(response, 503, {
        code: "unavailable",
        error: "Update service is unavailable on this peer",
      });
      return;
    }
    const raw = await realtime.request("codexhost/update/status", {}, 15_000);
    const parsed = c.updateStatusResultSchema.parse(raw);
    const payload = c.remotePeerSelfUpdateStatusResponseSchema.parse({
      status: parsed.status,
      ...(options.currentVersion ? { currentVersion: options.currentVersion } : {}),
    });
    sendJson(response, 200, payload);
  };

  const handlePost = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    const realtime = options.chHost?.realtime;
    if (!realtime) {
      sendJson(response, 503, {
        code: "unavailable",
        error: "Update service is unavailable on this peer",
      });
      return;
    }

    const rawBody = await readBoundedJsonBody(request);
    const parsedBody = c.remotePeerSelfUpdateRequestSchema.safeParse(rawBody);
    if (!parsedBody.success) {
      sendJson(response, 400, {
        code: "invalid-request",
        error: "Invalid peer update request parameters",
      });
      return;
    }
    const { confirmRunningTasks } = parsedBody.data;

    if (startInFlight) {
      const currentStatus = await realtime
        .request("codexhost/update/status", {}, 10_000)
        .then((raw) => c.updateStatusResultSchema.parse(raw).status)
        .catch(() => null);
      if (currentStatus && isActiveUpdatePhase(currentStatus.phase)) {
        sendJson(
          response,
          200,
          c.remotePeerSelfUpdateResponseSchema.parse({
            outcome: "in-progress",
            ...(options.currentVersion ? { currentVersion: options.currentVersion } : {}),
            targetVersion: currentStatus.version,
            installation: currentStatus.installation,
            status: currentStatus,
          }),
        );
        return;
      }
      sendJson(response, 409, {
        code: "busy",
        error: "An update operation is already starting on this peer",
      });
      return;
    }

    startInFlight = true;
    try {
      const rawCheck = await realtime.request("codexhost/update/check", {}, 30_000);
      if (rawCheck === null || rawCheck === undefined) {
        sendJson(response, 422, {
          code: "unsupported",
          error: "Application updates are unavailable on this peer",
          ...(options.currentVersion ? { currentVersion: options.currentVersion } : {}),
        });
        return;
      }
      const checked = c.updateCheckResultSchema.parse(rawCheck);

      if (checked.status && isActiveUpdatePhase(checked.status.phase)) {
        sendJson(
          response,
          200,
          c.remotePeerSelfUpdateResponseSchema.parse({
            outcome: "in-progress",
            currentVersion: checked.currentVersion,
            targetVersion: checked.status.version,
            latestVersion: checked.latestVersion,
            installation: checked.installation,
            status: checked.status,
          }),
        );
        return;
      }

      if (checked.installation === null) {
        sendJson(response, 422, {
          code: "unsupported",
          error: checked.error ?? "This peer installation cannot update itself automatically",
          currentVersion: checked.currentVersion,
        });
        return;
      }

      if (!checked.updateAvailable) {
        if (checked.error && checked.latestVersion === null) {
          sendJson(response, 502, {
            code: "check-failed",
            error: checked.error,
            currentVersion: checked.currentVersion,
          });
          return;
        }
        sendJson(
          response,
          200,
          c.remotePeerSelfUpdateResponseSchema.parse({
            outcome: "up-to-date",
            currentVersion: checked.currentVersion,
            latestVersion: checked.latestVersion,
            installation: checked.installation,
            status: checked.status,
          }),
        );
        return;
      }

      if (!checked.installationAvailable) {
        sendJson(response, 422, {
          code: "installation-unavailable",
          error:
            checked.error ??
            "The latest update is not yet available for this peer's installation channel",
          currentVersion: checked.currentVersion,
          ...(checked.latestVersion ? { targetVersion: checked.latestVersion } : {}),
        });
        return;
      }

      if ((checked.runningTaskCount ?? 0) > 0 && confirmRunningTasks !== true) {
        sendJson(response, 409, {
          code: "running-tasks",
          error: "Remote peer has active running tasks",
          runningTaskCount: checked.runningTaskCount,
          currentVersion: checked.currentVersion,
          ...(checked.latestVersion ? { targetVersion: checked.latestVersion } : {}),
        });
        return;
      }

      const rawStart = await realtime.request("codexhost/update/start", {}, 60_000);
      const started = c.updateStartResultSchema.parse(rawStart);
      sendJson(
        response,
        200,
        c.remotePeerSelfUpdateResponseSchema.parse({
          outcome: "started",
          currentVersion: checked.currentVersion,
          targetVersion: started.status.version,
          latestVersion: checked.latestVersion,
          installation: checked.installation,
          status: started.status,
        }),
      );
    } finally {
      startInFlight = false;
    }
  };

  return {
    async serve(request: IncomingMessage, response: ServerResponse): Promise<void> {
      try {
        if (request.method === "GET") {
          await handleGet(response);
          return;
        }
        if (request.method === "POST") {
          await handlePost(request, response);
          return;
        }
        sendJson(response, 405, { code: "method-not-allowed", error: "Method not allowed" });
      } catch (error) {
        if (error instanceof PeerEndpointError) {
          sendJson(response, error.status, { code: "request-error", error: error.message });
        } else {
          const message =
            error instanceof Error && error.message.trim()
              ? error.message.trim().slice(0, 500)
              : "Remote update request failed";
          sendJson(response, 500, { code: "update-failed", error: message });
        }
        request.resume();
      }
    },
  };
}
