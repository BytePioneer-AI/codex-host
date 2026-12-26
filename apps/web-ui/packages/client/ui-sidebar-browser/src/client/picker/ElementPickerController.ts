/**
 * Client-side state machine for server-CDP element picking on a streamed sidebar browser tab.
 *
 * Handles hover throttling/deduplication, monotonic request sequencing, click selection locking,
 * and automatic invalidation on navigation, resize, carrier switches, hide, and disconnect.
 */
import { createSnapshotStore, type SnapshotStore } from "@deepseek-ai/dsh-client-store";
import type {
  SidebarBrowserClientMessage,
  SidebarBrowserPickerResetReason,
  SidebarBrowserPickerServerMessage,
} from "@codexhost/shared-contracts/sidebar-browser";
import type {
  BrowserElementPicker,
  ElementPickerState,
  ElementPickerStreamGeometry,
} from "./types.ts";

const HOVER_THROTTLE_MS = 55;

const IDLE_PICKER_STATE: ElementPickerState = {
  active: false,
  hovered: null,
  selected: null,
  selectionBoxStale: false,
  inspecting: false,
  pickedCount: 0,
};

export interface ElementPickerControllerDeps {
  readonly send: (message: SidebarBrowserClientMessage) => void;
  readonly getGeometry: () => ElementPickerStreamGeometry | undefined;
  readonly canActivate: () => boolean;
}

export class ElementPickerController implements BrowserElementPicker {
  private readonly store: SnapshotStore<ElementPickerState>;
  private nextRequestId = 0;
  private latestHoverRequestId = 0;
  private latestSelectRequestId = 0;
  private lastHoverSentAt = 0;
  private lastHoverKey: string | undefined;
  private pendingHover: { readonly x: number; readonly y: number } | undefined;
  private hoverTimer: ReturnType<typeof setTimeout> | undefined;
  private disposed = false;

  constructor(private readonly deps: ElementPickerControllerDeps) {
    this.store = createSnapshotStore(IDLE_PICKER_STATE);
  }

  getSnapshot = (): ElementPickerState => this.store.getSnapshot();
  subscribe = (listener: () => void): (() => void) => this.store.subscribe(listener);

  getGeometry(): ElementPickerStreamGeometry | undefined {
    return this.deps.getGeometry();
  }

  setActive(active: boolean): void {
    if (this.disposed) return;
    const current = this.store.getSnapshot();
    if (active) {
      if (!this.deps.canActivate()) return;
      if (current.active) return;
      this.store.set({
        active: true,
        hovered: null,
        selected: null,
        selectionBoxStale: false,
        inspecting: false,
        pickedCount: 0,
      });
      return;
    }
    this.deactivate(true);
  }

  toggle(): void {
    this.setActive(!this.store.getSnapshot().active);
  }

  hover(x: number, y: number): void {
    if (this.disposed) return;
    const current = this.store.getSnapshot();
    if (!current.active || current.selected !== null || current.inspecting) return;
    const rx = Math.round(x);
    const ry = Math.round(y);
    const key = `${String(rx)},${String(ry)}`;
    if (key === this.lastHoverKey && this.pendingHover === undefined) return;

    const now = Date.now();
    const elapsed = now - this.lastHoverSentAt;
    if (elapsed >= HOVER_THROTTLE_MS && this.hoverTimer === undefined) {
      this.dispatchHover(rx, ry, key, now);
      return;
    }

    this.pendingHover = { x: rx, y: ry };
    if (this.hoverTimer === undefined) {
      this.hoverTimer = setTimeout(
        () => {
          this.hoverTimer = undefined;
          const queued = this.pendingHover;
          this.pendingHover = undefined;
          if (queued === undefined) return;
          const snap = this.store.getSnapshot();
          if (this.disposed || !snap.active || snap.selected !== null || snap.inspecting) return;
          const queuedKey = `${String(queued.x)},${String(queued.y)}`;
          if (queuedKey === this.lastHoverKey) return;
          this.dispatchHover(queued.x, queued.y, queuedKey, Date.now());
        },
        Math.max(10, HOVER_THROTTLE_MS - elapsed),
      );
    }
  }

  clearHover(): void {
    this.clearHoverTimer();
    this.lastHoverKey = undefined;
    this.latestHoverRequestId = ++this.nextRequestId;
    const current = this.store.getSnapshot();
    if (current.hovered !== null) {
      this.store.set({ ...current, hovered: null });
    }
  }

