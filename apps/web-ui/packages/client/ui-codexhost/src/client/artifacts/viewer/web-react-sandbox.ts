/**
 * Offline React 19 sandbox assembler for `.jsx` / `.tsx` Web Artifacts and HTML with inline JSX scripts.
 *
 * - Lazily imports the Vite-bundled React 19 runtime chunk under `/assets/` (zero main-bundle bloat,
 *   zero external CDN, works across local Web, Desktop Shell, Relay v2, subpath proxies, PWA, and dev)
 * - Falls back to a content-validated fetch of `/artifact-react-runtime.js` outside Vite builds
 * - Recursively loads and transpiles relative local modules (`.tsx/.jsx/.ts/.js/.json/.css`, max 32, cycle-safe)
 * - Generates a self-contained HTML shell with CodexHost `--dsw-*` theme adaptation and an `ErrorBoundary`
 *   that reports render errors back to the host's fix-in-chat banner
 */
import { resolveArtifactRelativePath } from "./web-artifact-path.ts";
import { decodeText } from "./web-html-pack.ts";
import { transpileJsxToJs } from "./web-jsx-transpiler.ts";

export { resolveArtifactRelativePath };
export const ARTIFACT_REACT_RUNTIME_URL = "/artifact-react-runtime.js";
const MAX_REACT_MODULES = 32;

const HTML_CONTENT_TYPE_RE = /\b(?:text\/html|application\/xhtml\+xml)\b/iu;
const HTML_BODY_PREFIX_RE = /^(?:\uFEFF)?\s*(?:<!doctype\b|<html\b|<\?xml\b|<)/iu;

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

type ReactRuntimeChunkLoader = () => Promise<{
  readonly ARTIFACT_REACT_RUNTIME_CODE?: string | null;
}>;

const defaultRuntimeChunkLoader: ReactRuntimeChunkLoader = () =>
  import("./web-react-runtime-chunk.ts");

let runtimeChunkLoader: ReactRuntimeChunkLoader = defaultRuntimeChunkLoader;
let cachedRuntimeSource: string | null = null;
let inflightRuntimePromise: Promise<string> | null = null;

/** Inject or clear the offline React runtime script source in unit tests. */
export function setArtifactReactRuntimeSourceForTest(code: string | null): void {
  cachedRuntimeSource = code;
  inflightRuntimePromise = null;
  if (code === null) {
    runtimeChunkLoader = defaultRuntimeChunkLoader;
  }
}

/** Override or restore the dynamic Vite runtime chunk loader in unit tests. */
export function setArtifactReactRuntimeLoaderForTest(loader: ReactRuntimeChunkLoader | null): void {
  runtimeChunkLoader = loader ?? defaultRuntimeChunkLoader;
  cachedRuntimeSource = null;
  inflightRuntimePromise = null;
}

function validateReactRuntimeSource(
  source: string,
  label: string,
  contentType?: string | null,
): string {
  if (contentType && HTML_CONTENT_TYPE_RE.test(contentType)) {
    throw new Error(
      `Offline React runtime (${label}) returned HTML instead of JavaScript (Content-Type: ${contentType})`,
    );
  }
  if (source.trim().length === 0) {
    throw new Error(`Offline React runtime (${label}) returned empty content`);
  }
  if (HTML_BODY_PREFIX_RE.test(source)) {
    throw new Error(`Offline React runtime (${label}) returned HTML/markup instead of JavaScript`);
  }
  return source;
}

