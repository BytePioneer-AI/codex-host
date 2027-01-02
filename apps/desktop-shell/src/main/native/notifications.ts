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
import { randomUUID } from "node:crypto";
import { mkdirSync, promises as fsp, readFileSync } from "node:fs";
import path from "node:path";

import type {
  Notification as ElectronNotification,
  NotificationConstructorOptions,
} from "electron";

import {
  BUILTIN_NOTIFICATION_SOUNDS,
  DEFAULT_NOTIFICATION_SOUND,
  DEFAULT_NOTIFICATION_SOUND_VOLUME,
  SHELL_BUNDLE_ID,
  type BadgeSession,
  type BuiltinNotificationSound,
  type LiveActivityStatePayload,
  type NativeNotificationController,
  type NotificationClickPayload,
  type NotificationMode,
  type NotificationPermissionState,
  type NotificationSendPayload,
  type NotificationSoundConfig,
  type NotificationSoundPatch,
  type NotificationSoundPreset,
  type NotificationStatePayload,
  type ShellCoreHostContext,
} from "../../shared/contracts.js";
import type { LiveActivityController } from "./live-activity.js";
import type { MacosBridge } from "./macos-bridge.js";
import {
  isBuiltinNotificationSound,
  isMediaNotificationSound,
  normalizeNotificationSoundVolume,
  parseNotificationSoundPreset,
  sanitizeCustomSoundPath,
  type NotificationSoundPlayer,
} from "./notification-sound.js";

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
const MAX_EVENT_ID_CHARS = 128;
const EVENT_ID_PATTERN = /^[\x21-\x7e]{1,128}$/u;
export const RATE_LIMIT_WINDOW_MS = 5_000;
export const RATE_LIMIT_MAX_SENDS = 10;
export const SAME_TAG_WINDOW_MS = 1_000;
export const EVENT_ID_DEDUP_WINDOW_MS = 60_000;
export const EVENT_ID_DEDUP_MAX_ENTRIES = 256;
const MAX_RETAINED_NOTIFICATIONS = 32;

export interface NotificationRecord {
  enabled: boolean;
  mode: NotificationMode;
  sound: NotificationSoundPreset;
  soundVolume: number;
  customSoundPath: string | null;
  liveActivityEnabled?: boolean;
}

export interface SanitizedNotification {
  title: string;
  body: string;
  eventId?: string;
  tag: string | null;
  sessionId: string | null;
  roomId: string | null;
  silent?: boolean;
}

/** Unknown or missing modes fall back to `banner` so a downgrade never turns reminders off. */
export function parseNotificationMode(raw: unknown): NotificationMode {
  return raw === "badge" || raw === "both" ? raw : "banner";
}

// Saved synthesized presets predate the platform-specific Codex menu.
const LEGACY_SOUNDS = new Map<string, BuiltinNotificationSound>([
  ["chime", "default"],
  ["bell", "classic"],
  ["ping", "Ping"],
  ["pop", "Pop"],
  ["drop", "Tink"],
]);

function restoreSound(
  raw: unknown,
  presets: readonly BuiltinNotificationSound[],
): NotificationSoundPreset {
  const legacy = typeof raw === "string" ? LEGACY_SOUNDS.get(raw) : undefined;
  const preset = legacy ?? parseNotificationSoundPreset(raw);
  return isBuiltinNotificationSound(preset) && !presets.includes(preset)
    ? DEFAULT_NOTIFICATION_SOUND
    : preset;
}

