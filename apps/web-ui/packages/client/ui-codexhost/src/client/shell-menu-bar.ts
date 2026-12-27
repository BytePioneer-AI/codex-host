/** Desktop-shell macOS menu bar icon preference controller. */
import { createSnapshotStore } from "@deepseek-ai/dsh-client-store";

export interface ShellMenuBarIconState {
  readonly visible: boolean;
}

export interface ShellMenuBarIconBridge {
  getState(): ShellMenuBarIconState;
  refresh(): Promise<ShellMenuBarIconState>;
  setVisible(visible: boolean): Promise<ShellMenuBarIconState>;
  subscribe(listener: (state: ShellMenuBarIconState) => void): () => void;
}

type BridgeWindow = Window & {
  __codexhostMenuBarIcon?: Partial<ShellMenuBarIconBridge>;
};

export function getShellMenuBarIconBridge(
  targetWindow: Window | undefined = typeof window === "undefined" ? undefined : window,
): ShellMenuBarIconBridge | undefined {
  const candidate = (targetWindow as BridgeWindow | undefined)?.__codexhostMenuBarIcon;
  if (
    candidate === undefined ||
    typeof candidate.getState !== "function" ||
    typeof candidate.refresh !== "function" ||
    typeof candidate.setVisible !== "function" ||
    typeof candidate.subscribe !== "function"
  ) {
    return undefined;
  }
  return candidate as ShellMenuBarIconBridge;
}

export class ShellMenuBarIconController {
  private readonly store;
  private readonly unsubBridge: () => void;
  private disposed = false;

  constructor(private readonly bridge: ShellMenuBarIconBridge) {
    const initial = normalizeSnapshot(bridge.getState());
    this.store = createSnapshotStore<ShellMenuBarIconState>(initial);
    this.unsubBridge = bridge.subscribe((next) => {
      if (!this.disposed) this.store.set(normalizeSnapshot(next));
    });
    void bridge
      .refresh()
      .then((next) => {
        if (!this.disposed) this.store.set(normalizeSnapshot(next));
      })
      .catch(() => {});
  }

  readonly subscribe = (listener: () => void): (() => void) => this.store.subscribe(listener);
  readonly getSnapshot = (): ShellMenuBarIconState => this.store.getSnapshot();

  async setVisible(visible: boolean): Promise<void> {
    if (this.disposed) return;
    try {
      const next = await this.bridge.setVisible(visible);
      if (!this.disposed) this.store.set(normalizeSnapshot(next));
    } catch {
      // Native failures preserve the last confirmed visibility state.
    }
  }

  dispose(): void {
    this.disposed = true;
    this.unsubBridge();
  }
}

function normalizeSnapshot(raw: ShellMenuBarIconState | undefined): ShellMenuBarIconState {
  const visible = typeof raw?.visible === "boolean" ? raw.visible : true;
  return { visible };
}
