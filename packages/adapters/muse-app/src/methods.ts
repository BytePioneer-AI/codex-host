// SPDX-License-Identifier: MIT
// Gateway RPC route table and path/query helpers for Meta Muse (muse.ai).

import { MuseProtocolError } from "./errors.js";
import type { ServiceName } from "./protobuf.js";

export interface MuseMethodSpec {
  readonly httpMethod: "GET" | "POST" | "PATCH" | "DELETE";
  readonly path: string;
  readonly service: ServiceName;
  readonly subscription?: boolean;
  readonly responseType?: "binary";
  readonly requestTimeoutMs?: number;
}

export const MUSE_METHODS: Readonly<Record<string, MuseMethodSpec>> = {
  "connection.ping": { httpMethod: "POST", path: "/api/ping", service: "daemon" },
  "chat.subscribe": {
    httpMethod: "POST",
    path: "/chat/subscribe",
    service: "daemon",
    subscription: true,
    requestTimeoutMs: 30_000,
  },
  "chat.stream": {
    httpMethod: "POST",
    path: "/chat/stream",
    service: "daemon",
    subscription: true,
    requestTimeoutMs: 30_000,
  },
  "chat.cancel": { httpMethod: "POST", path: "/chat/cancel", service: "daemon" },
  "chat.history": { httpMethod: "GET", path: "/chat/history", service: "daemon" },
  "session.start": { httpMethod: "POST", path: "/api/session/start", service: "daemon" },
  "sessions.list": { httpMethod: "GET", path: "/api/session/list", service: "daemon" },
  "sessions.get": { httpMethod: "GET", path: "/api/session/list/{id}", service: "daemon" },
  "egress.approvals": { httpMethod: "GET", path: "/approvals", service: "sentinel" },
  "egress.approval": { httpMethod: "GET", path: "/approvals/{approval_id}", service: "sentinel" },
  "egress.approval.decide": {
    httpMethod: "POST",
    path: "/approvals/{approval_id}/decide",
    service: "sentinel",
  },
  "fs.raw": {
    httpMethod: "GET",
    path: "/fs/raw/{*path}",
    service: "daemon",
    responseType: "binary",
  },
  "media.raw": {
    httpMethod: "GET",
    path: "/media/raw/{*path}",
    service: "daemon",
    responseType: "binary",
  },
  "vault.status": { httpMethod: "GET", path: "/status", service: "vault" },
  "authd.status": { httpMethod: "GET", path: "/status", service: "authd" },
  "ssh_access.status": { httpMethod: "GET", path: "/status", service: "ssh_access" },
};

export function substituteMethodPath(
  template: string,
  params: Record<string, unknown>,
): { path: string; rest: Record<string, unknown> } {
  const rest: Record<string, unknown> = { ...params };
  const resolved = template.replace(/\{\*?(\w+)\}/gu, (token, key: string) => {
    const isSplat = token.startsWith("{*");
    const value = rest[key];
    delete rest[key];
    if (value == null) return "";
    const text = String(value).replace(/^\/+/u, "");
    if (!isSplat) return encodeURIComponent(text);
    return text
      .split("/")
      .filter((segment) => segment.length > 0 && segment !== "." && segment !== "..")
      .map((segment) => encodeURIComponent(segment))
      .join("/");
  });
  return { path: resolved, rest };
}

export function buildMethodQuery(params: Record<string, unknown>): string {
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value == null) continue;
    query.set(key, typeof value === "object" ? JSON.stringify(value) : String(value));
  }
  const encoded = query.toString();
  return encoded ? `?${encoded}` : "";
}

export function buildGatewayRequest(
  method: string,
  params: Record<string, unknown>,
  explicitService?: ServiceName,
): { spec: MuseMethodSpec; service: ServiceName; path: string; body: Uint8Array } {
  const spec = MUSE_METHODS[method];
  if (!spec)
    throw new MuseProtocolError(`Unknown Muse gateway method: ${method}`, "unknown_method");
  const { path: substituted, rest } = substituteMethodPath(spec.path, params);
  const isGet = spec.httpMethod === "GET";
  return {
    spec,
    service: explicitService ?? spec.service,
    path: isGet ? `${substituted}${buildMethodQuery(rest)}` : substituted,
    body: isGet ? new Uint8Array(0) : new TextEncoder().encode(JSON.stringify(rest)),
  };
}
