/**
 * Minimal browser runtime polyfills for Web UI startup on older browsers
 * (e.g. iOS Safari <= 17.3, Chrome / Android WebView < 116, Firefox < 124).
 *
 * Each polyfill is installed only when the native implementation is absent;
 * browsers that already provide native APIs are left completely untouched.
 * @module @deepseek-ai/dsh-client-web/src/browser-polyfills
 */

type GlobalTarget = typeof globalThis;

function createTimeoutError(target: GlobalTarget): Error {
  const DOMExceptionCtor = target.DOMException;
  if (typeof DOMExceptionCtor === "function") {
    try {
      return new DOMExceptionCtor("The operation timed out.", "TimeoutError");
    } catch {
      // Fall back to Error when DOMException is exposed without a constructible signature.
    }
  }
  const ErrorCtor = typeof target.Error === "function" ? target.Error : Error;
  const error = new ErrorCtor("The operation timed out.");
  error.name = "TimeoutError";
  return error;
}

type WeakRegistration = readonly [WeakRef<AbortSignal>, () => void];

interface WeakCleanupState {
  registrations: WeakRegistration[];
}

function cleanupWeakState(state: WeakCleanupState): void {
  const entries = state.registrations;
  if (entries.length === 0) return;
  state.registrations = [];
  for (const [signalRef, listener] of entries) {
    signalRef.deref()?.removeEventListener("abort", listener);
  }
}

// Keep listener construction in its own top-level scope so JS engines cannot
// retain `controller`, `outputSignal`, or `uniqueSignals` via a shared outer closure context.
function createWeakAbortListener(
  signalRef: WeakRef<AbortSignal>,
  outputRef: WeakRef<AbortSignal>,
  state: WeakCleanupState,
  controllerBySignal: WeakMap<AbortSignal, AbortController>,
  finalizer: FinalizationRegistry<WeakCleanupState>,
): () => void {
  return () => {
    const sourceSignal = signalRef.deref();
    cleanupWeakState(state);
    finalizer.unregister(state);
    const liveOutput = outputRef.deref();
    if (liveOutput === undefined) return;
    const liveController = controllerBySignal.get(liveOutput);
    controllerBySignal.delete(liveOutput);
    liveController?.abort(sourceSignal?.reason);
  };
}

function registerWeakAbortListeners(
  uniqueSignals: readonly AbortSignal[],
  outputSignal: AbortSignal,
  controllerBySignal: WeakMap<AbortSignal, AbortController>,
  finalizer: FinalizationRegistry<WeakCleanupState>,
  WeakRefCtor: WeakRefConstructor,
): void {
  const outputRef = new WeakRefCtor(outputSignal);
  const state: WeakCleanupState = { registrations: [] };
  finalizer.register(outputSignal, state, state);

  for (const signal of uniqueSignals) {
    const signalRef = new WeakRefCtor(signal);
    const onAbort = createWeakAbortListener(
      signalRef,
      outputRef,
      state,
      controllerBySignal,
      finalizer,
    );
    state.registrations.push([signalRef, onAbort]);
    signal.addEventListener("abort", onAbort, { once: true });
  }
}

function registerStrongAbortListeners(
  uniqueSignals: readonly AbortSignal[],
  controller: AbortController,
): void {
  const registrations: Array<readonly [AbortSignal, () => void]> = [];
  const cleanup = (): void => {
    for (const [entrySignal, listener] of registrations) {
      entrySignal.removeEventListener("abort", listener);
    }
    registrations.length = 0;
  };

  for (const signal of uniqueSignals) {
    const onAbort = (): void => {
      cleanup();
      controller.abort(signal.reason);
    };
    registrations.push([signal, onAbort]);
    signal.addEventListener("abort", onAbort, { once: true });
  }
}

