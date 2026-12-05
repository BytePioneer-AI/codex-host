import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { describe, expect, it, vi } from "vitest";
import { installBrowserPolyfills } from "../src/browser-polyfills.ts";

class TrackedAbortSignal {
  aborted = false;
  reason: unknown = undefined;
  private readonly listeners = new Map<string, Set<() => void>>();

  addEventListener(type: string, listener: () => void): void {
    let set = this.listeners.get(type);
    if (set === undefined) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(listener);
  }

  removeEventListener(type: string, listener: () => void): void {
    this.listeners.get(type)?.delete(listener);
  }

  listenerCount(type = "abort"): number {
    return this.listeners.get(type)?.size ?? 0;
  }

  _abort(reason?: unknown): void {
    if (this.aborted) return;
    this.aborted = true;
    this.reason = reason === undefined ? new Error("Aborted") : reason;
    for (const listener of [...(this.listeners.get("abort") ?? [])]) {
      listener();
    }
  }
}

class TrackedAbortController {
  readonly signal = new TrackedAbortSignal();

  abort(reason?: unknown): void {
    this.signal._abort(reason);
  }
}

function createLegacyTarget(options?: {
  DOMException?: unknown;
  setTimeout?: typeof setTimeout;
  WeakRef?: unknown;
  WeakMap?: unknown;
  FinalizationRegistry?: unknown;
}) {
  class LegacyAbortSignal extends TrackedAbortSignal {}
  class LegacyPromise<T> extends Promise<T> {}
  Object.defineProperty(LegacyPromise, "withResolvers", {
    value: undefined,
    configurable: true,
    writable: true,
  });
  Object.defineProperty(LegacyPromise, "try", {
    value: undefined,
    configurable: true,
    writable: true,
  });

  function LegacyArray(...items: unknown[]) {
    return items;
  }
  LegacyArray.from = Array.from;
  LegacyArray.prototype = Object.create(null) as unknown[];

  function LegacyObject() {}
  function LegacyMap<K, V>(): Map<K, V> {
    return new Map<K, V>();
  }
  function LegacyURL(url: string | URL, base?: string | URL): URL {
    return base !== undefined ? new URL(url, base) : new URL(url);
  }

  const target = {
    AbortSignal: LegacyAbortSignal,
    AbortController: TrackedAbortController,
    DOMException: options && "DOMException" in options ? options.DOMException : DOMException,
    Error,
    Promise: LegacyPromise,
    Array: LegacyArray,
    Object: LegacyObject,
    Map: LegacyMap,
    URL: LegacyURL,
    WeakRef: options && "WeakRef" in options ? options.WeakRef : WeakRef,
    WeakMap: options && "WeakMap" in options ? options.WeakMap : WeakMap,
    FinalizationRegistry:
      options && "FinalizationRegistry" in options
        ? options.FinalizationRegistry
        : FinalizationRegistry,
    setTimeout: options?.setTimeout ?? setTimeout,
  };

  return target as unknown as Omit<
    typeof globalThis,
    "AbortSignal" | "AbortController" | "Promise" | "Array" | "Object" | "Map" | "URL"
  > & {
    AbortSignal: typeof LegacyAbortSignal & {
      any?: (signals: Iterable<AbortSignal>) => AbortSignal;
      timeout?: (ms: number) => AbortSignal;
    };
    AbortController: typeof TrackedAbortController;
    Promise: typeof LegacyPromise & {
      withResolvers?: <T>() => PromiseWithResolvers<T>;
      try?: <T, Args extends readonly unknown[]>(
        fn: (...args: Args) => T | PromiseLike<T>,
        ...args: Args
      ) => Promise<T>;
    };
    Array: typeof LegacyArray & {
      prototype: {
        toSorted?: <T>(this: ArrayLike<T>, compareFn?: (a: T, b: T) => number) => T[];
      };
    };
    Object: typeof LegacyObject & {
      groupBy?: <K extends PropertyKey, T>(
        items: Iterable<T>,
        callbackFn: (item: T, index: number) => K,
      ) => Partial<Record<K, T[]>>;
    };
    Map: typeof LegacyMap & {
      groupBy?: <K, T>(
        items: Iterable<T>,
        callbackFn: (item: T, index: number) => K,
      ) => Map<K, T[]>;
    };
    URL: typeof LegacyURL & {
      canParse?: (url: string | URL, base?: string | URL) => boolean;
      parse?: (url: string | URL, base?: string | URL) => URL | null;
    };
  };
}

