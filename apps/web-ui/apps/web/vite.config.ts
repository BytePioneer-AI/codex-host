import { createHash } from "node:crypto";
import { existsSync, globSync, readFileSync, statSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";
import type { Alias, Plugin } from "vite";
import react from "@vitejs/plugin-react";
import { clientBuildEnvironmentDefines } from "../../scripts/client-build-environment.ts";
import { productWebBundleIsolation } from "./product-isolation.ts";
import { splitBilingualLocales } from "./locale-split-plugin.ts";

const src = (rel: string): string => fileURLToPath(new URL(rel, import.meta.url));
const WEB_UI_ROOT = src("../..");
const REPO_ROOT = src("../../../..");
const STANDALONE_ERROR =
  "apps/web is not a standalone application: bare Vite cannot inject window.__DSH_BOOT__. " +
  "From a repository checkout, run `pnpm dsh web`; an installed package uses `dsh web`. " +
  "For client-plugin HMR, run `pnpm run dev:web`, which starts `dsh web` and the rebuild watchers together.";
const DEFAULT_CLIENT_TITLE = "DSH Local Build";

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
      return html.replace("<title>DSH Local Build</title>", `<title>${title}</title>`);
    },
  };
}

/** Keep the redistribution license beside the bundled brand font. */
function brandFontLicense(): Plugin {
  return {
    name: "dsh-brand-font-license",
    async generateBundle() {
      this.emitFile({
        type: "asset",
        fileName: "assets/fonts/Montserrat-OFL.txt",
        source: await readFile(src("../../packages/client/ui-theme/src/styles/Montserrat-OFL.txt")),
      });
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
 * Strip legacy `.woff` and `.ttf` `@font-face` entries from KaTeX stylesheets so
 * modern browsers (`target: "es2022"`) ship only compressed `.woff2` math fonts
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

/** Resolve single canonical KaTeX installation to prevent duplicate copies via mermaid. */
function katexDedupeAliases(): Alias[] {
  const rootKatexMjs = resolve(REPO_ROOT, "node_modules/katex/dist/katex.mjs");
  const rootKatexMinCss = resolve(REPO_ROOT, "node_modules/katex/dist/katex.min.css");
  const rootKatexCss = resolve(REPO_ROOT, "node_modules/katex/dist/katex.css");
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
  plugins: [
    rejectStandaloneServe(),
    clientDocumentTitle(),
    brandFontLicense(),
    stripLegacyKatexFonts(),
    splitBilingualLocales(),
    react(),
    productWebBundleIsolation(WEB_UI_ROOT, src(".")),
    emitSriAndIntegrityManifest(),
  ],
  build: {
    target: "es2022",
    sourcemap: true,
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
          if (
            id.includes("?dsh-locale=zh") ||
            id.endsWith("/packages/client/locale/src/locales/zh.ts")
          ) {
            return "locale-zh";
          }
          if (
            id.includes("?dsh-locale=en") ||
            id.endsWith("/packages/client/locale/src/locales/en.ts")
          ) {
            return "locale-en";
          }
          const pkg = npmPackageOf(id);
          if (pkg === undefined) return undefined;
          if (REACT_CORE_PACKAGES.has(pkg)) return "react";
          if (MARKDOWN_PACKAGES.has(pkg)) return "markdown";
          // Keep katex, shiki, @shikijs/*, mermaid, lexical, fortune-sheet, pdfjs-dist,
          // and xterm unassigned so dynamic imports split cleanly into lazy chunks.
          return undefined;
        },
      },
    },
  },
  worker: {
    rollupOptions: { output: { entryFileNames: "preview/[name]-[hash].js" } },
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
