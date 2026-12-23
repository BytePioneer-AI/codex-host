import { lstat, open, stat } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { parseDocument } from "yaml";

import type { SkillRoot } from "./directories.js";
import { io, missing, within } from "./scan.js";

const OMP_CONFIG_MAX_BYTES = 256 * 1024;
const OMP_PLUGIN_SOURCE = "OMP Plugin";
const OMP_SOURCE = "OMP";

interface DiscoveredRoots {
  sources: Map<string, SkillRoot[]>;
  roots: SkillRoot[];
  warnings: string[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringList(value: unknown): string[] {
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed ? [trimmed] : [];
  }
  if (!Array.isArray(value)) return [];
  const items: string[] = [];
  for (const entry of value) {
    if (typeof entry !== "string") continue;
    const trimmed = entry.trim();
    if (trimmed) items.push(trimmed);
  }
  return items;
}

export function expandHome(input: string, home: string): string {
  if (input === "~") return home;
  if (input.startsWith("~/") || input.startsWith("~\\")) return join(home, input.slice(2));
  return input;
}

async function readBoundedText(filePath: string): Promise<string | null> {
  try {
    const preStat = await io(() => stat(filePath));
    if (!preStat.isFile()) {
      throw new Error(`${filePath}: Expected a regular file`);
    }
    if (preStat.size > OMP_CONFIG_MAX_BYTES) {
      throw new Error(`${filePath}: File exceeds ${OMP_CONFIG_MAX_BYTES} byte limit`);
    }
    return await io(async () => {
      const file = await open(filePath, "r");
      try {
        const info = await file.stat();
        if (!info.isFile()) {
          throw new Error(`${filePath}: Expected a regular file`);
        }
        if (info.size > OMP_CONFIG_MAX_BYTES) {
          throw new Error(`${filePath}: File exceeds ${OMP_CONFIG_MAX_BYTES} byte limit`);
        }
        const buffer = Buffer.alloc(info.size);
        let offset = 0;
        while (offset < info.size) {
          const { bytesRead } = await file.read(buffer, offset, info.size - offset, offset);
          if (bytesRead === 0) break;
          offset += bytesRead;
        }
        return buffer.subarray(0, offset).toString("utf8");
      } finally {
        await file.close();
      }
    });
  } catch (error) {
    if (missing(error)) return null;
    throw error;
  }
}

async function readJsonFile(filePath: string): Promise<Record<string, unknown> | null> {
  const raw = await readBoundedText(filePath);
  if (raw === null) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`${filePath}: Invalid JSON`);
  }
  if (!isRecord(parsed)) throw new Error(`${filePath}: Expected a JSON object`);
  return parsed;
}

async function readYamlFile(filePath: string): Promise<Record<string, unknown> | null> {
  const raw = await readBoundedText(filePath);
  if (raw === null) return null;
  const document = parseDocument(raw);
  if (document.errors.length > 0) {
    throw new Error(`${filePath}: Invalid YAML`);
  }
  try {
    const parsed: unknown = document.toJS({ maxAliasCount: 100 });
    return isRecord(parsed) ? parsed : null;
  } catch {
    throw new Error(`${filePath}: Invalid YAML`);
  }
}

async function isDirectory(targetPath: string): Promise<boolean> {
  try {
    return (await io(() => stat(targetPath))).isDirectory();
  } catch (error) {
    if (missing(error)) return false;
    throw error;
  }
}

async function isSymlink(targetPath: string): Promise<boolean> {
  try {
    return (await io(() => lstat(targetPath))).isSymbolicLink();
  } catch (error) {
    if (missing(error)) return false;
    throw error;
  }
}

async function isRegularFile(targetPath: string): Promise<boolean> {
  try {
    return (await io(() => stat(targetPath))).isFile();
  } catch (error) {
    if (missing(error)) return false;
    throw error;
  }
}

async function readMarketplaceRootSkills(
  pluginRoot: string,
  pluginName: string,
): Promise<{ matched: true; skills: string[] } | null> {
  const candidates = [
    join(pluginRoot, "marketplace.json"),
    join(pluginRoot, ".omp-plugin", "marketplace.json"),
    join(pluginRoot, ".claude-plugin", "marketplace.json"),
  ];
  for (const catalogPath of candidates) {
    const catalog = await readJsonFile(catalogPath);
    if (!catalog) continue;
    if (!Array.isArray(catalog.plugins)) throw new Error(`${catalogPath}: Missing plugins list`);
    const entry = catalog.plugins.find(
      (candidate) =>
        isRecord(candidate) && candidate.name === pluginName && candidate.source === "./",
    );
    if (!isRecord(entry)) continue;
    return { matched: true, skills: stringList(entry.skills) };
  }
  return null;
}

