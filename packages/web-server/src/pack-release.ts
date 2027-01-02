/** Web resources shared by the installer and npm platform packages. */
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { build } from "esbuild";
import { CLIENT_GLOBALS, CLIENT_PLUGINS } from "./plugins.ts";
import { WebAssets } from "./web-assets.ts";
import { packWebRuntime, WEB_RUNTIME_PACKAGES } from "./pack-web-runtime.ts";
import { packKoffiBinding } from "./pack-koffi.ts";

interface LockedPackage {
  version: string;
  resolved: string;
  integrity: string;
  optionalDependencies?: Record<string, string>;
}

/** Runtime files required by Koffi; excludes C/C++/ASM sources, headers, docs and cnoke. */
export const KOFFI_RUNTIME_FILES = [
  "package.json",
  "LICENSE.txt",
  "index.js",
  "index.cjs",
  "indirect.js",
  "indirect.cjs",
  "src/koffi/index.js",
  "src/koffi/index.cjs",
  "src/koffi/indirect.js",
  "src/koffi/indirect.cjs",
  "src/koffi/src/static.js",
  "src/koffi/src/static.cjs",
] as const;

const PLAYWRIGHT_EXCLUDED_DIRECTORIES = ["types", "bin", "lib/vite", "lib/tools"] as const;

/** Resolve the playwright-core package installed for @codexhost/web-server (nested or hoisted). */
export function resolvePlaywrightCoreSource(root: string): string {
  const workspaceInstall = join(root, "packages/web-server/node_modules/playwright-core");
  if (existsSync(join(workspaceInstall, "package.json"))) return workspaceInstall;
  return join(root, "node_modules/playwright-core");
}

/** Keep Playwright runtime, browsers.json and notices; omit types, Vite UIs, CLI tools and install scripts. */
export function shouldCopyPlaywrightCoreFile(relativePath: string): boolean {
  const normalized = relativePath.replaceAll("\\", "/");
  if (!normalized) return true;
  if (/\.(?:map|pdb|d\.ts)$/u.test(normalized)) return false;
  return !PLAYWRIGHT_EXCLUDED_DIRECTORIES.some(
    (directory) => normalized === directory || normalized.startsWith(`${directory}/`),
  );
}

/** Keep Chrome MV3 extension runtime files and icons; omit docs, dotfiles, maps, and tests. */
export function shouldCopyChromeExtensionFile(relativePath: string): boolean {
  const normalized = relativePath.replaceAll("\\", "/");
  if (!normalized) return true;
  if (/(?:^|\/)\./u.test(normalized)) return false;
  if (/\.(?:map|pdb|md)$/u.test(normalized)) return false;
  if (/(?:^|\/)(?:__tests__|tests?|node_modules)(?:\/|$)/u.test(normalized)) return false;
  if (/\.(?:test|spec)\.[^/]+$/u.test(normalized)) return false;
  return true;
}

/** Strip removed CLI entrypoints from the vendored LibreOffice Kit package manifest. */
export function sanitizeLibreOfficeKitManifest(
  manifest: Record<string, unknown>,
): Record<string, unknown> {
  const next: Record<string, unknown> = { ...manifest };
  delete next.bin;
  if (next.exports && typeof next.exports === "object" && !Array.isArray(next.exports)) {
    const exportsMap = { ...(next.exports as Record<string, unknown>) };
    delete exportsMap["./cli"];
    next.exports = exportsMap;
  }
  if (Array.isArray(next.files)) {
    next.files = next.files.filter((entry) => entry !== "lib/cli.js");
  }
  return next;
}