/** Lazily load and memory-cache the offline React 19 runtime on first React/JSX artifact open. */
export async function loadArtifactReactRuntimeSource(signal?: AbortSignal): Promise<string> {
  if (cachedRuntimeSource !== null) return cachedRuntimeSource;
  if (signal?.aborted) {
    throw new DOMException("Aborted", "AbortError");
  }
  if (inflightRuntimePromise === null) {
    inflightRuntimePromise = (async () => {
      let chunkCode: string | null | undefined;
      try {
        const chunkModule = await runtimeChunkLoader();
        chunkCode = chunkModule?.ARTIFACT_REACT_RUNTIME_CODE;
      } catch {
        // Dynamic chunk import failed (e.g. stale cache or transient error); fall back to fetch.
        chunkCode = undefined;
      }
      if (typeof chunkCode === "string") {
        const validated = validateReactRuntimeSource(chunkCode, "bundled chunk");
        cachedRuntimeSource = validated;
        return validated;
      }
      if (typeof fetch !== "function") {
        throw new Error(
          `Offline React runtime (${ARTIFACT_REACT_RUNTIME_URL}) is unavailable because fetch is not defined`,
        );
      }
      const response = await fetch(ARTIFACT_REACT_RUNTIME_URL);
      if (!response.ok) {
        throw new Error(
          `Failed to load offline React runtime (${ARTIFACT_REACT_RUNTIME_URL}): HTTP ${String(response.status)}`,
        );
      }
      const contentType = response.headers?.get("content-type") ?? null;
      const text = await response.text();
      const validated = validateReactRuntimeSource(text, ARTIFACT_REACT_RUNTIME_URL, contentType);
      cachedRuntimeSource = validated;
      return validated;
    })().catch((error: unknown) => {
      inflightRuntimePromise = null;
      if (error instanceof Error) throw error;
      throw new Error(
        `Failed to load offline React runtime (${ARTIFACT_REACT_RUNTIME_URL}): ${String(error)}`,
      );
    });
  }
  const result = await inflightRuntimePromise;
  if (signal?.aborted) {
    throw new DOMException("Aborted", "AbortError");
  }
  return result;
}

/** Escape JS code for safe embedding inside an inline `<script>...</script>` tag. */
export function escapeInlineScript(code: string): string {
  return code.replace(/<\/(script)/giu, "<\\/$1").replace(/<!--/gu, "<\\!--");
}

function escapeInlineStyle(css: string): string {
  return css.replace(/<\/(style)/giu, "<\\/$1");
}

export type ReadArtifactRelativeBytes = (
  resolvedPath: string,
  signal: AbortSignal,
) => Promise<Uint8Array<ArrayBuffer>>;

