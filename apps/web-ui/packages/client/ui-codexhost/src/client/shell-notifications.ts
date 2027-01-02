/** Native-shell notification bridge (Desktop shell and future mobile shells) and carrier detection. */

export type ShellNotificationPermission = "granted" | "denied" | "prompt" | "unsupported";

/** Reminder style once native-shell notifications are enabled. */
export type ShellNotificationMode = "banner" | "badge" | "both";

// A standalone Web build can also run against a shell from before platform-specific sounds.
export const LEGACY_NOTIFICATION_SOUNDS = [
  "system",
  "none",
  "chime",
  "bell",
  "ping",
  "pop",
  "drop",
  "custom",
] as const;
export const SHELL_BUILTIN_SOUNDS = [
  "default",
  "classic",
  "Basso",
  "Glass",
  "Ping",
  "Pop",
  "Purr",
  "Tink",
] as const;
export type ShellBuiltinSound = (typeof SHELL_BUILTIN_SOUNDS)[number];
export type ShellNotificationSoundPreset =
  (typeof LEGACY_NOTIFICATION_SOUNDS)[number] | ShellBuiltinSound;

export interface ShellBuiltinSoundOption {
  readonly sound: ShellBuiltinSound;
  readonly available: boolean;
}

export interface ShellNotificationSoundConfig {
  readonly builtinSounds?: readonly ShellBuiltinSoundOption[];
  readonly sound: ShellNotificationSoundPreset;
  readonly soundVolume: number;
  readonly customSoundPath: string | null;
}

export interface ShellNotificationSoundPatch {
  readonly sound?: ShellNotificationSoundPreset;
  readonly soundVolume?: number;
  readonly customSoundPath?: string | null;
  /** True on macOS 27.3+ packaged builds with native ActivityKit support. */
  readonly liveActivitySupported?: boolean;
  /** User preference for native macOS Live Activities. */
  readonly liveActivityEnabled?: boolean;
  /** Whether macOS System Settings currently allows Live Activities for this app. */
  readonly liveActivitySystemEnabled?: boolean;
}

export interface ShellLiveActivityState {
  readonly phase: "idle" | "running" | "needs_you" | "completed" | "error";
  readonly runningCount: number;
  readonly pendingCount: number;
  readonly title?: string;
  readonly subtitle?: string;
  readonly sessionId?: string;
  readonly roomId?: string;
  readonly hostId?: string;
  readonly hostName?: string;
}

export interface ShellNotificationState {
  readonly enabled: boolean;
  readonly permission: ShellNotificationPermission;
  /** Absent on shells that predate reminder styles; treated as `banner`. */
  readonly mode?: ShellNotificationMode;
  /** Absent or false when the shell platform has no application-icon badge. */
  readonly badgeSupported?: boolean;
  /** Absent or false on shells that predate configurable notification sounds. */
  readonly soundSupported?: boolean;
  readonly builtinSounds?: readonly ShellBuiltinSoundOption[];
  readonly sound?: ShellNotificationSoundPreset;
  readonly soundVolume?: number;
  readonly customSoundPath?: string | null;
  /** True on macOS 27.3+ packaged builds with native ActivityKit support. */
  readonly liveActivitySupported?: boolean;
  /** User preference for native macOS Live Activities. */
  readonly liveActivityEnabled?: boolean;
  /** Whether macOS System Settings currently allows Live Activities for this app. */
  readonly liveActivitySystemEnabled?: boolean;
}

export interface ShellLiveActivityState {
  readonly phase: "idle" | "running" | "needs_you" | "completed" | "error";
  readonly runningCount: number;
  readonly pendingCount: number;
  readonly title?: string;
  readonly subtitle?: string;
  readonly sessionId?: string;
  readonly roomId?: string;
  readonly hostId?: string;
  readonly hostName?: string;
}

export interface ShellNotificationPayload {
  readonly title: string;
  readonly body: string;
  readonly eventId?: string;
  readonly tag?: string;
  readonly sessionId?: string;
  readonly roomId?: string;
  readonly kind: string;
}

export interface ShellNotificationClickPayload {
  readonly hostId?: string;
  readonly hostName?: string;
  readonly sessionId?: string;
  readonly roomId?: string;
}

export interface ShellBadgeNotificationTarget extends ShellNotificationClickPayload {
  readonly kind?: string;
}

export interface ShellNotificationHandoffPayload {
  readonly viewingSessionId?: string | null;
  readonly viewingRoomId?: string | null;
}

