/** Client-owned observation of the optional Desktop preload and host waiting-for-idle updates. */
import { createSnapshotStore } from "@deepseek-ai/dsh-client-store";
import type {
  DesktopUpdateBridge,
  DesktopUpdatePresentation,
  DesktopUpdateView,
} from "../types.ts";

const UPDATE_WAITING_CHANGED_EVENT = "codexhost:update-waiting-changed";

interface HostWaitingState {
  readonly waitingCount: number;
  readonly version?: string;
}

function parseWaitingEventDetail(detail: unknown): HostWaitingState | null {
  if (typeof detail !== "object" || detail === null) return null;
  const record = detail as {
    restartWhenIdle?: { waitingCount?: unknown } | null;
    version?: unknown;
  };
  const waiting = record.restartWhenIdle;
  if (!waiting || typeof waiting !== "object") return null;
  const count = waiting.waitingCount;
  if (typeof count !== "number" || !Number.isFinite(count) || count < 0) return null;
  return {
    waitingCount: Math.trunc(count),
    ...(typeof record.version === "string" && record.version.length > 0
      ? { version: record.version }
      : {}),
  };
}

/** Owns one preload subscription across both sidebar locations. */
export class DesktopUpdateSource {
  /** Framework-observed carrier status shared by both sidebar controls. */
  readonly store = createSnapshotStore<DesktopUpdateView>({ failed: false, opening: false });
  private live = true;
  private received = false;
  private bridgePresentation: DesktopUpdatePresentation | undefined;
  private hostWaiting: HostWaitingState | null = null;
  private readonly unsubscribe: (() => void) | undefined;
  private readonly unsubscribeWaitingEvent: (() => void) | undefined;
  private openUpdatesSection: (() => void) | undefined;

  /** @param bridge - Optional isolated Electron API, absent in ordinary browsers. */
  constructor(
    private readonly bridge: DesktopUpdateBridge | undefined,
    openUpdatesSection?: () => void,
  ) {
    this.openUpdatesSection = openUpdatesSection;
    this.unsubscribe = bridge?.subscribe((presentation) => {
      if (!this.live) return;
      this.received = true;
      this.bridgePresentation = presentation;
      this.syncPresentation(false);
    });
    void bridge?.status().then(
      (presentation) => {
        if (this.live && !this.received) {
          this.bridgePresentation = presentation;
          this.syncPresentation(false);
        }
      },
      () => {
        if (this.live && !this.received) {
          this.store.set({ ...this.store.getSnapshot(), failed: true });
        }
      },
    );

    if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
      const onWaitingChanged = (event: Event): void => {
        if (!this.live) return;
        this.hostWaiting = parseWaitingEventDetail((event as CustomEvent<unknown>).detail);
        this.syncPresentation(this.store.getSnapshot().failed);
      };
      window.addEventListener(UPDATE_WAITING_CHANGED_EVENT, onWaitingChanged);
      this.unsubscribeWaitingEvent = () => {
        window.removeEventListener(UPDATE_WAITING_CHANGED_EVENT, onWaitingChanged);
      };
    }
  }

  setOpenUpdatesSection(handler: (() => void) | undefined): void {
    this.openUpdatesSection = handler;
  }

  private syncPresentation(failed: boolean): void {
    const current = this.store.getSnapshot();
    const presentation: DesktopUpdatePresentation | undefined = this.hostWaiting
      ? {
          phase: "waiting-for-idle",
          waitingCount: this.hostWaiting.waitingCount,
          ...(this.hostWaiting.version !== undefined ? { version: this.hostWaiting.version } : {}),
        }
      : this.bridgePresentation;
    this.store.set({
      ...current,
      ...(presentation !== undefined ? { presentation } : { presentation: undefined }),
      failed: this.hostWaiting ? false : failed,
    });
  }

  /** Invoke one user action; subsequent clicks join the shell-owned operation. */
  open(): void {
    if (!this.live) return;
    const state = this.store.getSnapshot();
    if (state.presentation?.phase === "waiting-for-idle" && this.openUpdatesSection) {
      this.openUpdatesSection();
      return;
    }
    if (this.bridge === undefined) {
      this.openUpdatesSection?.();
      return;
    }
    if (
      state.opening ||
      (state.presentation !== undefined &&
        ["checking", "downloading", "verifying", "installing"].includes(state.presentation.phase))
    )
      return;
    this.store.set({ ...state, opening: true });
    void this.bridge
      .open()
      .catch(() => {
        if (this.live) this.store.set({ ...this.store.getSnapshot(), failed: true });
      })
      .finally(() => {
        if (this.live) this.store.set({ ...this.store.getSnapshot(), opening: false });
      });
  }

  /** Detach the carrier and ignore any pending status or action completion. */
  dispose(): void {
    this.live = false;
    this.unsubscribe?.();
    this.unsubscribeWaitingEvent?.();
  }
}
