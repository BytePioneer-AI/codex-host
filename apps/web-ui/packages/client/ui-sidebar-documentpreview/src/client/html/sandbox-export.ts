/** Lightweight public sub-export for offline HTML multi-file srcdoc bundling. */
export { createHtmlDocument } from "./bootstrap.ts";
export type { HtmlAsset, HtmlBundle } from "./bootstrap.ts";
export { packHtml } from "./pack.ts";
export type { ReadHtmlRelative } from "./pack.ts";
export { decodeText, encodeText } from "./bytes.ts";