/** A single destination on the application badge and macOS Dock menu. */
export type ShellBadgeSession = (
  | { readonly sessionId: string; readonly roomId?: never }
  | { readonly roomId: string; readonly sessionId?: never }
) & {
  readonly title: string;
  readonly waiting: boolean;
};

export interface ShellNotificationBridge {
  getState(includeSounds?: boolean): Promise<ShellNotificationState>;
  requestPermission(): Promise<ShellNotificationPermission>;
  setEnabled(enabled: boolean): Promise<boolean>;
  send(payload: ShellNotificationPayload): Promise<boolean>;
  /** Selects the reminder style; only shells that know reminder styles provide it. */
  setMode?(mode: ShellNotificationMode): Promise<ShellNotificationMode>;
  /** Updates the desktop notification sound preset, volume, or custom audio path. */
  setSound?(patch: ShellNotificationSoundPatch): Promise<ShellNotificationSoundConfig>;
  /** Plays a short preview of the selected or overridden notification sound. */
  previewSound?(override?: ShellNotificationSoundPatch): Promise<boolean>;
  /** Opens the native file picker for selecting a custom notification audio file. */
  pickSoundFile?(): Promise<string | null>;
  /** Shows the unread session count on the application icon; `0` clears it. */
  setBadgeCount?(count: number, sessions?: readonly ShellBadgeSession[]): Promise<boolean>;
  /** Enables or disables native macOS Live Activities (macOS 27.3+). */
  setLiveActivityEnabled?(enabled: boolean): Promise<boolean>;
  /** Pushes the current foreground/background task snapshot to macOS Live Activities. */
  updateLiveActivity?(state: ShellLiveActivityState): Promise<void>;
  /** Signals the desktop shell that live Web notification delivery is connected and ready for handoff. */
  notifyReady?(handoff?: ShellNotificationHandoffPayload): Promise<void>;
  onClick(listener: (payload: ShellNotificationClickPayload) => void): () => void;
  openSystemSettings?: () => Promise<void>;
}

interface AndroidNotificationPort {
  postMessage(message: string): void;
  onmessage: ((event: MessageEvent<string>) => void) | null;
}

export type MobileNotificationReceipt = "received" | "opened" | "cancelled" | "retry";

export interface MobileNotificationClickHandlers {
  readonly lifetimeSignal: AbortSignal;
  readonly beginNavigation: () => AbortSignal;
  readonly openRoom: (roomId: string, onSuperseded?: () => void) => void;
  readonly navigateSession: (
    sessionId: string,
    navigation: AbortSignal,
    receipt: (result: MobileNotificationReceipt) => void,
  ) => void;
  readonly openLegacyNotification: (payload: ShellNotificationClickPayload) => void;
}

/** iOS and Android Relay taps follow the same navigation and supersession rules. */
export function openMobileNotificationTarget(
  handlers: MobileNotificationClickHandlers,
  { roomId, sessionId }: ShellNotificationClickPayload,
  receipt: (result: MobileNotificationReceipt) => void,
  trackSupersession: boolean,
): void {
  const cancel = (): void => receipt("cancelled");
  if (roomId) {
    handlers.openRoom(roomId, trackSupersession ? cancel : undefined);
    receipt("received");
  } else if (sessionId) {
    const navigation = handlers.beginNavigation();
    handlers.navigateSession(sessionId, navigation, (result) => {
      receipt(result);
      if (trackSupersession && (result === "received" || result === "retry")) {
        if (navigation.aborted) cancel();
        else navigation.addEventListener("abort", cancel, { once: true });
      }
    });
  } else {
    cancel();
  }
}

export interface AndroidNotificationBridge {
  openTarget(target: string, deliveryId: string): void;
  listen(): () => void;
}

