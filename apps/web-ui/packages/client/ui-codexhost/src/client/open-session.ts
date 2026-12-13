/** Native-shell Thread navigation bridge for the shared extension backend's openSession. */

export interface OpenSessionBridge {
  subscribe(listener: (threadId: string) => void): () => void;
}

type NativeShellWindow = Window & {
  __codexhostOpenSession?: Partial<OpenSessionBridge>;
};

export function getOpenSessionBridge(
  targetWindow: Window | undefined = typeof window === "undefined" ? undefined : window,
): OpenSessionBridge | undefined {
  const candidate = (targetWindow as NativeShellWindow | undefined)?.__codexhostOpenSession;
  if (candidate === undefined || typeof candidate.subscribe !== "function") return undefined;
  return candidate as OpenSessionBridge;
}
