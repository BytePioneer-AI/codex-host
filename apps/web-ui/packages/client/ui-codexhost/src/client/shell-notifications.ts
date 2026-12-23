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

export type AndroidNotificationReceipt = "received" | "opened" | "cancelled" | "retry";

export interface AndroidNotificationClickHandlers {
  readonly lifetimeSignal: AbortSignal;
  readonly beginNavigation: () => AbortSignal;
  readonly openRoom: (roomId: string, onSuperseded?: () => void) => void;
  readonly navigateSession: (
    sessionId: string,
    navigation: AbortSignal,
    receipt: (result: AndroidNotificationReceipt) => void,
  ) => void;
  readonly openLegacyNotification: (payload: ShellNotificationClickPayload) => void;
}

export interface AndroidNotificationBridge {
  openTarget(target: string, deliveryId: string): void;
  listen(): () => void;
}

export function createAndroidNotificationBridge(
  handlers: AndroidNotificationClickHandlers,
): AndroidNotificationBridge | undefined {
  const port = getAndroidNotificationPort();
  if (port === undefined) return undefined;
  port.postMessage("receipts:v2");
  const openTarget = (target: string, deliveryId: string): void => {
    const relay = deliveryId.startsWith("relay-");
    const receipt = (result: AndroidNotificationReceipt): void => {
      if (handlers.lifetimeSignal.aborted) return;
      const legacy = !relay && (result === "opened" || result === "retry");
      port.postMessage((legacy ? "received" : result) + ":" + deliveryId);
    };
    const cancel = (): void => receipt("cancelled");
    if (target.startsWith("room:") && target.length > 5) {
      handlers.openRoom(target.slice(5), relay ? cancel : undefined);
      receipt("received");
    } else if (target.startsWith("session:") && target.length > 8) {
      const navigation = handlers.beginNavigation();
      handlers.navigateSession(target.slice(8), navigation, (result) => {
        receipt(result);
        if (relay && (result === "received" || result === "retry")) {
          navigation.addEventListener("abort", cancel, { once: true });
        }
      });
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

type NativeShellWindow = Window & {
  __codexhostAndroidNotifications?: AndroidNotificationPort;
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
    candidate.__codexhostMobileHostSwitcher != null ||
    candidate.__codexhostAndroidHostSwitcher != null
  );
}
