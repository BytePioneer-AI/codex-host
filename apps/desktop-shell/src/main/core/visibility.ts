import type { WindowVisibilityPayload } from "../../shared/contracts.js";

export const WINDOW_HIDE_RECONCILE_DELAYS_MS = [150, 450] as const;

export function computeWindowHidden(
  visible: boolean,
  minimized: boolean,
  occluded = false,
): boolean {
  return !visible || minimized || occluded;
}

export function computeWindowFocused(hidden: boolean, focused: boolean): boolean {
  return !hidden && focused;
}

export class WindowVisibilityTracker {
  private hidden: boolean;
  private focused: boolean;
  private revision = 0;
  private reconcileGeneration = 0;

  constructor(initialHidden = true, initialFocused = !initialHidden) {
    this.hidden = initialHidden;
    this.focused = computeWindowFocused(initialHidden, initialFocused);
  }

  getState(): WindowVisibilityPayload {
    return {
      hidden: this.hidden,
      focused: this.focused,
      revision: this.revision,
    };
  }

  update(hidden: boolean, focused = this.focused): WindowVisibilityPayload | null {
    const nextFocused = computeWindowFocused(hidden, focused);
    if (this.hidden === hidden && this.focused === nextFocused) {
      return null;
    }
    this.hidden = hidden;
    this.focused = nextFocused;
    this.revision += 1;
    this.reconcileGeneration += 1;
    return this.getState();
  }

  setExplicit(hidden: boolean, focused?: boolean): WindowVisibilityPayload | null {
    this.reconcileGeneration += 1;
    return this.update(hidden, focused ?? !hidden);
  }

  beginReconcile(): number {
    this.reconcileGeneration += 1;
    return this.reconcileGeneration;
  }

  isReconcileCurrent(generation: number): boolean {
    return this.reconcileGeneration === generation;
  }

  applyReconciled(
    generation: number,
    hidden: boolean,
    focused = this.focused,
  ): WindowVisibilityPayload | null {
    if (this.reconcileGeneration !== generation) {
      return null;
    }
    return this.update(hidden, focused);
  }
}
