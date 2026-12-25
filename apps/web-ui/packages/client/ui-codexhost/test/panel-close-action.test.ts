// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createSnapshotStore } from "@deepseek-ai/dsh-client-store";
import type { MainPanelId, PanelInfo } from "@deepseek-ai/dsh-client-ui-layout/client";
import type { HostExtensionInstallation } from "@codexhost/shared-contracts";
import type { TranslateNS } from "@deepseek-ai/dsh-client-ui-slots";
import { RolesPage, type RolesPageStoreState } from "../src/client/roles/RolesPage.tsx";
import { ROLES_PANEL_ID, RolesAction } from "../src/client/roles/RolesIcon.tsx";
import rolesEn from "../src/client/roles/locales/en.json";
import { type RolesLocaleKey } from "../src/client/roles/locales.ts";
import { PluginsAction } from "../src/client/PluginsIcon.tsx";
import { PluginsSection } from "../src/client/PluginsSection.tsx";
import { PLUGINS_PANEL_ID, type PluginsNavigation } from "../src/client/plugins-navigation.ts";
import { ImportPage } from "../src/client/ImportPage.tsx";
import { en as importEn, type ImportLocaleKey } from "./locale-test-dicts.ts";
import type { SessionImportHostAdapter } from "../src/client/session-import-host-adapter.ts";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function translator<K extends string>(dict: Readonly<Record<K, string>>) {
  return ((key: K, params?: Record<string, string>) => {
    const raw = dict[key] ?? String(key);
    if (!params) return raw;
    return raw.replace(/\{([a-zA-Z0-9_]+)\}/gu, (_m, name: string) => params[name] ?? `{${name}}`);
  }) as unknown;
}

const tRoles = translator<RolesLocaleKey>(rolesEn) as TranslateNS<"codexhostRoles">;
const tImport = translator<ImportLocaleKey>(importEn) as TranslateNS<"codexhostImport">;

let activeRoot: Root | null = null;
let activeHost: HTMLDivElement | null = null;

function mount(node: ReturnType<typeof createElement>): HTMLDivElement {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  act(() => {
    root.render(node);
  });
  activeHost = host;
  activeRoot = root;
  return host;
}

afterEach(() => {
  if (activeRoot !== null) {
    const root = activeRoot;
    activeRoot = null;
    act(() => {
      root.unmount();
    });
  }
  activeHost?.remove();
  activeHost = null;
  vi.restoreAllMocks();
});

