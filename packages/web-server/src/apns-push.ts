/**
 * iOS APNs lock-screen alerts and Live Activity push delivery via Relay v2 APNs gateway.
 *
 * Persists registered iOS devices in `apns-devices.json` with `0600` permissions, enforces
 * per-owner credential isolation, filters notifications by user preferences, and clears
 * stale tokens when the APNs gateway reports `gone: true` (HTTP 410).
 */

import { createHash } from "node:crypto";
import { lookup as dnsLookup } from "node:dns/promises";
import { statSync } from "node:fs";
import { request as httpsRequest } from "node:https";
import { isIP } from "node:net";
import { PEER_EXTENSION_NOTIFICATION_METHOD } from "@codexhost/shared-contracts";
import type { ChHostClient } from "./ch-host-client.ts";
import type { AccessTokenStore } from "./access-tokens.ts";
import {
  ChPushNotifications,
  type ChNotificationMeta,
  type GroupMemberMuteDecision,
} from "./ch-push-notifications.ts";
import { ShellNotificationStream } from "./shell-notification-stream.ts";
import { remoteGroupRoomId } from "./groups.ts";
import { PushNotifier, type PushMessage } from "./push.ts";
import { relayIdentity } from "./remote-relay/identity.ts";
import { remoteSessionId } from "./remote-sessions.ts";
import { requestOf, type DataDir } from "./store.ts";
import type { EventHub, RpcRegistry } from "./transport.ts";
import { RpcError } from "./transport.ts";
import {
  ApnsLiveActivityTracker,
  type LiveActivityContentState,
  type LiveActivityInteractionSync,
} from "./apns-live-activity.ts";

export { ApnsLiveActivityTracker, type LiveActivityContentState, type LiveActivityInteractionSync };

export const DEFAULT_APNS_GATEWAY_URL = "https://push.chost.dev/v2/push/apns";
const DEFAULT_APNS_GATEWAY_ORIGIN = new URL(DEFAULT_APNS_GATEWAY_URL).origin;
const DEVICES_FILE = "apns-devices.json";
const GATEWAY_CONFIG_FILE = "apns-gateway.json";
const MAX_APNS_DEVICES = 32;
const HEX_TOKEN_RE = /^[0-9a-fA-F]{64,512}$/u;
const REQUEST_TIMEOUT_MS = 10_000;
const MAX_COLLAPSE_ID_BYTES = 64;

export type ApnsEnvironment = "production" | "sandbox";
export type ApnsTokenField = "alertToken" | "pushToStartToken" | "activityToken";

export interface ApnsPreferences {
  enabled: boolean;
  needsAttention: boolean;
  taskFinished: boolean;
  hideTitles: boolean;
  liveActivityEnabled: boolean;
}

export interface StoredApnsDevice {
  deviceId: string;
  alertToken?: string;
  pushToStartToken?: string;
  activityToken?: string;
  environment: ApnsEnvironment;
  gatewayUrl: string;
  preferences: ApnsPreferences;
  /** Credential that registered this device; absent when authentication is disabled. */
  owner?: string;
  updatedAt: number;
}

export interface ApnsRegisterInput {
  deviceId: string;
  alertToken?: string;
  pushToStartToken?: string;
  activityToken?: string;
  environment: ApnsEnvironment;
  gatewayUrl?: string;
  preferences: ApnsPreferences;
}

export interface ApnsGatewayDeliveryResult {
  ok: boolean;
  gone?: boolean;
  reason?: string;
  apnsId?: string;
}

export interface ApnsPushNotifierOptions {
  hostId?: () => string;
  hostName?: () => string;
  isOwnerValid?: (owner: string) => boolean;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  gatewayAuthToken?: string;
  /** Origin bound to `gatewayAuthToken`; defaults to `DEFAULT_APNS_GATEWAY_URL` origin. */
  gatewayAuthOrigin?: string;
  /** Optional hostname resolver used for SSRF validation and connection pinning. */
  resolveHostname?: (
    hostname: string,
  ) => Promise<readonly { readonly address: string; readonly family: number }[]>;
  /** Permits `http://` gateway URLs in local unit tests only. */
  allowInsecureGatewayForTest?: boolean;
  now?: () => number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function validateToken(value: unknown, fieldName: string): string | "" | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string") {
    throw new RpcError("apns/invalid-registration", `${fieldName} must be a string`, {});
  }
  const trimmed = value.trim();
  if (trimmed === "") return "";
  if (!HEX_TOKEN_RE.test(trimmed)) {
    throw new RpcError(
      "apns/invalid-registration",
      `${fieldName} must be 64-512 hex characters`,
      {},
    );
  }
  return trimmed.toLowerCase();
}

