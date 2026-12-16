/**
 * Web shell library entry. The shell's product is {@link AppWebEntry} —
 * apps/web's Vite entry runs it against #root. The boot page and fiber-state
 * projection remain internal; the static module table and its platform words
 * form the package's build-time contract.
 * @module @deepseek-ai/dsh-client-web
 */

import { installBrowserPolyfills } from "./browser-polyfills.ts";

installBrowserPolyfills();

export { installBrowserPolyfills } from "./browser-polyfills.ts";
export {
  AppWebEntry,
  type BootSeams,
  type BuiltinLazyPlugin,
  type BuiltinPluginRoster,
  type BuiltinStaticPlugin,
} from "./boot.ts";
export type { PwaInstall } from "./pwa-install.ts";
export { getStaticModules, loadStaticModules } from "./seed.ts";
export { PLATFORM_MODULES, PRELOADED_CLIENT_EXTERNALS, type PlatformModule } from "./platform.ts";
export { applyIndexInjections } from "./apply-injections.ts";
