import { describe, expect, it } from "vitest";
import { installWebCompatPolyfills, type CompatPolyfillTarget } from "../src/compat-polyfills.ts";

describe("installWebCompatPolyfills", () => {
  it("installs missing ES2024 / Web API methods on legacy targets", async () => {
    function LegacyPromise<T>(
      executor: (
        resolve: (value: T | PromiseLike<T>) => void,
        reject: (reason?: unknown) => void,
      ) => void,
    ): Promise<T> {
      return new Promise<T>(executor);
    }
    function LegacyAbortSignal() {}
    function LegacyObject() {}
    function LegacyMap<K, V>(): Map<K, V> {
      return new Map<K, V>();
    }
    function LegacyURL(url: string | URL, base?: string | URL): URL {
      return base !== undefined ? new URL(url, base) : new URL(url);
    }

    const target: CompatPolyfillTarget = {
      Promise: LegacyPromise as unknown as CompatPolyfillTarget["Promise"],
      AbortSignal: LegacyAbortSignal as unknown as CompatPolyfillTarget["AbortSignal"],
      AbortController,
      Object: LegacyObject as unknown as CompatPolyfillTarget["Object"],
      Map: LegacyMap as unknown as CompatPolyfillTarget["Map"],
      URL: LegacyURL as unknown as CompatPolyfillTarget["URL"],
    };

    expect(target.Promise?.withResolvers).toBeUndefined();
    expect(target.Promise?.try).toBeUndefined();
    expect(target.AbortSignal?.any).toBeUndefined();
    expect(target.Object?.groupBy).toBeUndefined();
    expect(target.Map?.groupBy).toBeUndefined();
    expect(target.URL?.canParse).toBeUndefined();
    expect(target.URL?.parse).toBeUndefined();

    installWebCompatPolyfills(target);

    // Promise.withResolvers
    const deferred = target.Promise!.withResolvers!<number>();
    deferred.resolve(42);
    await expect(deferred.promise).resolves.toBe(42);

    // Promise.try (sync return + sync throw)
    await expect(target.Promise!.try!((a: number, b: number) => a + b, 3, 4)).resolves.toBe(7);
    await expect(
      target.Promise!.try!(() => {
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");

    // AbortSignal.any
    const c1 = new AbortController();
    const c2 = new AbortController();
    const combined = target.AbortSignal!.any!([c1.signal, c2.signal]);
    expect(combined.aborted).toBe(false);
    c2.abort("cancelled");
    expect(combined.aborted).toBe(true);
    expect(combined.reason).toBe("cancelled");

    const alreadyAborted = target.AbortSignal!.any!([c2.signal]);
    expect(alreadyAborted.aborted).toBe(true);

    // Object.groupBy
    const groupedObj = target.Object!.groupBy!([1, 2, 3, 4], (n) => (n % 2 === 0 ? "even" : "odd"));
    expect(Object.getPrototypeOf(groupedObj)).toBeNull();
    expect(groupedObj.even).toEqual([2, 4]);
    expect(groupedObj.odd).toEqual([1, 3]);

    // Map.groupBy
    const groupedMap = target.Map!.groupBy!(["a", "bb", "c"], (s) => s.length);
    expect(groupedMap.get(1)).toEqual(["a", "c"]);
    expect(groupedMap.get(2)).toEqual(["bb"]);

    // URL.canParse & URL.parse
    expect(target.URL!.canParse!("https://example.com/a")).toBe(true);
    expect(target.URL!.canParse!("/path", "https://example.com")).toBe(true);
    expect(target.URL!.canParse!("://bad")).toBe(false);
    expect(target.URL!.parse!("/path", "https://example.com")?.href).toBe(
      "https://example.com/path",
    );
    expect(target.URL!.parse!("://bad")).toBeNull();
  });

  it("never overwrites existing native implementations", () => {
    const existingWithResolvers = () => ({}) as PromiseWithResolvers<unknown>;
    const existingTry = () => Promise.resolve(undefined);
    const existingAny = () => new AbortController().signal;
    const existingObjGroupBy = () => ({});
    const existingMapGroupBy = () => new Map();
    const existingCanParse = () => true;
    const existingParse = () => null;

    const target: CompatPolyfillTarget = {
      Promise: Object.assign(function MockPromise() {}, {
        withResolvers: existingWithResolvers,
        try: existingTry,
      }) as unknown as CompatPolyfillTarget["Promise"],
      AbortSignal: Object.assign(function MockAbortSignal() {}, {
        any: existingAny,
      }) as unknown as CompatPolyfillTarget["AbortSignal"],
      AbortController,
      Object: Object.assign(function MockObject() {}, {
        groupBy: existingObjGroupBy,
      }) as unknown as CompatPolyfillTarget["Object"],
      Map: Object.assign(function MockMap() {}, {
        groupBy: existingMapGroupBy,
      }) as unknown as CompatPolyfillTarget["Map"],
      URL: Object.assign(function MockURL() {}, {
        canParse: existingCanParse,
        parse: existingParse,
      }) as unknown as CompatPolyfillTarget["URL"],
    };

    installWebCompatPolyfills(target);

    expect(target.Promise!.withResolvers).toBe(existingWithResolvers);
    expect(target.Promise!.try).toBe(existingTry);
    expect(target.AbortSignal!.any).toBe(existingAny);
    expect(target.Object!.groupBy).toBe(existingObjGroupBy);
    expect(target.Map!.groupBy).toBe(existingMapGroupBy);
    expect(target.URL!.canParse).toBe(existingCanParse);
    expect(target.URL!.parse).toBe(existingParse);
  });
});
