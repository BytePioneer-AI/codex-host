import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createRendererCodexUsageGate,
  inspectComposerCodexUsageGate,
} from "../src/renderer-codex-usage-gate.js";
import { octaneObserversOf } from "../src/renderer-octane-observers.js";

type Atom = { read(get: (atom: Atom) => unknown): unknown };

function required<T>(value: T | undefined): T {
  if (value === undefined) throw new Error("Missing fixture subscription");
  return value;
}

/** Desktop-shaped selectors: an Account rate-limit gate and a reserve gate. */
function desktopStore() {
  let authMethod = "chatgpt";
  let allowed = false;
  let hardBlocked = false;
  const auth: Atom = { read: () => ({ authMethod, authenticatedAccountId: "account" }) };
  const usage: Atom = { read: () => ({ data: { rate_limit: { allowed } } }) };
  const reserve: Atom = { read: () => ({ active: false, eligible: true, hardBlocked }) };
  const accountGate: Atom = {
    read: (get) => {
      const a = get(auth) as { authMethod: string };
      // Like Desktop: API-key sign-in returns before reading ChatGPT usage.
      if (a.authMethod !== "chatgpt") return false;
      return (
        (get(usage) as { data: { rate_limit: { allowed: boolean } } }).data.rate_limit.allowed ===
        false
      );
    },
  };
  const reserveGate: Atom = {
    read: (get) => (get(reserve) as { hardBlocked: boolean }).hardBlocked,
  };
  const reserveActive: Atom = { read: (get) => (get(reserve) as { active: boolean }).active };
  // Desktop 26.1002: an active reserve exempts the Account gate.
  const exemptAccountGate: Atom = {
    read: (get) => accountGate.read(get) === true && get(reserveActive) !== true,
  };
  const listeners = new Map<Atom, Set<() => void>>();
  const emit = () => {
    // Model Jotai's propagation to derived signal atoms; React's listener
    // compares snapshots, so unchanged selectors do not rerender.
    for (const set of listeners.values()) {
      for (const listener of set) listener();
    }
  };
  const store = {
    get(atom: Atom): unknown {
      return atom.read(store.get);
    },
    sub: vi.fn((atom: Atom, listener: () => void) => {
      const set = listeners.get(atom) ?? new Set();
      set.add(listener);
      listeners.set(atom, set);
      return () => set.delete(listener);
    }),
    set: vi.fn(),
  };
  return {
    store,
    accountGate,
    reserveGate,
    reserveActive,
    exemptAccountGate,
    setAuthMethod(value: string) {
      authMethod = value;
      emit();
    },
    setAllowed(value: boolean) {
      allowed = value;
      emit();
    },
    setHardBlocked(value: boolean) {
      hardBlocked = value;
      emit();
    },
    listenerCount: () => [...listeners.values()].reduce((n, set) => n + set.size, 0),
  };
}

