/** Finite HTML-declared assets; no module, CSS dependency or runtime fetch traversal. */
import type { HtmlAsset, HtmlBundle, HtmlImageAsset, HtmlImageIssue } from "./bootstrap.ts";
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

export type RegisterHtmlImageResult =
  { readonly url: string } | { readonly failure: "image" | HtmlImageIssue };

/** Register one validated interactive image with the Host and return its handle URL or failure kind. */
export type RegisterHtmlImage = (
  image: { readonly mediaType: string; readonly data: Uint8Array<ArrayBuffer> },
  signal: AbortSignal,
) => Promise<RegisterHtmlImageResult>;

const MAX_ASSET_BYTES = 4 * 1024 * 1024;
export const MAX_TOTAL_BYTES = 32 * 1024 * 1024;
const MAX_ASSETS = 64;
const IMAGE_TIMEOUT_MS = 10_000;

class ImageTimeoutError extends Error {}

async function withImageDeadline<T>(
  operation: (signal: AbortSignal) => Promise<T>,
  signal: AbortSignal,
  deadline: number,
): Promise<T> {
  const controller = new AbortController();
  let abort = () => {};
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    signal.throwIfAborted();
    if (Date.now() >= deadline) {
      throw new ImageTimeoutError();
    }
    const timeout = new Promise<never>((_resolve, reject) => {
      abort = () => {
        reject(signal.reason);
        controller.abort(signal.reason);
      };
      signal.addEventListener("abort", abort, { once: true });
      timer = setTimeout(
        () => {
          reject(new ImageTimeoutError());
          controller.abort();
        },
        Math.max(0, deadline - Date.now()),
      );
    });
    return await Promise.race([operation(controller.signal), timeout]);
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", abort);
  }
}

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

