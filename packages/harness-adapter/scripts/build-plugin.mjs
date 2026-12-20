import { copyFile, mkdir, readFile, realpath, stat, writeFile } from "node:fs/promises";
import path from "node:path";

import { build } from "esbuild";
import { harnessPluginManifestSchema } from "@codexhost/shared-contracts";

// Qoder SDK 1.0.58 starts background CLI processes without windowsHide.
const hideQoderSdkConsole = {
  name: "hide-qoder-sdk-console",
  setup(buildContext) {
    buildContext.onResolve({ filter: /^(node:)?child_process$/ }, ({ importer }) => {
      if (
        !/\/node_modules\/@(?:qoder-ai\/qoder|qodercn-ai\/qodercn)-agent-sdk\//u.test(
          importer.replaceAll("\\", "/"),
        )
      )
        return;
      return { path: "child_process", namespace: "qoder-sdk" };
    });
    buildContext.onLoad({ filter: /^child_process$/, namespace: "qoder-sdk" }, () => ({
      contents: `
        export * from "node:child_process";
        import { spawn as spawnProcess } from "node:child_process";
        export function spawn(command, args, options) {
          return Array.isArray(args)
            ? spawnProcess(command, args, { ...options, windowsHide: true })
            : spawnProcess(command, { ...args, windowsHide: true });
        }
      `,
    }));
  },
};

async function resource(root, relative) {
  const resolved = await realpath(path.join(root, relative));
  const fromRoot = path.relative(root, resolved);
  if (
    !fromRoot ||
    path.isAbsolute(fromRoot) ||
    fromRoot === ".." ||
    fromRoot.startsWith(`..${path.sep}`) ||
    !(await stat(resolved)).isFile()
  ) {
    throw new Error("Plugin build resource must be a regular file inside its package");
  }
  return resolved;
}

const pluginRuntimeBanner =
  'import { createRequire as __codexhostCreateRequire } from "node:module"; const require = __codexhostCreateRequire(import.meta.url);';

export const SHARED_PLUGIN_CHUNK_DIRECTORY = "_shared";
const sharedChunkNamePattern = /^[A-Za-z0-9._-]+\.mjs$/u;

export function isSharedPluginChunkRelativePath(relative) {
  const prefix = `${SHARED_PLUGIN_CHUNK_DIRECTORY}/`;
  if (!relative.startsWith(prefix)) return false;
  const filename = relative.slice(prefix.length);
  return !filename.includes("/") && sharedChunkNamePattern.test(filename);
}

function auditMetafileInputs(inputs, allowedRuntimePackages) {
  const runtimePackages = new Set();
  for (const input of inputs) {
    const normalized = `/${input.replaceAll("\\", "/")}/`;
    if (
      /\/(?:test|tests|tools)\//u.test(normalized) ||
      normalized.includes("/node_modules/@anthropic-ai/claude-agent-sdk-")
    ) {
      throw new Error(`Plugin Bundle contains forbidden input: ${input}`);
    }
    const marker = normalized.lastIndexOf("/node_modules/");
    if (marker < 0) continue;
    const segments = normalized.slice(marker + "/node_modules/".length).split("/");
    const packageName = segments[0].startsWith("@") ? segments.slice(0, 2).join("/") : segments[0];
    if (!allowedRuntimePackages.has(packageName))
      throw new Error(`Plugin Bundle contains unreviewed runtime package: ${packageName}`);
    runtimePackages.add(packageName);
  }
  return [...runtimePackages].sort();
}

async function assertNoSourceMapReference(outputPath) {
  const source = await readFile(outputPath, "utf8");
  if (source.includes("sourceMappingURL="))
    throw new Error("Plugin Bundle contains a source map reference");
}

async function writePluginManifestAndIcon(root, manifest, outputRoot) {
  if (manifest.icon) {
    const icon = await resource(root, manifest.icon);
    const destination = path.join(outputRoot, manifest.icon);
    await mkdir(path.dirname(destination), { recursive: true });
    await copyFile(icon, destination);
  }
  await writeFile(
    path.join(outputRoot, "manifest.json"),
    `${JSON.stringify({ ...manifest, entry: "plugin.mjs" }, null, 2)}\n`,
  );
}

function collectReachableInputs(metafile, entryKey, includeDynamic = true) {
  const outputs = metafile.outputs ?? {};
  const visited = new Set();
  const queue = [entryKey];
  const inputs = new Set();
  while (queue.length > 0) {
    const key = queue.pop();
    if (!key || visited.has(key)) continue;
    visited.add(key);
    const output = outputs[key];
    if (!output) continue;
    for (const input of Object.keys(output.inputs ?? {})) inputs.add(input);
    for (const imported of output.imports ?? []) {
      if (!includeDynamic && imported.kind === "dynamic-import") continue;
      if (!imported.external && imported.path && Object.hasOwn(outputs, imported.path)) {
        queue.push(imported.path);
      }
    }
  }
  return [...inputs].sort();
}

