import { app } from "electron";

import { ShellApplication } from "./core/app.js";
import type {
  ExtensionWindowManagerFactory,
  NativeCapabilities,
  NativeCapabilitiesFactory,
  ShellRuntimeOptions,
} from "./core/types.js";
import { createExtensionWindowManager } from "./extension-window.js";
import { createNativeCapabilities, type ShellMenuActions } from "./native/index.js";

export type {
  ExtensionWindowManagerFactory,
  NativeCapabilities,
  NativeCapabilitiesFactory,
  ShellRuntimeOptions,
};

function createDefaultNativeCapabilities(): NativeCapabilitiesFactory {
  return (host, windows) => {
    const menuActions: Partial<ShellMenuActions> = {};
    if (host.returnHome) {
      menuActions.returnHome = () => host.returnHome!();
    }
    if (host.openWebBrowser) {
      menuActions.openWebBrowser = () => host.openWebBrowser!();
    }
    if (host.openOfficialDesktop) {
      menuActions.openOfficialDesktop = () => host.openOfficialDesktop!();
    }
    const bundle = createNativeCapabilities(host, {
      getMainWindow: windows.getMainWindow,
      getWindowById: windows.getWindowById,
      menuActions,
      ...(host.onNotificationSettingsChanged
        ? {
            onNotificationSettingsChanged: (record) => {
              host.onNotificationSettingsChanged!(record);
            },
          }
        : {}),
    });
    return {
      sidebar: bundle.sidebar,
      cookieImport: bundle.cookieImport,
      downloads: bundle.downloads,
      notifications: bundle.notifications,
      trayAndMenu: bundle.trayMenu,
      occlusion: bundle.occlusion,
      allowSetForegroundAny: bundle.allowSetForegroundAny,
      listSystemFonts: bundle.listSystemFonts,
      pickDirectory: bundle.pickDirectory,
      dispose: bundle.dispose,
      supportsSidebarBrowser: true,
      supportsNativeDownloads: true,
      sidebarBrowserVersion: 1,
    };
  };
}

/**
 * Entry point for starting the CodexHost Electron desktop thin shell.
 * Wires Track B (native integrations) and Track D (extension floating windows)
 * by default, while allowing tests to inject overrides via `options`.
 */
export async function startDesktopShell(
  options: ShellRuntimeOptions = {},
): Promise<ShellApplication> {
  const application = new ShellApplication({
    ...options,
    nativeCapabilities: options.nativeCapabilities ?? createDefaultNativeCapabilities(),
    extensionWindowManager:
      options.extensionWindowManager ??
      ((host) =>
        createExtensionWindowManager({
          dataDir: host.dataDir,
          getLocale: () => app.getLocale?.() || "en",
        })),
  });
  await application.start();
  return application;
}

if (
  typeof process !== "undefined" &&
  typeof process.versions?.electron === "string" &&
  !process.env.VITEST &&
  !(globalThis as { __codexhostBootstrapped?: boolean }).__codexhostBootstrapped
) {
  startDesktopShell().catch((error) => {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`CodexHost desktop shell failed to start: ${message}`);
    process.exit(1);
  });
}
