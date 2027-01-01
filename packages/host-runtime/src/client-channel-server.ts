import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage } from "node:http";
import { mkdir, writeFile, rename, rm } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import {
  PEER_DELEGATION_CHANNEL_METHOD,
  PEER_EXTENSION_NOTIFICATION_METHOD,
  PEER_WATCH_NUDGE_METHOD,
  peerExtensionNotificationSchema,
  type PeerExtensionNotification,
  clientChannelCursorSchema,
  clientChannelResponseSchema,
  clientSnapshotRequestSchema,
  type ClientSnapshotOptions,
  type ClientThreadSnapshot,
  type ClientChannelResponse,
  CLIENT_REQUEST_LIMIT_BYTES,
  AGENT_ROLES_CAPABILITY,
  GROUP_ROOMS_CAPABILITY,
  SCHEDULES_CAPABILITY,
  UI_CARDS_CAPABILITY,
  ARTIFACTS_CAPABILITY,
  GROUP_TURN_NOTIFICATIONS_CAPABILITY,
  HARNESS_ACCOUNTS_CHANGED_CAPABILITY,
  LIVE_DELTA_CAPABILITY,
  COMPOSER_SUGGESTION_CAPABILITY,
  RELATED_THREADS_CHANGED_CAPABILITY,
  THREAD_SECTION_CAPABILITY,
  WATCH_SETS_CHANGED_CAPABILITY,
  WATCH_SETS_HOST_LIST_METHOD,
  watchSetsHostListParamsSchema,
} from "@codexhost/shared-contracts";
import type { JsonValue } from "@codexhost/protocol-core";
import type { DelegationControlRegistry } from "./delegation-control-registry.js";
import { isSyntheticOrigin } from "./external-client-origin.js";
import type { ClientChannelEvents } from "./client-channel-events.js";
import { ClientChannelRequestError } from "./client-channel-error.js";
import { WebSocketServer } from "ws";
import { attachRemoteAppServerSession } from "./remote-app-server-session.js";
import type { RemoteAppServerSessionStreams, RemoteAppServerSession } from "./remote-app-server.js";
import { isNewTaskAdmissionMethod } from "./update-recovery-manifest.js";

export interface ClientChannelTarget {
  readonly clientEvents: ClientChannelEvents;
  publishPeerNotification?(event: PeerExtensionNotification): boolean;
  handleClientRequest(
    method: string,
    params: unknown,
    options?: { readonly signal?: AbortSignal },
  ): Promise<unknown>;
  clientSnapshot(threadId: string, options?: ClientSnapshotOptions): Promise<ClientThreadSnapshot>;
  followNativeThread?(threadId: string): (() => void) | undefined;
  respondClient(input: ClientChannelResponse): Promise<{ resolved: boolean }>;
}
async function body(request: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const part of request) {
    const buffer = Buffer.from(part as Uint8Array);
    bytes += buffer.length;
    if (bytes > CLIENT_REQUEST_LIMIT_BYTES) throw new Error("Client request is too large");
    chunks.push(buffer);
  }
  const value: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Expected an object");
  return value as Record<string, unknown>;
}

const CLIENT_CHANNEL_KEEP_ALIVE_TIMEOUT_MS = 120_000;

/** Only loopback, authenticated Node peers can reach the owner. Apps connect via
 * their authenticated gateway, never receive this private discovery token. */
