import { RELEASE_ANNOUNCEMENT_MAX_VISUAL_SVG_LENGTH } from "@codexhost/shared-contracts";

const SVG_NAMESPACE = "http://www.w3.org/2000/svg";
const PARSER_ERROR_NAMESPACE = "http://www.mozilla.org/newlayout/xml/parsererror.xml";
const MAX_SVG_DEPTH = 16;
const MAX_SVG_NODES = 500;

const ALLOWED_SVG_TAGS = new Set([
  "svg",
  "g",
  "rect",
  "circle",
  "ellipse",
  "line",
  "polyline",
  "polygon",
  "path",
  "text",
  "tspan",
  "defs",
  "clipPath",
]);

const RENDERABLE_SVG_TAGS = new Set([
  "rect",
  "circle",
  "ellipse",
  "line",
  "polyline",
  "polygon",
  "path",
  "text",
]);

const TEXT_CONTAINER_TAGS = new Set(["text", "tspan"]);

const ALLOWED_SVG_ATTRIBUTES = new Set([
  "viewBox",
  "width",
  "height",
  "preserveAspectRatio",
  "fill",
  "fill-opacity",
  "stroke",
  "stroke-width",
  "stroke-linecap",
  "stroke-linejoin",
  "stroke-dasharray",
  "stroke-opacity",
  "opacity",
  "rx",
  "ry",
  "x",
  "y",
  "x1",
  "y1",
  "x2",
  "y2",
  "cx",
  "cy",
  "r",
  "d",
  "points",
  "transform",
  "font-size",
  "font-weight",
  "font-family",
  "text-anchor",
  "dominant-baseline",
  "letter-spacing",
  "clip-path",
  "id",
]);

const SAFE_FRAGMENT_ID_PATTERN = /^[\w-]+$/u;
const SAFE_LOCAL_URL_PATTERN = /^url\(#([\w-]+)\)$/u;
const SAFE_CSS_VAR_PATTERN = /^var\(--(?:announcement|settings)-[a-z0-9-]+\)$/u;
const URL_CALL_PATTERN = /url\s*\(/iu;
const VAR_CALL_PATTERN = /var\s*\(/iu;

export interface SanitizeReleaseAnnouncementSvgOptions {
  /** Optional prefix applied to `id` and `url(#id)` references to prevent Shadow DOM collisions. */
  readonly idPrefix?: string;
}

function isAllowedSvgNamespace(namespaceURI: string | null): boolean {
  return namespaceURI === null || namespaceURI === SVG_NAMESPACE;
}

function sanitizeAttributeValue(name: string, rawValue: string, idPrefix: string): string | null {
  const value = rawValue.trim();
  if (value.length === 0) return null;

  const compactLower = value.replace(/[\u0000-\u0020]+/gu, "").toLowerCase();
  if (
    compactLower.includes("javascript:") ||
    compactLower.includes("data:") ||
    compactLower.includes("vbscript:") ||
    compactLower.includes("expression(")
  ) {
    return null;
  }

  if (URL_CALL_PATTERN.test(value)) {
    if (name !== "clip-path" && name !== "fill" && name !== "stroke") return null;
    const match = SAFE_LOCAL_URL_PATTERN.exec(value);
    if (!match) return null;
    return `url(#${idPrefix}${match[1]})`;
  }

  if (VAR_CALL_PATTERN.test(value)) {
    if (name !== "fill" && name !== "stroke") return null;
    return SAFE_CSS_VAR_PATTERN.test(value) ? value : null;
  }

  if (name === "id") {
    return SAFE_FRAGMENT_ID_PATTERN.test(value) ? `${idPrefix}${value}` : null;
  }

  return value;
}

/**
 * Parse and rebuild a static SVG illustration strictly via `DOMParser` and
 * `createElementNS`, stripping disallowed tags, event handlers, scripts,
 * external URLs, and unsafe CSS variable references.
 */
export function sanitizeReleaseAnnouncementSvg(
  rawSvg: string,
  ownerDocument: Document,
  options: SanitizeReleaseAnnouncementSvgOptions = {},
): SVGSVGElement | null {
  if (
    typeof rawSvg !== "string" ||
    rawSvg.length === 0 ||
    rawSvg.length > RELEASE_ANNOUNCEMENT_MAX_VISUAL_SVG_LENGTH ||
    rawSvg.trim().length === 0
  ) {
    return null;
  }

  const ParserCtor =
    ownerDocument.defaultView?.DOMParser ?? (typeof DOMParser !== "undefined" ? DOMParser : null);
  if (!ParserCtor) return null;

  let parsed: Document;
  try {
    parsed = new ParserCtor().parseFromString(rawSvg, "image/svg+xml");
  } catch {
    return null;
  }

  if (
    parsed.getElementsByTagName("parsererror").length > 0 ||
    parsed.getElementsByTagNameNS(PARSER_ERROR_NAMESPACE, "parsererror").length > 0
  ) {
    return null;
  }

  const sourceRoot = parsed.documentElement;
  if (
    !sourceRoot ||
    sourceRoot.localName !== "svg" ||
    !isAllowedSvgNamespace(sourceRoot.namespaceURI)
  ) {
    return null;
  }

  const idPrefix = options.idPrefix ?? "";
  let nodeCount = 0;
  let hasRenderableContent = false;

  const cloneElement = (source: Element, depth: number, insideDefs: boolean): SVGElement | null => {
    if (depth > MAX_SVG_DEPTH || nodeCount >= MAX_SVG_NODES) return null;
    const tag = source.localName;
    if (!ALLOWED_SVG_TAGS.has(tag) || !isAllowedSvgNamespace(source.namespaceURI)) {
      return null;
    }

    nodeCount += 1;
    const element = ownerDocument.createElementNS(SVG_NAMESPACE, tag);
    const nextInsideDefs = insideDefs || tag === "defs" || tag === "clipPath";
    if (!nextInsideDefs && RENDERABLE_SVG_TAGS.has(tag)) {
      hasRenderableContent = true;
    }

    for (const attribute of Array.from(source.attributes)) {
      if (attribute.prefix !== null || attribute.namespaceURI !== null) continue;
      const name = attribute.name;
      if (/^on/iu.test(name) || name.toLowerCase() === "href") continue;
      if (!ALLOWED_SVG_ATTRIBUTES.has(name)) continue;
      const sanitized = sanitizeAttributeValue(name, attribute.value, idPrefix);
      if (sanitized !== null) {
        element.setAttribute(name, sanitized);
      }
    }

    const allowTextNodes = TEXT_CONTAINER_TAGS.has(tag);
    for (const child of Array.from(source.childNodes)) {
      if (child.nodeType === 1) {
        const clonedChild = cloneElement(child as Element, depth + 1, nextInsideDefs);
        if (clonedChild) element.append(clonedChild);
      } else if (child.nodeType === 3 && allowTextNodes && child.nodeValue) {
        element.append(ownerDocument.createTextNode(child.nodeValue));
      }
    }

    return element;
  };

  const sanitizedRoot = cloneElement(sourceRoot, 0, false);
  if (!sanitizedRoot || !hasRenderableContent) return null;

  sanitizedRoot.setAttribute("width", "100%");
  sanitizedRoot.setAttribute("height", "100%");
  sanitizedRoot.setAttribute("preserveAspectRatio", "xMidYMid meet");
  sanitizedRoot.setAttribute("aria-hidden", "true");

  return sanitizedRoot as SVGSVGElement;
}
