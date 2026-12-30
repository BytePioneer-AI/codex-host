// SPDX-License-Identifier: LGPL-3.0-only

import { randomUUID } from "node:crypto";

export const GROK_API_BASE = "https://api2.cursor.sh";
export const GROK_SERVICE = "aiserver.v1.GrokBotService";
export const GROK_SAND_CLIENT_VERSION = "1.1.0";
export const GROK_SAND_BOX_NAMESPACE = "prod";

export interface GrokHeaderAuth {
  readonly accessToken: string;
  readonly teamId?: string | undefined;
  readonly machineId?: string | undefined;
}

export interface GrokHeaderOptions {
  readonly auth: GrokHeaderAuth;
  readonly clientVersion?: string | undefined;
  readonly clientOs?: string | undefined;
  readonly ghostMode?: boolean | undefined;
  readonly boxNamespace?: string | undefined;
  readonly checksumFn?: ((machineId: string) => string) | undefined;
  readonly nowMs?: (() => number) | undefined;
}

/** Generate a fresh per-slot random machineId (never read from official Grok Bot.app Keychain). */
export function createGrokMachineId(): string {
  return randomUUID();
}

/** Mutates the 6-byte timestamp buffer in place using the Sand XOR/index obfuscation. */
export function obfuscateTimestampBytes(bytes: Uint8Array): Uint8Array {
  let state = 165;
  for (let index = 0; index < bytes.length; index += 1) {
    bytes[index] = (((bytes[index]! ^ state) + (index % 256)) & 255) as number;
    state = bytes[index]!;
  }
  return bytes;
}

/**
 * Compute `x-cursor-checksum`: 6-byte obfuscated timestamp (base64url) concatenated with `machineId`.
 * Only attach the header when `machineId` is non-empty.
 */
export function createCursorChecksum(machineId: string, nowMs: number = Date.now()): string {
  const timestamp = Math.floor(nowMs / 1e6);
  const bytes = new Uint8Array([
    Math.floor(timestamp / 2 ** 40) & 255,
    Math.floor(timestamp / 2 ** 32) & 255,
    (timestamp >>> 24) & 255,
    (timestamp >>> 16) & 255,
    (timestamp >>> 8) & 255,
    timestamp & 255,
  ]);
  obfuscateTimestampBytes(bytes);
  return Buffer.from(bytes).toString("base64url") + machineId;
}

export function sandUserAgent(
  clientOs: string = defaultClientOs(),
  clientVersion: string = GROK_SAND_CLIENT_VERSION,
): string {
  const osToken =
    clientOs === "darwin"
      ? "(Macintosh; Intel Mac OS X 10_15_7)"
      : clientOs === "win32"
        ? "(Windows NT 10.0; Win64; x64)"
        : clientOs === "linux"
          ? "(X11; Linux x86_64)"
          : `(compatible; ${clientOs})`;
  return `Mozilla/5.0 ${osToken} AppleWebKit/537.36 (KHTML, like Gecko) Sand/${clientVersion} Safari/537.36`;
}

/**
 * Returns the IANA timezone string only when valid and non-UTC; used for `x-cursor-timezone`
 * on `SendGrokBotUserMessage` requests.
 */
export function sendableDeviceTimeZone(timeZone?: string): string | undefined {
  const candidate = timeZone?.trim();
  if (!candidate) return undefined;
  try {
    const resolved = new Intl.DateTimeFormat("en-US", { timeZone: candidate }).resolvedOptions()
      .timeZone;
    return resolved === "UTC" ? undefined : candidate;
  } catch {
    return undefined;
  }
}

export function defaultClientOs(): string {
  if (
    process.platform === "darwin" ||
    process.platform === "win32" ||
    process.platform === "linux"
  ) {
    return process.platform;
  }
  return "darwin";
}

export function buildGrokConnectHeaders(options: GrokHeaderOptions): Record<string, string> {
  const clientOs = options.clientOs ?? defaultClientOs();
  const clientVersion = options.clientVersion ?? GROK_SAND_CLIENT_VERSION;
  const headers: Record<string, string> = {
    "content-type": "application/json",
    "connect-protocol-version": "1",
    authorization: `Bearer ${options.auth.accessToken}`,
    "user-agent": sandUserAgent(clientOs, clientVersion),
    "x-cursor-client-type": "sand",
    "x-cursor-client-version": clientVersion,
    "x-cursor-client-os": clientOs,
    "x-ghost-mode": options.ghostMode === true ? "true" : "false",
    "x-request-id": randomUUID(),
    "x-sand-box-namespace": options.boxNamespace || GROK_SAND_BOX_NAMESPACE,
    "x-cursor-client-source": "sand-desktop",
  };
  if (options.auth.teamId) {
    headers["x-cursor-team-id"] = String(options.auth.teamId);
  }
  const machineId = options.auth.machineId?.trim();
  if (machineId) {
    const checksumFn =
      options.checksumFn ?? ((id: string) => createCursorChecksum(id, options.nowMs?.()));
    headers["x-cursor-checksum"] = checksumFn(machineId);
  }
  return headers;
}
