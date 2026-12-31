/**
 * The client's ONE syntax highlighter: a fine-grained shiki core
 * (JavaScript regex engine — no oniguruma WASM, bundle-friendly) with an
 * explicit grammar allowlist and a CSS-variables theme. Colors live in the
 * theme package's token sheets as `--shiki-*` custom properties (light and
 * dark blocks), never here — the repo's tokens-only styling rule.
 *
 * Neither `shiki/core`, `shiki/engine/javascript` (`oniguruma-to-es`), nor any
 * grammar module is imported eagerly at boot. The first code surface that
 * requests a supported language triggers parallel dynamic imports for the core
 * engine and that grammar while rendering plain monospace text immediately;
 * {@link subscribeGrammarLoaded} notifies subscribers to re-render with
 * highlighting once both resolve. An unknown or absent language falls back to
 * plain text (no highlighting, still monospace) — never an error.
 */

import type { GrammarState, HighlighterCore, LanguageRegistration, ThemedToken } from "shiki/core";
import type { CSSProperties } from "react";

/** A shiki grammar module's default export (`LanguageRegistration[]`). */
type LangModule = { default: LanguageRegistration[] };

/**
 * Supported language grammars, each behind a dynamic import so neither Shiki
 * nor any grammar enters the first-paint bundle until a code surface renders
 * that language. Keyed by the grammar id (`LanguageRegistration.name`) that
 * {@link LANG_ALIASES} resolves to. The JS-family aliases (js/jsx/ts/tsx)
 * share the TypeScript grammar (plain TS/JS tokenizes accurately; JSX/TSX
 * approximately). `@shikijs/langs`' default export is a
 * `LanguageRegistration[]`; `loadLanguageSync` registers each entry (including
 * embedded sub-grammars).
 */
const LAZY_GRAMMARS = new Map<string, () => Promise<LangModule>>([
  ["typescript", () => import("@shikijs/langs/typescript")],
  ["shellscript", () => import("@shikijs/langs/shellscript")],
  ["json", () => import("@shikijs/langs/json")],
  ["python", () => import("@shikijs/langs/python")],
  ["ruby", () => import("@shikijs/langs/ruby")],
  ["go", () => import("@shikijs/langs/go")],
  ["rust", () => import("@shikijs/langs/rust")],
  ["java", () => import("@shikijs/langs/java")],
  ["c", () => import("@shikijs/langs/c")],
  ["cpp", () => import("@shikijs/langs/cpp")],
  ["csharp", () => import("@shikijs/langs/csharp")],
  ["kotlin", () => import("@shikijs/langs/kotlin")],
  ["swift", () => import("@shikijs/langs/swift")],
  ["php", () => import("@shikijs/langs/php")],
  ["yaml", () => import("@shikijs/langs/yaml")],
  ["toml", () => import("@shikijs/langs/toml")],
  ["ini", () => import("@shikijs/langs/ini")],
  ["markdown", () => import("@shikijs/langs/markdown")],
  ["mdx", () => import("@shikijs/langs/mdx")],
  ["html", () => import("@shikijs/langs/html")],
  ["css", () => import("@shikijs/langs/css")],
  ["scss", () => import("@shikijs/langs/scss")],
  ["less", () => import("@shikijs/langs/less")],
  ["sql", () => import("@shikijs/langs/sql")],
  ["xml", () => import("@shikijs/langs/xml")],
  ["lua", () => import("@shikijs/langs/lua")],
  ["bat", () => import("@shikijs/langs/bat")],
  ["powershell", () => import("@shikijs/langs/powershell")],
  ["fish", () => import("@shikijs/langs/fish")],
  ["dotenv", () => import("@shikijs/langs/dotenv")],
  ["log", () => import("@shikijs/langs/log")],
  ["csv", () => import("@shikijs/langs/csv")],
  ["diff", () => import("@shikijs/langs/diff")],
  ["http", () => import("@shikijs/langs/http")],
  ["rst", () => import("@shikijs/langs/rst")],
  ["latex", () => import("@shikijs/langs/latex")],
  ["bibtex", () => import("@shikijs/langs/bibtex")],
  ["asciidoc", () => import("@shikijs/langs/asciidoc")],
  ["r", () => import("@shikijs/langs/r")],
  ["julia", () => import("@shikijs/langs/julia")],
  ["dart", () => import("@shikijs/langs/dart")],
  ["scala", () => import("@shikijs/langs/scala")],
  ["clojure", () => import("@shikijs/langs/clojure")],
  ["erlang", () => import("@shikijs/langs/erlang")],
  ["elixir", () => import("@shikijs/langs/elixir")],
  ["haskell", () => import("@shikijs/langs/haskell")],
  ["fsharp", () => import("@shikijs/langs/fsharp")],
  ["vb", () => import("@shikijs/langs/vb")],
  ["perl", () => import("@shikijs/langs/perl")],
  ["verilog", () => import("@shikijs/langs/verilog")],
  ["system-verilog", () => import("@shikijs/langs/system-verilog")],
  ["graphql", () => import("@shikijs/langs/graphql")],
  ["proto", () => import("@shikijs/langs/proto")],
  ["hcl", () => import("@shikijs/langs/hcl")],
  ["nix", () => import("@shikijs/langs/nix")],
  ["vue", () => import("@shikijs/langs/vue")],
  ["svelte", () => import("@shikijs/langs/svelte")],
  ["make", () => import("@shikijs/langs/make")],
  ["cmake", () => import("@shikijs/langs/cmake")],
  ["groovy", () => import("@shikijs/langs/groovy")],
]);