async function resolvePluginSkillRoots(
  pluginDir: string,
  scope: "global" | "project",
  warnings: string[],
  pluginName?: string,
): Promise<SkillRoot[]> {
  const rootPath = resolve(pluginDir);
  const [ompManifest, claudeManifest, marketplaceRoot] = await Promise.all([
    readJsonFile(join(rootPath, ".omp-plugin", "plugin.json")),
    readJsonFile(join(rootPath, ".claude-plugin", "plugin.json")),
    pluginName ? readMarketplaceRootSkills(rootPath, pluginName) : Promise.resolve(null),
  ]);

  const declared = [
    ...stringList(ompManifest?.skills),
    ...stringList(claudeManifest?.skills),
    ...(marketplaceRoot?.skills ?? []),
  ];

  const plugin = { source: OMP_PLUGIN_SOURCE, scope, pluginRoot: rootPath };
  const fallback = join(rootPath, "skills");
  if (declared.length === 0) {
    if (!(await isDirectory(fallback)) && (await isRegularFile(join(rootPath, "SKILL.md")))) {
      return [{ path: rootPath, ...plugin, includeRootSkill: true }];
    }
    return [{ path: fallback, ...plugin }];
  }

  const roots: SkillRoot[] = [];
  if (!marketplaceRoot) {
    roots.push({ path: fallback, ...plugin });
  }
  for (const entryPath of declared) {
    const resolved = resolve(rootPath, entryPath);
    if (!within(resolved, rootPath)) {
      warnings.push(`${rootPath}: Ignoring skills path outside plugin root: ${entryPath}`);
      continue;
    }
    roots.push({ path: resolved, ...plugin, includeRootSkill: true });
  }
  return roots;
}

type ReadPlugin = (id: string, read: () => Promise<SkillRoot[]>) => Promise<SkillRoot[]>;

async function readMarketplaceRegistryRoots(
  registryPath: string,
  readPlugin: ReadPlugin,
  disabled: ReadonlySet<string>,
  home: string,
  scope: "global" | "project",
  warnings: string[],
): Promise<SkillRoot[]> {
  const registry = await readJsonFile(registryPath);
  if (!registry) return [];
  if (!isRecord(registry.plugins)) {
    throw new Error(`${registryPath}: Missing plugins map`);
  }

  const tasks: Promise<SkillRoot[]>[] = [];
  for (const [pluginId, entries] of Object.entries(registry.plugins)) {
    if (!Array.isArray(entries) || entries.length === 0) continue;
    const atIndex = pluginId.lastIndexOf("@");
    const pluginName = atIndex > 0 ? pluginId.slice(0, atIndex) : pluginId;
    if (disabled.has(pluginId) || disabled.has(pluginName)) continue;
    for (const entry of entries) {
      if (!isRecord(entry) || entry.enabled === false) continue;
      const rawPath = typeof entry.installPath === "string" ? entry.installPath.trim() : "";
      const installPath = rawPath ? expandHome(rawPath, home) : "";
      if (!installPath || !isAbsolute(installPath)) continue;
      tasks.push(
        readPlugin(JSON.stringify([pluginId, installPath]), () =>
          resolvePluginSkillRoots(installPath, scope, warnings, pluginName),
        ),
      );
    }
  }
  return (await Promise.all(tasks)).flat();
}

async function readNodeModulesPluginRoots(
  pluginsRoot: string,
  readPlugin: ReadPlugin,
  scope: "global" | "project",
  disabledNames: ReadonlySet<string>,
  warnings: string[],
): Promise<SkillRoot[]> {
  const nodeModulesDir = join(pluginsRoot, "node_modules");
  if (!(await isDirectory(nodeModulesDir))) return [];

  const [pkgJson, lockJson] = await Promise.all([
    readJsonFile(join(pluginsRoot, "package.json")),
    readJsonFile(join(pluginsRoot, "omp-plugins.lock.json")),
  ]);

  const depNames = new Set(
    isRecord(pkgJson?.dependencies) ? Object.keys(pkgJson.dependencies) : [],
  );
  if (lockJson && !isRecord(lockJson.plugins))
    throw new Error(`${pluginsRoot}/omp-plugins.lock.json: Missing plugins map`);
  const lockPlugins = isRecord(lockJson?.plugins) ? lockJson.plugins : {};
  const candidateNames = new Set<string>([...depNames, ...Object.keys(lockPlugins)]);
  const hasPackageManifest = pkgJson !== null;

  const tasks: Promise<SkillRoot[]>[] = [];
  for (const name of candidateNames) {
    if (disabledNames.has(name)) continue;
    const state = lockPlugins[name];
    if (isRecord(state) && state.enabled === false) continue;

    const pluginDir = resolve(nodeModulesDir, name);
    if (!within(pluginDir, nodeModulesDir) || pluginDir === nodeModulesDir) continue;

    tasks.push(
      readPlugin(name, async () => {
        if (hasPackageManifest && !depNames.has(name) && !(await isSymlink(pluginDir))) {
          return [];
        }
        const pluginPkg = await readJsonFile(join(pluginDir, "package.json"));
        const hasOmpManifest = isRecord(pluginPkg?.omp) || isRecord(pluginPkg?.pi);
        if (!hasOmpManifest) {
          const hasPluginManifest =
            (await isRegularFile(join(pluginDir, "plugin.json"))) ||
            (await isRegularFile(join(pluginDir, ".omp-plugin", "plugin.json"))) ||
            (await isRegularFile(join(pluginDir, ".claude-plugin", "plugin.json")));
          if (!hasPluginManifest) return [];
        }
        return resolvePluginSkillRoots(pluginDir, scope, warnings);
      }),
    );
  }
  return (await Promise.all(tasks)).flat();
}

