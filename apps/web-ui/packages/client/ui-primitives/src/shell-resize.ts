/**
 * Shared shell-resize coordination for pane divider drags (`data-dragging`),
 * inner conversation width drags (`data-width-dragging`), and discrete sidebar
 * collapse/expand transitions (`data-animating`) on `[data-cx-region="app"]`.
 *
 * Lets expensive ResizeObserver consumers (transcript virtualizers, turn rail,
 * dock pane measurements, xterm refits) defer non-essential recalculations
 * while shell geometry is actively moving and flush once on settle.
 */

export const SHELL_APP_SELECTOR = '[data-cx-region="app"]';
const SHELL_RESIZE_ATTRIBUTES = ["data-dragging", "data-width-dragging", "data-animating"] as const;
export const SHELL_RESIZE_SELECTOR =
  '[data-cx-region="app"][data-dragging], [data-cx-region="app"][data-width-dragging], [data-cx-region="app"][data-animating]';

function hasShellResizeAttribute(app: Element): boolean {
  return (
    app.hasAttribute("data-dragging") ||
    app.hasAttribute("data-width-dragging") ||
    app.hasAttribute("data-animating")
  );
}

interface SharedWatcher {
  readonly observer: MutationObserver;
  readonly listeners: Set<(resizing: boolean) => void>;
  last: boolean;
}

const watchers = new WeakMap<Element, SharedWatcher>();
let cachedAppRoot: Element | null = null;

function resolveAppRoot(element: Element | null | undefined): Element | null {
  if (element) {
    return element.closest(SHELL_APP_SELECTOR);
  }
  if (cachedAppRoot?.isConnected) return cachedAppRoot;
  if (typeof document === "undefined") return null;
  cachedAppRoot = document.querySelector(SHELL_APP_SELECTOR);
  return cachedAppRoot;
}

/** Whether `element` sits inside (or the document currently has) an actively resizing AppFrame. */
export function isShellResizing(element?: Pick<Element, "closest"> | null): boolean {
  if (element) return element.closest(SHELL_RESIZE_SELECTOR) !== null;
  const app = resolveAppRoot(null);
  return app !== null && hasShellResizeAttribute(app);
}

/**
 * Observe shell resize attribute transitions (`data-dragging`,
 * `data-width-dragging`, `data-animating`) on the nearest AppFrame root using
 * one shared MutationObserver per shell root.
 */
export function observeShellResize(
  element: Element | null | undefined,
  onChange: (resizing: boolean) => void,
): () => void {
  if (typeof MutationObserver === "undefined") return () => {};
  const app = resolveAppRoot(element);
  if (app === null) return () => {};

  let entry = watchers.get(app);
  if (entry === undefined) {
    const listeners = new Set<(resizing: boolean) => void>();
    const state: SharedWatcher = {
      listeners,
      last: hasShellResizeAttribute(app),
      observer: new MutationObserver(() => {
        const next = hasShellResizeAttribute(app);
        if (next === state.last) return;
        state.last = next;
        for (const listener of [...state.listeners]) {
          listener(next);
        }
      }),
    };
    state.observer.observe(app, {
      attributes: true,
      attributeFilter: [...SHELL_RESIZE_ATTRIBUTES],
    });
    watchers.set(app, state);
    entry = state;
  }

  entry.listeners.add(onChange);
  return () => {
    const current = watchers.get(app);
    if (current === undefined) return;
    current.listeners.delete(onChange);
    if (current.listeners.size === 0) {
      current.observer.disconnect();
      watchers.delete(app);
    }
  };
}

export interface ShellResizeDeferrer {
  /**
   * Returns true while the enclosing AppFrame is being dragged and arms a single
   * `onSettle` callback when `data-dragging` clears.
   */
  defer(): boolean;
  /** Cancels any pending settle run and stops observing the AppFrame. */
  dispose(): void;
}

/**
 * Defer expensive resize work while a pane divider is actively dragged, flushing
 * `onSettle` once when the drag finishes if any resize occurred in between.
 */
export function createShellResizeDeferrer(
  element: Element | null | undefined,
  onSettle: () => void,
): ShellResizeDeferrer {
  let pending = false;
  let disposed = false;
  const stop = observeShellResize(element, (resizing) => {
    if (disposed || resizing || !pending) return;
    pending = false;
    onSettle();
  });

  return {
    defer(): boolean {
      if (disposed || !isShellResizing(element)) return false;
      pending = true;
      return true;
    },
    dispose(): void {
      if (disposed) return;
      disposed = true;
      pending = false;
      stop();
    },
  };
}

/**
 * Vertical TanStack Virtual `observeElementRect` implementation that avoids
 * forced layout reads and defers width-only updates while a pane divider is
 * actively dragged, preventing per-pixel full-transcript re-renders and
 * `measureElement(null)` sweeps.
 */
export function observeVerticalScrollRect<TScrollElement extends Element>(
  instance: {
    readonly scrollElement: TScrollElement | null;
    readonly targetWindow: Window | null;
  },
  cb: (rect: { width: number; height: number }) => void,
): (() => void) | undefined {
  const element = instance.scrollElement;
  if (element === null) return undefined;
  const targetWindow = instance.targetWindow;
  if (targetWindow === null) return undefined;

  let lastWidth = -1;
  let lastHeight = -1;
  const emit = (width: number, height: number): void => {
    const roundedW = Math.round(width);
    const roundedH = Math.round(height);
    if (roundedW === lastWidth && roundedH === lastHeight) return;
    lastWidth = roundedW;
    lastHeight = roundedH;
    cb({ width: roundedW, height: roundedH });
  };

  const readFromElement = (): { width: number; height: number } => {
    if (element instanceof HTMLElement && (element.offsetWidth > 0 || element.offsetHeight > 0)) {
      return { width: element.offsetWidth, height: element.offsetHeight };
    }
    const rect = element.getBoundingClientRect();
    return { width: rect.width, height: rect.height };
  };

  const initial = readFromElement();
  emit(initial.width, initial.height);

  const Observer = targetWindow.ResizeObserver;
  if (typeof Observer !== "function") return undefined;

  let deferredWidth: number | null = null;
  let deferredHeight: number | null = null;
  const deferrer = createShellResizeDeferrer(element, () => {
    if (deferredWidth !== null && deferredHeight !== null) {
      const w = deferredWidth;
      const h = deferredHeight;
      deferredWidth = null;
      deferredHeight = null;
      emit(w, h);
      return;
    }
    const settled = readFromElement();
    emit(settled.width, settled.height);
  });

  const observer = new Observer((entries) => {
    const entry = entries[entries.length - 1];
    const box = entry?.contentBoxSize?.[0];
    let width: number;
    let height: number;
    if (box !== undefined) {
      width = box.inlineSize;
      height = box.blockSize;
    } else if (entry?.contentRect !== undefined) {
      width = entry.contentRect.width;
      height = entry.contentRect.height;
    } else {
      const measured = readFromElement();
      width = measured.width;
      height = measured.height;
    }
    if (Math.round(height) === lastHeight && deferrer.defer()) {
      deferredWidth = width;
      deferredHeight = height;
      return;
    }
    deferredWidth = null;
    deferredHeight = null;
    emit(width, height);
  });

  observer.observe(element, { box: "content-box" });
  return () => {
    deferrer.dispose();
    observer.unobserve(element);
    observer.disconnect();
  };
}
