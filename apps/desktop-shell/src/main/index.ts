import { ShellApplication } from "./core/app.js";
import type {
  ExtensionWindowManagerFactory,
  NativeCapabilities,
  NativeCapabilitiesFactory,
  ShellRuntimeOptions,
} from "./core/types.js";

export type {
  ExtensionWindowManagerFactory,
  NativeCapabilities,
  NativeCapabilitiesFactory,
  ShellRuntimeOptions,
};

/**
 * Entry point for starting the CodexHost Electron desktop thin shell.
 * Track B (native integrations) and Track D (extension floating windows) wire into the shell
 * by passing `nativeCapabilities` and `extensionWindowManager` in `options`.
 */
export async function startDesktopShell(
  options: ShellRuntimeOptions = {},
): Promise<ShellApplication> {
  const application = new ShellApplication(options);
  await application.start();
  return application;
}

if (typeof require !== "undefined" && require.main === module) {
  startDesktopShell().catch((error) => {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`CodexHost desktop shell failed to start: ${message}`);
    process.exit(1);
  });
}