export function createAndroidNotificationBridge(
  handlers: MobileNotificationClickHandlers,
): AndroidNotificationBridge | undefined {
  const port = getAndroidNotificationPort();
  if (port === undefined) return undefined;
  port.postMessage("receipts:v2");
  const openTarget = (target: string, deliveryId: string): void => {
    const relay = deliveryId.startsWith("relay-");
    const receipt = (result: MobileNotificationReceipt): void => {
      if (handlers.lifetimeSignal.aborted) return;
      const legacy = !relay && (result === "opened" || result === "retry");
      port.postMessage((legacy ? "received" : result) + ":" + deliveryId);
    };
    if (target.startsWith("room:") && target.length > 5) {
      openMobileNotificationTarget(handlers, { roomId: target.slice(5) }, receipt, relay);
    } else if (target.startsWith("session:") && target.length > 8) {
      openMobileNotificationTarget(handlers, { sessionId: target.slice(8) }, receipt, relay);
    }
  };
  return {
    openTarget,
    listen: () => {
      port.onmessage = ({ data }) => {
        const separator = data.indexOf(":", 6);
        if (data.startsWith("click:") && separator > 6) {
          openTarget(data.slice(separator + 1), data.slice(6, separator));
        } else if (data.startsWith("room:")) {
          handlers.openLegacyNotification({ roomId: data.slice(5) });
        } else if (data.startsWith("session:")) {
          handlers.openLegacyNotification({ sessionId: data.slice(8) });
        }
      };
      port.postMessage("listen");
      return () => {
        port.postMessage("unlisten");
        port.onmessage = null;
      };
    },
  };
}

export interface MobileApnsPreferences {
  readonly enabled: boolean;
  readonly needsAttention: boolean;
  readonly taskFinished: boolean;
  readonly hideTitles: boolean;
  readonly liveActivityEnabled: boolean;
}

export interface ApnsRegistrationSyncPayload {
  readonly action?: "register" | "unregister";
  readonly deviceId: string;
  readonly requestId?: string;
  readonly alertToken?: string;
  readonly pushToStartToken?: string;
  readonly activityToken?: string;
  readonly environment?: "production" | "sandbox";
  readonly gatewayUrl?: string;
  readonly preferences?: MobileApnsPreferences;
}

export interface MobileForegroundState {
  readonly activeSessionId?: string | null;
  readonly activeRoomId?: string | null;
  readonly unreadCount: number;
  readonly runningCount: number;
  readonly pendingCount: number;
  readonly phase: "idle" | "running" | "needs_you" | "completed" | "error";
  readonly title?: string;
  readonly subtitle?: string;
  readonly sessionId?: string;
  readonly roomId?: string;
}

export interface MobileNotificationsBridge {
  readonly version: 1;
  openSettings(): void;
  onRegistrationChange(listener: (payload: ApnsRegistrationSyncPayload) => void): () => void;
  onTestRequest(listener: (req: { deviceId: string }) => void): () => void;
  reportTestResult(result: { ok: boolean; sent: number; reason?: string }): void;
  reportRegistrationSync?(result: {
    ok: boolean;
    reason?: string;
    hostId?: string;
    action?: "register" | "unregister";
    requestId?: string;
  }): void;
  onNotificationClick(
    listener: (
      payload: ShellNotificationClickPayload,
      confirm?: (result: "opened" | "cancelled") => void,
    ) => void,
    protocol?: "receipts:v2",
  ): () => void;
  updateForegroundState?(state: MobileForegroundState): void;
}

type NativeShellWindow = Window & {
  __codexhostAndroidNotifications?: AndroidNotificationPort;
  __codexhostMobileNotifications?: Partial<MobileNotificationsBridge>;
  __codexhostNotifications?: Partial<ShellNotificationBridge>;
  __codexhostSetMediaActivity?: (source: string, active: boolean) => void;
  __CODEXHOST_DESKTOP_SHELL__?: boolean;
  __CODEXHOST_NATIVE_SHELL__?: boolean;
  __CODEXHOST_RELAY_V2__?: {
    readonly hostId?: string;
    getState?: () => { readonly hostId?: string };
  };
  __codexhostMobileHostSwitcher?: unknown;
  __codexhostAndroidHostSwitcher?: unknown;
};

/** Reports active renderer media work (e.g. realtime voice, recording) to prevent shell hibernation. */
export function reportShellMediaActivity(
  source: string,
  active: boolean,
  targetWindow: Window | undefined = typeof window === "undefined" ? undefined : window,
): void {
  const report = (targetWindow as NativeShellWindow | undefined)?.__codexhostSetMediaActivity;
  if (typeof report === "function") {
    report(source, active);
  }
}

export function getAndroidNotificationPort(): AndroidNotificationPort | undefined {
  if (typeof window === "undefined") return undefined;
  const port = (window as NativeShellWindow).__codexhostAndroidNotifications;
  return typeof port?.postMessage === "function" ? port : undefined;
}

