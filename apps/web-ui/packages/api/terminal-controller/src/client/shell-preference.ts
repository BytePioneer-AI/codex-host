/** Browser-local shell preference; Host discovery decides whether the saved path is usable. */
import { scopeTerminalStoragePrefix } from "./relay-v2-scope.ts";

const KEY = "dsh.terminal.shell";
const REMOTE_SESSION_PREFIX = "web-remote:";

function decodeBase64UrlUtf8(input: string): string | undefined {
  try {
    const padded = input
      .replaceAll("-", "+")
      .replaceAll("_", "/")
      .padEnd(Math.ceil(input.length / 4) * 4, "=");
    if (typeof atob === "function") {
      const binary = atob(padded);
      const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0));
      return new TextDecoder().decode(bytes);
    }
    return undefined;
  } catch {
    return undefined;
  }
}

function preferenceKey(sessionId?: string): string {
  if (typeof sessionId === "string" && sessionId.startsWith(REMOTE_SESSION_PREFIX)) {
    const decoded = decodeBase64UrlUtf8(sessionId.slice(REMOTE_SESSION_PREFIX.length));
    if (decoded !== undefined) {
      try {
        const parsed: unknown = JSON.parse(decoded);
        if (Array.isArray(parsed) && typeof parsed[0] === "string" && parsed[0].length > 0) {
          return `${KEY}.${parsed[0]}`;
        }
      } catch {
        // Fall through to default key for draft or unrecognized formats.
      }
    }
  }
  return KEY;
}

/**
 * Read the browser preference scoped to the session's host.
 * @param sessionId - optional Session identity; remote peers use host-scoped storage.
 * @returns the last selected shell path, or null when storage is unavailable.
 */
export function preferredShell(sessionId?: string): string | null {
  try {
    return typeof localStorage === "undefined"
      ? null
      : localStorage.getItem(scopeTerminalStoragePrefix(preferenceKey(sessionId)));
  } catch (_storageUnavailable) {
    return null;
  }
}

/**
 * Remember the selected shell without making storage a startup dependency.
 * @param path - verified executable path offered by the Host.
 * @param sessionId - optional Session identity; remote peers use host-scoped storage.
 */
export function rememberShell(path: string, sessionId?: string): void {
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(scopeTerminalStoragePrefix(preferenceKey(sessionId)), path);
    }
  } catch (_storageUnavailable) {
    /* Private browsing or quota failure leaves this launch usable. */
  }
}