function imageReferenceWithBase(reference: string, base: string | undefined): string {
  if (base === undefined || !relative(reference)) {
    return reference;
  }
  const path = base.split(/[?#]/u, 1)[0]?.replaceAll("\\", "/") ?? "";
  const dotSegment = /(?:^|\/)(?:\.|%2e){1,2}$/iu.test(path);
  const directory = path.endsWith("/")
    ? path
    : dotSegment
      ? `${path}/`
      : path.slice(0, path.lastIndexOf("/") + 1);
  return directory + reference;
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

function interactiveImageUrlLength(url: string, reference: string): number {
  const fragment = reference.indexOf("#");
  return url.length + (fragment < 0 ? 0 : reference.slice(fragment).length);
}

/**
 * Collect static dependencies without executing or mounting document elements in the parent page.
 * Interactive mode registers local images with the Host and rewrites them to short-lived handle
 * URLs, so document scripts never receive image bytes; unrewritten local images lose src/srcset in
 * skippedImages, and systemic transport failures are summarized in imageIssue.
 * Basic mode embeds images as data URLs under a strict no-script CSP. Interactive rewritten image
 * URLs are absolute and skipped local images lose src. Relative local base paths are resolved
 * beside the source; an external base retains the browser's original URL behavior. Basic mode
 * removes base and resolves images beside the source. CSS dependencies and dynamic URLs are unsupported.
 * @param data - complete UTF-8 HTML bytes.
 * @param readRelative - original-document-scoped read, never exposed to the iframe.
 * @param signal - stops reads and prevents publication after cancellation.
 * @param interactive - whether document scripts run.
 * @param registerImage - Host registration for interactive local images.
 * @returns complete HTML and its finite static asset set; decoding, limits and read failures reject.
 */
export async function packHtml(
  data: Uint8Array<ArrayBuffer>,
  readRelative: ReadHtmlRelative,
  signal: AbortSignal,
  interactive = true,
  registerImage?: RegisterHtmlImage,
): Promise<HtmlBundle> {
  signal.throwIfAborted();
  let total = data.byteLength;
  if (total > MAX_TOTAL_BYTES) throw new Error("HTML package exceeds its total byte limit");
  const template = document.createElement("template");
  template.innerHTML = decodeText(data);
  const assets: HtmlAsset[] = [];
  const images: HtmlImageAsset[] = [];
  const baseElement = template.content.querySelector("base[href]");
  const hasBase = baseElement !== null;
  const baseHref = baseElement?.getAttribute("href")?.trim();
  const externalBase =
    interactive &&
    baseHref !== undefined &&
    /^(?:[a-z][a-z\d+.-]*:|[/\\]{2})/iu.test(baseHref) &&
    !/^[a-z]:[/\\]/iu.test(baseHref);

  const seen = new Set<string>();
  const imageElements =
    !interactive || (registerImage !== undefined && !externalBase)
      ? collectImageElements(template.content)
      : [];
  const imageCounts = new Map<string, number>();
  for (const element of imageElements) {
    const reference = (element.getAttribute("src") as string).trim();
    if (localImageReference(reference)) {
      imageCounts.set(reference, (imageCounts.get(reference) ?? 0) + 1);
    }
  }
  const elements = [
    ...(interactive && !hasBase ? template.content.querySelectorAll("script[src],link[href]") : []),
    ...imageElements,
  ];
  const rewrittenImages = new Set<string>();
  let imageIssue: HtmlImageIssue | undefined;
  let imageCount = 0;
  let imageBudget = MAX_TOTAL_BYTES;
  let outputTotal = data.byteLength;
  let imageDeadline: number | undefined;
  for (const element of elements) {
    if (element.localName === "img") {
      const reference = (element.getAttribute("src") as string).trim();
      const key = `image:${reference}`;
      if (!localImageReference(reference) || seen.has(key)) {
        continue;
      }
      seen.add(key);
      if (interactive && imageIssue !== undefined) {
        continue;
      }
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
        const read = (readSignal: AbortSignal) =>
          readRelative(
            imageReferenceWithBase(reference, interactive ? baseHref : undefined),
            readSignal,
            true,
            limit,
            (count) => {
              imageBudget -= count;
            },
          );
        if (interactive) {
          imageDeadline ??= Date.now() + IMAGE_TIMEOUT_MS;
        }
        const asset = interactive
          ? await withImageDeadline(read, signal, imageDeadline as number)
          : await read(signal);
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
        if (interactive) {
          if (registerImage === undefined) {
            continue;
          }
          const registered = await withImageDeadline(
            (registrationSignal) =>
              registerImage({ mediaType, data: asset.data }, registrationSignal),
            signal,
            imageDeadline as number,
          );
          signal.throwIfAborted();
          if ("failure" in registered) {
            if (registered.failure === "insecure-context") {
              imageIssue = "insecure-context";
            } else if (registered.failure === "unavailable") {
              imageIssue ??= "unavailable";
            }
            continue;
          }
          if (!/^https?:\/\//u.test(registered.url)) {
            continue;
          }
          const outputCost = interactiveImageUrlLength(registered.url, reference) * occurrences;
          if (outputTotal + outputCost > MAX_TOTAL_BYTES) {
            continue;
          }
          total += size;
          outputTotal += outputCost;
          images.push({
            kind: "image",
            reference,
            mediaType,
            url: registered.url,
          });
          rewrittenImages.add(reference);
          continue;
        }
        const outputCost = encodedImageUrlLength(mediaType, size, reference) * occurrences;
        if (outputTotal + outputCost > MAX_TOTAL_BYTES) {
          continue;
        }
        total += size;
        outputTotal += outputCost;
        assets.push({ kind: "image", reference, data: asset.data, mediaType });
      } catch (error) {
        signal.throwIfAborted();
        if (error instanceof ImageTimeoutError) {
          imageIssue = "unavailable";
        }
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
  if (!interactive) {
    return { data, assets };
  }
  const skippedImages = [...imageCounts.keys()].filter(
    (reference) => !rewrittenImages.has(reference),
  );
  return {
    data,
    assets,
    images,
    ...(skippedImages.length === 0 ? {} : { skippedImages }),
    ...(imageIssue === undefined ? {} : { imageIssue }),
  };
}

function imageType(data: Uint8Array<ArrayBuffer>): string | undefined {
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