function validatePreferences(value: unknown): ApnsPreferences {
  if (!isRecord(value)) {
    throw new RpcError("apns/invalid-registration", "preferences object is required", {});
  }
  const keys = [
    "enabled",
    "needsAttention",
    "taskFinished",
    "hideTitles",
    "liveActivityEnabled",
  ] as const;
  for (const key of keys) {
    if (typeof value[key] !== "boolean") {
      throw new RpcError("apns/invalid-registration", `preferences.${key} must be a boolean`, {});
    }
  }
  return {
    enabled: value.enabled as boolean,
    needsAttention: value.needsAttention as boolean,
    taskFinished: value.taskFinished as boolean,
    hideTitles: value.hideTitles as boolean,
    liveActivityEnabled: value.liveActivityEnabled as boolean,
  };
}

function isPrivateOrLocalHostname(rawHost: string): boolean {
  const host = rawHost
    .replace(/^\[|\]$/gu, "")
    .trim()
    .toLowerCase();
  if (!host) return true;
  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal")
  ) {
    return true;
  }
  const ipv4Match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/u.exec(host);
  if (ipv4Match) {
    const a = Number(ipv4Match[1]);
    const b = Number(ipv4Match[2]);
    const c = Number(ipv4Match[3]);
    const d = Number(ipv4Match[4]);
    if ([a, b, c, d].some((n) => n < 0 || n > 255)) return true;
    if (a === 0 || a === 10 || a === 127 || a >= 224) return true;
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT / Tailscale
    if (a === 169 && b === 254) return true; // Link-local / cloud metadata
    if (a === 172 && b >= 16 && b <= 31) return true; // RFC1918
    if (a === 192 && b === 168) return true; // RFC1918
    if (a === 192 && b === 0 && c === 0) return true;
    if (a === 198 && (b === 18 || b === 19)) return true;
    return false;
  }
  if (host.includes(":")) {
    // Reject non-global-unicast IPv6 literals (loopback ::1, ULA fc00::/7, link-local fe80::/10, v4-mapped ::ffff:).
    const firstGroup = host.split(":")[0] ?? "";
    if (!firstGroup || !/^[0-9a-f]{1,4}$/u.test(firstGroup)) return true;
    const value = Number.parseInt(firstGroup, 16);
    return (value & 0xe000) !== 0x2000;
  }
  return !host.includes(".");
}

function isTunFakeIpAddress(rawHost: string): boolean {
  const host = rawHost
    .replace(/^\[|\]$/gu, "")
    .trim()
    .toLowerCase();
  const ipv4Match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/u.exec(host);
  if (ipv4Match) {
    const a = Number(ipv4Match[1]);
    const b = Number(ipv4Match[2]);
    const c = Number(ipv4Match[3]);
    const d = Number(ipv4Match[4]);
    if ([a, b, c, d].some((n) => n < 0 || n > 255)) return false;
    // RFC 2544 benchmark range (198.18.0.0/15), commonly used by TUN Fake-IP proxies.
    return a === 198 && (b === 18 || b === 19);
  }
  if (isIP(host) === 6) {
    const firstGroup = host.split(":")[0] ?? "";
    if (!firstGroup || !/^[0-9a-f]{1,4}$/u.test(firstGroup)) return false;
    const value = Number.parseInt(firstGroup, 16);
    // ULA fd00::/8 subset commonly assigned by TUN Fake-IP proxies.
    return (value & 0xff00) === 0xfd00;
  }
  return false;
}

function isOfficialDefaultGatewayUrl(parsedUrl: URL): boolean {
  if (
    parsedUrl.protocol !== "https:" ||
    parsedUrl.username !== "" ||
    parsedUrl.password !== "" ||
    parsedUrl.search !== "" ||
    parsedUrl.hash !== ""
  ) {
    return false;
  }
  const normalized = `${parsedUrl.origin}${parsedUrl.pathname.replace(/\/+$/u, "")}`;
  return normalized === DEFAULT_APNS_GATEWAY_URL;
}