describe("standalone panel header close button", () => {
  it("renders and triggers the close button on RolesPage when onClose is provided", () => {
    const rolesStore = createSnapshotStore<RolesPageStoreState>({
      roles: [],
      status: "ready",
      error: null,
    });
    const harnessCatalog = createSnapshotStore({
      value: null,
      status: "ready" as const,
      error: null,
    });
    const locale = { get: () => "en", subscribe: () => () => {} };
    const onClose = vi.fn();

    const host = mount(
      createElement(RolesPage, {
        rolesStore,
        loadRoles: async () => [],
        refreshRoles: async () => [],
        loadRoleCatalog: async () => ({ roles: [], likes: {}, myLikes: {}, stale: false }),
        likeRoleCatalog: async () => ({ slug: "", likes: 0, myLikes: 0 }),
        saveRole: async () => {
          throw new Error("unused");
        },
        deleteRole: async () => undefined,
        harnessCatalog,
        locale,
        startChatWithRole: async () => undefined,
        onClose,
        t: tRoles,
      }),
    );

    const closeBtn = host.querySelector<HTMLButtonElement>("[data-panel-close]");
    expect(closeBtn).not.toBeNull();
    expect(closeBtn?.getAttribute("aria-label")).toBe("Close");
    act(() => {
      closeBtn?.click();
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("shows a Settings entry left of the RolesPage close button only when onOpenSettings is provided", () => {
    const onOpenSettings = vi.fn();
    const onClose = vi.fn();
    const props = {
      rolesStore: createSnapshotStore<RolesPageStoreState>({
        roles: [],
        status: "ready",
        error: null,
      }),
      loadRoles: async () => [],
      refreshRoles: async () => [],
      loadRoleCatalog: async () => ({ roles: [], likes: {}, myLikes: {}, stale: false }),
      likeRoleCatalog: async () => ({ slug: "", likes: 0, myLikes: 0 }),
      saveRole: async () => {
        throw new Error("unused");
      },
      deleteRole: async () => undefined,
      harnessCatalog: createSnapshotStore({
        value: null,
        status: "ready" as const,
        error: null,
      }),
      locale: { get: () => "en", subscribe: () => () => {} },
      startChatWithRole: async () => undefined,
      onClose,
      t: tRoles,
    };

    const host = mount(createElement(RolesPage, { ...props, onOpenSettings }));
    const settingsBtn = host.querySelector<HTMLButtonElement>(
      'button[aria-label="Open CodexHost settings"]',
    );
    const closeBtn = host.querySelector<HTMLButtonElement>("[data-panel-close]");
    expect(settingsBtn?.parentElement).toBe(closeBtn?.parentElement);
    expect(settingsBtn?.parentElement?.firstElementChild).toBe(settingsBtn);
    act(() => {
      settingsBtn?.click();
    });
    expect(onOpenSettings).toHaveBeenCalledTimes(1);
    expect(onClose).not.toHaveBeenCalled();

    // Web passes no settings opener and keeps its header unchanged.
    act(() => {
      activeRoot?.render(createElement(RolesPage, props));
    });
    expect(host.querySelector('button[aria-label="Open CodexHost settings"]')).toBeNull();
    expect(host.querySelector("[data-panel-close]")).not.toBeNull();
  });

  it("renders the close button on ImportPage on Web and omits it when onClose is omitted", async () => {
    const adapter = {
      host: "web",
      listSources: async () => ({ harnesses: [] }),
      listCandidates: async () => ({ items: [], total: 0 }),
      importCandidate: async () => ({ threadId: "t1" }),
      openSession: async () => undefined,
    } as unknown as SessionImportHostAdapter;
    const onClose = vi.fn();
    const host = mount(createElement(ImportPage, { adapter, onClose, t: tImport }));
    await act(async () => {
      await Promise.resolve();
    });
    const closeBtn = host.querySelector<HTMLButtonElement>("[data-panel-close]");
    expect(closeBtn).not.toBeNull();
    act(() => {
      closeBtn?.click();
    });
    expect(onClose).toHaveBeenCalledTimes(1);

    await act(async () => {
      activeRoot?.render(
        createElement(ImportPage, { adapter: { ...adapter, host: "desktop" }, t: tImport }),
      );
      await Promise.resolve();
    });
    expect(host.querySelector("[data-panel-close]")).toBeNull();
  });

  it("renders the close button on PluginsSection both without tabs and with page tabs", () => {
    if (typeof HTMLElement.prototype.scrollIntoView !== "function") {
      HTMLElement.prototype.scrollIntoView = vi.fn();
    }
    const navStore = createSnapshotStore<{
      pages: readonly HostExtensionInstallation[];
      selectedPage: HostExtensionInstallation | null;
      hasUpdates: boolean;
    }>({
      pages: [],
      selectedPage: null,
      hasUpdates: false,
    });
    const navigation: PluginsNavigation = {
      store: navStore,
      selectPage: vi.fn(),
      setHasUpdates: vi.fn(),
      open: vi.fn(),
      dispose: vi.fn(),
    };
    const locale = { get: () => "en", subscribe: () => () => {} };
    const colorScheme = { get: () => "light" as const, subscribe: () => () => {} };
    const onClose = vi.fn();

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({ ok: false }), { status: 503 })),
    );

    const host = mount(
      createElement(PluginsSection, {
        navigation,
        locale,
        colorScheme,
        onClose,
        t: tImport,
      }),
    );

    // Without page tabs: close button sits inside the Plugin Center hero header.
    const noTabClose = host.querySelector<HTMLButtonElement>("[data-panel-close]");
    expect(noTabClose).not.toBeNull();
    expect(host.querySelector('[role="tablist"][aria-label="Plugin pages"]')).toBeNull();
    act(() => {
      noTabClose?.click();
    });
    expect(onClose).toHaveBeenCalledTimes(1);

    // With page tabs: close button moves to the top tab bar (still exactly one close button).
    const samplePage = {
      id: "demo-ext",
      enabled: true,
      state: "valid",
      activationId: "act-1",
      digest: "sha-1",
      manifest: {
        id: "demo-ext",
        name: "Demo Ext",
        version: "1.0.0",
        page: { title: "Demo Page", entry: "index.html" },
      },
    } as unknown as HostExtensionInstallation;
    act(() => {
      navStore.set({ pages: [samplePage], selectedPage: null, hasUpdates: false });
    });
    const tabCloseButtons = host.querySelectorAll<HTMLButtonElement>("[data-panel-close]");
    expect(tabCloseButtons).toHaveLength(1);
    expect(tabCloseButtons[0]?.closest("[data-window-drag]")).not.toBeNull();
    act(() => {
      tabCloseButtons[0]?.click();
    });
    expect(onClose).toHaveBeenCalledTimes(2);
  });
});

describe("Web sidebar active panel re-click collapse", () => {
  it("toggles RolesAction and PluginsAction closed when clicked while active", () => {
    let activePanelId: MainPanelId | null = null;
    const usePanelInfo = <T>(selector: (info: PanelInfo) => T): T => selector({ activePanelId });
    const openRoles = vi.fn();
    const closeRoles = vi.fn();
    const openPlugins = vi.fn();
    const closePlugins = vi.fn();
    const navigation: PluginsNavigation = {
      store: createSnapshotStore({ pages: [], selectedPage: null, hasUpdates: false }),
      selectPage: vi.fn(),
      setHasUpdates: vi.fn(),
      open: vi.fn(),
      dispose: vi.fn(),
    };
    const renderAction = ({
      label,
      onClick,
      active,
    }: {
      label: string;
      onClick: () => void;
      active?: boolean;
    }) =>
      createElement(
        "button",
        { type: "button", "data-active": active ? "true" : "false", onClick },
        label,
      );

    const rolesHost = mount(
      createElement(RolesAction, {
        size: 16,
        renderAction,
        usePanelInfo,
        openRoles,
        closeRoles,
        t: tRoles,
      }),
    );
    act(() => {
      rolesHost.querySelector("button")?.click();
    });
    expect(openRoles).toHaveBeenCalledTimes(1);
    expect(closeRoles).toHaveBeenCalledTimes(0);

    activePanelId = ROLES_PANEL_ID;
    act(() => {
      activeRoot?.render(
        createElement(RolesAction, {
          size: 16,
          renderAction,
          usePanelInfo,
          openRoles,
          closeRoles,
          t: tRoles,
        }),
      );
    });
    act(() => {
      rolesHost.querySelector("button")?.click();
    });
    expect(closeRoles).toHaveBeenCalledTimes(1);

    activePanelId = null;
    act(() => {
      activeRoot?.render(
        createElement(PluginsAction, {
          size: 16,
          renderAction,
          usePanelInfo,
          openPlugins,
          closePlugins,
          navigation,
          t: tImport,
        }),
      );
    });
    act(() => {
      rolesHost.querySelector("button")?.click();
    });
    expect(openPlugins).toHaveBeenCalledTimes(1);

    activePanelId = PLUGINS_PANEL_ID;
    act(() => {
      activeRoot?.render(
        createElement(PluginsAction, {
          size: 16,
          renderAction,
          usePanelInfo,
          openPlugins,
          closePlugins,
          navigation,
          t: tImport,
        }),
      );
    });
    act(() => {
      rolesHost.querySelector("button")?.click();
    });
    expect(closePlugins).toHaveBeenCalledTimes(1);
  });
});
