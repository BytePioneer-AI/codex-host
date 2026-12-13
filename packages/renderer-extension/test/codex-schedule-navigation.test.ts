import { afterEach, describe, expect, it, vi } from "vitest";
import {
  desktopThreadRoutePath,
  openCodexDraft,
  openCodexSchedules,
  openCodexThread,
} from "../src/codex-schedule-navigation.js";
import { openLocalExtensionThread } from "../src/desktop-extension-api.js";

const STATE_KEY = "__codexhostNavBusFixtureState";
const ENTRY_URL = new URL("./fixtures/native-nav-entry.js", import.meta.url).href;

function createNativeNavWindow(options: {
  handlers: unknown;
  dispatchHostMessage?: (message: { type: "navigate-to-route"; path: string }) => void;
}) {
  const dispatched: Array<{ type: "navigate-to-route"; path: string }> = [];
  const location = {
    href: new URL("./index.html", ENTRY_URL).href,
    pathname: "/index.html",
  };
  const dispatchHostMessage =
    options.dispatchHostMessage ??
    ((message: { type: "navigate-to-route"; path: string }) => {
      dispatched.push(message);
      location.pathname = message.path;
    });
  Reflect.set(globalThis, STATE_KEY, {
    handlers: options.handlers,
    dispatchHostMessage,
  });

  const ownerWindow = {
    location,
    document: {
      querySelectorAll(selector: string) {
        if (selector === '[data-app-shell-active-page="true"]') return [];
        if (selector === 'link[rel="modulepreload"][href]') {
          return [{ getAttribute: () => ENTRY_URL }];
        }
        return [];
      },
    },
    __codexhostLoadedModulesV1: {
      complete: true,
      documentUrl: location.href,
      urls: [ENTRY_URL],
    },
    setInterval,
    clearInterval,
    setTimeout,
    clearTimeout,
  };
  return {
    ownerWindow: ownerWindow as unknown as Window,
    dispatched,
  };
}

afterEach(() => {
  Reflect.deleteProperty(globalThis, STATE_KEY);
});

describe("Codex Desktop native route navigation", () => {
  it("opens ordinary delegated Antigravity children on Desktop 26.1201 null-prototype bus with codex:// parity", async () => {
    const handlers = Object.assign(Object.create(null) as Record<string, unknown>, {
      "navigate-to-route": new Set([() => {}]),
    });
    const { ownerWindow, dispatched } = createNativeNavWindow({ handlers });
    const signal = new AbortController().signal;

    // Simulates clicking a delegated Antigravity child from sidebar-thread-tree in Codex Desktop 26.1201.
    await openLocalExtensionThread(
      "019d9c00-ag-delegated-child",
      signal,
      [],
      async () => ({ exists: true }),
      (id, abortSignal, options) => openCodexThread(id, abortSignal, ownerWindow, options),
    );

    expect(dispatched).toEqual([
      {
        type: "navigate-to-route",
        path: desktopThreadRoutePath("019d9c00-ag-delegated-child"),
      },
    ]);
    expect(dispatched[0]?.path).toBe("/local/019d9c00-ag-delegated-child");
  });

  it("preserves legacy Map bus compatibility and opens schedules on null-prototype bus", async () => {
    const legacyHandlers = new Map<string, unknown>([["navigate-to-route", new Set([() => {}])]]);
    const legacy = createNativeNavWindow({ handlers: legacyHandlers });
    await openCodexThread("legacy-thread", new AbortController().signal, legacy.ownerWindow);
    expect(legacy.dispatched).toEqual([
      { type: "navigate-to-route", path: "/local/legacy-thread" },
    ]);
    await openCodexDraft(new AbortController().signal, legacy.ownerWindow);
    expect(legacy.dispatched.at(-1)).toEqual({ type: "navigate-to-route", path: "/" });

    const nullProtoHandlers = Object.assign(Object.create(null) as Record<string, unknown>, {
      "navigate-to-route": new Set([() => {}]),
    });
    const current = createNativeNavWindow({ handlers: nullProtoHandlers });
    await openCodexSchedules(new AbortController().signal, current.ownerWindow);
    expect(current.dispatched).toEqual([{ type: "navigate-to-route", path: "/automations" }]);
  });

  it("routes attached Side Chats to source#sidechat while keeping plain forks on /local/<id>", async () => {
    const handlers = Object.assign(Object.create(null) as Record<string, unknown>, {
      "navigate-to-route": new Set([() => {}]),
    });
    const { ownerWindow, dispatched } = createNativeNavWindow({ handlers });
    const signal = new AbortController().signal;

    await openLocalExtensionThread(
      "b26fd774-side-chat",
      signal,
      [],
      async () => ({
        exists: true,
        attachedToThreadId: "bc7cec58-main",
      }),
      (id, abortSignal, options) => openCodexThread(id, abortSignal, ownerWindow, options),
    );
    await openLocalExtensionThread(
      "normal-fork-thread",
      signal,
      [],
      async () => ({ exists: true }),
      (id, abortSignal, options) => openCodexThread(id, abortSignal, ownerWindow, options),
    );

    expect(dispatched).toEqual([
      {
        type: "navigate-to-route",
        path: "/local/bc7cec58-main#sidechat=b26fd774-side-chat",
      },
      {
        type: "navigate-to-route",
        path: "/local/normal-fork-thread",
      },
    ]);
  });

  it("rejects remote rows, aborted signals, and missing navigation handlers without navigating", async () => {
    const handlers = Object.assign(Object.create(null) as Record<string, unknown>, {
      "other-route": new Set([() => {}]),
    });
    const { ownerWindow, dispatched } = createNativeNavWindow({ handlers });
    const controller = new AbortController();
    controller.abort(new Error("cancelled"));
    const remoteRow = {
      element: {} as Element,
      threadId: () => "remote-thread",
      hostId: () => "remote",
      draftId: () => null,
      isConnected: () => true,
    };

    await expect(
      openLocalExtensionThread(
        "remote-thread",
        new AbortController().signal,
        [remoteRow],
        async () => ({ exists: true }),
        (id, abortSignal, options) => openCodexThread(id, abortSignal, ownerWindow, options),
      ),
    ).rejects.toThrow("Unknown local Desktop Thread");

    await expect(
      openCodexThread("any-thread", new AbortController().signal, ownerWindow),
    ).rejects.toThrow("Codex navigation is unavailable");

    await expect(openCodexThread("any-thread", controller.signal, ownerWindow)).rejects.toThrow(
      "cancelled",
    );
    expect(dispatched).toEqual([]);
  });
});