/**
 * Language ids (and aliases) the highlighter accepts; everything else renders
 * plain. A Map, not an object: fence info strings are assistant-authored, so
 * a label like `constructor` or `__proto__` must miss instead of resolving an
 * inherited property and crashing the renderer inside shiki. Keys cover both
 * the markdown-fence aliases `CodeBlock` uses, the file-extension language ids
 * `@deepseek-ai/dsh-util-code-language` resolves, and the short ids
 * `readLangHintForPath` persists, so every caller resolves the same grammars.
 * A new short name in the shared table must be aliased here too. The JS family
 * maps to the TypeScript grammar. Every value names a {@link LAZY_GRAMMARS}
 * entry loaded on first use.
 */
const LANG_ALIASES = new Map<string, string>([
  ["typescript", "typescript"],
  ["ts", "typescript"],
  ["tsx", "typescript"],
  ["javascript", "typescript"],
  ["js", "typescript"],
  ["jsx", "typescript"],
  ["shellscript", "shellscript"],
  ["bash", "shellscript"],
  ["sh", "shellscript"],
  ["shell", "shellscript"],
  ["zsh", "shellscript"],
  ["json", "json"],
  ["jsonc", "json"],
  ["py", "python"],
  ["python", "python"],
  ["rb", "ruby"],
  ["ruby", "ruby"],
  ["go", "go"],
  ["rs", "rust"],
  ["rust", "rust"],
  ["java", "java"],
  ["c", "c"],
  ["cpp", "cpp"],
  ["cs", "csharp"],
  ["csharp", "csharp"],
  ["kotlin", "kotlin"],
  ["swift", "swift"],
  ["php", "php"],
  ["yaml", "yaml"],
  ["yml", "yaml"],
  ["toml", "toml"],
  ["ini", "ini"],
  ["md", "markdown"],
  ["markdown", "markdown"],
  ["mdx", "mdx"],
  ["html", "html"],
  ["css", "css"],
  ["scss", "scss"],
  ["less", "less"],
  ["sql", "sql"],
  ["xml", "xml"],
  ["lua", "lua"],
  ["bat", "bat"],
  ["batch", "bat"],
  ["powershell", "powershell"],
  ["ps1", "powershell"],
  ["ps", "powershell"],
  ["fish", "fish"],
  ["properties", "ini"],
  ["dotenv", "dotenv"],
  ["env", "dotenv"],
  ["log", "log"],
  ["csv", "csv"],
  ["diff", "diff"],
  ["patch", "diff"],
  ["http", "http"],
  ["rst", "rst"],
  ["latex", "latex"],
  ["tex", "latex"],
  ["bibtex", "bibtex"],
  ["bib", "bibtex"],
  ["asciidoc", "asciidoc"],
  ["adoc", "asciidoc"],
  ["r", "r"],
  ["julia", "julia"],
  ["jl", "julia"],
  ["dart", "dart"],
  ["scala", "scala"],
  ["clojure", "clojure"],
  ["clj", "clojure"],
  ["erlang", "erlang"],
  ["erl", "erlang"],
  ["elixir", "elixir"],
  ["ex", "elixir"],
  ["exs", "elixir"],
  ["haskell", "haskell"],
  ["hs", "haskell"],
  ["fsharp", "fsharp"],
  ["fs", "fsharp"],
  ["fsi", "fsharp"],
  ["fsx", "fsharp"],
  ["vb", "vb"],
  ["vbnet", "vb"],
  ["perl", "perl"],
  ["pl", "perl"],
  ["pm", "perl"],
  ["verilog", "verilog"],
  // Shiki's own `v` grammar is the V language; the fence label and the `.v`
  // extension both name Verilog here, so a future V registration needs a
  // different alias.
  ["v", "verilog"],
  ["system-verilog", "system-verilog"],
  ["systemverilog", "system-verilog"],
  ["sv", "system-verilog"],
  ["svh", "system-verilog"],
  ["graphql", "graphql"],
  ["gql", "graphql"],
  ["proto", "proto"],
  ["protobuf", "proto"],
  ["hcl", "hcl"],
  ["tf", "hcl"],
  ["tfvars", "hcl"],
  ["nix", "nix"],
  ["vue", "vue"],
  ["svelte", "svelte"],
  ["make", "make"],
  ["makefile", "make"],
  ["mk", "make"],
  ["cmake", "cmake"],
  ["groovy", "groovy"],
  ["gradle", "groovy"],
]);

