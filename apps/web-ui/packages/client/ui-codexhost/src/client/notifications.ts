/** Unified notifications driver: native-shell bridge first, with Web Push fallback for browsers/PWAs. */
import { isRelayV2Active, isRelayV2NoSw } from "@deepseek-ai/dsh-client-store";
import { pushApi } from "./api.ts";
import {
  getMobileNotificationsBridge,
  getShellNotificationBridge,
  LEGACY_NOTIFICATION_SOUNDS,
  SHELL_BUILTIN_SOUNDS,
  type ShellNotificationMode,
  type ShellNotificationPermission,
  type ShellNotificationSoundConfig,
  type ShellNotificationSoundPatch,
  type ShellNotificationSoundPreset,
  type ShellNotificationState,
} from "./shell-notifications.ts";

export type NotificationState =
  "unsupported" | "insecure" | "needs-install" | "denied" | "off" | "on";

export interface TestNotificationCopy {
  readonly title?: string;
  readonly body?: string;
}

const DEFAULT_TEST_TITLE = "通知测试";
const DEFAULT_TEST_BODY = "这台设备可以正常接收通知。";

function resolveWindow(targetWindow?: Window): Window | undefined {
  return targetWindow ?? (typeof window === "undefined" ? undefined : window);
}

function urlBase64ToBytes(value: string): Uint8Array<ArrayBuffer> {
  const padding = "=".repeat((4 - (value.length % 4)) % 4);
  const base64 = (value + padding).replace(/-/gu, "+").replace(/_/gu, "/");
  const raw = atob(base64);
  const bytes = new Uint8Array(new ArrayBuffer(raw.length));
  for (let index = 0; index < raw.length; index += 1) bytes[index] = raw.charCodeAt(index);
  return bytes;
}

/** Compare an existing PushSubscription's `applicationServerKey` against the active host's VAPID key. */
export function vapidKeysMatch(
  existingKey: ArrayBuffer | ArrayBufferView | null | undefined,
  expectedKey: Uint8Array,
): boolean {
  if (existingKey === null || existingKey === undefined) return false;
  const actual =
    existingKey instanceof ArrayBuffer
      ? new Uint8Array(existingKey)
      : ArrayBuffer.isView(existingKey)
        ? new Uint8Array(existingKey.buffer, existingKey.byteOffset, existingKey.byteLength)
        : null;
  if (actual === null || actual.byteLength !== expectedKey.byteLength) return false;
  for (let index = 0; index < actual.byteLength; index += 1) {
    if (actual[index] !== expectedKey[index]) return false;
  }
  return true;
}

export function isIosBrowserTab(targetWindow?: Window): boolean {
  const win = resolveWindow(targetWindow);
  if (win === undefined) return false;
  const { userAgent = "", maxTouchPoints = 0 } = win.navigator;
  const ios =
    /iPad|iPhone|iPod/u.test(userAgent) || (/Macintosh/u.test(userAgent) && maxTouchPoints > 1);
  const standalone =
    win.matchMedia?.("(display-mode: standalone)")?.matches === true ||
    (win.navigator as Navigator & { standalone?: boolean }).standalone === true;
  return ios && !standalone;
}

export function mapShellNotificationState(state: ShellNotificationState): NotificationState {
  if (state.permission === "unsupported") return "unsupported";
  if (state.permission === "denied") return "denied";
  if (state.enabled && state.permission === "granted") return "on";
  return "off";
}

export function isShellNotificationMode(targetWindow?: Window): boolean {
  return getShellNotificationBridge(resolveWindow(targetWindow)) !== undefined;
}

function normalizeShellNotificationMode(mode: string | undefined): ShellNotificationMode {
  return mode === "badge" || mode === "both" ? mode : "banner";
}

const DEFAULT_SHELL_SOUND_VOLUME = 70;

function normalizeShellSoundPreset(raw: string | undefined): ShellNotificationSoundPreset {
  return (
    SHELL_BUILTIN_SOUNDS.find((sound) => sound === raw) ??
    LEGACY_NOTIFICATION_SOUNDS.find((sound) => sound === raw) ??
    "system"
  );
}

