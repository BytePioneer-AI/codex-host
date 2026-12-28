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
  openSession(sessionId: string, fallbackSessionId?: string): void;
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
  else if (parsed.kind === "session") {
    if (parsed.fallbackSessionId === undefined) target.openSession(parsed.sessionId);
    else target.openSession(parsed.sessionId, parsed.fallbackSessionId);
  }
}

export interface ShellHostNavigationStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

const PENDING_SHELL_HOST_ROUTE_KEY = "codexhost:pending-shell-host-route";

function resolveStorage(
  storage?: ShellHostNavigationStorage | null,
): ShellHostNavigationStorage | undefined {
  if (storage === null) return undefined;
  if (storage !== undefined) return storage;
  if (typeof window === "undefined") return undefined;
  try {
    return window.sessionStorage;
  } catch {
    return undefined;
  }
}

function readPendingShellHostRoute(
  storage?: ShellHostNavigationStorage | null,
): string | undefined {
  const target = resolveStorage(storage);
  if (target === undefined) return undefined;
  try {
    const value = target.getItem(PENDING_SHELL_HOST_ROUTE_KEY);
    return typeof value === "string" && value.length > 0 ? value : undefined;
  } catch {
    return undefined;
  }
}

function writePendingShellHostRoute(
  route: string,
  storage?: ShellHostNavigationStorage | null,
): void {
  const target = resolveStorage(storage);
  if (target === undefined) return;
  try {
    target.setItem(PENDING_SHELL_HOST_ROUTE_KEY, route);
  } catch {
    // Ignore restricted storage environments.
  }
}

/** Clears any queued shell route saved across an authentication reload. */
export function clearPendingShellHostRoute(storage?: ShellHostNavigationStorage | null): void {
  const target = resolveStorage(storage);
  if (target === undefined) return;
  try {
    target.removeItem(PENDING_SHELL_HOST_ROUTE_KEY);
  } catch {
    // Ignore restricted storage environments.
  }
}

/**
 * Subscribes to shell routes. While the Host connection is not ready only the
 * latest route is kept (and persisted in sessionStorage so a 401 auth reload
 * does not drop it before opening); once it becomes `"connected"` that single
 * target opens.
 */
export function watchShellHostNavigation(options: {
  bridge: ShellHostNavigationBridge;
  connection: ShellHostConnectionState;
  target: ShellHostNavigationTarget;
  storage?: ShellHostNavigationStorage | null;
}): () => void {
  const { bridge, connection, target, storage } = options;
  let pendingRoute: string | undefined = readPendingShellHostRoute(storage);
  let disposed = false;
  const isConnected = (): boolean => connection.getSnapshot() === "connected";
  const openPending = (): void => {
    if (disposed || pendingRoute === undefined || !isConnected()) return;
    const route = pendingRoute;
    pendingRoute = undefined;
    clearPendingShellHostRoute(storage);
    openShellHostRoute(route, target);
  };
  const unsubscribeConnection = connection.subscribe(openPending);
  const unsubscribeRoute = bridge.onRoute((route) => {
    if (disposed) return;
    if (isConnected()) {
      pendingRoute = undefined;
      clearPendingShellHostRoute(storage);
      openShellHostRoute(route, target);
      return;
    }
    pendingRoute = route;
    writePendingShellHostRoute(route, storage);
  });
  openPending();
  return () => {
    disposed = true;
    pendingRoute = undefined;
    unsubscribeRoute();
    unsubscribeConnection();
  };
}
