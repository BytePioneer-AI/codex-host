const REACT_ENTRY_EXT_RE = /\.(?:jsx|tsx)$/iu;
const INLINE_JSX_SCRIPT_RE =
  /<script\b[^>]*\btype\s*=\s*(?:"text\/(?:jsx|tsx|babel)"|'text\/(?:jsx|tsx|babel)'|text\/(?:jsx|tsx|babel)(?=[\s>]))[^>]*>/iu;

export function isReactWebEntryPath(entryPath: string): boolean {
  return REACT_ENTRY_EXT_RE.test(entryPath.split(/[?#]/u)[0]?.trim() ?? "");
}

export function hasInlineJsxScript(html: string): boolean {
  return INLINE_JSX_SCRIPT_RE.test(html.replace(/<!--[\s\S]*?-->/gu, ""));
}
