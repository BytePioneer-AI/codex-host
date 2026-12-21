/** Web-owned files share the Host data root without sharing its writable store. */
import { homedir } from "node:os";
import { join, resolve } from "node:path";

/** Explicit Web --data remains independent; this is only the default. */
export function defaultWebDataDirectory(hostDataDirectory?: string): string {
  return join(resolve(hostDataDirectory ?? join(homedir(), ".codexhost")), "web");
}

/**
 * Bundled Harness plugins root forwarded to the shared Host via `--plugins`.
 * Only explicit CLI flags override the distribution root; user plugins stay
 * governed by `CODEXHOST_PLUGIN_DIRECTORY` or `<host-data>/plugins` inside Host Runtime.
 */
export function resolveWebBundledPluginSource(
  options: { "ch-plugins"?: string; adapters?: string },
  defaultRoot: string,
): string {
  return resolve(options["ch-plugins"] ?? options.adapters ?? defaultRoot);
}