/**
 * Resolve a language hint to the grammar id {@link LANG_ALIASES} selects.
 * @param lang - Language hint from a code surface: a canonical grammar id or the read card's persisted short id.
 * @returns The resolved grammar id, or `undefined` when the table aliases no grammar.
 */
export function grammarForHint(lang: string | undefined): string | undefined {
  return lang === undefined ? undefined : LANG_ALIASES.get(lang.toLowerCase());
}

/**
 * Whether a language hint can use the shared syntax highlighter.
 * @param lang - Language hint from a code surface.
 * @returns Whether the hint resolves to a supported grammar.
 */
export function supportsHighlighting(lang: string | undefined): boolean {
  return grammarForHint(lang) !== undefined;
}

let singleton: HighlighterCore | undefined;
let corePromise: Promise<HighlighterCore> | undefined;

/**
 * Lazily load `shiki/core` and `shiki/engine/javascript` (`oniguruma-to-es`)
 * once and build the shared singleton highlighter with the CSS-variables theme.
 * Patterns compile eagerly when a grammar scanner is created (`lazyCompileLength: Infinity`)
 * so long TextMate patterns do not count against Shiki's per-line scan budget.
 */
function ensureCore(): Promise<HighlighterCore> {
  if (singleton !== undefined) return Promise.resolve(singleton);
  if (corePromise !== undefined) return corePromise;
  corePromise = Promise.all([import("shiki/core"), import("shiki/engine/javascript")]).then(
    ([
      { createHighlighterCoreSync, createCssVariablesTheme },
      { createJavaScriptRegexEngine, defaultJavaScriptRegexConstructor },
    ]) => {
      const cssVariablesTheme = createCssVariablesTheme({
        name: "css-variables",
        variablePrefix: "--shiki-",
        fontStyle: true,
      });
      const regexEngine = createJavaScriptRegexEngine({
        forgiving: true,
        regexConstructor: (pattern) =>
          defaultJavaScriptRegexConstructor(pattern, {
            lazyCompileLength: Number.POSITIVE_INFINITY,
          }),
      });
      singleton = createHighlighterCoreSync({
        themes: [cssVariablesTheme],
        langs: [],
        engine: regexEngine,
      });
      return singleton;
    },
    (error) => {
      corePromise = undefined;
      throw error;
    },
  );
  return corePromise;
}

/** Return the initialized singleton; only called after {@link ensureGrammar} reported ready. */
function highlighter(): HighlighterCore {
  if (singleton === undefined) {
    throw new Error("Shiki highlighter accessed before lazy initialization completed");
  }
  return singleton;
}

/** In-flight grammar load promises keyed by resolved grammar id. */
const inFlight = new Map<string, Promise<boolean>>();
/** Subscribers re-rendered after a lazy grammar registers (React callers). */
const listeners = new Set<() => void>();
/** Bumped on each lazy-grammar load; the `useSyncExternalStore` snapshot. */
let loadCount = 0;

function notifyGrammarLoaded(): void {
  for (const listener of listeners) listener();
}

