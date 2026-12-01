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

    return controller.signal;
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