function validateGatewayUrl(value: unknown, allowInsecure: boolean): string {
  if (value === undefined || value === "") return DEFAULT_APNS_GATEWAY_URL;
  if (typeof value !== "string") {
    throw new RpcError("apns/invalid-registration", "gatewayUrl must be a string", {});
  }
  const trimmed = value.trim();
  if (trimmed === "") return DEFAULT_APNS_GATEWAY_URL;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new RpcError("apns/invalid-registration", "gatewayUrl must be a valid URL", {});
  }
  const validProtocol =
    parsed.protocol === "https:" || (allowInsecure && parsed.protocol === "http:");
  if (!validProtocol || parsed.username !== "" || parsed.password !== "") {
    throw new RpcError("apns/invalid-registration", "gatewayUrl must use https://", {});
  }
  const cleanPath = parsed.pathname.replace(/\/+$/u, "");
  if (cleanPath !== "/v2/push/apns" || parsed.search !== "" || parsed.hash !== "") {
    throw new RpcError(
      "apns/invalid-registration",
      "gatewayUrl must target /v2/push/apns without query or fragment",
      {},
    );
  }
  if (!allowInsecure && isPrivateOrLocalHostname(parsed.hostname)) {
    throw new RpcError(
      "apns/invalid-registration",
      "gatewayUrl cannot target loopback or private network addresses",
      {},
    );
  }
  return `${parsed.origin}/v2/push/apns`;
}

/** Hashes long tags: remote Session IDs from one computer share their first 64 characters. */
function apnsCollapseId(tag: string): string {
  return Buffer.byteLength(tag) <= MAX_COLLAPSE_ID_BYTES
    ? tag
    : createHash("sha256").update(tag).digest("hex");
}

function isStoredDevice(value: unknown, allowInsecure: boolean): value is StoredApnsDevice {
  if (!isRecord(value)) return false;
  if (typeof value.deviceId !== "string" || value.deviceId.trim().length === 0) return false;
  if (value.environment !== "production" && value.environment !== "sandbox") return false;
  if (typeof value.gatewayUrl !== "string") return false;
  try {
    validateGatewayUrl(value.gatewayUrl, allowInsecure);
    validatePreferences(value.preferences);
    if (value.alertToken !== undefined && !HEX_TOKEN_RE.test(String(value.alertToken))) {
      return false;
    }
    if (
      value.pushToStartToken !== undefined &&
      !HEX_TOKEN_RE.test(String(value.pushToStartToken))
    ) {
      return false;
    }
    if (value.activityToken !== undefined && !HEX_TOKEN_RE.test(String(value.activityToken))) {
      return false;
    }
  } catch {
    return false;
  }
  return typeof value.updatedAt === "number" && Number.isFinite(value.updatedAt);
}

export class ApnsPushNotifier {
  private devices: StoredApnsDevice[];
  private readonly hostIdProvider: () => string;
  private readonly hostNameProvider: () => string;
  private isOwnerValid: ((owner: string) => boolean) | undefined;
  private readonly fetchImpl: typeof fetch;
  private readonly customFetchProvided: boolean;
  private readonly timeoutMs: number;
  private readonly gatewayAuthToken: string | undefined;
  private readonly gatewayAuthOrigin: string | undefined;
  private readonly resolveHostname:
    | ((
        hostname: string,
      ) => Promise<readonly { readonly address: string; readonly family: number }[]>)
    | undefined;
  private readonly allowInsecureGatewayForTest: boolean;
  private readonly now: () => number;
  private readonly changeListeners = new Set<(device: StoredApnsDevice) => void>();

  constructor(
    private readonly data: DataDir,
    options: ApnsPushNotifierOptions = {},
  ) {
    let fallbackHostId: string | undefined;
    this.hostIdProvider = options.hostId ?? (() => (fallbackHostId ??= relayIdentity(data).id));
    this.hostNameProvider = options.hostName ?? (() => "CodexHost");
    this.isOwnerValid = options.isOwnerValid;
    this.customFetchProvided = options.fetchImpl !== undefined;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.timeoutMs = options.timeoutMs ?? REQUEST_TIMEOUT_MS;
    this.gatewayAuthToken = options.gatewayAuthToken?.trim() || undefined;
    this.gatewayAuthOrigin =
      this.gatewayAuthToken === undefined
        ? undefined
        : (options.gatewayAuthOrigin ?? DEFAULT_APNS_GATEWAY_ORIGIN);
    this.resolveHostname = options.resolveHostname;
    this.allowInsecureGatewayForTest = options.allowInsecureGatewayForTest === true;
    this.now = options.now ?? (() => Date.now());
    const loaded = data.readJson<unknown[]>(DEVICES_FILE, []);
    this.devices = Array.isArray(loaded)
      ? loaded
          .filter((entry): entry is StoredApnsDevice =>
            isStoredDevice(entry, this.allowInsecureGatewayForTest),
          )
          .slice(0, MAX_APNS_DEVICES)
      : [];
  }

  get deviceCount(): number {
    return this.devices.length;
  }

  get hasActiveAlertDevices(): boolean {
    return this.devices.some(
      (device) =>
        this.isDeviceAuthorized(device) &&
        device.preferences.enabled &&
        device.alertToken !== undefined,
    );
  }

