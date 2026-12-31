/**
 * Desktop shell bridge for opening the OS-native folder selection dialog
 * (`window.__codexhostShell.pickDirectory`) on trusted local `home_web` main windows.
 */

export interface NativePickDirectoryOptions {
  readonly defaultPath?: string;
  readonly title?: string;
}

export interface CodexhostShellDirectoryBridge {
  pickDirectory(options?: NativePickDirectoryOptions): Promise<string | null>;
}

type ShellDirectoryBridgeTarget = {
  readonly __codexhostShell?: Partial<CodexhostShellDirectoryBridge> | undefined;
};

function resolveBridgeTarget(
  targetWindow?: ShellDirectoryBridgeTarget,
): ShellDirectoryBridgeTarget | undefined {
  if (targetWindow !== undefined) return targetWindow;
  return typeof window === "undefined"
    ? undefined
    : (window as unknown as ShellDirectoryBridgeTarget);
}

/**
 * True when running inside the trusted local desktop shell main window with
 * native folder dialog support. Returns `false` in plain browsers, mobile Web,
 * remote peer origins (`active_web`), and standalone session windows.
 */
export function canPickNativeDirectory(targetWindow?: ShellDirectoryBridgeTarget): boolean {
  return typeof resolveBridgeTarget(targetWindow)?.__codexhostShell?.pickDirectory === "function";
}

/**
 * Open the OS-native directory picker via `window.__codexhostShell.pickDirectory`.
 * Returns the selected absolute directory path, or `null` when unavailable or cancelled.
 */
export async function pickNativeDirectory(
  options?: NativePickDirectoryOptions,
  targetWindow?: ShellDirectoryBridgeTarget,
): Promise<string | null> {
  const fn = resolveBridgeTarget(targetWindow)?.__codexhostShell?.pickDirectory;
  if (typeof fn !== "function") return null;
  const payload: { defaultPath?: string; title?: string } = {};
  if (typeof options?.defaultPath === "string" && options.defaultPath.trim().length > 0) {
    payload.defaultPath = options.defaultPath.trim();
  }
  if (typeof options?.title === "string" && options.title.trim().length > 0) {
    payload.title = options.title.trim();
  }
  const picked = await fn(Object.keys(payload).length > 0 ? payload : undefined);
  if (typeof picked !== "string") return null;
  const trimmed = picked.trim();
  return trimmed.length > 0 ? trimmed : null;
}
