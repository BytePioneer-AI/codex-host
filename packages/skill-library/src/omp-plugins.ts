import { lstat, open, stat } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { parseDocument } from "yaml";

import type { SkillRoot } from "./directories.js";
import { io, missing, within } from "./scan.js";

const OMP_CONFIG_MAX_BYTES = 256 * 1024;
const OMP_PLUGIN_SOURCE = "OMP Plugin";
const OMP_SOURCE = "OMP";

export interface DiscoveredRoots {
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

function expandHome(input: string, home: string): string {
  if (input === "~") return home;
  if (input.startsWith("~/") || input.startsWith("~\\")) return join(home, input.slice(2));
  return input;
}

async function readBoundedText(filePath: string, warnings: string[]): Promise<string | null> {
  try {
    const preStat = await io(() => stat(filePath));
    if (!preStat.isFile()) {
      warnings.push(`${filePath}: Expected a regular file`);
      return null;
    }
    if (preStat.size > OMP_CONFIG_MAX_BYTES) {
      warnings.push(`${filePath}: File exceeds ${OMP_CONFIG_MAX_BYTES} byte limit`);
      return null;
    }
    return await io(async () => {
      const file = await open(filePath, "r");
      try {
        const info = await file.stat();
        if (!info.isFile()) {
          warnings.push(`${filePath}: Expected a regular file`);
          return null;
        }
        if (info.size > OMP_CONFIG_MAX_BYTES) {
          warnings.push(`${filePath}: File exceeds ${OMP_CONFIG_MAX_BYTES} byte limit`);
          return null;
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
    warnings.push(`${filePath}: ${error instanceof Error ? error.message : String(error)}`);
    return null;
  }
}

async function readJsonFile(
  filePath: string,
  warnings: string[],
): Promise<Record<string, unknown> | null> {
  const raw = await readBoundedText(filePath, warnings);
  if (raw === null) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed)) {
      warnings.push(`${filePath}: Expected a JSON object`);
      return null;
    }
    return parsed;
  } catch {
    warnings.push(`${filePath}: Invalid JSON`);
    return null;
  }
}

async function readYamlFile(
  filePath: string,
  warnings: string[],
): Promise<Record<string, unknown> | null> {
  const raw = await readBoundedText(filePath, warnings);
  if (raw === null) return null;
  const document = parseDocument(raw);
  if (document.errors.length > 0) {
    warnings.push(`${filePath}: Invalid YAML`);
    return null;
  }
  try {
    const parsed: unknown = document.toJS({ maxAliasCount: 100 });
    return isRecord(parsed) ? parsed : null;
  } catch {
    warnings.push(`${filePath}: Invalid YAML`);
    return null;
  }
}

async function isDirectory(targetPath: string): Promise<boolean> {
  try {
    return (await io(() => stat(targetPath))).isDirectory();
  } catch {
    return false;
  }
}

async function isSymlink(targetPath: string): Promise<boolean> {
  try {
    return (await io(() => lstat(targetPath))).isSymbolicLink();
  } catch {
    return false;
  }
}

async function isRegularFile(targetPath: string): Promise<boolean> {
  try {
    return (await io(() => stat(targetPath))).isFile();
  } catch {
    return false;
  }
}

async function readMarketplaceRootSkills(
  pluginRoot: string,
  pluginName: string,
  warnings: string[],
): Promise<{ matched: true; skills: string[] } | null> {
  const candidates = [
    join(pluginRoot, "marketplace.json"),
    join(pluginRoot, ".omp-plugin", "marketplace.json"),
    join(pluginRoot, ".claude-plugin", "marketplace.json"),
  ];
  for (const catalogPath of candidates) {
    const catalog = await readJsonFile(catalogPath, warnings);
    if (!catalog || !Array.isArray(catalog.plugins)) continue;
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
    readJsonFile(join(rootPath, ".omp-plugin", "plugin.json"), warnings),
    readJsonFile(join(rootPath, ".claude-plugin", "plugin.json"), warnings),
    pluginName ? readMarketplaceRootSkills(rootPath, pluginName, warnings) : Promise.resolve(null),
  ]);

  const declared = [
    ...stringList(ompManifest?.skills),
    ...stringList(claudeManifest?.skills),
    ...(marketplaceRoot?.skills ?? []),
  ];

  const fallback = join(rootPath, "skills");
  if (declared.length === 0) {
    if (!(await isDirectory(fallback)) && (await isRegularFile(join(rootPath, "SKILL.md")))) {
      return [{ path: rootPath, source: OMP_PLUGIN_SOURCE, scope, includeRootSkill: true }];
    }
    return [{ path: fallback, source: OMP_PLUGIN_SOURCE, scope }];
  }

  const roots: SkillRoot[] = [];
  const seen = new Set<string>();
  if (!marketplaceRoot) {
    seen.add(fallback);
    roots.push({ path: fallback, source: OMP_PLUGIN_SOURCE, scope });
  }
  for (const entryPath of declared) {
    const resolved = resolve(rootPath, entryPath);
    if (!within(resolved, rootPath)) {
      warnings.push(`${rootPath}: Ignoring skills path outside plugin root: ${entryPath}`);
      continue;
    }
    if (seen.has(resolved)) continue;
    seen.add(resolved);
    roots.push({ path: resolved, source: OMP_PLUGIN_SOURCE, scope, includeRootSkill: true });
  }
  return roots;
}

async function readMarketplaceRegistryRoots(
  registryPath: string,
  home: string,
  scope: "global" | "project",
  warnings: string[],
): Promise<SkillRoot[]> {
  const registry = await readJsonFile(registryPath, warnings);
  if (!registry) return [];
  if (!isRecord(registry.plugins)) {
    warnings.push(`${registryPath}: Missing plugins map`);
    return [];
  }

  const tasks: Promise<SkillRoot[]>[] = [];
  for (const [pluginId, entries] of Object.entries(registry.plugins)) {
    if (!Array.isArray(entries) || entries.length === 0) continue;
    const atIndex = pluginId.lastIndexOf("@");
    const pluginName = atIndex > 0 ? pluginId.slice(0, atIndex) : pluginId;
    for (const entry of entries) {
      if (!isRecord(entry) || entry.enabled === false) continue;
      const rawPath = typeof entry.installPath === "string" ? entry.installPath.trim() : "";
      const installPath = rawPath ? expandHome(rawPath, home) : "";
      if (!installPath || !isAbsolute(installPath)) continue;
      tasks.push(resolvePluginSkillRoots(installPath, scope, warnings, pluginName));
    }
  }
  return (await Promise.all(tasks)).flat();
}

async function readNodeModulesPluginRoots(
  pluginsRoot: string,
  scope: "global" | "project",
  disabledNames: ReadonlySet<string>,
  warnings: string[],
): Promise<SkillRoot[]> {
  const nodeModulesDir = join(pluginsRoot, "node_modules");
  if (!(await isDirectory(nodeModulesDir))) return [];

  const [pkgJson, lockJson] = await Promise.all([
    readJsonFile(join(pluginsRoot, "package.json"), warnings),
    readJsonFile(join(pluginsRoot, "omp-plugins.lock.json"), warnings),
  ]);

  const depNames = new Set(
    isRecord(pkgJson?.dependencies) ? Object.keys(pkgJson.dependencies) : [],
  );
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
      (async () => {
        if (hasPackageManifest && !depNames.has(name) && !(await isSymlink(pluginDir))) {
          return [];
        }
        const pluginPkg = await readJsonFile(join(pluginDir, "package.json"), warnings);
        const hasOmpManifest = isRecord(pluginPkg?.omp) || isRecord(pluginPkg?.pi);
        if (!hasOmpManifest) {
          const hasPluginManifest =
            (await isRegularFile(join(pluginDir, "plugin.json"))) ||
            (await isRegularFile(join(pluginDir, ".omp-plugin", "plugin.json"))) ||
            (await isRegularFile(join(pluginDir, ".claude-plugin", "plugin.json")));
          if (!hasPluginManifest) return [];
        }
        return resolvePluginSkillRoots(pluginDir, scope, warnings);
      })(),
    );
  }
  return (await Promise.all(tasks)).flat();
}

