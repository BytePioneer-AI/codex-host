import { existsSync, cpSync, mkdirSync } from "node:fs";
import { cp, mkdir } from "node:fs/promises";
import path from "node:path";

import { HARNESS_PLUGIN_SHARED_DIRECTORY } from "@codexhost/harness-plugin-files";

export const PREINSTALLED_PLUGIN_ROOT = path.resolve(import.meta.dirname, "../dist/plugins");

/** Copy one preinstalled plugin bundle together with any sibling `_shared/` ESM chunks. */
export async function copyPreinstalledPlugin(
  id: string,
  destinationRoot: string,
  sourceRoot: string = PREINSTALLED_PLUGIN_ROOT,
): Promise<void> {
  await mkdir(destinationRoot, { recursive: true });
  await cp(path.join(sourceRoot, id), path.join(destinationRoot, id), { recursive: true });
  const sharedSource = path.join(sourceRoot, HARNESS_PLUGIN_SHARED_DIRECTORY);
  const sharedDestination = path.join(destinationRoot, HARNESS_PLUGIN_SHARED_DIRECTORY);
  if (existsSync(sharedSource) && !existsSync(sharedDestination)) {
    await cp(sharedSource, sharedDestination, { recursive: true });
  }
}

/** Synchronous variant for fixtures constructed outside async setup. */
export function copyPreinstalledPluginSync(
  id: string,
  destinationRoot: string,
  sourceRoot: string = PREINSTALLED_PLUGIN_ROOT,
): void {
  mkdirSync(destinationRoot, { recursive: true });
  cpSync(path.join(sourceRoot, id), path.join(destinationRoot, id), { recursive: true });
  const sharedSource = path.join(sourceRoot, HARNESS_PLUGIN_SHARED_DIRECTORY);
  const sharedDestination = path.join(destinationRoot, HARNESS_PLUGIN_SHARED_DIRECTORY);
  if (existsSync(sharedSource) && !existsSync(sharedDestination)) {
    cpSync(sharedSource, sharedDestination, { recursive: true });
  }
}
