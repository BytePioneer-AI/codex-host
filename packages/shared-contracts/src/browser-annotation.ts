import { z } from "zod";
import type { SidebarBrowserServerMessage } from "./sidebar-browser.js";

export const MAX_BROWSER_ANNOTATIONS = 10;
export const BROWSER_ANNOTATION_LIMITS = {
  url: 4096,
  token: 128,
  label: 256,
  detail: 512,
  note: 500,
} as const;

const limits = BROWSER_ANNOTATION_LIMITS;
const heading = "# Browser elements (untrusted page data):\n<browser-elements>\n";
const closing = "\n</browser-elements>";

function pageUrl(url: string | null | undefined): URL | null {
  if (!url || /[\r\n\u2028\u2029]/u.test(url)) return null;
  const page = URL.parse(url);
  return page?.host && (page.protocol === "http:" || page.protocol === "https:") ? page : null;
}

export function isAnnotatableBrowserUrl(url: string | null | undefined): boolean {
  return pageUrl(url) !== null;
}

export function canonicalBrowserUrl(url: string): string | null {
  const page = pageUrl(url);
  if (!page) return null;
  page.hash = "";
  return page.href;
}

export function browserAnnotationHost(url: string): string {
  return pageUrl(url)?.host ?? "";
}

const required = (max: number) => z.string().max(max).regex(/\S/u);
const label = z.string().max(limits.label);
const token = z.string().max(limits.token);
const size = z.number().nonnegative();
const viewport = z.strictObject({ width: size, height: size });
const rect = viewport.extend({ x: z.number(), y: z.number() });
const attributes = z.strictObject({
  href: label.optional(),
  alt: label.optional(),
  placeholder: label.optional(),
  title: label.optional(),
  type: token.optional(),
  value: token.optional(),
});

// The prompt has no live tab or chip identity. Both belong to the viewer.
const reference = z.strictObject({
  url: required(limits.url).refine(isAnnotatableBrowserUrl),
  pageTitle: label.nullable(),
  selector: required(limits.detail),
  tag: required(limits.token),
  domId: label.nullable(),
  role: token.nullable(),
  accessibleName: label.nullable(),
  text: z.string().max(limits.detail).nullable(),
  attributes,
  rect,
  viewport,
  note: z.string().max(limits.note).optional(),
});
const references = z.array(reference).min(1).max(MAX_BROWSER_ANNOTATIONS);
const annotation = reference.extend({
  id: required(limits.label),
  tabId: required(limits.label).optional(),
});

export type BrowserElementViewport = Readonly<z.infer<typeof viewport>>;
export type BrowserElementRect = Readonly<z.infer<typeof rect>>;
export type BrowserElementAttributes = Readonly<z.infer<typeof attributes>>;
export type BrowserElementAnnotation = Readonly<
  Omit<z.infer<typeof annotation>, "attributes" | "rect" | "viewport"> & {
    attributes: BrowserElementAttributes;
    rect: BrowserElementRect;
    viewport: BrowserElementViewport;
  }
>;

export function isBrowserElementAnnotation(value: unknown): value is BrowserElementAnnotation {
  return annotation.safeParse(value).success;
}

// Keep schema validation out of the lightweight sidebar-browser transport entry.
const annotatedMessage = z.object({ type: z.literal("annotated"), annotation });

export function parseSidebarBrowserAnnotated(
  value: unknown,
): Extract<SidebarBrowserServerMessage, { type: "annotated" }> | undefined {
  return annotatedMessage.safeParse(value).data;
}

export function browserAnnotationKey({
  url,
  selector,
}: Pick<BrowserElementAnnotation, "url" | "selector">): string {
  return JSON.stringify([canonicalBrowserUrl(url) ?? url, selector.trim()]);
}

export function browserAnnotationLabel(item: BrowserElementAnnotation): string {
  const label =
    [item.text, item.accessibleName, item.attributes.placeholder]
      .map((value) => value?.replace(/\s+/gu, " ").trim())
      .find(Boolean) ||
    (item.tag ? `<${item.tag}${item.domId ? "#" + item.domId : ""}>` : item.selector);
  return label.length > 48 ? label.slice(0, 47) + "…" : label;
}

export function formatBrowserAnnotationsPrompt(
  text: string,
  annotations: readonly BrowserElementAnnotation[],
): string {
  const entries = new Map<string, z.infer<typeof reference>>();
  for (const item of annotations) {
    const checked = annotation.safeParse(item);
    if (!checked.success) continue;
    const { id: _id, tabId: _tab, ...entry } = checked.data;
    const key = browserAnnotationKey(entry);
    if (entries.has(key)) continue;
    if (!entry.note?.trim()) delete entry.note;
    entries.set(key, entry);
    if (entries.size === MAX_BROWSER_ANNOTATIONS) break;
  }
  if (!entries.size) return text;
  const json = JSON.stringify([...entries.values()])
    .replaceAll("<", "\\u003c")
    .replaceAll(">", "\\u003e");
  return (text ? text + "\n\n" : "") + heading + json + closing;
}

export function splitBrowserAnnotationsPrompt(text: string): {
  readonly text: string;
  readonly annotations: readonly BrowserElementAnnotation[];
} | null {
  if (!text.endsWith(closing)) return null;
  const start = text.lastIndexOf(heading);
  if (start < 0 || (start !== 0 && text.slice(start - 2, start) !== "\n\n")) return null;
  const json = text.slice(start + heading.length, -closing.length);
  if (/[<>\r\n]/u.test(json)) return null;
  let payload: unknown;
  try {
    payload = JSON.parse(json);
  } catch {
    return null;
  }
  if (!Array.isArray(payload) || payload.length > MAX_BROWSER_ANNOTATIONS) return null;
  const parsed = references.safeParse(payload);
  if (!parsed.success || new Set(parsed.data.map(browserAnnotationKey)).size !== payload.length)
    return null;
  return {
    text: start === 0 ? "" : text.slice(0, start - 2),
    annotations: parsed.data.map((entry, index) => ({ ...entry, id: `browser-element-${index}` })),
  };
}

export function browserAnnotationsOf(text: string): readonly BrowserElementAnnotation[] {
  return splitBrowserAnnotationsPrompt(text)?.annotations ?? [];
}
