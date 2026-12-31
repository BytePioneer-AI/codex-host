/**
 * Server-side React JSX/TSX compiler for public Artifact sharing bundles.
 *
 * Mirrors the offline React 19 sandbox in `apps/web-ui` so `.jsx`/`.tsx` entries and HTML
 * entries containing `<script type="text/jsx|text/tsx|text/babel">` compile into runnable
 * static HTML + local `artifact-react-runtime.js` bundles with zero external CDN requests.
 */
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { ARTIFACT_ERROR_CODES } from "@codexhost/shared-contracts";
import {
  hasInlineJsxScript,
  isReactWebEntryPath,
  transpileJsxToJs,
} from "@codexhost/shared-contracts/artifact-jsx";
import { RpcError } from "../transport.ts";

export { hasInlineJsxScript, isReactWebEntryPath };

export const SHARED_REACT_RUNTIME_PATH = "artifact-react-runtime.js";
const MAX_REACT_MODULES = 32;

const RESOLVE_CANDIDATE_EXTENSIONS = [
  ".tsx",
  ".ts",
  ".jsx",
  ".js",
  ".json",
  "/index.tsx",
  "/index.ts",
  "/index.jsx",
  "/index.js",
] as const;

const JS_LIKE_EXT_RE = /\.(?:tsx|jsx|ts|js|mjs)$/iu;
const CSS_EXT_RE = /\.css$/iu;
const JSON_EXT_RE = /\.json$/iu;

const INLINE_JSX_SCRIPT_BLOCK_RE =
  /<script\b([^>]*\btype\s*=\s*(?:"text\/(?:jsx|tsx|babel)"|'text\/(?:jsx|tsx|babel)'|text\/(?:jsx|tsx|babel)(?=[\s>]))[^>]*)>([\s\S]*?)<\/script\s*>/giu;

const SHARE_REACT_BASE_CSS = `
:root { color-scheme: light dark; }
*, *::before, *::after { box-sizing: border-box; }
html, body {
  margin: 0;
  padding: 0;
  min-height: 100%;
  background: #ffffff;
  color: #16181d;
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif;
  line-height: 1.5;
  -webkit-font-smoothing: antialiased;
}
@media (prefers-color-scheme: dark) {
  html, body { background: #111317; color: #f1f3f7; }
}
#root { min-height: 100vh; }
button, input, select, textarea { font: inherit; color: inherit; }
.ch-art-err {
  max-width: 680px;
  margin: 32px auto;
  padding: 20px 24px;
  border-radius: 10px;
  border: 1px solid rgba(239, 68, 68, 0.4);
  background: rgba(239, 68, 68, 0.08);
}
.ch-art-err-title { font-weight: 600; font-size: 15px; margin: 0 0 8px; color: #ef4444; }
.ch-art-err-msg { margin: 0; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 13px; white-space: pre-wrap; word-break: break-word; }
`;

function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function escapeInlineScript(code: string): string {
  return code.replace(/<\/(script)/giu, "<\\/$1").replace(/<!--/gu, "<\\!--");
}

function escapeInlineStyle(css: string): string {
  return css.replace(/<\/(style)/giu, "<\\/$1");
}