async function readOmpConfigRoots(
  configDir: string,
  baseDir: string,
  home: string,
  scope: "global" | "project",
): Promise<SkillRoot[]> {
  const config =
    (await readYamlFile(join(configDir, "config.yml"))) ??
    (await readJsonFile(join(configDir, "settings.json")));
  if (!config) return [];

  const roots: SkillRoot[] = [];
  const skillsConfig = isRecord(config.skills) ? config.skills : null;
  for (const rawDir of stringList(skillsConfig?.customDirectories)) {
    const resolved = resolve(baseDir, expandHome(rawDir, home));
    roots.push({ path: resolved, source: OMP_SOURCE, scope });
  }

  const extensionDirs = stringList(config.extensions).map((rawDir) =>
    resolve(baseDir, expandHome(rawDir, home)),
  );
  const directoryFlags = await Promise.all(extensionDirs.map((dir) => isDirectory(dir)));
  for (let i = 0; i < extensionDirs.length; i++) {
    if (!directoryFlags[i]) continue;
    roots.push({
      path: join(extensionDirs[i]!, "skills"),
      pluginRoot: extensionDirs[i]!,
      source: OMP_PLUGIN_SOURCE,
      scope,
    });
  }
  return roots;
}

async function readProjectDisabledPlugins(ompDir: string): Promise<Set<string>> {
  const overrides = await readJsonFile(join(ompDir, "plugin-overrides.json"));
  if (
    overrides?.disabled !== undefined &&
    !Array.isArray(overrides.disabled) &&
    typeof overrides.disabled !== "string"
  ) {
    throw new Error(`${ompDir}/plugin-overrides.json: Invalid disabled list`);
  }
  return new Set(stringList(overrides?.disabled));
}

export function dedupeSkillRoots(roots: readonly SkillRoot[]): SkillRoot[] {
  const byPath = new Map<string, SkillRoot>();
  for (const root of roots) {
    const existing = byPath.get(root.path);
    if (!existing) {
      byPath.set(root.path, root);
    } else if (root.includeRootSkill && !existing.includeRootSkill) {
      byPath.set(root.path, { ...existing, includeRootSkill: true });
    }
  }
  return [...byPath.values()];
}

export async function ompRoots(
  home: string,
  agentDir: string,
  pluginsDir: string,
  previous: ReadonlyMap<string, SkillRoot[]>,
  ancestors?: readonly string[],
): Promise<DiscoveredRoots> {
  const sources = new Map<string, SkillRoot[]>();
  const warnings = new Set<string>();
  // A failed input cannot confirm removal or enable a previously disabled plugin.
  async function discover(key: string, read: (readPlugin: ReadPlugin) => Promise<SkillRoot[]>) {
    const readPlugin: ReadPlugin = async (id, load) => {
      try {
        return (await load()).map((root) => ({ ...root, pluginId: id }));
      } catch (error) {
        warnings.add(String(error));
        return previous.get(key)?.filter((root) => root.pluginId === id) ?? [];
      }
    };
    let roots: SkillRoot[];
    try {
      roots = await read(readPlugin);
    } catch (error) {
      warnings.add(String(error));
      roots = previous.get(key) ?? [];
    }
    sources.set(key, roots);
    return roots;
  }

  const scope = ancestors ? "project" : "global";
  const groups = await Promise.all(
    (ancestors ?? [undefined]).map(async (ancestor) => {
      const config = ancestor ? join(ancestor, ".omp") : agentDir;
      const plugins = ancestor ? join(config, "plugins") : pluginsDir;
      const disabled = ancestor ? readProjectDisabledPlugins(config) : new Set<string>();
      const registry = join(plugins, "installed_plugins.json");
      const messages: string[] = [];
      const roots = await Promise.all([
        discover(registry, async (readPlugin) =>
          readMarketplaceRegistryRoots(registry, readPlugin, await disabled, home, scope, messages),
        ),
        discover(plugins, async (readPlugin) =>
          readNodeModulesPluginRoots(plugins, readPlugin, scope, await disabled, messages),
        ),
        discover(join(config, "config.yml"), () =>
          readOmpConfigRoots(config, ancestor ?? home, home, scope),
        ),
      ]);
      for (const message of messages) warnings.add(message);
      return roots.flat();
    }),
  );
  return { roots: groups.flat(), warnings: [...warnings], sources };
}
