/**
 * Native text-selection menu bridge for the iOS shell.
 *
 * WKWebView shows the system edit menu (Copy, Look Up, Translate…) for every
 * text selection, and a web popover drawn beside it fights that menu for the
 * same space. When the iOS shell injects `window.__codexhostNativeSelectionMenu`,
 * selection actions are published to it instead and appear as items of the
 * system menu; picking one calls back here.
 *
 * Several surfaces may watch selections at once (chat, document preview,
 * groups), but the page has only one selection. The surface that last
 * published actions owns the menu until it publishes none.
 */

/** One action shown in the native edit menu. */
export interface NativeSelectionMenuItem {
  readonly id: string;
  readonly label: string;
}

interface NativeSelectionMenuBridge {
  readonly version: 1;
  update(items: readonly NativeSelectionMenuItem[]): void;
  onAction(listener: (action: { readonly id: string }) => void): () => void;
}

let activeOwner: object | null = null;
let activePerform: ((id: string) => void) | null = null;
let lastPublished = "";
// The listener lives as long as the bridge, which outlasts every surface.
let subscribedBridge: NativeSelectionMenuBridge | null = null;

/** The shell's bridge, when the page runs inside an app that supports it. */
function bridge(): NativeSelectionMenuBridge | undefined {
  if (typeof window === "undefined") return undefined;
  const candidate = (
    window as { __codexhostNativeSelectionMenu?: Partial<NativeSelectionMenuBridge> }
  ).__codexhostNativeSelectionMenu;
  if (
    candidate?.version !== 1 ||
    typeof candidate.update !== "function" ||
    typeof candidate.onAction !== "function"
  ) {
    return undefined;
  }
  return candidate as NativeSelectionMenuBridge;
}

/** True when selection actions belong in the system edit menu instead of a web popover. */
export function hasNativeSelectionMenu(): boolean {
  return bridge() !== undefined;
}

function send(target: NativeSelectionMenuBridge, items: readonly NativeSelectionMenuItem[]): void {
  const serialized = JSON.stringify(items);
  if (serialized === lastPublished) return;
  lastPublished = serialized;
  target.update(items);
}

/**
 * Publish the actions `owner` offers for the current selection; an empty list
 * withdraws them. Only the owner that holds the menu can clear it.
 */
export function publishNativeSelectionMenu(
  owner: object,
  items: readonly NativeSelectionMenuItem[],
  perform: (id: string) => void,
): void {
  const target = bridge();
  if (target === undefined) {
    if (activeOwner === owner) {
      activeOwner = null;
      activePerform = null;
    }
    return;
  }
  if (subscribedBridge !== target) {
    subscribedBridge = target;
    lastPublished = "";
    target.onAction((action) => {
      activePerform?.(action.id);
    });
  }
  if (items.length > 0) {
    activeOwner = owner;
    activePerform = perform;
    send(target, items);
    return;
  }
  if (activeOwner !== owner) return;
  activeOwner = null;
  activePerform = null;
  send(target, []);
}
