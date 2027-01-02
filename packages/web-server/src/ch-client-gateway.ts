import type { IncomingMessage, ServerResponse } from "node:http";
import {
  clientChannelCursorSchema,
  clientChannelResponseSchema,
  clientSnapshotRequestSchema,
  CLIENT_REQUEST_LIMIT_BYTES,
  COMPOSER_SUGGESTION_METHOD,
  AGENT_ROLES_CAPABILITY,
  GROUP_ROOMS_CAPABILITY,
  SCHEDULES_CAPABILITY,
  UI_CARDS_CAPABILITY,
  ARTIFACTS_CAPABILITY,
  ARTIFACTS_OPEN_LOCAL_METHOD,
  GROUP_TURN_NOTIFICATIONS_CAPABILITY,
  HARNESS_ACCOUNTS_CHANGED_CAPABILITY,
  RELATED_THREADS_CHANGED_CAPABILITY,
  EXTENSION_AUTO_STAR_GET_METHOD,
  EXTENSION_AUTO_STAR_SET_METHOD,
  EXTENSION_STAR_BACKFILL_GET_METHOD,
  EXTENSION_STAR_BACKFILL_SET_METHOD,
  GITHUB_STAR_ADD_METHOD,
  GITHUB_STAR_PROMPT_ACTION_METHOD,
  GITHUB_STAR_PROMPT_GET_METHOD,
  HARNESS_AUTH_METHOD,
  HARNESS_ENABLEMENT_GET_METHOD,
  HARNESS_ENABLEMENT_SET_METHOD,
  ACP_REGISTRY_INSTALL_START_METHOD,
  ACP_REGISTRY_INSTALL_STATUS_METHOD,
  ACP_REGISTRY_LIST_METHOD,
  ACP_REGISTRY_UNINSTALL_METHOD,
  CUSTOM_ACP_AGENTS_LIST_METHOD,
  CUSTOM_ACP_AGENTS_REMOVE_METHOD,
  CUSTOM_ACP_AGENTS_UPSERT_METHOD,
  acpRegistryInstallTaskSchema,
  acpRegistryListResultSchema,
  customAcpAgentsListResultSchema,
  type CustomAcpAgentConfig,
  HARNESS_INSTALLATION_METHOD,
  HARNESS_PREFERENCES_PATCH_METHOD,
  CODEX_INSTALLATION_METHOD,
  PROJECTLESS_WORKSPACE_GET_METHOD,
  RELEASE_ANNOUNCEMENT_GET_METHOD,
  harnessEnablementGetResultSchema,
  GITHUB_STAR_STATUS_METHOD,
  THREAD_SECTION_CAPABILITY,
  isHostExtensionManagementMethod,
  PEER_DELEGATION_CHANNEL_METHOD,
  PEER_EXTENSION_NOTIFICATION_METHOD,
  PEER_WATCH_NUDGE_METHOD,
  EXTERNAL_SIDE_CHAT_DELETE_METHOD,
  RELATED_THREADS_HOST_READ_METHOD,
  STORAGE_OPEN_FOLDER_METHOD,
  WATCH_SETS_HOST_LIST_METHOD,
  PRODUCT_TELEMETRY_SET_METHOD,
  PRODUCT_TELEMETRY_SIGNAL_METHOD,
  UPDATE_PREFERENCES_SET_METHOD,
  remotePeerHostIdSchema,
} from "@codexhost/shared-contracts";
import { LOCAL_CREDENTIAL, type RequestAuth } from "./auth.ts";
import type { ChHostClient } from "./ch-host-client.ts";
import { isArtifactsRpcMethod } from "./artifacts/ch-artifacts.ts";
import { parseArtifactExportPath, serveArtifactExport } from "./artifacts/export-http.ts";
import { isUiCardsRpcMethod } from "./ch-ui-cards.ts";
import { compressResponse } from "./compression.ts";
import { remoteGroupRoomIdentity } from "./groups.ts";
import { remoteSessionIdentity } from "./remote-sessions.ts";
import { isLocalConnection, type RequestTrust } from "./request-trust.ts";
import { serveUiCardAsset, UI_CARD_ASSETS_PREFIX } from "./ui-card-assets-http.ts";
import { RpcError } from "./transport.ts";

