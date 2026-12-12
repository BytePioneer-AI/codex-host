/** Desktop shell bridge contract to the official Codex Desktop, injected on the live Web page only. */

export interface CodexDesktopBridge {
  isInstalled(): Promise<boolean>;
  open(): Promise<void>;
}

export interface CodexDesktopRowFace {
  bridge: CodexDesktopBridge;
}

declare global {
  interface Window {
    __codexhostCodexDesktop?: Partial<CodexDesktopBridge>;
  }
}

export function getCodexDesktopBridge(
  targetWindow: Window | undefined = typeof window === "undefined" ? undefined : window,
): CodexDesktopBridge | undefined {
  const candidate = targetWindow?.__codexhostCodexDesktop;
  return typeof candidate?.isInstalled === "function" && typeof candidate.open === "function"
    ? (candidate as CodexDesktopBridge)
    : undefined;
}
