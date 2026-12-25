import { readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { JsonValue } from "@codexhost/protocol-core";
import {
  jsonValueSchema,
  webConnectDevicesRequestParamsSchema,
  webConnectDevicesRequestResultSchema,
  type WebConnectDevicesAllowedMethod,
  type WebConnectDevicesRequestResult,
} from "@codexhost/shared-contracts";

const DEFAULT_TIMEOUT_MS = 15_000;
const LONG_RUNNING_TIMEOUT_MS = 120_000;
const SSH_INTERACTIVE_TIMEOUT_MS = 165_000;
const SSH_INSTALL_TIMEOUT_MS = 315_000;
const LONG_RUNNING_METHODS: ReadonlySet<WebConnectDevicesAllowedMethod> = new Set([
  "codexhost/remote-peers/add",
  "codexhost/remote-peers/test",
  "codexhost/remote-peers/syncMesh",
  "codexhost/remote-peers/syncLinks",
  "codexhost/remote-peers/enableRelay",
  "codexhost/remote-peers/upgrade",
]);
const SSH_INTERACTIVE_METHODS: ReadonlySet<WebConnectDevicesAllowedMethod> = new Set([
  "codexhost/remote-peers/update",
  "codexhost/remote-peers/ssh/test",
  "codexhost/remote-peers/ssh/add",
]);

export function timeoutMsForMethod(method: WebConnectDevicesAllowedMethod): number {
  if (method === "codexhost/remote-peers/ssh/install") return SSH_INSTALL_TIMEOUT_MS;
  if (SSH_INTERACTIVE_METHODS.has(method)) return SSH_INTERACTIVE_TIMEOUT_MS;
  if (LONG_RUNNING_METHODS.has(method)) return LONG_RUNNING_TIMEOUT_MS;
  return DEFAULT_TIMEOUT_MS;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function processIsAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

export function resolveWebDataDirectory(environment: NodeJS.ProcessEnv = process.env): string {
  const configured = environment.CODEXHOST_DATA_DIR?.trim();
  if (configured) return path.resolve(configured);
  return path.join(environment.HOME ?? environment.USERPROFILE ?? os.homedir(), ".codexhost");
}

interface VerifiedLocalWebEndpoint {
  readonly origin: string;
  readonly token: string;
}

async function readVerifiedLocalWebEndpoint(
  dataDirectory: string,
  isAlive: (pid: number) => boolean,
): Promise<VerifiedLocalWebEndpoint | null> {
  let raw: unknown;
  try {
    raw = JSON.parse(await readFile(path.join(dataDirectory, "web-service-ready.json"), "utf8"));
  } catch {
    return null;
  }
  if (!isRecord(raw)) return null;
  const pid = raw.pid;
  const webPid = raw.web_pid;
  const loginUrl = raw.loginUrl;
  if (
    typeof pid !== "number" ||
    typeof webPid !== "number" ||
    typeof loginUrl !== "string" ||
    !isAlive(pid) ||
    !isAlive(webPid)
  ) {
    return null;
  }
  let parsed: URL;
  try {
    parsed = new URL(loginUrl);
  } catch {
    return null;
  }
  const token = parsed.searchParams.get("token") ?? "";
  if (
    parsed.protocol !== "http:" ||
    parsed.hostname !== "127.0.0.1" ||
    parsed.username !== "" ||
    parsed.password !== "" ||
    parsed.pathname !== "/" ||
    token.length === 0
  ) {
    return null;
  }
  return { origin: parsed.origin, token };
}

export interface ForwardWebConnectDevicesOptions {
  readonly fetchImpl?: typeof fetch;
  readonly isProcessAlive?: (pid: number) => boolean;
  readonly timeoutMs?: number;
}

/**
 * Forwards one strictly allowlisted Connect Devices RPC to the local loopback Web service.
 * Never exposes `loginUrl`, bearer credentials, or raw transport URLs in any error or status.
 */
export async function forwardWebConnectDevicesRequest(
  dataDirectory: string,
  method: WebConnectDevicesAllowedMethod,
  args: Record<string, unknown>,
  options: ForwardWebConnectDevicesOptions = {},
): Promise<WebConnectDevicesRequestResult> {
  const isAlive = options.isProcessAlive ?? processIsAlive;
  const endpoint = await readVerifiedLocalWebEndpoint(dataDirectory, isAlive);
  if (!endpoint) {
    return { status: "webNotRunning", reason: "not-running" };
  }

  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? timeoutMsForMethod(method);
  const url = new URL(`/api/${method}`, endpoint.origin);

  let response: Response;
  try {
    response = await fetchImpl(url, {
      method: "POST",
      redirect: "error",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${endpoint.token}`,
      },
      body: JSON.stringify({
        type: "client-request",
        rpcId: "desktop-host",
        method,
        payload: { args },
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    // Transport errors from fetch can contain the authenticated URL; never forward raw messages.
    if (
      error instanceof DOMException &&
      (error.name === "TimeoutError" || error.name === "AbortError")
    ) {
      return {
        status: "rpcError",
        error: { message: "Local Web request timed out", code: "web/timeout" },
      };
    }
    return { status: "webNotRunning", reason: "unreachable" };
  }

  let reply: unknown;
  try {
    reply = await response.json();
  } catch {
    if (
      response.status === 401 ||
      response.status === 502 ||
      response.status === 503 ||
      response.status === 504
    ) {
      return { status: "webNotRunning", reason: "unreachable" };
    }
    return {
      status: "rpcError",
      error: { message: `Local Web request failed (HTTP ${String(response.status)})` },
    };
  }

  const result = isRecord(reply) && isRecord(reply.result) ? reply.result : null;
  if (!result) {
    if (
      response.status === 401 ||
      response.status === 502 ||
      response.status === 503 ||
      response.status === 504
    ) {
      return { status: "webNotRunning", reason: "unreachable" };
    }
    return {
      status: "rpcError",
      error: { message: `Local Web request failed (HTTP ${String(response.status)})` },
    };
  }

  if (result.ok === true) {
    return webConnectDevicesRequestResultSchema.parse({
      status: "ok",
      value: result.value === undefined ? null : result.value,
    });
  }

  const rpcErr = isRecord(result.error) ? result.error : null;
  const rawMessage =
    rpcErr && typeof rpcErr.message === "string" && rpcErr.message.trim().length > 0
      ? rpcErr.message
      : `Local Web request failed (HTTP ${String(response.status)})`;
  // Defense in depth: scrub the local bearer token if a buggy handler echoed request data.
  const safeMessage = rawMessage.includes(endpoint.token)
    ? rawMessage.replaceAll(endpoint.token, "[redacted]")
    : rawMessage;
  return webConnectDevicesRequestResultSchema.parse({
    status: "rpcError",
    error: {
      message: safeMessage,
      ...(rpcErr && typeof rpcErr.code === "string" ? { code: rpcErr.code } : {}),
      ...(rpcErr && rpcErr.details !== undefined ? { details: rpcErr.details } : {}),
    },
  });
}

export async function handleWebConnectDevicesRequest(
  params: unknown,
  environment: NodeJS.ProcessEnv,
  options: ForwardWebConnectDevicesOptions = {},
): Promise<{ result: JsonValue } | { error: { code: number; message: string } }> {
  if (environment.CODEXHOST_REMOTE_SSH_MANAGED === "1") {
    return {
      error: {
        code: -32090,
        message: "Connect devices forwarding is available on the local Host only",
      },
    };
  }
  const parsed = webConnectDevicesRequestParamsSchema.safeParse(params ?? {});
  if (!parsed.success) {
    return {
      error: {
        code: -32602,
        message: "Invalid or disallowed connect-devices Web request",
      },
    };
  }
  const forwarded = await forwardWebConnectDevicesRequest(
    resolveWebDataDirectory(environment),
    parsed.data.method,
    parsed.data.args,
    options,
  );
  return { result: jsonValueSchema.parse(forwarded) };
}