function normalizeShellSoundVolume(raw: number | undefined): number {
  return typeof raw === "number" && Number.isFinite(raw)
    ? Math.max(0, Math.min(100, Math.round(raw)))
    : DEFAULT_SHELL_SOUND_VOLUME;
}

function normalizeShellSoundConfig(raw: {
  readonly sound?: string | undefined;
  readonly soundVolume?: number | undefined;
  readonly customSoundPath?: string | null | undefined;
}): ShellNotificationSoundConfig {
  const trimmedPath =
    typeof raw.customSoundPath === "string" && raw.customSoundPath.trim().length > 0
      ? raw.customSoundPath.trim()
      : null;
  return {
    sound: normalizeShellSoundPreset(raw.sound),
    soundVolume: normalizeShellSoundVolume(raw.soundVolume),
    customSoundPath: trimmedPath,
  };
}

/** Sound settings of a native shell that supports notification audio; `undefined` when unsupported. */
export async function notificationSoundConfig(
  targetWindow?: Window,
): Promise<ShellNotificationSoundConfig | undefined> {
  const bridge = getShellNotificationBridge(resolveWindow(targetWindow));
  if (bridge?.setSound === undefined) return undefined;
  const state = await bridge.getState(true);
  if (state.soundSupported !== true) return undefined;
  const config = normalizeShellSoundConfig(state);
  if (!Array.isArray(state.builtinSounds)) return config;
  const builtinSounds = SHELL_BUILTIN_SOUNDS.flatMap((sound) => {
    const match = state.builtinSounds?.find((item) => item?.sound === sound);
    return match ? [{ sound, available: match.available === true }] : [];
  });
  return { ...config, builtinSounds };
}

export async function setNotificationSound(
  patch: ShellNotificationSoundPatch,
  targetWindow?: Window,
): Promise<ShellNotificationSoundConfig> {
  const bridge = getShellNotificationBridge(resolveWindow(targetWindow));
  if (bridge?.setSound === undefined) return normalizeShellSoundConfig({});
  return normalizeShellSoundConfig(await bridge.setSound(patch));
}

export async function previewNotificationSound(
  override?: ShellNotificationSoundPatch,
  targetWindow?: Window,
): Promise<boolean> {
  const bridge = getShellNotificationBridge(resolveWindow(targetWindow));
  if (bridge?.previewSound === undefined) return false;
  return bridge.previewSound(override);
}

export async function pickNotificationSoundFile(targetWindow?: Window): Promise<string | null> {
  const bridge = getShellNotificationBridge(resolveWindow(targetWindow));
  if (bridge?.pickSoundFile === undefined) return null;
  return bridge.pickSoundFile();
}

/** Reminder style of a native shell that can badge its icon; `undefined` when unsupported. */
export async function notificationBadgeMode(
  targetWindow?: Window,
): Promise<ShellNotificationMode | undefined> {
  const bridge = getShellNotificationBridge(resolveWindow(targetWindow));
  if (bridge?.setMode === undefined || bridge.setBadgeCount === undefined) return undefined;
  const state = await bridge.getState();
  return state.badgeSupported === true ? normalizeShellNotificationMode(state.mode) : undefined;
}

export async function setNotificationMode(
  mode: ShellNotificationMode,
  targetWindow?: Window,
): Promise<ShellNotificationMode> {
  const bridge = getShellNotificationBridge(resolveWindow(targetWindow));
  if (bridge?.setMode === undefined) return "banner";
  return normalizeShellNotificationMode(await bridge.setMode(mode));
}

export interface ShellLiveActivityConfig {
  readonly supported: boolean;
  readonly enabled: boolean;
  readonly systemEnabled: boolean;
}

/** Native macOS Live Activity availability and toggle state; `undefined` when unsupported. */
export async function notificationLiveActivityConfig(
  targetWindow?: Window,
): Promise<ShellLiveActivityConfig | undefined> {
  const bridge = getShellNotificationBridge(resolveWindow(targetWindow));
  if (bridge?.setLiveActivityEnabled === undefined) return undefined;
  const state = await bridge.getState();
  if (state.liveActivitySupported !== true) return undefined;
  return {
    supported: true,
    enabled: state.liveActivityEnabled !== false,
    systemEnabled: state.liveActivitySystemEnabled === true,
  };
}