  get hasLiveActivityDevices(): boolean {
    return this.devices.some(
      (device) =>
        this.isDeviceAuthorized(device) &&
        device.preferences.liveActivityEnabled &&
        (device.activityToken !== undefined || device.pushToStartToken !== undefined),
    );
  }

  get hostId(): string {
    return this.hostIdProvider();
  }

  get hostName(): string {
    return this.hostNameProvider().trim() || "CodexHost";
  }

  /** Returns a shallow snapshot of authorized devices. */
  listDevices(): readonly StoredApnsDevice[] {
    return this.devices.filter((device) => this.isDeviceAuthorized(device));
  }

  onDeviceRegistered(listener: (device: StoredApnsDevice) => void): () => void {
    this.changeListeners.add(listener);
    return () => {
      this.changeListeners.delete(listener);
    };
  }

  setOwnerValidator(isValid: (owner: string) => boolean): void {
    this.isOwnerValid = isValid;
  }

  private isDeviceAuthorized(device: StoredApnsDevice): boolean {
    if (this.isOwnerValid === undefined || device.owner === undefined) return true;
    return this.isOwnerValid(device.owner);
  }

  private save(): void {
    this.data.writeJson(DEVICES_FILE, this.devices, { mode: 0o600 });
  }

  /** Discard devices that no longer belong to a valid credential. */
  retainOwners(isValid: (owner: string) => boolean): void {
    const kept = this.devices.filter((entry) => entry.owner !== undefined && isValid(entry.owner));
    if (kept.length === this.devices.length) return;
    this.devices = kept;
    this.save();
  }

  /** Remove every device registered under a revoked credential. */
  dropOwner(owner: string): void {
    const kept = this.devices.filter((entry) => entry.owner !== owner);
    if (kept.length === this.devices.length) return;
    this.devices = kept;
    this.save();
  }

  register(rpc: RpcRegistry): void {
    rpc.register("codexhost/apnsRegister", (args, context) => {
      const input = requestOf<Record<string, unknown>>(args);
      const rawDeviceId = input.deviceId;
      if (
        typeof rawDeviceId !== "string" ||
        rawDeviceId.trim().length === 0 ||
        rawDeviceId.trim().length > 128
      ) {
        throw new RpcError("apns/invalid-registration", "A valid deviceId is required", {});
      }
      const deviceId = rawDeviceId.trim();
      const environment = input.environment;
      if (environment !== "production" && environment !== "sandbox") {
        throw new RpcError(
          "apns/invalid-registration",
          'environment must be "production" or "sandbox"',
          {},
        );
      }
      const alertToken = validateToken(input.alertToken, "alertToken");
      const pushToStartToken = validateToken(input.pushToStartToken, "pushToStartToken");
      const activityToken = validateToken(input.activityToken, "activityToken");
      const gatewayUrl = validateGatewayUrl(input.gatewayUrl, this.allowInsecureGatewayForTest);
      const preferences = validatePreferences(input.preferences);

      const existing = this.devices.find((entry) => entry.deviceId === deviceId);
      if (
        existing !== undefined &&
        context.auth !== undefined &&
        existing.owner !== undefined &&
        existing.owner !== context.auth.credential
      ) {
        throw new RpcError("apns/forbidden", "Device belongs to another credential", {});
      }

      const resolveToken = (
        incoming: string | "" | undefined,
        previous: string | undefined,
      ): string | undefined => {
        if (incoming === "") return undefined;
        if (incoming !== undefined) return incoming;
        return previous;
      };

      const nextAlert = resolveToken(alertToken, existing?.alertToken);
      const nextPushToStart = resolveToken(pushToStartToken, existing?.pushToStartToken);
      const nextActivity = resolveToken(activityToken, existing?.activityToken);
      const next: StoredApnsDevice = {
        deviceId,
        ...(nextAlert === undefined ? {} : { alertToken: nextAlert }),
        ...(nextPushToStart === undefined ? {} : { pushToStartToken: nextPushToStart }),
        ...(nextActivity === undefined ? {} : { activityToken: nextActivity }),
        environment,
        gatewayUrl,
        preferences,
        ...(context.auth === undefined ? {} : { owner: context.auth.credential }),
        updatedAt: this.now(),
      };

      this.devices = this.devices.filter((entry) => entry.deviceId !== deviceId);
      if (this.devices.length >= MAX_APNS_DEVICES) {
        const callerOwner = context.auth?.credential;
        const evictable = this.devices
          .filter((entry) => context.auth === undefined || entry.owner === callerOwner)
          .sort((a, b) => a.updatedAt - b.updatedAt);
        const needToEvict = this.devices.length - (MAX_APNS_DEVICES - 1);
        if (evictable.length < needToEvict) {
          throw new RpcError(
            "apns/capacity-exceeded",
            "Maximum registered APNs devices reached",
            {},
          );
        }
        const dropIds = new Set(evictable.slice(0, needToEvict).map((entry) => entry.deviceId));
        this.devices = this.devices.filter((entry) => !dropIds.has(entry.deviceId));
      }
      this.devices.push(next);
      this.save();
      for (const listener of this.changeListeners) listener(next);
      const resolvedHostId = this.hostId.trim();
      return {
        registered: true as const,
        devices: this.devices.length,
        ...(resolvedHostId.length > 0 ? { hostId: resolvedHostId } : {}),
      };
    });

    rpc.register("codexhost/apnsUnregister", (args, context) => {
      const input = requestOf<Record<string, unknown>>(args);
      const deviceId = typeof input.deviceId === "string" ? input.deviceId.trim() : "";
      if (deviceId.length === 0) {
        throw new RpcError("apns/invalid-registration", "deviceId is required", {});
      }
      const kept = this.devices.filter((entry) => {
        if (entry.deviceId !== deviceId) return true;
        if (context.auth !== undefined && entry.owner !== context.auth.credential) return true;
        return false;
      });
      if (kept.length !== this.devices.length) {
        this.devices = kept;
        this.save();
      }
      return { registered: false as const, devices: this.devices.length };
    });

    rpc.register("codexhost/apnsTest", async (args, context) => {
      const input = requestOf<Record<string, unknown>>(args);
      const deviceId = typeof input.deviceId === "string" ? input.deviceId.trim() : "";
      if (deviceId.length === 0) {
        throw new RpcError("apns/invalid-registration", "deviceId is required", {});
      }
      const device = this.devices.find((entry) => entry.deviceId === deviceId);
      if (
        device === undefined ||
        (context.auth !== undefined && device.owner !== context.auth.credential) ||
        !this.isDeviceAuthorized(device)
      ) {
        return { sent: 0, reason: "device_not_found" };
      }
      if (device.alertToken === undefined) {
        return { sent: 0, reason: "missing_alert_token" };
      }
      const result = await this.deliverAlertToDevice(device, {
        kind: "test",
        title: "通知测试",
        body: "这台设备可以正常接收通知。",
        tag: "codexhost-test",
      });
      return result.ok
        ? { sent: 1 }
        : { sent: 0, ...(result.reason ? { reason: result.reason } : {}) };
    });
  }