function resolveArtifactRelativePath(entryPath: string, reference: string): string | null {
  const cleanRef = reference.split(/[?#]/u)[0]?.trim() ?? "";
  if (
    cleanRef.length === 0 ||
    /^(?:[a-z][a-z\d+.-]*:|[/\\])/iu.test(cleanRef) ||
    cleanRef.includes("\0")
  ) {
    return null;
  }
  const baseSegments = entryPath.split("/").slice(0, -1);
  const stack = [...baseSegments];
  for (const seg of cleanRef.split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") {
      if (stack.length === 0) return null;
      stack.pop();
    } else {
      stack.push(seg);
    }
  }
  return stack.length > 0 ? stack.join("/") : null;
}

function buildRelativeCandidates(resolvedPath: string): string[] {
  const candidates = [resolvedPath];
  const lastSeg = resolvedPath.split("/").pop() ?? "";
  if (!lastSeg.includes(".")) {
    for (const ext of RESOLVE_CANDIDATE_EXTENSIONS) {
      candidates.push(`${resolvedPath}${ext}`);
    }
  } else if (/\.js$/iu.test(resolvedPath)) {
    const stem = resolvedPath.slice(0, -3);
    candidates.push(`${stem}.tsx`, `${stem}.ts`, `${stem}.jsx`);
  }
  return candidates;
}

export type ReadShareArtifactTextFile = (resolvedPath: string) => Promise<string | null>;

interface CollectedReactBundle {
  readonly entryKey: string;
  readonly modules: ReadonlyMap<string, string>;
  readonly aliases: ReadonlyMap<string, ReadonlyMap<string, string>>;
  readonly stylesheets: readonly string[];
}

async function readRelativeWithCandidates(
  fromPath: string,
  specifier: string,
  readText: ReadShareArtifactTextFile,
): Promise<{ readonly resolvedPath: string; readonly text: string } | null> {
  const base = resolveArtifactRelativePath(fromPath, specifier);
  if (base === null) return null;
  for (const candidate of buildRelativeCandidates(base)) {
    const text = await readText(candidate);
    if (text !== null) return { resolvedPath: candidate, text };
  }
  return null;
}

async function collectReactModuleGraph(options: {
  readonly entryPath: string;
  readonly entryCode: string;
  readonly readText: ReadShareArtifactTextFile;
}): Promise<CollectedReactBundle> {
  const modules = new Map<string, string>();
  const aliases = new Map<string, Map<string, string>>();
  const stylesheets: string[] = [];
  const seenCss = new Set<string>();
  const queue: Array<{ readonly path: string; readonly code: string }> = [
    { path: options.entryPath, code: options.entryCode },
  ];

  while (queue.length > 0) {
    const current = queue.shift()!;
    if (modules.has(current.path)) continue;
    if (modules.size >= MAX_REACT_MODULES) {
      throw new RpcError(
        ARTIFACT_ERROR_CODES.TOO_LARGE,
        `React artifact exceeds maximum of ${String(MAX_REACT_MODULES)} local modules.`,
      );
    }

    const currentAliases = new Map<string, string>();
    aliases.set(current.path, currentAliases);

    if (JSON_EXT_RE.test(current.path)) {
      const parsed: unknown = JSON.parse(current.code);
      modules.set(current.path, `__module.exports = ${JSON.stringify(parsed)};`);
      continue;
    }

    const transpiled = transpileJsxToJs(current.code, current.path);
    modules.set(current.path, transpiled.code);

    for (const specifier of transpiled.imports) {
      if (!specifier.startsWith("./") && !specifier.startsWith("../")) continue;
      const loaded = await readRelativeWithCandidates(current.path, specifier, options.readText);
      if (loaded === null) continue;
      if (CSS_EXT_RE.test(loaded.resolvedPath)) {
        if (!seenCss.has(loaded.resolvedPath)) {
          seenCss.add(loaded.resolvedPath);
          stylesheets.push(loaded.text);
        }
        currentAliases.set(specifier, loaded.resolvedPath);
        if (!modules.has(loaded.resolvedPath)) {
          modules.set(loaded.resolvedPath, "/* stylesheet inlined */");
        }
        continue;
      }
      if (JS_LIKE_EXT_RE.test(loaded.resolvedPath) || JSON_EXT_RE.test(loaded.resolvedPath)) {
        currentAliases.set(specifier, loaded.resolvedPath);
        if (!modules.has(loaded.resolvedPath)) {
          queue.push({ path: loaded.resolvedPath, code: loaded.text });
        }
      }
    }
  }

  return { entryKey: options.entryPath, modules, aliases, stylesheets };
}

function buildModuleRegistryScript(bundle: CollectedReactBundle): string {
  const moduleEntries: string[] = [];
  for (const [modPath, modCode] of bundle.modules.entries()) {
    moduleEntries.push(
      `${JSON.stringify(modPath)}: function(__require, __exports, __module) {\n${modCode}\n}`,
    );
  }
  const aliasObj: Record<string, Record<string, string>> = {};
  for (const [fromPath, map] of bundle.aliases.entries()) {
    aliasObj[fromPath] = Object.fromEntries(map.entries());
  }

  return `
var __rt = globalThis.__CODEXHOST_REACT__;
if (!__rt || !__rt.React || !__rt.ReactDOMClient) {
  throw new Error("Offline React 19 runtime failed to initialize");
}
window.React = __rt.React;
window.ReactDOM = __rt.ReactDOMClient;
var __modules = {
${moduleEntries.join(",\n")}
};
var __aliases = ${JSON.stringify(aliasObj)};
var __cache = Object.create(null);
function __makeRequire(fromPath) {
  return function __require(spec) {
    if (spec === "react") return __rt.React;
    if (spec === "react-dom") return __rt.ReactDOMClient;
    if (spec === "react-dom/client") return __rt.ReactDOMClient;
    if (spec === "react/jsx-runtime" || spec === "react/jsx-dev-runtime") return __rt.ReactJsxRuntime;
    var resolved = (__aliases[fromPath] && __aliases[fromPath][spec]) || spec;
    if (Object.prototype.hasOwnProperty.call(__cache, resolved)) {
      return __cache[resolved].exports;
    }
    var factory = __modules[resolved];
    if (typeof factory !== "function") {
      throw new Error('Cannot resolve module "' + spec + '" from "' + fromPath + '"');
    }
    var mod = { exports: {} };
    __cache[resolved] = mod;
    factory(__makeRequire(resolved), mod.exports, mod);
    return mod.exports;
  };
}
`;
}

export function loadDefaultReactRuntimeBytes(explicitDistDir?: string): Buffer {
  const candidates = [
    ...(explicitDistDir ? [resolve(explicitDistDir, SHARED_REACT_RUNTIME_PATH)] : []),
    resolve(
      import.meta.dirname,
      "../../../../apps/web-ui/apps/web/dist",
      SHARED_REACT_RUNTIME_PATH,
    ),
    resolve(import.meta.dirname, "../../../../apps/web-ui/dist", SHARED_REACT_RUNTIME_PATH),
    resolve(import.meta.dirname, "../../web", SHARED_REACT_RUNTIME_PATH),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return readFileSync(candidate);
    }
  }
  throw new RpcError(
    ARTIFACT_ERROR_CODES.SHARE_PROVIDER_ERROR,
    "Offline React runtime (artifact-react-runtime.js) is unavailable for sharing JSX/TSX artifacts.",
  );
}

