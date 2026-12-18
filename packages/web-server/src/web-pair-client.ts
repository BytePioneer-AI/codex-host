/** Loopback RPC client used by `codexhost web pair` to talk to the local Web service. */
import { lookup } from "node:dns/promises";
import { request } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import type { WebAccessState, WebRelayKind } from "@codexhost/shared-contracts";
import { publicAccessUrl } from "./background-service.ts";
import { RELAY_PAIR_METHOD, RELAY_PAIR_TIMEOUT_MS } from "./remote-relay/rpc.ts";
import { parseRelayV2PeerLink } from "./remote-relay-v2/links.ts";

export interface LocalWebTarget {
  readonly url: URL;
  readonly hostname: string;
  readonly token: string;
}

export class LocalRpcError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly details: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = "LocalRpcError";
  }
}

const rpcReplySchema = z.object({
  result: z.discriminatedUnion("ok", [
    z.object({ ok: z.literal(true), value: z.unknown() }),
    z.object({
      ok: z.literal(false),
      error: z.object({
        code: z.string(),
        message: z.string(),
        details: z.record(z.string(), z.unknown()).optional(),
      }),
    }),
  ]),
});

const pairValueSchema = z.object({
  url: z.string(),
  token: z.string().min(1),
});

const changedResultSchema = z.object({
  changed: z.boolean(),
});

const publicUrlConfigSchema = z.object({
  publicUrl: z.string().optional(),
  trustedProxies: z.string().optional(),
});

const publicUrlSetResultSchema = z.object({
  changed: z.boolean(),
  publicUrl: z.string().optional(),
  trustedProxies: z.string().optional(),
});

export interface PublicUrlConfig {
  readonly publicUrl?: string;
  readonly trustedProxies?: string;
}

export async function resolveLocalWebTarget(loginUrl: string): Promise<LocalWebTarget> {
  const local = URL.parse(loginUrl.trim());
  const token = local?.searchParams.get("token");
  if (
    local?.protocol !== "http:" ||
    !["127.0.0.1", "[::1]", "localhost"].includes(local.hostname) ||
    local.username ||
    local.password ||
    !token
  ) {
    throw new Error(
      "Web pairing requires a loopback or wildcard Web listener with authentication.",
    );
  }
  const hostname =
    local.hostname === "localhost" ? (await lookup("localhost")).address : local.hostname;
  if (local.hostname === "localhost" && hostname !== "127.0.0.1" && hostname !== "::1") {
    throw new Error("Web pairing requires localhost to resolve to a loopback address.");
  }
  return { url: local, hostname, token };
}

/** Direct loopback POST ignoring proxy environment variables and redirects. */
export async function callLocalRpc(
  target: LocalWebTarget,
  method: string,
  args: Record<string, unknown>,
  timeoutMs = 15_000,
): Promise<unknown> {
  const body = JSON.stringify({
    type: "client-request",
    rpcId: "web-pair",
    method,
    payload: { args },
  });
  const response = await new Promise<string>((resolve, reject) => {
    const req = request(
      new URL(`/api/${method}`, target.url),
      {
        method: "POST",
        agent: false,
        signal: AbortSignal.timeout(timeoutMs),
        ...(target.url.hostname === "localhost" ? { hostname: target.hostname } : {}),
        headers: {
          host: target.url.host,
          authorization: `Bearer ${target.token}`,
          "content-type": "application/json",
        },
      },
      (res) => {
        res.on("error", reject);
        if (res.statusCode !== 200) {
          res.resume();
          reject(new Error(`Local Web rejected ${method} (HTTP ${String(res.statusCode)}).`));
          return;
        }
        let text = "";
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => {
          text += chunk;
        });
        res.once("end", () => resolve(text));
      },
    );
    req.on("error", reject);
    req.end(body);
  });

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(response);
  } catch {
    throw new Error("Invalid pairing response from local Web.");
  }
  const reply = rpcReplySchema.safeParse(parsedJson);
  if (!reply.success) {
    throw new Error("Invalid pairing response from local Web.");
  }
  if (!reply.data.result.ok) {
    const { code, message, details } = reply.data.result.error;
    if (code === "gateway/not-found" && method === RELAY_PAIR_METHOD) {
      throw new LocalRpcError(
        code,
        "The running Web service does not support pairing. Use Connect Devices, or run `codexhost web --background` from the current installation before retrying.",
        details ?? {},
      );
    }
    throw new LocalRpcError(code, message, details ?? {});
  }
  return reply.data.result.value;
}

export async function fetchAccessState(target: LocalWebTarget): Promise<WebAccessState> {
  const value = await callLocalRpc(target, "codexhost/accessTokenGet", {});
  if (
    typeof value !== "object" ||
    value === null ||
    typeof (value as { secret?: unknown }).secret !== "string"
  ) {
    throw new Error("Invalid access state response from local Web.");
  }
  return value as WebAccessState;
}

