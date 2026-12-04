import { readFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

const indexHtmlPath = path.resolve(import.meta.dirname, "../../../../apps/web/index.html");
const html = readFileSync(indexHtmlPath, "utf8");
const match = html.match(/<script>([\s\S]*?)<\/script>/);
if (!match) {
  throw new Error("polyfill <script> block not found in apps/web/index.html");
}
const polyfillSource = match[1];

class FakeAbortSignal {
  aborted = false;
  reason: unknown = undefined;
  listeners = new Set<(event: { target: FakeAbortSignal }) => void>();

  addEventListener(_type: string, listener: (event: { target: FakeAbortSignal }) => void) {
    this.listeners.add(listener);
  }

  removeEventListener(_type: string, listener: (event: { target: FakeAbortSignal }) => void) {
    this.listeners.delete(listener);
  }

  fire(reason: unknown) {
    if (this.aborted) return;
    this.aborted = true;
    this.reason = reason;
    for (const listener of [...this.listeners]) {
      listener({ target: this });
    }
  }
}

class FakeAbortController {
  signal = new FakeAbortSignal();

  abort(reason?: unknown) {
    this.signal.fire(reason === undefined ? "AbortError" : reason);
  }
}

class SandboxPromise extends Promise<unknown> {}
// Force the polyfill to install its own helpers even on engines that ship
// them natively (Node >= 22), so the polyfill code paths are exercised.
Object.defineProperty(SandboxPromise, "withResolvers", {
  value: undefined,
  writable: true,
  configurable: true,
});
Object.defineProperty(SandboxPromise, "try", {
  value: undefined,
  writable: true,
  configurable: true,
});

class SandboxMap extends Map<unknown, unknown> {}
Object.defineProperty(SandboxMap, "groupBy", {
  value: undefined,
  writable: true,
  configurable: true,
});

class BareURL extends URL {}
Object.defineProperty(BareURL, "parse", {
  value: undefined,
  writable: true,
  configurable: true,
});

type SandboxOverrides = {
  AbortController?: unknown;
  AbortSignal?: unknown;
  FinalizationRegistry?: unknown;
  URL?: unknown;
  crypto?: unknown;
};

function runPolyfill(overrides: SandboxOverrides = {}) {
  const registryRecords: Array<{ cleanup: () => void }> = [];
  // Fresh signal classes per evaluation: the polyfill assigns AbortSignal.any
  // onto the class it is given, so reusing module-level classes across
  // evaluations would make later runs see it as "already installed".
  class FreshAbortSignal extends FakeAbortSignal {}
  class FreshAbortController extends FakeAbortController {
    override signal = new FreshAbortSignal();
    override abort(reason?: unknown) {
      this.signal.fire(reason === undefined ? "AbortError" : reason);
    }
  }

  class RecordingFinalizationRegistry {
    register(_token: unknown, held: { cleanup: () => void }) {
      registryRecords.push(held);
    }
  }

  // Evaluate the inline script in the host realm with explicit globals so the
  // polyfill paths run even on engines that already ship the APIs. This
  // mirrors the browser situation where every built-in is shadowed by the
  // page's engine-provided globals.
  const globals: Record<string, unknown> = {
    AbortController: FreshAbortController,
    AbortSignal: FreshAbortSignal,
    FinalizationRegistry: RecordingFinalizationRegistry,
    Promise: SandboxPromise,
    // Minimal Object facade: the polyfill only needs Object.create /
    // defineProperty here, and leaving groupBy absent forces the fallback.
    Object: {
      create: Object.create,
      defineProperty: Object.defineProperty,
      groupBy: undefined,
    },
    Map: SandboxMap,
    Array,
    RegExp,
    String,
    TypeError,
    Uint8Array,
    URL: BareURL,
    crypto: { getRandomValues: crypto.getRandomValues.bind(crypto) },
    ...overrides,
  };
  const names = Object.keys(globals);
  const run = new Function(...names, polyfillSource) as (...args: unknown[]) => void;
  run(...names.map((name) => globals[name]));
  return { context: globals, registryRecords };
}

function generatorOf(signals: FakeAbortSignal[]): Iterable<FakeAbortSignal> {
  return (function* () {
    for (const signal of signals) {
      yield signal;
    }
  })();
}

describe("index.html inline polyfills", () => {
  it("installs AbortSignal.any accepting non-array iterables", () => {
    const { context } = runPolyfill();
    const AbortSignalAny = context.AbortSignal as { any: (s: unknown) => FakeAbortSignal };
    const lifetime = new FakeAbortSignal();
    const request = new FakeAbortSignal();
    const composite = AbortSignalAny.any(generatorOf([lifetime, request]));
    expect(composite).toBeInstanceOf(FakeAbortSignal);
    expect(composite.aborted).toBe(false);
    request.fire("done");
    expect(composite.aborted).toBe(true);
    expect(composite.reason).toBe("done");
  });

  it("removes listeners from ALL input signals after the first abort", () => {
    const { context } = runPolyfill();
    const AbortSignalAny = context.AbortSignal as { any: (s: unknown) => FakeAbortSignal };
    const first = new FakeAbortSignal();
    const second = new FakeAbortSignal();
    const third = new FakeAbortSignal();
    AbortSignalAny.any([first, second, third]);
    expect(first.listeners.size).toBe(1);
    expect(second.listeners.size).toBe(1);
    expect(third.listeners.size).toBe(1);
    second.fire("stop");
    expect(first.listeners.size).toBe(0);
    expect(second.listeners.size).toBe(0);
    expect(third.listeners.size).toBe(0);
  });

  it("returns an aborted composite immediately without attaching listeners when an input is already aborted", () => {
    const { context } = runPolyfill();
    const AbortSignalAny = context.AbortSignal as { any: (s: unknown) => FakeAbortSignal };
    const preAborted = new FakeAbortSignal();
    preAborted.fire("cancelled");
    const fresh = new FakeAbortSignal();
    const composite = AbortSignalAny.any([fresh, preAborted, fresh]);
    expect(composite.aborted).toBe(true);
    expect(composite.reason).toBe("cancelled");
    expect(fresh.listeners.size).toBe(0);
    expect(preAborted.listeners.size).toBe(0);
  });

  it("registers a FinalizationRegistry cleanup that detaches remaining listeners", () => {
    const { context, registryRecords } = runPolyfill();
    const AbortSignalAny = context.AbortSignal as { any: (s: unknown) => FakeAbortSignal };
    const lifetime = new FakeAbortSignal();
    const request = new FakeAbortSignal();
    const composite = AbortSignalAny.any([lifetime, request]);
    expect(registryRecords.length).toBe(1);
    expect(lifetime.listeners.size).toBe(1);
    // Simulate the composite signal being garbage-collected after a
    // successful (non-aborted) request.
    registryRecords[0].cleanup();
    expect(lifetime.listeners.size).toBe(0);
    expect(request.listeners.size).toBe(0);
    // A late abort on the input must not abort the detached composite.
    request.fire("late");
    expect(composite.aborted).toBe(false);
  });

  it("keeps a pre-existing AbortSignal.any implementation untouched", () => {
    const existing = () => null;
    const { context } = runPolyfill({
      AbortSignal: Object.assign(Object.create(null), { any: existing }),
    });
    expect((context.AbortSignal as { any: unknown }).any).toBe(existing);
  });

  it("escapes RegExp.escape per TC39 including slash and line terminators", () => {
    const { context } = runPolyfill();
    const escape = (context.RegExp as { escape: (s: string) => string }).escape;
    expect(escape("a/b")).toBe("a\\/b");
    expect(escape("^$.*+?()[]{}|\\")).toBe("\\^\\$\\.\\*\\+\\?\\(\\)\\[\\]\\{\\}\\|\\\\");
    expect(escape("a\nb")).toBe("a\\nb");
    expect(escape("a\rb")).toBe("a\\rb");
    expect(new RegExp(escape("1+1")).test("1+1")).toBe(true);
  });

  it("validates groupBy callback and honours `this` for Promise helpers", async () => {
    const { context } = runPolyfill();
    const ObjectCtor = context.Object as {
      groupBy: (items: unknown, cb: unknown) => unknown;
    };
    expect(() => ObjectCtor.groupBy([1], undefined)).toThrow(TypeError);
    const MapCtor = context.Map as {
      groupBy: (items: number[], cb: (n: number) => string) => Map<string, number[]>;
    };
    expect(() => MapCtor.groupBy([1], null)).toThrow(TypeError);
    expect(MapCtor.groupBy([1, 2, 3], (n) => (n % 2 === 0 ? "even" : "odd")).get("even")).toEqual([
      2,
    ]);

    class SubPromise extends (context.Promise as PromiseConstructorLike & object) {}
    const withResolvers = (context.Promise as unknown as { withResolvers: () => unknown })
      .withResolvers;
    const attached = withResolvers.call(SubPromise) as {
      promise: Promise<number>;
      resolve: (v: number) => void;
    };
    expect(attached.promise).toBeInstanceOf(SubPromise);
    attached.resolve(7);
    await expect(attached.promise).resolves.toBe(7);

    const promiseTry = (context.Promise as unknown as { try: (fn: () => number) => unknown }).try;
    const tried = promiseTry.call(SubPromise, () => 5);
    expect(tried).toBeInstanceOf(SubPromise);
    await expect(tried).resolves.toBe(5);
  });

  it("provides URL.parse and crypto.randomUUID fallbacks", () => {
    const { context } = runPolyfill();
    const URLCtor = context.URL as unknown as { parse: (u: string) => URL | null };
    expect(URLCtor.parse("https://example.com/x?y=1")?.hostname).toBe("example.com");
    expect(URLCtor.parse("not a url")).toBeNull();

    const uuid = (context.crypto as { randomUUID: () => string }).randomUUID();
    expect(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(uuid)).toBe(
      true,
    );
  });
});
