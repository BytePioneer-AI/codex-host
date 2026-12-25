/** Client-side state and control contracts for right-sidebar browser element picking. */
import type { SidebarBrowserPickedElement } from "@codexhost/shared-contracts/sidebar-browser";
import type { HostObservable } from "@deepseek-ai/dsh-client-ui-slots";

/** Live screen geometry of the streamed canvas for coordinate mapping under zoom/resize. */
export interface ElementPickerStreamGeometry {
  readonly canvasRect: DOMRect;
  readonly frameWidth: number;
  readonly frameHeight: number;
}

/** Observable UI state for one streamed tab's element picker. */
export interface ElementPickerState {
  readonly active: boolean;
  readonly hovered: SidebarBrowserPickedElement | null;
  readonly selected: SidebarBrowserPickedElement | null;
  /** True after a viewport resize when the locked element's cached highlight box is stale. */
  readonly selectionBoxStale: boolean;
  readonly inspecting: boolean;
  readonly pickedCount: number;
}

/** Carrier-provided element picker control; only implemented by server-CDP Web stream mode. */
export interface BrowserElementPicker extends HostObservable<ElementPickerState> {
  setActive(active: boolean): void;
  toggle(): void;
  hover(x: number, y: number): void;
  clearHover(): void;
  select(x: number, y: number): void;
  clearSelection(): void;
  scroll(x: number, y: number, deltaX: number, deltaY: number): void;
  markAdded(): void;
  getGeometry(): ElementPickerStreamGeometry | undefined;
}
