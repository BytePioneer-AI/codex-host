/**
 * Lightweight ES2024 / Web API compatibility polyfills for older mobile browsers
 * (e.g. Chromium < 119 / Android WebView < 119 / Safari < 17.4).
 *
 * Feature-detected so modern browsers pay zero runtime cost and existing native
 * methods are never overwritten.
 */

export interface CompatPolyfillTarget {
  Promise?: PromiseConstructor & {
    withResolvers?: typeof Promise.withResolvers;
    try?: <T, Args extends readonly unknown[]>(
      fn: (...args: Args) => T | PromiseLike<T>,
      ...args: Args
    ) => Promise<T>;
  };
  AbortSignal?: typeof AbortSignal;
  AbortController?: typeof AbortController;
  Object?: ObjectConstructor & {
    groupBy?: <K extends PropertyKey, T>(
      items: Iterable<T>,
      callbackFn: (item: T, index: number) => K,
    ) => Partial<Record<K, T[]>>;
  };
  Map?: MapConstructor & {
    groupBy?: <K, T>(items: Iterable<T>, callbackFn: (item: T, index: number) => K) => Map<K, T[]>;
  };
  URL?: typeof URL & {
    canParse?: (url: string | URL, base?: string | URL) => boolean;
    parse?: (url: string | URL, base?: string | URL) => URL | null;
  };
}

function defineMethod(target: object, key: string, value: unknown): void {
  Object.defineProperty(target, key, {
    value,
    configurable: true,
    writable: true,
  });
}

export function installWebCompatPolyfills(
  target: CompatPolyfillTarget = globalThis as unknown as CompatPolyfillTarget,
): void {
  const PromiseCtor = target.Promise;
  if (typeof PromiseCtor === "function") {
    if (typeof PromiseCtor.withResolvers !== "function") {
      defineMethod(PromiseCtor, "withResolvers", function withResolvers<
        T,
      >(this: PromiseConstructor): PromiseWithResolvers<T> {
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
      });
    }

    if (typeof PromiseCtor.try !== "function") {
      defineMethod(PromiseCtor, "try", function promiseTry<
        T,
        Args extends readonly unknown[],
      >(this: PromiseConstructor, fn: (...args: Args) => T | PromiseLike<T>, ...args: Args): Promise<T> {
        if (typeof this !== "function") {
          throw new TypeError("Promise.try called on non-constructor");
        }
        return new this<T>((resolve) => {
          resolve(fn(...args));
        });
      });
    }
  }

  const AbortSignalCtor = target.AbortSignal;
  const AbortControllerCtor = target.AbortController;
  if (
    typeof AbortSignalCtor === "function" &&
    typeof AbortSignalCtor.any !== "function" &&
    typeof AbortControllerCtor === "function"
  ) {
    defineMethod(AbortSignalCtor, "any", function any(signals: Iterable<AbortSignal>): AbortSignal {
      const list = Array.from(signals);
      for (const existing of list) {
        if (!existing || typeof existing.aborted !== "boolean") {
          throw new TypeError(
            "Failed to execute 'any' on 'AbortSignal': member is not an AbortSignal.",
          );
        }
        if (existing.aborted) {
          if (typeof AbortSignalCtor.abort === "function") {
            return AbortSignalCtor.abort(existing.reason);
          }
          const aborted = new AbortControllerCtor();
          aborted.abort(existing.reason);
          return aborted.signal;
        }
      }
      const controller = new AbortControllerCtor();
      const listeners: Array<readonly [AbortSignal, () => void]> = [];
      const cleanup = (): void => {
        for (const [sig, fn] of listeners) {
          sig.removeEventListener("abort", fn);
        }
        listeners.length = 0;
      };
      for (const sig of list) {
        const onAbort = (): void => {
          cleanup();
          controller.abort(sig.reason);
        };
        listeners.push([sig, onAbort]);
        sig.addEventListener("abort", onAbort, { once: true });
      }
      return controller.signal;
    });
  }

  const ObjectCtor = target.Object;
  if (typeof ObjectCtor === "function" && typeof ObjectCtor.groupBy !== "function") {
    defineMethod(ObjectCtor, "groupBy", function groupBy<
      K extends PropertyKey,
      T,
    >(items: Iterable<T>, callbackFn: (item: T, index: number) => K): Partial<Record<K, T[]>> {
      const result = Object.create(null) as Record<PropertyKey, T[]>;
      let index = 0;
      for (const item of items) {
        const key = callbackFn(item, index++);
        if (result[key] === undefined) result[key] = [];
        result[key].push(item);
      }
      return result as Partial<Record<K, T[]>>;
    });
  }

  const MapCtor = target.Map;
  if (typeof MapCtor === "function" && typeof MapCtor.groupBy !== "function") {
    defineMethod(MapCtor, "groupBy", function groupBy<
      K,
      T,
    >(items: Iterable<T>, callbackFn: (item: T, index: number) => K): Map<K, T[]> {
      const result = new MapCtor<K, T[]>();
      let index = 0;
      for (const item of items) {
        const key = callbackFn(item, index++);
        let group = result.get(key);
        if (group === undefined) {
          group = [];
          result.set(key, group);
        }
        group.push(item);
      }
      return result;
    });
  }

  const URLCtor = target.URL;
  if (typeof URLCtor === "function") {
    if (typeof URLCtor.canParse !== "function") {
      defineMethod(
        URLCtor,
        "canParse",
        function canParse(url: string | URL, base?: string | URL): boolean {
          try {
            if (base !== undefined) new URLCtor(url, base);
            else new URLCtor(url);
            return true;
          } catch {
            return false;
          }
        },
      );
    }
    if (typeof URLCtor.parse !== "function") {
      defineMethod(
        URLCtor,
        "parse",
        function parse(url: string | URL, base?: string | URL): URL | null {
          try {
            return base !== undefined ? new URLCtor(url, base) : new URLCtor(url);
          } catch {
            return null;
          }
        },
      );
    }
  }
}

installWebCompatPolyfills();
