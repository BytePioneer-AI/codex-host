/**
 * Desktop notifications for the Electron shell: persisted enable flag and
 * reminder mode, real system permission state, rate-limited delivery, click
 * routing back to the session, and the application icon unread badge.
 *
 * macOS delivers through the `UNUserNotificationCenter` Node-API bridge;
 * Windows and Linux use Electron `Notification` (Windows under the
 * `com.codexhost.shell` AppUserModelID).
 */

import { execFile } from "node:child_process";
import { mkdirSync, promises as fsp, readFileSync } from "node:fs";
import path from "node:path";

import type {
  Notification as ElectronNotification,
  NotificationConstructorOptions,
} from "electron";

import {
  SHELL_BUNDLE_ID,
  type NativeNotificationController,
  type NotificationClickPayload,
  type NotificationMode,
  type NotificationPermissionState,
  type NotificationSendPayload,
  type NotificationStatePayload,
  type ShellCoreHostContext,
} from "../../shared/contracts.js";
import type { MacosBridge } from "./macos-bridge.js";

export const NOTIFICATIONS_FILE = "desktop-shell-notifications-v1.json";
export const NOTIFICATION_CLICK_CHANNEL = "codexhost://notification-click";
export const WINDOWS_APP_USER_MODEL_ID = SHELL_BUNDLE_ID;
export const MACOS_NOTIFICATION_SETTINGS_URL =
  "x-apple.systempreferences:com.apple.Notifications-Settings.extension";
export const WINDOWS_NOTIFICATION_SETTINGS_URL = "ms-settings:notifications";

const MAX_TITLE_CHARS = 200;
const MAX_BODY_CHARS = 500;
const MAX_TAG_CHARS = 512;
const MAX_SESSION_ID_CHARS = 512;
const MAX_ROOM_ID_CHARS = 512;
export const RATE_LIMIT_WINDOW_MS = 5_000;
export const RATE_LIMIT_MAX_SENDS = 10;
export const SAME_TAG_WINDOW_MS = 1_000;
const MAX_RETAINED_NOTIFICATIONS = 32;

export interface NotificationRecord {
  enabled: boolean;
  mode: NotificationMode;
}

export interface SanitizedNotification {
  title: string;
  body: string;
  tag: string | null;
  sessionId: string | null;
  roomId: string | null;
}

/** Unknown or missing modes fall back to `banner` so a downgrade never turns reminders off. */
export function parseNotificationMode(raw: unknown): NotificationMode {
  return raw === "badge" || raw === "both" ? raw : "banner";
}

export function loadNotificationRecord(dataDir: string): NotificationRecord {
  try {
    const parsed: unknown = JSON.parse(
      readFileSync(path.join(dataDir, NOTIFICATIONS_FILE), "utf8"),
    );
    if (
      parsed &&
      typeof parsed === "object" &&
      typeof (parsed as { enabled?: unknown }).enabled === "boolean"
    ) {
      const record = parsed as { enabled: boolean; mode?: unknown };
      return { enabled: record.enabled, mode: parseNotificationMode(record.mode) };
    }
  } catch {}
  return { enabled: false, mode: "banner" };
}

/** Writes the record atomically (temp file `0o600` + fsync + rename). */
export async function persistNotificationRecord(
  dataDir: string,
  record: NotificationRecord,
): Promise<string> {
  mkdirSync(dataDir, { recursive: true });
  const target = path.join(dataDir, NOTIFICATIONS_FILE);
  const temp = path.join(dataDir, `.${NOTIFICATIONS_FILE}.${process.pid}.${Date.now()}.tmp`);
  const handle = await fsp.open(temp, "wx", 0o600);
  try {
    await handle.writeFile(`${JSON.stringify({ enabled: record.enabled, mode: record.mode })}\n`);
    await handle.sync();
  } finally {
    await handle.close();
  }
  try {
    await fsp.rename(temp, target);
  } catch (error) {
    await fsp.rm(temp, { force: true }).catch(() => {});
    throw error;
  }
  return target;
}

export function truncateChars(value: string, maxChars: number): string {
  const chars = Array.from(value.trim());
  return chars.length <= maxChars ? chars.join("") : chars.slice(0, maxChars).join("");
}

function optionalText(value: unknown, maxChars: number): string | null {
  if (typeof value !== "string") return null;
  const truncated = truncateChars(value, maxChars);
  return truncated.length > 0 ? truncated : null;
}

