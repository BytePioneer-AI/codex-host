import {
  PEER_COMPUTER_CONTROL_ROUTE,
  routePeerComputerControlRequest,
} from "./peer-computer-cli.js";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { sessionsRecycleParamsSchema } from "@codexhost/shared-contracts";

import {
  attachCallerAuthContext,
  DelegationControlError,
  type DelegationCallerAuthContext,
  type DelegationControlApi,
  type DelegationStartInput,
  type DelegationWatchApi,
  type HarnessInspectInput,
  type HarnessListInput,
  type ThreadAnswerInput,
  type ThreadCancelInput,
  type ThreadRenameInput,
  type ThreadListInput,
  type ThreadMailInput,
  type ThreadSendInput,
  type ThreadReadInput,
  type ThreadWaitInput,
  type ThreadUnwatchInput,
  type ThreadWatchAllInput,
  type WatchSetLookup,
  type ThreadWatchInput,
} from "./delegation-types.js";
import { verifyDelegationBearerToken } from "./bearer-token.js";
import type { HostInventory } from "./host-inventory.js";
import { validateThreadExportInput, type ThreadExportInput } from "./delegation-thread-export.js";
import {
  GROUP_CLI_CREATE,
  GROUP_CLI_DELETE,
  GROUP_CLI_LIST,
  GROUP_CLI_MEMBER_ADD,
  GROUP_CLI_MEMBER_REBIND,
  GROUP_CLI_MEMBER_REMOVE,
  GROUP_CLI_MEMBER_RESET,
  GROUP_CLI_MEMORY_READ,
  GROUP_CLI_MEMORY_UPDATE,
  GROUP_CLI_POST,
  GROUP_CLI_READ,
  GROUP_CLI_RESET,
  routeGroupCliRequest,
} from "./group-cli.js";
import {
  SCHEDULE_CLI_CREATE,
  SCHEDULE_CLI_DELETE,
  SCHEDULE_CLI_GET,
  SCHEDULE_CLI_LIST,
  SCHEDULE_CLI_PAUSE,
  SCHEDULE_CLI_RESET_BINDING,
  SCHEDULE_CLI_RESUME,
  SCHEDULE_CLI_RUN,
  SCHEDULE_CLI_RUNS,
  SCHEDULE_CLI_UPDATE,
  routeScheduleCliRequest,
} from "./schedule-cli.js";
import {
  SIDEBAR_BROWSER_CONTROL_ROUTE,
  SidebarBrowserBridgeClientError,
  routeSidebarBrowserControlRequest,
} from "./sidebar-browser-bridge-client.js";
import {
  isArtifactsControlPostRoute,
  routeArtifactsPostRequest,
} from "./artifacts/control-routes.js";
import {
  isUiCardsControlPostRoute,
  parseUiCardsGetRoute,
  routeUiCardsGetRequest,
  routeUiCardsPostRequest,
} from "./ui-cards-control-routes.js";
import { readThreadResultFile } from "./thread-result-file.js";
import { validateReadOptions } from "./delegation-snapshot.js";
import { startWithDelegationWorktree } from "./delegation-worktree.js";
import { clientOrigin } from "./external-client-origin.js";
import {
  isRemoteHostId,
  isRemotePeerHostId,
  parseThreadReferenceInput,
} from "./remote-peer-delegation.js";

const MAX_REQUEST_BYTES = 2 * 1024 * 1024;

export function errorBody(error: unknown): {
  error: { code: string; message: string; details?: unknown };
} {
  if (error instanceof DelegationControlError || error instanceof SidebarBrowserBridgeClientError) {
    return {
      error: {
        code: error.code,
        message: error.message,
        ...(error.details ? { details: error.details } : {}),
      },
    };
  }
  return {
    error: {
      code: "INTERNAL_ERROR",
      message: error instanceof Error ? error.message : String(error),
    },
  };
}

export function writeJson(response: ServerResponse, status: number, value: unknown): void {
  response.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  response.end(`${JSON.stringify(value)}\n`);
}

export async function jsonBody(
  request: IncomingMessage,
  maximumBytes = MAX_REQUEST_BYTES,
): Promise<Record<string, unknown>> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > maximumBytes)
      throw new DelegationControlError("INVALID_ARGUMENT", "Request body is too large");
    chunks.push(buffer);
  }
  try {
    const value: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error();
    return value as Record<string, unknown>;
  } catch {
    throw new DelegationControlError("INVALID_ARGUMENT", "Request body must be a JSON object");
  }
}

