import { createHash } from "node:crypto";
import { existsSync, globSync, readFileSync, statSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";
import type { Alias, Plugin } from "vite";
import react from "@vitejs/plugin-react";
import { pdfCollections } from "../../packages/client/ui-sidebar-documentpreview/pdf-collections.ts";
import { bundleArtifactReactRuntimeIife } from "../../scripts/artifact-react-runtime.ts";
import { clientBuildEnvironmentDefines } from "../../scripts/client-build-environment.ts";
import { hoverGatePostcssPlugin } from "./hover-gate-postcss.ts";
import { windowPowerGatePostcssPlugin } from "./power-gate-postcss.ts";
import { productWebBundleIsolation } from "./product-isolation.ts";

const src = (rel: string): string => fileURLToPath(new URL(rel, import.meta.url));
const WEB_UI_ROOT = src("../..");
const REPO_ROOT = src("../../../..");
const STANDALONE_ERROR =
  "apps/web is not a standalone application: bare Vite cannot inject window.__DSH_BOOT__. " +
  "From a repository checkout, run `pnpm dsh web`; an installed package uses `dsh web`. " +
  "For client-plugin HMR, run `pnpm run dev:web`, which starts `dsh web` and the rebuild watchers together.";
const DEFAULT_CLIENT_TITLE = "CodexHost";

const EXTERNAL_BRIDGE_QUERY = "?dsh-external-bridge";
/**
 * Stateless pure-JSX icon and artwork modules re-exported by `ui-primitives`.
 * Routing these through `?dsh-external-bridge` inside the external-plugin CJS
 * namespace bridge gives Rollup an independent module id for external plugins
 * while unlocking full tree-shaking of `ui-primitives` inside the Tier-0 entry
 * chunk; all stateful/React-Context modules stay shared by exact identity.
 */
const STATELESS_PRIMITIVES_BRIDGE_EXPORTS: ReadonlySet<string> = new Set([
  "./icons/index.tsx",
  "./icons/file-diff.tsx",
  "./icons/bell.tsx",
  "./icons/settings-nav.tsx",
  "./FishLogo.tsx",
  "./LinkIcon.tsx",
  "./PermissionIcon.tsx",
  "./ReferenceIcon.tsx",
  "./plugin-artwork.tsx",
  "./guide-artwork.tsx",
]);

/** Escape build-time text before placing it in the HTML title element. */
function escapeHtmlText(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** Project the public build title into the initial HTML document. */
function clientDocumentTitle(): Plugin {
  const title = escapeHtmlText(process.env.DSH_CLIENT_TITLE ?? DEFAULT_CLIENT_TITLE);
  return {
    name: "dsh-client-document-title",
    transformIndexHtml(html) {
      return html.replace("<title>CodexHost</title>", `<title>${title}</title>`);
    },
  };
}

/**
 * Populate the lazy-loaded `web-react-runtime-chunk.ts` module with the minified offline
 * React 19 + ReactDOMClient + JSX runtime IIFE so it ships as a standard hashed `/assets/`
 * dynamic chunk with zero main-bundle bloat and universal distribution (local Web, Desktop
 * Shell, Relay v2, subpath reverse proxies, PWA Service Worker, and Vite watch/dev).
 */
function inlineArtifactReactRuntimeChunk(): Plugin {
  const TARGET_SUFFIX =
    "/packages/client/ui-codexhost/src/client/artifacts/viewer/web-react-runtime-chunk.ts";
  let cachedRuntime: Promise<string> | undefined;
  return {
    name: "dsh-artifact-react-runtime",
    enforce: "pre",
    async load(id) {
      const clean = (id.split("?")[0] ?? "").replaceAll("\\", "/");
      if (!clean.endsWith(TARGET_SUFFIX)) return null;
      cachedRuntime ??= bundleArtifactReactRuntimeIife(WEB_UI_ROOT);
      const code = await cachedRuntime;
      return `export const ARTIFACT_REACT_RUNTIME_CODE = ${JSON.stringify(code)};\n`;
    },
  };
}

/** Fail before a Vite dev or preview server can expose the boot-manifest-free shell. */
function rejectStandaloneServe(): Plugin {
  return {
    name: "dsh-reject-standalone-web-serve",
    config(_config, env) {
      if (env.command === "serve") throw new Error(STANDALONE_ERROR);
    },
  };
}

/**
 * Isolate the external-plugin full `@deepseek-ai/dsh-client-ui-primitives`
 * namespace bridge requested by `packages/client/web/src/seed.ts` into its own
 * dynamic chunk so stateless icon/artwork barrels inside `index-*.js` remain
 * 100% tree-shakeable while React Contexts and stateful singletons remain
 * shared across host and external CJS plugins.
 */
function isolateExternalUiPrimitivesBridge(): Plugin {
  const bridgeEntries = new Set<string>();
  return {
    name: "dsh-isolate-external-ui-primitives-bridge",
    enforce: "pre",
    async resolveId(source, importer) {
      if (
        source === "@deepseek-ai/dsh-client-ui-primitives" &&
        importer !== undefined &&
        importer.replaceAll("\\", "/").endsWith("/packages/client/web/src/seed.ts")
      ) {
        const resolved = await this.resolve(source, importer, { skipSelf: true });
        if (resolved === null) return null;
        const canonicalEntry = resolved.id.split("?")[0]!;
        bridgeEntries.add(canonicalEntry.replaceAll("\\", "/"));
        return `${canonicalEntry}${EXTERNAL_BRIDGE_QUERY}`;
      }
      if (source.endsWith(EXTERNAL_BRIDGE_QUERY)) {
        const clean = source.slice(0, -EXTERNAL_BRIDGE_QUERY.length);
        const cleanImporter = importer?.endsWith(EXTERNAL_BRIDGE_QUERY)
          ? importer.slice(0, -EXTERNAL_BRIDGE_QUERY.length)
          : importer;
        const resolved = await this.resolve(clean, cleanImporter, { skipSelf: true });
        if (resolved === null) return null;
        return `${resolved.id.split("?")[0]}${EXTERNAL_BRIDGE_QUERY}`;
      }
      return null;
    },
    load(id) {
      if (!id.endsWith(EXTERNAL_BRIDGE_QUERY)) return null;
      const filePath = id.slice(0, -EXTERNAL_BRIDGE_QUERY.length);
      this.addWatchFile(filePath);
      const source = readFileSync(filePath, "utf8");
      if (!bridgeEntries.has(filePath.replaceAll("\\", "/"))) {
        return source;
      }
      return source.replace(
        /(from\s+)(["'])(\.[^"']+)\2/gu,
        (match, prefix: string, quote: string, spec: string) =>
          STATELESS_PRIMITIVES_BRIDGE_EXPORTS.has(spec)
            ? `${prefix}${quote}${spec}${EXTERNAL_BRIDGE_QUERY}${quote}`
            : match,
      );
    },
  };
}

/**
 * Strip legacy `.woff` and `.ttf` `@font-face` entries from KaTeX stylesheets so
 * modern browsers (`target: "safari15"`) ship only compressed `.woff2` math fonts
 * (saving ~816 KB of redundant font assets on disk).
 */
function stripLegacyKatexFonts(): Plugin {
  return {
    name: "dsh-strip-legacy-katex-fonts",
    enforce: "pre",
    transform(code, id) {
      const clean = id.split("?")[0] ?? "";
      if (!clean.includes("/katex/") || !clean.endsWith(".css")) return null;
      const stripped = code.replace(
        /,?\s*url\([^)]*\.(?:woff|ttf)\)\s*format\(["'](?:woff|truetype)["']\)/gu,
        "",
      );
      return stripped === code ? null : { code: stripped, map: null };
    },
    generateBundle(_options, bundle) {
      for (const [fileName, item] of Object.entries(bundle)) {
        if (item.type === "asset" && /KaTeX_.*\.(?:woff|ttf)$/u.test(fileName)) {
          delete bundle[fileName];
        }
      }
    },
  };
}

/**
 * Compute SHA-256 Subresource Integrity digests for all built `/assets/*` JS/CSS
 * chunks, inject `integrity="sha256-..."` attributes into `dist/index.html`, and
 * emit `dist/asset-integrity.json` (`{ "/assets/<file>": "sha256-<base64>" }`)
 * for Relay v2 Service Worker verification.
 */
function emitSriAndIntegrityManifest(): Plugin {
  let write = true;
  let outputDirectory = "";
  return {
    name: "dsh-sri-integrity-manifest",
    apply: "build",
    configResolved(config) {
      write = config.build.write;
      outputDirectory = resolve(config.root, config.build.outDir);
    },
    async closeBundle() {
      if (!write || !existsSync(outputDirectory)) return;
      const manifest: Record<string, string> = {};
      const assetsRoot = join(outputDirectory, "assets");
      if (existsSync(assetsRoot)) {
        const files = globSync("**/*.{js,mjs,css}", { cwd: assetsRoot }).sort();
        for (const rel of files) {
          const normalized = rel.replaceAll("\\", "/");
          const full = join(assetsRoot, normalized);
          if (!statSync(full).isFile()) continue;
          const bytes = await readFile(full);
          const digest = createHash("sha256").update(bytes).digest("base64");
          manifest[`/assets/${normalized}`] = `sha256-${digest}`;
        }
      }
      const settingsPath = join(outputDirectory, "codexhost-settings.js");
      if (existsSync(settingsPath) && statSync(settingsPath).isFile()) {
        const bytes = await readFile(settingsPath);
        manifest["/codexhost-settings.js"] =
          `sha256-${createHash("sha256").update(bytes).digest("base64")}`;
      }

      const sortedManifest = Object.fromEntries(
        Object.entries(manifest).sort(([left], [right]) => left.localeCompare(right)),
      );
      await writeFile(
        join(outputDirectory, "asset-integrity.json"),
        `${JSON.stringify(sortedManifest, null, 2)}\n`,
      );

      const indexPath = join(outputDirectory, "index.html");
      if (!existsSync(indexPath)) return;
      const html = await readFile(indexPath, "utf8");
      const updated = html
        .replace(
          /<script\b([^>]*\bsrc=["'](?:\.\/)?(assets\/[^"']+)["'][^>]*)>/gu,
          (match, attrs: string, assetRel: string) => {
            const integrity = sortedManifest[`/${assetRel}`];
            if (integrity === undefined || /\bintegrity=/u.test(attrs)) return match;
            const withCrossOrigin = /\bcrossorigin\b/u.test(attrs) ? attrs : `${attrs} crossorigin`;
            return `<script${withCrossOrigin} integrity="${integrity}">`;
          },
        )
        .replace(
          /<link\b([^>]*\brel=["'](?:stylesheet|modulepreload)["'][^>]*\bhref=["'](?:\.\/)?(assets\/[^"']+)["'][^>]*)>/gu,
          (match, attrs: string, assetRel: string) => {
            const integrity = sortedManifest[`/${assetRel}`];
            if (integrity === undefined || /\bintegrity=/u.test(attrs)) return match;
            const withCrossOrigin = /\bcrossorigin\b/u.test(attrs) ? attrs : `${attrs} crossorigin`;
            return `<link${withCrossOrigin} integrity="${integrity}">`;
          },
        );
      if (updated !== html) {
        await writeFile(indexPath, updated);
      }
    },
  };
}

/**
 * Alias every workspace client plugin's `./client` export directly to its
 * TypeScript ESM entry (`src/client/index.ts`) so Vite compiles all built-in
 * plugins inside one unified module graph instead of loading prebuilt CJS
 * `lib/client.js` closure bundles.
 */
function workspaceClientEsmAliases(): Alias[] {
  const aliases: Alias[] = [];
  for (const manifestRel of globSync("packages/*/*/package.json", { cwd: WEB_UI_ROOT }).sort()) {
    const manifestPath = resolve(WEB_UI_ROOT, manifestRel);
    const pkg = JSON.parse(readFileSync(manifestPath, "utf8")) as {
      name?: string;
      exports?: Record<string, unknown>;
    };
    if (typeof pkg.name !== "string") continue;
    const pkgDir = dirname(manifestPath);
    const clientSrc = join(pkgDir, "src/client/index.ts");
    if (pkg.exports?.["./client"] !== undefined && existsSync(clientSrc)) {
      const escaped = pkg.name.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
      aliases.push({
        find: new RegExp(`^${escaped}/client$`),
        replacement: clientSrc,
      });
    }
  }
  return aliases;
}

/**
 * Resolve single canonical KaTeX installation to prevent duplicate copies via mermaid,
 * and route `micromark-extension-math` directly to its syntax-only entry so the unused
 * `mathHtml` export (`lib/html.js`, which statically imports `katex`) never links KaTeX
 * into the eager `markdown` chunk.
 */
function katexDedupeAliases(): Alias[] {
  const rootKatexMjs = resolve(REPO_ROOT, "node_modules/katex/dist/katex.mjs");
  const rootKatexMinCss = resolve(REPO_ROOT, "node_modules/katex/dist/katex.min.css");
  const rootKatexCss = resolve(REPO_ROOT, "node_modules/katex/dist/katex.css");
  const mathSyntaxOnly = resolve(REPO_ROOT, "node_modules/micromark-extension-math/lib/syntax.js");
  const aliases: Alias[] = [];
  if (existsSync(rootKatexMjs)) {
    aliases.push({ find: /^katex$/, replacement: rootKatexMjs });
  }
  if (existsSync(rootKatexMinCss)) {
    aliases.push({ find: /^katex\/dist\/katex\.min\.css$/, replacement: rootKatexMinCss });
  }
  if (existsSync(rootKatexCss)) {
    aliases.push({ find: /^katex\/dist\/katex\.css$/, replacement: rootKatexCss });
  }
  if (existsSync(mathSyntaxOnly)) {
    aliases.push({ find: /^micromark-extension-math$/, replacement: mathSyntaxOnly });
  }
  return aliases;
}

/** Font asset extensions routed to assets/fonts/. */
const FONT_EXTENSIONS: readonly string[] = [".woff2", ".woff", ".ttf"];

/**
 * npm package name of a resolved module id: the segment after the last
 * `node_modules/`.
 */
function npmPackageOf(id: string): string | undefined {
  const clean = id.split("?")[0] ?? id;
  const parts = clean.split("/node_modules/");
  if (parts.length === 1) return undefined;
  const [first, second] = parts[parts.length - 1]!.split("/");
  if (first === undefined || first.startsWith(".")) return undefined;
  if (first.startsWith("@")) return second === undefined ? undefined : `${first}/${second}`;
  return first;
}

/** Assign per-language locale JSON modules into Tier-0 core vs deferred feature chunks. */
function localeChunkOf(id: string): string | undefined {
  const normalized = (id.split("?")[0] ?? id).replaceAll("\\", "/");
  if (!normalized.includes("/packages/client/")) return undefined;
  const match =
    /\/(locales\/common|locales\/settings|settings-locales|access-locales|shortcut-locales|locales)\/([A-Za-z0-9-]+)\.json$/u.exec(
      normalized,
    );
  if (match === null) return undefined;
  const folder = match[1]!;
  const lang = match[2]!;
  if (folder === "settings-locales") return `locale-settings-${lang}`;
  if (normalized.includes("/packages/client/ui-codexhost/src/client/groups/")) {
    return `locale-groups-${lang}`;
  }
  if (normalized.includes("/packages/client/ui-codexhost/src/client/roles/")) {
    return `locale-roles-${lang}`;
  }
  if (normalized.includes("/packages/client/ui-codexhost/src/client/git/")) {
    return `locale-git-${lang}`;
  }
  if (
    normalized.includes("/packages/client/ui-sidebar-files/") ||
    normalized.includes("/packages/client/ui-sidebar-documentpreview/") ||
    normalized.includes("/packages/client/ui-sidebar-terminal/") ||
    normalized.includes("/packages/client/ui-sidebar-browser/")
  ) {
    return `locale-sidebar-${lang}`;
  }
  if (
    normalized.includes("/packages/client/ui-sidebar-right/") ||
    normalized.includes("/packages/client/ui-settings-general/") ||
    normalized.includes("/packages/client/ui-shortcuts/") ||
    normalized.includes("/packages/client/ui-subagent/") ||
    normalized.includes("/packages/client/ui-plan/") ||
    normalized.includes("/packages/client/ui-plugin-manager/")
  ) {
    return `locale-deferred-${lang}`;
  }
  return `locale-${lang}`;
}

const REACT_CORE_PACKAGES: ReadonlySet<string> = new Set(["react", "react-dom", "scheduler"]);

const MARKDOWN_PACKAGES: ReadonlySet<string> = new Set([
  "mdast-util-from-markdown",
  "mdast-util-gfm",
  "mdast-util-math",
  "micromark-core-commonmark",
  "micromark-extension-gfm",
  "micromark-extension-math",
  "micromark-factory-space",
  "micromark-util-character",
  "micromark-util-classify-character",
  "micromark-util-sanitize-uri",
  "micromark-util-symbol",
  "micromark-util-types",
]);

export default defineConfig({
  base: "./",
  css: {
    postcss: {
      plugins: [windowPowerGatePostcssPlugin(), hoverGatePostcssPlugin()],
    },
  },
  plugins: [
    rejectStandaloneServe(),
    clientDocumentTitle(),
    inlineArtifactReactRuntimeChunk(),
    isolateExternalUiPrimitivesBridge(),
    stripLegacyKatexFonts(),
    pdfCollections,
    react(),
    productWebBundleIsolation(WEB_UI_ROOT, src(".")),
    emitSriAndIntegrityManifest(),
  ],
  build: {
    target: "safari15",
    // Emit .map files without appending sourceMappingURL comments so dev and release builds
    // produce identical chunk bytes and SHA-256 SRI digests.
    sourcemap: "hidden",
    rollupOptions: {
      input: {
        index: src("./index.html"),
      },
      output: {
        entryFileNames(chunk): string {
          return chunk.name === "bootstrap"
            ? "preview/[name]-[hash].js"
            : "assets/[name]-[hash].js";
        },
        chunkFileNames(chunk): string {
          if (chunk.name === "index" || chunk.name === "react" || chunk.name === "markdown") {
            return "assets/[name]-[hash].js";
          }
          const isLangChunk = chunk.moduleIds.some((id) =>
            id.includes("/node_modules/@shikijs/langs/"),
          );
          return isLangChunk ? "assets/langs/[name]-[hash].js" : "assets/[name]-[hash].js";
        },
        assetFileNames(asset): string {
          const fileName = asset.names[0] ?? "";
          const isFont = FONT_EXTENSIONS.some((ext) => fileName.endsWith(ext));
          return isFont ? "assets/fonts/[name]-[hash][extname]" : "assets/[name]-[hash][extname]";
        },
        manualChunks(id: string): string | undefined {
          const localeChunk = localeChunkOf(id);
          if (localeChunk !== undefined) return localeChunk;
          const pkg = npmPackageOf(id);
          if (pkg === undefined) return undefined;
          if (REACT_CORE_PACKAGES.has(pkg)) return "react";
          if (MARKDOWN_PACKAGES.has(pkg)) return "markdown";
          if (pkg === "katex") return "katex";
          // Keep external-ui-bridge, shiki, @shikijs/*, mermaid, prosemirror-*, fortune-sheet,
          // pdfjs-dist, and xterm unassigned so dynamic imports split cleanly into lazy chunks.
          return undefined;
        },
      },
    },
  },
  worker: {
    rollupOptions: {
      output: {
        entryFileNames(chunk): string {
          // Release packaging omits preview/. The workbook parser is also used by the main app.
          const entry = chunk.facadeModuleId?.replaceAll("\\", "/");
          return entry?.includes("/ui-sidebar-documentpreview/src/client/excel/worker.ts")
            ? "assets/excel-worker-[hash].js"
            : "preview/[name]-[hash].js";
        },
      },
    },
  },
  resolve: {
    conditions: [
      (process.env.NODE_ENV ?? "production") === "development" ? "development" : "production",
      "browser",
      "import",
      "module",
      "default",
    ],
    dedupe: ["react", "react-dom", "katex"],
    alias: [
      { find: /^node:module$/, replacement: src("./src/node-module-stub.ts") },
      { find: /^bowser$/, replacement: src("./src/bowser-stub.ts") },
      {
        find: /^@excalidraw\/mermaid-to-excalidraw$/,
        replacement: src("./src/stubs/mermaid-to-excalidraw.ts"),
      },
      {
        find: /^lodash$/,
        replacement: src(
          "../../packages/client/ui-sidebar-documentpreview/src/client/excel/lodash-compat.ts",
        ),
      },
      ...katexDedupeAliases(),
      ...workspaceClientEsmAliases(),
    ],
  },
  define: {
    ...clientBuildEnvironmentDefines(process.env),
    "process.env.NODE_ENV": JSON.stringify(process.env.NODE_ENV ?? "production"),
    "process.versions.node": '"0.0.0"',
    "process.execArgv": "[]",
    "process.env.CORDIS_SHARED": "undefined",
  },
});

// Keep relative helper exported for build scripts/diagnostics.
export { relative };