  /** Deliver a notification alert to every matching iOS device. */
  async notify(message: PushMessage): Promise<number> {
    const targets = this.devices.filter((device) => this.matchesAlertPreferences(device, message));
    if (targets.length === 0) return 0;
    let sent = 0;
    await Promise.all(
      targets.map(async (device) => {
        const result = await this.deliverAlertToDevice(device, message);
        if (result.ok) sent += 1;
      }),
    );
    return sent;
  }

  /** Send a Live Activity push payload to one device using either `activityToken` or `pushToStartToken`. */
  async sendLiveActivity(
    device: StoredApnsDevice,
    tokenField: "activityToken" | "pushToStartToken",
    aps: Record<string, unknown>,
  ): Promise<ApnsGatewayDeliveryResult> {
    const token = device[tokenField];
    if (token === undefined || !this.isDeviceAuthorized(device)) {
      return { ok: false, reason: "missing_token" };
    }
    const result = await this.postGateway(device.gatewayUrl, {
      deviceToken: token,
      environment: device.environment,
      pushType: "liveactivity",
      priority: 10,
      payload: { aps },
    });
    if (result.gone) {
      this.clearStaleToken(device.deviceId, tokenField, token);
    }
    return result;
  }

  private matchesAlertPreferences(device: StoredApnsDevice, message: PushMessage): boolean {
    if (!this.isDeviceAuthorized(device)) return false;
    if (!device.preferences.enabled || device.alertToken === undefined) return false;
    if (message.kind === "approval" || message.kind === "question") {
      return device.preferences.needsAttention;
    }
    if (message.kind === "turn" || message.kind === "error") {
      return device.preferences.taskFinished;
    }
    return true;
  }