export async function setNotificationLiveActivityEnabled(
  enabled: boolean,
  targetWindow?: Window,
): Promise<boolean> {
  const bridge = getShellNotificationBridge(resolveWindow(targetWindow));
  if (bridge?.setLiveActivityEnabled === undefined) return false;
  return bridge.setLiveActivityEnabled(enabled);
}

/** `true` when the user is currently looking at the notification's target in the foreground. */
export function isViewingNotificationTarget(options: {
  visibilityState: DocumentVisibilityState;
  hasFocus: boolean;
  sessionId?: string;
  roomId?: string;
  /** `true` when the user is currently viewing the session in the main view. */
  isSessionInMainView: (sessionId: string) => boolean;
  isRoomInMainView?: (roomId: string) => boolean;
}): boolean {
  if (options.visibilityState !== "visible" || !options.hasFocus) return false;
  if (typeof options.roomId === "string" && options.roomId.length > 0) {
    return options.isRoomInMainView?.(options.roomId) === true;
  }
  if (
    typeof options.sessionId === "string" &&
    options.sessionId.length > 0 &&
    options.isSessionInMainView(options.sessionId)
  ) {
    return true;
  }
  return false;
}

export function shouldDeliverShellNotification(options: {
  enabled: boolean;
  permission: ShellNotificationPermission;
  visibilityState: DocumentVisibilityState;
  hasFocus: boolean;
  sessionId?: string;
  roomId?: string;
  /** `true` when the user is currently viewing the session in the main view. */
  isSessionInMainView: (sessionId: string) => boolean;
  isRoomInMainView?: (roomId: string) => boolean;
}): boolean {
  if (!options.enabled || options.permission !== "granted") return false;
  return !isViewingNotificationTarget(options);
}

async function registration(win: Window): Promise<ServiceWorkerRegistration> {
  const existing = await win.navigator.serviceWorker.getRegistration("./");
  return existing ?? (await win.navigator.serviceWorker.register("sw.js", { scope: "./" }));
}

export async function notificationState(targetWindow?: Window): Promise<NotificationState> {
  const win = resolveWindow(targetWindow);
  if (win === undefined) return "unsupported";
  const bridge = getShellNotificationBridge(win);
  if (bridge !== undefined) {
    return mapShellNotificationState(await bridge.getState());
  }
  if (!win.isSecureContext) return "insecure";
  if (!("serviceWorker" in win.navigator) || !("PushManager" in win) || !("Notification" in win)) {
    // iOS only exposes Web Push to home-screen apps.
    return isIosBrowserTab(win) ? "needs-install" : "unsupported";
  }
  if (win.Notification.permission === "denied") return "denied";
  const existing = await win.navigator.serviceWorker.getRegistration("./");
  const subscription = await existing?.pushManager.getSubscription();
  if (subscription === null || subscription === undefined) return "off";
  if (isRelayV2Active()) {
    try {
      const { publicKey } = await pushApi.config();
      if (
        !vapidKeysMatch(subscription.options?.applicationServerKey, urlBase64ToBytes(publicKey))
      ) {
        return "off";
      }
    } catch {
      // Transient config fetch failures should not flip an active notification toggle off.
    }
  }
  return "on";
}

async function subscribeAndReport(win: Window): Promise<void> {
  const worker = await registration(win);
  await win.navigator.serviceWorker.ready;
  const { publicKey } = await pushApi.config();
  const expectedKey = urlBase64ToBytes(publicKey);
  let subscription = await worker.pushManager.getSubscription();
  if (
    subscription !== null &&
    !vapidKeysMatch(subscription.options?.applicationServerKey, expectedKey)
  ) {
    await subscription.unsubscribe().catch(() => false);
    subscription = null;
  }
  if (subscription === null) {
    subscription = await worker.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: expectedKey,
    });
  }
  await pushApi.subscribe(subscription.toJSON());
}