const READ_ONLY_DEDUPE_METHODS = new Set<string>([
  "codexhost/update/check",
  GITHUB_STAR_PROMPT_GET_METHOD,
  PROJECTLESS_WORKSPACE_GET_METHOD,
  RELEASE_ANNOUNCEMENT_GET_METHOD,
  "codexhost/account/list",
  "codexhost/account/usage/inspect",
  "codexhost/harness/accounts/sources",
  "codexhost/harness/accounts/inspect",
  "codexhost/harness/inspect",
  HARNESS_AUTH_METHOD,
  "codexhost/harness/plugins/list",
  ACP_REGISTRY_LIST_METHOD,
  CUSTOM_ACP_AGENTS_LIST_METHOD,
  HARNESS_INSTALLATION_METHOD,
  CODEX_INSTALLATION_METHOD,
]);

function redactCustomAcpAgentForReadOnly(agent: CustomAcpAgentConfig): CustomAcpAgentConfig {
  const { env: _env, mcpServers, ...rest } = agent;
  if (!mcpServers) return rest;
  return {
    ...rest,
    mcpServers: mcpServers.map((server) => {
      if ("url" in server) {
        const { headers: _headers, ...httpRest } = server;
        return httpRest;
      }
      const { env: _serverEnv, ...stdioRest } = server;
      return stdioRest;
    }),
  };
}

const inFlightChannelRpcs = new WeakMap<object, Map<string, Promise<unknown>>>();

function stableJsonKey(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => stableJsonKey(item)).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, entryValue]) => entryValue !== undefined)
    .sort(([a], [b]) => a.localeCompare(b));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableJsonKey(v)}`).join(",")}}`;
}

function dedupeKeyForChannelRpc(method: string, params: Record<string, unknown>): string | null {
  if (!READ_ONLY_DEDUPE_METHODS.has(method)) return null;
  if (params.refresh === true || params.force === true) return null;
  if (method === "codexhost/harness/inspect" && params.credentialAccess === "retry") return null;
  if (method === HARNESS_AUTH_METHOD && params.action !== "status") return null;
  if (
    (method === HARNESS_INSTALLATION_METHOD || method === CODEX_INSTALLATION_METHOD) &&
    params.action !== "check"
  ) {
    return null;
  }
  return `${method}\0${stableJsonKey(params)}`;
}

function invalidatedDedupePrefixes(method: string, params: Record<string, unknown>): string[] {
  if (method === HARNESS_AUTH_METHOD && params.action !== "status") {
    return [`${HARNESS_AUTH_METHOD}\0`, "codexhost/harness/inspect\0"];
  }
  if (!READ_ONLY_DEDUPE_METHODS.has(method)) return [];
  const isForced =
    params.refresh === true ||
    params.force === true ||
    (method === "codexhost/harness/inspect" && params.credentialAccess === "retry");
  if (!isForced) return [];
  if (
    (method === HARNESS_INSTALLATION_METHOD || method === CODEX_INSTALLATION_METHOD) &&
    params.action !== "check"
  ) {
    return [];
  }
  return [`${method}\0`];
}

function requestWithChannelDedupe(
  targetChannel: NonNullable<ChHostClient["realtime"]>,
  method: string,
  params: Record<string, unknown>,
): Promise<unknown> {
  const invalidatedPrefixes = invalidatedDedupePrefixes(method, params);
  if (invalidatedPrefixes.length > 0) {
    const clearMatchingFlights = (): void => {
      const bucket = inFlightChannelRpcs.get(targetChannel);
      if (!bucket) return;
      for (const entryKey of [...bucket.keys()]) {
        if (invalidatedPrefixes.some((prefix) => entryKey.startsWith(prefix))) {
          bucket.delete(entryKey);
        }
      }
    };
    clearMatchingFlights();
    return targetChannel.request(method, params).finally(clearMatchingFlights);
  }
  const key = dedupeKeyForChannelRpc(method, params);
  if (key === null) return targetChannel.request(method, params);
  let bucket = inFlightChannelRpcs.get(targetChannel);
  if (!bucket) {
    bucket = new Map();
    inFlightChannelRpcs.set(targetChannel, bucket);
  }
  const existing = bucket.get(key);
  if (existing) return existing;
  const flight = targetChannel.request(method, params).finally(() => {
    if (bucket?.get(key) === flight) {
      bucket.delete(key);
    }
  });
  bucket.set(key, flight);
  return flight;
}