export function sanitizeNotificationPayload(
  payload: NotificationSendPayload,
): SanitizedNotification | null {
  const title =
    typeof payload?.title === "string" ? truncateChars(payload.title, MAX_TITLE_CHARS) : "";
  const body = typeof payload?.body === "string" ? truncateChars(payload.body, MAX_BODY_CHARS) : "";
  if (title.length === 0 && body.length === 0) return null;
  return {
    title,
    body,
    tag: optionalText(payload.tag, MAX_TAG_CHARS),
    sessionId: optionalText(payload.sessionId, MAX_SESSION_ID_CHARS),
    roomId: optionalText(payload.roomId, MAX_ROOM_ID_CHARS),
  };
}

export function sanitizeClickPayload(raw: unknown): NotificationClickPayload {
  const record = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const sessionId = optionalText(record.sessionId, MAX_SESSION_ID_CHARS);
  const roomId = optionalText(record.roomId, MAX_ROOM_ID_CHARS);
  return {
    ...(sessionId !== null ? { sessionId } : {}),
    ...(roomId !== null ? { roomId } : {}),
  };
}

function normalizeBadgeCount(count: unknown): number {
  if (typeof count !== "number" || !Number.isFinite(count) || count <= 0) return 0;
  return Math.min(Math.floor(count), Number.MAX_SAFE_INTEGER);
}

/** Pure enable/mode/badge/rate-limit state machine. */
export class NotificationState {
  private enabledValue: boolean;
  private modeValue: NotificationMode;
  private badgeCount = 0;
  private readonly recentSends: number[] = [];
  private readonly lastSendByTag = new Map<string, number>();

  constructor(record: NotificationRecord) {
    this.enabledValue = record.enabled;
    this.modeValue = record.mode;
  }

  get enabled(): boolean {
    return this.enabledValue;
  }

  get mode(): NotificationMode {
    return this.modeValue;
  }

  record(): NotificationRecord {
    return { enabled: this.enabledValue, mode: this.modeValue };
  }

  /** System banners are shown for every mode except `badge`. */
  get bannerEnabled(): boolean {
    return this.enabledValue && this.modeValue !== "badge";
  }

  /** The icon badge reflects unread sessions for every mode except `banner`. */
  get badgeEnabled(): boolean {
    return this.enabledValue && this.modeValue !== "banner";
  }

  get effectiveBadgeCount(): number {
    return this.badgeEnabled ? this.badgeCount : 0;
  }

  setBadgeCount(count: unknown): number {
    this.badgeCount = normalizeBadgeCount(count);
    return this.effectiveBadgeCount;
  }

  setEnabled(enabled: boolean): boolean {
    const changed = this.enabledValue !== enabled;
    this.enabledValue = enabled;
    if (!enabled) this.badgeCount = 0;
    return changed;
  }

  setMode(mode: NotificationMode): boolean {
    const changed = this.modeValue !== mode;
    this.modeValue = mode;
    if (mode === "banner") this.badgeCount = 0;
    return changed;
  }

  /**
   * Allows at most 10 banners per rolling 5 s window and drops repeats of the
   * same tag within 1 s. Never allows a banner while banners are disabled.
   */
  tryAcquireSendSlot(nowMs: number, tag: string | null = null): boolean {
    if (!this.bannerEnabled) return false;
    while (this.recentSends.length > 0 && nowMs - this.recentSends[0]! >= RATE_LIMIT_WINDOW_MS) {
      this.recentSends.shift();
    }
    for (const [key, at] of this.lastSendByTag) {
      if (nowMs - at >= SAME_TAG_WINDOW_MS) this.lastSendByTag.delete(key);
    }
    if (this.recentSends.length >= RATE_LIMIT_MAX_SENDS) return false;
    if (tag !== null && this.lastSendByTag.has(tag)) return false;
    this.recentSends.push(nowMs);
    if (tag !== null) this.lastSendByTag.set(tag, nowMs);
    return true;
  }
}

// --------------------------------------------------------------------------
// Platform backends
// --------------------------------------------------------------------------

export interface NotificationPlatform {
  readonly badgeSupported: boolean;
  readonly settingsUrl: string | null;
  /** Prepares OS registration before the first permission request/enable (Windows AUMID). */
  prepare(): void;
  getPermission(): Promise<NotificationPermissionState>;
  requestPermission(): Promise<NotificationPermissionState>;
  show(notification: SanitizedNotification): Promise<void>;
  installClickHandler(onClick: (payload: NotificationClickPayload) => void): void;
  dispose(): void;
}

