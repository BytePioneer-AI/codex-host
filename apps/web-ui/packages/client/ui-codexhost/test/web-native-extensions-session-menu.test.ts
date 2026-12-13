// @vitest-environment jsdom
import { act, createElement, type ComponentType } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Context as ClientContext } from "@deepseek-ai/cordis";
import type { HostExtensionRuntimeEntry } from "@codexhost/shared-contracts";
import { createWebExtensionApi } from "../src/client/native-extensions/api.ts";
import type { WebNativeExtensionRpcClient } from "../src/client/native-extensions/rpc.ts";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

interface RegisteredEntry {
  name: string;
  id?: string;
  order?: number;
  children?: Record<string, { kind: string; scope: string; inject?: unknown }>;
  component: ComponentType<Record<string, unknown>>;
}

function createEntry(id = "sample-ext"): HostExtensionRuntimeEntry {
  return {
    id,
    activationId: "00000000-0000-4000-8000-000000000001",
    digest: "a".repeat(64),
    installedAt: "2026-12-13T00:00:00.000Z",
    settingsRevision: 1,
    manifest: {
      manifestVersion: 2,
      id,
      name: { en: "Sample", "zh-CN": "示例" },
      version: "1.0.0",
      description: { en: "Sample", "zh-CN": "示例" },
      web: { apiVersion: 1, entry: "web/index.mjs" },
    },
  };
}

function createMockRpc(): WebNativeExtensionRpcClient {
  return {
    snapshot: vi.fn(),
    settingsGet: vi.fn(),
    settingsSet: vi.fn(),
    backendInvoke: vi.fn(),
  };
}

function createHarness() {
  const registrations: RegisteredEntry[] = [];
  const released: string[] = [];
  // Shared session-menu renderer holder, mirroring the `sessionMenuRendering`
  // service the WorkspaceBrowser entry publishes in the real host.
  let publishedRenderer: unknown = null;
  const rendererListeners = new Set<() => void>();
  const sessionMenuRenderer = {
    getSnapshot: () => publishedRenderer,
    subscribe: (listener: () => void) => {
      rendererListeners.add(listener);
      return () => {
        rendererListeners.delete(listener);
      };
    },
  };
  const publishRenderer = (renderer: unknown): void => {
    publishedRenderer = renderer;
    for (const listener of [...rendererListeners]) listener();
  };
  const slots = {
    inject(name: string, factory: () => () => void) {
      factory();
      return () => {
        released.push(name);
      };
    },
    register(def: Record<string, unknown>, component: ComponentType<Record<string, unknown>>) {
      const entry: RegisteredEntry = {
        name: def.name as string,
        id: def.id as string,
        order: def.order as number,
        children: def.children as RegisteredEntry["children"],
        component,
      };
      registrations.push(entry);
      return () => {
        released.push(`register:${entry.id ?? entry.name}`);
      };
    },
  };
  const services: Record<string, unknown> = {
    slots,
    sessionMenuRendering: { renderer: sessionMenuRenderer },
    locale: {
      getLocale: () => ({ active: "en" }),
      subscribe: () => () => undefined,
    },
  };
  const ctx = {
    get(name: string) {
      return services[name];
    },
  } as unknown as ClientContext;
  return { ctx, registrations, released, publishRenderer, services };
}

function createApi(id = "sample-ext") {
  const harness = createHarness();
  const managed = createWebExtensionApi({
    ctx: harness.ctx,
    document,
    entry: createEntry(id),
    rpc: createMockRpc(),
    onSettingsRevisionObserved: () => undefined,
  });
  return { ...harness, managed };
}

let root: Root | undefined;
afterEach(() => {
  if (root !== undefined) {
    act(() => root?.unmount());
    root = undefined;
  }
  document.body.innerHTML = "";
});

function renderTrigger(
  component: ComponentType<Record<string, unknown>>,
  props: Record<string, unknown>,
): HTMLElement {
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  act(() => {
    root?.render(createElement(component, props));
  });
  return host;
}

