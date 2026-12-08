// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Context } from "@deepseek-ai/cordis";
import type {
  LocaleFace,
  ScopedStandardSourceBinding,
  SlotScopeAdapter,
  StandardSourceBinding,
} from "@deepseek-ai/dsh-client-ui-slots";
import { SlotRegistry } from "../src/client/registry.ts";
import { SlotErrorBoundary, createSlotRenderer } from "../src/client/scoped-slots.tsx";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

interface MutableBindingSource {
  getSnapshot(): StandardSourceBinding;
  subscribe(listener: () => void): () => void;
  set(next: StandardSourceBinding): void;
}

function createBindingSource(initial: StandardSourceBinding): MutableBindingSource {
  let current = initial;
  const listeners = new Set<() => void>();
  return {
    getSnapshot: () => current,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    set(next) {
      current = next;
      for (const listener of [...listeners]) listener();
    },
  };
}

function makeSessionBinding(id: string): ScopedStandardSourceBinding {
  return {
    key: id,
    ctx: new Context(),
    hooks: {},
    keyedHooks: {},
    props: { sessionId: id },
  };
}

function createTestLocale(dict: Record<string, string>): LocaleFace {
  return {
    getSnapshot: () => ({ revision: 1 }),
    subscribe: () => () => {},
    bind: () => (key) => dict[key] ?? key,
  };
}

const ZH_COMMON: Record<string, string> = {
  reload: "刷新",
  "slot.viewErrorTitle": "视图加载异常",
  "slot.viewErrorDescription": "当前会话暂时无法显示，请刷新恢复。",
};

