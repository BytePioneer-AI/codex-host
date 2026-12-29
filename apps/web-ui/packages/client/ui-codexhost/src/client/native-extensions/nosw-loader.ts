/**
 * Relay v2 No-SW asset loaders for unified Host Web extensions (`page`, `widget`, `web`).
 *
 * Without a Service Worker, browser-initiated `<link href>` and native `import(url)` bypass
 * `window.fetch` and miss the E2EE tunnel. In No-SW mode, these helpers fetch JS and CSS
 * through `window.fetch` (proxied over the tunnel), recursively resolve static relative ESM
 * imports into Blob URLs, and inject fetched CSS as `<style>` elements (including Shadow DOM).
 */
import { isRelayV2NoSw } from "@deepseek-ai/dsh-client-store";

interface RelativeSpecifierMatch {
  /** Index of the opening quote character of the specifier string literal. */
  readonly quoteStart: number;
  /** Index immediately after the closing quote character. */
  readonly quoteEnd: number;
  /** Raw unquoted relative specifier (starts with `./` or `../`). */
  readonly specifier: string;
}

function isIdentStart(code: number): boolean {
  return (
    (code >= 65 && code <= 90) || // A-Z
    (code >= 97 && code <= 122) || // a-z
    code === 95 || // _
    code === 36 // $
  );
}

function isIdentPart(code: number): boolean {
  return isIdentStart(code) || (code >= 48 && code <= 57);
}

function skipWsAndComments(source: string, index: number): number {
  const len = source.length;
  let pos = index;
  while (pos < len) {
    const ch = source.charCodeAt(pos);
    if (ch === 32 || ch === 9 || ch === 10 || ch === 13 || ch === 0xfeff) {
      pos += 1;
      continue;
    }
    if (ch === 47 && pos + 1 < len) {
      const next = source.charCodeAt(pos + 1);
      if (next === 47) {
        pos += 2;
        while (pos < len && source.charCodeAt(pos) !== 10 && source.charCodeAt(pos) !== 13) {
          pos += 1;
        }
        continue;
      }
      if (next === 42) {
        pos += 2;
        while (
          pos + 1 < len &&
          !(source.charCodeAt(pos) === 42 && source.charCodeAt(pos + 1) === 47)
        ) {
          pos += 1;
        }
        pos = Math.min(len, pos + 2);
        continue;
      }
    }
    break;
  }
  return pos;
}

function readStringLiteral(
  source: string,
  start: number,
): { readonly value: string; readonly end: number } | undefined {
  const quote = source.charCodeAt(start);
  if (quote !== 34 && quote !== 39) return undefined;
  let pos = start + 1;
  let value = "";
  while (pos < source.length) {
    const ch = source.charCodeAt(pos);
    if (ch === 92) {
      if (pos + 1 >= source.length) return undefined;
      value += source[pos + 1]!;
      pos += 2;
      continue;
    }
    if (ch === quote) {
      return { value, end: pos + 1 };
    }
    if (ch === 10 || ch === 13) return undefined;
    value += source[pos]!;
    pos += 1;
  }
  return undefined;
}

function skipTemplateLiteral(source: string, start: number): number {
  let pos = start + 1;
  while (pos < source.length) {
    const ch = source.charCodeAt(pos);
    if (ch === 92) {
      pos += 2;
      continue;
    }
    if (ch === 96) return pos + 1;
    pos += 1;
  }
  return source.length;
}

/**
 * Scan static ESM `import ... from "..."`, side-effect `import "..."`, and `export ... from "..."`
 * clauses whose specifiers are relative (`./` or `../`), ignoring comments and string literals.
 */