function installAbortSignalAny(target: GlobalTarget): void {
  const AbortSignalCtor = target.AbortSignal;
  const AbortControllerCtor = target.AbortController;
  if (
    typeof AbortSignalCtor === "undefined" ||
    typeof AbortSignalCtor.any === "function" ||
    typeof AbortControllerCtor !== "function"
  ) {
    return;
  }

  const WeakRefCtor = target.WeakRef;
  const WeakMapCtor = target.WeakMap;
  const FinalizationRegistryCtor = target.FinalizationRegistry;
  const supportsWeakCleanup =
    typeof WeakRefCtor === "function" &&
    typeof WeakMapCtor === "function" &&
    typeof FinalizationRegistryCtor === "function";

  // Keep each combined controller alive only while its output signal is reachable,
  // so long-lived input signals never retain short-lived combined signals or listeners.
  const controllerBySignal = supportsWeakCleanup
    ? new WeakMapCtor<AbortSignal, AbortController>()
    : undefined;
  const finalizer = supportsWeakCleanup
    ? new FinalizationRegistryCtor<WeakCleanupState>(cleanupWeakState)
    : undefined;

  const anyImpl = (signals: Iterable<AbortSignal>): AbortSignal => {
    const uniqueSignals: AbortSignal[] = [];
    const seen = new Set<AbortSignal>();
    for (const signal of signals) {
      if (seen.has(signal)) continue;
      seen.add(signal);
      uniqueSignals.push(signal);
    }

    const controller = new AbortControllerCtor();
    for (const signal of uniqueSignals) {
      if (signal.aborted) {
        controller.abort(signal.reason);
        return controller.signal;
      }
    }

    if (uniqueSignals.length === 0) {
      return controller.signal;
    }

    const outputSignal = controller.signal;
    if (supportsWeakCleanup && controllerBySignal !== undefined && finalizer !== undefined) {
      controllerBySignal.set(outputSignal, controller);
      registerWeakAbortListeners(
        uniqueSignals,
        outputSignal,
        controllerBySignal,
        finalizer,
        WeakRefCtor,
      );
      return outputSignal;
    }

    registerStrongAbortListeners(uniqueSignals, controller);
    return outputSignal;
  };

  Object.defineProperty(AbortSignalCtor, "any", {
    value: anyImpl,
    configurable: true,
    writable: true,
  });
}

function installAbortSignalTimeout(target: GlobalTarget): void {
  const AbortSignalCtor = target.AbortSignal;
  const AbortControllerCtor = target.AbortController;
  if (
    typeof AbortSignalCtor === "undefined" ||
    typeof AbortSignalCtor.timeout === "function" ||
    typeof AbortControllerCtor !== "function"
  ) {
    return;
  }

  const timeoutImpl = (milliseconds: number): AbortSignal => {
    const controller = new AbortControllerCtor();
    const abortOnTimeout = (): void => {
      controller.abort(createTimeoutError(target));
    };
    if (typeof target.setTimeout === "function") {
      target.setTimeout(abortOnTimeout, milliseconds);
    } else {
      setTimeout(abortOnTimeout, milliseconds);
    }
    return controller.signal;
  };

  Object.defineProperty(AbortSignalCtor, "timeout", {
    value: timeoutImpl,
    configurable: true,
    writable: true,
  });
}

function installPromiseWithResolvers(target: GlobalTarget): void {
  const PromiseCtor = target.Promise;
  if (typeof PromiseCtor !== "function" || typeof PromiseCtor.withResolvers === "function") {
    return;
  }

  function withResolvers<T>(this: PromiseConstructor): PromiseWithResolvers<T> {
    if (typeof this !== "function") {
      throw new TypeError("Promise.withResolvers called on non-constructor");
    }
    let resolve!: (value: T | PromiseLike<T>) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new this<T>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  }

  Object.defineProperty(PromiseCtor, "withResolvers", {
    value: withResolvers,
    configurable: true,
    writable: true,
  });
}

function installArrayToSorted(target: GlobalTarget): void {
  const ArrayCtor = target.Array;
  if (typeof ArrayCtor !== "function" || typeof ArrayCtor.prototype.toSorted === "function") {
    return;
  }

  function toSorted<T>(this: ArrayLike<T>, compareFn?: (a: T, b: T) => number): T[] {
    if (this === null || this === undefined) {
      throw new TypeError("Array.prototype.toSorted called on null or undefined");
    }
    if (compareFn !== undefined && typeof compareFn !== "function") {
      throw new TypeError("Array.prototype.toSorted comparator must be a function");
    }
    return ArrayCtor.from(this).sort(compareFn);
  }

  Object.defineProperty(ArrayCtor.prototype, "toSorted", {
    value: toSorted,
    configurable: true,
    writable: true,
  });
}

/**
 * Install missing modern Web / ECMAScript APIs required by the Web UI boot chain.
 * Safe to call repeatedly; existing native methods are never overwritten.
 * @param target - Global object to patch (defaults to `globalThis`).
 */
export function installBrowserPolyfills(target: GlobalTarget = globalThis): void {
  installAbortSignalAny(target);
  installAbortSignalTimeout(target);
  installPromiseWithResolvers(target);
  installArrayToSorted(target);
}