describe("SlotErrorBoundary and slot recovery", () => {
  const cleanups: Array<() => void> = [];

  afterEach(() => {
    while (cleanups.length > 0) cleanups.pop()?.();
    vi.restoreAllMocks();
  });

  function mount(node: ReturnType<typeof createElement>) {
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    cleanups.push(() => {
      act(() => {
        root.unmount();
      });
      container.remove();
    });
    act(() => {
      root.render(node);
    });
    return {
      container,
      rerender(next: ReturnType<typeof createElement>) {
        act(() => {
          root.render(next);
        });
      },
    };
  }

  it("renders a single-action recovery card for conversation.view, avoids permanent abdication, and recovers on session switch", () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const cordis = new Context();
    const slots = new SlotRegistry(cordis);
    slots.install(createSlotRenderer());
    slots.installLocale(createTestLocale(ZH_COMMON));

    const sessionA = makeSessionBinding("session-a");
    const sessionB = makeSessionBinding("session-b");
    const bindingSource = createBindingSource(sessionA);
    const adapter: SlotScopeAdapter = {
      current: bindingSource,
      bindingSource: () => bindingSource,
      renderArea: (_binding, props) => props.children,
    };
    slots.installScope("session", adapter);

    const errorReports: Array<{ key: string; abdicated: boolean }> = [];
    slots.onEntryError((key, _reg, _err, info) => {
      errorReports.push({ key, abdicated: info.abdicated });
    });

    let failSessionA = true;

    slots.register(
      {
        name: "root" as never,
        children: {
          "conversation.view": { kind: "list", scope: "session" },
        },
      } as never,
      (({ renderSlot }: { renderSlot: (key: string, owner: object, opts?: object) => unknown }) =>
        renderSlot("conversation.view", {}, { only: "chat" })) as never,
    );

    slots.register(
      {
        name: "conversation.view" as never,
        id: "chat",
        order: 0,
      } as never,
      (({ sessionId }: { sessionId: string }) => {
        if (sessionId === "session-a" && failSessionA) {
          throw new Error("corrupt transcript node");
        }
        return createElement("div", { "data-testid": "chat-ok" }, `chat:${sessionId}`);
      }) as never,
    );

    const { container } = mount(createElement(() => slots.renderSlot("root", {})));

    // Crashed session-a shows visible recovery card with a single reload action and does NOT abdicate.
    const fallback = container.querySelector('[data-slot-error="conversation.view"]');
    expect(fallback).not.toBeNull();
    expect(fallback?.getAttribute("role")).toBe("alert");
    expect(fallback?.textContent).toContain("视图加载异常");
    expect(fallback?.querySelectorAll("button")).toHaveLength(1);
    expect(fallback?.querySelector('[data-slot-error-action="reload"]')?.textContent).toBe("刷新");
    expect(errorReports).toEqual([{ key: "conversation.view", abdicated: false }]);
    expect(slots.entriesOfSlot("conversation.view" as never)).toHaveLength(1);

    // Switching to session-b automatically resets the boundary and renders session-b normally.
    act(() => {
      bindingSource.set(sessionB);
    });
    expect(container.querySelector('[data-slot-error="conversation.view"]')).toBeNull();
    expect(container.querySelector('[data-testid="chat-ok"]')?.textContent).toBe("chat:session-b");

    // Switching back to session-a once the transient failure clears renders normally again.
    failSessionA = false;
    act(() => {
      bindingSource.set(sessionA);
    });
    expect(container.querySelector('[data-slot-error="conversation.view"]')).toBeNull();
    expect(container.querySelector('[data-testid="chat-ok"]')?.textContent).toBe("chat:session-a");
    expect(consoleError).toHaveBeenCalled();
  });

  it("preserves silent isolation and shadowing abdication for non-main small slots", () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const cordis = new Context();
    const slots = new SlotRegistry(cordis);
    slots.install(createSlotRenderer());
    slots.installScope("session", {
      current: createBindingSource({ key: undefined, hooks: {}, keyedHooks: {}, props: {} }),
      bindingSource: () =>
        createBindingSource({ key: undefined, hooks: {}, keyedHooks: {}, props: {} }),
      renderArea: (_binding, props) => props.children,
    });

    const reports: Array<{ key: string; abdicated: boolean }> = [];
    slots.onEntryError((key, _reg, _err, info) => {
      reports.push({ key, abdicated: info.abdicated });
    });

    slots.register(
      {
        name: "root" as never,
        children: {
          "sidebar.badge": { kind: "single", scope: "root" },
          "toolbar.action": { kind: "single", scope: "root" },
        },
      } as never,
      (({ renderSlot }: { renderSlot: (key: string, owner: object) => unknown }) =>
        createElement(
          "div",
          null,
          renderSlot("sidebar.badge", {}) as never,
          renderSlot("toolbar.action", {}) as never,
        )) as never,
    );

    // Sole occupant of sidebar.badge crashes -> silent empty div + abdicated.
    slots.register(
      { name: "sidebar.badge" as never } as never,
      (() => {
        throw new Error("badge crash");
      }) as never,
    );

    // Shadowing pair on toolbar.action -> higher-priority crash abdicates to lower-priority survivor.
    slots.register(
      { name: "toolbar.action" as never, priority: 0 } as never,
      (() => {
        throw new Error("override crash");
      }) as never,
    );
    slots.register(
      { name: "toolbar.action" as never, priority: 1 } as never,
      (() => createElement("span", { "data-testid": "survivor" }, "fallback-action")) as never,
    );

    const { container } = mount(createElement(() => slots.renderSlot("root", {})));

    const badgeError = container.querySelector('[data-slot-error="sidebar.badge"]');
    expect(badgeError).not.toBeNull();
    expect(badgeError?.textContent).toBe("");
    expect(badgeError?.querySelector("button")).toBeNull();
    expect(container.querySelector('[data-testid="survivor"]')?.textContent).toBe(
      "fallback-action",
    );
    expect(reports).toEqual([
      { key: "sidebar.badge", abdicated: true },
      { key: "toolbar.action", abdicated: true },
    ]);
  });

  it("resets SlotErrorBoundary when resetKey changes and wires reload action", () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const onEntryError = vi.fn();
    const onReload = vi.fn();

    function Flaky({ sessionId }: { sessionId: string }) {
      if (sessionId === "bad") throw new Error("boom");
      return createElement("div", { "data-testid": "body" }, sessionId);
    }

    const { container, rerender } = mount(
      createElement(SlotErrorBoundary, {
        slotKey: "conversation.view",
        resetKey: "bad",
        showDefaultFallback: true,
        locale: createTestLocale(ZH_COMMON),
        onEntryError,
        onReload,
        children: createElement(Flaky, { sessionId: "bad" }),
      }),
    );

    const reloadButton = container.querySelector<HTMLButtonElement>(
      '[data-slot-error-action="reload"]',
    );
    expect(reloadButton).not.toBeNull();
    act(() => {
      reloadButton?.click();
    });
    expect(onReload).toHaveBeenCalledTimes(1);

    rerender(
      createElement(SlotErrorBoundary, {
        slotKey: "conversation.view",
        resetKey: "good",
        showDefaultFallback: true,
        locale: createTestLocale(ZH_COMMON),
        onEntryError,
        onReload,
        children: createElement(Flaky, { sessionId: "good" }),
      }),
    );

    expect(container.querySelector('[data-slot-error="conversation.view"]')).toBeNull();
    expect(container.querySelector('[data-testid="body"]')?.textContent).toBe("good");
  });
});
