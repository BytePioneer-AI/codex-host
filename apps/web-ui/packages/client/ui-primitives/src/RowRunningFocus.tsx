/**
 * Lightweight presentation coordination for single-focus running shimmer and
 * transient loading surfaces across transcript row packages (`ui-chat`,
 * `ui-tool`, `ui-codexhost`) without cross-feature package coupling.
 */
import { createContext, useContext, useEffect, useSyncExternalStore, type ReactNode } from "react";

export interface RowRunningFocusValue {
  /** Whether this row currently owns the single active TextShimmer focus. */
  readonly shimmer: boolean;
  /** Optional static metadata rendered outside TextShimmer (for example live elapsed time). */
  readonly trailingMeta?: ReactNode | undefined;
  /** Specific callId inside a multi-call ToolCallTree that owns focus. */
  readonly focusCallId?: string | undefined;
}

/** Shared frozen value used to suppress shimmer on non-focused running rows. */
export const SUPPRESSED_ROW_RUNNING_FOCUS: RowRunningFocusValue = Object.freeze({
  shimmer: false,
});

const RowRunningFocusContext = createContext<RowRunningFocusValue | null>(null);

/** Provide single-focus shimmer ownership to a rendered transcript row subtree. */
export const RowRunningFocusProvider = RowRunningFocusContext.Provider;

/**
 * Read the enclosing transcript row's shimmer focus assignment.
 * Returns `null` when rendered outside a coordinated transcript.
 */
export function useRowRunningFocus(): RowRunningFocusValue | null {
  return useContext(RowRunningFocusContext);
}

const EMPTY_LOADING_IDS: ReadonlySet<string> = new Set();

/**
 * Session-scoped set of transient surface IDs (such as fetching UI cards)
 * currently in a loading shimmer state, observable by the enclosing transcript.
 */
export class LoadingSurfaceRegistry {
  private readonly counts = new Map<string, number>();
  private snapshot: ReadonlySet<string> = EMPTY_LOADING_IDS;
  private readonly listeners = new Set<() => void>();

  acquire(id: string): () => void {
    const prev = this.counts.get(id) ?? 0;
    this.counts.set(id, prev + 1);
    if (prev === 0) this.publish();
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const current = this.counts.get(id) ?? 0;
      if (current <= 1) {
        if (this.counts.delete(id)) this.publish();
      } else {
        this.counts.set(id, current - 1);
      }
    };
  }

  getSnapshot = (): ReadonlySet<string> => this.snapshot;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  private publish(): void {
    this.snapshot = this.counts.size === 0 ? EMPTY_LOADING_IDS : new Set(this.counts.keys());
    for (const listener of this.listeners) listener();
  }
}

const LoadingSurfaceContext = createContext<LoadingSurfaceRegistry | null>(null);

/** Provide a session-scoped loading surface registry to transcript descendants. */
export const LoadingSurfaceRegistryProvider = LoadingSurfaceContext.Provider;

/** Subscribe to the current set of loading surface IDs in a registry. */
export function useLoadingSurfaceIds(registry: LoadingSurfaceRegistry): ReadonlySet<string> {
  return useSyncExternalStore(registry.subscribe, registry.getSnapshot, registry.getSnapshot);
}

/** Register a surface ID while `active` is true so the enclosing transcript can coordinate focus. */
export function useRegisterLoadingSurface(id: string, active: boolean): void {
  const registry = useContext(LoadingSurfaceContext);
  useEffect(() => {
    if (registry === null || !active || id === "") return;
    return registry.acquire(id);
  }, [registry, id, active]);
}