export async function fetchPublicUrlConfig(
  target: LocalWebTarget,
): Promise<PublicUrlConfig | undefined> {
  try {
    const value = await callLocalRpc(target, "codexhost/publicUrlGet", {});
    const parsed = publicUrlConfigSchema.safeParse(value);
    if (!parsed.success) return undefined;
    return {
      ...(parsed.data.publicUrl === undefined ? {} : { publicUrl: parsed.data.publicUrl }),
      ...(parsed.data.trustedProxies === undefined
        ? {}
        : { trustedProxies: parsed.data.trustedProxies }),
    };
  } catch (error) {
    if (error instanceof LocalRpcError && error.code === "gateway/not-found") return undefined;
    throw error;
  }
}

export async function callRelaySet(
  target: LocalWebTarget,
  args: {
    enabled: boolean;
    kind?: WebRelayKind;
    host?: string;
    name?: string;
    invite?: string;
  },
): Promise<unknown> {
  return callLocalRpc(target, "codexhost/relaySet", args);
}

/**
 * Relay v1 answers with the computer's site root. Relay v2 answers with an access link whose
 * fragment carries the pairing data, so it is accepted as a parsed v2 link instead.
 */
function relayPairUrl(value: string): string {
  const url = URL.parse(value);
  if (
    url?.protocol === "https:" &&
    !url.username &&
    !url.password &&
    parseRelayV2PeerLink(value) !== undefined
  ) {
    return value;
  }
  return publicAccessUrl(value);
}

export async function callRelayPair(
  target: LocalWebTarget,
  controlHost?: string,
): Promise<{ url: string; token: string }> {
  const value = await callLocalRpc(
    target,
    RELAY_PAIR_METHOD,
    controlHost === undefined ? {} : { host: controlHost },
    RELAY_PAIR_TIMEOUT_MS + 5_000,
  );
  const parsed = pairValueSchema.safeParse(value);
  if (!parsed.success) {
    throw new Error("Invalid pairing response from local Web.");
  }
  const url = relayPairUrl(parsed.data.url);
  if (!url.startsWith("https://") || parsed.data.token === target.token) {
    throw new Error("Local Web did not return a remote URL and access token.");
  }
  return { url, token: parsed.data.token };
}

export async function callLanSet(
  target: LocalWebTarget,
  enabled: boolean,
): Promise<{ changed: boolean }> {
  const value = await callLocalRpc(target, "codexhost/lanSet", { enabled });
  const parsed = changedResultSchema.safeParse(value);
  if (!parsed.success) throw new Error("Invalid LAN configuration response from local Web.");
  return parsed.data;
}

export async function callPublicUrlSet(
  target: LocalWebTarget,
  args: { publicUrl?: string; trustedProxies?: string },
): Promise<{ changed: boolean; publicUrl?: string; trustedProxies?: string }> {
  const value = await callLocalRpc(target, "codexhost/publicUrlSet", args);
  const parsed = publicUrlSetResultSchema.safeParse(value);
  if (!parsed.success) throw new Error("Invalid Public URL configuration response from local Web.");
  return {
    changed: parsed.data.changed,
    ...(parsed.data.publicUrl === undefined ? {} : { publicUrl: parsed.data.publicUrl }),
    ...(parsed.data.trustedProxies === undefined
      ? {}
      : { trustedProxies: parsed.data.trustedProxies }),
  };
}

function isTransientReconnectError(error: unknown): boolean {
  if (error instanceof LocalRpcError) return false;
  if (!(error instanceof Error)) return true;
  const code = (error as NodeJS.ErrnoException).code;
  if (
    code === "ECONNREFUSED" ||
    code === "ECONNRESET" ||
    code === "EPIPE" ||
    code === "ECONNABORTED" ||
    code === "ETIMEDOUT" ||
    code === "UND_ERR_SOCKET"
  ) {
    return true;
  }
  return /socket hang up|HTTP 50[234]|aborted|timeout/iu.test(error.message);
}

/** Poll the local loopback endpoint until Web finishes restarting and satisfies `ready`. */
export async function waitForWebReconnect(
  target: LocalWebTarget,
  ready: (state: WebAccessState) => boolean,
  options: { timeoutMs?: number; pollMs?: number; timeoutMessage?: string } = {},
): Promise<WebAccessState> {
  const timeoutMs = options.timeoutMs ?? 20_000;
  const pollMs = options.pollMs ?? 250;
  const deadline = performance.now() + timeoutMs;

  while (performance.now() < deadline) {
    try {
      const state = await fetchAccessState(target);
      if (ready(state)) return state;
    } catch (error) {
      if (!isTransientReconnectError(error)) throw error;
    }
    const remaining = deadline - performance.now();
    if (remaining <= 0) break;
    await delay(Math.min(pollMs, remaining));
  }
  throw new Error(
    options.timeoutMessage ?? "Timed out waiting for background Web to restart and reconnect.",
  );
}
