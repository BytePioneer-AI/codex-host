/**
 * Disposable two-signal abort composition.
 *
 * Using `AbortSignal.any([longLived, shortLived])` on per-call RPCs leaves
 * dependent `AbortSignal::signalFollow` followers attached to long-lived mount
 * or connection signals in WebKit until the long-lived signal aborts. Explicit
 * listener registration lets callers detach immediately when an RPC or stream
 * finishes.
 */

export interface ComposedAbortSignal {
  readonly signal: AbortSignal;
  readonly dispose: () => void;
}

const NOOP = (): void => {};

export function composeAbortSignals(
  primary: AbortSignal,
  secondary: AbortSignal | undefined,
): ComposedAbortSignal {
  if (secondary === undefined || primary === secondary) {
    return { signal: primary, dispose: NOOP };
  }
  if (primary.aborted) {
    return { signal: primary, dispose: NOOP };
  }
  if (secondary.aborted) {
    return { signal: secondary, dispose: NOOP };
  }
  const controller = new AbortController();
  let disposed = false;
  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    primary.removeEventListener("abort", onPrimaryAbort);
    secondary.removeEventListener("abort", onSecondaryAbort);
  };
  const onPrimaryAbort = (): void => {
    dispose();
    controller.abort(primary.reason);
  };
  const onSecondaryAbort = (): void => {
    dispose();
    controller.abort(secondary.reason);
  };
  primary.addEventListener("abort", onPrimaryAbort, { once: true });
  secondary.addEventListener("abort", onSecondaryAbort, { once: true });
  return { signal: controller.signal, dispose };
}
