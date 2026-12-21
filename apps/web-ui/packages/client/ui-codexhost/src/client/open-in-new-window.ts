/**
 * Open a single chat session or group room in an independent OS window (Desktop Shell)
 * or a new browser window/tab (standalone Web mode).
 */

interface DesktopShellWindowsBridge {
  readonly openSession?: (route: string, title?: string) => Promise<string>;
}

declare global {
  interface Window {
    __codexhostWindows?: DesktopShellWindowsBridge;
  }
}

export function buildSessionWindowRoute(sessionId: string): string {
  return `/?session=${encodeURIComponent(sessionId)}`;
}

export function buildGroupRoomWindowRoute(roomId: string): string {
  return `/?room=${encodeURIComponent(roomId)}`;
}

/**
 * Open a validated root route (`/?session=...` or `/?room=...`) in a separate
 * Desktop Shell OS window when available, falling back to `window.open` in browser mode.
 */
export async function openRouteInNewWindow(route: string, title?: string): Promise<boolean> {
  if (typeof window === "undefined") return false;
  const bridge = window.__codexhostWindows;
  if (typeof bridge?.openSession === "function") {
    try {
      await bridge.openSession(route, title);
      return true;
    } catch {
      return false;
    }
  }
  try {
    const targetUrl = new URL(route, window.location.href).toString();
    const opened = window.open(targetUrl, "_blank", "noopener,noreferrer");
    return opened !== null;
  } catch {
    return false;
  }
}