export function findRelativeEsmSpecifiers(source: string): readonly RelativeSpecifierMatch[] {
  const matches: RelativeSpecifierMatch[] = [];
  const len = source.length;
  let pos = 0;

  while (pos < len) {
    pos = skipWsAndComments(source, pos);
    if (pos >= len) break;
    const ch = source.charCodeAt(pos);

    if (ch === 34 || ch === 39) {
      const lit = readStringLiteral(source, pos);
      pos = lit ? lit.end : pos + 1;
      continue;
    }
    if (ch === 96) {
      pos = skipTemplateLiteral(source, pos);
      continue;
    }

    if (isIdentStart(ch)) {
      const identStart = pos;
      pos += 1;
      while (pos < len && isIdentPart(source.charCodeAt(pos))) pos += 1;
      const word = source.slice(identStart, pos);

      // Ignore property accesses like `foo.import` or `foo.export`.
      let prev = identStart - 1;
      while (prev >= 0 && (source.charCodeAt(prev) === 32 || source.charCodeAt(prev) === 9)) {
        prev -= 1;
      }
      if (prev >= 0 && source.charCodeAt(prev) === 46) continue;

      if (word !== "import" && word !== "export") continue;

      let cursor = skipWsAndComments(source, pos);
      if (cursor >= len) break;

      // Side-effect `import "./file.js"`
      if (word === "import") {
        const directLit = readStringLiteral(source, cursor);
        if (directLit !== undefined) {
          if (directLit.value.startsWith("./") || directLit.value.startsWith("../")) {
            matches.push({
              quoteStart: cursor,
              quoteEnd: directLit.end,
              specifier: directLit.value,
            });
          }
          pos = directLit.end;
          continue;
        }
        // Skip dynamic `import(...)` and `import.meta`.
        const nextChar = source.charCodeAt(cursor);
        if (nextChar === 40 || nextChar === 46) {
          pos = cursor + 1;
          continue;
        }
      }

      // Scan clause tokens until `from "..."` or statement boundary.
      let braceDepth = 0;
      let foundFrom = false;
      while (cursor < len) {
        cursor = skipWsAndComments(source, cursor);
        if (cursor >= len) break;
        const c = source.charCodeAt(cursor);
        if (c === 123) {
          braceDepth += 1;
          cursor += 1;
          continue;
        }
        if (c === 125) {
          if (braceDepth === 0) break;
          braceDepth -= 1;
          cursor += 1;
          continue;
        }
        if (c === 59 || (braceDepth === 0 && (c === 40 || c === 61))) {
          break;
        }
        if (c === 34 || c === 39) {
          const lit = readStringLiteral(source, cursor);
          cursor = lit ? lit.end : cursor + 1;
          continue;
        }
        if (isIdentStart(c)) {
          const wStart = cursor;
          cursor += 1;
          while (cursor < len && isIdentPart(source.charCodeAt(cursor))) cursor += 1;
          const clauseWord = source.slice(wStart, cursor);
          if (braceDepth === 0 && clauseWord === "from") {
            const specPos = skipWsAndComments(source, cursor);
            const specLit = readStringLiteral(source, specPos);
            if (specLit !== undefined) {
              if (specLit.value.startsWith("./") || specLit.value.startsWith("../")) {
                matches.push({
                  quoteStart: specPos,
                  quoteEnd: specLit.end,
                  specifier: specLit.value,
                });
              }
              pos = specLit.end;
              foundFrom = true;
            }
            break;
          }
          if (
            word === "export" &&
            braceDepth === 0 &&
            (clauseWord === "default" ||
              clauseWord === "function" ||
              clauseWord === "class" ||
              clauseWord === "const" ||
              clauseWord === "let" ||
              clauseWord === "var" ||
              clauseWord === "async")
          ) {
            break;
          }
          continue;
        }
        cursor += 1;
      }
      if (!foundFrom) pos = cursor;
      continue;
    }

    pos += 1;
  }

  return matches;
}

export interface ImportHostExtensionModuleOptions {
  readonly fetchImpl?: typeof fetch;
  readonly importImpl?: (specifier: string) => Promise<unknown>;
  readonly forceNoSw?: boolean;
}

/**
 * Dynamically import a Host Web extension ESM module. In Relay v2 No-SW mode, fetches the
 * module (and any static relative ESM imports) via `window.fetch` so traffic stays inside the
 * E2EE tunnel, loads from temporary Blob URLs, and revokes all Blob URLs once evaluated.
 */
export async function importHostExtensionModule(
  url: string,
  options: ImportHostExtensionModuleOptions = {},
): Promise<unknown> {
  const importImpl =
    options.importImpl ?? ((specifier: string) => import(/* @vite-ignore */ specifier));
  const noSw = options.forceNoSw ?? isRelayV2NoSw();
  if (!noSw) {
    return importImpl(url);
  }

  const fetchImpl = options.fetchImpl ?? ((...args) => fetch(...args));
  const createdBlobUrls: string[] = [];
  const blobUrlByHref = new Map<string, Promise<string>>();
  const visiting = new Set<string>();

  const loadModuleAsBlobUrl = (moduleUrl: string): Promise<string> => {
    const existing = blobUrlByHref.get(moduleUrl);
    if (existing !== undefined) return existing;

    const promise = (async (): Promise<string> => {
      visiting.add(moduleUrl);
      try {
        const response = await fetchImpl(moduleUrl, { credentials: "same-origin" });
        if (!response.ok) {
          throw new Error(
            `Failed to fetch extension module ${moduleUrl} (HTTP ${String(response.status)})`,
          );
        }
        const source = await response.text();
        const relativeMatches = findRelativeEsmSpecifiers(source);
        let rewritten = source;

        if (relativeMatches.length > 0) {
          const replacements: Array<{
            readonly quoteStart: number;
            readonly quoteEnd: number;
            readonly blobUrl: string;
          }> = [];
          for (const match of relativeMatches) {
            let childHref: string;
            try {
              childHref = new URL(match.specifier, moduleUrl).href;
            } catch {
              continue;
            }
            if (visiting.has(childHref)) continue;
            const childBlobUrl = await loadModuleAsBlobUrl(childHref);
            replacements.push({
              quoteStart: match.quoteStart,
              quoteEnd: match.quoteEnd,
              blobUrl: childBlobUrl,
            });
          }
          for (let index = replacements.length - 1; index >= 0; index -= 1) {
            const rep = replacements[index]!;
            rewritten =
              rewritten.slice(0, rep.quoteStart) +
              JSON.stringify(rep.blobUrl) +
              rewritten.slice(rep.quoteEnd);
          }
        }

        const blobUrl = URL.createObjectURL(new Blob([rewritten], { type: "text/javascript" }));
        createdBlobUrls.push(blobUrl);
        return blobUrl;
      } finally {
        visiting.delete(moduleUrl);
      }
    })();

    blobUrlByHref.set(moduleUrl, promise);
    return promise;
  };

  try {
    const entryBlobUrl = await loadModuleAsBlobUrl(url);
    return await importImpl(entryBlobUrl);
  } finally {
    for (const blobUrl of createdBlobUrls) {
      URL.revokeObjectURL(blobUrl);
    }
  }
}