  select(x: number, y: number): void {
    if (this.disposed) return;
    const current = this.store.getSnapshot();
    if (!current.active) return;
    this.clearHoverTimer();
    this.lastHoverKey = undefined;
    const requestId = ++this.nextRequestId;
    this.latestSelectRequestId = requestId;
    this.latestHoverRequestId = requestId;
    this.store.set({ ...current, inspecting: true });
    this.deps.send({
      type: "picker-inspect",
      action: "select",
      requestId,
      x: Math.round(x),
      y: Math.round(y),
    });
  }

  clearSelection(): void {
    if (this.disposed) return;
    const current = this.store.getSnapshot();
    if (!current.active) return;
    this.latestSelectRequestId = ++this.nextRequestId;
    this.lastHoverKey = undefined;
    if (current.selected !== null || current.inspecting) {
      this.store.set({
        ...current,
        selected: null,
        selectionBoxStale: false,
        hovered: null,
        inspecting: false,
      });
    }
  }

  scroll(x: number, y: number, deltaX: number, deltaY: number): void {
    if (this.disposed) return;
    const current = this.store.getSnapshot();
    if (!current.active || current.selected !== null || current.inspecting) return;
    this.clearHover();
    this.deps.send({ type: "wheel", x, y, deltaX, deltaY });
  }

  markAdded(): void {
    if (this.disposed) return;
    const current = this.store.getSnapshot();
    if (!current.active) return;
    this.latestSelectRequestId = ++this.nextRequestId;
    this.lastHoverKey = undefined;
    this.store.set({
      ...current,
      hovered: null,
      selected: null,
      selectionBoxStale: false,
      inspecting: false,
      pickedCount: current.pickedCount + 1,
    });
  }

  handleServerMessage(message: SidebarBrowserPickerServerMessage): void {
    if (this.disposed) return;
    if (message.type === "picker-reset") {
      this.invalidate(message.reason);
      return;
    }
    const current = this.store.getSnapshot();
    if (!current.active) return;
    if (message.action === "select") {
      if (message.requestId !== this.latestSelectRequestId) return;
      this.store.set({
        ...current,
        hovered: message.element,
        selected: message.element,
        selectionBoxStale: false,
        inspecting: false,
      });
      return;
    }
    if (
      current.selected !== null ||
      current.inspecting ||
      message.requestId !== this.latestHoverRequestId
    ) {
      return;
    }
    this.store.set({ ...current, hovered: message.element });
  }

  invalidate(reason: SidebarBrowserPickerResetReason | "agent_driving"): void {
    if (this.disposed) return;
    this.clearHoverTimer();
    this.lastHoverKey = undefined;
    const bump = ++this.nextRequestId;
    this.latestHoverRequestId = bump;
    this.latestSelectRequestId = bump;
    const current = this.store.getSnapshot();
    if (!current.active) return;
    if (reason === "closed") {
      this.store.set(IDLE_PICKER_STATE);
      return;
    }
    if (reason === "resize" || reason === "agent_driving") {
      // The page may move. Keep the selected element and its unsent note, but discard old bounds.
      if (
        current.hovered !== null ||
        current.inspecting ||
        (current.selected !== null && !current.selectionBoxStale)
      ) {
        this.store.set({
          ...current,
          hovered: null,
          inspecting: false,
          selectionBoxStale: current.selected !== null,
        });
      }
      return;
    }
    if (current.hovered !== null || current.selected !== null || current.inspecting) {
      this.store.set({
        ...current,
        hovered: null,
        selected: null,
        selectionBoxStale: false,
        inspecting: false,
      });
    }
  }

  deactivate(notifyServer = true): void {
    this.clearHoverTimer();
    this.lastHoverKey = undefined;
    const bump = ++this.nextRequestId;
    this.latestHoverRequestId = bump;
    this.latestSelectRequestId = bump;
    const current = this.store.getSnapshot();
    if (!current.active) return;
    this.store.set(IDLE_PICKER_STATE);
    if (notifyServer) {
      this.deps.send({ type: "picker-cancel" });
    }
  }

  dispose(): void {
    this.deactivate(false);
    this.disposed = true;
  }

  private dispatchHover(x: number, y: number, key: string, now: number): void {
    this.lastHoverSentAt = now;
    this.lastHoverKey = key;
    const requestId = ++this.nextRequestId;
    this.latestHoverRequestId = requestId;
    this.deps.send({
      type: "picker-inspect",
      action: "hover",
      requestId,
      x,
      y,
    });
  }

  private clearHoverTimer(): void {
    clearTimeout(this.hoverTimer);
    this.hoverTimer = undefined;
    this.pendingHover = undefined;
  }
}
