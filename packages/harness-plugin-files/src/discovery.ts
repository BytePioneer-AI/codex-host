import { lstat, readdir, realpath } from "node:fs/promises";
import path from "node:path";

import {
  GENERIC_ACP_FACTORY_ID,
  HARNESS_PLUGIN_LIMIT,
  HARNESS_PLUGIN_MANIFEST_MAX_BYTES,
  customAcpAgentConfigSchema,
  customAcpInstanceConfigSchema,
  featuredAcpRegistryAgentByHarnessId,
  harnessPluginManifestSchema,
  type CustomAcpAgentConfig,
  type HarnessPluginManifest,
  type JsonObject,
} from "@codexhost/shared-contracts";

import { pluginResourcePath, readPluginConfiguration, readPluginFile } from "./plugin-files.js";

/** Reserved directory for esbuild-generated shared chunks of preinstalled plugins. */
export const HARNESS_PLUGIN_SHARED_DIRECTORY = "_shared";

const SHARED_CHUNK_FILE_NAME = /^[A-Za-z0-9._-]+\.mjs$/u;

export interface InstalledHarnessPlugin {
  /** Resolved plugin directory. */
  root: string;
  /** Resolved parent plugin root that owns this installation. */
  sourceRoot?: string;
  manifest: HarnessPluginManifest;
  /** Listed in its root's `enabled.json`, or explicitly enabled in `acp-agents.json`. */
  enabled: boolean;
  /** Validated instance configuration for factory-expanded plugins. */
  instanceConfig?: JsonObject;
}

export type HarnessPluginDiscoveryDiagnosticCode =
  | "invalidRoot"
  | "invalidConfiguration"
  | "invalidManifest"
  | "duplicateCustomAcpId"
  | "customAcpLimitExceeded";

export interface HarnessPluginDiscovery {
  plugins: InstalledHarnessPlugin[];
  /** IDs enabled by any root, including ones whose plugin is missing. */
  enabledIds: Set<string>;
}

export interface DiscoverHarnessPluginsOptions {
  /** Roots allowed to hold a reserved `_shared/` chunk directory (e.g. preinstalled plugins). */
  sharedChunkRoots?: readonly string[];
  /** Declarative custom ACP agents to expand via an authorized `generic-acp` factory plugin. */
  customAcpAgents?: readonly CustomAcpAgentConfig[];
  /** Reserved Harness IDs that custom ACP instances must not collide with. */
  reservedIds?: ReadonlySet<string>;
}

export type SharedChunkDirectoryStatus = "absent" | "plugin" | "valid" | "symlink" | "invalid";

