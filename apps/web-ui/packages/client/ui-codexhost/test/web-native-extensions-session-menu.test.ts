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
  const shortcutCatalog = {
    getSnapshot: () => [],
    subscribe: () => () => undefined,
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
    shortcuts: { catalog: shortcutCatalog },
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
  return { ctx, registrations, released, shortcutCatalog, services };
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
  it("registers a namespaced trigger into the header actions list with the session menu child face", () => {
    const { managed, registrations, released, shortcutCatalog } = createApi();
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
    const child = entry?.children?.["sidebar.workspaces.session.menu.item"];
    expect(child?.kind).toBe("list");
    expect(child?.scope).toBe("root");
    const hooks = (child?.inject as { hooks: Record<string, unknown> }).hooks;
    expect(hooks.menuOpenState).toBeTypeOf("function");
    expect(hooks.shortcuts).toBe(shortcutCatalog);

    dispose?.();
    expect(released).toContain("conversation.session.header.actions");
    managed.reclaim();
  });

  it("validates trigger specs and requires slots and shortcuts services", () => {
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
    const { managed, registrations } = createApi();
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

    const renderSlotCalls: Array<{ key: string; owner: unknown; hookContext: unknown }> = [];
    const renderSlot = (key: string, owner: unknown, opts?: { hookContext?: unknown }) => {
      renderSlotCalls.push({ key, owner, hookContext: opts?.hookContext });
      return createElement("div", { "data-testid": "session-menu-items" });
    };
    const summary = { displayTitle: "My session", blank: false };
    const useSessions = (selector: (state: { byId: Record<string, unknown> }) => unknown) =>
      selector({ byId: { s1: summary } });

    const host = renderTrigger(component, {
      sessionId: "s1",
      useSessions,
      renderSlot,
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
    expect(renderSlotCalls.length).toBeGreaterThan(0);
    for (const call of renderSlotCalls) {
      expect(call.key).toBe("sidebar.workspaces.session.menu.item");
      expect(call.owner).toEqual({ sessionId: "s1", displayTitle: "My session" });
    }
    const hookContext = renderSlotCalls.at(-1)?.hookContext as [boolean, (next: boolean) => void];
    expect(hookContext[0]).toBe(true);
    expect(hookContext[1]).toBeTypeOf("function");

    act(() => {
      root?.unmount();
    });
    root = undefined;
    expect(disposed).toBe(true);

    // Blank draft sessions render no trigger, matching the sidebar row menu.
    const blankHost = renderTrigger(component, {
      sessionId: "s1",
      useSessions: (selector: (state: { byId: Record<string, unknown> }) => unknown) =>
        selector({ byId: { s1: { displayTitle: "New session", blank: true } } }),
      renderSlot,
    });
    expect(blankHost.querySelector("button")).toBeNull();
    managed.reclaim();
  });
});