/** Compile a `.jsx`/`.tsx` web artifact into a standalone runnable `index.html`. */
export async function compileSharedReactEntryHtml(options: {
  readonly title: string;
  readonly entryPath: string;
  readonly entryCode: string;
  readonly runtimeSrc: string;
  readonly readText: ReadShareArtifactTextFile;
}): Promise<string> {
  const bundle = await collectReactModuleGraph({
    entryPath: options.entryPath,
    entryCode: options.entryCode,
    readText: options.readText,
  });
  const extraStyles = bundle.stylesheets
    .map((css) => `<style>${escapeInlineStyle(css)}</style>`)
    .join("\n");
  const registryScript = buildModuleRegistryScript(bundle);
  const bootstrap = `(function(){
function renderFatalError(title, detail) {
  var rootEl = document.getElementById("root") || document.body;
  if (!rootEl) return;
  rootEl.textContent = "";
  var box = document.createElement("div");
  box.className = "ch-art-err";
  var h = document.createElement("div");
  h.className = "ch-art-err-title";
  h.textContent = title;
  var pre = document.createElement("pre");
  pre.className = "ch-art-err-msg";
  pre.textContent = detail;
  box.appendChild(h);
  box.appendChild(pre);
  rootEl.appendChild(box);
}
try {
${registryScript}
  var React = __rt.React;
  var createRoot = __rt.ReactDOMClient.createRoot;
  class ArtifactErrorBoundary extends React.Component {
    constructor(props) { super(props); this.state = { error: null }; }
    static getDerivedStateFromError(error) { return { error: error || new Error("Render error") }; }
    render() {
      if (this.state.error) {
        return React.createElement("div", { className: "ch-art-err", role: "alert" },
          React.createElement("div", { className: "ch-art-err-title" }, "React Render Error"),
          React.createElement("pre", { className: "ch-art-err-msg" }, String(this.state.error.message || this.state.error))
        );
      }
      return this.props.children;
    }
  }
  function resolveEntryComponent(exp) {
    if (!exp) return null;
    if (typeof exp === "function") return exp;
    if (typeof exp === "object") {
      if (typeof exp.default === "function" || (exp.default && typeof exp.default === "object" && exp.default.$$typeof)) return exp.default;
      if (typeof exp.App === "function" || (exp.App && typeof exp.App === "object" && exp.App.$$typeof)) return exp.App;
      var keys = Object.keys(exp);
      for (var i = 0; i < keys.length; i += 1) {
        var k = keys[i];
        if (k && k[0] >= "A" && k[0] <= "Z" && typeof exp[k] === "function") return exp[k];
      }
    }
    return null;
  }
  var entryExports = __makeRequire(${JSON.stringify(bundle.entryKey)})(${JSON.stringify(bundle.entryKey)});
  var rootEl = document.getElementById("root") || document.body.appendChild(Object.assign(document.createElement("div"), { id: "root" }));
  var Component = resolveEntryComponent(entryExports);
  if (Component) {
    createRoot(rootEl).render(React.createElement(ArtifactErrorBoundary, null, React.createElement(Component, null)));
  } else if (rootEl.childNodes.length === 0) {
    renderFatalError("React Entry Export Missing", "Entry file did not export a React component.");
  }
} catch (err) {
  renderFatalError("React Artifact Error", err && err.message ? err.message : String(err));
}
})();`;

  return [
    "<!doctype html>",
    '<html lang="en">',
    "<head>",
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    `<title>${escapeHtml(options.title)}</title>`,
    `<style id="codexhost-artifact-react-base">${SHARE_REACT_BASE_CSS}</style>`,
    extraStyles,
    "</head>",
    "<body>",
    '<div id="root"></div>',
    `<script src="${escapeHtml(options.runtimeSrc)}"></script>`,
    `<script>${escapeInlineScript(bootstrap)}</script>`,
    "</body>",
    "</html>",
  ]
    .filter((line) => line.length > 0)
    .join("\n");
}

