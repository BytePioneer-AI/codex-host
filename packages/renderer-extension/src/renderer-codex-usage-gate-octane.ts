/**
 * Octane signal adapter for Desktop 26.1204+ Composer usage-reason gates.
 *
 * Desktop 26.1204 subscribes `submitDisabledReasons` through Octane derived
 * signals (`Symbol.for("octane.signal-handle")`) rather than Jotai atoms.
 * Verification shadows only `.get` synchronously during read-only replay and
 * always restores original descriptors; projection patches only the owning
 * Composer's memoized reader and `useSyncExternalStore` instance, leaving the
 * shared signal graph untouched.
 */
type RecordValue = Record<PropertyKey, unknown>;
type GateKind = "account" | "reserve";

const OCTANE_SIGNAL_HANDLE = Symbol.for("octane.signal-handle");
const OCTANE_SIGNAL_READ = Symbol.for("octane.signal-binding-read");
const OCTANE_SIGNAL_SUBSCRIBE = Symbol.for("octane.signal-binding-subscribe");

const MAX_DEPS = 128;
export const MAX_OCTANE_INSTANCE_OFFSET = 6;

export interface OctaneHook {
  memoizedState?: unknown;
  queue?: unknown;
  next?: OctaneHook | null;
}

export interface OctaneInstance {
  value: unknown;
  getSnapshot(): unknown;
}

interface OctaneSignal {
  readonly [OCTANE_SIGNAL_HANDLE]: true;
  get(): unknown;
  [OCTANE_SIGNAL_READ]?: () => unknown;
}

export interface OctaneDerivedSignal extends OctaneSignal {
  readonly kind: "derived";
  getter(): unknown;
  deps?: unknown;
  subs?: unknown;
  [OCTANE_SIGNAL_READ](): unknown;
  [OCTANE_SIGNAL_SUBSCRIBE](listener: () => void, ...rest: unknown[]): () => void;
}

export interface OctaneSubscriber {
  binding: { subscribe: (listener: () => void) => () => void };
  read(): unknown;
  handle: OctaneDerivedSignal;
}

export interface OctaneReasonSubscription<TFiber> {
  kind: "octane";
  fiber: TFiber;
  subscriber: OctaneSubscriber;
  handle: OctaneDerivedSignal;
  instance: OctaneInstance;
}

export interface OctaneProjection<TFiber> {
  fiber: TFiber;
  subscriber: OctaneSubscriber;
  instance: OctaneInstance;
  snapshot(): unknown;
  restore(): void;
}

interface OctaneObserver {
  node?: unknown;
  notify(): void;
}

