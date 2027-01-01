/**
 * Self-contained offline HTML multi-file srcdoc packer and bootstrap builder for Web Artifacts.
 * Packs statically declared relative `.js` scripts and `.css` stylesheets into a bounded opaque
 * iframe bootstrap document without exposing any Host callbacks to the iframe.
 */

const BASE64_CHUNK_BYTES = 0x8000;
const MAX_ASSET_BYTES = 4 * 1024 * 1024;
const MAX_TOTAL_BYTES = 32 * 1024 * 1024;
const MAX_ASSETS = 64;

export interface HtmlAsset {
  readonly kind: "script" | "stylesheet";
  readonly reference: string;
  readonly data: Uint8Array<ArrayBuffer>;
}

export interface HtmlBundle {
  readonly data: Uint8Array<ArrayBuffer>;
  readonly assets: readonly HtmlAsset[];
}

export type ReadHtmlRelative = (
  reference: string,
  signal: AbortSignal,
) => Promise<{ readonly data: Uint8Array<ArrayBuffer> }>;

/** Decode complete UTF-8 bytes, rejecting invalid byte sequences. */
export function decodeText(data: Uint8Array<ArrayBuffer>): string {
  return new TextDecoder("utf-8", { fatal: true }).decode(data);
}

/** Encode Unicode text as base64 UTF-8 for embedding into the iframe bootstrap script. */
export function encodeText(text: string): string {
  return encodeBytes(new TextEncoder().encode(text));
}

export function encodeBytes(bytes: Uint8Array): string {
  const chunks: string[] = [];
  for (let offset = 0; offset < bytes.length; offset += BASE64_CHUNK_BYTES) {
    chunks.push(String.fromCharCode(...bytes.subarray(offset, offset + BASE64_CHUNK_BYTES)));
  }
  return btoa(chunks.join(""));
}

function isRelativeRef(reference: string): boolean {
  return (
    reference.length > 0 &&
    !/^(?:[a-z][a-z\d+.-]*:|[/\\#?])/iu.test(reference) &&
    !reference.includes("\0")
  );
}

/** Build the opaque iframe bootstrap document whose Blob URLs are created inside the sandbox. */
export function createHtmlDocument(bundle: HtmlBundle): string {
  const payload = encodeText(
    JSON.stringify({
      html: decodeText(bundle.data),
      assets: bundle.assets.map((asset) => ({
        kind: asset.kind,
        reference: asset.reference,
        text: decodeText(asset.data),
      })),
    }),
  );
  return `<!doctype html><meta charset="utf-8"><script>(()=>{
const bytes=data=>Uint8Array.from(atob(data),character=>character.charCodeAt(0));
const text=data=>new TextDecoder('utf-8',{fatal:true}).decode(bytes(data));
const bundle=JSON.parse(text("${payload}"));
let html=bundle.html;
if(bundle.assets.length){
  const parsed=new DOMParser().parseFromString(html,'text/html');
  for(const asset of bundle.assets){
    const script=asset.kind==='script';
    const url=URL.createObjectURL(new Blob([asset.text],{type:script?'application/javascript':'text/css'}));
    const attribute=script?'src':'href';
    for(const element of parsed.querySelectorAll(script?'script[src]':'link[rel~="stylesheet" i][href]')){
      if(element.getAttribute(attribute)===asset.reference)element.setAttribute(attribute,url);
    }
  }
  html='<!doctype html>'+parsed.documentElement.outerHTML;
}
document.open();document.write(html);document.close();
})()</script>`;
}

/** Collect statically declared relative `.js` scripts and `.css` stylesheets without executing HTML. */
export async function packHtml(
  data: Uint8Array<ArrayBuffer>,
  readRelative: ReadHtmlRelative,
  signal: AbortSignal,
): Promise<HtmlBundle> {
  signal.throwIfAborted();
  let total = data.byteLength;
  if (total > MAX_TOTAL_BYTES) throw new Error("HTML package exceeds its total byte limit");
  const template = document.createElement("template");
  template.innerHTML = decodeText(data);
  const assets: HtmlAsset[] = [];
  if (template.content.querySelector("base[href]") !== null) return { data, assets };

  const seen = new Set<string>();
  for (const element of template.content.querySelectorAll("script[src],link[href]")) {
    const script = element.localName === "script";
    const type = element.getAttribute("type")?.trim().toLowerCase() ?? "";
    if (script && !["", "text/javascript", "application/javascript"].includes(type)) continue;
    if (
      !script &&
      !(element.getAttribute("rel") ?? "").toLowerCase().split(/\s+/u).includes("stylesheet")
    ) {
      continue;
    }
    const reference = element.getAttribute(script ? "src" : "href") as string;
    const suffix = reference.search(/[?#]/u);
    const path = suffix === -1 ? reference : reference.slice(0, suffix);
    if (!isRelativeRef(reference) || !(script ? /\.js$/iu : /\.css$/iu).test(path)) continue;
    const kind = script ? "script" : "stylesheet";
    const key = `${kind}:${reference}`;
    if (seen.has(key)) continue;
    if (assets.length >= MAX_ASSETS) throw new Error("HTML package exceeds its asset count limit");
    signal.throwIfAborted();
    const asset = await readRelative(reference, signal);
    signal.throwIfAborted();
    const size = asset.data.byteLength;
    if (size > MAX_ASSET_BYTES) throw new Error("HTML asset exceeds its byte limit");
    total += size;
    if (total > MAX_TOTAL_BYTES) throw new Error("HTML package exceeds its total byte limit");
    decodeText(asset.data);
    assets.push({ kind, reference, data: asset.data });
    seen.add(key);
  }
  return { data, assets };
}
