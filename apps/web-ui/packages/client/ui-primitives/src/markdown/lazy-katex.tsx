/**
 * On-demand loader and React component boundary for KaTeX math rendering.
 * Keeps `katex` and `katex/dist/katex.min.css` out of the eager Markdown
 * bundle until a rendered document actually contains a math node.
 */

import { Fragment, useEffect, useSyncExternalStore } from "react";
import type { ReactNode } from "react";

type KatexModule = typeof import("./katex.tsx");

let loadedModule: KatexModule | undefined;
let loadingPromise: Promise<KatexModule> | undefined;
let loadCount = 0;
const listeners = new Set<() => void>();

function notifyKatexLoaded(): void {
  for (const listener of listeners) listener();
}

/**
 * Subscribe to KaTeX module load completion (`useSyncExternalStore` contract).
 * @param listener - Invoked once KaTeX and its stylesheet have resolved.
 * @returns An unsubscribe function.
 */
export function subscribeKatexLoaded(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Opaque monotonic counter incremented when KaTeX resolves. */
export function katexLoadCount(): number {
  return loadCount;
}

/** Whether the lazy KaTeX module has already resolved. */
export function isKatexLoaded(): boolean {
  return loadedModule !== undefined;
}

/**
 * Load the KaTeX renderer module and stylesheet once.
 * Transient dynamic-import failures clear the in-flight promise so a later
 * math render can retry cleanly.
 * @returns The resolved KaTeX module.
 */
export function loadKatex(): Promise<KatexModule> {
  if (loadedModule !== undefined) return Promise.resolve(loadedModule);
  if (loadingPromise !== undefined) return loadingPromise;
  loadingPromise = import("./katex.tsx").then(
    (mod) => {
      loadedModule = mod;
      loadCount += 1;
      notifyKatexLoaded();
      return mod;
    },
    (error) => {
      loadingPromise = undefined;
      throw error;
    },
  );
  return loadingPromise;
}

/**
 * Render one TeX math node lazily. Displays raw TeX fallback text until the
 * KaTeX module and stylesheet resolve, then swaps in the exact KaTeX element
 * tree in place without adding an extra wrapper node.
 */
export function LazyKatexMath({
  value,
  displayMode,
}: {
  readonly value: string;
  readonly displayMode: boolean;
}): ReactNode {
  useSyncExternalStore(subscribeKatexLoaded, katexLoadCount, katexLoadCount);

  useEffect(() => {
    if (loadedModule !== undefined) return;
    void loadKatex().catch(() => {});
  }, []);

  if (loadedModule !== undefined) {
    return <Fragment>{loadedModule.renderTexToReact(value, displayMode)}</Fragment>;
  }

  return displayMode ? (
    <div className="katex-display" data-katex-pending="">
      <span>{value}</span>
    </div>
  ) : (
    <span data-katex-pending="">{value}</span>
  );
}