export interface ChClientGatewayOptions {
  authenticated?: boolean;
  safeMode?: boolean;
  localOwner?: boolean;
  resolvePeerHost?: (hostId: string) => Pick<ChHostClient, "realtime"> | undefined;
}

export function isLocalOwnerRequest(
  request: IncomingMessage,
  trust: RequestTrust,
  authEnabled: boolean,
  requestAuth: Pick<RequestAuth, "credential" | "local"> | undefined,
): boolean {
  if (trust.isRelay(request)) return false;
  if (!isLocalConnection(request)) return false;
  if (authEnabled) {
    return requestAuth?.local === true && requestAuth.credential === LOCAL_CREDENTIAL;
  }
  return !trust.isExplicitTrustedProxy(request) && !trust.trustLoopback;
}

/** What the auth gate found out about one request. */
interface ClientGate {
  readonly trust: RequestTrust;
  readonly hasAuth: boolean;
  readonly requestAuth: RequestAuth | undefined;
  readonly safeMode: boolean;
}

function clientAccess(request: IncomingMessage, gate: ClientGate) {
  return {
    authenticated: gate.requestAuth !== undefined,
    safeMode: gate.safeMode,
    localOwner: isLocalOwnerRequest(request, gate.trust, gate.hasAuth, gate.requestAuth),
  };
}

/** Suggestions use model quota unasked, so they need a known user and stay off in safe mode. */
function suggestionsAllowed(access: ReturnType<typeof clientAccess>): boolean {
  return (access.authenticated || access.localOwner) && !access.safeMode;
}

/** Whether a request may subscribe to suggestions, and whether its messages may have them generated. */
export function mayUseSuggestions(request: IncomingMessage, gate: ClientGate): boolean {
  return suggestionsAllowed(clientAccess(request, gate));
}

/** Generic App protocol behind the Web server's auth + same-origin gate. Never
 * exposes the private loopback descriptor/token or creates an execution owner. */
