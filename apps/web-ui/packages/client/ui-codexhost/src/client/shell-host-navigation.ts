/** Desktop-shell host route bridge: switch sessions/rooms in place without reloading the Web UI. */

import type { RelatedThreadTarget } from "@codexhost/shared-contracts";

import { parseRelatedDeepLink } from "./related-threads/related-threads-deeplink.ts";

export interface ShellHostNavigationBridge {
  onRoute(listener: (route: string) => void): () => void;
}

/** Host connection state source; the Web UI can only open targets once it is `"connected"`. */
export interface ShellHostConnectionState {
  getSnapshot(): string | undefined;
  subscribe(listener: () => void): () => void;
}

export interface ShellHostNavigationTarget {
  openRoom(roomId: string): void;
  openRelated(target: RelatedThreadTarget): void;
  showRelatedUnavailable(): void;
  openSession(sessionId: string): void;
}

type NativeShellWindow = Window & {
  __codexhostHostNavigation?: Partial<ShellHostNavigationBridge>;
};

function isShellHostNavigationBridge(
  candidate: Partial<ShellHostNavigationBridge> | undefined,
): candidate is ShellHostNavigationBridge {
  return candidate !== undefined && typeof candidate.onRoute === "function";
}

export function getShellHostNavigationBridge(
  targetWindow: Window | undefined = typeof window === "undefined" ? undefined : window,
): ShellHostNavigationBridge | undefined {
  const candidate = (targetWindow as NativeShellWindow | undefined)?.__codexhostHostNavigation;
  return isShellHostNavigationBridge(candidate) ? candidate : undefined;
}

/** Opens a shell route such as `/?session=...` or `/?room=...` with the in-page navigation handlers. */
export function openShellHostRoute(route: string, target: ShellHostNavigationTarget): void {
  const parsed = parseRelatedDeepLink(new URL(route, "http://127.0.0.1/"));
  if (parsed.kind === "room") target.openRoom(parsed.roomId);
  else if (parsed.kind === "explicit-related") target.openRelated(parsed.target);
  else if (parsed.kind === "invalid-related") target.showRelatedUnavailable();
  else if (parsed.kind === "session") target.openSession(parsed.sessionId);
}

/**
 * Subscribes to shell routes. While the Host connection is not ready only the
 * latest route is kept; once it becomes `"connected"` that single target opens.
 */
export function watchShellHostNavigation(options: {
  bridge: ShellHostNavigationBridge;
  connection: ShellHostConnectionState;
  target: ShellHostNavigationTarget;
}): () => void {
  const { bridge, connection, target } = options;
  let pendingRoute: string | undefined;
  let disposed = false;
  const isConnected = (): boolean => connection.getSnapshot() === "connected";
  const openPending = (): void => {
    if (disposed || pendingRoute === undefined || !isConnected()) return;
    const route = pendingRoute;
    pendingRoute = undefined;
    openShellHostRoute(route, target);
  };
  const unsubscribeConnection = connection.subscribe(openPending);
  const unsubscribeRoute = bridge.onRoute((route) => {
    if (disposed) return;
    if (isConnected()) {
      pendingRoute = undefined;
      openShellHostRoute(route, target);
      return;
    }
    pendingRoute = route;
  });
  return () => {
    disposed = true;
    pendingRoute = undefined;
    unsubscribeRoute();
    unsubscribeConnection();
  };
}