export interface DelegationControlServer {
  endpoint: string;
  close(): Promise<void>;
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
    server.closeAllConnections();
  });
}

function watchApi(api: DelegationWatchApi | undefined): DelegationWatchApi {
  if (!api)
    throw new DelegationControlError("INVALID_ARGUMENT", "This Runtime does not support watches");
  return api;
}

/** The Turn already started, so a watch failure is reported beside it, not thrown. */
function watchStartedTurn(watches: DelegationWatchApi, input: ThreadWatchInput) {
  return watches.watch(input).catch((error: unknown) => ({
    state: "notRegistered" as const,
    reason: error instanceof Error ? error.message : String(error),
  }));
}

function attachCallerAuth<T extends object>(value: T, callerAuth?: DelegationCallerAuthContext): T {
  return attachCallerAuthContext(value, callerAuth);
}

function normalizeOptionalHostId(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !value.trim()) {
    throw new DelegationControlError("INVALID_ARGUMENT", "hostId must be a non-empty string");
  }
  return value;
}

function normalizeThreadTargetBody(body: Record<string, unknown>): Record<string, unknown> {
  const { threadId, hostId } = parseThreadReferenceInput(body.threadId, body.hostId);
  const next: Record<string, unknown> = { ...body, threadId };
  if (hostId !== undefined) next.hostId = hostId;
  else delete next.hostId;
  return next;
}

function normalizeLocalNotifyTarget(value: string): string {
  if (value.startsWith("thread://")) {
    const parsed = parseThreadReferenceInput(value);
    if (isRemoteHostId(parsed.hostId)) {
      throw new DelegationControlError(
        "UNSUPPORTED",
        "Cross-host notify target is not supported; notify target must be a local Thread or local client",
      );
    }
    return parsed.threadId;
  }
  return value;
}

function resolveRemoteStartNotifyThreadId(
  start: Record<string, unknown>,
  callerAuth?: DelegationCallerAuthContext,
): string {
  if (typeof start.parentThreadId === "string" && start.parentThreadId.trim()) {
    return start.parentThreadId;
  }
  if (callerAuth?.kind === "external-client") {
    return clientOrigin(callerAuth.client);
  }
  if (callerAuth?.kind === "agent" && callerAuth.boundThreadId) {
    return callerAuth.boundThreadId;
  }
  if (typeof start.callerThreadId === "string" && start.callerThreadId.trim()) {
    return start.callerThreadId;
  }
  return "";
}

/** `delegate start --watch`: the Host-resolved parent (or local caller for remote starts) is the notified Thread. */
async function startWithWatch(
  api: DelegationControlApi,
  watches: DelegationWatchApi | undefined,
  body: Record<string, unknown>,
  callerAuth?: DelegationCallerAuthContext,
): Promise<unknown> {
  const { watchTimeoutMs, ...start } = body;
  const result = await api.start(
    attachCallerAuth(start, callerAuth) as unknown as DelegationStartInput,
  );
  if (!watches) {
    return {
      ...result,
      watch: { state: "notRegistered" as const, reason: "This Runtime does not support watches" },
    };
  }
  const remoteHostId = isRemoteHostId(result.hostId) ? result.hostId : undefined;
  const notifyThreadId = remoteHostId
    ? resolveRemoteStartNotifyThreadId(start, callerAuth)
    : (result.parentThreadId ?? "");
  const remoteCallerThreadId =
    typeof start.callerThreadId === "string" && start.callerThreadId
      ? start.callerThreadId
      : typeof start.parentThreadId === "string" && start.parentThreadId
        ? start.parentThreadId
        : undefined;
  const watchInput: ThreadWatchInput = {
    ...(remoteHostId ? { hostId: remoteHostId } : {}),
    ...(remoteHostId && remoteCallerThreadId ? { callerThreadId: remoteCallerThreadId } : {}),
    threadId: result.threadId,
    notifyThreadId,
    timeoutMs: watchTimeoutMs as number,
  };
  const watch = await watchStartedTurn(watches, attachCallerAuth(watchInput, callerAuth));
  return { ...result, watch };
}

