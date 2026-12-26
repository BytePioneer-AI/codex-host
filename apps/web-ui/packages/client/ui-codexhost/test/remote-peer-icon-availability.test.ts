// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { REMOTE_PEERS_CHANGED_EVENT } from "@codexhost/shared-contracts/remote-peers";
import {
  RemotePluginIcon,
  resetRemotePluginIconStateForTest,
  syncRemotePeerIconAvailability,
} from "@deepseek-ai/dsh-client-ui-primitives/src/RemotePluginIcon.tsx";
import { bindRemotePeerIconAvailability } from "../src/client/remote-peer-icon-availability.ts";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const VECTOR_PRESENTATION = {
  vector: {
    viewBox: "0 0 16 16",
    color: "#336699",
    paths: [{ d: "M1 1h14v14H1z" }],
  },
};

function makeObservable<T>(initial: T) {
  let snapshot = initial;
  const listeners = new Set<() => void>();
  return {
    getSnapshot: () => snapshot,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    set: (next: T) => {
      snapshot = next;
      for (const listener of [...listeners]) listener();
    },
  };
}

describe("bindRemotePeerIconAvailability", () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    resetRemotePluginIconStateForTest();
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    host.remove();
    resetRemotePluginIconStateForTest();
    vi.restoreAllMocks();
  });

  it("suppresses offline peer icon fetches from store state and recovers via store updates or server peer change", async () => {
    const workspaces = makeObservable({
      items: [{ remote: { hostId: "remote-peer:peer-off", state: "offline" } }],
    });
    const sessions = makeObservable({
      byId: {
        s1: {
          projectionValues: {
            remoteHost: { hostId: "remote-peer:peer-off", state: "disconnected" },
          },
        },
      },
    });
    const serverListeners = new Set<() => void>();
    const refreshPeers = vi.fn(async () => {
      syncRemotePeerIconAvailability({ "peer-off": true });
    });

    const unbind = bindRemotePeerIconAvailability(
      {
        workspaces: { list: workspaces },
        sessions: { list: sessions },
        remote: {
          $on: (event, listener) => {
            expect(event).toBe(REMOTE_PEERS_CHANGED_EVENT);
            serverListeners.add(listener);
            return () => {
              serverListeners.delete(listener);
            };
          },
        },
      },
      refreshPeers,
    );

    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(
      async () =>
        new Response(JSON.stringify({ "claude-code": VECTOR_PRESENTATION }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    );

    try {
      await act(async () => {
        root.render(
          createElement(RemotePluginIcon, {
            id: "claude-code",
            src: "/harness-icons/peer/peer-off/claude-code",
            presentationUrl: "/harness-icons/peer/peer-off/presentation.json",
            size: 16,
            fallback: createElement("span", { "data-fallback": "" }),
          }),
        );
        await Promise.resolve();
      });
      expect(fetchSpy).toHaveBeenCalledTimes(0);
      expect(host.querySelector("[data-fallback]")).not.toBeNull();

      // Server peer-change event triggers peer refresh when a mounted icon awaits recovery.
      await act(async () => {
        for (const listener of [...serverListeners]) listener();
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(refreshPeers).toHaveBeenCalledTimes(1);
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(host.querySelector("svg path")?.getAttribute("d")).toBe("M1 1h14v14H1z");

      // Once recovered, subsequent server peer-change events do not trigger extra peer refreshes.
      await act(async () => {
        for (const listener of [...serverListeners]) listener();
        await Promise.resolve();
      });
      expect(refreshPeers).toHaveBeenCalledTimes(1);
    } finally {
      unbind();
    }
  });
});
