const prefix = "::browser-complete{";

/** Only a standalone native commentary item is a browser completion, never a Markdown example. */
export function nativeBrowserCommentary(text: string, settled: boolean): string {
  if (!text.startsWith(prefix)) return !settled && prefix.startsWith(text) ? "" : text;
  // The Web journal is append-only. Wait until a trailing explanation can no longer arrive.
  if (!settled) return "";
  const match = text.match(/^::browser-complete\{title="((?:[^"\\\r\n]|\\["\\])*)"\}\s*$/u);
  const title = match?.[1]?.replace(/\\(["\\])/gu, "$1").trim();
  // The title is plain text even though commentary is rendered as Markdown.
  return title ? title.replace(/[\\`*_[\])<>~$!#|&:+.=-]/gu, "\\$&") : text;
}