export async function enableNotifications(targetWindow?: Window): Promise<NotificationState> {
  const win = resolveWindow(targetWindow);
  if (win === undefined) return "unsupported";
  const bridge = getShellNotificationBridge(win);
  if (bridge !== undefined) {
    const permission = await bridge.requestPermission();
    if (permission === "unsupported") return "unsupported";
    if (permission === "denied") return "denied";
    if (permission !== "granted") return "off";
    const enabled = await bridge.setEnabled(true);
    return enabled ? "on" : "off";
  }
  if (!win.isSecureContext) return "insecure";
  const permission = await win.Notification.requestPermission();
  if (permission !== "granted") return permission === "denied" ? "denied" : "off";
  await subscribeAndReport(win);
  return "on";
}

export async function disableNotifications(targetWindow?: Window): Promise<NotificationState> {
  const win = resolveWindow(targetWindow);
  if (win === undefined) return "off";
  const bridge = getShellNotificationBridge(win);
  if (bridge !== undefined) {
    await bridge.setEnabled(false);
    return "off";
  }
  const worker = await win.navigator.serviceWorker.getRegistration("./");
  const subscription = await worker?.pushManager.getSubscription();
  if (subscription !== null && subscription !== undefined) {
    await pushApi.unsubscribe(subscription.endpoint);
    await subscription.unsubscribe();
  }
  return "off";
}

/** Only browser subscriptions support per-device child session filtering. */
export async function childSessionMute(muted?: boolean): Promise<boolean | undefined> {
  const worker = await navigator.serviceWorker.getRegistration("./");
  const subscription = await worker?.pushManager.getSubscription();
  if (!subscription) return undefined;
  const config = await pushApi.config(subscription.endpoint);
  if (
    !vapidKeysMatch(subscription.options?.applicationServerKey, urlBase64ToBytes(config.publicKey))
  )
    return undefined;
  if (muted === undefined) return config.muteChildSessions;
  await pushApi.subscribe(subscription.toJSON(), muted);
  return muted;
}

export async function sendTestNotification(
  copy?: TestNotificationCopy,
  targetWindow?: Window,
): Promise<boolean> {
  const win = resolveWindow(targetWindow);
  if (win === undefined) return false;
  const bridge = getShellNotificationBridge(win);
  if (bridge !== undefined) {
    return bridge.send({
      kind: "test",
      title: copy?.title ?? DEFAULT_TEST_TITLE,
      body: copy?.body ?? DEFAULT_TEST_BODY,
      tag: "codexhost-test",
    });
  }
  const worker = await win.navigator.serviceWorker.getRegistration("./");
  const subscription = await worker?.pushManager.getSubscription();
  if (!subscription) return false;
  return (await pushApi.test(subscription.endpoint)).sent > 0;
}

/**
 * Keep the service worker installed in browser/PWA mode so notification clicks can reach the app.
 * In native shell mode (which uses native OS notifications and connection recovery), proactively
 * unregister any legacy service worker so WKWebView does not retain an extra worker VM or intercept
 * every fetch().
 */
export function ensureServiceWorker(targetWindow?: Window): void {
  const win = resolveWindow(targetWindow);
  if (win === undefined || !("serviceWorker" in win.navigator)) return;
  if (
    getShellNotificationBridge(win) !== undefined ||
    getMobileNotificationsBridge(win) !== undefined
  ) {
    const sw = win.navigator.serviceWorker;
    if (typeof sw.getRegistrations === "function") {
      void sw
        .getRegistrations()
        .then((registrations) =>
          Promise.all(registrations.map((reg) => reg.unregister().catch(() => false))),
        )
        .catch(() => undefined);
    } else if (typeof sw.getRegistration === "function") {
      void sw
        .getRegistration("./")
        .then((reg) => reg?.unregister().catch(() => false))
        .catch(() => undefined);
    }
    return;
  }
  if (isRelayV2NoSw()) return;
  void registration(win).catch(() => undefined);
}

/** Restore missing subscriptions and associate them with the current sign-in token. */
export function resubmitNotifications(targetWindow?: Window): void {
  const win = resolveWindow(targetWindow);
  if (
    win === undefined ||
    getShellNotificationBridge(win) !== undefined ||
    getMobileNotificationsBridge(win) !== undefined
  )
    return;
  if (
    !win.isSecureContext ||
    !("serviceWorker" in win.navigator) ||
    !("PushManager" in win) ||
    !("Notification" in win)
  )
    return;
  if (win.Notification.permission !== "granted") return;
  void subscribeAndReport(win).catch(() => undefined);
}