/** Strip removed types and CLI tool exports from the vendored playwright-core package manifest. */
export function sanitizePlaywrightCoreManifest(
  manifest: Record<string, unknown>,
): Record<string, unknown> {
  const next: Record<string, unknown> = { ...manifest };
  if (typeof next.types === "string" && !shouldCopyPlaywrightCoreFile(next.types)) {
    delete next.types;
  }
  if (next.exports && typeof next.exports === "object" && !Array.isArray(next.exports)) {
    const sanitizedExports: Record<string, unknown> = {};
    for (const [subpath, target] of Object.entries(next.exports as Record<string, unknown>)) {
      if (typeof target === "string") {
        const normalized = target.replace(/^\.\//u, "");
        if (shouldCopyPlaywrightCoreFile(normalized)) sanitizedExports[subpath] = target;
        continue;
      }
      if (target && typeof target === "object" && !Array.isArray(target)) {
        const sanitizedTarget: Record<string, unknown> = {};
        for (const [condition, value] of Object.entries(target as Record<string, unknown>)) {
          if (typeof value === "string") {
            const normalized = value.replace(/^\.\//u, "");
            if (!shouldCopyPlaywrightCoreFile(normalized)) continue;
          }
          sanitizedTarget[condition] = value;
        }
        if (Object.keys(sanitizedTarget).length > 0) sanitizedExports[subpath] = sanitizedTarget;
        continue;
      }
      sanitizedExports[subpath] = target;
    }
    next.exports = sanitizedExports;
  }
  return next;
}

const RELEASE_ESM_BANNER =
  'import { createRequire as __codexhostCreateRequire } from "node:module"; const require = __codexhostCreateRequire(import.meta.url);';

/** Pack platform-independent pruned external runtime dependencies shared by Web release bundles. */
export async function packReleaseWebSharedDependencies(options: {
  root: string;
  dependencies: string;
}): Promise<void> {
  const { root, dependencies } = options;
  const playwrightSource = resolvePlaywrightCoreSource(root);
  const playwrightOutput = join(dependencies, "playwright-core");
  cpSync(playwrightSource, playwrightOutput, {
    recursive: true,
    dereference: true,
    filter: (source) => shouldCopyPlaywrightCoreFile(relative(playwrightSource, source)),
  });
  const playwrightManifest = sanitizePlaywrightCoreManifest(
    JSON.parse(readFileSync(join(playwrightSource, "package.json"), "utf8")) as Record<
      string,
      unknown
    >,
  );
  writeFileSync(
    join(playwrightOutput, "package.json"),
    `${JSON.stringify(playwrightManifest, null, 2)}\n`,
  );

  for (const name of ["@xterm/headless", "@xterm/addon-serialize"]) {
    cpSync(join(root, "node_modules", name), join(dependencies, name), {
      recursive: true,
      dereference: true,
      filter: (source) => !/\.(?:map|pdb)$/u.test(source),
    });
  }

  const koffiSource = join(root, "node_modules/koffi");
  const koffiOutput = join(dependencies, "koffi");
  for (const file of KOFFI_RUNTIME_FILES) {
    const destination = join(koffiOutput, file);
    mkdirSync(dirname(destination), { recursive: true });
    cpSync(join(koffiSource, file), destination, { dereference: true });
  }

  const kit = "@deepseek-ai/libreoffice-kit";
  const kitSource = join(root, "node_modules", kit);
  const kitOutput = join(dependencies, kit);
  mkdirSync(kitOutput, { recursive: true });
  const kitManifest = sanitizeLibreOfficeKitManifest(
    JSON.parse(readFileSync(join(kitSource, "package.json"), "utf8")) as Record<string, unknown>,
  );
  writeFileSync(join(kitOutput, "package.json"), `${JSON.stringify(kitManifest, null, 2)}\n`);
  for (const file of ["LICENSE", "NOTICE"]) {
    cpSync(join(kitSource, file), join(kitOutput, file));
  }
  // Bundle runtime entries and workers with shared chunks, excluding the unused CLI entrypoint.
  await build({
    entryPoints: readdirSync(join(kitSource, "lib"))
      .filter((file) => file.endsWith(".js") && file !== "cli.js")
      .map((file) => join(kitSource, "lib", file)),
    outdir: join(kitOutput, "lib"),
    bundle: true,
    splitting: true,
    chunkNames: "chunks/[name]-[hash]",
    minify: true,
    platform: "node",
    format: "esm",
    target: "node22",
    banner: { js: RELEASE_ESM_BANNER },
    external: ["koffi", "@deepseek-ai/libreoffice-kit-*"],
    logLevel: "warning",
  });
}

/** Pack target-specific native bindings (`node-pty` prebuild + `@koromix/koffi-*`). */
export async function packReleaseWebTargetDependencies(options: {
  root: string;
  dependencies: string;
  platform: string;
  architecture: string;
  fetch?: typeof fetch;
}): Promise<void> {
  const { root, dependencies, platform, architecture, fetch: download } = options;
  const pty = join(root, "node_modules/node-pty");
  const prebuildRelative = `prebuilds/${platform}-${architecture}`;
  const prebuildDestination = join(dependencies, "node-pty", prebuildRelative);
  cpSync(join(pty, prebuildRelative), prebuildDestination, {
    recursive: true,
    dereference: true,
    filter: (source) => !/\.(?:map|pdb)$/u.test(source) && !source.endsWith(".test.js"),
  });
  if (platform === "darwin" && process.platform !== "win32") {
    const spawnHelper = join(prebuildDestination, "spawn-helper");
    if (existsSync(spawnHelper)) chmodSync(spawnHelper, 0o755);
  }
  await packKoffiBinding({
    root,
    dependencies,
    platform,
    architecture,
    ...(download ? { fetch: download } : {}),
  });
}

/** Pack the pruned external runtime dependencies shared by Web release bundles. */
export async function packReleaseWebDependencies(options: {
  root: string;
  dependencies: string;
  platform: string;
  architecture: string;
  fetch?: typeof fetch;
}): Promise<void> {
  const { root, dependencies, platform, architecture, fetch: download } = options;
  await packReleaseWebSharedDependencies({ root, dependencies });
  await packKoffiBinding({
    root,
    dependencies,
    platform,
    architecture,
    ...(download ? { fetch: download } : {}),
  });
}

/** Preserve the official, locked engine artifacts without shipping or downloading an engine. */
export function officeEngineArtifacts(lock: { packages: Record<string, LockedPackage> }) {
  const entry = lock.packages["node_modules/@deepseek-ai/libreoffice-kit"];
  if (!entry?.optionalDependencies) throw new Error("Missing locked Office engine packages");
  return Object.entries(entry.optionalDependencies).map(([name, version]) => {
    const artifact = lock.packages[`node_modules/${name}`];
    if (
      !artifact ||
      artifact.version !== version ||
      !artifact.resolved.startsWith("https://registry.npmjs.org/@deepseek-ai/libreoffice-kit-") ||
      !/^sha512-[A-Za-z0-9+/]+={0,2}$/u.test(artifact.integrity)
    ) {
      throw new Error(`Invalid locked Office engine artifact: ${name}`);
    }
    return { name, version, url: artifact.resolved, integrity: artifact.integrity };
  });
}

/** Pack all platform-independent Web UI, server, runtime, and license resources. */
export async function packReleaseWebShared(options: {
  root: string;
  app: string;
  browserBuild: string;
}): Promise<void> {
  const { root, app, browserBuild } = options;
  const frontend = join(root, "apps/web-ui");
  const modules = join(app, "web-modules");
  const dependencies = join(modules, "node_modules");
  const web = join(app, "web");
  mkdirSync(modules, { recursive: true });
  cpSync(join(browserBuild, "apps/web/dist"), web, {
    recursive: true,
    filter: (source) => !source.endsWith(".map") && !/[\\/]preview(\.html)?$/u.test(source),
  });
  new WebAssets({
    repoRoot: frontend,
    buildRoot: browserBuild,
    plugins: CLIENT_PLUGINS,
    globals: CLIENT_GLOBALS,
    title: "CodexHost",
  }).exportPlugins(web);

  const chromeExtensionSource = join(root, "apps/chrome-extension");
  if (!existsSync(join(chromeExtensionSource, "manifest.json"))) {
    throw new Error(
      `Missing Chrome extension manifest: ${join(chromeExtensionSource, "manifest.json")}`,
    );
  }
  cpSync(chromeExtensionSource, join(app, "chrome-extension"), {
    recursive: true,
    filter: (source) => shouldCopyChromeExtensionFile(relative(chromeExtensionSource, source)),
  });

  // Keep Node's ordinary ESM and caller-relative require resolution inside web-modules.
  writeFileSync(join(app, "web-server.mjs"), 'import "./web-modules/server.mjs";\n');
  const releaseVersion =
    (JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { version?: string })
      .version ?? "0.0.0";
  await build({
    entryPoints: [join(root, "packages/web-server/src/main.ts")],
    outfile: join(modules, "server.mjs"),
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22",
    define: {
      CODEXHOST_RELEASE_WEB: "true",
      CODEXHOST_SERVER_VERSION: JSON.stringify(releaseVersion),
    },
    minify: true,
    banner: { js: RELEASE_ESM_BANNER },
    external: [
      "bufferutil",
      "utf-8-validate",
      "@deepseek-ai/libreoffice-kit",
      "playwright-core",
      ...WEB_RUNTIME_PACKAGES,
    ],
    logLevel: "warning",
  });
  await packWebRuntime(modules);
  await build({
    entryPoints: [join(frontend, "packages/subprocess/subprocess-local/src/bin.ts")],
    outfile: join(modules, "subprocess-runner.mjs"),
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22",
    minify: true,
    external: ["node-pty"],
    logLevel: "warning",
  });
  await build({
    entryPoints: [join(root, "packages/web-server/src/image-thumbnail-worker.ts")],
    outfile: join(modules, "image-thumbnail-worker.mjs"),
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22",
    minify: true,
    banner: { js: RELEASE_ESM_BANNER },
    logLevel: "warning",
  });

  const pty = join(root, "node_modules/node-pty");
  for (const file of ["package.json", "LICENSE", "lib"]) {
    cpSync(join(pty, file), join(dependencies, "node-pty", file), {
      recursive: true,
      filter: (source) => !/\.(?:map|pdb)$/u.test(source) && !source.endsWith(".test.js"),
    });
  }
  await packReleaseWebSharedDependencies({ root, dependencies });
  const engines = officeEngineArtifacts(
    JSON.parse(readFileSync(join(root, "package-lock.json"), "utf8")),
  );
  writeFileSync(join(modules, "office-engines.json"), JSON.stringify(engines, null, 2) + "\n");

  const licenses = join(modules, "licenses");
  mkdirSync(licenses, { recursive: true });
  for (const [source, name] of [
    ["LICENSE", "CodexHost-LGPL.txt"],
    ["apps/web-ui/LICENSE", "DSH-MIT.txt"],
    ["apps/web-ui/THIRD_PARTY_NOTICES.md", "DSH-THIRD_PARTY_NOTICES.md"],
    ["node_modules/image-size/LICENSE", "image-size-MIT.txt"],
    ["node_modules/jpeg-js/LICENSE", "jpeg-js-BSD-3-Clause.txt"],
    ["node_modules/pngjs/LICENSE", "pngjs-MIT.txt"],
    ["node_modules/js-yaml/LICENSE", "js-yaml-MIT.txt"],
    ["node_modules/import-meta-resolve/license", "import-meta-resolve-MIT.txt"],
    ["node_modules/sucrase/LICENSE", "sucrase-MIT.txt"],
    ["scripts/release/licenses/werift-0.28.0-NOTICES.txt", "werift-NOTICES.txt"],
    ["node_modules/werift/THIRD_PARTY_LICENSES_LIBWEBRTC.txt", "werift-libwebrtc-NOTICES.txt"],
  ] as const)
    cpSync(resolve(root, source), join(licenses, name));
}

export async function packReleaseWeb(options: {
  root: string;
  app: string;
  browserBuild: string;
  platform: string;
  architecture: string;
}): Promise<void> {
  const { root, app, browserBuild, platform, architecture } = options;
  await packReleaseWebShared({ root, app, browserBuild });
  await packReleaseWebTargetDependencies({
    root,
    dependencies: join(app, "web-modules", "node_modules"),
    platform,
    architecture,
  });
}
