import { describe, expect, it, vi } from "vitest";
import {
  installMainWorldBridge,
  type MainWorldShellEvent,
  type MainWorldWindow,
  type PreloadBridgeTransport,
} from "../../../../../desktop-shell/src/preload/main-world-bridge.ts";
import {
  clearPendingShellHostRoute,
  getShellHostNavigationBridge,
  openShellHostRoute,
  watchShellHostNavigation,
  type ShellHostConnectionState,
  type ShellHostNavigationStorage,
  type ShellHostNavigationTarget,
} from "../src/client/shell-host-navigation.ts";

function createConnection(initial: string | undefined) {
  let state = initial;
  const listeners = new Set<() => void>();
  const connection: ShellHostConnectionState = {
    getSnapshot: () => state,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
  return {
    connection,
    listenerCount: () => listeners.size,
    set(next: string) {
      state = next;
      for (const listener of [...listeners]) listener();
    },
  };
}

function createBridge() {
  let listener: ((route: string) => void) | undefined;
  return {
    bridge: {
      onRoute: (next: (route: string) => void) => {
        listener = next;
        return () => {
          if (listener === next) listener = undefined;
        };
      },
    },
    dispatch: (route: string) => listener?.(route),
  };
}

function createMemoryStorage(): ShellHostNavigationStorage & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return {
    data,
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => {
      data.set(key, value);
    },
    removeItem: (key) => {
      data.delete(key);
    },
  };
}

function createTarget() {
  return {
    openRoom: vi.fn<(roomId: string) => void>(),
    openRelated: vi.fn<(target: unknown) => void>(),
    showRelatedUnavailable: vi.fn(),
    openSession: vi.fn<(sessionId: string, fallbackSessionId?: string) => void>(),
  };
}

function createFakeTimers() {
  let nextId = 1;
  const pending = new Map<number, { callback: () => void; delay: number }>();
  return {
    setTimeout: (callback: () => void, delay: number) => {
      const id = nextId++;
      pending.set(id, { callback, delay });
      return id;
    },
    clearTimeout: (id: number) => {
      pending.delete(id);
    },
    pendingDelays: () => [...pending.values()].map((timer) => timer.delay),
    runPending: () => {
      const timers = [...pending.values()];
      pending.clear();
      for (const timer of timers) timer.callback();
    },
  };
}