function isRecord(value: unknown): value is RecordValue {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isOctaneSignal(value: unknown): value is OctaneSignal {
  return isRecord(value) && value[OCTANE_SIGNAL_HANDLE] === true && typeof value.get === "function";
}

function isOctaneDerivedSignal(value: unknown): value is OctaneDerivedSignal {
  return (
    isRecord(value) &&
    isOctaneSignal(value) &&
    value.kind === "derived" &&
    typeof value.getter === "function" &&
    typeof value[OCTANE_SIGNAL_READ] === "function" &&
    typeof value[OCTANE_SIGNAL_SUBSCRIBE] === "function" &&
    !("set" in value)
  );
}

function readOctaneSignal(signal: OctaneSignal): unknown {
  return typeof signal[OCTANE_SIGNAL_READ] === "function"
    ? signal[OCTANE_SIGNAL_READ]()
    : signal.get();
}

function octaneDepsOf(signal: OctaneDerivedSignal): OctaneSignal[] {
  const deps: OctaneSignal[] = [];
  const seen = new Set<unknown>();
  let link: unknown = signal.deps;
  while (isRecord(link) && !seen.has(link) && deps.length < MAX_DEPS) {
    seen.add(link);
    if (isOctaneSignal(link.dep)) deps.push(link.dep);
    link = link.nextDep;
  }
  return link == null ? deps : [];
}

function octaneObserversOf(handle: OctaneDerivedSignal): OctaneObserver[] {
  const observers: OctaneObserver[] = [];
  const seen = new Set<unknown>();
  let link: unknown = handle.subs;
  while (isRecord(link) && !seen.has(link) && observers.length < MAX_DEPS) {
    seen.add(link);
    const sub = link.sub;
    if (isRecord(sub) && sub.node === handle && typeof sub.notify === "function") {
      observers.push(sub as unknown as OctaneObserver);
    }
    link = link.nextSub;
  }
  return link == null ? observers : [];
}

function withShadowedGets<T>(overrides: ReadonlyMap<OctaneSignal, () => unknown>, run: () => T): T {
  const saved: Array<{ target: OctaneSignal; descriptor: PropertyDescriptor | undefined }> = [];
  try {
    for (const [target, getter] of overrides) {
      const descriptor = Object.getOwnPropertyDescriptor(target, "get");
      if (descriptor && descriptor.configurable !== true) {
        if (descriptor.writable !== true) {
          throw new Error("Octane signal getter is not configurable");
        }
        Object.defineProperty(target, "get", { value: getter });
      } else {
        Object.defineProperty(target, "get", {
          value: getter,
          configurable: true,
          writable: true,
        });
      }
      saved.push({ target, descriptor });
    }
    return run();
  } finally {
    for (let i = saved.length - 1; i >= 0; i -= 1) {
      const entry = saved[i];
      if (!entry) continue;
      if (entry.descriptor) Object.defineProperty(entry.target, "get", entry.descriptor);
      else delete (entry.target as { get?: unknown }).get;
    }
  }
}

/** Recognize one Octane `useMemo -> ... -> useSyncExternalStore` string hook chain. */
export function octaneReasonSubscriptionAt<TFiber>(
  hook: OctaneHook,
  fiber: TFiber,
): OctaneReasonSubscription<TFiber> | null {
  const memo = hook.memoizedState;
  if (!Array.isArray(memo) || !Array.isArray(memo[1]) || memo[1].length !== 1) return null;
  const [subscriber, dependencies] = memo as [unknown, unknown[]];
  const handle = dependencies[0];
  if (
    !isRecord(subscriber) ||
    subscriber.handle !== handle ||
    !isOctaneDerivedSignal(handle) ||
    typeof subscriber.read !== "function" ||
    !isRecord(subscriber.binding) ||
    typeof subscriber.binding.subscribe !== "function"
  ) {
    return null;
  }
  const subscribe = subscriber.binding.subscribe;
  let cursor = hook.next;
  for (let step = 0; cursor && step < MAX_OCTANE_INSTANCE_OFFSET; step += 1) {
    const instance = cursor.queue;
    const effect = cursor.next?.memoizedState;
    if (
      isRecord(instance) &&
      typeof instance.value === "string" &&
      typeof instance.getSnapshot === "function" &&
      isRecord(effect) &&
      typeof effect.create === "function" &&
      Array.isArray(effect.deps) &&
      effect.deps[0] === subscribe
    ) {
      return {
        kind: "octane",
        fiber,
        subscriber: subscriber as unknown as OctaneSubscriber,
        handle,
        instance: instance as unknown as OctaneInstance,
      };
    }
    cursor = cursor.next;
  }
  return null;
}

function octaneGateKind(signal: OctaneDerivedSignal): GateKind | "mixed" | null {
  const read = new Set<string>();
  const trace = (value: RecordValue, prefix: string): RecordValue =>
    new Proxy(
      { ...value },
      {
        get(target, property, receiver) {
          if (typeof property === "string") read.add(`${prefix}.${property}`);
          return Reflect.get(target, property, receiver);
        },
      },
    );
  try {
    const native = signal[OCTANE_SIGNAL_READ]();
    if (typeof native !== "boolean") return null;
    const visiting = new Set<OctaneDerivedSignal>();
    let remaining = MAX_DEPS;
    const replayDerived = (current: OctaneDerivedSignal): unknown => {
      if (remaining-- <= 0 || visiting.has(current)) {
        throw new Error("Codex usage selector dependencies are unavailable");
      }
      visiting.add(current);
      try {
        const overrides = new Map<OctaneSignal, () => unknown>();
        for (const dep of octaneDepsOf(current)) {
          const value = readOctaneSignal(dep);
          if (typeof value === "boolean" && isOctaneDerivedSignal(dep)) {
            overrides.set(dep, () => {
              const result = replayDerived(dep);
              if (result !== value) throw new Error("Codex usage selector replay differs");
              return result;
            });
          } else if (isRecord(value)) {
            if (typeof value.hardBlocked === "boolean") {
              overrides.set(dep, () => trace(value, "reserve"));
            } else if ("authMethod" in value) {
              overrides.set(dep, () => trace(value, "auth"));
            } else if (isRecord(value.data)) {
              const data = value.data;
              const rateLimit = data.rate_limit;
              if (isRecord(rateLimit)) {
                overrides.set(dep, () => ({
                  ...value,
                  data: { ...data, rate_limit: trace(rateLimit, "limit") },
                }));
              }
            }
          }
        }
        return withShadowedGets(overrides, () => current.getter());
      } finally {
        visiting.delete(current);
      }
    };
    if (replayDerived(signal) !== native) return null;
  } catch {
    return null;
  }
  const reserve = read.has("reserve.hardBlocked") && !read.has("reserve.active");
  const account = read.has("auth.authMethod") && read.has("limit.allowed");
  if (account && read.has("reserve.hardBlocked")) return "mixed";
  if (reserve) return "reserve";
  if (account) return "account";
  return null;
}

export function isOctaneUsageReasonSelector(
  handle: OctaneDerivedSignal,
  usageReason: Record<GateKind, string>,
): boolean {
  const gates = new Map<OctaneDerivedSignal, GateKind | "mixed" | null>();
  const replay = (enabled?: ReadonlySet<GateKind>): unknown => {
    const visiting = new Set<OctaneDerivedSignal>();
    let remaining = MAX_DEPS;
    const replayString = (current: OctaneDerivedSignal): unknown => {
      if (remaining-- <= 0 || visiting.has(current)) throw new Error("Invalid reason selector");
      visiting.add(current);
      try {
        const overrides = new Map<OctaneSignal, () => unknown>();
        for (const dep of octaneDepsOf(current)) {
          if (!isOctaneDerivedSignal(dep)) continue;
          const value = dep[OCTANE_SIGNAL_READ]();
          if (typeof value === "boolean") {
            if (!gates.has(dep)) gates.set(dep, octaneGateKind(dep));
            const kind = gates.get(dep);
            if (kind === "mixed") throw new Error("Mixed usage gate");
            if (kind && enabled) overrides.set(dep, () => enabled.has(kind));
          } else if (typeof value === "string") {
            overrides.set(dep, () => replayString(dep));
          }
        }
        return withShadowedGets(overrides, () => current.getter());
      } finally {
        visiting.delete(current);
      }
    };
    return replayString(handle);
  };
  try {
    const native = handle[OCTANE_SIGNAL_READ]();
    if (typeof native !== "string" || replay() !== native) return false;
    const cases: GateKind[][] = [[], ["reserve"], ["account"], ["reserve", "account"]];
    return (
      cases.every((enabled) => {
        const value = replay(new Set(enabled));
        return (
          typeof value === "string" &&
          value.split(",").sort().join(",") === enabled.map((kind) => usageReason[kind]).join(",")
        );
      }) && [...gates.values()].filter((kind) => kind !== null).length === 2
    );
  } catch {
    return false;
  }
}

export function octaneSnapshotsMatch<TFiber>(
  { subscriber, instance, handle }: OctaneReasonSubscription<TFiber>,
  projected?: { subscriber: unknown; snapshot(): unknown },
): boolean {
  try {
    const expected =
      projected?.subscriber === subscriber ? projected.snapshot() : handle[OCTANE_SIGNAL_READ]();
    return (
      typeof expected === "string" &&
      subscriber.read() === expected &&
      instance.getSnapshot() === expected
    );
  } catch {
    return false;
  }
}

export function projectOctaneReasonSubscription<TFiber>(
  { fiber, subscriber, handle, instance }: OctaneReasonSubscription<TFiber>,
  stripReasons: (value: unknown) => unknown,
): OctaneProjection<TFiber> {
  for (const [target, key] of [
    [subscriber, "read"],
    [instance, "getSnapshot"],
  ] as const) {
    if (Object.getOwnPropertyDescriptor(target, key)?.writable !== true) {
      throw new Error("Codex usage gate is not writable");
    }
  }
  if (octaneObserversOf(handle).length === 0) {
    throw new Error("Codex usage gate listener is unavailable");
  }
  const originalRead = subscriber.read;
  const originalInstance = instance.getSnapshot;
  const snapshot = () => stripReasons(originalRead.call(subscriber));
  const notify = (): void => {
    for (const observer of octaneObserversOf(handle)) observer.notify();
  };
  subscriber.read = snapshot;
  instance.getSnapshot = snapshot;
  if (instance.value !== snapshot()) notify();
  return {
    fiber,
    subscriber,
    instance,
    snapshot,
    restore() {
      if (subscriber.read === snapshot) subscriber.read = originalRead;
      if (instance.getSnapshot === snapshot) instance.getSnapshot = originalInstance;
      notify();
    },
  };
}