  private async deliverAlertToDevice(
    device: StoredApnsDevice,
    message: PushMessage,
  ): Promise<ApnsGatewayDeliveryResult> {
    const token = device.alertToken;
    if (token === undefined) return { ok: false, reason: "missing_alert_token" };
    const rawHostName = this.hostNameProvider().trim();
    const title = device.preferences.hideTitles ? this.hostName : message.title;
    const subtitle =
      !device.preferences.hideTitles && rawHostName.length > 0 ? rawHostName : undefined;
    const interruptionLevel =
      message.kind === "approval" || message.kind === "question" ? "time-sensitive" : "active";
    const collapseSource = message.collapseId || message.tag;
    const collapseId = collapseSource ? apnsCollapseId(collapseSource) : undefined;

    const result = await this.postGateway(device.gatewayUrl, {
      deviceToken: token,
      environment: device.environment,
      pushType: "alert",
      ...(collapseId === undefined ? {} : { collapseId }),
      priority: 10,
      payload: {
        aps: {
          alert: {
            title,
            ...(subtitle === undefined ? {} : { subtitle }),
            body: message.body,
          },
          sound: "default",
          "interruption-level": interruptionLevel,
        },
        codexhost: {
          kind: message.kind,
          hostId: this.hostId,
          sessionId: message.sessionId ?? "",
          roomId: message.roomId ?? "",
        },
      },
    });
    if (result.gone) {
      this.clearStaleToken(device.deviceId, "alertToken", token);
    }
    return result;
  }

  private clearStaleToken(deviceId: string, field: ApnsTokenField, expectedToken: string): void {
    const current = this.devices.find((entry) => entry.deviceId === deviceId);
    if (current === undefined || current[field] !== expectedToken) return;
    delete current[field];
    current.updatedAt = this.now();
    this.save();
  }

  private parseGatewayResponse(status: number, rawBody: string): ApnsGatewayDeliveryResult {
    let parsed: { ok?: boolean; gone?: boolean; reason?: string; apnsId?: string } | undefined;
    try {
      parsed = JSON.parse(rawBody) as typeof parsed;
    } catch {
      parsed = undefined;
    }
    if (status >= 200 && status < 300 && parsed?.ok !== false) {
      return {
        ok: true,
        ...(typeof parsed?.apnsId === "string" ? { apnsId: parsed.apnsId } : {}),
      };
    }
    const gone = status === 410 || parsed?.gone === true;
    const reason =
      typeof parsed?.reason === "string" && parsed.reason.length > 0
        ? parsed.reason
        : `http_${String(status)}`;
    return { ok: false, ...(gone ? { gone: true } : {}), reason };
  }

  private async resolvePinnedAddress(
    parsedUrl: URL,
    options: { allowTunFakeIp?: boolean } = {},
  ): Promise<{ address: string; family: number } | undefined> {
    const bareHost = parsedUrl.hostname.replace(/^\[|\]$/gu, "");
    const ipFamily = isIP(bareHost);
    if (ipFamily !== 0) {
      return isPrivateOrLocalHostname(bareHost)
        ? undefined
        : { address: bareHost, family: ipFamily };
    }
    const resolver =
      this.resolveHostname ?? ((host: string) => dnsLookup(host, { all: true, verbatim: true }));
    const addresses = await resolver(bareHost);
    if (addresses.length === 0) return undefined;
    const allowTunFakeIp = options.allowTunFakeIp === true;
    for (const entry of addresses) {
      if (
        isPrivateOrLocalHostname(entry.address) &&
        !(allowTunFakeIp && isTunFakeIpAddress(entry.address))
      ) {
        return undefined;
      }
    }
    const first = addresses[0]!;
    return { address: first.address, family: first.family };
  }