export function createMacosNotificationPlatform(bridge: MacosBridge): NotificationPlatform {
  return {
    badgeSupported: true,
    settingsUrl: MACOS_NOTIFICATION_SETTINGS_URL,
    prepare() {},
    getPermission: () => bridge.getNotificationPermission(),
    requestPermission: () => bridge.requestNotificationPermission(),
    show: (notification) => bridge.showNotification(notification),
    installClickHandler(onClick) {
      bridge.installNotificationDelegate(onClick);
    },
    dispose() {},
  };
}

export interface ElectronNotificationPlatformDeps {
  platform: NodeJS.Platform;
  Notification: {
    new (options?: NotificationConstructorOptions): ElectronNotification;
    isSupported(): boolean;
  };
  setAppUserModelId?(id: string): void;
  /** Registers the AUMID display name/icon under HKCU so toasts work without a Start Menu shortcut. */
  registerWindowsAumid?(): void;
  iconPath?: string | null;
}

/** Windows/Linux backend built on Electron `Notification`. */
export function createElectronNotificationPlatform(
  deps: ElectronNotificationPlatformDeps,
): NotificationPlatform {
  const isWindows = deps.platform === "win32";
  const retained = new Set<ElectronNotification>();
  let onClick: ((payload: NotificationClickPayload) => void) | null = null;
  let prepared = false;
  const supported = () => {
    try {
      return deps.Notification.isSupported();
    } catch {
      return false;
    }
  };
  const release = (notification: ElectronNotification) => {
    retained.delete(notification);
    notification.removeAllListeners();
  };

  return {
    badgeSupported: isWindows,
    settingsUrl: isWindows ? WINDOWS_NOTIFICATION_SETTINGS_URL : null,
    prepare() {
      if (!isWindows || prepared) return;
      prepared = true;
      deps.setAppUserModelId?.(WINDOWS_APP_USER_MODEL_ID);
      deps.registerWindowsAumid?.();
    },
    getPermission: async () => (supported() ? "granted" : "unsupported"),
    requestPermission: async () => (supported() ? "granted" : "unsupported"),
    async show(notification) {
      if (!supported()) throw new Error("Desktop notifications are not supported on this system");
      const instance = new deps.Notification({
        title: notification.title || "CodexHost",
        body: notification.body,
        silent: false,
        ...(deps.iconPath ? { icon: deps.iconPath } : {}),
      });
      const click = sanitizeClickPayload({
        sessionId: notification.sessionId,
        roomId: notification.roomId,
      });
      // Keep a strong reference until the toast is dismissed so its click handler survives GC.
      retained.add(instance);
      while (retained.size > MAX_RETAINED_NOTIFICATIONS) {
        const oldest = retained.values().next().value;
        if (!oldest) break;
        release(oldest);
      }
      instance.on("click", () => {
        release(instance);
        onClick?.(click);
      });
      instance.on("close", () => release(instance));
      instance.on("failed", () => release(instance));
      instance.show();
    },
    installClickHandler(handler) {
      onClick = handler;
    },
    dispose() {
      for (const notification of [...retained]) release(notification);
      onClick = null;
    },
  };
}

/** Registers `HKCU\Software\Classes\AppUserModelId\com.codexhost.shell` (best effort, async). */
export function registerWindowsAumidViaReg(iconPath: string | null): void {
  const key = `HKCU\\Software\\Classes\\AppUserModelId\\${WINDOWS_APP_USER_MODEL_ID}`;
  const add = (name: string, value: string) =>
    execFile(
      "reg.exe",
      ["add", key, "/v", name, "/t", "REG_SZ", "/d", value, "/f"],
      { windowsHide: true },
      () => {},
    );
  add("DisplayName", "CodexHost");
  if (iconPath) add("IconUri", iconPath);
}

export function createUnsupportedNotificationPlatform(): NotificationPlatform {
  return {
    badgeSupported: false,
    settingsUrl: null,
    prepare() {},
    getPermission: async () => "unsupported",
    requestPermission: async () => "unsupported",
    show: async () => {
      throw new Error("Desktop notifications are not supported on this system");
    },
    installClickHandler() {},
    dispose() {},
  };
}

