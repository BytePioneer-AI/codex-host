import { ShellApplication } from "./core/app.js";
import type {
  ExtensionWindowManagerFactory,
  NativeCapabilities,
  NativeCapabilitiesFactory,
  ShellRuntimeOptions,
} from "./core/types.js";
import { createExtensionWindowManager } from "./extension-window.js";
import { createNativeCapabilities } from "./native/index.js";

export type {
  ExtensionWindowManagerFactory,
  NativeCapabilities,
  NativeCapabilitiesFactory,
  ShellRuntimeOptions,
};

function createDefaultNativeCapabilities(): NativeCapabilitiesFactory {
  return (host, windows) => {
    const bundle = createNativeCapabilities(host, {
      getMainWindow: windows.getMainWindow,
      getWindowById: windows.getWindowById,
    });
    return {
      sidebar: bundle.sidebar,
      downloads: bundle.downloads,
      notifications: bundle.notifications,
      trayAndMenu: bundle.trayMenu,
      occlusion: bundle.occlusion,
      listSystemFonts: bundle.listSystemFonts,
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
      options.extensionWindowManager ?? (() => createExtensionWindowManager()),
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