  private postPinnedHttps(
    parsedUrl: URL,
    headers: Record<string, string>,
    payload: string,
    pinned: { address: string; family: number },
  ): Promise<ApnsGatewayDeliveryResult> {
    return new Promise((resolve) => {
      let settled = false;
      const done = (result: ApnsGatewayDeliveryResult): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(result);
      };
      // node:https never follows 3xx redirects; keep strict certificate and SNI checks pinned to the hostname.
      const req = httpsRequest(
        parsedUrl,
        {
          method: "POST",
          servername: parsedUrl.hostname,
          rejectUnauthorized: true,
          headers: {
            ...headers,
            "content-length": String(Buffer.byteLength(payload)),
          },
          lookup: (_host, opts, callback) => {
            if (typeof opts === "object" && opts.all) {
              callback(null, [pinned]);
              return;
            }
            callback(null, pinned.address, pinned.family);
          },
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (chunk: Buffer) => chunks.push(chunk));
          res.on("end", () => {
            const raw = Buffer.concat(chunks).toString("utf8");
            done(this.parseGatewayResponse(res.statusCode ?? 0, raw));
          });
          res.on("error", (error) => {
            done({ ok: false, reason: error.message });
          });
        },
      );
      const timer = setTimeout(() => {
        req.destroy(new Error("gateway_request_timeout"));
      }, this.timeoutMs);
      timer.unref?.();
      req.on("error", (error) => {
        done({ ok: false, reason: error.message || "gateway_request_failed" });
      });
      req.end(payload);
    });
  }

  private async postGateway(
    gatewayUrl: string,
    body: Record<string, unknown>,
  ): Promise<ApnsGatewayDeliveryResult> {
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(gatewayUrl);
    } catch {
      return { ok: false, reason: "invalid_gateway_url" };
    }
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (
      this.gatewayAuthToken !== undefined &&
      this.gatewayAuthOrigin !== undefined &&
      parsedUrl.origin === this.gatewayAuthOrigin
    ) {
      headers.authorization = `Bearer ${this.gatewayAuthToken}`;
    }
    const payload = JSON.stringify(body);
    try {
      if (
        !this.allowInsecureGatewayForTest &&
        (!this.customFetchProvided || this.resolveHostname)
      ) {
        if (isPrivateOrLocalHostname(parsedUrl.hostname)) {
          return { ok: false, reason: "gateway_address_blocked" };
        }
        // Permit TUN Fake-IP ranges (198.18.0.0/15, fd00::/8) only for the exact official default
        // gateway URL; custom gateway URLs remain restricted to non-private pinned addresses.
        const allowTunFakeIp = isOfficialDefaultGatewayUrl(parsedUrl);
        const pinned = await this.resolvePinnedAddress(parsedUrl, { allowTunFakeIp });
        if (pinned === undefined) {
          return { ok: false, reason: "gateway_address_blocked" };
        }
        if (!this.customFetchProvided) {
          return await this.postPinnedHttps(parsedUrl, headers, payload, pinned);
        }
      }
    } catch (error) {
      return {
        ok: false,
        reason: error instanceof Error ? error.message : "gateway_lookup_failed",
      };
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    timer.unref?.();
    try {
      const response = await this.fetchImpl(gatewayUrl, {
        method: "POST",
        headers,
        body: payload,
        redirect: "error",
        signal: controller.signal,
      });
      const rawBody = await response.text().catch(() => "");
      return this.parseGatewayResponse(response.status, rawBody);
    } catch (error) {
      return {
        ok: false,
        reason: error instanceof Error ? error.message : "gateway_request_failed",
      };
    } finally {
      clearTimeout(timer);
    }
  }
}

export interface WebNotificationStack {
  readonly push: PushNotifier;
  readonly apns: ApnsPushNotifier;
  readonly liveActivity: ApnsLiveActivityTracker | undefined;
  readonly shellStream: ShellNotificationStream;
  setGroupMemberLookup(
    lookup: (sessionId: string) => Promise<GroupMemberMuteDecision> | GroupMemberMuteDecision,
  ): void;
  notifyGroupVisibilityChanged(): void;
  watchPeer(
    hostId: string,
    realtime: NonNullable<ChHostClient["realtime"]>,
    extensionNotificationGrant?: () => object | undefined,
  ): { close(): void };
  register(rpc: RpcRegistry): void;
  close(): void;
}

function readApnsGatewayConfig(data: DataDir): { authToken?: string; gatewayOrigin?: string } {
  const filePath = data.path(GATEWAY_CONFIG_FILE);
  try {
    const stat = statSync(filePath);
    if (process.platform !== "win32" && (stat.mode & 0o077) !== 0) {
      console.warn(`[apns] ignoring ${GATEWAY_CONFIG_FILE} with permissions wider than 0600`);
      return {};
    }
  } catch {
    return {};
  }
  const raw = data.readJson<unknown>(GATEWAY_CONFIG_FILE, undefined);
  if (!isRecord(raw)) return {};
  const authToken =
    typeof raw.authToken === "string" && raw.authToken.trim().length > 0
      ? raw.authToken.trim()
      : undefined;
  if (authToken === undefined) return {};
  let gatewayOrigin = DEFAULT_APNS_GATEWAY_ORIGIN;
  if (typeof raw.gatewayUrl === "string" && raw.gatewayUrl.trim().length > 0) {
    try {
      gatewayOrigin = new URL(validateGatewayUrl(raw.gatewayUrl, false)).origin;
    } catch {
      console.warn(`[apns] ignoring ${GATEWAY_CONFIG_FILE} with invalid gatewayUrl`);
      return {};
    }
  }
  return { authToken, gatewayOrigin };
}