/**
 * Subscribe to lazy-grammar load completions; `listener` fires after the Shiki
 * core and a {@link LAZY_GRAMMARS} grammar finish registering on the singleton,
 * so a caller that rendered its plain fallback while loading can re-highlight.
 * Uses the `useSyncExternalStore` subscribe signature; pair it with
 * {@link grammarLoadCount} as the snapshot. Returns an unsubscribe function.
 * @param listener - invoked (no args) on each grammar-load completion.
 * @returns a disposer that removes the listener.
 */
export function subscribeGrammarLoaded(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/**
 * The lazy-grammar load counter — a value that changes on every load, so a
 * `useSyncExternalStore` snapshot re-renders the subscriber when a grammar
 * registers. Opaque: only its identity across renders matters.
 * @returns the current load count.
 */
export function grammarLoadCount(): number {
  return loadCount;
}

/** Whether the Shiki highlighter core has been loaded and initialized. */
export function isHighlighterReady(): boolean {
  return singleton !== undefined;
}

/**
 * Ensure Shiki core and the grammar for `lang` are loaded. Resolves to `true`
 * when ready to highlight synchronously, or `false` for unsupported hints or
 * transient dynamic-import failures.
 * @param lang - Language hint from a code surface.
 * @returns Whether the resolved grammar is now registered.
 */
export function preloadGrammar(lang: string | undefined): Promise<boolean> {
  const resolved = grammarForHint(lang);
  if (resolved === undefined) return Promise.resolve(false);
  return loadResolvedGrammar(resolved);
}

function loadResolvedGrammar(resolved: string): Promise<boolean> {
  const load = LAZY_GRAMMARS.get(resolved);
  if (load === undefined) return Promise.resolve(false);
  if (singleton !== undefined && singleton.getLoadedLanguages().includes(resolved)) {
    return Promise.resolve(true);
  }
  const existing = inFlight.get(resolved);
  if (existing !== undefined) return existing;
  const pending = Promise.all([ensureCore(), load()]).then(
    ([instance, mod]) => {
      inFlight.delete(resolved);
      if (!instance.getLoadedLanguages().includes(resolved)) {
        instance.loadLanguageSync(mod.default);
        // Compile the grammar's scanner outside the user-content per-line scan budget.
        instance.codeToTokens("", {
          lang: resolved,
          theme: "css-variables",
          tokenizeTimeLimit: 0,
        });
      }
      loadCount += 1;
      notifyGrammarLoaded();
      return true;
    },
    () => {
      inFlight.delete(resolved);
      return false;
    },
  );
  inFlight.set(resolved, pending);
  return pending;
}

/**
 * Ensure the grammar `resolved` names is registered. An already-loaded grammar
 * reports ready synchronously; a grammar not yet loaded starts parallel imports
 * for Shiki core + the grammar (once) and reports not-ready, so the caller
 * renders plain monospace text until a {@link subscribeGrammarLoaded} listener
 * fires.
 * @param resolved - the grammar id an alias resolved to.
 * @returns whether the grammar is registered and ready to tokenize now.
 */
function ensureGrammar(resolved: string): boolean {
  if (!LAZY_GRAMMARS.has(resolved)) return false;
  if (singleton !== undefined && singleton.getLoadedLanguages().includes(resolved)) return true;
  void loadResolvedGrammar(resolved);
  return false;
}

/** Character limit above which syntax tokenization falls back to plain monospace text. */
export const MAX_HIGHLIGHT_CHARS = 60_000;
/** Line limit above which syntax tokenization falls back to plain monospace text. */
export const MAX_HIGHLIGHT_LINES = 1_500;
/** Maximum cached entries kept by {@link highlightToHtml}. */
export const HIGHLIGHT_HTML_CACHE_MAX_ENTRIES = 120;
/** Approximate UTF-16 byte budget for HTML strings cached by {@link highlightToHtml} (6 MiB). */
export const HIGHLIGHT_HTML_CACHE_MAX_BYTES = 6 * 1024 * 1024;
/** Maximum cached entries kept by {@link highlightLines}. */
export const HIGHLIGHT_LINES_CACHE_MAX_ENTRIES = 100;
/** Approximate byte budget for tokenized line runs cached by {@link highlightLines} (4 MiB). */
export const HIGHLIGHT_LINES_CACHE_MAX_BYTES = 4 * 1024 * 1024;

/** Return true when `code` exceeds the safe tokenization character or line budget. */
function exceedsHighlightBudget(code: string): boolean {
  if (code.length > MAX_HIGHLIGHT_CHARS) return true;
  // Ignore a single trailing newline terminator so `a\nb\n` counts as 2 lines, matching trimmed code.
  const limit = code.endsWith("\n") ? code.length - 1 : code.length;
  let lines = 1;
  for (
    let index = code.indexOf("\n");
    index !== -1 && index < limit;
    index = code.indexOf("\n", index + 1)
  ) {
    lines += 1;
    if (lines > MAX_HIGHLIGHT_LINES) return true;
  }
  return false;
}

/**
 * Bounded LRU cache for highlighted HTML outputs, constrained by both entry
 * count and estimated UTF-16 byte size (`(key.length + html.length) * 2`).
 */
export class HighlightHtmlCache {
  private readonly entries = new Map<string, { readonly html: string; readonly bytes: number }>();
  private totalBytes = 0;

  constructor(
    private readonly maxEntries = HIGHLIGHT_HTML_CACHE_MAX_ENTRIES,
    private readonly maxBytes = HIGHLIGHT_HTML_CACHE_MAX_BYTES,
  ) {}

  get size(): number {
    return this.entries.size;
  }

  get bytes(): number {
    return this.totalBytes;
  }

  get(key: string): string | undefined {
    const entry = this.entries.get(key);
    if (entry === undefined) return undefined;
    this.entries.delete(key);
    this.entries.set(key, entry);
    return entry.html;
  }

  set(key: string, html: string): void {
    const bytes = (key.length + html.length) * 2;
    if (bytes > this.maxBytes || this.maxEntries <= 0) return;
    const existing = this.entries.get(key);
    if (existing !== undefined) {
      this.totalBytes -= existing.bytes;
      this.entries.delete(key);
    }
    this.entries.set(key, { html, bytes });
    this.totalBytes += bytes;
    while (this.entries.size > this.maxEntries || this.totalBytes > this.maxBytes) {
      const oldest = this.entries.entries().next();
      /* v8 ignore next -- loop condition guarantees at least one entry exists. */
      if (oldest.done) break;
      const [oldestKey, oldestEntry] = oldest.value;
      this.entries.delete(oldestKey);
      this.totalBytes -= oldestEntry.bytes;
    }
  }

  clear(): void {
    this.entries.clear();
    this.totalBytes = 0;
  }
}

/** Deterministic byte estimate for a cached {@link highlightLines} entry. */
export function estimateHighlightLinesBytes(
  key: string,
  lines: readonly HighlightSpan[][],
): number {
  let bytes = key.length * 2 + 64 + lines.length * 48;
  for (const line of lines) {
    for (const span of line) {
      bytes += 96 + span.text.length * 2;
      if (typeof span.style.color === "string") {
        bytes += span.style.color.length * 2;
      }
    }
  }
  return bytes;
}

/**
 * Bounded LRU cache for tokenized line runs, constrained by both entry count
 * and estimated byte size.
 */
export class HighlightLinesCache {
  private readonly entries = new Map<
    string,
    { readonly lines: HighlightSpan[][]; readonly bytes: number }
  >();
  private totalBytes = 0;

  constructor(
    private readonly maxEntries = HIGHLIGHT_LINES_CACHE_MAX_ENTRIES,
    private readonly maxBytes = HIGHLIGHT_LINES_CACHE_MAX_BYTES,
  ) {}

  get size(): number {
    return this.entries.size;
  }

  get bytes(): number {
    return this.totalBytes;
  }

  get(key: string): HighlightSpan[][] | undefined {
    const entry = this.entries.get(key);
    if (entry === undefined) return undefined;
    this.entries.delete(key);
    this.entries.set(key, entry);
    return entry.lines;
  }

  set(key: string, lines: HighlightSpan[][]): void {
    const bytes = estimateHighlightLinesBytes(key, lines);
    if (bytes > this.maxBytes || this.maxEntries <= 0) return;
    const existing = this.entries.get(key);
    if (existing !== undefined) {
      this.totalBytes -= existing.bytes;
      this.entries.delete(key);
    }
    this.entries.set(key, { lines, bytes });
    this.totalBytes += bytes;
    while (this.entries.size > this.maxEntries || this.totalBytes > this.maxBytes) {
      const oldest = this.entries.entries().next();
      /* v8 ignore next -- loop condition guarantees at least one entry exists. */
      if (oldest.done) break;
      const [oldestKey, oldestEntry] = oldest.value;
      this.entries.delete(oldestKey);
      this.totalBytes -= oldestEntry.bytes;
    }
  }

  clear(): void {
    this.entries.clear();
    this.totalBytes = 0;
  }
}

const htmlCache = new HighlightHtmlCache();
const linesCache = new HighlightLinesCache();

/**
 * Clear only the highlight result LRU caches ({@link highlightToHtml} and {@link highlightLines}).
 * Leaves the shared Shiki highlighter singleton, `corePromise`, and in-flight grammar loads intact.
 */
export function clearHighlightResultCaches(): void {
  htmlCache.clear();
  linesCache.clear();
}

/** Clear the module-wide {@link highlightToHtml} and {@link highlightLines} LRU caches (primarily for tests). */
export function resetHighlightHtmlCache(): void {
  clearHighlightResultCaches();
}

/** Clear the module-wide {@link highlightLines} LRU cache. */
export function resetHighlightLinesCache(): void {
  linesCache.clear();
}

/** Report current entry count and estimated byte size of the {@link highlightLines} LRU cache. */
export function getHighlightLinesCacheStats(): {
  readonly entries: number;
  readonly bytes: number;
} {
  return { entries: linesCache.size, bytes: linesCache.bytes };
}

/** Report current entry count and estimated byte size of the {@link highlightToHtml} cache. */
export function getHighlightHtmlCacheStats(): {
  readonly entries: number;
  readonly bytes: number;
} {
  return { entries: htmlCache.size, bytes: htmlCache.bytes };
}

/**
 * Highlight `code` into shiki's HTML (a single `<pre class="shiki">` tree)
 * when `lang` maps to a registered grammar and `code` stays within the
 * highlight budget; `undefined` means the caller renders its plain fallback.
 * A lazy grammar not yet loaded returns `undefined` for this call and loads
 * in the background; subscribe with {@link subscribeGrammarLoaded} to
 * re-highlight once it registers.
 * @param code - the source text.
 * @param lang - the language hint (a markdown fence info string or a fixed caller id).
 * @returns the highlighted HTML, or `undefined` for oversized, unknown, or not-yet-loaded languages.
 */
export function highlightToHtml(code: string, lang: string | undefined): string | undefined {
  if (exceedsHighlightBudget(code)) return undefined;
  const resolved = grammarForHint(lang);
  if (resolved === undefined) return undefined;
  if (!ensureGrammar(resolved)) return undefined;
  const cacheKey = `${resolved}\0${code}`;
  const cached = htmlCache.get(cacheKey);
  if (cached !== undefined) return cached;
  const html = highlighter().codeToHtml(code, { lang: resolved, theme: "css-variables" });
  htmlCache.set(cacheKey, html);
  return html;
}

/**
 * One highlighted run of a line: the text and the inline style shiki assigned
 * it. The css-variables theme colors every run through a `--shiki-*` custom
 * property, so `style.color` is always present; it is held as a style object
 * rather than a bare color so a run spreads onto a `<span style>` uniformly.
 */
export interface HighlightSpan {
  text: string;
  style: CSSProperties;
}

/** vscode-textmate FontStyle bits shiki folds into `text-decoration` values. */
const DECORATION_BITS: readonly (readonly [number, string])[] = [
  [4, "underline"],
  [8, "line-through"],
];

/**
 * The inline style shiki's HTML arm assigns one token (`getTokenStyleObject`
 * mirrored onto React style keys): the css-variables color plus the
 * vscode-textmate font-style bits the theme lets through — italic (1), bold
 * (2), and the {@link DECORATION_BITS} decorations (the theme injects bold,
 * italic, and underline rules for markup scopes, so markdown fences carry
 * them). The theme has no per-scope backgrounds, so `background-color` never
 * occurs; the arm-parity tests fail loud if a shiki upgrade changes that.
 */
function spanStyle(token: ThemedToken): CSSProperties {
  const style: CSSProperties = { color: token.color };
  /* v8 ignore next -- fontStyle is optional in ThemedToken's type; tokenizeWithTheme always stamps it. */
  const bits = token.fontStyle ?? 0;
  if ((bits & 1) !== 0) style.fontStyle = "italic";
  if ((bits & 2) !== 0) style.fontWeight = "bold";
  const decorations = DECORATION_BITS.filter(([bit]) => (bits & bit) !== 0);
  if (decorations.length > 0)
    style.textDecoration = decorations.map(([, value]) => value).join(" ");
  return style;
}

/**
 * Narrow one tokenized line to the runs a `<span style>` renders, folding a
 * whitespace-only run into the token that follows it — shiki's default
 * `mergeWhitespaces` HTML behavior — with each run styled through
 * {@link spanStyle}, so the streaming spans and the settled `codeToHtml`
 * swap render one identical span tree. shiki exempts underlined/struck
 * whitespace from the fold; under the css-variables theme that case cannot
 * occur — its only underline rule styles inline-link scopes, whose spaced
 * text tokenizes as one run, and it injects no strikethrough rule — so the
 * unconditional fold here stays equivalent (the markdown arm-parity test
 * pins it). A line-trailing whitespace-only run has no follower and keeps
 * its own span, as in shiki.
 */
function lineSpans(line: ThemedToken[]): HighlightSpan[] {
  const spans: HighlightSpan[] = [];
  let pendingWhitespace = "";
  for (const [index, token] of line.entries()) {
    if (/^\s+$/.test(token.content) && index + 1 < line.length) {
      pendingWhitespace += token.content;
      continue;
    }
    spans.push({ text: pendingWhitespace + token.content, style: spanStyle(token) });
    pendingWhitespace = "";
  }
  return spans;
}

/**
 * Incremental highlighter for one growing streaming fence. TextMate
 * tokenization is line-based and forward-only — a line's tokens depend only on
 * its own text and the grammar state entering it — so appended text never
 * changes a completed line's tokens. The session caches the spans of every
 * completed line together with the grammar state after them;
 * {@link updateFrame} reports only newly completed lines plus the still-growing
 * last line, while {@link update} materializes the complete compatibility
 * result. Per-call tokenization cost therefore excludes the completed prefix,
 * and the result equals a from-scratch tokenization of the same code.
 * Non-append input and a change of resolved grammar reset the cache and
 * re-tokenize fully, so any input stays correct.
 */
export class StreamingHighlightSession {
  /** Grammar id the cache was built with; a different resolution resets it. */
  private resolved: string | undefined;
  /** Newline-terminated source prefix covered by {@link spans}. */
  private prefix = "";
  /** Cached spans, one entry per completed line of {@link prefix}. */
  private spans: HighlightSpan[][] = [];
  /** Grammar state after {@link prefix}; undefined = the grammar's initial state. */
  private state: GrammarState | undefined;
  private lastCode: string | undefined;
  private lastLang: string | undefined;
  private lastResult: HighlightSpan[][] | undefined;
  private generation = 0;
  private lastFrame: StreamingHighlightFrame | undefined;

  private reset(resolved: string | undefined): void {
    this.resolved = resolved;
    this.prefix = "";
    this.spans = [];
    this.state = undefined;
    this.generation += 1;
    this.lastFrame = undefined;
  }

  /** Tokenize `text` with `resolved`, resuming from the cached grammar state when one exists. */
  private tokenize(resolved: string, text: string): ThemedToken[][] {
    return highlighter().codeToTokensBase(text, {
      lang: resolved,
      theme: "css-variables",
      ...(this.state === undefined ? {} : { grammarState: this.state }),
    });
  }

  /**
   * Tokenize one update as a delta for a retained renderer.
   * @param code - the fence text accumulated so far.
   * @param lang - the language hint.
   * @returns Newly completed lines plus the current tail, or `undefined` for the plain arm.
   */
  updateFrame(code: string, lang: string | undefined): StreamingHighlightFrame | undefined {
    if (code === this.lastCode && lang === this.lastLang && this.lastFrame !== undefined) {
      return this.lastFrame;
    }
    this.lastCode = code;
    this.lastLang = lang;
    this.lastResult = undefined;
    if (exceedsHighlightBudget(code)) {
      this.reset(undefined);
      return undefined;
    }
    const resolved = grammarForHint(lang);
    if (resolved === undefined || !ensureGrammar(resolved)) {
      this.reset(undefined);
      return undefined;
    }
    if (resolved !== this.resolved || !code.startsWith(this.prefix)) this.reset(resolved);
    const firstNewLine = this.spans.length;
    const rest = code.slice(this.prefix.length);
    const lastNewline = rest.lastIndexOf("\n");
    if (lastNewline >= 0) {
      const grownEnd = rest[lastNewline - 1] === "\r" ? lastNewline - 1 : lastNewline;
      const tokens = this.tokenize(resolved, rest.slice(0, grownEnd));
      for (const line of tokens) this.spans.push(lineSpans(line));
      this.state = highlighter().getLastGrammarState(tokens);
      this.prefix = code.slice(0, this.prefix.length + lastNewline + 1);
    }
    this.lastFrame = {
      generation: this.generation,
      appended: this.spans.slice(firstNewLine),
      tail: this.tokenize(resolved, rest.slice(lastNewline + 1)).map(lineSpans),
    };
    return this.lastFrame;
  }

  /**
   * Tokenize the fence's current text into per-line highlighted runs;
   * `undefined` means the caller renders its plain fallback. Idempotent per
   * (`code`, `lang`) input — repeated calls return the identical result array —
   * and a retained line keeps its span-array identity across growing calls, so
   * a React caller can reuse cached line elements. A lazy grammar not yet
   * loaded returns `undefined` and loads in the background exactly as
   * {@link highlightToHtml} does; the next call after it registers highlights.
   * @param code - the fence text accumulated so far (display-trimmed, no synthetic trailing newline).
   * @param lang - the language hint (a markdown fence info string).
   * @returns one entry per line of `code` (each an array of runs), or `undefined` for unknown or not-yet-loaded languages.
   */
  update(code: string, lang: string | undefined): readonly HighlightSpan[][] | undefined {
    if (code === this.lastCode && lang === this.lastLang && this.lastResult !== undefined) {
      return this.lastResult;
    }
    const frame = this.updateFrame(code, lang);
    if (frame === undefined) return undefined;
    this.lastResult = [...this.spans, ...frame.tail];
    return this.lastResult;
  }
}

/** One retained-renderer update from {@link StreamingHighlightSession.updateFrame}. */
export interface StreamingHighlightFrame {
  /** Changes whenever prior completed lines must be discarded. */
  readonly generation: number;
  /** Completed lines added since the preceding frame in this generation. */
  readonly appended: readonly HighlightSpan[][];
  /** The still-growing final line or lines, replaced by the next frame. */
  readonly tail: readonly HighlightSpan[][];
}

/**
 * Tokenize `code` into per-line highlighted runs when `lang` maps to a
 * registered grammar; `undefined` means the caller renders its plain fallback.
 * A line-numbered view needs the token runs split per line (one gutter number
 * per line), which the single-`<pre>` {@link highlightToHtml} does not expose,
 * so this returns shiki's own 2D line/token structure narrowed to what a run
 * renders. Each run's color is a `--shiki-*` custom property, keeping token
 * colors on the theme package's sheets exactly as the HTML path does; the
 * markup font-style bits the theme lets through (bold/italic/underline in
 * markdown scopes) are dropped — the line-numbered file view renders
 * color-only runs. The trailing newline shiki appends as a final empty line
 * is dropped so the run count matches the caller's own line array.
 * @param code - the source text.
 * @param lang - the language hint (a file-extension-derived language id).
 * @returns one entry per source line (each an array of runs), or `undefined` for unknown or not-yet-loaded languages.
 */
export function highlightLines(
  code: string,
  lang: string | undefined,
): HighlightSpan[][] | undefined {
  if (exceedsHighlightBudget(code)) return undefined;
  const resolved = grammarForHint(lang);
  if (resolved === undefined) return undefined;
  if (!ensureGrammar(resolved)) return undefined;
  const cacheKey = `${resolved}\0${code}`;
  const cached = linesCache.get(cacheKey);
  if (cached !== undefined) return cached;
  const { tokens } = highlighter().codeToTokens(code, { lang: resolved, theme: "css-variables" });
  // shiki tokenizes `a\nb` into two lines; a trailing newline (`a\n`) adds a
  // third, empty line the caller's own line array does not carry. Drop that
  // one terminator line so the two structures stay in step. The explicit
  // `last !== undefined` (over `tokens[...]?.length`) keeps a single branch for
  // per-file coverage, matching TerminalBlock's terminator check.
  const last = tokens[tokens.length - 1];
  const lines =
    tokens.length > 1 && last !== undefined && last.length === 0 ? tokens.slice(0, -1) : tokens;
  const highlighted = lines.map((line) =>
    line.map((token) => ({ text: token.content, style: { color: token.color } })),
  );
  linesCache.set(cacheKey, highlighted);
  return highlighted;
}