export function loadNotificationRecord(
  dataDir: string,
  presets: readonly BuiltinNotificationSound[] = BUILTIN_NOTIFICATION_SOUNDS,
): NotificationRecord {
  try {
    const parsed: unknown = JSON.parse(
      readFileSync(path.join(dataDir, NOTIFICATIONS_FILE), "utf8"),
    );
    if (
      parsed &&
      typeof parsed === "object" &&
      typeof (parsed as { enabled?: unknown }).enabled === "boolean"
    ) {
      const record = parsed as {
        enabled: boolean;
        mode?: unknown;
        sound?: unknown;
        soundVolume?: unknown;
        customSoundPath?: unknown;
        liveActivityEnabled?: unknown;
      };
      return {
        enabled: record.enabled,
        mode: parseNotificationMode(record.mode),
        sound: restoreSound(record.sound, presets),
        soundVolume: normalizeNotificationSoundVolume(record.soundVolume),
        customSoundPath: sanitizeCustomSoundPath(record.customSoundPath),
        ...(typeof record.liveActivityEnabled === "boolean"
          ? { liveActivityEnabled: record.liveActivityEnabled }
          : {}),
      };
    }
  } catch {}
  return {
    enabled: false,
    mode: "banner",
    sound: DEFAULT_NOTIFICATION_SOUND,
    soundVolume: DEFAULT_NOTIFICATION_SOUND_VOLUME,
    customSoundPath: null,
  };
}