/** A Composer owner whose hooks follow React's useSyncExternalStore layout. */
function composerFixture(
  source = desktopStore(),
  options: {
    omitReserve?: boolean;
    duplicateAccount?: boolean;
    snapshotWrapper?: boolean;
    signalReserve?: boolean;
    /** Desktop 26.1002: exempting Account gate, also subscribed in a child of the owner. */
    childAccount?: boolean;
    reasons?: "owned" | "duplicate" | "unowned";
  } = {},
) {
  const accountGate = options.childAccount ? source.exemptAccountGate : source.accountGate;
  const subscribers: Array<{ getSnapshot(): unknown }> = [];
  const instances: Array<{ value: unknown; getSnapshot(): unknown }> = [];
  const hooks: Array<Record<string, unknown>> = [];
  const rerender = vi.fn();
  const childHooks: Array<Record<string, unknown>> = [];
  type SelectorEntry = [Atom, Array<Record<string, unknown>>];
  const usageReasons: Atom = {
    read: (get) =>
      [
        get(source.reserveGate) === true && "reserve-limit",
        get(source.exemptAccountGate) === true && "usage-limit",
      ]
        .filter(Boolean)
        .join(","),
  };
  const selectors: SelectorEntry[] = options.reasons
    ? [
        [source.reserveActive, hooks],
        [usageReasons, hooks],
        ...(options.reasons === "duplicate"
          ? ([[usageReasons, hooks]] satisfies SelectorEntry[])
          : []),
      ]
    : [
        [source.reserveActive, hooks],
        [accountGate, hooks],
        ...(options.omitReserve ? [] : ([[source.reserveGate, hooks]] satisfies SelectorEntry[])),
        ...(options.duplicateAccount ? ([[accountGate, hooks]] satisfies SelectorEntry[]) : []),
        ...(options.childAccount ? ([[accountGate, childHooks]] satisfies SelectorEntry[]) : []),
      ];
  for (const [selector, target] of selectors) {
    // Desktop 26.928 wraps parameterized selectors in a readonly signal atom.
    const signal = selector === usageReasons || (options.signalReserve && selector !== accountGate);
    const atom: Atom = signal ? { read: (get) => get(selector) } : selector;
    const value = {
      atom,
      store: source.store,
      get: () => source.store.get(atom),
      subscribe: (listener: () => void) => source.store.sub(atom, listener),
    };
    let notifyStoreChange: (() => void) | undefined;
    const subscriber = {
      getSnapshot: value.get,
      subscribe:
        selector === usageReasons
          ? (listener: () => void) => {
              notifyStoreChange = listener;
              return value.subscribe(() => notifyStoreChange?.());
            }
          : value.subscribe,
      createRender: () => undefined,
    };
    // The new hook passes a lazy wrapper, not subscriber.getSnapshot, to React.
    const getSnapshot =
      options.snapshotWrapper || selector === usageReasons
        ? () => {
            const snapshot = subscriber.getSnapshot();
            subscriber.createRender();
            return snapshot;
          }
        : subscriber.getSnapshot;
    const instance = { value: getSnapshot(), getSnapshot };
    const effect = {
      deps: [subscriber.subscribe],
      create: () =>
        subscriber.subscribe(() => {
          const next = instance.getSnapshot();
          if (Object.is(next, instance.value)) return;
          instance.value = next;
          rerender();
        }),
    };
    const deps = signal
      ? selector === usageReasons
        ? [value, undefined, false]
        : [value, undefined]
      : [source.store, atom];
    target.push(
      { memoizedState: [subscriber, deps] },
      { queue: instance },
      { memoizedState: effect },
    );
    subscribers.push(subscriber);
    instances.push(instance);
    effect.create();
  }
  // Desktop owners have more than a thousand hooks; do not rely on positions.
  hooks.unshift(...Array.from({ length: 230 }, () => ({ memoizedState: null })));
  for (const list of [hooks, childHooks]) {
    list.forEach((hook, i) => {
      hook.next = list[i + 1] ?? null;
    });
  }
  const props = { onLocalSubmitStart() {}, submitDisabled: false };
  // Desktop wraps the owner in a pass-through component with the same props.
  const wrapper = {
    memoizedProps: props,
    memoizedState: { memoizedState: null, next: null },
    return: null,
  };
  let callerDisabled = false;
  const reasonsProps = {
    get submitDisabledReasons() {
      return [callerDisabled && "caller-disabled", required(instances[1]).value]
        .filter(Boolean)
        .join(",");
    },
    onSubmitLocal() {},
  };
  const elementType = () => undefined;
  const element = {
    type: elementType,
    props: options.reasons === "unowned" ? { ...reasonsProps } : reasonsProps,
  };
  const owner = {
    memoizedProps: props,
    memoizedState: hooks[0] as unknown,
    return: wrapper,
    updateQueue: options.reasons && { memoCache: { data: [[element]] } },
  };
  const child = {
    elementType,
    memoizedProps: options.reasons ? reasonsProps : { submitDisabled: false, onSubmitLocal() {} },
    memoizedState: childHooks[0] ?? null,
    return: owner,
  };
  const editor = {
    parentElement: null,
    __reactFiber$test: options.childAccount || options.reasons ? child : owner,
  };
  const composer = {
    isConnected: true,
    querySelector: () => editor,
  } as unknown as Element;
  return {
    source,
    owner,
    composer,
    gate: createRendererCodexUsageGate(composer),
    rerender,
    subscribers,
    instances,
    hooks,
    editor,
    child,
    setCallerDisabled(value: boolean) {
      callerDisabled = value;
    },
    blocked: options.reasons
      ? () => reasonsProps.submitDisabledReasons.length > 0
      : () => instances.slice(1).some((instance) => instance.getSnapshot() === true),
  };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("Codex usage gate for external Harness Composers", () => {
  it("binds 26.1002 exempting Account gates in the owner and its child", () => {
    const source = desktopStore();
    const external = composerFixture(source, { childAccount: true });
    const codex = composerFixture(source, { childAccount: true });
    expect(inspectComposerCodexUsageGate(external.composer)).toEqual({
      ownerCount: 1,
      reserveGateCount: 1,
      accountGateCount: 2,
    });
    const ownerAccount = required(external.instances[1]);
    const childAccount = required(external.instances[3]);
    const blocked = () => [ownerAccount, childAccount].some((i) => i.getSnapshot() === true);
    expect(blocked()).toBe(true);
    expect(external.gate.update(true)).toBe("bypassed");
    expect(blocked()).toBe(false);
    expect(codex.blocked()).toBe(true);
    expect(source.store.get(source.exemptAccountGate)).toBe(true);
    expect(source.store.set).not.toHaveBeenCalled();
    expect(external.gate.update(false)).toBe("native");
    expect(blocked()).toBe(true);
  });

  it("keeps a selector reading the reserve hard block with Account usage native", () => {
    const source = desktopStore();
    const combined: Atom = {
      read: (get) => get(source.reserveGate) === true || source.accountGate.read(get) === true,
    };
    source.exemptAccountGate.read = combined.read;
    const f = composerFixture(source, { childAccount: true });
    expect(f.gate.update(true)).toBe("unsupported");
    expect(f.blocked()).toBe(true);
    expect(source.store.set).not.toHaveBeenCalled();
  });

  it("lifts only this Composer's usage gates without touching the shared store", () => {
    const f = composerFixture();
    const { store } = f.source;
    const originalSub = store.sub;
    const listeners = f.source.listenerCount();
    expect(f.blocked()).toBe(true);

    expect(f.gate.update(true)).toBe("bypassed");
    expect(f.blocked()).toBe(false);
    expect(f.rerender).toHaveBeenCalled();
    expect(f.gate.refresh()).toBe("bypassed");
    expect(store.get(f.source.accountGate)).toBe(true);
    expect(store.set).not.toHaveBeenCalled();
    expect(store.sub).toBe(originalSub);
    expect(f.source.listenerCount()).toBe(listeners);

    expect(f.gate.update(false)).toBe("native");
    expect(f.blocked()).toBe(true);
  });

  it("binds 26.928 signal selectors and lazy snapshot wrappers", () => {
    const source = desktopStore();
    source.setHardBlocked(true);
    const external = composerFixture(source, { snapshotWrapper: true, signalReserve: true });
    const codex = composerFixture(source, { snapshotWrapper: true, signalReserve: true });
    const nativeSnapshots = external.instances.map((instance) => instance.getSnapshot);
    const listeners = source.listenerCount();
    const originalSub = source.store.sub;
    const calls = source.store.sub.mock.calls.length;

    expect(inspectComposerCodexUsageGate(external.composer)).toEqual({
      ownerCount: 1,
      reserveGateCount: 1,
      accountGateCount: 1,
    });
    expect(source.store.sub.mock.calls).toHaveLength(calls);
    expect(external.blocked()).toBe(true);
    expect(external.gate.update(true)).toBe("bypassed");
    expect(external.blocked()).toBe(false);
    expect(codex.blocked()).toBe(true);
    expect(source.store.get(source.accountGate)).toBe(true);
    expect(source.store.get(source.reserveGate)).toBe(true);
    expect(source.store.set).not.toHaveBeenCalled();
    expect(source.store.sub).toBe(originalSub);
    expect(source.listenerCount()).toBe(listeners);

    expect(external.gate.update(false)).toBe("native");
    expect(external.blocked()).toBe(true);
    expect(external.instances.map((instance) => instance.getSnapshot)).toEqual(nativeSnapshots);
  });

  it("lifts the Composer's owned usage reasons but keeps caller and other Composer blockers", () => {
    vi.useFakeTimers();
    const source = desktopStore();
    const external = composerFixture(source, { reasons: "owned" });
    const codex = composerFixture(source, { reasons: "owned" });
    expect(external.blocked()).toBe(true);
    expect(external.gate.update(true)).toBe("bypassed");
    expect(external.blocked()).toBe(false);
    expect(codex.blocked()).toBe(true);

    external.setCallerDisabled(true);
    expect(external.blocked()).toBe(true);
    external.setCallerDisabled(false);
    source.setAllowed(true);
    source.setHardBlocked(true);
    vi.advanceTimersByTime(1000);
    expect(external.gate.refresh()).toBe("bypassed");
    expect(external.blocked()).toBe(false);
    expect(codex.blocked()).toBe(true);
    expect(source.store.get(source.reserveGate)).toBe(true);
    expect(source.store.set).not.toHaveBeenCalled();

    expect(external.gate.update(false)).toBe("native");
    expect(external.blocked()).toBe(true);
  });

  it("keeps unrelated or mismatched snapshot wrappers native", () => {
    const f = composerFixture(undefined, { snapshotWrapper: true, signalReserve: true });
    const subscriber = required(f.subscribers[1]);
    // A boolean-returning getter alone does not establish the native atom relationship.
    subscriber.getSnapshot = () => false;
    required(f.instances[1]).getSnapshot = () => true;
    expect(f.gate.update(true)).toBe("unsupported");
    expect(f.blocked()).toBe(true);
  });

  it("does not project unrelated native blockers or combined usage selectors", () => {
    const source = desktopStore();
    source.reserveActive.read = () => true;
    const f = composerFixture(source, { snapshotWrapper: true, signalReserve: true });
    expect(f.gate.update(true)).toBe("bypassed");
    expect(required(f.instances[0]).getSnapshot()).toBe(true);
    expect(required(f.instances[1]).getSnapshot()).toBe(false);
    expect(required(f.instances[2]).getSnapshot()).toBe(false);
    f.gate.dispose();

    for (const key of ["accountGate", "reserveGate"] as const) {
      const combined = desktopStore();
      const reserveRead = combined.reserveGate.read;
      const accountRead = combined.accountGate.read;
      combined[key].read = (get) => {
        const reserve = reserveRead(get);
        const account = accountRead(get);
        return Boolean(reserve || account);
      };
      const unsupported = composerFixture(combined, {
        snapshotWrapper: true,
        signalReserve: true,
      });
      expect(unsupported.gate.update(true)).toBe("unsupported");
      expect(unsupported.blocked()).toBe(true);
    }
  });

  it("rejects tracked renders and rolls back a partially projected pair", () => {
    const tracked = composerFixture(undefined, { snapshotWrapper: true, signalReserve: true });
    Object.assign(required(tracked.subscribers[1]), {
      createRender: () => ({ getSnapshot: () => true }),
    });
    expect(tracked.gate.update(true)).toBe("unsupported");
    expect(tracked.blocked()).toBe(true);

    const readonly = composerFixture(undefined, { snapshotWrapper: true, signalReserve: true });
    Object.defineProperty(required(readonly.instances[2]), "getSnapshot", { writable: false });
    const instance = required(readonly.instances[1]);
    const original = instance.getSnapshot;
    expect(readonly.gate.update(true)).toBe("unsupported");
    expect(instance.getSnapshot).toBe(original);
    expect(readonly.blocked()).toBe(true);
  });

  it("rejects cyclic or excessive readonly selector indirections", () => {
    for (const cyclic of [true, false]) {
      const f = composerFixture(undefined, { snapshotWrapper: true, signalReserve: true });
      const reserveMemo = required(
        f.hooks.find(
          (hook) => Array.isArray(hook.memoizedState) && hook.memoizedState[0] === f.subscribers[2],
        ),
      ).memoizedState as [{ getSnapshot(): unknown }, [{ atom: Atom }, undefined]];
      const atoms: Atom[] = [];
      for (let i = 0; i < (cyclic ? 2 : 140); i += 1) {
        atoms.push({ read: (get) => get(required(atoms[(i + 1) % atoms.length])) });
      }
      reserveMemo[1][0].atom = required(atoms[0]);
      const nativeGet = f.source.store.get;
      vi.spyOn(f.source.store, "get").mockImplementation((atom) =>
        atoms.includes(atom) ? false : nativeGet(atom),
      );
      expect(f.gate.update(true)).toBe("unsupported");
      expect(f.blocked()).toBe(true);
      expect(f.source.store.set).not.toHaveBeenCalled();
    }
  });

  it("adds the Account gate after sign-in without losing a wrapped reserve projection", () => {
    vi.useFakeTimers();
    const f = composerFixture(undefined, { snapshotWrapper: true, signalReserve: true });
    f.source.setAuthMethod("api-key");
    f.source.setHardBlocked(true);
    expect(f.gate.update(true)).toBe("bypassed");
    // React supplies another wrapper while only the reserve subscription is bound.
    required(f.instances[2]).getSnapshot = () => required(f.subscribers[2]).getSnapshot();
    f.source.setAuthMethod("chatgpt");
    expect(f.blocked()).toBe(true);
    vi.advanceTimersByTime(1000);
    expect(f.gate.refresh()).toBe("bypassed");
    expect(f.blocked()).toBe(false);
    f.gate.update(false);
    expect(f.blocked()).toBe(true);
    f.source.setAllowed(true);
    f.source.setHardBlocked(false);
    expect(f.blocked()).toBe(false);
  });

  it.each([false, true])(
    "binds a late child Account gate (snapshotWrapper: %s)",
    (snapshotWrapper) => {
      vi.useFakeTimers();
      const f = composerFixture(undefined, { childAccount: true, snapshotWrapper });
      const ownerAccount = required(f.instances[1]);
      const childAccount = required(f.instances[3]);
      // The child has not mounted its Account subscription yet.
      const childHooks = f.child.memoizedState;
      f.child.memoizedState = null;
      expect(f.gate.update(true)).toBe("bypassed");
      expect(ownerAccount.getSnapshot()).toBe(false);
      // React refreshes the owner's lazy snapshot wrapper on its next render.
      if (snapshotWrapper) {
        ownerAccount.getSnapshot = () => required(f.subscribers[1]).getSnapshot();
      }
      // React mounts a new child fiber that subscribes the Account gate.
      f.editor.__reactFiber$test = { ...f.child, memoizedState: childHooks };
      expect(childAccount.getSnapshot()).toBe(true);
      vi.advanceTimersByTime(1000);
      expect(f.gate.refresh()).toBe("bypassed");
      expect(childAccount.getSnapshot()).toBe(false);
      expect(ownerAccount.getSnapshot()).toBe(false);
      expect(f.gate.update(false)).toBe("native");
      expect(childAccount.getSnapshot()).toBe(true);
      expect(ownerAccount.getSnapshot()).toBe(true);
    },
  );

  it.each([false, true])(
    "binds a late child Account gate in the committed alternate tree (snapshotWrapper: %s)",
    (snapshotWrapper) => {
      vi.useFakeTimers();
      const f = composerFixture(undefined, { childAccount: true, snapshotWrapper });
      const ownerAccount = required(f.instances[1]);
      const childAccount = required(f.instances[3]);
      const childHooks = f.child.memoizedState;
      f.child.memoizedState = null;
      const rootState = { current: null as unknown };
      const previousRoot = { stateNode: rootState, child: f.owner };
      Object.assign(f.owner, { return: previousRoot, child: f.child });
      rootState.current = previousRoot;
      expect(f.gate.update(true)).toBe("bypassed");
      expect(ownerAccount.getSnapshot()).toBe(false);
      if (snapshotWrapper) {
        ownerAccount.getSnapshot = () => required(f.subscribers[1]).getSnapshot();
      }

      const child = { ...f.child, memoizedState: childHooks, alternate: f.child };
      const owner = { ...f.owner, child, alternate: f.owner };
      const currentRoot = { stateNode: rootState, child: owner };
      Object.assign(f.owner, { alternate: owner });
      Object.assign(owner, { return: currentRoot });
      child.return = owner;
      Object.assign(f.child, { alternate: child });
      // The DOM retains the old Fiber pointer while React publishes the alternate.
      rootState.current = currentRoot;
      expect(childAccount.getSnapshot()).toBe(true);
      vi.advanceTimersByTime(1000);
      expect(f.gate.refresh()).toBe("bypassed");
      expect(childAccount.getSnapshot()).toBe(false);
      expect(ownerAccount.getSnapshot()).toBe(false);
      expect(f.gate.update(false)).toBe("native");
      expect(childAccount.getSnapshot()).toBe(true);
      expect(ownerAccount.getSnapshot()).toBe(true);
    },
  );

  it("restores native gates when the committed submit scope is no longer available", () => {
    vi.useFakeTimers();
    const f = composerFixture();
    expect(f.gate.update(true)).toBe("bypassed");
    Object.assign(f.editor, { __reactFiber$test: { return: null } });
    vi.advanceTimersByTime(1000);
    expect(f.gate.refresh()).toBe("unsupported");
    expect(f.blocked()).toBe(true);
  });

  it("restores the original wrapper after React refreshes the instance getter", () => {
    const f = composerFixture(undefined, { snapshotWrapper: true, signalReserve: true });
    const instance = required(f.instances[1]);
    const native = instance.getSnapshot;
    expect(f.gate.update(true)).toBe("bypassed");
    // A subsequent React render replaces the per-instance getter with a new wrapper.
    const replacement = () => required(f.subscribers[1]).getSnapshot();
    instance.getSnapshot = replacement;
    expect(f.gate.refresh()).toBe("bypassed");
    expect(f.blocked()).toBe(false);
    f.gate.dispose();
    expect(instance.getSnapshot).toBe(replacement);
    expect(f.blocked()).toBe(true);
    expect(native()).toBe(true);
  });

  it("does not affect another Composer sharing the same store", () => {
    const source = desktopStore();
    const external = composerFixture(source);
    const codex = composerFixture(source);
    expect(external.gate.update(true)).toBe("bypassed");
    expect(codex.gate.update(false)).toBe("native");
    expect(external.blocked()).toBe(false);
    expect(codex.blocked()).toBe(true);
    external.gate.dispose();
    expect(external.blocked()).toBe(true);
  });

  it("restores live native values after usage changed while lifted", () => {
    const f = composerFixture();
    f.gate.update(true);
    f.source.setAllowed(true);
    f.source.setHardBlocked(true);
    expect(f.blocked()).toBe(false);
    f.gate.update(false);
    expect(f.blocked()).toBe(true);
    f.source.setHardBlocked(false);
    expect(f.blocked()).toBe(false);
  });

  it("binds the account gate once it reads usage after API-key sign-in", () => {
    vi.useFakeTimers();
    const f = composerFixture();
    f.source.setAuthMethod("api-key");
    expect(f.gate.update(true)).toBe("bypassed");
    f.source.setAuthMethod("chatgpt");
    expect(f.blocked()).toBe(true);
    vi.advanceTimersByTime(1000);
    expect(f.gate.refresh()).toBe("bypassed");
    expect(f.blocked()).toBe(false);
  });

  it("rebinds immediately after Desktop replaces the Composer hooks", () => {
    const f = composerFixture();
    f.gate.update(true);
    const replacement = composerFixture(f.source);
    f.owner.memoizedState = replacement.owner.memoizedState;
    expect(f.gate.refresh()).toBe("bypassed");
    expect(f.blocked()).toBe(true);
    expect(replacement.blocked()).toBe(false);
    f.gate.dispose();
    expect(replacement.blocked()).toBe(true);
  });

  it("keeps native restrictions when the contract is missing, ambiguous or read-only", () => {
    for (const options of [
      { omitReserve: true },
      { duplicateAccount: true },
      { omitReserve: true, snapshotWrapper: true, signalReserve: true },
      { duplicateAccount: true, snapshotWrapper: true, signalReserve: true },
      { reasons: "duplicate" as const },
      { reasons: "unowned" as const },
    ]) {
      const f = composerFixture(undefined, options);
      expect(f.gate.update(true)).toBe("unsupported");
      expect(f.blocked()).toBe(true);
    }
    const f = composerFixture();
    Object.defineProperty(f.source.store, "sub", { writable: false });
    expect(f.gate.update(true)).toBe("unsupported");
    expect(f.blocked()).toBe(true);
  });

  it("counts owner and gates for the contract audit without lifting them", () => {
    const f = composerFixture();
    const sub = f.source.store.sub;
    expect(inspectComposerCodexUsageGate(f.composer)).toEqual({
      ownerCount: 1,
      reserveGateCount: 1,
      accountGateCount: 1,
    });
    expect(f.blocked()).toBe(true);
    expect(f.source.store.sub).toBe(sub);
    expect(f.rerender).not.toHaveBeenCalled();

    f.source.setAuthMethod("api-key");
    expect(inspectComposerCodexUsageGate(f.composer).accountGateCount).toBe(0);
    const duplicate = composerFixture(undefined, { duplicateAccount: true });
    expect(inspectComposerCodexUsageGate(duplicate.composer).accountGateCount).toBe(2);
  });

  it("releases the gates when the Composer disconnects", () => {
    const f = composerFixture();
    f.gate.update(true);
    Object.defineProperty(f.composer, "isConnected", { value: false });
    expect(f.gate.refresh()).toBe("native");
    expect(f.blocked()).toBe(true);
  });
});

const OCTANE_HANDLE = Symbol.for("octane.signal-handle");
const OCTANE_READ = Symbol.for("octane.signal-binding-read");
const OCTANE_SUBSCRIBE = Symbol.for("octane.signal-binding-subscribe");

interface OctaneDepLink {
  dep: OctaneTestSignal;
  nextDep?: OctaneDepLink;
}

interface OctaneSubLink {
  sub: { node: OctaneTestSignal; notify(): void };
  nextSub?: OctaneSubLink;
}

interface OctaneTestSignal {
  readonly [OCTANE_HANDLE]: true;
  readonly kind: "signal" | "derived";
  get(): unknown;
  last: unknown;
  deps?: OctaneDepLink;
  subs?: OctaneSubLink;
  getter?: () => unknown;
  set?: (value: unknown) => void;
  [OCTANE_READ]?: () => unknown;
  [OCTANE_SUBSCRIBE]?: (listener: () => void) => () => void;
}

function createOctaneGraph() {
  let tracking: Set<OctaneTestSignal> | null = null;

  class WritableSignal implements OctaneTestSignal {
    readonly [OCTANE_HANDLE] = true as const;
    readonly kind = "signal" as const;
    last: unknown;
    subs?: OctaneSubLink;
    constructor(initial: unknown) {
      this.last = initial;
    }
    get(): unknown {
      tracking?.add(this);
      return this.last;
    }
    set(value: unknown): void {
      this.last = value;
    }
  }

  class DerivedSignal implements OctaneTestSignal {
    readonly [OCTANE_HANDLE] = true as const;
    readonly kind = "derived" as const;
    last: unknown;
    deps?: OctaneDepLink;
    subs?: OctaneSubLink;
    getter: () => unknown;
    constructor(compute: () => unknown) {
      this.getter = compute;
      this.recompute();
    }
    recompute(): void {
      const prev = tracking;
      const recorded = new Set<OctaneTestSignal>();
      tracking = recorded;
      try {
        this.last = this.getter();
      } finally {
        tracking = prev;
      }
      let head: OctaneDepLink | undefined;
      for (const dep of [...recorded].reverse()) {
        head = { dep, nextDep: head };
      }
      this.deps = head;
    }
    get(): unknown {
      tracking?.add(this);
      return this.last;
    }
    [OCTANE_READ](): unknown {
      return this.last;
    }
    [OCTANE_SUBSCRIBE](listener: () => void): () => void {
      const link: OctaneSubLink = {
        sub: { node: this, notify: listener },
        nextSub: this.subs,
      };
      this.subs = link;
      return () => {
        let prev: OctaneSubLink | undefined;
        for (let cur = this.subs; cur; cur = cur.nextSub) {
          if (cur === link) {
            if (prev) prev.nextSub = cur.nextSub;
            else this.subs = cur.nextSub;
            return;
          }
          prev = cur;
        }
      };
    }
  }

  const deriveds: DerivedSignal[] = [];
  const derived = (compute: () => unknown): DerivedSignal => {
    const signal = new DerivedSignal(compute);
    deriveds.push(signal);
    return signal;
  };
  const notifyAll = () => {
    for (const signal of deriveds) signal.recompute();
    for (const signal of deriveds) {
      for (let link = signal.subs; link; link = link.nextSub) {
        link.sub.notify();
      }
    }
  };

  let authMethod = "chatgpt";
  let allowed = false;
  let hardBlocked = false;
  let reserveActiveValue = false;

  const auth = new WritableSignal({ authMethod, authenticatedAccountId: "account" });
  const usage = new WritableSignal({ data: { rate_limit: { allowed } } });
  const reserve = new WritableSignal({
    active: reserveActiveValue,
    eligible: true,
    hardBlocked,
  });

  const reserveActive = derived(() => (reserve.get() as { active: boolean }).active);
  const reserveGate = derived(() => (reserve.get() as { hardBlocked: boolean }).hardBlocked);
  const accountGate = derived(() => {
    const a = auth.get() as { authMethod: string };
    if (a.authMethod !== "chatgpt") return false;
    const u = usage.get() as { data: { rate_limit: { allowed: boolean } } };
    if (u.data.rate_limit.allowed !== false) return false;
    return reserveActive.get() !== true;
  });

  const sync = () => {
    auth.set({ authMethod, authenticatedAccountId: "account" });
    usage.set({ data: { rate_limit: { allowed } } });
    reserve.set({ active: reserveActiveValue, eligible: true, hardBlocked });
    notifyAll();
  };

  return {
    derived,
    auth,
    usage,
    reserve,
    reserveActive,
    reserveGate,
    accountGate,
    setAuthMethod(value: string) {
      authMethod = value;
      sync();
    },
    setAllowed(value: boolean) {
      allowed = value;
      sync();
    },
    setHardBlocked(value: boolean) {
      hardBlocked = value;
      sync();
    },
    setReserveActive(value: boolean) {
      reserveActiveValue = value;
      sync();
    },
    notifyAll,
  };
}

function octaneComposerFixture(
  source = createOctaneGraph(),
  options: {
    mode?: "owned" | "duplicate" | "unowned" | "wrapped" | "extraReason";
    mixedAccount?: boolean;
    noObservers?: boolean;
  } = {},
) {
  const mode = options.mode ?? "owned";
  const accountGate = options.mixedAccount
    ? source.derived(() => Boolean(source.reserveGate.get()) || Boolean(source.accountGate.get()))
    : source.accountGate;
  const rawReasons = source.derived(() =>
    [
      source.reserveGate.get() === true && "reserve-limit",
      accountGate.get() === true && "usage-limit",
      mode === "extraReason" && "provider-blocked",
    ]
      .filter(Boolean)
      .join(","),
  );
  const usageReasons =
    mode === "wrapped" ? source.derived(() => String(rawReasons.get())) : rawReasons;

  const rerender = vi.fn();
  const hooks: Array<Record<string, unknown>> = [];
  const memos: Array<{
    binding: { subscribe: (listener: () => void) => () => void };
    read: () => unknown;
    handle: OctaneTestSignal;
  }> = [];
  const instances: Array<{ value: unknown; getSnapshot: () => unknown }> = [];

  const handles =
    mode === "duplicate"
      ? [source.reserveActive, usageReasons, usageReasons]
      : [source.reserveActive, usageReasons];

  for (const handle of handles) {
    let reactListener: (() => void) | undefined;
    let unsub: (() => void) | undefined;
    const binding = {
      retain: () => undefined,
      prepare: () => undefined,
      subscribe: (listener: () => void) => {
        reactListener = listener;
        if (!options.noObservers) {
          unsub ??= handle[OCTANE_SUBSCRIBE]?.(() => reactListener?.());
        }
        return () => {
          reactListener = undefined;
          unsub?.();
          unsub = undefined;
        };
      },
    };
    const memoValue = {
      binding,
      read: () => handle[OCTANE_READ]?.(),
      handle,
    };
    const instance = {
      value: memoValue.read(),
      getSnapshot: memoValue.read,
    };
    const effect = {
      deps: [binding.subscribe],
      create: () =>
        binding.subscribe(() => {
          const next = instance.getSnapshot();
          if (Object.is(next, instance.value)) return;
          instance.value = next;
          // Model K4Oy.c re-rendering: useMemo returns the same memoValue and passes memoValue.read.
          instance.getSnapshot = memoValue.read;
          rerender();
        }),
    };
    // K4Oy.L7 layout: useMemo -> useInsertionEffect -> useLayoutEffect -> useSyncExternalStore -> useEffect.
    hooks.push(
      { memoizedState: [memoValue, [handle]] },
      { memoizedState: { create: () => undefined, deps: [binding, true] } },
      { memoizedState: { create: () => undefined, deps: [binding] } },
      { queue: instance },
      { memoizedState: effect },
    );
    memos.push(memoValue);
    instances.push(instance);
    effect.create();
  }

  hooks.unshift(...Array.from({ length: 180 }, () => ({ memoizedState: null })));
  hooks.forEach((hook, i) => {
    hook.next = hooks[i + 1] ?? null;
  });

  let callerDisabled = false;
  const reasonsProps = {
    get submitDisabledReasons() {
      return [callerDisabled && "caller-disabled", required(instances[1]).value]
        .filter(Boolean)
        .join(",");
    },
    onSubmitLocal() {},
  };
  const elementType = () => undefined;
  const element = {
    type: elementType,
    props: mode === "unowned" ? { ...reasonsProps } : reasonsProps,
  };
  const owner = {
    memoizedProps: {},
    memoizedState: hooks[0] as unknown,
    return: null,
    updateQueue: { memoCache: { data: [[element]] } },
  };
  const consumer = {
    elementType,
    memoizedProps: reasonsProps,
    memoizedState: null,
    return: owner,
  };
  const editor = {
    parentElement: null,
    __reactFiber$test: consumer,
  };
  const composer = {
    isConnected: true,
    querySelector: () => editor,
  } as unknown as Element;

  return {
    source,
    usageReasons,
    owner,
    consumer,
    composer,
    gate: createRendererCodexUsageGate(composer),
    rerender,
    memos,
    instances,
    setCallerDisabled(value: boolean) {
      callerDisabled = value;
    },
    blocked: () => reasonsProps.submitDisabledReasons.length > 0,
  };
}

describe("Codex Desktop 26.1204 Octane usage reason gate", () => {
  it.each(["owned", "wrapped"] as const)(
    "lifts Octane usage/reserve reasons for one external Composer without touching the shared signal (%s)",
    (mode) => {
      vi.useFakeTimers();
      const source = createOctaneGraph();
      const external = octaneComposerFixture(source, { mode });
      const codex = octaneComposerFixture(source, { mode });
      const originalRead = required(external.memos[1]).read;
      const originalSnapshot = required(external.instances[1]).getSnapshot;

      expect(inspectComposerCodexUsageGate(external.composer)).toEqual({
        ownerCount: 1,
        reserveGateCount: 1,
        accountGateCount: 1,
      });
      expect(external.rerender).not.toHaveBeenCalled();
      expect(external.blocked()).toBe(true);

      expect(external.gate.update(true)).toBe("bypassed");
      expect(external.blocked()).toBe(false);
      expect(codex.blocked()).toBe(true);
      expect(external.usageReasons[OCTANE_READ]?.()).toBe("usage-limit");
      expect(Object.prototype.hasOwnProperty.call(source.reserveGate, "get")).toBe(false);
      expect(Object.prototype.hasOwnProperty.call(source.accountGate, "get")).toBe(false);

      // Other native blockers stay active; live reserve exhaustion stays bypassed for external only.
      external.setCallerDisabled(true);
      expect(external.blocked()).toBe(true);
      external.setCallerDisabled(false);
      source.setAllowed(true);
      source.setHardBlocked(true);
      vi.advanceTimersByTime(1000);
      expect(external.gate.refresh()).toBe("bypassed");
      expect(external.blocked()).toBe(false);
      expect(codex.blocked()).toBe(true);

      expect(external.gate.update(false)).toBe("native");
      expect(external.blocked()).toBe(true);
      expect(required(external.memos[1]).read).toBe(originalRead);
      expect(required(external.instances[1]).getSnapshot).toBe(originalSnapshot);
    },
  );

  it("binds once ChatGPT sign-in activates the Octane account gate after API-key sign-in", () => {
    vi.useFakeTimers();
    const source = createOctaneGraph();
    source.setAuthMethod("api-key");
    const f = octaneComposerFixture(source);
    expect(inspectComposerCodexUsageGate(f.composer)).toEqual({
      ownerCount: 0,
      reserveGateCount: 0,
      accountGateCount: 0,
    });
    expect(f.gate.update(true)).toBe("unsupported");
    source.setAuthMethod("chatgpt");
    expect(f.blocked()).toBe(true);
    vi.advanceTimersByTime(1000);
    expect(f.gate.refresh()).toBe("bypassed");
    expect(f.blocked()).toBe(false);
    expect(f.gate.update(false)).toBe("native");
    expect(f.blocked()).toBe(true);
  });

  it("fails closed for ambiguous, unowned, mixed, extra-reason, read-only, or unobserved Octane gates", () => {
    for (const options of [
      { mode: "duplicate" as const },
      { mode: "unowned" as const },
      { mode: "extraReason" as const },
      { mixedAccount: true },
      { noObservers: true },
    ]) {
      const f = octaneComposerFixture(createOctaneGraph(), options);
      expect(f.gate.update(true)).toBe("unsupported");
      expect(f.blocked()).toBe(true);
    }

    const readonlyMemo = octaneComposerFixture();
    Object.defineProperty(required(readonlyMemo.memos[1]), "read", { writable: false });
    expect(readonlyMemo.gate.update(true)).toBe("unsupported");
    expect(readonlyMemo.blocked()).toBe(true);

    const readonlyInstance = octaneComposerFixture();
    const memo = required(readonlyInstance.memos[1]);
    const originalRead = memo.read;
    Object.defineProperty(required(readonlyInstance.instances[1]), "getSnapshot", {
      writable: false,
    });
    expect(readonlyInstance.gate.update(true)).toBe("unsupported");
    expect(memo.read).toBe(originalRead);
    expect(readonlyInstance.blocked()).toBe(true);
  });
});

describe("octaneObserversOf", () => {
  it("reaches a direct observer beyond 128 derived links and stops on a broken chain", () => {
    const handle = { subs: undefined as unknown };
    let link: Record<string, unknown> = { sub: { node: handle, notify() {} } };
    for (let index = 0; index < 200; index += 1) {
      link = { sub: { node: {}, notify() {} }, nextSub: link };
    }
    handle.subs = link;
    const observers = octaneObserversOf(handle as { subs?: unknown });
    expect(observers).toHaveLength(1);
    expect((observers[0] as unknown as { node: unknown }).node).toBe(handle);

    handle.subs = { ...link, nextSub: "broken" };
    expect(octaneObserversOf(handle as { subs?: unknown })).toEqual([]);
  });
});