export async function serveChClientGateway(
  host: Pick<ChHostClient, "realtime"> | undefined,
  request: IncomingMessage,
  response: ServerResponse,
  {
    authenticated = false,
    safeMode = false,
    localOwner = false,
    resolvePeerHost,
  }: ChClientGatewayOptions = {},
): Promise<void> {
  const reply = async (status: number, value: unknown): Promise<void> => {
    const contentType = "application/json; charset=utf-8";
    const compressed = await compressResponse(
      Buffer.from(JSON.stringify(value)),
      contentType,
      request.headers["accept-encoding"],
    );
    if (response.destroyed || response.writableEnded || response.headersSent) return;
    response
      .writeHead(status, {
        "content-type": contentType,
        "cache-control": "no-store",
        ...compressed.headers,
      })
      .end(compressed.body);
  };
  const channel = host?.realtime;
  if (!channel) {
    await reply(503, {
      error: {
        code: -32090,
        message: "This Host does not provide client channel v1; update CH to enable it",
      },
    });
    return;
  }
  let rpcMethod: string | undefined;
  let rpcParams: Record<string, unknown> | undefined;
  try {
    const url = new URL(request.url ?? "/", "http://localhost");
    const route = url.pathname.slice("/api/ch".length);
    if (request.method === "GET" && route === "/v1/events") {
      const requestedHostId = url.searchParams.get("hostId")?.trim();
      let eventChannel = channel;
      if (requestedHostId && requestedHostId !== "local") {
        const parsedHostId = remotePeerHostIdSchema.safeParse(requestedHostId);
        if (!parsedHostId.success) {
          await reply(400, { error: { code: -32602, message: "Invalid hostId" } });
          return;
        }
        const peerChannel = resolvePeerHost?.(parsedHostId.data)?.realtime;
        if (!peerChannel) {
          await reply(503, {
            error: { code: -32090, message: "Remote peer host is unavailable" },
          });
          return;
        }
        eventChannel = peerChannel;
      }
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
      const consumerId = url.searchParams.get("consumerId")?.trim() || undefined;
      const stop = eventChannel.subscribe((event) => {
        if (event.type === "connection") {
          if (!event.online && !response.writableEnded && !response.destroyed) {
            if (!response.headersSent)
              response
                .writeHead(503, {
                  "content-type": "application/json; charset=utf-8",
                  "cache-control": "no-store",
                })
                .end(JSON.stringify({ error: { code: -32090, message: "CH is reconnecting" } }));
            else response.end();
          }
          return;
        }
        if (response.destroyed || response.writableEnded) return;
        if (!response.headersSent)
          response.writeHead(200, {
            "content-type": "application/x-ndjson",
            "cache-control": "no-store",
          });
        if (response.writableLength > 256 * 1024) {
          response.destroy();
          return;
        }
        // Legacy clients still need to advance the cursor for hidden capability-gated events.
        const hidden =
          (event.type === "sections-changed" && !supportsSections) ||
          (event.type === "groups-changed" && !supportsGroups) ||
          (event.type === "schedules-changed" && !supportsSchedules) ||
          (event.type === "ui-cards-changed" && !supportsUiCards) ||
          (event.type === "artifacts-changed" && !supportsArtifacts) ||
          (event.type === "roles-changed" && !supportsRoles) ||
          (event.type === "group-turn-notification" && !supportsGroupTurnNotifications) ||
          (event.type === "harness-accounts-changed" && !supportsHarnessAccountsChanged) ||
          event.type === "watch-sets-changed" ||
          (event.type === "related-threads-changed" && !supportsRelatedThreadsChanged);
        const frame = !hidden
          ? event
          : event.type === "related-threads-changed" || event.type === "watch-sets-changed"
            ? { type: "projects-changed", cursor: event.cursor }
            : { type: "hello", version: 1, cursor: event.cursor, reset: true };
        response.write(JSON.stringify(frame) + "\n");
      }, after);
      const heartbeat = setInterval(() => {
        if (response.headersSent && !response.writableEnded) response.write("\n");
      }, 15_000);
      heartbeat.unref();
      response.on("close", () => {
        clearInterval(heartbeat);
        stop();
        if (consumerId !== undefined) {
          void eventChannel
            .request(COMPOSER_SUGGESTION_METHOD, { consumerId, action: "release" })
            .catch(() => undefined);
        }
      });
      return;
    }
    if (request.method !== "POST") {
      await reply(404, { error: { code: -32601, message: "Not found" } });
      return;
    }
    let size = 0;
    const chunks: Buffer[] = [];
    for await (const chunk of request) {
      const part = Buffer.from(chunk as Uint8Array);
      size += part.length;
      if (size > CLIENT_REQUEST_LIMIT_BYTES) throw new Error("Client request is too large");
      chunks.push(part);
    }
    const value: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (!value || typeof value !== "object" || Array.isArray(value))
      throw new Error("Expected a request object");
    const input = value as Record<string, unknown>;
    if (route === "/v1/rpc" && input.method === WATCH_SETS_HOST_LIST_METHOD) {
      await reply(403, {
        error: { code: -32601, message: "Watch set listing is internal to the Web server" },
      });
      return;
    }
    if (route === "/v1/snapshot" && typeof input.threadId === "string") {
      const {
        threadId,
        nativeFirstHistory: _localOnly,
        ...options
      } = clientSnapshotRequestSchema.parse(input);
      await reply(200, { result: await channel.snapshot(threadId, options) });
    } else if (route === "/v1/respond")
      await reply(200, { result: await channel.respond(clientChannelResponseSchema.parse(input)) });
    else if (
      route === "/v1/rpc" &&
      typeof input.method === "string" &&
      input.params &&
      typeof input.params === "object" &&
      !Array.isArray(input.params)
    ) {
      rpcMethod = input.method;
      rpcParams = input.params as Record<string, unknown>;
      // The Host keeps the switch that a message stated last, so a refused one must be off, not absent.
      if (
        rpcParams.composerSuggestions !== undefined &&
        !suggestionsAllowed({ authenticated, localOwner, safeMode })
      )
        rpcParams.composerSuggestions = false;
      if (input.method === PEER_DELEGATION_CHANNEL_METHOD) {
        await reply(403, {
          error: {
            code: -32601,
            message: "Peer delegation must use /api/peer/v1/delegation",
          },
        });
        return;
      }
      if (
        input.method === RELATED_THREADS_HOST_READ_METHOD ||
        input.method === EXTERNAL_SIDE_CHAT_DELETE_METHOD
      ) {
        await reply(403, {
          error: {
            code: -32601,
            message: "Related Thread Host method is internal to the Web server",
          },
        });
        return;
      }
      if (
        input.method === PEER_WATCH_NUDGE_METHOD ||
        input.method === PEER_EXTENSION_NOTIFICATION_METHOD
      ) {
        await reply(403, {
          error: {
            code: -32601,
            message: "Peer notification forwarding is internal to the Web server",
          },
        });
        return;
      }
      if (
        (input.method === GITHUB_STAR_STATUS_METHOD || input.method === GITHUB_STAR_ADD_METHOD) &&
        !localOwner
      ) {
        // A remote Web client cannot use the local Host owner's GitHub credentials.
        await reply(200, { result: { ghAvailable: false, starred: false } });
        return;
      }
      if (
        (input.method === GITHUB_STAR_PROMPT_GET_METHOD ||
          input.method === GITHUB_STAR_PROMPT_ACTION_METHOD) &&
        !localOwner
      ) {
        await reply(200, { result: { ghAvailable: false, starred: false, showCard: false } });
        return;
      }
      if (
        (input.method === EXTENSION_AUTO_STAR_GET_METHOD ||
          input.method === EXTENSION_AUTO_STAR_SET_METHOD) &&
        !localOwner
      ) {
        await reply(200, { result: { ghAvailable: false, enabled: null } });
        return;
      }
      if (input.method === EXTENSION_STAR_BACKFILL_GET_METHOD && !localOwner) {
        await reply(200, { result: { show: false, count: 0 } });
        return;
      }
      if (input.method === EXTENSION_STAR_BACKFILL_SET_METHOD && !localOwner) {
        await reply(200, { result: { status: "failed", starred: 0 } });
        return;
      }
      if (input.method === STORAGE_OPEN_FOLDER_METHOD && !localOwner) {
        await reply(403, {
          error: {
            code: -32003,
            message: "Opening local folders is restricted to local clients",
          },
        });
        return;
      }
      if (input.method === PRODUCT_TELEMETRY_SIGNAL_METHOD) {
        await reply(403, {
          error: {
            code: -32601,
            message: "Telemetry signal ingestion is internal to the Web server",
          },
        });
        return;
      }
      if (!authenticated && input.method === PRODUCT_TELEMETRY_SET_METHOD) {
        await reply(403, {
          error: {
            code: -32000,
            message: "Authentication must be enabled to change telemetry settings.",
          },
        });
        return;
      }
      const mutatesUpdateBackgroundStaging =
        input.method === UPDATE_PREFERENCES_SET_METHOD ||
        (input.method === HARNESS_PREFERENCES_PATCH_METHOD &&
          Array.isArray(rpcParams.operations) &&
          rpcParams.operations.some(
            (operation) =>
              typeof operation === "object" &&
              operation !== null &&
              (operation as { kind?: unknown }).kind === "updateBackgroundStaging",
          ));
      if (mutatesUpdateBackgroundStaging && (!authenticated || safeMode)) {
        await reply(403, {
          error: {
            code: -32000,
            message: safeMode
              ? "Update preferences are read-only in safe mode."
              : "Authentication must be enabled to change update preferences.",
          },
        });
        return;
      }
      if (input.method === HARNESS_ENABLEMENT_SET_METHOD && (!authenticated || safeMode)) {
        await reply(403, {
          error: {
            code: -32000,
            message: safeMode
              ? "Harness enablement is read-only in safe mode."
              : "Authentication must be enabled to change Harness enablement.",
          },
        });
        return;
      }
      if (
        (input.method === ACP_REGISTRY_INSTALL_START_METHOD ||
          input.method === ACP_REGISTRY_UNINSTALL_METHOD ||
          input.method === CUSTOM_ACP_AGENTS_UPSERT_METHOD ||
          input.method === CUSTOM_ACP_AGENTS_REMOVE_METHOD) &&
        (!authenticated || safeMode)
      ) {
        await reply(403, {
          error: {
            code: -32000,
            message: safeMode
              ? "ACP agent management is read-only in safe mode."
              : "Authentication must be enabled to manage ACP agents.",
          },
        });
        return;
      }
      if (
        input.method === ACP_REGISTRY_LIST_METHOD &&
        (input.params as Record<string, unknown>).refresh === true &&
        (!authenticated || safeMode)
      ) {
        await reply(403, {
          error: {
            code: -32000,
            message: safeMode
              ? "ACP Registry refresh is disabled in safe mode."
              : "Authentication must be enabled to refresh the ACP Registry.",
          },
        });
        return;
      }
      if (
        input.method === COMPOSER_SUGGESTION_METHOD &&
        !suggestionsAllowed({ authenticated, localOwner, safeMode })
      ) {
        await reply(403, {
          error: {
            code: -32000,
            message: safeMode
              ? "Composer suggestions are unavailable in safe mode."
              : "Composer suggestions require authentication.",
          },
        });
        return;
      }
      if ((!authenticated || safeMode) && isHostExtensionManagementMethod(input.method)) {
        await reply(403, {
          error: {
            code: -32000,
            message: safeMode
              ? "Extension management is unavailable in safe mode."
              : "Authentication must be enabled to manage extensions.",
          },
        });
        return;
      }
      if (isUiCardsRpcMethod(input.method) || isArtifactsRpcMethod(input.method)) {
        if (input.method === ARTIFACTS_OPEN_LOCAL_METHOD && !localOwner) {
          await reply(403, {
            error: {
              code: -32003,
              message: "Opening local artifact files is restricted to local clients",
            },
          });
          return;
        }
        const rawParams = input.params as Record<string, unknown>;
        const { hostId: paramHostId, ...outgoingParams } = rawParams;
        const explicitHostId =
          typeof input.hostId === "string"
            ? input.hostId.trim()
            : typeof paramHostId === "string"
              ? paramHostId.trim()
              : (url.searchParams.get("hostId")?.trim() ?? "");
        const remoteThread =
          typeof outgoingParams.threadId === "string"
            ? remoteSessionIdentity(outgoingParams.threadId)
            : undefined;
        const remoteOriginThread =
          typeof outgoingParams.originThreadId === "string"
            ? remoteSessionIdentity(outgoingParams.originThreadId)
            : undefined;
        const remoteRoom =
          typeof outgoingParams.roomId === "string"
            ? remoteGroupRoomIdentity(outgoingParams.roomId)
            : undefined;
        const remoteOriginRoom =
          typeof outgoingParams.originRoomId === "string"
            ? remoteGroupRoomIdentity(outgoingParams.originRoomId)
            : undefined;
        const inferredHostIds = new Set(
          [
            remoteThread?.hostId,
            remoteOriginThread?.hostId,
            remoteRoom?.hostId,
            remoteOriginRoom?.hostId,
          ].filter((id): id is string => id !== undefined),
        );
        if (inferredHostIds.size > 1) {
          await reply(400, {
            error: {
              code: -32602,
              message: "Mismatched remote host identities in request",
            },
          });
          return;
        }
        const inferredHostId = [...inferredHostIds][0];
        let targetHostId: string | undefined;
        if (explicitHostId && explicitHostId !== "local") {
          const parsedHostId = remotePeerHostIdSchema.safeParse(explicitHostId);
          if (!parsedHostId.success) {
            await reply(400, { error: { code: -32602, message: "Invalid hostId" } });
            return;
          }
          if (inferredHostId && inferredHostId !== parsedHostId.data) {
            await reply(400, {
              error: {
                code: -32602,
                message: "Target scope hostId does not match requested hostId",
              },
            });
            return;
          }
          targetHostId = parsedHostId.data;
        } else {
          targetHostId = inferredHostId;
        }
        if (remoteThread) outgoingParams.threadId = remoteThread.threadId;
        if (remoteOriginThread) outgoingParams.originThreadId = remoteOriginThread.threadId;
        if (remoteRoom) outgoingParams.roomId = remoteRoom.roomId;
        if (remoteOriginRoom) outgoingParams.originRoomId = remoteOriginRoom.roomId;
        if (
          input.method === ARTIFACTS_OPEN_LOCAL_METHOD &&
          (targetHostId !== undefined || (explicitHostId.length > 0 && explicitHostId !== "local"))
        ) {
          await reply(403, {
            error: {
              code: -32003,
              message: "Opening local artifact files is only available on the local host",
            },
          });
          return;
        }
        let targetChannel = channel;
        if (targetHostId !== undefined) {
          const peerChannel = resolvePeerHost?.(targetHostId)?.realtime;
          if (!peerChannel) {
            await reply(503, {
              error: { code: -32090, message: "Remote peer host is unavailable" },
            });
            return;
          }
          targetChannel = peerChannel;
        }
        const result = await targetChannel.request(input.method, outgoingParams);
        await reply(200, { result });
        return;
      }
      const result = await requestWithChannelDedupe(
        channel,
        input.method,
        input.params as Record<string, unknown>,
      );
      if (input.method === HARNESS_ENABLEMENT_GET_METHOD) {
        const inventory = harnessEnablementGetResultSchema.parse(result);
        await reply(200, {
          result: { ...inventory, writable: inventory.writable && authenticated && !safeMode },
        });
        return;
      }
      if (input.method === ACP_REGISTRY_LIST_METHOD) {
        const catalog = acpRegistryListResultSchema.parse(result);
        await reply(200, {
          result: { ...catalog, writable: catalog.writable && authenticated && !safeMode },
        });
        return;
      }
      if (input.method === ACP_REGISTRY_INSTALL_STATUS_METHOD) {
        const task = acpRegistryInstallTaskSchema.parse(result);
        if ((!authenticated || safeMode) && task.status === "succeeded") {
          await reply(200, {
            result: {
              ...task,
              result: {
                ...task.result,
                agent: redactCustomAcpAgentForReadOnly(task.result.agent),
              },
            },
          });
          return;
        }
        await reply(200, { result: task });
        return;
      }
      if (input.method === CUSTOM_ACP_AGENTS_LIST_METHOD) {
        const customAgents = customAcpAgentsListResultSchema.parse(result);
        const allowSecrets = authenticated && !safeMode;
        await reply(200, {
          result: {
            ...customAgents,
            writable: customAgents.writable && allowSecrets,
            agents: allowSecrets
              ? customAgents.agents
              : customAgents.agents.map(redactCustomAcpAgentForReadOnly),
          },
        });
        return;
      }
      await reply(200, { result });
    } else await reply(404, { error: { code: -32601, message: "Not found" } });
  } catch (error) {
    if (response.headersSent) {
      response.destroy();
      return;
    }
    const code =
      error instanceof RpcError && "hostCode" in error.details
        ? error.details.hostCode
        : error instanceof Error && "code" in error
          ? error.code
          : undefined;
    const data =
      error instanceof RpcError && "hostData" in error.details ? error.details.hostData : undefined;
    const isSilentInstallationCheckMiss =
      rpcMethod === HARNESS_INSTALLATION_METHOD &&
      rpcParams?.action === "check" &&
      (code === -32077 || code === -32078);
    await reply(isSilentInstallationCheckMiss ? 200 : 400, {
      error: {
        code: typeof code === "number" ? code : -32603,
        message: error instanceof Error ? error.message : "Client operation failed",
        ...(data !== undefined ? { data } : {}),
      },
    });
  }
}

