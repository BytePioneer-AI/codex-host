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

export type OpenRouteInNewWindowResult =
  { readonly ok: true } | { readonly ok: false; readonly error: string };

/**
 * Open a validated root route (`/?session=...` or `/?room=...`) in a separate
 * Desktop Shell OS window when available, falling back to `window.open` in browser mode.
 */
export async function openRouteInNewWindow(
  route: string,
  title?: string,
): Promise<OpenRouteInNewWindowResult> {
  if (typeof window === "undefined") {
    return { ok: false, error: "Window environment is unavailable" };
  }
  const bridge = window.__codexhostWindows;
  if (typeof bridge?.openSession === "function") {
    try {
      await bridge.openSession(route, title);
      return { ok: true };
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }
  try {
    const targetUrl = new URL(route, window.location.href).toString();
    // With `noopener,noreferrer`, browsers intentionally return `null` even on success.
    window.open(targetUrl, "_blank", "noopener,noreferrer");
    return { ok: true };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}