export function getMobileNotificationsBridge(
  targetWindow: Window | undefined = typeof window === "undefined" ? undefined : window,
): MobileNotificationsBridge | undefined {
  const candidate = (targetWindow as NativeShellWindow | undefined)?.__codexhostMobileNotifications;
  if (
    candidate === undefined ||
    candidate.version !== 1 ||
    typeof candidate.openSettings !== "function" ||
    typeof candidate.onRegistrationChange !== "function" ||
    typeof candidate.onTestRequest !== "function" ||
    typeof candidate.reportTestResult !== "function" ||
    typeof candidate.onNotificationClick !== "function"
  ) {
    return undefined;
  }
  return candidate as MobileNotificationsBridge;
}

export function getShellNotificationBridge(
  targetWindow: Window | undefined = typeof window === "undefined" ? undefined : window,
): ShellNotificationBridge | undefined {
  const candidate = (targetWindow as NativeShellWindow | undefined)?.__codexhostNotifications;
  if (
    candidate === undefined ||
    typeof candidate.getState !== "function" ||
    typeof candidate.requestPermission !== "function" ||
    typeof candidate.setEnabled !== "function" ||
    typeof candidate.send !== "function" ||
    typeof candidate.onClick !== "function"
  ) {
    return undefined;
  }
  return candidate as ShellNotificationBridge;
}

/** True when running inside any native CodexHost carrier (Desktop shell, Android shell, or future shells). */
export function isNativeShell(
  targetWindow: Window | undefined = typeof window === "undefined" ? undefined : window,
): boolean {
  const candidate = targetWindow as NativeShellWindow | undefined;
  if (candidate === undefined) return false;
  return (
    candidate.__CODEXHOST_DESKTOP_SHELL__ === true ||
    candidate.__CODEXHOST_NATIVE_SHELL__ === true ||
    candidate.__codexhostMobileNotifications != null ||
    candidate.__codexhostMobileHostSwitcher != null ||
    candidate.__codexhostAndroidHostSwitcher != null
  );
}

export function shouldHandleServiceWorkerSessionOpen(
  data:
    | {
        readonly type?: string;
        readonly hostId?: string;
        readonly hostBindingMissing?: boolean;
      }
    | null
    | undefined,
  options: {
    readonly targetWindow?: Window | undefined;
    readonly currentHostId?: string | undefined;
  } = {},
): boolean {
  if (data?.type !== "codexhost/open-session") return false;
  const win = (options.targetWindow ?? (typeof window === "undefined" ? undefined : window)) as
    NativeShellWindow | undefined;
  const relayBridge = win?.__CODEXHOST_RELAY_V2__;
  const inRelayV2Shell = relayBridge !== undefined;
  const resolvedCurrentHostId = (
    options.currentHostId ??
    relayBridge?.hostId ??
    relayBridge?.getState?.()?.hostId ??
    ""
  ).trim();
  const incomingHostId = typeof data.hostId === "string" ? data.hostId.trim() : "";

  if (inRelayV2Shell) {
    if (data.hostBindingMissing === true || incomingHostId.length === 0) return false;
    if (resolvedCurrentHostId.length === 0) return false;
    return incomingHostId === resolvedCurrentHostId;
  }

  if (incomingHostId.length > 0 && resolvedCurrentHostId.length > 0) {
    return incomingHostId === resolvedCurrentHostId;
  }
  return true;
}

export function listenServiceWorkerSessionOpen(
  openNotification: (payload: ShellNotificationClickPayload) => void,
  options: { readonly currentHostId?: () => string | undefined } = {},
): (() => void) | undefined {
  if (getShellNotificationBridge() !== undefined || !("serviceWorker" in navigator)) {
    return undefined;
  }
  const onMessage = (event: MessageEvent): void => {
    const data = event.data as
      | {
          type?: string;
          hostId?: string;
          hostName?: string;
          hostBindingMissing?: boolean;
          sessionId?: string;
          roomId?: string;
        }
      | undefined;
    if (
      !shouldHandleServiceWorkerSessionOpen(data, {
        currentHostId: options.currentHostId?.(),
      })
    ) {
      return;
    }
    if (data !== undefined) openNotification(data);
  };
  navigator.serviceWorker.addEventListener("message", onMessage);
  return () => navigator.serviceWorker.removeEventListener("message", onMessage);
}

export function buildShellNotificationPayload(message: {
  readonly kind: string;
  readonly title: string;
  readonly body: string;
  readonly eventId?: string;
  readonly tag?: string;
  readonly sessionId?: string;
  readonly roomId?: string;
}): ShellNotificationPayload {
  return {
    kind: message.kind,
    title: message.title,
    body: message.body,
    ...(message.eventId === undefined ? {} : { eventId: message.eventId }),
    ...(message.tag === undefined ? {} : { tag: message.tag }),
    ...(message.sessionId === undefined ? {} : { sessionId: message.sessionId }),
    ...(message.roomId === undefined ? {} : { roomId: message.roomId }),
  };
}

