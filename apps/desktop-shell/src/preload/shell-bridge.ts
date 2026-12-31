/**
 * Self-contained Main-World installer for `window.__codexhostShell` on trusted
 * local `home_web` main windows. Kept free of module-level runtime references
 * so it can be serialized via `.toString()` into `webFrame.executeJavaScript(...)`.
 */

import type { PickDirectoryOptions } from "../shared/contracts.js";

export type LocalShellBridgeInvoke = (
  name: string,
  args?: Record<string, unknown>,
) => Promise<unknown>;

export interface LocalShellBridgeWindow {
  CustomEvent: typeof CustomEvent;
  innerWidth: number;
  innerHeight: number;
  dispatchEvent(event: Event): boolean;
  [key: string]: unknown;
}

export interface LocalShellBridgeOptions {
  readonly supportsSidebarBrowser: boolean;
  readonly sidebarBrowserVersion: number;
}

export interface MainWebShellBridge {
  readonly pickDirectory: (options?: PickDirectoryOptions) => Promise<string | null>;
  readonly sidebarBrowser?: Readonly<Record<string, unknown>>;
}

export function installLocalShellBridge(
  win: LocalShellBridgeWindow,
  invoke: LocalShellBridgeInvoke,
  options: LocalShellBridgeOptions,
): void {
  const pickDirectory = async (rawOptions?: PickDirectoryOptions): Promise<string | null> => {
    const args: Record<string, unknown> = {};
    if (rawOptions && typeof rawOptions === "object") {
      if (typeof rawOptions.defaultPath === "string" && rawOptions.defaultPath.trim().length > 0) {
        args.defaultPath = rawOptions.defaultPath.trim();
      }
      if (typeof rawOptions.title === "string" && rawOptions.title.trim().length > 0) {
        args.title = rawOptions.title.trim();
      }
    }
    const picked = await invoke(
      "shell_pick_directory",
      Object.keys(args).length > 0 ? args : undefined,
    );
    return typeof picked === "string" && picked.trim().length > 0 ? picked.trim() : null;
  };

  if (!options.supportsSidebarBrowser) {
    win.__codexhostShell = Object.freeze({ pickDirectory });
    return;
  }

  const sidebarListeners = new Set<(payload: Record<string, unknown>) => void>();
  const normalizeBounds = (bounds: Record<string, unknown> | null | undefined) => ({
    x: Number(bounds?.x ?? 0),
    y: Number(bounds?.y ?? 0),
    width: Number(bounds?.width ?? 0),
    height: Number(bounds?.height ?? 0),
    visible: Boolean(bounds?.visible),
    viewportWidth:
      typeof bounds?.viewportWidth === "number" && Number.isFinite(bounds.viewportWidth)
        ? bounds.viewportWidth
        : win.innerWidth,
    viewportHeight:
      typeof bounds?.viewportHeight === "number" && Number.isFinite(bounds.viewportHeight)
        ? bounds.viewportHeight
        : win.innerHeight,
  });

  const dispatchSidebarBrowserEvent = (payload: unknown) => {
    if (!payload || typeof payload !== "object") return;
    const ev = payload as Record<string, unknown>;
    if (typeof ev.tabId !== "string") return;
    try {
      win.dispatchEvent(new win.CustomEvent("codexhost:sidebar-browser-state", { detail: ev }));
    } catch {}
    for (const listener of [...sidebarListeners]) {
      try {
        listener(ev);
      } catch {}
    }
  };

  win.__codexhostDispatchSidebarBrowserEvent = dispatchSidebarBrowserEvent;
  win.__codexhostShell = Object.freeze({
    pickDirectory,
    sidebarBrowser: Object.freeze({
      version:
        typeof options.sidebarBrowserVersion === "number" &&
        Number.isFinite(options.sidebarBrowserVersion)
          ? options.sidebarBrowserVersion
          : 1,
      ensure: async (tabId: string, bounds: Record<string, unknown>, url?: string | null) => {
        await invoke("sidebar_browser_ensure", {
          tabId: String(tabId ?? ""),
          bounds: normalizeBounds(bounds),
          url: typeof url === "string" && url.length > 0 ? url : null,
        });
      },
      navigate: async (tabId: string, url: string) => {
        await invoke("sidebar_browser_navigate", {
          tabId: String(tabId ?? ""),
          url: String(url ?? ""),
        });
      },
      setAnnotate: (tabId: string, enabled: boolean) =>
        invoke("sidebar_browser_set_annotate", {
          tabId: String(tabId ?? ""),
          enabled: Boolean(enabled),
        }),
      setBounds: async (tabId: string, bounds: Record<string, unknown>) => {
        await invoke("sidebar_browser_set_bounds", {
          tabId: String(tabId ?? ""),
          bounds: normalizeBounds(bounds),
        });
      },
      navAction: async (tabId: string, action: string) => {
        await invoke("sidebar_browser_nav_action", {
          tabId: String(tabId ?? ""),
          action: String(action ?? ""),
        });
      },
      close: async (tabId: string) => {
        await invoke("sidebar_browser_close", { tabId: String(tabId ?? "") });
      },
      subscribe: (listener: (payload: Record<string, unknown>) => void) => {
        if (typeof listener !== "function") return () => {};
        sidebarListeners.add(listener);
        return () => {
          sidebarListeners.delete(listener);
        };
      },
      cookieImport: Object.freeze({
        listSources: () => invoke("sidebar_browser_import_list_sources"),
        listSites: (browserId: string, profileId: string) =>
          invoke("sidebar_browser_import_list_sites", {
            browserId: String(browserId ?? ""),
            profileId: String(profileId ?? ""),
          }),
        importSites: (browserId: string, profileId: string, sites: readonly string[]) =>
          invoke("sidebar_browser_import_run", {
            browserId: String(browserId ?? ""),
            profileId: String(profileId ?? ""),
            sites: Array.isArray(sites) ? sites.map((s) => String(s ?? "")) : [],
          }),
        cancel: () => invoke("sidebar_browser_import_cancel"),
        listImported: () => invoke("sidebar_browser_import_manage", { action: "list" }),
        removeImportedSite: (site: string) =>
          invoke("sidebar_browser_import_manage", {
            action: "remove",
            site: String(site ?? ""),
          }),
        findOffer: (url: string) =>
          invoke("sidebar_browser_import_find_offer", { url: String(url ?? "") }),
      }),
    }),
  });
}