function createShellDocument() {
  let hasAppRoot = false;
  const document = Object.assign(new EventTarget(), {
    readyState: "loading",
    documentElement: null,
    getElementById: (id: string) => (id === "root" && hasAppRoot ? {} : null),
  });
  const resolveDispatch = vi.fn();
  const timers = createFakeTimers();
  const listeners = new Set<(event: MainWorldShellEvent) => void>();
  const transport: PreloadBridgeTransport = {
    invoke: async (name: string, payload?: Record<string, unknown>) => {
      if (name === "resolve_host_route_dispatch") resolveDispatch(payload);
      return undefined;
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getFolderPath: () => "",
  };
  const shellWindow = Object.assign(new EventTarget(), {
    location: new URL("http://127.0.0.1:4400/"),
    navigator: {},
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    CustomEvent,
    ErrorEvent: class {},
    Element: class {},
    File: class {},
    MutationObserver: class {
      observe() {}
      disconnect() {}
    },
  });
  Object.assign(shellWindow, { top: shellWindow });
  installMainWorldBridge(
    shellWindow as unknown as MainWorldWindow,
    document as unknown as Document,
    transport,
    {
      appOrigin: "codexhost-app://localhost",
      onboarding: "/onboarding.html",
      loading: "/loading.html",
      isWindows: false,
      isMacos: false,
      supportsNativeDownloads: true,
      supportsSidebarBrowser: false,
      sidebarBrowserVersion: 1,
      zoomLadder: [100],
      initialZoomPercent: 100,
      bootId: "",
      homeOrigin: "http://127.0.0.1:4400",
      homeOriginNonce: "test-nonce",
    },
  );
  const { __codexhostHostNavigation } = shellWindow as typeof shellWindow & {
    __codexhostHostNavigation: NonNullable<ReturnType<typeof getShellHostNavigationBridge>>;
  };
  return {
    resolveDispatch,
    timers,
    dispatch: (route: unknown, revision: number) => {
      for (const listener of [...listeners]) {
        listener({ type: "host-route", route: route as string, revision });
      }
    },
    navigation: __codexhostHostNavigation,
    parseAppRoot: () => {
      hasAppRoot = true;
    },
    finishParsing: () => {
      document.readyState = "interactive";
      document.dispatchEvent(new Event("DOMContentLoaded"));
    },
  };
}

describe("shell host navigation", () => {
  it("keeps only the last route dispatched before the Web UI subscribes", () => {
    const { dispatch, navigation, parseAppRoot, finishParsing, resolveDispatch, timers } =
      createShellDocument();

    dispatch("/?session=a", 1);
    dispatch("/?session=b", 2);
    expect(resolveDispatch).not.toHaveBeenCalled();
    parseAppRoot();
    dispatch("/?session=c", 3);
    dispatch("", 4);
    dispatch(undefined, 5);
    expect(resolveDispatch).not.toHaveBeenCalled();
    expect(timers.pendingDelays()).toEqual([5000]);
    const listener = vi.fn();
    const unsubscribe = navigation.onRoute(listener);
    finishParsing();
    expect(listener.mock.calls).toEqual([["/?session=c"]]);
    expect(resolveDispatch.mock.calls).toEqual([[{ revision: 3, accepted: true }]]);
    expect(timers.pendingDelays()).toEqual([]);

    dispatch("/?session=d", 6);
    expect(listener.mock.calls).toEqual([["/?session=c"], ["/?session=d"]]);
    expect(resolveDispatch.mock.calls).toEqual([
      [{ revision: 3, accepted: true }],
      [{ revision: 6, accepted: true }],
    ]);
    unsubscribe();
    dispatch("/?session=e", 7);
    expect(listener).toHaveBeenCalledTimes(2);
    expect(resolveDispatch).toHaveBeenCalledTimes(2);
    expect(timers.pendingDelays()).toEqual([5000]);
    const late = vi.fn();
    navigation.onRoute(late);
    expect(late.mock.calls).toEqual([["/?session=e"]]);
    expect(resolveDispatch.mock.calls).toEqual([
      [{ revision: 3, accepted: true }],
      [{ revision: 6, accepted: true }],
      [{ revision: 7, accepted: true }],
    ]);
    expect(timers.pendingDelays()).toEqual([]);
  });

  it("delivers a route clicked before the app root is parsed when the Web UI subscribes", () => {
    const { dispatch, navigation, parseAppRoot, finishParsing, resolveDispatch } =
      createShellDocument();
    dispatch("/?session=a", 1);
    dispatch("/?session=b", 2);
    parseAppRoot();
    expect(resolveDispatch).not.toHaveBeenCalled();
    const listener = vi.fn();
    navigation.onRoute(listener);
    finishParsing();
    expect(listener.mock.calls).toEqual([["/?session=b"]]);
    expect(resolveDispatch.mock.calls).toEqual([[{ revision: 2, accepted: true }]]);
  });

  it("accepts the latest queued route when the Web UI subscribes before the grace expires", () => {
    const { dispatch, navigation, parseAppRoot, finishParsing, resolveDispatch, timers } =
      createShellDocument();
    parseAppRoot();
    finishParsing();
    dispatch("/?session=a", 1);
    dispatch("/?session=b", 2);
    expect(resolveDispatch).not.toHaveBeenCalled();
    expect(timers.pendingDelays()).toEqual([5000]);

    const listener = vi.fn();
    navigation.onRoute(listener);
    expect(listener.mock.calls).toEqual([["/?session=b"]]);
    expect(resolveDispatch.mock.calls).toEqual([[{ revision: 2, accepted: true }]]);
    expect(timers.pendingDelays()).toEqual([]);
    timers.runPending();
    expect(resolveDispatch.mock.calls).toEqual([[{ revision: 2, accepted: true }]]);
  });

  it("declines a queued route when the app root exists but the Web UI never subscribes", () => {
    const { dispatch, navigation, parseAppRoot, finishParsing, resolveDispatch, timers } =
      createShellDocument();
    dispatch("/?session=a", 1);
    dispatch("/?session=b", 2);
    parseAppRoot();
    finishParsing();
    expect(resolveDispatch).not.toHaveBeenCalled();
    expect(timers.pendingDelays()).toEqual([5000]);

    dispatch("/?session=c", 3);
    expect(resolveDispatch).not.toHaveBeenCalled();
    expect(timers.pendingDelays()).toEqual([5000]);
    timers.runPending();
    expect(resolveDispatch.mock.calls).toEqual([[{ revision: 3, accepted: false }]]);
    expect(timers.pendingDelays()).toEqual([]);

    const late = vi.fn();
    navigation.onRoute(late);
    expect(late).not.toHaveBeenCalled();
    expect(resolveDispatch.mock.calls).toEqual([[{ revision: 3, accepted: false }]]);
  });

  it.each(["during parsing", "after parsing"])(
    "requests full navigation on the sign-in page %s",
    (when) => {
      const { dispatch, finishParsing, resolveDispatch } = createShellDocument();
      if (when === "after parsing") finishParsing();

      dispatch("/?session=a", 1);
      dispatch("/?session=b", 2);
      if (when === "during parsing") {
        expect(resolveDispatch).not.toHaveBeenCalled();
        finishParsing();
        expect(resolveDispatch.mock.calls).toEqual([[{ revision: 2, accepted: false }]]);
      } else {
        expect(resolveDispatch.mock.calls).toEqual([
          [{ revision: 1, accepted: false }],
          [{ revision: 2, accepted: false }],
        ]);
      }
    },
  );

  it("starts the subscription grace as soon as a route is queued before parsing", () => {
    const { dispatch, navigation, parseAppRoot, finishParsing, resolveDispatch, timers } =
      createShellDocument();

    dispatch("/?session=a", 1);
    expect(timers.pendingDelays()).toEqual([5000]);
    dispatch("/?session=b", 2);
    expect(timers.pendingDelays()).toEqual([5000]);
    timers.runPending();
    expect(resolveDispatch.mock.calls).toEqual([[{ revision: 2, accepted: false }]]);
    expect(timers.pendingDelays()).toEqual([]);

    parseAppRoot();
    finishParsing();
    const listener = vi.fn();
    navigation.onRoute(listener);
    expect(listener).not.toHaveBeenCalled();
    expect(resolveDispatch.mock.calls).toEqual([[{ revision: 2, accepted: false }]]);
  });

  it("cancels the queued route grace when the Web UI subscribes during parsing", () => {
    const { dispatch, navigation, resolveDispatch, timers } = createShellDocument();

    dispatch("/?session=a", 1);
    expect(timers.pendingDelays()).toEqual([5000]);
    const listener = vi.fn();
    navigation.onRoute(listener);
    expect(listener.mock.calls).toEqual([["/?session=a"]]);
    expect(resolveDispatch.mock.calls).toEqual([[{ revision: 1, accepted: true }]]);
    expect(timers.pendingDelays()).toEqual([]);
    timers.runPending();
    expect(resolveDispatch.mock.calls).toEqual([[{ revision: 1, accepted: true }]]);
  });

  it("ignores a window without the bridge", () => {
    expect(getShellHostNavigationBridge({} as Window)).toBeUndefined();
    expect(
      getShellHostNavigationBridge({
        __codexhostHostNavigation: { onRoute: "nope" },
      } as unknown as Window),
    ).toBeUndefined();
    const bridge = { onRoute: () => () => {} };
    expect(
      getShellHostNavigationBridge({ __codexhostHostNavigation: bridge } as unknown as Window),
    ).toBe(bridge);
  });

  it("opens only the last route clicked while the Host connection is not ready", () => {
    const { bridge, dispatch } = createBridge();
    const host = createConnection("connecting");
    const target = createTarget();
    const dispose = watchShellHostNavigation({ bridge, connection: host.connection, target });

    dispatch("/?session=a");
    dispatch("/?session=b");
    host.set("disconnected");
    dispatch("/?session=c");
    expect(target.openSession).not.toHaveBeenCalled();

    host.set("connected");
    expect(target.openSession.mock.calls).toEqual([["c"]]);
    host.set("connecting");
    host.set("connected");
    expect(target.openSession.mock.calls).toEqual([["c"]]);

    dispatch("/?room=r1");
    expect(target.openRoom.mock.calls).toEqual([["r1"]]);
    dispose();
  });

  it("switches in place as soon as the connection is ready", () => {
    const { bridge, dispatch } = createBridge();
    const host = createConnection("connected");
    const target = createTarget();
    const dispose = watchShellHostNavigation({ bridge, connection: host.connection, target });

    dispatch("/?session=s1");
    dispatch("/?room=r1");
    dispatch("/?session=p1&relatedKind=subagent&relatedChild=c1");
    dispatch("/?session=p1&relatedKind=subagent&relatedChild=");
    dispatch("/?session=s2#sidechat=sc2");
    dispatch("/");
    expect(target.openSession.mock.calls).toEqual([["s1"]]);
    expect(target.openRoom.mock.calls).toEqual([["r1"]]);
    expect(target.openRelated.mock.calls).toEqual([
      [{ hostId: "local", parentId: "p1", childId: "c1", kind: "subagent" }],
      [{ hostId: "local", parentId: "s2", childId: "sc2", kind: "sidechat" }],
    ]);
    expect(target.showRelatedUnavailable).toHaveBeenCalledTimes(1);
    dispose();
  });

  it("stops responding after dispose", () => {
    const { bridge, dispatch } = createBridge();
    const host = createConnection("connecting");
    const target = createTarget();
    const dispose = watchShellHostNavigation({ bridge, connection: host.connection, target });
    expect(host.listenerCount()).toBe(1);

    dispatch("/?session=a");
    dispose();
    expect(host.listenerCount()).toBe(0);
    host.set("connected");
    dispatch("/?session=b");
    expect(target.openSession).not.toHaveBeenCalled();
    expect(target.openRoom).not.toHaveBeenCalled();
  });

  it("routes a session link to the session handler", () => {
    const target = createTarget() as unknown as ShellHostNavigationTarget;
    openShellHostRoute("/?session=thread-1", target);
    expect(target.openSession).toHaveBeenCalledWith("thread-1");
  });

  it("persists a queued route in storage across reload and clears it once connected", () => {
    const storage = createMemoryStorage();
    const firstBridge = createBridge();
    const firstHost = createConnection("connecting");
    const firstTarget = createTarget();
    const disposeFirst = watchShellHostNavigation({
      bridge: firstBridge.bridge,
      connection: firstHost.connection,
      target: firstTarget,
      storage,
    });

    firstBridge.dispatch("/?session=after-reload");
    expect(firstTarget.openSession).not.toHaveBeenCalled();
    expect(storage.data.size).toBe(1);
    disposeFirst();

    const secondBridge = createBridge();
    const secondHost = createConnection("connecting");
    const secondTarget = createTarget();
    const disposeSecond = watchShellHostNavigation({
      bridge: secondBridge.bridge,
      connection: secondHost.connection,
      target: secondTarget,
      storage,
    });

    expect(secondTarget.openSession).not.toHaveBeenCalled();
    secondHost.set("connected");
    expect(secondTarget.openSession.mock.calls).toEqual([["after-reload"]]);
    expect(storage.data.size).toBe(0);
    disposeSecond();

    // Already-connected mount immediately opens and clears persisted route.
    storage.setItem("codexhost:pending-shell-host-route", "/?room=immediate");
    const thirdBridge = createBridge();
    const thirdHost = createConnection("connected");
    const thirdTarget = createTarget();
    const disposeThird = watchShellHostNavigation({
      bridge: thirdBridge.bridge,
      connection: thirdHost.connection,
      target: thirdTarget,
      storage,
    });
    expect(thirdTarget.openRoom.mock.calls).toEqual([["immediate"]]);
    expect(storage.data.size).toBe(0);
    disposeThird();
  });

  it("overwrites a stale persisted route when a newer native route arrives", () => {
    const storage = createMemoryStorage();
    storage.setItem("codexhost:pending-shell-host-route", "/?session=stale");
    const { bridge, dispatch } = createBridge();
    const host = createConnection("connecting");
    const target = createTarget();
    const dispose = watchShellHostNavigation({
      bridge,
      connection: host.connection,
      target,
      storage,
    });

    dispatch("/?room=fresh");
    expect(storage.getItem("codexhost:pending-shell-host-route")).toBe("/?room=fresh");
    host.set("connected");
    expect(target.openSession).not.toHaveBeenCalled();
    expect(target.openRoom.mock.calls).toEqual([["fresh"]]);
    expect(storage.data.size).toBe(0);
    dispose();
  });

  it("clears a persisted route via clearPendingShellHostRoute when an explicit deep link runs", () => {
    const storage = createMemoryStorage();
    const firstBridge = createBridge();
    const firstHost = createConnection("connecting");
    const firstTarget = createTarget();
    const disposeFirst = watchShellHostNavigation({
      bridge: firstBridge.bridge,
      connection: firstHost.connection,
      target: firstTarget,
      storage,
    });
    firstBridge.dispatch("/?session=stale");
    disposeFirst();
    expect(storage.data.size).toBe(1);

    clearPendingShellHostRoute(storage);
    expect(storage.data.size).toBe(0);

    const secondBridge = createBridge();
    const secondHost = createConnection("connected");
    const secondTarget = createTarget();
    const disposeSecond = watchShellHostNavigation({
      bridge: secondBridge.bridge,
      connection: secondHost.connection,
      target: secondTarget,
      storage,
    });
    expect(secondTarget.openSession).not.toHaveBeenCalled();
    expect(secondTarget.openRoom).not.toHaveBeenCalled();
    disposeSecond();
  });

  it("degrades safely when storage throws on read, write, or remove", () => {
    const throwingStorage: ShellHostNavigationStorage = {
      getItem: () => {
        throw new Error("SecurityError: read blocked");
      },
      setItem: () => {
        throw new Error("QuotaExceededError: write blocked");
      },
      removeItem: () => {
        throw new Error("SecurityError: remove blocked");
      },
    };
    expect(() => clearPendingShellHostRoute(throwingStorage)).not.toThrow();

    const { bridge, dispatch } = createBridge();
    const host = createConnection("connecting");
    const target = createTarget();
    const dispose = watchShellHostNavigation({
      bridge,
      connection: host.connection,
      target,
      storage: throwingStorage,
    });

    expect(() => dispatch("/?session=in-memory")).not.toThrow();
    expect(() => host.set("connected")).not.toThrow();
    expect(target.openSession.mock.calls).toEqual([["in-memory"]]);
    dispose();
  });

  it("forwards a valid fallbackSession only when present on a remote session route", () => {
    const target = createTarget();
    openShellHostRoute("/?session=web-remote:peer-target&fallbackSession=local-1", target);
    openShellHostRoute("/?session=ordinary-1", target);
    expect(target.openSession.mock.calls).toEqual([
      ["web-remote:peer-target", "local-1"],
      ["ordinary-1"],
    ]);
  });
});