async function readOmpConfigRoots(
  configDir: string,
  baseDir: string,
  home: string,
  scope: "global" | "project",
  warnings: string[],
): Promise<SkillRoot[]> {
  const config =
    (await readYamlFile(join(configDir, "config.yml"), warnings)) ??
    (await readJsonFile(join(configDir, "settings.json"), warnings));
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
    roots.push({ path: join(extensionDirs[i]!, "skills"), source: OMP_PLUGIN_SOURCE, scope });
  }
  return roots;
}

async function readProjectDisabledPlugins(
  ompDir: string,
  warnings: string[],
): Promise<Set<string>> {
  const overrides = await readJsonFile(join(ompDir, "plugin-overrides.json"), warnings);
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

export async function ompGlobalRoots(
  home: string,
  ompAgentDir: string,
  ompPluginsDir: string,
): Promise<DiscoveredRoots> {
  const warnings: string[] = [];
  const [marketplace, nodeModules, configured] = await Promise.all([
    readMarketplaceRegistryRoots(
      join(ompPluginsDir, "installed_plugins.json"),
      home,
      "global",
      warnings,
    ),
    readNodeModulesPluginRoots(ompPluginsDir, "global", new Set(), warnings),
    readOmpConfigRoots(ompAgentDir, home, home, "global", warnings),
  ]);
  return {
    roots: dedupeSkillRoots([...marketplace, ...nodeModules, ...configured]),
    warnings,
  };
}

export async function ompProjectRoots(
  ancestors: readonly string[],
  home: string,
): Promise<DiscoveredRoots> {
  const warnings: string[] = [];
  const perAncestor = await Promise.all(
    ancestors.map(async (ancestor) => {
      const ompDir = join(ancestor, ".omp");
      const pluginsRoot = join(ompDir, "plugins");
      const disabled = await readProjectDisabledPlugins(ompDir, warnings);
      const [marketplace, nodeModules, configured] = await Promise.all([
        readMarketplaceRegistryRoots(
          join(pluginsRoot, "installed_plugins.json"),
          home,
          "project",
          warnings,
        ),
        readNodeModulesPluginRoots(pluginsRoot, "project", disabled, warnings),
        readOmpConfigRoots(ompDir, ancestor, home, "project", warnings),
      ]);
      return [...marketplace, ...nodeModules, ...configured];
    }),
  );
  return {
    roots: dedupeSkillRoots(perAncestor.flat()),
    warnings,
  };
}