/** Composes Web Push, APNs alerts, Live Activity tracking, and Host realtime subscriptions. */
export function createWebNotificationStack(options: {
  data: DataDir;
  events: EventHub;
  realtime?: ChHostClient["realtime"] | undefined;
  accessTokens?: AccessTokenStore | undefined;
  localCredential: string;
  hostId: () => string;
  hostName: () => string;
  gatewayAuthToken?: string | undefined;
  gatewayAuthOrigin?: string | undefined;
  fetchImpl?: typeof fetch | undefined;
  shellStream?: ShellNotificationStream | undefined;
  muteGroupMemberNotifications?: (() => Promise<boolean> | boolean) | undefined;
  isGroupMemberSession?:
    ((sessionId: string) => Promise<GroupMemberMuteDecision> | GroupMemberMuteDecision) | undefined;
}): WebNotificationStack {
  const { data, events, realtime, accessTokens, localCredential, hostId, hostName } = options;
  const push = new PushNotifier(data, undefined, { hostId, hostName });
  const shellStream = options.shellStream ?? new ShellNotificationStream();
  const isOwnerValid =
    accessTokens === undefined
      ? undefined
      : (owner: string) => owner === localCredential || accessTokens.has(owner);
  const gatewayConfig =
    options.gatewayAuthToken === undefined ? readApnsGatewayConfig(data) : undefined;
  const gatewayAuthToken = options.gatewayAuthToken ?? gatewayConfig?.authToken;
  const gatewayAuthOrigin = options.gatewayAuthOrigin ?? gatewayConfig?.gatewayOrigin;
  const apns = new ApnsPushNotifier(data, {
    hostId,
    hostName,
    ...(isOwnerValid === undefined ? {} : { isOwnerValid }),
    ...(gatewayAuthToken === undefined ? {} : { gatewayAuthToken }),
    ...(gatewayAuthOrigin === undefined ? {} : { gatewayAuthOrigin }),
    ...(options.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl }),
  });
  if (accessTokens !== undefined && isOwnerValid !== undefined) {
    push.retainOwners(isOwnerValid);
    apns.retainOwners(isOwnerValid);
    accessTokens.onRevoked((id) => {
      push.dropOwner(id);
      apns.dropOwner(id);
      shellStream.revokeCredential(id);
    });
  }
  const onNotification = (message: PushMessage, meta: ChNotificationMeta): void => {
    events.emit("codexhost/notification", { ...message, eventId: meta.eventId });
    shellStream.publish(meta.eventId, message);
  };
  const hasListeners = (): boolean => events.clientCount > 0 || shellStream.hasDemand;
  let groupMemberLookup = options.isGroupMemberSession;
  const isGroupMemberSession = (
    sessionId: string,
  ): Promise<GroupMemberMuteDecision> | GroupMemberMuteDecision =>
    groupMemberLookup ? groupMemberLookup(sessionId) : false;
  const watchers = new Set<ChPushNotifications>();
  const liveActivity = realtime ? new ApnsLiveActivityTracker(realtime, apns) : undefined;
  const localNotifications = realtime
    ? new ChPushNotifications(realtime, push, {
        apns,
        hostId,
        hostName,
        ...(options.muteGroupMemberNotifications !== undefined
          ? { muteGroupMemberNotifications: options.muteGroupMemberNotifications }
          : {}),
        isGroupMemberSession,
        onInteractions: (update) => liveActivity?.syncInteractions(update),
        onNotification,
        hasListeners,
      })
    : undefined;
  if (localNotifications) watchers.add(localNotifications);
  return {
    push,
    apns,
    liveActivity,
    shellStream,
    setGroupMemberLookup: (lookup) => {
      groupMemberLookup = lookup;
    },
    notifyGroupVisibilityChanged: () => {
      for (const watcher of watchers) watcher.notifyGroupVisibilityChanged();
    },
    watchPeer: (peerHostId, peerRealtime, extensionNotificationGrant) => {
      const watcher = new ChPushNotifications(peerRealtime, push, {
        apns,
        hostId,
        hostName,
        ...(options.muteGroupMemberNotifications !== undefined
          ? { muteGroupMemberNotifications: options.muteGroupMemberNotifications }
          : {}),
        isGroupMemberSession,
        onNotification,
        hasListeners,
        sessionId: (threadId) => remoteSessionId(peerHostId, threadId),
        roomId: (roomId) => remoteGroupRoomId(peerHostId, roomId),
        peerExtensions:
          realtime && extensionNotificationGrant
            ? {
                sourceHostId: peerHostId,
                grant: extensionNotificationGrant,
                async notify(event) {
                  try {
                    await realtime.request(PEER_EXTENSION_NOTIFICATION_METHOD, event);
                  } catch {
                    // A disconnected or older local Host must not block other deliveries.
                  }
                },
              }
            : undefined,
      });
      watchers.add(watcher);
      return {
        close: () => {
          watchers.delete(watcher);
          watcher.close();
        },
      };
    },
    register: (rpc) => {
      push.register(rpc);
      apns.register(rpc);
    },
    close: () => {
      watchers.clear();
      localNotifications?.close();
      liveActivity?.close();
      shellStream.close();
    },
  };
}
