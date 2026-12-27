/** A fixed bootstrap runs inside the opaque iframe; no Host callbacks enter its document. */
import { decodeText, encodeText } from "./bytes.ts";

/** One statically declared local script or stylesheet, already read under the source file's authority. */
export interface HtmlAsset {
  readonly kind: "script" | "stylesheet" | "image";
  /** Original HTML attribute, not a Host absolute path. */
  readonly reference: string;
  readonly data: Uint8Array<ArrayBuffer>;
  readonly mediaType?: string;
}

/** One interactive local image already registered as a Host-served handle URL. */
export interface HtmlImageAsset {
  readonly kind: "image";
  /** Original HTML attribute, not a Host absolute path. */
  readonly reference: string;
  readonly mediaType: string;
  /** Absolute URL of a Web server image handle; scripts in the iframe cannot read its bytes or cookie. */
  readonly url: string;
}

/** Systemic reason interactive local images could not be shown. */
export type HtmlImageIssue = "insecure-context" | "unavailable";

/** Complete bytes for one document; dependencies are finite and never requested by iframe messages. */
export interface HtmlBundle {
  readonly data: Uint8Array<ArrayBuffer>;
  readonly assets: readonly HtmlAsset[];
  readonly images?: readonly HtmlImageAsset[];
  /** Local image references deliberately left without a rewritten URL; their src is removed. */
  readonly skippedImages?: readonly string[];
  readonly imageIssue?: HtmlImageIssue;
}

/**
 * Build the outer iframe document. Its resource URLs are created inside the sandbox,
 * because that opaque origin cannot load resource URLs created by the parent.
 * @param bundle - complete HTML bytes and optional static dependencies.
 * @returns bootstrap HTML; invalid UTF-8 throws before navigation.
 */
export function createHtmlDocument(bundle: HtmlBundle): string {
  const assets: Array<{ kind: "script" | "stylesheet"; reference: string; text: string }> = [];
  for (const asset of bundle.assets) {
    if (asset.kind === "image") {
      throw new Error("HTML images are not allowed in interactive preview");
    }
    assets.push({
      kind: asset.kind,
      reference: asset.reference,
      text: decodeText(asset.data),
    });
  }
  const images = (bundle.images ?? [])
    .filter((image) => /^https?:\/\//u.test(image.url))
    .map((image) => ({ reference: image.reference, url: image.url }));
  const payload = encodeText(
    JSON.stringify({
      html: decodeText(bundle.data),
      assets,
      images,
      skippedImages: bundle.skippedImages ?? [],
    }),
  );
  return `<!doctype html><meta charset="utf-8"><script>(()=>{
const bytes=data=>Uint8Array.from(atob(data),character=>character.charCodeAt(0));
const text=data=>new TextDecoder('utf-8',{fatal:true}).decode(bytes(data));
const bundle=JSON.parse(text("${payload}"));
let html=bundle.html;
if(bundle.assets.length||bundle.images.length||bundle.skippedImages.length){
  const parsed=new DOMParser().parseFromString(html,'text/html');
  for(const asset of bundle.assets){
    const script=asset.kind==='script';
    const url=URL.createObjectURL(new Blob([asset.text],{type:script?'application/javascript':'text/css'}));
    const attribute=script?'src':'href';
    for(const element of parsed.querySelectorAll(script?'script[src]':'link[rel~="stylesheet" i][href]')){
      if(element.getAttribute(attribute)===asset.reference)element.setAttribute(attribute,url);
    }
  }
  const imageUrls=new Map(bundle.images.map(image=>[image.reference,image.url]));
  const skippedImages=new Set(bundle.skippedImages);
  const visitImages=scope=>{
    for(const element of scope.querySelectorAll('img[src]')){
      const reference=element.getAttribute('src').trim();
      const url=imageUrls.get(reference);
      if(url!==undefined){
        const fragment=reference.indexOf('#');
        const suffix=fragment<0?'':reference.slice(fragment);
        element.setAttribute('src',url+suffix);
        element.removeAttribute('srcset');
      }else if(skippedImages.has(reference)){
        element.removeAttribute('src');
        element.removeAttribute('srcset');
      }
    }
    for(const template of scope.querySelectorAll('template')){
      visitImages(template.content);
    }
  };
  visitImages(parsed);
  html='<!doctype html>'+parsed.documentElement.outerHTML;
}
document.open();document.write(html);document.close();
})()</script>`;
}