/** Writes the record atomically (temp file `0o600` + fsync + rename). */
export async function persistNotificationRecord(
  dataDir: string,
  record: NotificationRecord,
): Promise<string> {
  mkdirSync(dataDir, { recursive: true });
  const target = path.join(dataDir, NOTIFICATIONS_FILE);
  const temp = path.join(dataDir, `.${NOTIFICATIONS_FILE}.${process.pid}.${randomUUID()}.tmp`);
  const handle = await fsp.open(temp, "wx", 0o600);
  try {
    await handle.writeFile(
      `${JSON.stringify({
        enabled: record.enabled,
        mode: record.mode,
        sound: record.sound,
        soundVolume: record.soundVolume,
        customSoundPath: record.customSoundPath,
        ...(typeof record.liveActivityEnabled === "boolean"
          ? { liveActivityEnabled: record.liveActivityEnabled }
          : {}),
      })}\n`,
    );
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

function optionalEventId(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_EVENT_ID_CHARS) return undefined;
  return EVENT_ID_PATTERN.test(trimmed) ? trimmed : undefined;
}

export function sanitizeNotificationPayload(
  payload: NotificationSendPayload,
): SanitizedNotification | null {
  const title =
    typeof payload?.title === "string" ? truncateChars(payload.title, MAX_TITLE_CHARS) : "";
  const body = typeof payload?.body === "string" ? truncateChars(payload.body, MAX_BODY_CHARS) : "";
  if (title.length === 0 && body.length === 0) return null;
  const eventId = optionalEventId(payload.eventId);
  return {
    title,
    body,
    ...(eventId !== undefined ? { eventId } : {}),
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

/** Pure enable/mode/sound/badge/rate-limit state machine. */
export class NotificationState {
  private enabledValue: boolean;
  private modeValue: NotificationMode;
  private soundValue: NotificationSoundPreset;
  private soundVolumeValue: number;
  private customSoundPathValue: string | null;
  private liveActivityEnabledValue: boolean;
  private liveActivityExplicitlySet: boolean;
  private badgeCount = 0;
  private readonly recentSends: number[] = [];
  private readonly lastSendByTag = new Map<string, number>();
  private readonly recentEventIds = new Map<string, number>();

  constructor(
    record: Pick<NotificationRecord, "enabled" | "mode"> &
      Partial<NotificationSoundConfig> & { liveActivityEnabled?: boolean },
  ) {
    this.enabledValue = record.enabled;
    this.modeValue = record.mode;
    this.soundValue = parseNotificationSoundPreset(record.sound);
    this.soundVolumeValue = normalizeNotificationSoundVolume(record.soundVolume);
    this.customSoundPathValue = sanitizeCustomSoundPath(record.customSoundPath);
    this.liveActivityExplicitlySet = typeof record.liveActivityEnabled === "boolean";
    this.liveActivityEnabledValue =
      typeof record.liveActivityEnabled === "boolean" ? record.liveActivityEnabled : true;
  }

  get enabled(): boolean {
    return this.enabledValue;
  }

  get mode(): NotificationMode {
    return this.modeValue;
  }

  get sound(): NotificationSoundPreset {
    return this.soundValue;
  }

  get soundVolume(): number {
    return this.soundVolumeValue;
  }

  get customSoundPath(): string | null {
    return this.customSoundPathValue;
  }

  get liveActivityEnabled(): boolean {
    return this.liveActivityEnabledValue;
  }

  setLiveActivityEnabled(enabled: boolean): boolean {
    const changed = !this.liveActivityExplicitlySet || this.liveActivityEnabledValue !== enabled;
    this.liveActivityExplicitlySet = true;
    this.liveActivityEnabledValue = enabled;
    return changed;
  }

  soundConfig(): NotificationSoundConfig {
    return {
      sound: this.soundValue,
      soundVolume: this.soundVolumeValue,
      customSoundPath: this.customSoundPathValue,
    };
  }

  record(): NotificationRecord {
    return {
      enabled: this.enabledValue,
      mode: this.modeValue,
      sound: this.soundValue,
      soundVolume: this.soundVolumeValue,
      customSoundPath: this.customSoundPathValue,
      ...(this.liveActivityExplicitlySet
        ? { liveActivityEnabled: this.liveActivityEnabledValue }
        : {}),
    };
  }

  setSoundConfig(patch: NotificationSoundPatch): boolean {
    let changed = false;
    if (patch.sound !== undefined) {
      const next = parseNotificationSoundPreset(patch.sound);
      if (this.soundValue !== next) {
        this.soundValue = next;
        changed = true;
      }
    }
    if (patch.soundVolume !== undefined) {
      const next = normalizeNotificationSoundVolume(patch.soundVolume);
      if (this.soundVolumeValue !== next) {
        this.soundVolumeValue = next;
        changed = true;
      }
    }
    if (patch.customSoundPath !== undefined) {
      const next =
        patch.customSoundPath === null ? null : sanitizeCustomSoundPath(patch.customSoundPath);
      if (this.customSoundPathValue !== next) {
        this.customSoundPathValue = next;
        changed = true;
      }
    }
    return changed;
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
   * Allows at most 10 banners per rolling 5 s window, drops repeats of the same
   * tag within 1 s, and suppresses duplicate `eventId` deliveries within 60 s.
   * Never allows a banner while banners are disabled.
   */
  tryAcquireSendSlot(
    nowMs: number,
    tag: string | null = null,
    eventId: string | null = null,
  ): boolean {
    if (!this.bannerEnabled) return false;
    while (this.recentSends.length > 0 && nowMs - this.recentSends[0]! >= RATE_LIMIT_WINDOW_MS) {
      this.recentSends.shift();
    }
    for (const [key, at] of this.lastSendByTag) {
      if (nowMs - at >= SAME_TAG_WINDOW_MS) this.lastSendByTag.delete(key);
    }
    for (const [key, at] of this.recentEventIds) {
      if (nowMs - at >= EVENT_ID_DEDUP_WINDOW_MS) this.recentEventIds.delete(key);
    }
    if (eventId !== null && this.recentEventIds.has(eventId)) return false;
    if (this.recentSends.length >= RATE_LIMIT_MAX_SENDS) return false;
    if (tag !== null && this.lastSendByTag.has(tag)) return false;
    this.recentSends.push(nowMs);
    if (tag !== null) this.lastSendByTag.set(tag, nowMs);
    if (eventId !== null) {
      this.recentEventIds.set(eventId, nowMs);
      while (this.recentEventIds.size > EVENT_ID_DEDUP_MAX_ENTRIES) {
        const oldest = this.recentEventIds.keys().next().value;
        if (oldest === undefined) break;
        this.recentEventIds.delete(oldest);
      }
    }
    return true;
  }

  releaseEventId(eventId: string, acquiredAtMs?: number): void {
    if (acquiredAtMs !== undefined && this.recentEventIds.get(eventId) !== acquiredAtMs) {
      return;
    }
    this.recentEventIds.delete(eventId);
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
  getPermission(enabled: boolean): Promise<NotificationPermissionState>;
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
  let lastPermission: NotificationPermissionState = "prompt";
  const checkSupport = (): NotificationPermissionState => {
    try {
      lastPermission = deps.Notification.isSupported() ? "granted" : "unsupported";
    } catch {
      lastPermission = "unsupported";
    }
    return lastPermission;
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
    // On Windows even isSupported() initializes Electron's toast activator, which can
    // replace the installer's Start Menu link. A passive read must not opt the user in.
    getPermission: async (enabled) => (isWindows && !enabled ? lastPermission : checkSupport()),
    requestPermission: async () => checkSupport(),
    async show(notification) {
      if (checkSupport() !== "granted")
        throw new Error("Desktop notifications are not supported on this system");
      const instance = new deps.Notification({
        title: notification.title || "CodexHost",
        body: notification.body,
        silent: notification.silent === true,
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
  applyBadge(count: number, sessions: readonly BadgeSession[]): void;
  openExternal(url: string): Promise<void>;
  /** Optional media audio player for built-in and custom notification sounds. */
  soundPlayer?: NotificationSoundPlayer;
  /** Opens a native file dialog for picking a custom notification audio file. */
  pickSoundFile?(): Promise<string | null>;
  /** Validates a custom sound file path before saving it. */
  validateCustomSoundFile?(filePath: string): string | null;
  /** Optional native macOS Live Activities controller (macOS 27.3+). */
  liveActivity?: LiveActivityController;
  /** Called after enable/mode/sound changes (for example to sync the macOS Dock policy). */
  onSettingsChanged?(record: NotificationRecord): void;
  now?(): number;
}

export interface NotificationController extends NativeNotificationController {
  readonly effectiveBadgeCount: number;
  /** Shows the main window and opens a session of this computer, also from a remote host's page. */
  openSession(sessionId: string): void;
  openRoom(roomId: string): void;
  /** Resolves once every scheduled settings write has finished (for shutdown and tests). */
  whenPersisted(): Promise<void>;
}

export function createNotificationController(
  ctx: Pick<ShellCoreHostContext, "dataDir" | "activateMainWindow" | "emitToMainRenderer">,
  deps: NotificationControllerDeps,
): NotificationController {
  const { platform } = deps;
  const now = deps.now ?? Date.now;
  const presets = deps.soundPlayer?.presets ?? [];
  const state = new NotificationState(loadNotificationRecord(ctx.dataDir, presets));
  const authorizedCustomPaths = new Set<string>();
  if (state.customSoundPath !== null) {
    authorizedCustomPaths.add(state.customSoundPath);
  }
  let pendingClick: NotificationClickPayload | null = null;
  let liveActivityEnablePending = false;
  const liveActivityEnabled = () => state.liveActivityEnabled && !liveActivityEnablePending;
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

  const persistNowOrThrow = async (previousRecord: NotificationRecord): Promise<void> => {
    let writeError: unknown = null;
    persistChain = persistChain.then(async () => {
      const record = state.record();
      const serialized = JSON.stringify(record);
      if (serialized === lastPersisted) return;
      try {
        await persistNotificationRecord(ctx.dataDir, record);
        lastPersisted = serialized;
      } catch (error) {
        // Roll back before queued settings writes read the record.
        state.setLiveActivityEnabled(
          typeof previousRecord.liveActivityEnabled === "boolean"
            ? previousRecord.liveActivityEnabled
            : true,
        );
        writeError = error;
        console.error("CodexHost: could not save desktop shell notification state", error);
      }
    });
    await persistChain;
    if (writeError !== null) {
      throw writeError;
    }
  };

  const hasUnsavedState = () => JSON.stringify(state.record()) !== lastPersisted;

  const isAuthorizedCustomPath = (filePath: string): boolean =>
    deps.pickSoundFile === undefined || authorizedCustomPaths.has(filePath);

  const syncBadge = (sessions: readonly BadgeSession[] = []) => {
    if (!platform.badgeSupported) return;
    const count = state.effectiveBadgeCount;
    deps.applyBadge(count, count > 0 ? sessions : []);
  };

  const settingsChanged = () => {
    schedulePersist();
    deps.onSettingsChanged?.(state.record());
  };

  const queryPermission = async (): Promise<NotificationPermissionState> => {
    try {
      return await platform.getPermission(state.enabled);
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

    async getState(includeSounds = false): Promise<NotificationStatePayload> {
      const builtinSounds = includeSounds ? await deps.soundPlayer?.builtinSounds() : undefined;
      const permission = await queryPermission();
      const liveActivitySupported = deps.liveActivity?.supported === true;
      return {
        enabled: state.enabled,
        permission,
        mode: state.mode,
        badgeSupported: platform.badgeSupported,
        soundSupported: deps.soundPlayer?.supported === true,
        ...(builtinSounds !== undefined ? { builtinSounds } : {}),
        sound: state.sound,
        soundVolume: state.soundVolume,
        customSoundPath: state.customSoundPath,
        ...(liveActivitySupported
          ? {
              liveActivitySupported: true,
              liveActivityEnabled: liveActivityEnabled(),
              liveActivitySystemEnabled: deps.liveActivity?.areSystemActivitiesEnabled() === true,
            }
          : {}),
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
      } else if (hasUnsavedState()) {
        schedulePersist();
      }
      return value;
    },

    async setMode(mode) {
      const parsed = parseNotificationMode(mode);
      if (state.setMode(parsed)) {
        if (parsed === "banner") syncBadge();
        settingsChanged();
      } else if (hasUnsavedState()) {
        schedulePersist();
      }
      return parsed;
    },

    async setSound(patch) {
      if (
        patch.sound &&
        isBuiltinNotificationSound(patch.sound) &&
        !presets.includes(patch.sound)
      ) {
        throw new Error("Notification sound is unavailable on this device");
      }
      const normalizedPatch: NotificationSoundPatch = { ...patch };
      if (
        normalizedPatch.customSoundPath !== undefined &&
        normalizedPatch.customSoundPath !== null
      ) {
        const sanitized = sanitizeCustomSoundPath(normalizedPatch.customSoundPath);
        if (sanitized === null) {
          throw new Error("Invalid custom notification sound path");
        }
        if (!isAuthorizedCustomPath(sanitized)) {
          throw new Error("Custom notification sound must be selected through the file picker");
        }
        if (deps.validateCustomSoundFile) {
          const valid = deps.validateCustomSoundFile(sanitized);
          if (valid === null) {
            throw new Error("Selected audio file is unsupported or unreadable");
          }
          normalizedPatch.customSoundPath = valid;
        } else {
          normalizedPatch.customSoundPath = sanitized;
        }
      }
      if (state.setSoundConfig(normalizedPatch)) {
        settingsChanged();
      } else if (hasUnsavedState()) {
        schedulePersist();
      }
      return state.soundConfig();
    },

    async previewSound(override) {
      if (!deps.soundPlayer?.supported) return false;
      const base = state.soundConfig();
      let customSoundPath = base.customSoundPath;
      if (override?.customSoundPath !== undefined) {
        if (override.customSoundPath === null) {
          customSoundPath = null;
        } else {
          const sanitized = sanitizeCustomSoundPath(override.customSoundPath);
          if (sanitized === null || !isAuthorizedCustomPath(sanitized)) {
            return false;
          }
          customSoundPath = sanitized;
        }
      }
      const target: NotificationSoundConfig = {
        sound:
          override?.sound !== undefined ? parseNotificationSoundPreset(override.sound) : base.sound,
        soundVolume:
          override?.soundVolume !== undefined
            ? normalizeNotificationSoundVolume(override.soundVolume)
            : base.soundVolume,
        customSoundPath,
      };
      return deps.soundPlayer.play(target, { interrupt: true });
    },

    async pickSoundFile() {
      if (!deps.pickSoundFile) return null;
      const picked = await deps.pickSoundFile();
      if (picked === null) return null;
      const sanitized = sanitizeCustomSoundPath(picked);
      if (sanitized === null) return null;
      const validated = deps.validateCustomSoundFile
        ? deps.validateCustomSoundFile(sanitized)
        : sanitized;
      if (validated !== null) {
        authorizedCustomPaths.add(validated);
      }
      return validated;
    },

    async setBadgeCount(count, sessions) {
      const active = state.badgeEnabled;
      state.setBadgeCount(count);
      syncBadge(sessions);
      return active;
    },

    async setLiveActivityEnabled(enabled) {
      const value = enabled === true;
      const previousRecord = state.record();
      const changed = state.setLiveActivityEnabled(value);
      if (changed || hasUnsavedState()) {
        const reEnabling = value && previousRecord.liveActivityEnabled === false;
        if (reEnabling) liveActivityEnablePending = true;
        try {
          await persistNowOrThrow(previousRecord);
        } finally {
          if (reEnabling) liveActivityEnablePending = false;
        }
        if (changed) {
          deps.onSettingsChanged?.(state.record());
        }
      }
      if (!value && !state.liveActivityEnabled) {
        try {
          await deps.liveActivity?.endAll(true);
        } catch (error) {
          console.warn("CodexHost: could not end Live Activities after disabling them", error);
        }
      }
      return liveActivityEnabled();
    },

    async endLiveActivities() {
      await deps.liveActivity?.endAll(true);
    },

    async updateLiveActivity(liveActivityState: LiveActivityStatePayload) {
      await deps.liveActivity?.sync(liveActivityState, liveActivityEnabled());
    },

    async send(payload) {
      const sanitized = sanitizeNotificationPayload(payload);
      if (!sanitized) return false;
      const previewBadge = state.badgeEnabled && payload.kind === "test";
      if (!state.bannerEnabled && !previewBadge) return false;
      if ((await queryPermission()) !== "granted") return false;
      const acquiredAt = now();
      const allowed = state.tryAcquireSendSlot(
        acquiredAt,
        sanitized.tag,
        sanitized.eventId ?? null,
      );
      if (!allowed && !previewBadge) return false;
      if (allowed) {
        const soundSnapshot = state.soundConfig();
        const mediaMode =
          deps.soundPlayer?.supported === true && isMediaNotificationSound(soundSnapshot.sound);
        const explicitSilent =
          soundSnapshot.sound === "none" || (mediaMode && soundSnapshot.soundVolume <= 0);
        const playableMedia =
          mediaMode &&
          soundSnapshot.soundVolume > 0 &&
          (await deps.soundPlayer?.resolvePlayableFile(soundSnapshot)) != null;
        if (!state.bannerEnabled) {
          if (sanitized.eventId !== undefined) {
            state.releaseEventId(sanitized.eventId, acquiredAt);
          }
          if (!previewBadge) return false;
        } else {
          const silent = explicitSilent || playableMedia;
          try {
            await platform.show({ ...sanitized, ...(silent ? { silent: true } : {}) });
          } catch (error) {
            if (sanitized.eventId !== undefined) {
              state.releaseEventId(sanitized.eventId, acquiredAt);
            }
            throw error;
          }
          if (playableMedia) {
            void deps.soundPlayer?.play(soundSnapshot).catch(() => {});
          }
        }
      }
      if (previewBadge && platform.badgeSupported) {
        deps.applyBadge(1, []);
        return true;
      }
      return allowed;
    },

    async openSettings() {
      if (!platform.settingsUrl)
        throw new Error("Notification settings are not available on this system");
      await deps.openExternal(platform.settingsUrl);
    },

    openSession(sessionId) {
      // A notification click that no local page has taken yet is older than this choice.
      pendingClick = null;
      ctx.activateMainWindow({ route: `/?session=${encodeURIComponent(sessionId)}` });
    },

    openRoom(roomId) {
      pendingClick = null;
      ctx.activateMainWindow({ route: `/?room=${encodeURIComponent(roomId)}` });
    },

    takePendingClick() {
      const click = pendingClick;
      pendingClick = null;
      return click;
    },

    hasPendingClick() {
      return pendingClick !== null;
    },

    dispose() {
      deps.liveActivity?.dispose();
      deps.soundPlayer?.dispose();
      platform.dispose();
    },
  };
}
