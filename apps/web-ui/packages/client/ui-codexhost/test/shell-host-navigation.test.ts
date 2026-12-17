import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { describe, expect, it, vi } from "vitest";
import {
  getShellHostNavigationBridge,
  openShellHostRoute,
  watchShellHostNavigation,
  type ShellHostConnectionState,
  type ShellHostNavigationTarget,
} from "../src/client/shell-host-navigation.ts";

const INIT_SCRIPT = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "../../../../../desktop-shell/src-tauri/src/init_script.js",
);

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

function createTarget() {
  return {
    openRoom: vi.fn<(roomId: string) => void>(),
    openRelated: vi.fn<(target: unknown) => void>(),
    showRelatedUnavailable: vi.fn(),
    openSession: vi.fn<(sessionId: string) => void>(),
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
    getElementById: (id: string) => (id === "root" && hasAppRoot ? {} : null),
  });
  const resolveDispatch = vi.fn();
  const timers = createFakeTimers();
  const shellWindow = Object.assign(new EventTarget(), {
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    __TAURI_INTERNALS__: {
      invoke: async (name: string, payload: unknown) => {
        if (name === "resolve_host_route_dispatch") resolveDispatch(payload);
      },
    },
  });
  Object.assign(shellWindow, { top: shellWindow });
  runInNewContext(readFileSync(INIT_SCRIPT, "utf8") + "\n__codexhostDesktopShellInit({});", {
    window: shellWindow,
    document,
    location: new URL("http://127.0.0.1:4400/"),
    navigator: {},
    MutationObserver: class {
      observe() {}
      disconnect() {}
    },
  });
  const { __codexhostDispatchHostRoute, __codexhostHostNavigation } =
    shellWindow as typeof shellWindow & {
      __codexhostDispatchHostRoute: (route: unknown, revision: number) => void;
      __codexhostHostNavigation: NonNullable<ReturnType<typeof getShellHostNavigationBridge>>;
    };
  return {
    resolveDispatch,
    timers,
    dispatch: __codexhostDispatchHostRoute,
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
});
