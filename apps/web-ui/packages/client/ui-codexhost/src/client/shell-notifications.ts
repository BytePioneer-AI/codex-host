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
  /** Whether the Windows taskbar icon flashes on new background notifications. */
  readonly flashTaskbar?: boolean;
  /** Absent or false when the shell platform does not support taskbar flashing. */
  readonly flashSupported?: boolean;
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
  /** Enables or disables optional Windows taskbar icon flashing on new notifications. */
  setFlashTaskbar?(enabled: boolean): Promise<boolean>;
  /** Shows the unread session count on the application icon; `0` clears it. */
  setBadgeCount?(count: number): Promise<boolean>;
  onClick(listener: (payload: ShellNotificationClickPayload) => void): () => void;
  openSystemSettings?: () => Promise<void>;
}

interface AndroidNotificationPort {
  postMessage(message: string): void;
  onmessage: ((event: MessageEvent<string>) => void) | null;
}

type NativeShellWindow = Window & {
  __codexhostAndroidNotifications?: AndroidNotificationPort;
  __codexhostNotifications?: Partial<ShellNotificationBridge>;
  __CODEXHOST_DESKTOP_SHELL__?: boolean;
  __CODEXHOST_NATIVE_SHELL__?: boolean;
  __codexhostAndroidHostSwitcher?: unknown;
};

export function getAndroidNotificationPort(): AndroidNotificationPort | undefined {
  if (typeof window === "undefined") return undefined;
  const port = (window as NativeShellWindow).__codexhostAndroidNotifications;
  return typeof port?.postMessage === "function" ? port : undefined;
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
    candidate.__codexhostAndroidHostSwitcher != null
  );
}
