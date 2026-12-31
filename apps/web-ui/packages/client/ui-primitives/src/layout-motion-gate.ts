import { readResizeObserverBoxSize } from "./chat-scroll/virtual-helpers.ts";

type Scope = Element | Document;
type Action = () => void;

class LayoutMotionCoordinator {
  private leases = new Set<symbol>();
  private slots = new Map<string, symbol>();
  private listeners = new Set<Action>();
  private pending = false;

  get active() {
    return this.leases.size !== 0;
  }

  acquire(kind: string, replace = false): Action {
    const token = Symbol(kind);
    if (replace) {
      const previous = this.slots.get(kind);
      if (previous) this.leases.delete(previous);
      this.slots.set(kind, token);
    }
    this.leases.add(token);
    return () => {
      if (!this.leases.delete(token)) return;
      if (replace) this.slots.delete(kind);
      if (this.active || this.pending) return;
      this.pending = true;
      queueMicrotask(() => this.notify());
    };
  }

  onSettled(listener: Action): Action {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private notify() {
    this.pending = false;
    for (const listener of [...this.listeners]) {
      // A callback can start another gesture or dispose a sibling before its turn.
      if (this.active || this.pending) break;
      if (!this.listeners.has(listener)) continue;
      try {
        listener();
      } catch (error) {
        console.error("Layout refresh failed", error);
      }
    }
  }
}

const coordinators = new WeakMap<Scope, LayoutMotionCoordinator>();

/** Bind once when installing a scroll or resize listener, not on each event. */
export function layoutMotionFor(scope: Scope) {
  const host =
    "closest" in scope ? (scope.closest('[data-cx-region="app"]') ?? scope.ownerDocument) : scope;
  let motion = coordinators.get(host);
  if (!motion) {
    motion = new LayoutMotionCoordinator();
    coordinators.set(host, motion);
  }
  return motion;
}

export function acquireMotionLease(scope: Scope, kind: string): Action {
  return layoutMotionFor(scope).acquire(kind);
}

/** Only the latest release function for this key can end the transition. */
export function replaceMotionLease(scope: Scope, key: string): Action {
  return layoutMotionFor(scope).acquire(key, true);
}

export function createLayoutTask(scope: Scope, refresh: Action) {
  const motion = layoutMotionFor(scope);
  let unsubscribe: Action | undefined;
  let disposed = false;
  function cancel() {
    unsubscribe?.();
    unsubscribe = undefined;
  }
  function run() {
    cancel();
    refresh();
  }
  return {
    /** True when the caller should skip immediate work. */
    deferIfMoving() {
      if (disposed) return true;
      if (!motion.active) {
        cancel();
        return false;
      }
      unsubscribe ??= motion.onSettled(run);
      return true;
    },
    cancel,
    dispose() {
      disposed = true;
      cancel();
    },
  };
}

type Viewport = { width: number; height: number };

/** TanStack's vertical virtualizer needs live height but can wait for text reflow. */
export function createVerticalViewportObserver(
  {
    scrollElement: element,
    targetWindow,
  }: { scrollElement: Element | null; targetWindow: Window | null },
  report: (size: Viewport) => void,
): Action | undefined {
  if (!element || !targetWindow) return;
  const box =
    element instanceof HTMLElement
      ? { width: element.offsetWidth, height: element.offsetHeight }
      : null;
  const initial = box && (box.width || box.height) ? box : element.getBoundingClientRect();
  let sent = { width: Math.round(initial.width), height: Math.round(initial.height) };
  report(sent);
  const Observer = (targetWindow as Window & typeof globalThis).ResizeObserver;
  if (!Observer) return;

  let latest = sent;
  let disposed = false;
  const publish = () => {
    sent = latest;
    report(sent);
  };
  const widthTask = createLayoutTask(element, publish);
  const observer = new Observer(([entry]) => {
    if (disposed || !entry) return;
    const size = readResizeObserverBoxSize(entry, "content-box");
    if (!size) return;
    latest = { width: Math.round(size.inlineSize), height: Math.round(size.blockSize) };
    if (latest.height === sent.height) {
      if (latest.width === sent.width) return widthTask.cancel();
      if (widthTask.deferIfMoving()) return;
    }
    widthTask.cancel();
    publish();
  });
  observer.observe(element);
  return () => {
    disposed = true;
    widthTask.dispose();
    observer.disconnect();
  };
}