/** Resolves the opaque session/room ID currently viewed in the focused foreground window. */
export function resolveShellHandoffViewingTarget(options: {
  readonly visibilityState?: DocumentVisibilityState;
  readonly hasFocus?: boolean;
  readonly isMainViewCovered: () => boolean;
  readonly sessionsById: () => Record<
    string,
    { readonly id: string; readonly retainedBy: { readonly mainView?: number } } | undefined
  >;
  readonly groupStore?: {
    readonly store: {
      getSnapshot(): {
        readonly activeRoomId: string | null;
        readonly rooms: readonly { readonly roomId: string }[];
      };
    };
    isViewingRoom(roomId: string): boolean;
  };
}): ShellNotificationHandoffPayload | undefined {
  const visibilityState =
    options.visibilityState ??
    (typeof document !== "undefined" ? document.visibilityState : "hidden");
  const hasFocus =
    options.hasFocus ?? (typeof document !== "undefined" ? document.hasFocus() : false);
  if (visibilityState !== "visible" || !hasFocus) {
    return undefined;
  }
  const groupSnap = options.groupStore?.store.getSnapshot();
  const roomId = groupSnap?.activeRoomId ?? groupSnap?.rooms[0]?.roomId;
  if (
    typeof roomId === "string" &&
    roomId.length > 0 &&
    options.groupStore?.isViewingRoom(roomId) === true
  ) {
    return { viewingRoomId: roomId };
  }
  if (!options.isMainViewCovered()) {
    const viewingSessionId = Object.values(options.sessionsById()).find(
      (row) => (row?.retainedBy.mainView ?? 0) > 0,
    )?.id;
    if (typeof viewingSessionId === "string" && viewingSessionId.length > 0) {
      return { viewingSessionId };
    }
  }
  return undefined;
}

/**
 * Notifies the desktop shell whenever the Host connection enters `"connected"`, allowing
 * any main-process hibernation notification stream to hand off without losing events.
 */
export function watchShellNotificationHandoff(
  bridge: Pick<ShellNotificationBridge, "notifyReady">,
  connection: {
    getSnapshot(): string | undefined;
    subscribe(listener: () => void): () => void;
  },
  getViewingTarget?: () => ShellNotificationHandoffPayload | undefined,
): () => void {
  if (typeof bridge.notifyReady !== "function") return () => {};
  let wasConnected = false;
  const sync = (): void => {
    const connected = connection.getSnapshot() === "connected";
    if (connected && !wasConnected) {
      const target = getViewingTarget?.();
      const viewingSessionId =
        typeof target?.viewingSessionId === "string" && target.viewingSessionId.length > 0
          ? target.viewingSessionId
          : undefined;
      const viewingRoomId =
        typeof target?.viewingRoomId === "string" && target.viewingRoomId.length > 0
          ? target.viewingRoomId
          : undefined;
      const payload =
        viewingSessionId !== undefined || viewingRoomId !== undefined
          ? {
              ...(viewingSessionId === undefined ? {} : { viewingSessionId }),
              ...(viewingRoomId === undefined ? {} : { viewingRoomId }),
            }
          : undefined;
      void (payload === undefined ? bridge.notifyReady?.() : bridge.notifyReady?.(payload))?.catch(
        () => undefined,
      );
    }
    wasConnected = connected;
  };
  sync();
  return connection.subscribe(sync);
}

/** Forward a live Host notification to the native desktop shell when not suppressed by foreground viewing. */
export async function deliverShellNotificationMessage(options: {
  readonly bridge: Pick<ShellNotificationBridge, "getState" | "send">;
  readonly message: Parameters<typeof buildShellNotificationPayload>[0];
  readonly isViewingTarget: () => boolean;
  readonly recordBadgeNotification: (target: ShellBadgeNotificationTarget) => void;
}): Promise<void> {
  const state = await options.bridge.getState().catch(() => undefined);
  if (state === undefined || !state.enabled || options.isViewingTarget()) return;
  const { sessionId, roomId, kind } = options.message;
  options.recordBadgeNotification({ sessionId, roomId, kind });
  if (state.permission !== "granted") return;
  await options.bridge.send(buildShellNotificationPayload(options.message)).catch(() => undefined);
}