// --------------------------------------------------------------------------
// Controller
// --------------------------------------------------------------------------

export interface NotificationControllerDeps {
  platform: NotificationPlatform;
  /** Shows `count` on the application icon (Dock / taskbar / tray); `0` clears it. */
  applyBadge(count: number): void;
  openExternal(url: string): Promise<void>;
  /** Called after enable/mode changes (for example to sync the macOS Dock policy). */
  onSettingsChanged?(record: NotificationRecord): void;
  now?(): number;
}

export interface NotificationController extends NativeNotificationController {
  readonly effectiveBadgeCount: number;
  /** Resolves once every scheduled settings write has finished (for shutdown and tests). */
  whenPersisted(): Promise<void>;
}

export function createNotificationController(
  ctx: Pick<ShellCoreHostContext, "dataDir" | "activateMainWindow" | "emitToMainRenderer">,
  deps: NotificationControllerDeps,
): NotificationController {
  const { platform } = deps;
  const now = deps.now ?? Date.now;
  const state = new NotificationState(loadNotificationRecord(ctx.dataDir));
  let pendingClick: NotificationClickPayload | null = null;
  let lastPersisted: string = JSON.stringify(state.record());
  let persistChain: Promise<void> = Promise.resolve();

  const schedulePersist = () => {
    persistChain = persistChain.then(async () => {
      const record = state.record();
      const serialized = JSON.stringify(record);
      if (serialized === lastPersisted) return;
      try {
        await persistNotificationRecord(ctx.dataDir, record);
        lastPersisted = serialized;
      } catch (error) {
        console.error("CodexHost: could not save desktop shell notification state", error);
      }
    });
  };

  const syncBadge = () => {
    if (platform.badgeSupported) deps.applyBadge(state.effectiveBadgeCount);
  };

  const settingsChanged = () => {
    schedulePersist();
    deps.onSettingsChanged?.(state.record());
  };

  const queryPermission = async (): Promise<NotificationPermissionState> => {
    try {
      return await platform.getPermission();
    } catch {
      return "unsupported";
    }
  };

  platform.prepare();

  platform.installClickHandler((raw) => {
    pendingClick = sanitizeClickPayload(raw);
    ctx.activateMainWindow("show");
    // The live page pulls the click through `takePendingClick()`; the payload is a hint only.
    ctx.emitToMainRenderer(NOTIFICATION_CLICK_CHANNEL, pendingClick);
  });

  return {
    get effectiveBadgeCount() {
      return state.effectiveBadgeCount;
    },

    whenPersisted() {
      return persistChain;
    },

    async getState(): Promise<NotificationStatePayload> {
      const permission = await queryPermission();
      return {
        enabled: state.enabled,
        permission,
        mode: state.mode,
        badgeSupported: platform.badgeSupported,
      };
    },

    async requestPermission() {
      platform.prepare();
      return platform.requestPermission();
    },

    async setEnabled(enabled) {
      const value = enabled === true;
      if (value) platform.prepare();
      if (state.setEnabled(value)) {
        if (!value) syncBadge();
        settingsChanged();
      }
      return value;
    },

    async setMode(mode) {
      const parsed = parseNotificationMode(mode);
      if (state.setMode(parsed)) {
        if (parsed === "banner") syncBadge();
        settingsChanged();
      }
      return parsed;
    },

    async setBadgeCount(count) {
      const active = state.badgeEnabled;
      state.setBadgeCount(count);
      syncBadge();
      return active;
    },

    async send(payload) {
      const sanitized = sanitizeNotificationPayload(payload);
      if (!sanitized) return false;
      const previewBadge = state.badgeEnabled && payload.kind === "test";
      if (!state.bannerEnabled && !previewBadge) return false;
      if ((await queryPermission()) !== "granted") return false;
      const allowed = state.tryAcquireSendSlot(now(), sanitized.tag);
      if (!allowed && !previewBadge) return false;
      if (allowed) await platform.show(sanitized);
      if (previewBadge && platform.badgeSupported) {
        deps.applyBadge(1);
        return true;
      }
      return allowed;
    },

    async openSettings() {
      if (!platform.settingsUrl)
        throw new Error("Notification settings are not available on this system");
      await deps.openExternal(platform.settingsUrl);
    },

    takePendingClick() {
      const click = pendingClick;
      pendingClick = null;
      return click;
    },

    dispose() {
      platform.dispose();
    },
  };
}
