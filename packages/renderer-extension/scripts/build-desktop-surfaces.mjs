/**
 * Build the single-source React Group Chats & Roles bundle for Codex Desktop Shadow DOM.
 * Compiles `apps/web-ui/packages/client/ui-codexhost/src/client/desktop-surfaces/entry.tsx`
 * into a self-contained IIFE (`dist/desktop-surfaces.js`) with Shadow-DOM-ready CSS inlined.
 */
import { readdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import react from "@vitejs/plugin-react";
import { build as viteBuild } from "vite";

const CSS_PLACEHOLDER = "__CODEXHOST_DESKTOP_SURFACES_CSS_PLACEHOLDER__";
const DOCUMENT_CSS_PLACEHOLDER = "__CODEXHOST_DESKTOP_SURFACES_DOCUMENT_CSS_PLACEHOLDER__";
const BUILTIN_AVATARS_PLACEHOLDER = "__CODEXHOST_DESKTOP_BUILTIN_ROLE_AVATARS__";
const BUILTIN_GROUP_AVATARS_PLACEHOLDER = "__CODEXHOST_DESKTOP_BUILTIN_GROUP_AVATARS__";
const CODEX_ICON_PLACEHOLDER = "__CODEXHOST_DESKTOP_CODEX_ICON_DATA_URL__";

const VIRTUAL_STUBS = {
  "\0desktop-stub-node-module":
    "export const createRequire = () => () => { throw new Error('Unavailable in browser'); };",
};

function desktopSurfacesStubsPlugin() {
  return {
    name: "codexhost-desktop-surfaces-stubs",
    enforce: "pre",
    resolveId(id) {
      if (id === "node:module") return "\0desktop-stub-node-module";
      return null;
    },
    load(id) {
      if (Object.hasOwn(VIRTUAL_STUBS, id)) return VIRTUAL_STUBS[id];
      return null;
    },
    transform(code, id) {
      // Chromium/Electron always supports woff2; drop redundant woff/ttf fallbacks from KaTeX CSS
      // so Vite does not inline multi-megabyte legacy font duplicates into the IIFE bundle.
      if (id.endsWith("katex/dist/katex.min.css")) {
        return {
          code: code.replace(
            /,url\([^)]+\.woff\)\s*format\("woff"\),url\([^)]+\.ttf\)\s*format\("truetype"\)/gu,
            "",
          ),
          map: null,
        };
      }
      return null;
    },
  };
}

function extractDocumentFontFaces(rawCss) {
  const fontFaces = [];
  const shadowCss = rawCss.replace(/@font-face\s*\{[^}]*\}/gu, (block) => {
    fontFaces.push(block);
    return "";
  });
  return { documentCss: fontFaces.join("\n"), shadowCss };
}

