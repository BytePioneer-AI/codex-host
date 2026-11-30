import { mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { build as esbuildBuild } from "esbuild";

const forbiddenInputFragments = [
  "/packages/adapters/",
  "/node_modules/@codexhost/adapter-",
  "/node_modules/@anthropic-ai/",
  "/node_modules/@agentclientprotocol/",
  "/node_modules/@deepseek-ai/dsh",
  "/node_modules/@opencode-ai/",
  "/test/",
  "/tests/",
  "/tools/",
];
const forbiddenBundleReferences = ["sourceMappingURL="];
const allowedRuntimePackages = new Set([
  "@deepseek-ai/cordis",
  "@deepseek-ai/cosmokit",
  "@modelcontextprotocol/sdk",
  "content-type",
  "cross-spawn",
  "diff",
  "isexe",
  "path-key",
  "shebang-command",
  "shebang-regex",
  "which",
  "ws",
  "yaml",
  "zod",
  // Cross-process writes to the shared Desktop extension selection.
  "proper-lockfile",
  "graceful-fs",
  "retry",
  "signal-exit",
]);

function normalizedInputPath(value) {
  return `/${value.replaceAll("\\", "/").replace(/^\/+|\/+$/gu, "")}/`;
}

function packageNameFromInput(input) {
  const normalized = `/${input.replaceAll("\\", "/").replace(/^\/+/, "")}`;
  const marker = "/node_modules/";
  const markerIndex = normalized.lastIndexOf(marker);
  if (markerIndex < 0) return null;
  const segments = normalized.slice(markerIndex + marker.length).split("/");
  return segments[0]?.startsWith("@") ? segments.slice(0, 2).join("/") : (segments[0] ?? null);
}

export function auditHostBundleMetafile(metafile) {
  const inputs = Object.keys(metafile.inputs ?? {});
  const normalized = inputs.map(normalizedInputPath);
  const forbidden = normalized.filter((input) =>
    forbiddenInputFragments.some((fragment) => input.includes(fragment)),
  );
  if (forbidden.length > 0) {
    throw new Error(`release Host Bundle contains forbidden inputs: ${forbidden.join(", ")}`);
  }
  for (const required of [
    "/packages/host-runtime/src/release-main.ts/",
    "/packages/host-runtime/src/app-server-host.ts/",
    "/packages/host-runtime/src/harness-plugin-loader.ts/",
    "/packages/host-runtime/src/installed-harness-plugins.ts/",
    "/packages/host-runtime/src/remote-app-server.ts/",
    "/packages/host-runtime/src/remote-control-app-server.ts/",
    "/packages/host-runtime/src/remote-socket-lock.ts/",
    "/packages/harness-broker/",
    "/node_modules/ws/",
  ]) {
    if (!normalized.some((input) => input.includes(required))) {
      throw new Error(`release Host Bundle is missing required input: ${required}`);
    }
  }

  const runtimePackages = [
    ...new Set(inputs.map(packageNameFromInput).filter((name) => name !== null)),
  ].sort();
  const unexpectedPackages = runtimePackages.filter(
    (packageName) => !allowedRuntimePackages.has(packageName),
  );
  if (unexpectedPackages.length > 0) {
    throw new Error(
      `release Host Bundle contains unreviewed runtime packages: ${unexpectedPackages.join(", ")}`,
    );
  }
  return { inputs: inputs.sort(), runtimePackages };
}

export function auditDesktopMcpHelperMetafile(metafile, role) {
  const inputs = Object.keys(metafile.inputs ?? {});
  const normalized = inputs.map(normalizedInputPath);
  const forbidden = normalized.filter(
    (input) =>
      forbiddenInputFragments.some((fragment) => input.includes(fragment)) ||
      input.includes("/packages/host-runtime/src/app-server-host.ts/"),
  );
  if (forbidden.length > 0) {
    throw new Error(
      `Desktop MCP ${role} helper bundle contains forbidden inputs: ${forbidden.join(", ")}`,
    );
  }
  const requiredEntry = `/packages/host-runtime/src/desktop-mcp-${role}-main.ts/`;
  if (!normalized.some((input) => input.includes(requiredEntry))) {
    throw new Error(
      `Desktop MCP ${role} helper bundle is missing required input: ${requiredEntry}`,
    );
  }
  const runtimePackages = [
    ...new Set(inputs.map(packageNameFromInput).filter((name) => name !== null)),
  ].sort();
  if (runtimePackages.length > 0) {
    throw new Error(
      `Desktop MCP ${role} helper bundle must not bundle third-party packages: ${runtimePackages.join(", ")}`,
    );
  }
  return { inputs: inputs.sort(), runtimePackages };
}

export function auditHostBundleSource(source) {
  const forbidden = forbiddenBundleReferences.filter((reference) => source.includes(reference));
  if (forbidden.length > 0) {
    throw new Error(`release Host Bundle contains forbidden references: ${forbidden.join(", ")}`);
  }
  if (source.includes("--codexhost-compatibility-update")) {
    throw new Error("release Host Bundle contains the removed compatibility update command");
  }
}

export async function buildReleaseHostBundle({ repositoryRoot, outputPath }) {
  await mkdir(path.dirname(outputPath), { recursive: true });
  const result = await esbuildBuild({
    absWorkingDir: repositoryRoot,
    entryPoints: ["packages/host-runtime/src/release-main.ts"],
    outfile: outputPath,
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22",
    packages: "bundle",
    sourcemap: false,
    metafile: true,
    minify: false,
    treeShaking: true,
    charset: "utf8",
    legalComments: "none",
    banner: {
      js: 'import { createRequire as __codexhostCreateRequire } from "node:module"; const require = __codexhostCreateRequire(import.meta.url);',
    },
    logLevel: "silent",
  });
  if (!result.metafile) throw new Error("release Host Bundle build did not return a metafile");
  const audit = auditHostBundleMetafile(result.metafile);
  auditHostBundleSource(await readFile(outputPath, "utf8"));

  const outputDirectory = path.dirname(outputPath);
  const helpers = {};
  for (const role of ["server", "client"]) {
    const helperPath = path.join(outputDirectory, `desktop-mcp-${role}.mjs`);
    const helperResult = await esbuildBuild({
      absWorkingDir: repositoryRoot,
      entryPoints: [`packages/host-runtime/src/desktop-mcp-${role}-main.ts`],
      outfile: helperPath,
      bundle: true,
      platform: "node",
      format: "esm",
      target: "node22",
      packages: "bundle",
      sourcemap: false,
      metafile: true,
      minify: false,
      treeShaking: true,
      charset: "utf8",
      legalComments: "none",
      logLevel: "silent",
    });
    if (!helperResult.metafile)
      throw new Error(`Desktop MCP ${role} helper build did not return a metafile`);
    helpers[role] = auditDesktopMcpHelperMetafile(helperResult.metafile, role);
    auditHostBundleSource(await readFile(helperPath, "utf8"));
  }
  return { ...audit, desktopMcpHelpers: helpers };
}

function parseOutput(arguments_) {
  if (arguments_.length !== 2 || arguments_[0] !== "--output" || !arguments_[1]) {
    throw new Error("usage: node packages/host-runtime/scripts/build-release.mjs --output <file>");
  }
  return path.resolve(arguments_[1]);
}

const invoked = process.argv[1] ? pathToFileURL(path.resolve(process.argv[1])).href : null;
if (invoked === import.meta.url) {
  const repositoryRoot = path.resolve(import.meta.dirname, "../../..");
  buildReleaseHostBundle({ repositoryRoot, outputPath: parseOutput(process.argv.slice(2)) }).catch(
    (error) => {
      console.error(`codexhost Host Bundle: ${error instanceof Error ? error.message : error}`);
      process.exitCode = 1;
    },
  );
}
