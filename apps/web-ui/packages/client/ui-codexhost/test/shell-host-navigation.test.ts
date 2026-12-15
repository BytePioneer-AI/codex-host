import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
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

describe("shell host navigation", () => {
  it("desktop shell bridge keeps only the last route dispatched before the Web UI subscribes", () => {
    const script = readFileSync(INIT_SCRIPT, "utf8");
    const start = script.indexOf("const hostRouteListeners = new Set();");
    const navigationStart = script.indexOf("window.__codexhostHostNavigation = Object.freeze");
    expect(start).toBeGreaterThan(-1);
    expect(navigationStart).toBeGreaterThan(start);
    const block = script.slice(start, script.indexOf("});", navigationStart) + 3);
    const fakeWindow: Record<string, unknown> = {};
    new Function("window", block)(fakeWindow);
    const dispatch = fakeWindow.__codexhostDispatchHostRoute as (route: unknown) => void;
    const navigation = fakeWindow.__codexhostHostNavigation as {
      onRoute(listener: (route: string) => void): () => void;
    };

    dispatch("/?session=a");
    dispatch("/?session=b");
    dispatch("/?session=c");
    dispatch("");
    dispatch(undefined);
    const listener = vi.fn();
    const unsubscribe = navigation.onRoute(listener);
    expect(listener.mock.calls).toEqual([["/?session=c"]]);

    dispatch("/?session=d");
    expect(listener.mock.calls).toEqual([["/?session=c"], ["/?session=d"]]);
    unsubscribe();
    dispatch("/?session=e");
    expect(listener).toHaveBeenCalledTimes(2);
    const late = vi.fn();
    navigation.onRoute(late);
    expect(late.mock.calls).toEqual([["/?session=e"]]);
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