export interface MountHostExtensionStyleOptions {
  readonly doc: Document;
  readonly target: ParentNode;
  readonly url: string;
  readonly position?: "append" | "prepend";
  readonly attribute?: { readonly name: string; readonly value: string };
  readonly signal?: AbortSignal;
  readonly fetchImpl?: typeof fetch;
  readonly forceNoSw?: boolean;
}

export interface MountedHostExtensionStyle {
  readonly element: HTMLLinkElement | HTMLStyleElement;
  readonly ready: Promise<void>;
  remove(): void;
}

/**
 * Mount a Host Web extension stylesheet into `document.head` or a ShadowRoot.
 * Uses a normal `<link rel="stylesheet">` when SW/direct HTTP is active, and fetches CSS text
 * via `window.fetch` into an inline `<style>` element under Relay v2 No-SW mode.
 */
export function mountHostExtensionStyle(
  options: MountHostExtensionStyleOptions,
): MountedHostExtensionStyle {
  const {
    doc,
    target,
    url,
    position = "append",
    attribute,
    signal,
    fetchImpl = (...args) => fetch(...args),
    forceNoSw,
  } = options;
  const noSw = forceNoSw ?? isRelayV2NoSw();

  if (!noSw) {
    const link = doc.createElement("link");
    link.rel = "stylesheet";
    if (attribute !== undefined) {
      link.setAttribute(attribute.name, attribute.value);
    }
    link.href = url;
    // A stylesheet that fails to load does not keep the extension from mounting.
    const ready = new Promise<void>((resolve) => {
      link.addEventListener("load", () => resolve());
      link.addEventListener("error", () => resolve());
      signal?.addEventListener("abort", () => resolve());
    });
    if (position === "prepend") target.prepend(link);
    else target.append(link);
    return {
      element: link,
      ready,
      remove() {
        link.remove();
      },
    };
  }

  const style = doc.createElement("style");
  if (attribute !== undefined) {
    style.setAttribute(attribute.name, attribute.value);
  }
  if (position === "prepend") target.prepend(style);
  else target.append(style);

  const controller = new AbortController();
  let disposed = false;
  const onExternalAbort = (): void => {
    disposed = true;
    controller.abort();
  };
  if (signal !== undefined) {
    if (signal.aborted) {
      disposed = true;
      controller.abort();
    } else {
      signal.addEventListener("abort", onExternalAbort, { once: true });
    }
  }

  const ready = (async (): Promise<void> => {
    if (disposed || controller.signal.aborted) return;
    try {
      const response = await fetchImpl(url, {
        credentials: "same-origin",
        signal: controller.signal,
      });
      if (disposed || controller.signal.aborted) return;
      if (!response.ok) {
        console.warn(
          `[host-extensions] failed to fetch stylesheet ${url} (HTTP ${String(response.status)})`,
        );
        return;
      }
      const cssText = await response.text();
      if (disposed || controller.signal.aborted || !style.isConnected) return;
      style.textContent = cssText;
    } catch (error) {
      if (!disposed && !controller.signal.aborted) {
        console.warn(`[host-extensions] failed to fetch stylesheet ${url}`, error);
      }
    } finally {
      signal?.removeEventListener("abort", onExternalAbort);
    }
  })();

  return {
    element: style,
    ready,
    remove() {
      if (disposed) return;
      disposed = true;
      signal?.removeEventListener("abort", onExternalAbort);
      controller.abort();
      style.remove();
    },
  };
}