/** Send first; optional notification targets the calling Thread resolved by the CLI/listener. */
async function sendWithWatch(
  api: DelegationControlApi,
  watches: DelegationWatchApi,
  body: Record<string, unknown>,
  callerAuth?: DelegationCallerAuthContext,
): Promise<unknown> {
  const { watchTimeoutMs, notifyThreadId, ...send } = body;
  const result = await api.send(attachCallerAuth(send, callerAuth) as unknown as ThreadSendInput);
  const remoteHostId = isRemoteHostId(result.hostId) ? result.hostId : undefined;
  const watchInput: ThreadWatchInput = {
    ...(remoteHostId ? { hostId: remoteHostId } : {}),
    ...(remoteHostId && typeof send.callerThreadId === "string"
      ? { callerThreadId: send.callerThreadId }
      : {}),
    threadId: result.threadId,
    notifyThreadId: (notifyThreadId ?? "") as string,
    timeoutMs: watchTimeoutMs as number,
  };
  const watch = await watchStartedTurn(watches, attachCallerAuth(watchInput, callerAuth));
  return { ...result, watch };
}

/**
 * `thread send --mailbox` is local, like watches: only this route names its watch, from the
 * notified Thread already resolved for the caller, so no other entry can choose a target.
 */
function sendToMailbox(
  watches: DelegationWatchApi | undefined,
  body: Record<string, unknown>,
  callerAuth?: DelegationCallerAuthContext,
): Promise<unknown> {
  if (body.steer !== undefined || body.interrupt !== undefined)
    throw new DelegationControlError(
      "INVALID_ARGUMENT",
      "mailbox cannot be combined with steer or interrupt",
    );
  if (isRemoteHostId(body.hostId as string | undefined))
    throw new DelegationControlError("UNSUPPORTED", "Cross-host mailbox is not supported yet");
  const { threadId, message, callerThreadId, watchTimeoutMs, notifyThreadId } = body;
  const input = {
    threadId,
    message,
    ...(callerThreadId !== undefined ? { callerThreadId } : {}),
    ...(watchTimeoutMs !== undefined
      ? { watch: { notifyThreadId: notifyThreadId ?? "", timeoutMs: watchTimeoutMs } }
      : {}),
  };
  return watchApi(watches).mail(attachCallerAuth(input, callerAuth) as unknown as ThreadMailInput);
}

