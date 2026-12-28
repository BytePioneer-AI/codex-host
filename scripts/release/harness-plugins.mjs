import { readFileSync } from "node:fs";
import { mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

import ts from "typescript";
import {
  harnessPluginConfigurationSchema,
  harnessPluginManifestSchema,
} from "@codexhost/shared-contracts";
import { buildSharedHarnessPlugins } from "../../packages/harness-adapter/scripts/build-plugin.mjs";
import {
  isPreinstalledHarnessPluginSharedChunk,
  preinstalledHarnessPluginPaths,
  validatePreinstalledHarnessPluginSharedChunks as validatePreinstalledHarnessPluginSharedChunksBase,
} from "./harness-plugins-metadata.mjs";

export { isPreinstalledHarnessPluginSharedChunk, preinstalledHarnessPluginPaths };

const defaultRoot = path.resolve(import.meta.dirname, "../..");

/** Distribution data only. Neither Host nor Renderer imports this list. */
export function preinstalledHarnessPlugins(root = defaultRoot) {
  const distribution = JSON.parse(
    readFileSync(path.join(root, "scripts/release/harness-plugins.json"), "utf8"),
  );
  const plugins = distribution.plugins.map((directory) => {
    if (typeof directory !== "string" || !/^packages\/adapters\/[a-z0-9-]+$/u.test(directory))
      throw new Error("Invalid preinstalled plugin package path");
    const pluginRoot = path.join(root, directory);
    const manifest = harnessPluginManifestSchema.parse(
      JSON.parse(readFileSync(path.join(pluginRoot, "manifest.json"), "utf8")),
    );
    return { pluginRoot, manifest };
  });
  const configuration = harnessPluginConfigurationSchema.parse({
    version: 1,
    enabled: plugins.map(({ manifest }) => manifest.id),
  });
  return { plugins, configuration, allowedRuntimePackages: new Set(distribution.runtimePackages) };
}

export function relativeModuleSpecifiers(sourceText, filePath) {
  const sourceFile = ts.createSourceFile(
    filePath,
    sourceText,
    ts.ScriptTarget.Latest,
    false,
    ts.ScriptKind.JS,
  );
  const specifiers = [];
  function record(node) {
    if (node && ts.isStringLiteralLike(node) && node.text.startsWith(".")) {
      specifiers.push(node.text);
    }
  }
  function visit(node) {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      record(node.moduleSpecifier);
    } else if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword &&
      node.arguments.length > 0
    ) {
      record(node.arguments[0]);
    }
    ts.forEachChild(node, visit);
  }
  visit(sourceFile);
  return specifiers;
}

/**
 * Full TypeScript AST validation for `_shared/*.mjs` during the build stage.
 */
export async function validatePreinstalledHarnessPluginSharedChunks(options) {
  return validatePreinstalledHarnessPluginSharedChunksBase({
    ...options,
    extractSpecifiers: relativeModuleSpecifiers,
  });
}

/** outputDirectory is a generated build directory, never the user's plugin root. */
export async function buildPreinstalledHarnessPlugins({
  repositoryRoot = defaultRoot,
  outputDirectory,
}) {
  const { plugins, configuration, allowedRuntimePackages } =
    preinstalledHarnessPlugins(repositoryRoot);
  const output = path.resolve(outputDirectory);
  const relative = path.relative(path.resolve(repositoryRoot), output);
  if (
    !relative ||
    relative === "packages" ||
    plugins.some(({ pluginRoot }) =>
      [
        [output, pluginRoot],
        [pluginRoot, output],
      ].some(([parent, candidate]) => {
        const relativePath = path.relative(parent, candidate);
        return (
          !relativePath ||
          (!path.isAbsolute(relativePath) &&
            relativePath !== ".." &&
            !relativePath.startsWith(`..${path.sep}`))
        );
      }),
    )
  )
    throw new Error("Plugin output must not overlap source packages");
  await rm(output, { recursive: true, force: true });
  await mkdir(output, { recursive: true });
  const audits = await buildSharedHarnessPlugins({
    plugins,
    repositoryRoot,
    outputDirectory: output,
    allowedRuntimePackages,
  });
  // Publish enablement only after all reviewed plugins have been built successfully.
  await writeFile(path.join(output, "enabled.json"), `${JSON.stringify(configuration, null, 2)}\n`);
  return audits;
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  const args = process.argv.slice(2);
  if (args.length !== 2 || args[0] !== "--output" || !args[1])
    throw new Error("usage: harness-plugins.mjs --output <generated-directory>");
  await buildPreinstalledHarnessPlugins({ outputDirectory: args[1] });
}