function stripCssComments(css) {
  return css.replace(/\/\*[\s\S]*?\*\//gu, "");
}

function transformCssForShadowDom(rawCss) {
  const withoutComments = stripCssComments(rawCss).replace(/@charset\s+"[^"]+";/gu, "");
  return withoutComments
    .replace(
      /html\[[^\]]+\](?::not\([^)]+\))?\s+body\[data-ds-dark-theme\]/gu,
      ":host([data-ds-dark-theme])",
    )
    .replace(/html\[[^\]]+\](?::not\([^)]+\))?\s+body\b/gu, ":host")
    .replace(/body\[data-ds-dark-theme\]/gu, ":host([data-ds-dark-theme])")
    .replace(/:root\b/gu, ":host")
    .replace(/(^|[{},;\n\r\t ])body(?=[\s{,:.[])/gu, "$1:host");
}

const SHADOW_BASE_RESET = `
:host {
  box-sizing: border-box;
  font-family: var(--dsw-font-family);
  font-size: 14px;
  line-height: 1.5;
  color: var(--dsw-alias-label-primary);
  background: var(--dsw-alias-bg-layer-1);
  -webkit-font-smoothing: antialiased;
  text-rendering: optimizeLegibility;
}
:host([data-codexhost-inherit-desktop-surface]) {
  --codexhost-resolved-surface-bg: var(
    --codexhost-desktop-surface-bg,
    var(
      --app-color-background-surface,
      var(
        --color-token-main-surface-primary,
        var(--color-background-default, var(--dsw-static-neutral-bluish-00))
      )
    )
  );
  --codexhost-resolved-elevated-bg: var(
    --codexhost-desktop-elevated-bg,
    var(
      --app-color-background-elevated-primary-opaque,
      var(--codexhost-resolved-surface-bg)
    )
  );
  --dsw-alias-bg-base: var(--codexhost-resolved-surface-bg);
  --dsw-alias-bg-layer-1: var(--codexhost-resolved-surface-bg);
  --dsw-alias-bg-layer-2: var(--codexhost-resolved-elevated-bg);
  --dsw-alias-bg-layer-3: var(--codexhost-resolved-elevated-bg);
  --dsw-alias-bg-module-platform: var(
    --codexhost-desktop-panel-bg,
    var(
      --color-background-panel,
      color-mix(in srgb, var(--dsw-alias-label-primary) 4%, var(--codexhost-resolved-surface-bg))
    )
  );
  --dsw-alias-bg-overlay: color-mix(
    in srgb,
    var(--dsw-alias-label-primary) 9%,
    var(--codexhost-resolved-surface-bg)
  );
  --dsw-specific-input-major: var(--codexhost-resolved-elevated-bg);
  --dsw-specific-sidebar-fill: var(
    --codexhost-desktop-sidebar-bg,
    var(
      --app-color-background-surface-under,
      var(
        --color-token-side-bar-background,
        var(--color-background-sidebar, var(--dsw-static-neutral-bluish-50))
      )
    )
  );
}
:host([data-codexhost-inherit-desktop-surface][data-ds-dark-theme]) {
  --codexhost-resolved-surface-bg: var(
    --codexhost-desktop-surface-bg,
    var(
      --app-color-background-surface,
      var(
        --color-token-main-surface-primary,
        var(--color-background-default, var(--dsw-static-neutral-bluish-950))
      )
    )
  );
  --codexhost-resolved-elevated-bg: var(
    --codexhost-desktop-elevated-bg,
    var(
      --app-color-background-elevated-primary-opaque,
      var(--codexhost-desktop-surface-bg, var(--dsw-static-neutral-bluish-850))
    )
  );
  --dsw-alias-bg-base: var(--codexhost-resolved-surface-bg);
  --dsw-alias-bg-layer-1: var(
    --codexhost-desktop-surface-bg,
    var(
      --app-color-background-surface,
      var(
        --color-token-main-surface-primary,
        var(--color-background-default, var(--dsw-static-neutral-bluish-875))
      )
    )
  );
  --dsw-alias-bg-layer-2: var(--codexhost-resolved-elevated-bg);
  --dsw-alias-bg-layer-3: var(
    --codexhost-desktop-elevated-bg,
    var(
      --app-color-background-elevated-primary-opaque,
      var(--codexhost-desktop-surface-bg, var(--dsw-static-neutral-bluish-800))
    )
  );
  --dsw-alias-bg-module-platform: var(
    --codexhost-desktop-panel-bg,
    var(
      --color-background-panel,
      color-mix(in srgb, var(--dsw-alias-label-primary) 7%, var(--codexhost-resolved-surface-bg))
    )
  );
  --dsw-alias-bg-overlay: color-mix(
    in srgb,
    var(--dsw-alias-label-primary) 12%,
    var(--codexhost-resolved-surface-bg)
  );
  --dsw-specific-input-major: var(--codexhost-resolved-elevated-bg);
  --dsw-specific-sidebar-fill: var(
    --codexhost-desktop-sidebar-bg,
    var(
      --app-color-background-surface-under,
      var(
        --color-token-side-bar-background,
        var(--color-background-sidebar, var(--dsw-static-neutral-bluish-950))
      )
    )
  );
}
*, *::before, *::after {
  box-sizing: border-box;
}
button, input, textarea, select {
  font: inherit;
  color: inherit;
}
`;

async function loadBuiltinWebpAvatars(dirPath) {
  const avatarFiles = (await readdir(dirPath)).filter((f) => f.endsWith(".webp")).sort();
  const builtinAvatarsMap = {};
  for (const file of avatarFiles) {
    const id = file.slice(0, -".webp".length);
    const bytes = await readFile(path.resolve(dirPath, file));
    builtinAvatarsMap[id] = `data:image/webp;base64,${bytes.toString("base64")}`;
  }
  return builtinAvatarsMap;
}

export async function loadBuiltinRoleAvatars(packageRoot) {
  const repoRoot = path.resolve(packageRoot, "../..");
  return loadBuiltinWebpAvatars(
    path.resolve(repoRoot, "apps/web-ui/apps/web/public/role-avatars/builtin"),
  );
}

export async function loadBuiltinGroupAvatars(packageRoot) {
  const repoRoot = path.resolve(packageRoot, "../..");
  return loadBuiltinWebpAvatars(
    path.resolve(repoRoot, "apps/web-ui/apps/web/public/group-avatars/builtin"),
  );
}

export async function buildDesktopSurfaces(packageRoot, options = {}) {
  const { inlineBuiltinAvatars = true, inlineBuiltinGroupAvatars = true } = options;
  const repoRoot = path.resolve(packageRoot, "../..");
  const webUiRoot = path.resolve(repoRoot, "apps/web-ui");
  const entryPath = path.resolve(
    webUiRoot,
    "packages/client/ui-codexhost/src/client/desktop-surfaces/entry.tsx",
  );
  const themeStylesDir = path.resolve(webUiRoot, "packages/client/ui-theme/src/styles");
  const tempOutDir = path.resolve(packageRoot, "dist/.desktop-surfaces-tmp");
  const outFile = path.resolve(packageRoot, "dist/desktop-surfaces.js");

  await rm(tempOutDir, { recursive: true, force: true });

  await viteBuild({
    configFile: false,
    root: webUiRoot,
    logLevel: "warn",
    plugins: [desktopSurfacesStubsPlugin(), react()],
    resolve: {
      dedupe: ["react", "react-dom"],
    },
    define: {
      "process.env.NODE_ENV": '"production"',
      __DESKTOP_SURFACES_CSS__: JSON.stringify(CSS_PLACEHOLDER),
      __DESKTOP_SURFACES_DOCUMENT_CSS__: JSON.stringify(DOCUMENT_CSS_PLACEHOLDER),
      __DESKTOP_BUILTIN_ROLE_AVATARS__: BUILTIN_AVATARS_PLACEHOLDER,
      __DESKTOP_BUILTIN_GROUP_AVATARS__: BUILTIN_GROUP_AVATARS_PLACEHOLDER,
      __DESKTOP_CODEX_ICON_DATA_URL__: JSON.stringify(CODEX_ICON_PLACEHOLDER),
    },
    build: {
      outDir: tempOutDir,
      emptyOutDir: true,
      target: "es2022",
      minify: "esbuild",
      sourcemap: false,
      cssCodeSplit: false,
      assetsInlineLimit: 100_000_000,
      lib: {
        entry: entryPath,
        name: "CodexHostDesktopSurfaces",
        formats: ["iife"],
        fileName: () => "desktop-surfaces.js",
      },
      rollupOptions: {
        output: {
          assetFileNames: (asset) =>
            asset.names?.[0]?.endsWith(".css") ? "style.css" : "[name][extname]",
        },
      },
    },
  });

  const themeFiles = [
    "base.css",
    "design-platform.css",
    "gradient-shadow-text.css",
    "focus.css",
    "scrollbar.css",
    "shiki.css",
  ];
  const themeCssParts = await Promise.all(
    themeFiles.map((file) => readFile(path.resolve(themeStylesDir, file), "utf8")),
  );
  let componentCss;
  try {
    componentCss = await readFile(path.resolve(tempOutDir, "style.css"), "utf8");
  } catch {
    // Fallback when Vite names CSS after the entry.
    try {
      componentCss = await readFile(path.resolve(tempOutDir, "desktop-surfaces.css"), "utf8");
    } catch {
      componentCss = "";
    }
  }

  const { documentCss, shadowCss: componentShadowCss } = extractDocumentFontFaces(componentCss);

  const combinedShadowCss = [
    ...themeCssParts.map(transformCssForShadowDom),
    SHADOW_BASE_RESET,
    transformCssForShadowDom(componentShadowCss),
  ].join("\n");

  const builtinAvatarsMap = inlineBuiltinAvatars ? await loadBuiltinRoleAvatars(packageRoot) : {};
  const builtinGroupAvatarsMap = inlineBuiltinGroupAvatars
    ? await loadBuiltinGroupAvatars(packageRoot)
    : {};
  const codexPngBytes = await readFile(path.resolve(webUiRoot, "apps/web/public/codex.png"));
  const codexIconDataUrl = `data:image/png;base64,${codexPngBytes.toString("base64")}`;

  const builtJs = await readFile(path.resolve(tempOutDir, "desktop-surfaces.js"), "utf8");
  const placeholderLiteral = JSON.stringify(CSS_PLACEHOLDER);
  const docCssPlaceholderLiteral = JSON.stringify(DOCUMENT_CSS_PLACEHOLDER);
  if (!builtJs.includes(placeholderLiteral) || !builtJs.includes(docCssPlaceholderLiteral)) {
    throw new Error("Desktop surfaces build lost CSS placeholder");
  }
  const finalJs = builtJs
    .replaceAll(placeholderLiteral, () => JSON.stringify(combinedShadowCss))
    .replaceAll(docCssPlaceholderLiteral, () => JSON.stringify(documentCss))
    .replaceAll(BUILTIN_AVATARS_PLACEHOLDER, () => JSON.stringify(builtinAvatarsMap))
    .replaceAll(BUILTIN_GROUP_AVATARS_PLACEHOLDER, () => JSON.stringify(builtinGroupAvatarsMap))
    .replaceAll(JSON.stringify(CODEX_ICON_PLACEHOLDER), () => JSON.stringify(codexIconDataUrl));
  if (
    finalJs.includes(CSS_PLACEHOLDER) ||
    finalJs.includes(DOCUMENT_CSS_PLACEHOLDER) ||
    finalJs.includes(BUILTIN_AVATARS_PLACEHOLDER) ||
    finalJs.includes(BUILTIN_GROUP_AVATARS_PLACEHOLDER) ||
    finalJs.includes(CODEX_ICON_PLACEHOLDER)
  ) {
    throw new Error("Desktop surfaces build left unreplaced placeholder tokens");
  }
  await writeFile(outFile, finalJs, "utf8");
  await rm(tempOutDir, { recursive: true, force: true });
  return finalJs;
}