function missingFile(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

/**
 * Inspect `<root>/_shared` without importing code. Distinguishes symlinks or path escapes
 * (`"symlink"`) from regular plugin directories that happen to be named `_shared` (`"plugin"`),
 * valid shared chunk directories (`"valid"`), and malformed non-symlink directories (`"invalid"`).
 */
export async function inspectSharedChunkDirectory(
  root: string,
  options: { allowEmpty?: boolean } = {},
): Promise<SharedChunkDirectoryStatus> {
  const sharedPath = path.join(root, HARNESS_PLUGIN_SHARED_DIRECTORY);
  let metadata;
  try {
    metadata = await lstat(sharedPath);
  } catch (error) {
    return missingFile(error) ? "absent" : "invalid";
  }
  if (metadata.isSymbolicLink()) return "symlink";
  if (!metadata.isDirectory()) return "invalid";
  let resolvedRoot: string;
  let resolvedShared: string;
  try {
    [resolvedRoot, resolvedShared] = await Promise.all([realpath(root), realpath(sharedPath)]);
  } catch {
    return "invalid";
  }
  if (resolvedShared !== path.join(resolvedRoot, HARNESS_PLUGIN_SHARED_DIRECTORY)) {
    return "symlink";
  }
  try {
    await lstat(path.join(sharedPath, "manifest.json"));
    return "plugin";
  } catch (error) {
    if (!missingFile(error)) return "invalid";
  }
  let entries;
  try {
    entries = await readdir(sharedPath, { withFileTypes: true });
  } catch {
    return "invalid";
  }
  let hasInvalidEntry = false;
  for (const entry of entries) {
    if (entry.isSymbolicLink()) return "symlink";
    if (!entry.isFile() || !SHARED_CHUNK_FILE_NAME.test(entry.name)) {
      hasInvalidEntry = true;
      continue;
    }
    try {
      const resolvedEntry = await realpath(path.join(sharedPath, entry.name));
      if (resolvedEntry !== path.join(resolvedShared, entry.name)) return "symlink";
    } catch {
      return "invalid";
    }
  }
  if (hasInvalidEntry) return "invalid";
  if (!options.allowEmpty && entries.length === 0) return "invalid";
  return "valid";
}

function buildCustomAcpInstanceConfig(entry: CustomAcpAgentConfig): JsonObject {
  const parsed = customAcpInstanceConfigSchema.parse({
    id: entry.id,
    name: entry.name,
    command: entry.command,
    args: entry.args,
    ...(entry.env !== undefined ? { env: entry.env } : {}),
    ...(entry.authMethodId !== undefined ? { authMethodId: entry.authMethodId } : {}),
    ...(entry.mcpServers !== undefined ? { mcpServers: entry.mcpServers } : {}),
  });
  return {
    id: parsed.id,
    name: parsed.name,
    command: parsed.command,
    args: [...parsed.args],
    ...(parsed.env !== undefined ? { env: { ...parsed.env } } : {}),
    ...(parsed.authMethodId !== undefined ? { authMethodId: parsed.authMethodId } : {}),
    ...(parsed.mcpServers !== undefined
      ? {
          mcpServers: parsed.mcpServers.map((server) =>
            "url" in server
              ? {
                  type: server.type,
                  name: server.name,
                  url: server.url,
                  ...(server.headers !== undefined ? { headers: { ...server.headers } } : {}),
                }
              : {
                  ...(server.type !== undefined ? { type: server.type } : {}),
                  name: server.name,
                  command: server.command,
                  ...(server.args !== undefined ? { args: [...server.args] } : {}),
                  ...(server.env !== undefined ? { env: { ...server.env } } : {}),
                },
          ),
        }
      : {}),
  };
}

/**
 * Reads installed plugin manifests without importing any plugin code. A root
 * without `enabled.json` contributes nothing unless the owning server supplies explicit enablement.
 */
export async function discoverHarnessPlugins(
  configuredRoots: readonly string[],
  diagnose: (code: HarnessPluginDiscoveryDiagnosticCode) => void = () => undefined,
  explicitlyEnabledIds?: ReadonlySet<string>,
  options?: DiscoverHarnessPluginsOptions,
): Promise<HarnessPluginDiscovery> {
  const plugins: InstalledHarnessPlugin[] = [];
  const enabledIds = new Set<string>();
  const roots = new Set<string>();
  const entityIds = new Set<string>();
  const nonFactoryEntityIds = new Set<string>();
  const genericAcpFactories: InstalledHarnessPlugin[] = [];
  let allowedSharedRoots: Set<string> | undefined;
  if (options?.sharedChunkRoots !== undefined) {
    allowedSharedRoots = new Set<string>();
    for (const candidate of options.sharedChunkRoots) {
      if (!path.isAbsolute(candidate)) continue;
      try {
        allowedSharedRoots.add(await realpath(candidate));
      } catch {
        /* Non-existent preinstalled root cannot contribute shared chunks. */
      }
    }
  }
  for (const configuredRoot of configuredRoots) {
    if (!path.isAbsolute(configuredRoot)) {
      diagnose("invalidRoot");
      continue;
    }
    let root: string;
    try {
      root = await realpath(configuredRoot);
      if (roots.has(root)) continue;
      roots.add(root);
    } catch (error) {
      if (!missingFile(error)) diagnose("invalidRoot");
      continue;
    }
    let enabled: Set<string>;
    try {
      enabled = new Set(explicitlyEnabledIds ?? (await readPluginConfiguration(root)).enabled);
    } catch (error) {
      if (!missingFile(error)) diagnose("invalidConfiguration");
      continue;
    }
    for (const id of enabled) enabledIds.add(id);
    const isSharedRoot = allowedSharedRoots !== undefined && allowedSharedRoots.has(root);
    let skipSharedDirectory = false;
    if (isSharedRoot) {
      const sharedStatus = await inspectSharedChunkDirectory(root, { allowEmpty: true });
      // Refuse the whole shared root if `_shared` (or any entry inside it) is a symlink/escape or
      // malformed, so sibling plugins cannot follow relative `../_shared/...` imports outside the root.
      if (sharedStatus !== "absent" && sharedStatus !== "valid") {
        diagnose("invalidRoot");
        continue;
      }
      skipSharedDirectory = sharedStatus === "valid";
    }
    try {
      const directories = (await readdir(root, { withFileTypes: true }))
        .filter(
          (entry) =>
            (entry.isDirectory() &&
              !entry.isSymbolicLink() &&
              !(skipSharedDirectory && entry.name === HARNESS_PLUGIN_SHARED_DIRECTORY)) ||
            entry.isSymbolicLink(),
        )
        .sort((a, b) => a.name.localeCompare(b.name));
      if (directories.length > HARNESS_PLUGIN_LIMIT) {
        diagnose("invalidRoot");
        continue;
      }
      for (const directory of directories) {
        try {
          const file = await pluginResourcePath(root, `${directory.name}/manifest.json`);
          const pluginRoot = await realpath(path.join(root, directory.name));
          // A manifest symlink into another plugin is not the owning plugin's manifest.
          await pluginResourcePath(pluginRoot, "manifest.json");
          const manifest = harnessPluginManifestSchema.parse(
            JSON.parse(
              (await readPluginFile(file, HARNESS_PLUGIN_MANIFEST_MAX_BYTES)).toString("utf8"),
            ),
          );
          const candidate: InstalledHarnessPlugin = {
            root: pluginRoot,
            sourceRoot: root,
            manifest,
            enabled: enabled.has(manifest.id),
          };
          entityIds.add(manifest.id);
          if (manifest.factory === GENERIC_ACP_FACTORY_ID) {
            genericAcpFactories.push(candidate);
          } else {
            nonFactoryEntityIds.add(manifest.id);
            plugins.push(candidate);
          }
        } catch {
          diagnose("invalidManifest");
        }
      }
    } catch {
      diagnose("invalidRoot");
    }
  }

  for (const factory of genericAcpFactories) {
    if (!nonFactoryEntityIds.has(factory.manifest.id)) {
      enabledIds.delete(factory.manifest.id);
    }
  }

  if (genericAcpFactories.length > 1) {
    diagnose("duplicateCustomAcpId");
  } else if (
    genericAcpFactories.length === 1 &&
    genericAcpFactories[0]?.enabled &&
    options?.customAcpAgents &&
    options.customAcpAgents.length > 0
  ) {
    const factory = genericAcpFactories[0];
    const { factory: _factory, ...factoryManifestBase } = factory.manifest;
    const expandedIds = new Set<string>();
    for (const rawEntry of options.customAcpAgents) {
      const parsedEntry = customAcpAgentConfigSchema.safeParse(rawEntry);
      if (!parsedEntry.success) {
        diagnose("invalidConfiguration");
        continue;
      }
      const entry = parsedEntry.data;
      if (
        entityIds.has(entry.id) ||
        options.reservedIds?.has(entry.id) ||
        expandedIds.has(entry.id)
      ) {
        diagnose("duplicateCustomAcpId");
        continue;
      }
      if (plugins.length >= HARNESS_PLUGIN_LIMIT) {
        diagnose("customAcpLimitExceeded");
        continue;
      }
      const instanceConfig = buildCustomAcpInstanceConfig(entry);
      const featured = featuredAcpRegistryAgentByHarnessId(entry.id);
      const manifest: HarnessPluginManifest = {
        ...factoryManifestBase,
        id: entry.id,
        name: entry.name,
        ...(featured ? { iconStyle: featured.iconStyle } : {}),
      };
      plugins.push({
        root: factory.root,
        ...(factory.sourceRoot !== undefined ? { sourceRoot: factory.sourceRoot } : {}),
        manifest,
        enabled: entry.enabled,
        instanceConfig,
      });
      expandedIds.add(entry.id);
      if (entry.enabled) enabledIds.add(entry.id);
    }
  }

  return { plugins, enabledIds };
}