interface CollectedReactBundle {
  readonly entryKey: string;
  readonly modules: ReadonlyMap<string, string>;
  readonly aliases: ReadonlyMap<string, ReadonlyMap<string, string>>;
  readonly stylesheets: readonly string[];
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

async function readRelativeWithCandidates(
  fromPath: string,
  specifier: string,
  readRelativeFile: ReadArtifactRelativeBytes,
  signal: AbortSignal,
): Promise<{ readonly resolvedPath: string; readonly text: string } | null> {
  const baseResolved = resolveArtifactRelativePath(fromPath, specifier);
  if (baseResolved === null) {
    throw new Error(`Unsafe relative import "${specifier}" from "${fromPath}"`);
  }
  const candidates = buildRelativeCandidates(baseResolved);
  for (const candidate of candidates) {
    signal.throwIfAborted();
    try {
      const bytes = await readRelativeFile(candidate, signal);
      return { resolvedPath: candidate, text: decodeText(bytes) };
    } catch {
      // Try next candidate extension
    }
  }
  return null;
}

async function collectReactModuleGraph(options: {
  readonly entryPath: string;
  readonly entryCode: string;
  readonly readRelativeFile: ReadArtifactRelativeBytes;
  readonly signal: AbortSignal;
}): Promise<CollectedReactBundle> {
  const modules = new Map<string, string>();
  const aliases = new Map<string, Map<string, string>>();
  const stylesheets: string[] = [];
  const visited = new Set<string>();

  const processModule = async (modulePath: string, source: string): Promise<void> => {
    if (visited.has(modulePath)) return;
    if (visited.size >= MAX_REACT_MODULES) {
      throw new Error(
        `React artifact exceeded maximum module limit (${String(MAX_REACT_MODULES)})`,
      );
    }
    visited.add(modulePath);

    if (CSS_EXT_RE.test(modulePath)) {
      stylesheets.push(source);
      modules.set(modulePath, "");
      return;
    }

    if (JSON_EXT_RE.test(modulePath)) {
      const parsed: unknown = JSON.parse(source);
      modules.set(modulePath, `__module.exports = ${JSON.stringify(parsed)};`);
      return;
    }

    const transpiled = transpileJsxToJs(source, modulePath);
    modules.set(modulePath, transpiled.code);

    const moduleAliases = new Map<string, string>();
    aliases.set(modulePath, moduleAliases);

    for (const specifier of transpiled.imports) {
      if (!specifier.startsWith("./") && !specifier.startsWith("../")) continue;
      signal.throwIfAborted();
      const loaded = await readRelativeWithCandidates(
        modulePath,
        specifier,
        options.readRelativeFile,
        options.signal,
      );
      if (loaded === null) {
        // Leave unresolved so runtime throws a clear error caught by ErrorBoundary
        continue;
      }
      moduleAliases.set(specifier, loaded.resolvedPath);
      if (
        JS_LIKE_EXT_RE.test(loaded.resolvedPath) ||
        CSS_EXT_RE.test(loaded.resolvedPath) ||
        JSON_EXT_RE.test(loaded.resolvedPath)
      ) {
        await processModule(loaded.resolvedPath, loaded.text);
      }
    }
  };

  const { signal } = options;
  await processModule(options.entryPath, options.entryCode);
  return {
    entryKey: options.entryPath,
    modules,
    aliases,
    stylesheets,
  };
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
      if (spec.indexOf("./") === 0 || spec.indexOf("../") === 0) {
        throw new Error('Cannot resolve local module "' + spec + '" from "' + fromPath + '"');
      }
      throw new Error(
        'Unsupported bare import "' + spec + '" in offline React sandbox. Only "react", "react-dom/client", "react/jsx-runtime", and relative local files are available offline.'
      );
    }
    var mod = { exports: {} };
    __cache[resolved] = mod;
    factory(__makeRequire(resolved), mod.exports, mod);
    return mod.exports;
  };
}
`;
}

const ARTIFACT_REACT_BASE_CSS = `
:root {
  --art-bg: var(--dsw-alias-bg-base, #ffffff);
  --art-surface: var(--dsw-alias-bg-layer-1, #f7f8fa);
  --art-surface-2: var(--dsw-alias-bg-layer-2, #eef0f4);
  --art-fg: var(--dsw-alias-label-primary, #16181d);
  --art-fg-muted: var(--dsw-alias-label-secondary, #5a6270);
  --art-fg-subtle: var(--dsw-alias-label-tertiary, #848d9c);
  --art-border: var(--dsw-alias-border-l1, rgba(22, 24, 29, 0.12));
  --art-border-strong: var(--dsw-alias-border-l2, rgba(22, 24, 29, 0.2));
  --art-accent: var(--dsw-alias-brand-primary, #2563eb);
  --art-link: var(--dsw-alias-link, #2563eb);
  --art-font: var(--dsw-font-family, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif);
  --art-mono: var(--dsw-font-mono, ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace);
  --art-radius-sm: var(--dsw-radius-sm, 6px);
  --art-radius-md: var(--dsw-radius-md, 10px);
  --art-radius-lg: var(--dsw-radius-lg, 14px);
}
html[data-theme="dark"] {
  --art-bg: var(--dsw-alias-bg-base, #111317);
  --art-surface: var(--dsw-alias-bg-layer-1, #191c22);
  --art-surface-2: var(--dsw-alias-bg-layer-2, #22262f);
  --art-fg: var(--dsw-alias-label-primary, #f1f3f7);
  --art-fg-muted: var(--dsw-alias-label-secondary, #a2aab8);
  --art-fg-subtle: var(--dsw-alias-label-tertiary, #737b8a);
  --art-border: var(--dsw-alias-border-l1, rgba(255, 255, 255, 0.12));
  --art-border-strong: var(--dsw-alias-border-l2, rgba(255, 255, 255, 0.2));
  --art-accent: var(--dsw-alias-brand-primary, #60a5fa);
  --art-link: var(--dsw-alias-link, #60a5fa);
}
*, *::before, *::after { box-sizing: border-box; }
html, body {
  margin: 0;
  padding: 0;
  min-height: 100%;
  background: var(--art-bg);
  color: var(--art-fg);
  font-family: var(--art-font);
  line-height: 1.5;
  -webkit-font-smoothing: antialiased;
}
#root { min-height: 100vh; }
button, input, select, textarea { font: inherit; color: inherit; }
a { color: var(--art-link); }
code, pre, .mono { font-family: var(--art-mono); }
.card {
  background: var(--art-surface);
  border: 1px solid var(--art-border);
  border-radius: var(--art-radius-md);
  padding: 16px;
}
.btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  padding: 6px 12px;
  border-radius: var(--art-radius-sm);
  border: 1px solid var(--art-border-strong);
  background: var(--art-surface);
  color: var(--art-fg);
  cursor: pointer;
}
.btn-primary {
  background: var(--art-accent);
  border-color: var(--art-accent);
  color: #ffffff;
}
.badge {
  display: inline-flex;
  align-items: center;
  padding: 2px 8px;
  border-radius: 999px;
  font-size: 12px;
  background: var(--art-surface-2);
  color: var(--art-fg-muted);
}
.muted { color: var(--art-fg-muted); }
.flex { display: flex; }
.grid { display: grid; }
.stack { display: flex; flex-direction: column; gap: 12px; }
.ch-art-err {
  max-width: 680px;
  margin: 32px auto;
  padding: 20px 24px;
  border-radius: var(--art-radius-md);
  border: 1px solid color-mix(in srgb, #ef4444 40%, var(--art-border));
  background: color-mix(in srgb, #ef4444 8%, var(--art-surface));
  color: var(--art-fg);
}
.ch-art-err-title { font-weight: 600; font-size: 15px; margin: 0 0 8px; color: #ef4444; }
.ch-art-err-msg {
  margin: 0;
  font-family: var(--art-mono);
  font-size: 13px;
  white-space: pre-wrap;
  word-break: break-word;
}
`;

function buildReactMountBootstrap(bundle: CollectedReactBundle): string {
  const registryScript = buildModuleRegistryScript(bundle);
  return `(function(){
function reportHostError(msg) {
  try {
    if (typeof window.__codexhostReportError === "function") {
      window.__codexhostReportError(msg);
    }
  } catch (_) {}
}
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
    constructor(props) {
      super(props);
      this.state = { error: null };
    }
    static getDerivedStateFromError(error) {
      return { error: error || new Error("Unknown render error") };
    }
    componentDidCatch(error) {
      var msg = error && error.message ? error.message : String(error || "React render error");
      reportHostError(msg);
    }
    render() {
      if (this.state.error) {
        var msg = this.state.error && this.state.error.message
          ? this.state.error.message
          : String(this.state.error);
        return React.createElement(
          "div",
          { className: "ch-art-err", role: "alert" },
          React.createElement("div", { className: "ch-art-err-title" }, "React Render Error"),
          React.createElement("pre", { className: "ch-art-err-msg" }, msg)
        );
      }
      return this.props.children;
    }
  }

  function resolveEntryComponent(exp) {
    if (!exp) return null;
    if (typeof exp === "function") return exp;
    if (typeof exp === "object") {
      if (typeof exp.default === "function" || (exp.default && typeof exp.default === "object" && exp.default.$$typeof)) {
        return exp.default;
      }
      if (typeof exp.App === "function" || (exp.App && typeof exp.App === "object" && exp.App.$$typeof)) {
        return exp.App;
      }
      var keys = Object.keys(exp);
      for (var i = 0; i < keys.length; i += 1) {
        var k = keys[i];
        if (k && k[0] >= "A" && k[0] <= "Z" && typeof exp[k] === "function") {
          return exp[k];
        }
      }
    }
    return null;
  }

  var entryExports = __makeRequire(${JSON.stringify(bundle.entryKey)})(${JSON.stringify(bundle.entryKey)});
  var rootEl = document.getElementById("root");
  if (!rootEl) {
    rootEl = document.createElement("div");
    rootEl.id = "root";
    document.body.appendChild(rootEl);
  }
  var Component = resolveEntryComponent(entryExports);
  if (Component) {
    var root = createRoot(rootEl);
    root.render(
      React.createElement(ArtifactErrorBoundary, null, React.createElement(Component, null))
    );
  } else if (rootEl.childNodes.length === 0) {
    var noExportMsg = 'Entry file "' + ${JSON.stringify(bundle.entryKey)} + '" did not export a React component (expected export default function App() or export function App()).';
    renderFatalError("React Entry Export Missing", noExportMsg);
    reportHostError(noExportMsg);
  }
} catch (err) {
  var message = err && err.message ? err.message : String(err || "React sandbox error");
  renderFatalError("React Artifact Error", message);
  reportHostError(message);
}
})();`;
}

/**
 * Assemble a complete, offline-ready HTML document for a `.jsx` or `.tsx` Web Artifact entry.
 */
export async function buildArtifactReactHtml(options: {
  readonly entryCode: string;
  readonly entryPath: string;
  readonly readRelativeFile: ReadArtifactRelativeBytes;
  readonly signal: AbortSignal;
}): Promise<string> {
  const [runtimeSource, bundle] = await Promise.all([
    loadArtifactReactRuntimeSource(options.signal),
    collectReactModuleGraph({
      entryPath: options.entryPath,
      entryCode: options.entryCode,
      readRelativeFile: options.readRelativeFile,
      signal: options.signal,
    }),
  ]);
  const extraStyles = bundle.stylesheets
    .map((css) => `<style>${escapeInlineStyle(css)}</style>`)
    .join("\n");
  const mountBootstrap = buildReactMountBootstrap(bundle);

  return [
    "<!doctype html>",
    "<html>",
    "<head>",
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    `<style id="codexhost-artifact-react-base">${ARTIFACT_REACT_BASE_CSS}</style>`,
    extraStyles,
    "</head>",
    "<body>",
    '<div id="root"></div>',
    `<script id="codexhost-react-runtime">${escapeInlineScript(runtimeSource)}</script>`,
    `<script id="codexhost-react-app">${escapeInlineScript(mountBootstrap)}</script>`,
    "</body>",
    "</html>",
  ]
    .filter((line) => line.length > 0)
    .join("\n");
}

/**
 * Transform an `.html` artifact containing `<script type="text/jsx|text/tsx|text/babel">` blocks
 * by transpiling inline JSX scripts and injecting the offline React 19 runtime on demand.
 */
export async function transformInlineJsxHtml(options: {
  readonly html: string;
  readonly entryPath: string;
  readonly readRelativeFile: ReadArtifactRelativeBytes;
  readonly signal: AbortSignal;
}): Promise<string> {
  const runtimeSource = await loadArtifactReactRuntimeSource(options.signal);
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
      options.signal.throwIfAborted();
      const loaded = await readRelativeWithCandidates(
        options.entryPath,
        specifier,
        options.readRelativeFile,
        options.signal,
      );
      if (loaded === null) continue;
      rootAliases.set(specifier, loaded.resolvedPath);
      if (!relativeModules.has(loaded.resolvedPath)) {
        const subBundle = await collectReactModuleGraph({
          entryPath: loaded.resolvedPath,
          entryCode: loaded.text,
          readRelativeFile: options.readRelativeFile,
          signal: options.signal,
        });
        for (const [k, v] of subBundle.modules) relativeModules.set(k, v);
        for (const [k, v] of subBundle.aliases) {
          relativeAliases.set(k, new Map(v));
        }
        extraStylesheets.push(...subBundle.stylesheets);
      }
    }

    const wrapped = `(function(){try{var __exports={};var __module={exports:__exports};var __require=window.__codexhostInlineRequire;\n${transpiled.code}\n}catch(err){var m=err&&err.message?err.message:String(err||"Inline JSX error");if(typeof window.__codexhostReportError==="function"){window.__codexhostReportError(m);}throw err;}})();`;
    const cleanedAttrs = item.attrs.replace(
      /\btype\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/iu,
      'type="text/javascript"',
    );
    transpiledBlocks.push(`<script${cleanedAttrs}>${escapeInlineScript(wrapped)}</script>`);
  }

  let transformed = "";
  let cursor = 0;
  for (let i = 0; i < matches.length; i += 1) {
    const item = matches[i]!;
    transformed += options.html.slice(cursor, item.index);
    transformed += transpiledBlocks[i]!;
    cursor = item.index + item.fullMatch.length;
  }
  transformed += options.html.slice(cursor);

  const registryScript = buildModuleRegistryScript({
    entryKey: options.entryPath,
    modules: relativeModules,
    aliases: relativeAliases,
    stylesheets: extraStylesheets,
  });
  const runtimeBootstrap = `${registryScript}\nwindow.__codexhostInlineRequire = __makeRequire(${JSON.stringify(options.entryPath)});`;
  const runtimeTags = [
    ...extraStylesheets.map((css) => `<style>${escapeInlineStyle(css)}</style>`),
    `<script id="codexhost-react-runtime">${escapeInlineScript(runtimeSource)}</script>`,
    `<script id="codexhost-react-inline-bootstrap">${escapeInlineScript(`(function(){${runtimeBootstrap}})();`)}</script>`,
  ].join("\n");

  const headCloseMatch = /<\/head\s*>/iu.exec(transformed);
  if (headCloseMatch !== null) {
    return `${transformed.slice(0, headCloseMatch.index)}\n${runtimeTags}\n${transformed.slice(headCloseMatch.index)}`;
  }
  const bodyOpenMatch = /<body[^>]*>/iu.exec(transformed);
  if (bodyOpenMatch !== null) {
    const idx = bodyOpenMatch.index + bodyOpenMatch[0].length;
    return `${transformed.slice(0, idx)}\n${runtimeTags}\n${transformed.slice(idx)}`;
  }
  return `${runtimeTags}\n${transformed}`;
}