/** Transpile inline `<script type="text/jsx|text/tsx|text/babel">` blocks inside an HTML share entry. */
export async function compileSharedInlineJsxHtml(options: {
  readonly html: string;
  readonly entryPath: string;
  readonly runtimeSrc: string;
  readonly readText: ReadShareArtifactTextFile;
}): Promise<string> {
  const relativeModules = new Map<string, string>();
  const relativeAliases = new Map<string, Map<string, string>>();
  const extraStylesheets: string[] = [];
  const rootAliases = new Map<string, string>();
  relativeAliases.set(options.entryPath, rootAliases);

  const matches: Array<{
    readonly fullMatch: string;
    readonly index: number;
    readonly attrs: string;
    readonly body: string;
  }> = [];

  INLINE_JSX_SCRIPT_BLOCK_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = INLINE_JSX_SCRIPT_BLOCK_RE.exec(options.html)) !== null) {
    matches.push({
      fullMatch: match[0],
      index: match.index,
      attrs: match[1] ?? "",
      body: match[2] ?? "",
    });
  }
  if (matches.length === 0) return options.html;

  const transpiledBlocks: string[] = [];
  for (let idx = 0; idx < matches.length; idx += 1) {
    const item = matches[idx]!;
    const isTsx = /text\/tsx/iu.test(item.attrs);
    const virtualName = `${options.entryPath}.inline-${String(idx)}.${isTsx ? "tsx" : "jsx"}`;
    const transpiled = transpileJsxToJs(item.body, virtualName);

    for (const specifier of transpiled.imports) {
      if (!specifier.startsWith("./") && !specifier.startsWith("../")) continue;
      const loaded = await readRelativeWithCandidates(
        options.entryPath,
        specifier,
        options.readText,
      );
      if (loaded === null) continue;
      rootAliases.set(specifier, loaded.resolvedPath);
      if (!relativeModules.has(loaded.resolvedPath)) {
        const subBundle = await collectReactModuleGraph({
          entryPath: loaded.resolvedPath,
          entryCode: loaded.text,
          readText: options.readText,
        });
        for (const [k, v] of subBundle.modules) relativeModules.set(k, v);
        for (const [k, v] of subBundle.aliases) relativeAliases.set(k, new Map(v));
        extraStylesheets.push(...subBundle.stylesheets);
      }
    }
    transpiledBlocks.push(transpiled.code);
  }

  const registryScript = buildModuleRegistryScript({
    entryKey: options.entryPath,
    modules: relativeModules,
    aliases: relativeAliases,
    stylesheets: extraStylesheets,
  });
  const preamble = [
    ...extraStylesheets.map((css) => `<style>${escapeInlineStyle(css)}</style>`),
    `<script src="${escapeHtml(options.runtimeSrc)}"></script>`,
    `<script>(function(){${escapeInlineScript(registryScript)}window.__chInlineRequire=__makeRequire(${JSON.stringify(options.entryPath)});})();</script>`,
  ].join("\n");

  let result = "";
  let cursor = 0;
  for (let idx = 0; idx < matches.length; idx += 1) {
    const item = matches[idx]!;
    result += options.html.slice(cursor, item.index);
    const blockCode = `(function(){var __require=window.__chInlineRequire;var __exports={};var __module={exports:__exports};\n${transpiledBlocks[idx]!}\n})();`;
    result += `<script>${escapeInlineScript(blockCode)}</script>`;
    cursor = item.index + item.fullMatch.length;
  }
  result += options.html.slice(cursor);

  const headCloseIdx = result.search(/<\/head\s*>/iu);
  if (headCloseIdx >= 0) {
    return `${result.slice(0, headCloseIdx)}\n${preamble}\n${result.slice(headCloseIdx)}`;
  }
  return `${preamble}\n${result}`;
}