describe("WebExtensionApi sessionMenu", () => {
  it("registers a namespaced trigger into the header actions list without redeclaring the session menu slot", () => {
    const { managed, registrations, released } = createApi();
    const dispose = managed.api.sessionMenu?.registerTrigger({
      id: "main",
      title: { en: "Session actions", "zh-CN": "会话操作" },
    });
    expect(dispose).toBeTypeOf("function");
    expect(registrations).toHaveLength(1);
    const [entry] = registrations;
    expect(entry?.name).toBe("conversation.session.header.actions");
    expect(entry?.id).toBe("cx-ext-session-menu:sample-ext:main");
    expect(entry?.order).toBe(100);
    // The sidebar entry owns the `sidebar.workspaces.session.menu.item`
    // declaration; the trigger must not redeclare it as a child (the real
    // slot registry rejects a second declaration), it renders the menu
    // through the shared `sessionMenuRendering` capability instead.
    expect(entry?.children).toBeUndefined();

    dispose?.();
    expect(released).toContain("conversation.session.header.actions");
    managed.reclaim();
  });

  it("validates trigger specs", () => {
    const { managed } = createApi();
    expect(() => managed.api.sessionMenu?.registerTrigger({ id: " ", title: "Actions" })).toThrow(
      /non-empty string id/,
    );
    expect(() =>
      managed.api.sessionMenu?.registerTrigger({ id: "has space", title: "Actions" }),
    ).toThrow(/non-empty string id/);
    expect(() => managed.api.sessionMenu?.registerTrigger({ id: "x", title: " " })).toThrow(
      /valid title/,
    );
    expect(() =>
      managed.api.sessionMenu?.registerTrigger({
        id: "x",
        title: { en: "", "zh-CN": "操作" },
      }),
    ).toThrow(/valid title/);
    expect(() =>
      managed.api.sessionMenu?.registerTrigger({
        id: "x",
        title: "Actions",
        render: "nope" as never,
      }),
    ).toThrow(/render must be a function/);
    managed.reclaim();
    expect(() => managed.api.sessionMenu?.registerTrigger({ id: "x", title: "Actions" })).toThrow(
      /unloading/,
    );
  });

  it("re-registering the same trigger id replaces the previous registration, and extensions stay isolated", () => {
    const first = createApi("ext-one");
    const second = createApi("ext-two");
    first.managed.api.sessionMenu?.registerTrigger({ id: "main", title: "One" });
    first.managed.api.sessionMenu?.registerTrigger({ id: "main", title: "One again" });
    second.managed.api.sessionMenu?.registerTrigger({ id: "main", title: "Two" });
    expect(first.registrations.map((entry) => entry.id)).toEqual([
      "cx-ext-session-menu:ext-one:main",
      "cx-ext-session-menu:ext-one:main",
    ]);
    expect(first.released).toContain("conversation.session.header.actions");
    expect(second.registrations.map((entry) => entry.id)).toEqual([
      "cx-ext-session-menu:ext-two:main",
    ]);
    // Reclaiming one extension unregisters only its own triggers.
    second.managed.reclaim();
    first.managed.reclaim();
  });

  it("renders the default trigger, opens the current session menu with host menu items, and hides for blank sessions", () => {
    const { managed, registrations, publishRenderer } = createApi();
    const contexts: Array<{ sessionId: string }> = [];
    let disposed = false;
    managed.api.sessionMenu?.registerTrigger({
      id: "main",
      title: "Session actions",
      render: (container, context) => {
        contexts.push({ sessionId: context.sessionId });
        const label = document.createElement("span");
        label.textContent = "Actions";
        container.append(label);
        expect(context.signal).toBeInstanceOf(AbortSignal);
        return () => {
          disposed = true;
        };
      },
    });
    const component = registrations[0]?.component;
    expect(component).toBeDefined();
    if (component === undefined) return;

    // The shared renderer (published by the WorkspaceBrowser entry in the
    // real host) records the owner facts the trigger passes it.
    const rendererCalls: Array<{ owner: unknown; menuOpenState: unknown }> = [];
    publishRenderer((owner: unknown, menuOpenState: unknown) => {
      rendererCalls.push({ owner, menuOpenState });
      return createElement("div", { "data-testid": "session-menu-items" });
    });
    // displayTitle is the fallback label (directory name / id); the menu
    // owner fact must be the persisted title, trimmed — as the sidebar rows
    // pass it — so the rename dialog never seeds from the fallback.
    const summary = { title: "  My session  ", displayTitle: "my-dir", blank: false };
    const useSessions = (selector: (state: { byId: Record<string, unknown> }) => unknown) =>
      selector({ byId: { s1: summary } });

    const host = renderTrigger(component, {
      sessionId: "s1",
      useSessions,
    });
    const button = host.querySelector<HTMLButtonElement>("button");
    expect(button).not.toBeNull();
    expect(button?.getAttribute("aria-label")).toBe("Session actions");
    expect(button?.getAttribute("aria-haspopup")).toBe("menu");
    expect(button?.dataset.cxWebExtSessionMenu).toBe("sample-ext:main");
    expect(button?.textContent).toContain("Actions");
    expect(contexts).toEqual([{ sessionId: "s1" }]);

    act(() => {
      button?.click();
    });
    expect(button?.getAttribute("aria-expanded")).toBe("true");
    expect(rendererCalls.length).toBeGreaterThan(0);
    for (const call of rendererCalls) {
      expect(call.owner).toEqual({ sessionId: "s1", displayTitle: "My session" });
    }
    const menuOpenState = rendererCalls.at(-1)?.menuOpenState as [boolean, (next: boolean) => void];
    expect(menuOpenState[0]).toBe(true);
    expect(menuOpenState[1]).toBeTypeOf("function");

    act(() => {
      root?.unmount();
    });
    root = undefined;
    expect(disposed).toBe(true);

    // Blank draft sessions render no trigger, matching the sidebar row menu.
    const blankHost = renderTrigger(component, {
      sessionId: "s1",
      useSessions: (selector: (state: { byId: Record<string, unknown> }) => unknown) =>
        selector({ byId: { s1: { title: "", displayTitle: "New session", blank: true } } }),
    });
    expect(blankHost.querySelector("button")).toBeNull();
    managed.reclaim();
  });

  it("does not re-run custom render when the summary object changes but hidden state does not", async () => {
    const { managed, registrations } = createApi();
    let renderCalls = 0;
    let resolveRender: ((dispose: () => void) => void) | undefined;
    let disposed = false;
    managed.api.sessionMenu?.registerTrigger({
      id: "main",
      title: "Session actions",
      render: (container) => {
        renderCalls++;
        const label = document.createElement("span");
        label.textContent = "Custom";
        container.append(label);
        return new Promise<() => void>((resolve) => {
          resolveRender = resolve;
        });
      },
    });
    const component = registrations[0]?.component;
    expect(component).toBeDefined();
    if (component === undefined) return;

    const useSessionsFor =
      (summary: unknown) => (selector: (state: { byId: Record<string, unknown> }) => unknown) =>
        selector({ byId: { s1: summary } });
    const host = renderTrigger(component, {
      sessionId: "s1",
      useSessions: useSessionsFor({ title: "My session", blank: false }),
    });
    expect(renderCalls).toBe(1);
    expect(host.querySelector("button")?.textContent).toContain("Custom");

    // A new summary object (e.g. a running-state change) with blank unchanged
    // must not tear down and re-render the custom content.
    act(() => {
      root?.render(
        createElement(component, {
          sessionId: "s1",
          useSessions: useSessionsFor({ title: "My session", blank: false, running: true }),
        }),
      );
    });
    expect(renderCalls).toBe(1);
    expect(host.querySelector("button")?.textContent).toContain("Custom");

    // The pending render resolving afterwards must not clear the content.
    await act(async () => {
      resolveRender?.(() => {
        disposed = true;
      });
    });
    expect(host.querySelector("button")?.textContent).toContain("Custom");

    act(() => {
      root?.unmount();
    });
    root = undefined;
    expect(disposed).toBe(true);
    managed.reclaim();
  });
});