/** The delegation routes shared by the Host control server and the external client listener. */
export async function routeDelegationRequest(
  handlers: {
    api: DelegationControlApi;
    watchApi?: DelegationWatchApi;
    inventory?: HostInventory;
    environment?: NodeJS.ProcessEnv;
  },
  route: string | undefined,
  body: Record<string, unknown>,
  callerAuth?: DelegationCallerAuthContext,
  signal?: AbortSignal,
): Promise<unknown> {
  switch (route) {
    case PEER_COMPUTER_CONTROL_ROUTE:
      return routePeerComputerControlRequest(body, handlers.environment, signal);
    case SIDEBAR_BROWSER_CONTROL_ROUTE:
      return routeSidebarBrowserControlRequest({
        api: handlers.api.sidebarBrowser,
        body,
        callerAuth,
        environment: handlers.environment,
        signal,
      });
    case GROUP_CLI_LIST:
    case GROUP_CLI_CREATE:
    case GROUP_CLI_DELETE:
    case GROUP_CLI_READ:
    case GROUP_CLI_POST:
    case GROUP_CLI_MEMBER_ADD:
    case GROUP_CLI_MEMBER_REMOVE:
    case GROUP_CLI_MEMBER_REBIND:
    case GROUP_CLI_MEMBER_RESET:
    case GROUP_CLI_RESET:
    case GROUP_CLI_MEMORY_READ:
    case GROUP_CLI_MEMORY_UPDATE:
      return routeGroupCliRequest(handlers.api.groups, route, body, callerAuth);
    case SCHEDULE_CLI_LIST:
    case SCHEDULE_CLI_GET:
    case SCHEDULE_CLI_RUNS:
    case SCHEDULE_CLI_CREATE:
    case SCHEDULE_CLI_UPDATE:
    case SCHEDULE_CLI_PAUSE:
    case SCHEDULE_CLI_RESUME:
    case SCHEDULE_CLI_DELETE:
    case SCHEDULE_CLI_RUN:
    case SCHEDULE_CLI_RESET_BINDING:
      return routeScheduleCliRequest(handlers.api.schedules, route, body, callerAuth);
    case "/v1/host/list":
      return handlers.api.listHosts ? handlers.api.listHosts() : { hosts: [] };
    case "/v1/host/info":
    case "/v1/project/list":
      if (!handlers.inventory)
        throw new DelegationControlError("UNSUPPORTED", "Host inventory is unavailable");
      return route === "/v1/host/info"
        ? handlers.inventory.info(body)
        : handlers.inventory.projects(body);
    case "/v1/thread/file": {
      const normalized = normalizeThreadTargetBody(body);
      if (isRemoteHostId(normalized.hostId as string | undefined)) {
        throw new DelegationControlError(
          "UNSUPPORTED",
          "Cross-host result file reading is not supported",
        );
      }
      return readThreadResultFile(handlers.api, normalized);
    }
    case "/v1/harness/list": {
      normalizeOptionalHostId(body.hostId);
      return handlers.api.listHarnesses(attachCallerAuth(body, callerAuth) as HarnessListInput);
    }
    case "/v1/harness/inspect": {
      normalizeOptionalHostId(body.hostId);
      return handlers.api.inspect(
        attachCallerAuth(body, callerAuth) as unknown as HarnessInspectInput,
      );
    }
    case "/v1/harness/recycle": {
      const hostId = normalizeOptionalHostId(body.hostId);
      const params = sessionsRecycleParamsSchema.safeParse(body);
      if (!params.success) {
        throw new DelegationControlError(
          "INVALID_ARGUMENT",
          "harnessId or refreshAccount is invalid",
        );
      }
      if (!handlers.api.recycleHarness) {
        throw new DelegationControlError(
          "UNSUPPORTED",
          "This Host Runtime does not support recycling idle Sessions",
        );
      }
      const { harnessId, refreshAccount } = params.data;
      return handlers.api.recycleHarness({
        ...(harnessId !== undefined ? { harnessId } : {}),
        ...(refreshAccount !== undefined ? { refreshAccount } : {}),
        ...(hostId ? { hostId } : {}),
      });
    }
    case "/v1/harness/accounts": {
      const hostId = normalizeOptionalHostId(body.hostId);
      if (
        (body.harnessId !== undefined && (typeof body.harnessId !== "string" || !body.harnessId)) ||
        (body.refresh !== undefined && typeof body.refresh !== "boolean")
      ) {
        throw new DelegationControlError("INVALID_ARGUMENT", "harnessId or refresh is invalid");
      }
      if (!handlers.api.listHarnessAccounts) {
        throw new DelegationControlError(
          "UNSUPPORTED",
          "This Host Runtime does not support listing Harness Accounts",
        );
      }
      return handlers.api.listHarnessAccounts({
        ...(typeof body.harnessId === "string" ? { harnessId: body.harnessId } : {}),
        ...(typeof body.refresh === "boolean" ? { refresh: body.refresh } : {}),
        ...(hostId ? { hostId } : {}),
      });
    }
    case "/v1/delegate/start": {
      const hostId = normalizeOptionalHostId(body.hostId);
      if (isRemoteHostId(hostId)) {
        if (body.watchTimeoutMs !== undefined && !isRemotePeerHostId(hostId)) {
          throw new DelegationControlError(
            "UNSUPPORTED",
            "Cross-host thread watch is only supported for paired remote-peer:<id> Hosts",
          );
        }
        return body.watchTimeoutMs === undefined
          ? handlers.api.start(
              attachCallerAuth(body, callerAuth) as unknown as DelegationStartInput,
            )
          : startWithWatch(handlers.api, handlers.watchApi, body, callerAuth);
      }
      const dispatch = (input: Record<string, unknown>) =>
        input.watchTimeoutMs === undefined
          ? handlers.api.start(
              attachCallerAuth(input, callerAuth) as unknown as DelegationStartInput,
            )
          : startWithWatch(handlers.api, handlers.watchApi, input, callerAuth);
      // The Host must resolve a Role before it can create the worktree.
      if (body.roleSlug !== undefined) return dispatch(body);
      const { worktree, base, ...start } = body;
      return startWithDelegationWorktree(
        {
          cwd: start.cwd as string | undefined,
          branch: worktree as string | undefined,
          base: base as string | undefined,
          environment: handlers.environment,
        },
        (cwd) => dispatch({ ...start, ...(cwd !== undefined ? { cwd } : {}) }),
      );
    }
    case "/v1/thread/send": {
      const normalized = normalizeThreadTargetBody(body);
      if (
        isRemoteHostId(normalized.hostId as string | undefined) &&
        !isRemotePeerHostId(normalized.hostId as string | undefined) &&
        normalized.watchTimeoutMs !== undefined
      ) {
        throw new DelegationControlError(
          "UNSUPPORTED",
          "Cross-host thread watch is only supported for paired remote-peer:<id> Hosts",
        );
      }
      if (normalized.mailbox !== undefined && typeof normalized.mailbox !== "boolean")
        throw new DelegationControlError("INVALID_ARGUMENT", "mailbox must be a boolean");
      if (normalized.mailbox === true)
        return sendToMailbox(handlers.watchApi, normalized, callerAuth);
      return normalized.watchTimeoutMs === undefined
        ? handlers.api.send(attachCallerAuth(normalized, callerAuth) as unknown as ThreadSendInput)
        : sendWithWatch(handlers.api, watchApi(handlers.watchApi), normalized, callerAuth);
    }
    case "/v1/thread/cancel": {
      const normalized = normalizeThreadTargetBody(body);
      return handlers.api.cancel(
        attachCallerAuth(normalized, callerAuth) as unknown as ThreadCancelInput,
      );
    }
    case "/v1/thread/rename": {
      const normalized = normalizeThreadTargetBody(body);
      if (isRemoteHostId(normalized.hostId as string | undefined)) {
        throw new DelegationControlError(
          "UNSUPPORTED",
          "Cross-host thread renaming is not supported",
        );
      }
      if (typeof normalized.title !== "string" || !normalized.title.trim()) {
        throw new DelegationControlError("INVALID_ARGUMENT", "title must be a non-empty string");
      }
      if (!handlers.api.rename) {
        throw new DelegationControlError("UNSUPPORTED", "Thread renaming is unavailable");
      }
      const input: ThreadRenameInput = {
        threadId: normalized.threadId as string,
        title: normalized.title.trim(),
      };
      return handlers.api.rename(input);
    }
    case "/v1/thread/export": {
      const normalized = normalizeThreadTargetBody(body);
      if (isRemotePeerHostId(normalized.hostId as string | undefined)) {
        throw new DelegationControlError(
          "UNSUPPORTED",
          "Cross-host thread export is not supported",
        );
      }
      const input = normalized as unknown as ThreadExportInput;
      validateThreadExportInput(input);
      if (!handlers.api.exportThread)
        throw new DelegationControlError("UNSUPPORTED", "Thread export is unavailable");
      return handlers.api.exportThread(input);
    }
    case "/v1/thread/read":
    case "/v1/thread/wait": {
      const allowed = new Set([
        "threadId",
        "view",
        "from",
        "to",
        "hostId",
        "callerThreadId",
        ...(route === "/v1/thread/wait" ? ["timeoutMs"] : []),
      ]);
      for (const key of Object.keys(body)) {
        if (!allowed.has(key))
          throw new DelegationControlError("INVALID_ARGUMENT", `Unknown read option: ${key}`);
      }
      const normalized = normalizeThreadTargetBody(body);
      validateReadOptions(normalized as unknown as ThreadReadInput);
      return route === "/v1/thread/read"
        ? handlers.api.read(attachCallerAuth(normalized, callerAuth) as unknown as ThreadReadInput)
        : handlers.api.wait(attachCallerAuth(normalized, callerAuth) as unknown as ThreadWaitInput);
    }
    case "/v1/thread/answer": {
      const normalized = normalizeThreadTargetBody(body);
      return handlers.api.answer(
        attachCallerAuth(normalized, callerAuth) as unknown as ThreadAnswerInput,
      );
    }
    case "/v1/thread/watch-all": {
      if (!handlers.watchApi?.watchAll)
        throw new DelegationControlError("UNSUPPORTED", "Runtime does not support watch sets");
      return handlers.watchApi.watchAll(
        attachCallerAuth(body, callerAuth) as unknown as ThreadWatchAllInput,
      );
    }
    case "/v1/thread/unwatch-all":
    case "/v1/thread/watch-set": {
      if (typeof body.watchSetId !== "string" || !body.watchSetId.trim())
        throw new DelegationControlError("INVALID_ARGUMENT", "watchSetId is required");
      const method = route === "/v1/thread/watch-set" ? "getWatchSetSnapshot" : "unwatchAll";
      const api = handlers.watchApi;
      if (!api?.[method])
        throw new DelegationControlError("UNSUPPORTED", "Runtime does not support watch sets");
      return api[method]!(attachCallerAuth(body, callerAuth) as unknown as WatchSetLookup);
    }
    case "/v1/thread/watch": {
      const normalized = normalizeThreadTargetBody(body);
      if (
        isRemoteHostId(normalized.hostId as string | undefined) &&
        !isRemotePeerHostId(normalized.hostId as string | undefined)
      ) {
        throw new DelegationControlError(
          "UNSUPPORTED",
          "Cross-host thread watch is only supported for paired remote-peer:<id> Hosts",
        );
      }
      if (typeof normalized.notifyThreadId === "string") {
        normalized.notifyThreadId = normalizeLocalNotifyTarget(normalized.notifyThreadId);
      }
      const { skipQuestions } = normalized;
      if (
        skipQuestions !== undefined &&
        (!Array.isArray(skipQuestions) ||
          skipQuestions.some((id) => typeof id !== "string" || !id.trim()))
      ) {
        throw new DelegationControlError(
          "INVALID_ARGUMENT",
          "skipQuestions must be an array of non-empty interaction IDs",
        );
      }
      return watchApi(handlers.watchApi).watch(
        attachCallerAuth(normalized, callerAuth) as unknown as ThreadWatchInput,
      );
    }
    case "/v1/thread/watches":
      return watchApi(handlers.watchApi).watches(attachCallerAuth(body, callerAuth));
    case "/v1/thread/unwatch": {
      const normalized = body.threadId === undefined ? body : normalizeThreadTargetBody(body);
      if (isRemoteHostId(normalized.hostId as string | undefined)) {
        throw new DelegationControlError(
          "UNSUPPORTED",
          "Cross-host thread watch is not supported yet",
        );
      }
      return watchApi(handlers.watchApi).unwatch(normalized as unknown as ThreadUnwatchInput);
    }
    case "/v1/thread/list": {
      normalizeOptionalHostId(body.hostId);
      return handlers.api.list(attachCallerAuth(body, callerAuth) as unknown as ThreadListInput);
    }
    default:
      if (isUiCardsControlPostRoute(route)) {
        return routeUiCardsPostRequest(handlers.api.uiCards, route!, body, callerAuth, signal);
      }
      if (isArtifactsControlPostRoute(route)) {
        return routeArtifactsPostRequest(handlers.api.artifacts, route!, body, callerAuth);
      }
      throw new DelegationControlError("INVALID_ARGUMENT", "Unknown Runtime control route");
  }
}

