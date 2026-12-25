import type { WindowVisibilityPayload } from "../../shared/contracts.js";

export const WINDOW_HIDE_RECONCILE_DELAYS_MS = [150, 450] as const;

export function computeWindowHidden(
  visible: boolean,
  minimized: boolean,
  occluded = false,
): boolean {
  return !visible || minimized || occluded;
}

export class WindowVisibilityTracker {
  private hidden: boolean;
  private revision = 0;
  private reconcileGeneration = 0;

  constructor(initialHidden = true) {
    this.hidden = initialHidden;
  }

  getState(): WindowVisibilityPayload {
    return {
      hidden: this.hidden,
      revision: this.revision,
    };
  }

  update(hidden: boolean): WindowVisibilityPayload | null {
    if (this.hidden === hidden) {
      return null;
    }
    this.hidden = hidden;
    this.revision += 1;
    this.reconcileGeneration += 1;
    return this.getState();
  }

  setExplicit(hidden: boolean): WindowVisibilityPayload | null {
    this.reconcileGeneration += 1;
    return this.update(hidden);
  }

  beginReconcile(): number {
    this.reconcileGeneration += 1;
    return this.reconcileGeneration;
  }

  isReconcileCurrent(generation: number): boolean {
    return this.reconcileGeneration === generation;
  }

  applyReconciled(generation: number, hidden: boolean): WindowVisibilityPayload | null {
    if (this.reconcileGeneration !== generation) {
      return null;
    }
    return this.update(hidden);
  }
}