export async function startClientChannelServer(options: {
  target: ClientChannelTarget;
  watchSets?: Pick<DelegationControlRegistry, "listWatchSets" | "onWatchSetChanged">;
  environment: NodeJS.ProcessEnv;
  directory?: string;
  owner?: "service";
  shutdown?: {
    runningTasks(): number;
    stop(options?: { reason?: string }): void | Promise<void>;
    beginStop?(): void;
    isStopping?(): boolean;
  };
  /** When provided, advertises `capabilities.peerDelegation=1` and routes internal peer delegation exclusively here. */
  peerDelegation?: (params: unknown) => Promise<{ result: JsonValue }>;
  /** When provided, routes internal remote-peer watch nudges from A-side Web server exclusively here. */
  peerWatchNudge?: (params: unknown) => Promise<{ result: JsonValue }> | { result: JsonValue };
  nativeSession?: (streams: RemoteAppServerSessionStreams) => RemoteAppServerSession;
  nativeCodexHome?: string;
  externalSession?: (streams: RemoteAppServerSessionStreams) => RemoteAppServerSession;
  desktopSession?: (
    streams: RemoteAppServerSessionStreams,
    request: IncomingMessage,
  ) => RemoteAppServerSession;
}) {
  const followNativeThread =
    options.owner === "service"
      ? options.target.followNativeThread?.bind(options.target)
      : undefined;
  const token = randomBytes(32).toString("hex");
  const authorized = (request: IncomingMessage): boolean => {
    const auth = request.headers.authorization;
    const left = Buffer.from(auth?.startsWith("Bearer ") ? auth.slice(7) : "");
    const right = Buffer.from(token);
    return !request.headers.origin && left.length === right.length && timingSafeEqual(left, right);
  };
  const server = createServer(
    { keepAliveTimeout: CLIENT_CHANNEL_KEEP_ALIVE_TIMEOUT_MS },
    (request, response) => {
      const reply = (status: number, value: unknown) => {
        if (response.writableEnded || response.destroyed) return;
        response.writeHead(status, {
          "content-type": "application/json",
          "cache-control": "no-store",
        });
        response.end(JSON.stringify(value));
      };
      const heartbeatUntilClose = (unsubscribe: () => void) => {
        const heartbeat = setInterval(() => response.write("\n"), 15_000);
        heartbeat.unref();
        response.once("close", () => {
          clearInterval(heartbeat);
          unsubscribe();
        });
      };
      void (async () => {
        if (!authorized(request)) {
          reply(401, { error: { code: -32001, message: "Unauthorized" } });
          return;
        }
        const url = new URL(request.url ?? "/", "http://127.0.0.1");
        if (request.method === "GET" && url.pathname === "/v1/events") {
          const after = url.searchParams.has("epoch")
            ? clientChannelCursorSchema.parse({
                epoch: url.searchParams.get("epoch"),
                sequence: Number(url.searchParams.get("after")),
              })
            : undefined;
          const supportsSections = url.searchParams.get(THREAD_SECTION_CAPABILITY) === "1";
          const supportsGroups = url.searchParams.get(GROUP_ROOMS_CAPABILITY) === "1";
          const supportsSchedules = url.searchParams.get(SCHEDULES_CAPABILITY) === "1";
          const supportsUiCards = url.searchParams.get(UI_CARDS_CAPABILITY) === "1";
          const supportsArtifacts = url.searchParams.get(ARTIFACTS_CAPABILITY) === "1";
          const supportsRoles = url.searchParams.get(AGENT_ROLES_CAPABILITY) === "1";
          const supportsGroupTurnNotifications =
            url.searchParams.get(GROUP_TURN_NOTIFICATIONS_CAPABILITY) === "1";
          const supportsHarnessAccountsChanged =
            url.searchParams.get(HARNESS_ACCOUNTS_CHANGED_CAPABILITY) === "1";
          const supportsRelatedThreadsChanged =
            url.searchParams.get(RELATED_THREADS_CHANGED_CAPABILITY) === "1";
          const supportsWatchSetsChanged =
            url.searchParams.get(WATCH_SETS_CHANGED_CAPABILITY) === "1";
          const supportsLiveDelta = url.searchParams.get(LIVE_DELTA_CAPABILITY) === "1";
          const supportsComposerSuggestion =
            url.searchParams.get(COMPOSER_SUGGESTION_CAPABILITY) === "1";
          response.writeHead(200, {
            "content-type": "application/x-ndjson",
            "cache-control": "no-store",
          });
          const SLOW_CLIENT_BUFFER_LIMIT_BYTES = 256 * 1024;
          const remove = options.target.clientEvents.subscribe(
            (event) => {
              if (event.type === "item-delta") {
                const serialized = JSON.stringify(event) + "\n";
                if (
                  response.writableLength + Buffer.byteLength(serialized, "utf8") >
                  SLOW_CLIENT_BUFFER_LIMIT_BYTES
                ) {
                  return;
                }
                response.write(serialized);
                return;
              }
              if (response.writableLength > SLOW_CLIENT_BUFFER_LIMIT_BYTES) {
                response.destroy();
                throw new Error("Slow client detached");
              }
              // A legacy client still needs to advance past hidden capability-gated sequences.
              const hidden =
                (event.type === "sections-changed" && !supportsSections) ||
                (event.type === "groups-changed" && !supportsGroups) ||
                (event.type === "schedules-changed" && !supportsSchedules) ||
                (event.type === "ui-cards-changed" && !supportsUiCards) ||
                (event.type === "artifacts-changed" && !supportsArtifacts) ||
                (event.type === "roles-changed" && !supportsRoles) ||
                (event.type === "group-turn-notification" && !supportsGroupTurnNotifications) ||
                (event.type === "harness-accounts-changed" && !supportsHarnessAccountsChanged) ||
                (event.type === "watch-sets-changed" && !supportsWatchSetsChanged) ||
                (event.type === "related-threads-changed" && !supportsRelatedThreadsChanged);
              const frame = !hidden
                ? event
                : event.type === "related-threads-changed" || event.type === "watch-sets-changed"
                  ? { type: "projects-changed", cursor: event.cursor }
                  : { type: "hello", version: 1, cursor: event.cursor, reset: true };
              response.write(JSON.stringify(frame) + "\n");
            },
            after,
            { liveDelta: supportsLiveDelta, composerSuggestion: supportsComposerSuggestion },
          );
          heartbeatUntilClose(remove);
          return;
        }
        if (request.method === "GET" && url.pathname === "/v1/follow" && followNativeThread) {
          const threadId = url.searchParams.get("threadId");
          if (!threadId) {
            reply(400, { error: { code: -32602, message: "threadId is required" } });
            return;
          }
          const unfollow = followNativeThread(threadId);
          if (unfollow) {
            heartbeatUntilClose(unfollow);
            response.writeHead(200, { "cache-control": "no-store" }).flushHeaders();
            return;
          }
        }
        if (request.method !== "POST") {
          reply(404, { error: { code: -32601, message: "Not found" } });
          return;
        }
        const input = await body(request);
        const shutdown = options.shutdown;
        if (url.pathname === "/v1/shutdown" && shutdown) {
          const runningTasks = shutdown.runningTasks();
          shutdown.beginStop?.();
          const reason = typeof input.reason === "string" ? input.reason : undefined;
          response.once("finish", () =>
            setImmediate(() => {
              void Promise.resolve(shutdown.stop(reason ? { reason } : undefined)).catch(
                () => undefined,
              );
            }),
          );
          reply(200, { result: { stopping: true, runningTasks } });
          return;
        }
        if (url.pathname === "/v1/rpc" && typeof input.method === "string") {
          if (options.shutdown?.isStopping?.() && isNewTaskAdmissionMethod(input.method)) {
            reply(503, { error: { code: -32090, message: "Host is stopping" } });
            return;
          }
          if (input.method === PEER_DELEGATION_CHANNEL_METHOD) {
            if (options.peerDelegation) {
              reply(200, await options.peerDelegation(input.params));
            } else {
              reply(200, { error: { code: -32601, message: "Client method is not available" } });
            }
          } else if (input.method === WATCH_SETS_HOST_LIST_METHOD) {
            if (!options.watchSets) {
              reply(200, { error: { code: -32601, message: "Client method is not available" } });
              return;
            }
            const parsed = watchSetsHostListParamsSchema.safeParse(input.params);
            if (!parsed.success || isSyntheticOrigin(parsed.data.threadId)) {
              throw new ClientChannelRequestError(-32602, "Invalid watch set receiver");
            }
            const { threadId } = parsed.data;
            reply(200, {
              result: { threadId, watchSets: await options.watchSets.listWatchSets(threadId) },
            });
          } else if (input.method === PEER_EXTENSION_NOTIFICATION_METHOD) {
            const parsed = peerExtensionNotificationSchema.safeParse(input.params);
            if (!parsed.success)
              throw new ClientChannelRequestError(-32602, "Invalid Peer extension notification");
            const accepted = options.target.publishPeerNotification?.(parsed.data) ?? false;
            reply(200, { result: { accepted } });
          } else if (input.method === PEER_WATCH_NUDGE_METHOD) {
            if (options.peerWatchNudge) {
              reply(200, await options.peerWatchNudge(input.params));
            } else {
              reply(200, { error: { code: -32601, message: "Client method is not available" } });
            }
          } else {
            const requestAbort = new AbortController();
            const onResponseClose = () => {
              if (!response.writableEnded) requestAbort.abort();
            };
            response.once("close", onResponseClose);
            try {
              reply(
                200,
                await options.target.handleClientRequest(input.method, input.params, {
                  signal: requestAbort.signal,
                }),
              );
            } finally {
              response.off("close", onResponseClose);
            }
          }
        } else if (url.pathname === "/v1/snapshot" && typeof input.threadId === "string") {
          const { threadId, ...snapshotOptions } = clientSnapshotRequestSchema.parse(input);
          reply(200, { result: await options.target.clientSnapshot(threadId, snapshotOptions) });
        } else if (url.pathname === "/v1/respond")
          reply(200, {
            result: await options.target.respondClient(clientChannelResponseSchema.parse(input)),
          });
        else reply(404, { error: { code: -32601, message: "Not found" } });
      })().catch((error: unknown) => {
        if (!response.headersSent)
          reply(400, {
            error: {
              code: error instanceof ClientChannelRequestError ? error.code : -32602,
              message: error instanceof Error ? error.message : "Client operation failed",
            },
          });
        else response.destroy();
      });
    },
  );
  const desktop = new WebSocketServer({ noServer: true, maxPayload: 128 * 1024 * 1024 });
  const desktopSessions = new Set<ReturnType<typeof attachRemoteAppServerSession>>();
  let closing: Promise<void> | undefined;
  const routes = new Map<string, typeof options.desktopSession>([
    ["/v1/desktop", options.desktopSession],
    ["/v1/external", options.externalSession],
    ["/v1/native", options.nativeSession],
  ]);
  server.on("upgrade", (request, socket, head) => {
    const session = routes.get(request.url ?? "");
    if (!authorized(request)) {
      socket.end("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
      return;
    }
    if (!session) {
      socket.end("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
      return;
    }
    if (closing || options.shutdown?.isStopping?.()) {
      socket.end("HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n");
      return;
    }
    desktop.handleUpgrade(request, socket, head, (connection) => {
      try {
        const binding = attachRemoteAppServerSession({
          socket: connection,
          framing: request.url === "/v1/native" ? "messages" : "ndjson",
          drainInputOnDisconnect: request.url !== "/v1/native",
          diagnosticOutput: process.stderr,
          createSession: (streams) => session(streams, request),
        });
        desktopSessions.add(binding);
        void binding.running.finally(() => desktopSessions.delete(binding));
      } catch {
        connection.on("error", () => undefined);
        connection.close(1008, "Invalid Desktop runtime context");
      }
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  const directory =
    options.directory ??
    path.join(
      options.environment.CODEXHOST_DATA_DIR ?? path.join(homedir(), ".codexhost"),
      "client-hosts",
    );
  const descriptorPath = path.join(
    directory,
    `host-${process.pid}-${options.target.clientEvents.epoch}.json`,
  );
  const temporary = `${descriptorPath}.${randomBytes(8).toString("hex")}.tmp`;
  const descriptor = {
    version: 1 as const,
    ...(options.owner ? { owner: options.owner } : {}),
    ...(options.nativeSession && options.nativeCodexHome
      ? { nativeCodexHome: options.nativeCodexHome }
      : {}),
    pid: process.pid,
    port: (server.address() as AddressInfo).port,
    token,
    startedAt: Date.now(),
    epoch: options.target.clientEvents.epoch,
    ...(followNativeThread || options.peerDelegation || options.nativeSession
      ? {
          capabilities: {
            ...(followNativeThread ? { nativeThreadFollow: 1 as const } : {}),
            ...(options.peerDelegation ? { peerDelegation: 1 as const } : {}),
            ...(options.nativeSession ? { threadReferenceContext: 1 as const } : {}),
          },
        }
      : {}),
  };
  try {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    await writeFile(temporary, JSON.stringify(descriptor), { flag: "wx", mode: 0o600 });
    await rename(temporary, descriptorPath);
  } catch (error) {
    server.closeAllConnections();
    server.close();
    await rm(temporary, { force: true });
    throw error;
  }
  const stopWatchSets = options.watchSets?.onWatchSetChanged((threadId) =>
    options.target.clientEvents.watchSetsChanged(threadId),
  );
  return {
    descriptorPath,
    descriptor,
    close(): Promise<void> {
      return (closing ??= (async () => {
        stopWatchSets?.();
        for (const session of desktopSessions) session.close();
        for (const client of desktop.clients) client.terminate();
        desktop.close();
        const closed = new Promise<void>((resolve) => {
          server.close(() => resolve());
          server.closeAllConnections();
        });
        await rm(descriptorPath, { force: true });
        await Promise.all([closed, ...[...desktopSessions].map((session) => session.running)]);
      })());
    },
  };
}
