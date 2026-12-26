/** Finite HTML-declared assets; no module, CSS dependency or runtime fetch traversal. */
import type { HtmlAsset, HtmlBundle } from "./bootstrap.ts";
import type { DocumentFileBytes } from "../rpc.ts";
import { decodeText } from "./bytes.ts";

/**
 * A read bound to the original document's session and directory, using ordinary file operations.
 * @param reference - HTML-decoded relative URL, including any query or fragment; the reader resolves its file path.
 * @param signal - cancellation of this packing operation.
 * @returns complete file bytes; permission and read failures reject.
 */
export type ReadHtmlRelative = (
  reference: string,
  signal: AbortSignal,
  image?: boolean,
  maxBytes?: number,
  onBytes?: (count: number) => void,
) => Promise<DocumentFileBytes>;

const MAX_ASSET_BYTES = 4 * 1024 * 1024;
const MAX_TOTAL_BYTES = 32 * 1024 * 1024;
const MAX_ASSETS = 64;

/** Whether this reference can be read relative to the original document, never the parent application URL. */
function relative(reference: string): boolean {
  return (
    reference.length > 0 &&
    !/^(?:[a-z][a-z\d+.-]*:|[/\\#?])/iu.test(reference) &&
    !reference.includes("\0")
  );
}

function localImageReference(reference: string): boolean {
  return relative(reference) || /^(?:\/[^/]|[a-z]:[/\\])/iu.test(reference);
}

function collectImageElements(root: ParentNode): Element[] {
  const images: Element[] = [];
  const visit = (scope: ParentNode): void => {
    for (const element of scope.querySelectorAll("*")) {
      if (element.localName === "img" && element.hasAttribute("src")) {
        images.push(element);
      }
      if (element instanceof HTMLTemplateElement) {
        visit(element.content);
      }
    }
  };
  visit(root);
  return images;
}

function encodedImageUrlLength(mediaType: string, size: number, reference: string): number {
  const fragment = reference.indexOf("#");
  const suffix = fragment < 0 ? "" : reference.slice(fragment);
  return `data:${mediaType};base64,`.length + 4 * Math.ceil(size / 3) + suffix.length;
}

/**
 * Collect static dependencies without executing or mounting document elements in the parent page.
 * Interactive mode never packs local images because its document scripts could read them; a base
 * element leaves URL resolution to the browser there. Basic mode removes base and resolves images
 * beside the source. CSS dependencies and dynamic URLs are unsupported.
 * @param data - complete UTF-8 HTML bytes.
 * @param readRelative - original-document-scoped read, never exposed to the iframe.
 * @param signal - stops reads and prevents publication after cancellation.
 * @returns complete HTML and its finite static asset set; decoding, limits and read failures reject.
 */
export async function packHtml(
  data: Uint8Array<ArrayBuffer>,
  readRelative: ReadHtmlRelative,
  signal: AbortSignal,
  interactive = true,
): Promise<HtmlBundle> {
  signal.throwIfAborted();
  let total = data.byteLength;
  if (total > MAX_TOTAL_BYTES) throw new Error("HTML package exceeds its total byte limit");
  const template = document.createElement("template");
  template.innerHTML = decodeText(data);
  const assets: HtmlAsset[] = [];
  const hasBase = template.content.querySelector("base[href]") !== null;

  const seen = new Set<string>();
  const imageElements = interactive ? [] : [...template.content.querySelectorAll("img[src]")];
  const imageCounts = new Map<string, number>();
  if (!interactive) {
    for (const element of collectImageElements(template.content)) {
      const reference = element.getAttribute("src") as string;
      if (localImageReference(reference)) {
        imageCounts.set(reference, (imageCounts.get(reference) ?? 0) + 1);
      }
    }
  }
  const elements = [
    ...(interactive && !hasBase ? template.content.querySelectorAll("script[src],link[href]") : []),
    ...imageElements,
  ];
  let imageCount = 0;
  let imageBudget = MAX_TOTAL_BYTES;
  let outputTotal = data.byteLength;
  for (const element of elements) {
    if (element.localName === "img") {
      const reference = element.getAttribute("src") as string;
      const key = `image:${reference}`;
      if (!localImageReference(reference) || seen.has(key)) {
        continue;
      }
      seen.add(key);
      if (assets.filter((asset) => asset.kind !== "image").length + imageCount >= MAX_ASSETS) {
        continue;
      }
      imageCount += 1;
      const limit = Math.min(MAX_ASSET_BYTES, MAX_TOTAL_BYTES - total, imageBudget - 1);
      if (limit < 1) {
        continue;
      }
      try {
        signal.throwIfAborted();
        const asset = await readRelative(reference, signal, true, limit, (count) => {
          imageBudget -= count;
        });
        signal.throwIfAborted();
        const size = asset.data.byteLength;
        if (size > MAX_ASSET_BYTES || total + size > MAX_TOTAL_BYTES) {
          continue;
        }
        const mediaType = imageType(asset.data);
        if (mediaType === undefined) {
          continue;
        }
        const occurrences = imageCounts.get(reference) ?? 1;
        const outputCost = encodedImageUrlLength(mediaType, size, reference) * occurrences;
        if (outputTotal + outputCost > MAX_TOTAL_BYTES) {
          continue;
        }
        total += size;
        outputTotal += outputCost;
        assets.push({ kind: "image", reference, data: asset.data, mediaType });
      } catch {
        signal.throwIfAborted();
      }
      continue;
    }
    const script = element.localName === "script";
    const type = element.getAttribute("type")?.trim().toLowerCase() ?? "";
    if (script && !["", "text/javascript", "application/javascript"].includes(type)) continue;
    if (
      !script &&
      !(element.getAttribute("rel") ?? "").toLowerCase().split(/\s+/u).includes("stylesheet")
    )
      continue;
    // The selector requires the corresponding URL attribute.
    const reference = element.getAttribute(script ? "src" : "href") as string;
    const suffix = reference.search(/[?#]/u);
    const path = suffix === -1 ? reference : reference.slice(0, suffix);
    if (!relative(reference) || !(script ? /\.js$/iu : /\.css$/iu).test(path)) continue;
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

function imageType(data: Uint8Array): string | undefined {
  if (
    data.length >= 8 &&
    [137, 80, 78, 71, 13, 10, 26, 10].every((byte, index) => data[index] === byte)
  ) {
    return "image/png";
  }
  if (data.length >= 3 && data[0] === 255 && data[1] === 216 && data[2] === 255) {
    return "image/jpeg";
  }
  const header = String.fromCharCode(...data.subarray(0, 12));
  if (header.startsWith("GIF87a") || header.startsWith("GIF89a")) {
    return "image/gif";
  }
  if (header.startsWith("RIFF") && header.slice(8, 12) === "WEBP") {
    return "image/webp";
  }
  try {
    const text = decodeText(data);
    if (/<!DOCTYPE/iu.test(text)) {
      return undefined;
    }
    const svg = new DOMParser().parseFromString(text, "image/svg+xml");
    if (
      svg.documentElement.localName === "svg" &&
      svg.documentElement.namespaceURI === "http://www.w3.org/2000/svg" &&
      svg.querySelector("parsererror") === null
    ) {
      return "image/svg+xml";
    }
  } catch {
    return undefined;
  }
  return undefined;
}
