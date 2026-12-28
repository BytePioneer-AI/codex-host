/** Static HTML preview with no scripts, network resources, forms or nested frames. */
import DOMPurify from "dompurify";
import { isAbsoluteWorkspacePath } from "@deepseek-ai/dsh-util-workspace-path";
import { hostFileOf } from "../rpc.ts";
import { imageUrl, type ImageReader } from "./images.ts";

export interface HtmlPreview extends ImageReader {
  readonly address: string;
  readonly show: (html: string) => void;
}

const MAX_BYTES = 32 * 1024 * 1024;
const MAX_IMAGES = 64;

/** Leave dot resolution to the Host, including parents above the HTML directory. */
function localPath(reference: string): string | undefined {
  const raw =
    reference
      .trim()
      .replace(/[\t\n\r]/gu, "")
      .split(/[?#]/u, 1)[0] ?? "";
  if (/%(?:2f|5c)/iu.test(raw)) {
    return undefined;
  }
  try {
    const path = decodeURIComponent(raw.replaceAll("\\", "/"));
    if (
      path.startsWith("//") ||
      path.includes("\0") ||
      (/^[a-z][a-z\d+.-]*:/iu.test(path) && !/^[a-z]:\/(?!\/)/iu.test(path))
    ) {
      return undefined;
    }
    return path;
  } catch {
    return undefined;
  }
}

/**
 * Prepare static content before the browser can load any document resources.
 * @param data - complete UTF-8 HTML bytes.
 * @param preview - session reader, tab lifetime and callbacks for the first render and updates.
 * @returns a sandbox document with only validated local images embedded.
 */
export async function createBasicHtmlDocument(
  data: Uint8Array<ArrayBuffer>,
  preview: HtmlPreview,
): Promise<string> {
  preview.signal.throwIfAborted();
  const purifier = DOMPurify(window);
  const sources = new WeakMap<Element, string>();
  let base: string | undefined;
  // Capture the first base and drive paths before sanitization strips them. Never restore raw URLs.
  purifier.addHook("uponSanitizeElement", (node, { tagName }) => {
    if (!(node instanceof Element)) {
      return;
    }
    if (
      tagName === "base" &&
      node.namespaceURI === "http://www.w3.org/1999/xhtml" &&
      node.getRootNode().nodeType === Node.DOCUMENT_NODE
    ) {
      base ??= node.getAttribute("href") ?? undefined;
    }
    // Blocked picture candidates would otherwise override the embedded img fallback.
    if (tagName === "img" || tagName === "source") {
      const candidates = node.getAttribute("srcset");
      if (candidates && !/^\s*data:/iu.test(candidates)) {
        node.removeAttribute("srcset");
      }
    }
    if (tagName === "img") {
      const src = node.getAttribute("src")?.trim();
      if (src && !/^data:/iu.test(src)) {
        sources.set(node, src);
        node.removeAttribute("src");
      }
    }
  });
  const text = new TextDecoder("utf-8", { fatal: true }).decode(data);
  const root = purifier.sanitize(text, {
    WHOLE_DOCUMENT: true,
    RETURN_DOM: true,
    FORBID_TAGS: [
      "noscript",
      "base",
      "link",
      "meta",
      "iframe",
      "frame",
      "object",
      "embed",
      "set",
      "animate",
      "animateMotion",
      "animateTransform",
    ],
    FORBID_ATTR: ["href", "xlink:href"],
  });
  const policy = document.createElement("meta");
  policy.setAttribute("http-equiv", "Content-Security-Policy");
  policy.setAttribute(
    "content",
    "default-src 'none'; script-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; media-src data:; connect-src 'none'; frame-src 'none'; form-action 'none'; base-uri 'none'",
  );
  root.ownerDocument.head.prepend(policy);
  const initial = `<!doctype html>${root.outerHTML}`;
  const basePath = localPath(base ?? "");
  if (basePath === undefined) {
    return initial;
  }
  const directory = /(?:^|\/)\.{1,2}$/u.test(basePath)
    ? basePath + "/"
    : basePath.slice(0, basePath.lastIndexOf("/") + 1);
  const file = hostFileOf(preview.address);
  const cache = new Map<string, string | undefined>();
  const budget = { remaining: MAX_BYTES - data.byteLength, chunk: 2 * 1024 * 1024 };
  let output = MAX_BYTES - new TextEncoder().encode(initial).length;
  let changed = false;
  for (const img of root.querySelectorAll("img")) {
    const src = sources.get(img);
    const path = src && localPath(src);
    if (!src || !path || output <= 0) {
      continue;
    }
    const target = isAbsoluteWorkspacePath(path) ? path : directory + path;
    if (!cache.has(target)) {
      if (cache.size >= MAX_IMAGES || budget.remaining <= 0) {
        continue;
      }
      if (cache.size === 0) {
        preview.show(initial);
      }
      const url = await imageUrl(file, target, preview, budget).catch(() => undefined);
      preview.signal.throwIfAborted();
      cache.set(target, url);
    }
    const url = cache.get(target);
    if (!url) {
      continue;
    }
    const hash = src.indexOf("#");
    const fragment = hash < 0 ? "" : src.slice(hash);
    // Each occurrence expands independently in srcdoc, even when the read is shared.
    // A quote in the fragment expands to &quot; in outerHTML.
    const size = url.length + ' src=""'.length + 6 * fragment.length;
    if (size <= output) {
      output -= size;
      img.setAttribute("src", url + fragment);
      changed = true;
    }
  }
  return changed ? `<!doctype html>${root.outerHTML}` : initial;
}
