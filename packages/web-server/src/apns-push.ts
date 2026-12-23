/**
 * iOS APNs lock-screen alerts and Live Activity push delivery via Relay v2 APNs gateway.
 *
 * Persists registered iOS devices in `apns-devices.json` with `0600` permissions, enforces
 * per-owner credential isolation, filters notifications by user preferences, and clears
 * stale tokens when the APNs gateway reports `gone: true` (HTTP 410).
 */

import type { ChHostClient } from "./ch-host-client.ts";
import type { AccessTokenStore } from "./access-tokens.ts";
import { ChPushNotifications } from "./ch-push-notifications.ts";
import { remoteGroupRoomId } from "./groups.ts";
import { PushNotifier, type PushMessage } from "./push.ts";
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

export const DEFAULT_APNS_GATEWAY_URL = "https://app.chost.dev/v2/push/apns";
const DEVICES_FILE = "apns-devices.json";
const MAX_APNS_DEVICES = 32;
const HEX_TOKEN_RE = /^[0-9a-fA-F]{64,256}$/u;
const REQUEST_TIMEOUT_MS = 10_000;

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
      `${fieldName} must be 64-256 hex characters`,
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
  private readonly timeoutMs: number;
  private readonly gatewayAuthToken: string | undefined;
  private readonly allowInsecureGatewayForTest: boolean;
  private readonly now: () => number;
  private readonly changeListeners = new Set<(device: StoredApnsDevice) => void>();

  constructor(
    private readonly data: DataDir,
    options: ApnsPushNotifierOptions = {},
  ) {
    this.hostIdProvider = options.hostId ?? (() => "");
    this.hostNameProvider = options.hostName ?? (() => "CodexHost");
    this.isOwnerValid = options.isOwnerValid;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.timeoutMs = options.timeoutMs ?? REQUEST_TIMEOUT_MS;
    this.gatewayAuthToken = options.gatewayAuthToken;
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
        this.devices.sort((a, b) => a.updatedAt - b.updatedAt);
        this.devices.splice(0, this.devices.length - (MAX_APNS_DEVICES - 1));
      }
      this.devices.push(next);
      this.save();
      for (const listener of this.changeListeners) listener(next);
      return { registered: true as const, devices: this.devices.length };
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
    const title = device.preferences.hideTitles ? this.hostName : message.title;
    const interruptionLevel =
      message.kind === "approval" || message.kind === "question" ? "time-sensitive" : "active";
    const collapseId =
      typeof message.tag === "string" && message.tag.length > 0
        ? message.tag.slice(0, 64)
        : undefined;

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

  private async postGateway(
    gatewayUrl: string,
    body: Record<string, unknown>,
  ): Promise<ApnsGatewayDeliveryResult> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    timer.unref?.();
    try {
      const response = await this.fetchImpl(gatewayUrl, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(this.gatewayAuthToken ? { authorization: `Bearer ${this.gatewayAuthToken}` } : {}),
        },
        body: JSON.stringify(body),
        redirect: "error",
        signal: controller.signal,
      });
      const parsed = (await response.json().catch(() => undefined)) as
        { ok?: boolean; gone?: boolean; reason?: string; apnsId?: string } | undefined;
      if (response.ok && parsed?.ok !== false) {
        return {
          ok: true,
          ...(typeof parsed?.apnsId === "string" ? { apnsId: parsed.apnsId } : {}),
        };
      }
      const gone = response.status === 410 || parsed?.gone === true;
      const reason =
        typeof parsed?.reason === "string" && parsed.reason.length > 0
          ? parsed.reason
          : `http_${String(response.status)}`;
      return { ok: false, ...(gone ? { gone: true } : {}), reason };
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
  watchPeer(hostId: string, realtime: NonNullable<ChHostClient["realtime"]>): { close(): void };
  register(rpc: RpcRegistry): void;
  close(): void;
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
}): WebNotificationStack {
  const { data, events, realtime, accessTokens, localCredential, hostId, hostName } = options;
  const push = new PushNotifier(data);
  const isOwnerValid =
    accessTokens === undefined
      ? undefined
      : (owner: string) => owner === localCredential || accessTokens.has(owner);
  const apns = new ApnsPushNotifier(data, {
    hostId,
    hostName,
    ...(isOwnerValid === undefined ? {} : { isOwnerValid }),
  });
  if (accessTokens !== undefined && isOwnerValid !== undefined) {
    push.retainOwners(isOwnerValid);
    apns.retainOwners(isOwnerValid);
    accessTokens.onRevoked((id) => {
      push.dropOwner(id);
      apns.dropOwner(id);
    });
  }
  const onNotification = (message: PushMessage): void => {
    events.emit("codexhost/notification", message);
  };
  const hasListeners = (): boolean => events.clientCount > 0;
  const liveActivity = realtime ? new ApnsLiveActivityTracker(realtime, apns) : undefined;
  const localNotifications = realtime
    ? new ChPushNotifications(realtime, push, {
        apns,
        onInteractions: (update) => liveActivity?.syncInteractions(update),
        onNotification,
        hasListeners,
      })
    : undefined;
  return {
    push,
    apns,
    liveActivity,
    watchPeer: (peerHostId, peerRealtime) =>
      new ChPushNotifications(peerRealtime, push, {
        apns,
        onNotification,
        hasListeners,
        sessionId: (threadId) => remoteSessionId(peerHostId, threadId),
        roomId: (roomId) => remoteGroupRoomId(peerHostId, roomId),
      }),
    register: (rpc) => {
      push.register(rpc);
      apns.register(rpc);
    },
    close: () => {
      localNotifications?.close();
      liveActivity?.close();
    },
  };
}