/** Dispatch `/api/ch/v1/*` gateway calls and `/api/ui-cards/assets/*` proxy requests. */
export async function tryServeChGatewayOrUiCardAsset(
  pathname: string,
  chHost: ChHostClient,
  request: IncomingMessage,
  response: ServerResponse,
  options: ClientGate & {
    readonly resolvePeerHost?: (hostId: string) => ChHostClient | undefined;
  },
): Promise<boolean> {
  if (pathname.startsWith("/api/ch/v1/")) {
    if (!options.trust.sameOrigin(request)) {
      response
        .writeHead(403, { "content-type": "text/plain" })
        .end("cross-origin request rejected");
      return true;
    }
    await serveChClientGateway(chHost, request, response, {
      ...clientAccess(request, options),
      ...(options.resolvePeerHost ? { resolvePeerHost: options.resolvePeerHost } : {}),
    });
    return true;
  }
  if (pathname.startsWith(UI_CARD_ASSETS_PREFIX)) {
    await serveUiCardAsset(chHost, request, response, {
      ...(options.resolvePeerHost ? { resolvePeerHost: options.resolvePeerHost } : {}),
    });
    return true;
  }
  if (parseArtifactExportPath(pathname) !== undefined) {
    await serveArtifactExport(chHost, request, response, {
      ...(options.resolvePeerHost ? { resolvePeerHost: options.resolvePeerHost } : {}),
    });
    return true;
  }
  return false;
}
