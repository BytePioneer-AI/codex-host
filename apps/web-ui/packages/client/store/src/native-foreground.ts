/**
 * Desktop shell bridge for handing off Windows foreground activation permission
 * (`AllowSetForegroundWindow(ASFW_ANY)`) from the focused Tauri window before
 * the local Host/Web Server launches an external app or reveals a folder.
 */

export interface CodexhostWindowsBridge {
  allowForeground(): Promise<boolean>;
}

type WindowsBridgeTarget = {
  readonly __codexhostWindows?: Partial<CodexhostWindowsBridge> | undefined;
};

/**
 * Ask the focused native desktop shell (when present) to grant foreground
 * activation permission to the next external process spawned on behalf of a
 * user click. Resolves to `false` silently in plain browsers, remote peer
 * origins, or older desktop shell builds without the bridge.
 */
export async function allowNativeForegroundHandoff(
  targetWindow: WindowsBridgeTarget | undefined = typeof window === "undefined"
    ? undefined
    : (window as unknown as WindowsBridgeTarget),
): Promise<boolean> {
  const fn = targetWindow?.__codexhostWindows?.allowForeground;
  if (typeof fn !== "function") return false;
  try {
    return Boolean(await fn());
  } catch {
    return false;
  }
}