export async function startDelegationControlServer(input: {
  token: string;
  api: DelegationControlApi;
  watchApi?: DelegationWatchApi;
  inventory?: HostInventory;
  environment?: NodeJS.ProcessEnv;
}): Promise<DelegationControlServer> {
  const server = createServer((request, response) => {
    const abortController = new AbortController();
    const onClose = () => {
      if (!response.writableEnded) abortController.abort();
    };
    response.once("close", onClose);
    void (async () => {
      const uiCardsGet = request.method === "GET" ? parseUiCardsGetRoute(request.url) : null;
      if (request.method !== "POST" && !uiCardsGet) {
        writeJson(response, 405, {
          error: { code: "INVALID_ARGUMENT", message: "POST is required" },
        });
        return;
      }
      const verified = verifyDelegationBearerToken(request.headers.authorization, input.token);
      if (!verified) {
        writeJson(response, 401, {
          error: { code: "RUNTIME_UNREACHABLE", message: "Runtime token is invalid" },
        });
        return;
      }
      const callerAuth: DelegationCallerAuthContext =
        verified.kind === "thread"
          ? { kind: "agent", boundThreadId: verified.threadId }
          : { kind: "agent" };
      if (uiCardsGet) {
        writeJson(
          response,
          200,
          await routeUiCardsGetRequest(input.api.uiCards, uiCardsGet, callerAuth),
        );
        return;
      }
      const body = await jsonBody(request);
      writeJson(
        response,
        200,
        await routeDelegationRequest(input, request.url, body, callerAuth, abortController.signal),
      );
    })()
      .catch((error) => {
        if (!response.writableEnded && !response.destroyed) {
          const status =
            error instanceof DelegationControlError ||
            error instanceof SidebarBrowserBridgeClientError
              ? 400
              : 500;
          writeJson(response, status, errorBody(error));
        }
      })
      .finally(() => {
        response.off("close", onClose);
      });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  const address = server.address() as AddressInfo;
  return {
    endpoint: `http://127.0.0.1:${address.port}`,
    close: () => closeServer(server),
  };
}
