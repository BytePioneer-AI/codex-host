/** Native-shell notification bridge (Desktop shell and future mobile shells) and carrier detection. */

export type ShellNotificationPermission = "granted" | "denied" | "prompt" | "unsupported";

/** Reminder style once native-shell notifications are enabled. */
export type ShellNotificationMode = "banner" | "badge" | "both";

export interface ShellNotificationState {
  readonly enabled: boolean;
  readonly permission: ShellNotificationPermission;
  /** Absent on shells that predate reminder styles; treated as `banner`. */
  readonly mode?: ShellNotificationMode;
  /** Absent or false when the shell platform has no application-icon badge. */
  readonly badgeSupported?: boolean;
}

export interface ShellNotificationPayload {
  readonly title: string;
  readonly body: string;
  readonly tag?: string;
  readonly sessionId?: string;
  readonly roomId?: string;
  readonly kind: string;
}

export interface ShellNotificationClickPayload {
  readonly sessionId?: string;
  readonly roomId?: string;
}

export interface ShellNotificationBridge {
  getState(): Promise<ShellNotificationState>;
  requestPermission(): Promise<ShellNotificationPermission>;
  setEnabled(enabled: boolean): Promise<boolean>;
  send(payload: ShellNotificationPayload): Promise<boolean>;
  /** Selects the reminder style; only shells that know reminder styles provide it. */
  setMode?(mode: ShellNotificationMode): Promise<ShellNotificationMode>;
  /** Shows the unread session count on the application icon; `0` clears it. */
  setBadgeCount?(count: number): Promise<boolean>;
  onClick(listener: (payload: ShellNotificationClickPayload) => void): () => void;
  openSystemSettings?: () => Promise<void>;
}

interface AndroidNotificationPort {
  postMessage(message: string): void;
  onmessage: ((event: MessageEvent<string>) => void) | null;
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
  onNotificationClick(
    listener: (payload: { sessionId?: string; roomId?: string }) => void,
  ): () => void;
  updateForegroundState?(state: MobileForegroundState): void;
}

type NativeShellWindow = Window & {
  __codexhostAndroidNotifications?: AndroidNotificationPort;
  __codexhostMobileNotifications?: Partial<MobileNotificationsBridge>;
  __codexhostNotifications?: Partial<ShellNotificationBridge>;
  __CODEXHOST_DESKTOP_SHELL__?: boolean;
  __CODEXHOST_NATIVE_SHELL__?: boolean;
  __codexhostMobileHostSwitcher?: unknown;
  __codexhostAndroidHostSwitcher?: unknown;
};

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