/** Build one relocatable plugin, with no runtime references to workspace packages. */
export async function buildHarnessPlugin({ pluginRoot, outputRoot, allowedRuntimePackages }) {
  const root = await realpath(pluginRoot);
  const manifest = harnessPluginManifestSchema.parse(
    JSON.parse(await readFile(await resource(root, "manifest.json"), "utf8")),
  );
  const entry = await resource(root, manifest.entry);
  await mkdir(outputRoot, { recursive: true });
  const outputPath = path.join(outputRoot, "plugin.mjs");
  const result = await build({
    absWorkingDir: root,
    entryPoints: [entry],
    outfile: outputPath,
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22",
    packages: "bundle",
    sourcemap: false,
    metafile: true,
    treeShaking: true,
    plugins: [hideQoderSdkConsole],
    charset: "utf8",
    // Preserve license notices in adapted plugin code as well as third-party dependencies.
    legalComments: "inline",
    banner: { js: pluginRuntimeBanner },
    logLevel: "silent",
  });
  const inputs = Object.keys(result.metafile.inputs);
  const runtimePackages = auditMetafileInputs(inputs, allowedRuntimePackages);
  await assertNoSourceMapReference(outputPath);
  await writePluginManifestAndIcon(root, manifest, outputRoot);
  return { id: manifest.id, inputs, runtimePackages };
}

/** Build the preinstalled plugin collection with shared ESM chunks under `_shared/`. */
export async function buildSharedHarnessPlugins({
  plugins,
  repositoryRoot,
  outputDirectory,
  allowedRuntimePackages,
}) {
  const workingDirectory = await realpath(repositoryRoot);
  await mkdir(outputDirectory, { recursive: true });
  const outputRoot = await realpath(outputDirectory);
  const resolved = [];
  const entryPoints = {};
  const expectedEntries = new Map();

  for (const { pluginRoot } of plugins) {
    const root = await realpath(pluginRoot);
    const manifest = harnessPluginManifestSchema.parse(
      JSON.parse(await readFile(await resource(root, "manifest.json"), "utf8")),
    );
    if (expectedEntries.has(manifest.id)) {
      throw new Error(`Duplicate preinstalled plugin id: ${manifest.id}`);
    }
    const entry = await resource(root, manifest.entry);
    const entryName = `${manifest.id}/plugin`;
    entryPoints[entryName] = entry;
    expectedEntries.set(manifest.id, `${entryName}.mjs`);
    resolved.push({ root, manifest });
  }

  const result = await build({
    absWorkingDir: workingDirectory,
    entryPoints,
    outdir: outputRoot,
    entryNames: "[dir]/[name]",
    chunkNames: `${SHARED_PLUGIN_CHUNK_DIRECTORY}/[name]-[hash]`,
    outExtension: { ".js": ".mjs" },
    bundle: true,
    splitting: true,
    platform: "node",
    format: "esm",
    target: "node22",
    packages: "bundle",
    sourcemap: false,
    metafile: true,
    minify: true,
    keepNames: true,
    treeShaking: true,
    plugins: [hideQoderSdkConsole],
    charset: "utf8",
    // Preserve license notices in adapted plugin code as well as third-party dependencies.
    legalComments: "inline",
    banner: { js: pluginRuntimeBanner },
    logLevel: "silent",
  });

  // Audit the entire graph (including code placed in shared chunks) before writing manifests.
  auditMetafileInputs(Object.keys(result.metafile.inputs), allowedRuntimePackages);

  const expectedEntrySet = new Set(expectedEntries.values());
  const outputKeyByRelative = new Map();
  for (const outputKey of Object.keys(result.metafile.outputs)) {
    const absoluteOutput = path.resolve(workingDirectory, outputKey);
    const relative = path.relative(outputRoot, absoluteOutput).split(path.sep).join("/");
    if (
      !relative ||
      path.isAbsolute(relative) ||
      relative === ".." ||
      relative.startsWith("../") ||
      (!expectedEntrySet.has(relative) && !isSharedPluginChunkRelativePath(relative))
    ) {
      throw new Error(`Plugin Bundle emitted an unexpected output file: ${relative}`);
    }
    await assertNoSourceMapReference(absoluteOutput);
    outputKeyByRelative.set(relative, outputKey);
  }

  const audits = [];
  for (const { root, manifest } of resolved) {
    const entryRelative = expectedEntries.get(manifest.id);
    const entryKey = outputKeyByRelative.get(entryRelative);
    if (!entryKey) {
      throw new Error(`Plugin Bundle did not emit entry for ${manifest.id}`);
    }
    const inputs = collectReachableInputs(result.metafile, entryKey);
    const runtimePackages = auditMetafileInputs(inputs, allowedRuntimePackages);
    await writePluginManifestAndIcon(root, manifest, path.join(outputRoot, manifest.id));
    const eagerRuntimePackages = auditMetafileInputs(
      collectReachableInputs(result.metafile, entryKey, false),
      allowedRuntimePackages,
    );
    audits.push({ id: manifest.id, inputs, runtimePackages, eagerRuntimePackages });
  }
  return audits;
}