describe("installBrowserPolyfills", () => {
  describe("AbortSignal.any", () => {
    it("returns an unaborted signal for an empty iterable", () => {
      const target = createLegacyTarget();
      installBrowserPolyfills(target as unknown as typeof globalThis);

      const combined = target.AbortSignal.any!([]);
      expect(combined.aborted).toBe(false);
    });

    it("returns an immediately aborted signal with the first aborted signal reason without subscribing", () => {
      const target = createLegacyTarget();
      installBrowserPolyfills(target as unknown as typeof globalThis);

      const live = new target.AbortController();
      const first = new target.AbortController();
      const second = new target.AbortController();
      const firstReason = new Error("first-reason");
      const secondReason = new Error("second-reason");
      first.abort(firstReason);
      second.abort(secondReason);

      const combined = target.AbortSignal.any!(
        new Set([
          live.signal as unknown as AbortSignal,
          first.signal as unknown as AbortSignal,
          second.signal as unknown as AbortSignal,
        ]),
      );

      expect(combined.aborted).toBe(true);
      expect(combined.reason).toBe(firstReason);
      expect(live.signal.listenerCount()).toBe(0);
    });

    it("propagates the first abort reason and cleans up listeners on every input signal", () => {
      const target = createLegacyTarget();
      installBrowserPolyfills(target as unknown as typeof globalThis);

      const lifetime = new target.AbortController();
      const request = new target.AbortController();
      const secondary = new target.AbortController();

      // Passing duplicates should register only one listener per unique signal.
      const combined = target.AbortSignal.any!([
        lifetime.signal as unknown as AbortSignal,
        request.signal as unknown as AbortSignal,
        lifetime.signal as unknown as AbortSignal,
        secondary.signal as unknown as AbortSignal,
      ]);

      expect(combined.aborted).toBe(false);
      expect(lifetime.signal.listenerCount()).toBe(1);
      expect(request.signal.listenerCount()).toBe(1);
      expect(secondary.signal.listenerCount()).toBe(1);

      const reason = new Error("request-cancelled");
      request.abort(reason);

      expect(combined.aborted).toBe(true);
      expect(combined.reason).toBe(reason);
      // Long-lived signals must have zero leftover listeners after first abort.
      expect(lifetime.signal.listenerCount()).toBe(0);
      expect(request.signal.listenerCount()).toBe(0);
      expect(secondary.signal.listenerCount()).toBe(0);

      // Subsequent aborts on other inputs do not change the combined reason.
      secondary.abort(new Error("late-abort"));
      expect(combined.reason).toBe(reason);
    });

    it("releases listeners on long-lived signals when an unaborted combined signal is garbage-collected", async () => {
      setFlagsFromString("--expose_gc");
      const gc = runInNewContext("gc") as () => void;

      const target = createLegacyTarget();
      installBrowserPolyfills(target as unknown as typeof globalThis);

      const lifetime = new target.AbortController();
      const createTransientCombined = (): void => {
        const request = new target.AbortController();
        const combined = target.AbortSignal.any!([
          lifetime.signal as unknown as AbortSignal,
          request.signal as unknown as AbortSignal,
        ]);
        expect(combined.aborted).toBe(false);
      };

      for (let i = 0; i < 20; i++) {
        createTransientCombined();
      }
      expect(lifetime.signal.listenerCount()).toBe(20);

      for (let attempt = 0; attempt < 20 && lifetime.signal.listenerCount() > 0; attempt++) {
        gc();
        await new Promise((resolve) => setTimeout(resolve, 10));
      }

      expect(lifetime.signal.listenerCount()).toBe(0);
    });

    it("keeps an active combined signal functional across GC and unregisters finalizer on abort", async () => {
      setFlagsFromString("--expose_gc");
      const gc = runInNewContext("gc") as () => void;

      const registeredTokens: unknown[] = [];
      const unregisteredTokens: unknown[] = [];
      class SpyFinalizationRegistry<T> extends FinalizationRegistry<T> {
        override register(targetObj: WeakKey, heldValue: T, unregisterToken?: WeakKey): void {
          registeredTokens.push(unregisterToken);
          super.register(targetObj, heldValue, unregisterToken);
        }

        override unregister(unregisterToken: WeakKey): boolean {
          unregisteredTokens.push(unregisterToken);
          return super.unregister(unregisterToken);
        }
      }

      const target = createLegacyTarget({ FinalizationRegistry: SpyFinalizationRegistry });
      installBrowserPolyfills(target as unknown as typeof globalThis);

      const lifetime = new target.AbortController();
      const request = new target.AbortController();
      const combined = target.AbortSignal.any!([
        lifetime.signal as unknown as AbortSignal,
        request.signal as unknown as AbortSignal,
      ]);

      gc();
      await new Promise((resolve) => setTimeout(resolve, 10));

      const reason = new Error("still-wired");
      request.abort(reason);

      expect(combined.aborted).toBe(true);
      expect(combined.reason).toBe(reason);
      expect(lifetime.signal.listenerCount()).toBe(0);
      expect(registeredTokens).toHaveLength(1);
      expect(unregisteredTokens).toEqual(registeredTokens);
    });

    it("still propagates aborts and cleans up listeners when WeakRef / FinalizationRegistry are unavailable", () => {
      const target = createLegacyTarget({
        WeakRef: undefined,
        FinalizationRegistry: undefined,
      });
      installBrowserPolyfills(target as unknown as typeof globalThis);

      const lifetime = new target.AbortController();
      const request = new target.AbortController();
      const combined = target.AbortSignal.any!([
        lifetime.signal as unknown as AbortSignal,
        request.signal as unknown as AbortSignal,
      ]);

      const reason = new Error("fallback-abort");
      request.abort(reason);

      expect(combined.aborted).toBe(true);
      expect(combined.reason).toBe(reason);
      expect(lifetime.signal.listenerCount()).toBe(0);
      expect(request.signal.listenerCount()).toBe(0);
    });
  });

  describe("AbortSignal.timeout", () => {
    it("aborts after the delay with a DOMException TimeoutError and preserves target receiver on setTimeout", () => {
      vi.useFakeTimers();
      try {
        let receiver: unknown;
        const target = createLegacyTarget({
          setTimeout: function (this: unknown, fn: (...args: unknown[]) => void, ms?: number) {
            receiver = this;
            return globalThis.setTimeout(fn, ms);
          } as typeof setTimeout,
        });
        installBrowserPolyfills(target as unknown as typeof globalThis);

        const signal = target.AbortSignal.timeout!(250);
        expect(receiver).toBe(target);
        expect(signal.aborted).toBe(false);

        vi.advanceTimersByTime(249);
        expect(signal.aborted).toBe(false);

        vi.advanceTimersByTime(1);
        expect(signal.aborted).toBe(true);
        expect(signal.reason).toBeInstanceOf(DOMException);
        expect((signal.reason as DOMException).name).toBe("TimeoutError");
      } finally {
        vi.useRealTimers();
      }
    });

    it("falls back to Error with name TimeoutError when DOMException is unavailable or non-constructible", () => {
      vi.useFakeTimers();
      try {
        const noDomException = createLegacyTarget({
          DOMException: undefined,
          setTimeout: globalThis.setTimeout,
        });
        installBrowserPolyfills(noDomException as unknown as typeof globalThis);
        const s1 = noDomException.AbortSignal.timeout!(10);
        vi.advanceTimersByTime(10);
        expect(s1.aborted).toBe(true);
        expect(s1.reason).toBeInstanceOf(Error);
        expect((s1.reason as Error).name).toBe("TimeoutError");

        const brokenDomException = createLegacyTarget({
          DOMException: function () {
            throw new TypeError("Illegal constructor");
          },
          setTimeout: globalThis.setTimeout,
        });
        installBrowserPolyfills(brokenDomException as unknown as typeof globalThis);
        const s2 = brokenDomException.AbortSignal.timeout!(10);
        vi.advanceTimersByTime(10);
        expect(s2.aborted).toBe(true);
        expect(s2.reason).toBeInstanceOf(Error);
        expect((s2.reason as Error).name).toBe("TimeoutError");
      } finally {
        vi.useRealTimers();
      }
    });
  });

  describe("Promise.withResolvers", () => {
    it("resolves and rejects promises and respects subclass constructors", async () => {
      const target = createLegacyTarget();
      installBrowserPolyfills(target as unknown as typeof globalThis);

      const resolved = target.Promise.withResolvers!<number>();
      resolved.resolve(42);
      await expect(resolved.promise).resolves.toBe(42);

      const rejected = target.Promise.withResolvers!<number>();
      rejected.reject(new Error("boom"));
      await expect(rejected.promise).rejects.toThrow("boom");

      class SubPromise<T> extends target.Promise<T> {}
      const sub = SubPromise.withResolvers!<string>();
      expect(sub.promise).toBeInstanceOf(SubPromise);
      sub.resolve("ok");
      await expect(sub.promise).resolves.toBe("ok");
    });
  });

  describe("Promise.try", () => {
    it("resolves sync returns, rejects sync throws, and respects subclass constructors", async () => {
      const target = createLegacyTarget();
      installBrowserPolyfills(target as unknown as typeof globalThis);

      await expect(target.Promise.try!((a: number, b: number) => a + b, 3, 4)).resolves.toBe(7);
      await expect(
        target.Promise.try!(() => {
          throw new Error("sync-boom");
        }),
      ).rejects.toThrow("sync-boom");

      class SubPromise<T> extends target.Promise<T> {}
      const sub = SubPromise.try!(() => "sub-ok");
      expect(sub).toBeInstanceOf(SubPromise);
      await expect(sub).resolves.toBe("sub-ok");
    });
  });

  describe("Object.groupBy and Map.groupBy", () => {
    it("groups iterable items with indices and null-prototype result for Object.groupBy", () => {
      const target = createLegacyTarget();
      installBrowserPolyfills(target as unknown as typeof globalThis);

      const groupedObj = target.Object.groupBy!([1, 2, 3, 4], (n, idx) =>
        n % 2 === 0 && idx > 0 ? "even" : "odd",
      );
      expect(Object.getPrototypeOf(groupedObj)).toBeNull();
      expect(groupedObj.even).toEqual([2, 4]);
      expect(groupedObj.odd).toEqual([1, 3]);
      expect(() => target.Object.groupBy!([1], "not-a-fn" as never)).toThrow(TypeError);

      const groupedMap = target.Map.groupBy!(["a", "bb", "c"], (s) => s.length);
      expect(groupedMap).toBeInstanceOf(Map);
      expect(groupedMap.get(1)).toEqual(["a", "c"]);
      expect(groupedMap.get(2)).toEqual(["bb"]);
      expect(() => target.Map.groupBy!(["a"], "not-a-fn" as never)).toThrow(TypeError);
    });
  });

  describe("URL.canParse and URL.parse", () => {
    it("parses valid absolute/relative URLs and safely handles invalid inputs", () => {
      const target = createLegacyTarget();
      installBrowserPolyfills(target as unknown as typeof globalThis);

      expect(target.URL.canParse!("https://example.com/a")).toBe(true);
      expect(target.URL.canParse!("/path", "https://example.com")).toBe(true);
      expect(target.URL.canParse!("://bad")).toBe(false);
      expect(target.URL.parse!("/path", "https://example.com")?.href).toBe(
        "https://example.com/path",
      );
      expect(target.URL.parse!("://bad")).toBeNull();
    });
  });

  describe("Array.prototype.toSorted", () => {
    it("installs a non-enumerable method that sorts without mutating the source", () => {
      const target = createLegacyTarget();
      installBrowserPolyfills(target as unknown as typeof globalThis);

      const descriptor = Object.getOwnPropertyDescriptor(target.Array.prototype, "toSorted");
      expect(descriptor?.enumerable).toBe(false);
      expect(typeof descriptor?.value).toBe("function");

      const toSorted = target.Array.prototype.toSorted!;
      const source = [3, 1, 2];
      expect(toSorted.call(source)).toEqual([1, 2, 3]);
      expect(source).toEqual([3, 1, 2]);

      const nums = [10, 2, 30, 1];
      const sortNums = toSorted as (
        this: number[],
        compareFn?: (a: number, b: number) => number,
      ) => number[];
      expect(sortNums.call(nums, (a, b) => a - b)).toEqual([1, 2, 10, 30]);
      expect(nums).toEqual([10, 2, 30, 1]);

      // Sparse arrays and array-like objects match spec behavior.
      // eslint-disable-next-line no-sparse-arrays
      expect(toSorted.call([2, , 1])).toEqual([1, 2, undefined]);
      expect(toSorted.call({ length: 2, 0: "b", 1: "a" })).toEqual(["a", "b"]);

      expect(() => toSorted.call([1, 2], "not-a-fn" as never)).toThrow(TypeError);
    });
  });

  describe("native no-op behavior", () => {
    it("leaves existing native implementations untouched", () => {
      const nativeAny = vi.fn();
      const nativeTimeout = vi.fn();
      const nativeWithResolvers = vi.fn();
      const nativeTry = vi.fn();
      const nativeObjectGroupBy = vi.fn();
      const nativeMapGroupBy = vi.fn();
      const nativeCanParse = vi.fn();
      const nativeParse = vi.fn();
      const nativeToSorted = vi.fn();

      const target = {
        AbortSignal: { any: nativeAny, timeout: nativeTimeout },
        AbortController: TrackedAbortController,
        Promise: Object.assign(function FakePromise() {}, {
          withResolvers: nativeWithResolvers,
          try: nativeTry,
        }),
        Object: Object.assign(function FakeObject() {}, { groupBy: nativeObjectGroupBy }),
        Map: Object.assign(function FakeMap() {}, { groupBy: nativeMapGroupBy }),
        URL: Object.assign(function FakeURL() {}, {
          canParse: nativeCanParse,
          parse: nativeParse,
        }),
        Array: Object.assign(function FakeArray() {}, {
          from: Array.from,
          prototype: { toSorted: nativeToSorted },
        }),
      } as unknown as typeof globalThis;

      installBrowserPolyfills(target);

      expect(target.AbortSignal.any).toBe(nativeAny);
      expect(target.AbortSignal.timeout).toBe(nativeTimeout);
      expect(target.Promise.withResolvers).toBe(nativeWithResolvers);
      expect((target.Promise as unknown as { try: unknown }).try).toBe(nativeTry);
      expect((target.Object as unknown as { groupBy: unknown }).groupBy).toBe(nativeObjectGroupBy);
      expect((target.Map as unknown as { groupBy: unknown }).groupBy).toBe(nativeMapGroupBy);
      expect((target.URL as unknown as { canParse: unknown }).canParse).toBe(nativeCanParse);
      expect((target.URL as unknown as { parse: unknown }).parse).toBe(nativeParse);
      expect(target.Array.prototype.toSorted).toBe(nativeToSorted);
    });
  });
});
