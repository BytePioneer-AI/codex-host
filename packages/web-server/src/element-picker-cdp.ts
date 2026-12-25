/**
 * Safe, bounded CDP element inspection for server-streamed sidebar browser tabs.
 *
 * Uses pure CDP `DOM.*` + `Page.getLayoutMetrics` calls only: never evaluates
 * page scripts, never dumps full HTML, and strictly strips form values, passwords,
 * cookies, tokens, and arbitrary attributes.
 */

import type { CDPSession } from "playwright-core";
import type {
  SidebarBrowserElementBox,
  SidebarBrowserPickedElement,
  SidebarBrowserPickerClientMessage,
  SidebarBrowserPickerResetReason,
  SidebarBrowserPickerServerMessage,
} from "@codexhost/shared-contracts/sidebar-browser";

export interface ElementPickerViewport {
  readonly width: number;
  readonly height: number;
}

export interface ElementPickerCdpLike {
  send(method: string, params?: Record<string, unknown>): Promise<unknown>;
  on?(event: string, listener: (payload: unknown) => void): unknown;
}

interface CdpDomNode {
  readonly nodeId?: number;
  readonly parentId?: number;
  readonly nodeType?: number;
  readonly nodeName?: string;
  readonly localName?: string;
  readonly nodeValue?: string;
  readonly attributes?: readonly string[];
  readonly children?: readonly CdpDomNode[];
  readonly contentDocument?: CdpDomNode;
  readonly shadowRoots?: readonly CdpDomNode[];
}

interface CdpVisualViewport {
  readonly offsetX?: number;
  readonly offsetY?: number;
  readonly pageX?: number;
  readonly pageY?: number;
  readonly scale?: number;
}

const MAX_TAG_LENGTH = 32;
const MAX_ID_LENGTH = 64;
const MAX_CLASS_COUNT = 6;
const MAX_SELECTOR_CLASS_COUNT = 3;
const MAX_CLASS_LENGTH = 48;
const MAX_ROLE_LENGTH = 32;
const MAX_TEST_ID_LENGTH = 64;
const MAX_INPUT_TYPE_LENGTH = 24;
const MAX_TEXT_LENGTH = 80;
const MAX_SELECTOR_LENGTH = 160;
const MAX_CHILD_NODES_WALKED = 32;
const MAX_ANCESTOR_DEPTH = 32;
const MAX_CACHED_DOM_NODES = 4096;

const SENSITIVE_TAGS = new Set([
  "input",
  "textarea",
  "select",
  "option",
  "script",
  "style",
  "noscript",
  "template",
  "iframe",
  "frame",
  "object",
  "embed",
  "audio",
  "video",
  "canvas",
]);

const EDITABLE_ROLES = new Set(["textbox", "searchbox", "combobox", "spinbutton", "slider"]);

const SENSITIVE_INPUT_TYPES = new Set(["password", "hidden", "email", "tel", "file"]);

const SENSITIVE_AUTOCOMPLETE_RE =
  /\b(?:current-password|new-password|one-time-code|username|email|tel(?:-[a-z-]+)?|webauthn|cc-[a-z-]+)\b/iu;

const SENSITIVE_FIELD_HINT_RE =
  /(?:^|[^a-z0-9])(?:pass(?:word|wd|code)?|secret|token|api[-_]?key|cookie|session[-_]?id|csrf|xsrf|auth(?:orization)?|credit[-_]?card|card[-_]?num(?:ber)?|cvv|cvc|ssn|otp|pin[-_]?code)(?:[^a-z0-9]|$)/iu;

const SECRET_VALUE_PATTERNS: readonly RegExp[] = [
  /\b(?:Bearer|Basic|Token)\s+[A-Za-z0-9._~+/=-]{8,}/giu,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{6,}\b/gu,
  /\b(?:sk|pk|rk|ghp|gho|ghu|ghs|ghr|glpat|xox[baprs])[_-][A-Za-z0-9_-]{8,}\b/gu,
  /\bgithub_pat_[A-Za-z0-9_]{12,}\b/gu,
  /\bAKIA[0-9A-Z]{16}\b/gu,
  /\b(?:cookie|set-cookie|authorization|password|passwd|secret|token|sessionid)\s*[:=]\s*\S+/giu,
];

const OPAQUE_HEX_SECRET_RE = /^[0-9a-f]{32,}$/iu;
const PLAIN_IDENTIFIER_WORDS_RE = /^[a-z]+(?:[-_]+[a-z]+)*$/iu;
const HIGH_ENTROPY_TOKEN_RE = /^[A-Za-z0-9+/_-]{40,}={0,2}$/u;

function stripControlChars(raw: string): string {
  let out = "";
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    out += code <= 0x1f || code === 0x7f ? " " : raw[i];
  }
  return out;
}

function cleanSingleLine(raw: string): string {
  return stripControlChars(raw).replace(/\s+/gu, " ").trim();
}

function truncateText(value: string, max: number): string {
  if (value.length <= max) return value;
  return `${value.slice(0, Math.max(1, max - 1)).trimEnd()}…`;
}

function looksLikeOpaqueSecret(value: string): boolean {
  if (OPAQUE_HEX_SECRET_RE.test(value)) return true;
  if (
    SECRET_VALUE_PATTERNS.some((pattern) => {
      pattern.lastIndex = 0;
      return pattern.test(value);
    })
  ) {
    return true;
  }
  if (!HIGH_ENTROPY_TOKEN_RE.test(value) || PLAIN_IDENTIFIER_WORDS_RE.test(value)) {
    return false;
  }
  const hasLower = /[a-z]/u.test(value);
  const hasUpper = /[A-Z]/u.test(value);
  const hasDigit = /[0-9]/u.test(value);
  const hasBase64Punct = /[+/=]/u.test(value);
  return hasDigit && ((hasLower && hasUpper) || hasBase64Punct);
}

/** Scrub secret-like substrings from visible page text or ARIA labels. */
export function redactSensitiveText(raw: string, maxLength = MAX_TEXT_LENGTH): string | undefined {
  let cleaned = cleanSingleLine(raw);
  if (cleaned === "") return undefined;
  let redacted = false;
  for (const pattern of SECRET_VALUE_PATTERNS) {
    pattern.lastIndex = 0;
    const next = cleaned.replace(pattern, "[redacted]");
    if (next !== cleaned) {
      redacted = true;
      cleaned = next;
    }
  }
  if (redacted && cleaned.replace(/\[redacted\]/gu, "").trim() === "") return undefined;
  if (!redacted && looksLikeOpaqueSecret(cleaned)) return undefined;
  return truncateText(cleaned, maxLength);
}

/**
 * Parse only the explicit safe attribute allowlist from CDP's flat `[name, value, ...]` array.
 * `value`, `src`, `href`, `style`, cookies, and arbitrary `data-*` attributes are never copied.
 */
type TestIdAttrName = "data-testid" | "data-test-id" | "data-cy";

const TEST_ID_ATTR_PRIORITY: Record<TestIdAttrName, number> = {
  "data-testid": 3,
  "data-test-id": 2,
  "data-cy": 1,
};

function readAllowlistedAttributes(attributes: readonly string[] | undefined): {
  id?: string;
  className?: string;
  role?: string;
  testId?: string;
  testIdAttr?: TestIdAttrName;
  ariaLabel?: string;
  inputType?: string;
  contentEditable?: string;
  autoComplete?: string;
  fieldName?: string;
  markedPrivate: boolean;
} {
  const result: {
    id?: string;
    className?: string;
    role?: string;
    testId?: string;
    testIdAttr?: TestIdAttrName;
    ariaLabel?: string;
    inputType?: string;
    contentEditable?: string;
    autoComplete?: string;
    fieldName?: string;
    markedPrivate: boolean;
  } = { markedPrivate: false };
  if (!Array.isArray(attributes)) return result;
  for (let i = 0; i + 1 < attributes.length; i += 2) {
    const rawKey = attributes[i];
    const rawVal = attributes[i + 1];
    if (typeof rawKey !== "string") continue;
    const key = rawKey.toLowerCase();
    const val = typeof rawVal === "string" ? rawVal : "";
    switch (key) {
      case "id":
        result.id = val;
        break;
      case "class":
        result.className = val;
        break;
      case "role":
        result.role = val;
        break;
      case "data-testid":
      case "data-test-id":
      case "data-cy": {
        const trimmedVal = val.trim();
        if (trimmedVal === "") break;
        const existingAttr = result.testIdAttr;
        const currentPriority =
          existingAttr === undefined ? 0 : TEST_ID_ATTR_PRIORITY[existingAttr];
        if (TEST_ID_ATTR_PRIORITY[key] > currentPriority) {
          result.testId = trimmedVal;
          result.testIdAttr = key;
        }
        break;
      }
      case "aria-label":
        result.ariaLabel = val;
        break;
      case "type":
        result.inputType = val;
        break;
      case "contenteditable":
        result.contentEditable = val;
        break;
      case "autocomplete":
        result.autoComplete = val;
        break;
      case "name":
        result.fieldName = val;
        break;
      case "data-private":
      case "data-sensitive":
      case "data-redact":
        if (val.toLowerCase() !== "false") result.markedPrivate = true;
        break;
      default:
        break;
    }
  }
  return result;
}

function matchesSensitiveFieldHint(raw: string): boolean {
  const normalized = raw.replace(/([a-z0-9])([A-Z])/gu, "$1-$2");
  return SENSITIVE_FIELD_HINT_RE.test(normalized);
}

function isSensitiveNode(
  tag: string,
  attrs: ReturnType<typeof readAllowlistedAttributes>,
): boolean {
  if (SENSITIVE_TAGS.has(tag)) return true;
  if (attrs.markedPrivate) return true;
  if (attrs.contentEditable !== undefined && attrs.contentEditable.toLowerCase() !== "false") {
    return true;
  }
  const role = attrs.role?.trim().toLowerCase();
  if (role !== undefined && EDITABLE_ROLES.has(role)) return true;
  const inputType = attrs.inputType?.trim().toLowerCase();
  if (inputType !== undefined && SENSITIVE_INPUT_TYPES.has(inputType)) return true;
  if (attrs.autoComplete !== undefined && SENSITIVE_AUTOCOMPLETE_RE.test(attrs.autoComplete)) {
    return true;
  }
  for (const hint of [attrs.fieldName, attrs.id, attrs.testId]) {
    if (hint !== undefined && matchesSensitiveFieldHint(hint)) return true;
  }
  return false;
}

function sanitizeToken(raw: string | undefined, max: number): string | undefined {
  if (raw === undefined) return undefined;
  const cleaned = cleanSingleLine(raw);
  if (cleaned === "" || /\s/u.test(cleaned) || looksLikeOpaqueSecret(cleaned)) return undefined;
  return cleaned.length <= max ? cleaned : cleaned.slice(0, max);
}

function sanitizeClasses(raw: string | undefined): string[] {
  if (raw === undefined) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const part of raw.split(/\s+/u)) {
    const cleaned = stripControlChars(part).trim();
    if (
      cleaned === "" ||
      cleaned.length > MAX_CLASS_LENGTH ||
      seen.has(cleaned) ||
      looksLikeOpaqueSecret(cleaned)
    ) {
      continue;
    }
    seen.add(cleaned);
    out.push(cleaned);
    if (out.length >= MAX_CLASS_COUNT) break;
  }
  return out;
}

function sanitizeRole(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  const cleaned = cleanSingleLine(raw).toLowerCase();
  if (cleaned === "" || cleaned.length > MAX_ROLE_LENGTH || !/^[a-z0-9_-]+$/u.test(cleaned)) {
    return undefined;
  }
  return cleaned;
}

function sanitizeInputType(tag: string, raw: string | undefined): string | undefined {
  if (tag !== "input" || raw === undefined) return undefined;
  const cleaned = cleanSingleLine(raw).toLowerCase();
  if (cleaned === "" || cleaned.length > MAX_INPUT_TYPE_LENGTH || !/^[a-z0-9_-]+$/u.test(cleaned)) {
    return undefined;
  }
  return cleaned;
}

function collectSafeText(node: CdpDomNode): string | undefined {
  const parts: string[] = [];
  let visited = 0;

  const walk = (children: readonly CdpDomNode[] | undefined, depth: number): void => {
    if (!Array.isArray(children) || depth > 2 || visited >= MAX_CHILD_NODES_WALKED) return;
    for (const child of children) {
      if (visited >= MAX_CHILD_NODES_WALKED) break;
      visited += 1;
      if (child.nodeType === 3) {
        const piece = cleanSingleLine(child.nodeValue ?? "");
        if (piece !== "") parts.push(piece);
        continue;
      }
      if (child.nodeType !== 1) continue;
      const childTag = (child.localName || child.nodeName || "").toLowerCase();
      const childAttrs = readAllowlistedAttributes(child.attributes);
      if (isSensitiveNode(childTag, childAttrs)) continue;
      walk(child.children, depth + 1);
    }
  };

  walk(node.children, 1);
  if (parts.length === 0) return undefined;
  return redactSensitiveText(parts.join(" "), MAX_TEXT_LENGTH);
}

function escapeSelectorAttr(value: string): string {
  return value.replaceAll("\\", "\\\\").replaceAll('"', '\\"');
}

function buildCompactSelector(parts: {
  readonly tag: string;
  readonly id?: string | undefined;
  readonly classes: readonly string[];
  readonly testId?: string | undefined;
  readonly testIdAttr?: TestIdAttrName | undefined;
  readonly inputType?: string | undefined;
  readonly role?: string | undefined;
}): string {
  let selector = parts.tag;
  if (parts.id !== undefined) {
    selector += `#${parts.id}`;
  } else if (parts.testId !== undefined) {
    const attrName = parts.testIdAttr ?? "data-testid";
    selector += `[${attrName}="${escapeSelectorAttr(parts.testId)}"]`;
  } else {
    for (const cls of parts.classes.slice(0, MAX_SELECTOR_CLASS_COUNT)) {
      selector += `.${cls}`;
    }
  }
  if (parts.inputType !== undefined) {
    selector += `[type="${parts.inputType}"]`;
  } else if (parts.id === undefined && parts.classes.length === 0 && parts.role !== undefined) {
    selector += `[role="${parts.role}"]`;
  }
  return selector.length <= MAX_SELECTOR_LENGTH ? selector : selector.slice(0, MAX_SELECTOR_LENGTH);
}

function roundTenth(value: number): number {
  return Math.round(value * 10) / 10;
}

/** Project a CDP layout-viewport quad (`[x1,y1,...]`) into visual-viewport CSS pixels. */
export function projectQuadToViewportBox(
  quad: readonly number[],
  visualViewport: CdpVisualViewport | undefined,
  viewport: ElementPickerViewport,
): SidebarBrowserElementBox | null {
  if (quad.length < 8) return null;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (let i = 0; i < 8; i += 2) {
    const qx = quad[i];
    const qy = quad[i + 1];
    if (qx === undefined || qy === undefined || !Number.isFinite(qx) || !Number.isFinite(qy)) {
      return null;
    }
    if (qx < minX) minX = qx;
    if (qx > maxX) maxX = qx;
    if (qy < minY) minY = qy;
    if (qy > maxY) maxY = qy;
  }
  const offsetX = Number.isFinite(visualViewport?.offsetX) ? (visualViewport?.offsetX ?? 0) : 0;
  const offsetY = Number.isFinite(visualViewport?.offsetY) ? (visualViewport?.offsetY ?? 0) : 0;
  const scale =
    visualViewport?.scale !== undefined &&
    Number.isFinite(visualViewport.scale) &&
    visualViewport.scale > 0
      ? visualViewport.scale
      : 1;

  const rawLeft = (minX - offsetX) * scale;
  const rawTop = (minY - offsetY) * scale;
  const rawRight = (maxX - offsetX) * scale;
  const rawBottom = (maxY - offsetY) * scale;

  const left = Math.max(0, Math.min(viewport.width, rawLeft));
  const top = Math.max(0, Math.min(viewport.height, rawTop));
  const right = Math.max(0, Math.min(viewport.width, rawRight));
  const bottom = Math.max(0, Math.min(viewport.height, rawBottom));
  const width = right - left;
  const height = bottom - top;
  if (width < 1 || height < 1) return null;

  return {
    x: roundTenth(left),
    y: roundTenth(top),
    width: roundTenth(width),
    height: roundTenth(height),
  };
}

/** Build a sanitized, privacy-redacted element descriptor from a CDP `DOM.Node` and box. */
export function sanitizePickedDomNode(
  node: CdpDomNode,
  box: SidebarBrowserElementBox,
  viewport: ElementPickerViewport,
  options?: { readonly sensitiveAncestor?: boolean },
): SidebarBrowserPickedElement | null {
  if (node.nodeType !== 1) return null;
  const rawTag = (node.localName || node.nodeName || "").trim().toLowerCase();
  if (rawTag === "" || rawTag.length > MAX_TAG_LENGTH || !/^[a-z][a-z0-9:-]*$/u.test(rawTag)) {
    return null;
  }
  const attrs = readAllowlistedAttributes(node.attributes);
  const sensitive = options?.sensitiveAncestor === true || isSensitiveNode(rawTag, attrs);
  const id = sanitizeToken(attrs.id, MAX_ID_LENGTH);
  const classes = sanitizeClasses(attrs.className);
  const role = sanitizeRole(attrs.role);
  const testId = sanitizeToken(attrs.testId, MAX_TEST_ID_LENGTH);
  const inputType = sanitizeInputType(rawTag, attrs.inputType);
  const ariaLabel = sensitive ? undefined : redactSensitiveText(attrs.ariaLabel ?? "");
  const textSnippet = sensitive ? undefined : collectSafeText(node);
  const selector = buildCompactSelector({
    tag: rawTag,
    id,
    classes,
    testId,
    testIdAttr: attrs.testIdAttr,
    inputType,
    role,
  });

  return {
    tag: rawTag,
    ...(id === undefined ? {} : { id }),
    classes,
    ...(role === undefined ? {} : { role }),
    ...(testId === undefined ? {} : { testId }),
    ...(ariaLabel === undefined ? {} : { ariaLabel }),
    ...(inputType === undefined ? {} : { inputType }),
    ...(textSnippet === undefined ? {} : { textSnippet }),
    selector,
    box,
    viewportWidth: viewport.width,
    viewportHeight: viewport.height,
  };
}

/** Convert visual-viewport CSS point `(x, y)` into document coordinates for `DOM.getNodeForLocation`. */
export function viewportPointToDocumentPoint(
  x: number,
  y: number,
  visualViewport: CdpVisualViewport | undefined,
): { readonly x: number; readonly y: number } {
  const pageX = Number.isFinite(visualViewport?.pageX) ? (visualViewport?.pageX ?? 0) : 0;
  const pageY = Number.isFinite(visualViewport?.pageY) ? (visualViewport?.pageY ?? 0) : 0;
  const scale =
    visualViewport?.scale !== undefined &&
    Number.isFinite(visualViewport.scale) &&
    visualViewport.scale > 0
      ? visualViewport.scale
      : 1;
  return {
    x: Math.round(pageX + x / scale),
    y: Math.round(pageY + y / scale),
  };
}

interface CachedAncestorNode {
  readonly nodeId: number;
  readonly nodeType: number;
  readonly parentId: number | undefined;
  readonly tag: string;
  attributes: string[];
}

const CONTAINER_NODE_TYPES = new Set([1, 9, 11]);

/**
 * Pure-CDP ancestor sensitivity tracker: listens to `DOM.setChildNodes`, `DOM.childNodeInserted`,
 * `DOM.childNodeRemoved`, `DOM.shadowRootPushed`, `DOM.shadowRootPopped`, `DOM.documentUpdated`,
 * and attribute mutations. Pushes the hit `backendNodeId` to the frontend so sensitive ancestors
 * (`[contenteditable="true"]`, `[data-private="true"]`, `[role="textbox"]`, `<iframe>`, etc.)
 * redact descendant text & ARIA labels. Fails closed if the ancestor chain cannot reach the root.
 */
class CdpAncestorSensitivityTracker {
  private readonly nodes = new Map<number, CachedAncestorNode>();
  private readonly childrenByParent = new Map<number, Set<number>>();
  private rootNodeId: number | undefined;
  private documentReady: Promise<boolean> | undefined;
  private overflowed = false;

  constructor(private readonly cdp: ElementPickerCdpLike) {
    cdp.on?.("DOM.documentUpdated", () => {
      this.reset();
    });
    cdp.on?.("DOM.setChildNodes", (payload) => {
      const data = payload as {
        readonly parentId?: number;
        readonly nodes?: readonly CdpDomNode[];
      };
      if (!Array.isArray(data?.nodes)) return;
      for (const child of data.nodes) {
        this.recordNode(child, data.parentId);
      }
    });
    cdp.on?.("DOM.childNodeInserted", (payload) => {
      const data = payload as { readonly parentNodeId?: number; readonly node?: CdpDomNode };
      if (data?.node !== undefined) {
        this.recordNode(data.node, data.parentNodeId);
      }
    });
    cdp.on?.("DOM.childNodeRemoved", (payload) => {
      const data = payload as { readonly nodeId?: number };
      if (typeof data?.nodeId === "number") {
        this.removeSubtree(data.nodeId);
      }
    });
    cdp.on?.("DOM.shadowRootPushed", (payload) => {
      const data = payload as { readonly hostId?: number; readonly root?: CdpDomNode };
      if (data?.root !== undefined) {
        this.recordNode(data.root, data.hostId);
      }
    });
    cdp.on?.("DOM.shadowRootPopped", (payload) => {
      const data = payload as { readonly rootId?: number };
      if (typeof data?.rootId === "number") {
        this.removeSubtree(data.rootId);
      }
    });
    cdp.on?.("DOM.attributeModified", (payload) => {
      const data = payload as {
        readonly nodeId?: number;
        readonly name?: string;
        readonly value?: string;
      };
      if (typeof data?.nodeId !== "number" || typeof data.name !== "string") return;
      const entry = this.nodes.get(data.nodeId);
      if (entry === undefined) return;
      const lower = data.name.toLowerCase();
      for (let i = 0; i + 1 < entry.attributes.length; i += 2) {
        if (entry.attributes[i]?.toLowerCase() === lower) {
          entry.attributes[i + 1] = data.value ?? "";
          return;
        }
      }
      entry.attributes.push(data.name, data.value ?? "");
    });
    cdp.on?.("DOM.attributeRemoved", (payload) => {
      const data = payload as { readonly nodeId?: number; readonly name?: string };
      if (typeof data?.nodeId !== "number" || typeof data.name !== "string") return;
      const entry = this.nodes.get(data.nodeId);
      if (entry === undefined) return;
      const lower = data.name.toLowerCase();
      for (let i = 0; i + 1 < entry.attributes.length; i += 2) {
        if (entry.attributes[i]?.toLowerCase() === lower) {
          entry.attributes.splice(i, 2);
          return;
        }
      }
    });
  }

  reset(): void {
    this.nodes.clear();
    this.childrenByParent.clear();
    this.rootNodeId = undefined;
    this.documentReady = undefined;
    this.overflowed = false;
  }

  async hasSensitiveAncestor(backendNodeId: number): Promise<boolean> {
    if (this.cdp.on === undefined) return false;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      if (this.overflowed) this.reset();
      const ready = await this.ensureDocument();
      if (!ready) return true;
      const pushed = (await this.cdp
        .send("DOM.pushNodesByBackendIdsToFrontend", { backendNodeIds: [backendNodeId] })
        .catch(() => undefined)) as { readonly nodeIds?: readonly number[] } | undefined;
      const nodeId = pushed?.nodeIds?.[0];
      if (typeof nodeId === "number" && nodeId > 0) {
        const verdict = this.evaluateAncestorChain(nodeId);
        if (verdict === "sensitive") return true;
        if (verdict === "safe") return false;
      }
      // Broken chain or cache eviction: re-sync DOM bindings once before failing closed.
      this.reset();
    }
    return true;
  }

  private evaluateAncestorChain(nodeId: number): "safe" | "sensitive" | "broken" {
    if (this.rootNodeId === undefined) return "broken";
    let current = this.nodes.get(nodeId);
    if (current === undefined) return "broken";
    let depth = 0;
    while (depth < MAX_ANCESTOR_DEPTH) {
      if (current.nodeId === this.rootNodeId) return "safe";
      if (current.parentId === undefined) return "broken";
      const parent = this.nodes.get(current.parentId);
      if (parent === undefined) return "broken";
      if (parent.nodeType === 1) {
        const parentAttrs = readAllowlistedAttributes(parent.attributes);
        if (isSensitiveNode(parent.tag, parentAttrs)) return "sensitive";
      }
      current = parent;
      depth += 1;
    }
    return "broken";
  }

  private async ensureDocument(): Promise<boolean> {
    if (this.documentReady === undefined) {
      this.documentReady = this.cdp
        .send("DOM.getDocument", { depth: 0 })
        .then((res) => {
          const root = (res as { readonly root?: CdpDomNode } | undefined)?.root;
          if (root === undefined || typeof root.nodeId !== "number" || root.nodeId <= 0) {
            this.documentReady = undefined;
            return false;
          }
          this.rootNodeId = root.nodeId;
          this.recordNode(root, undefined);
          return true;
        })
        .catch(() => {
          this.documentReady = undefined;
          return false;
        });
    }
    return this.documentReady;
  }

  private recordNode(node: CdpDomNode, parentId: number | undefined): void {
    const nodeType = node.nodeType ?? 0;
    if (!CONTAINER_NODE_TYPES.has(nodeType)) return;
    if (typeof node.nodeId !== "number" || node.nodeId <= 0) return;
    if (!this.nodes.has(node.nodeId) && this.nodes.size >= MAX_CACHED_DOM_NODES) {
      // Do not silently drop tracked ancestors while documentReady remains set; force resync.
      this.overflowed = true;
      return;
    }
    const resolvedParent = node.parentId ?? parentId;
    const previous = this.nodes.get(node.nodeId);
    if (previous?.parentId !== undefined && previous.parentId !== resolvedParent) {
      this.childrenByParent.get(previous.parentId)?.delete(node.nodeId);
    }
    this.nodes.set(node.nodeId, {
      nodeId: node.nodeId,
      nodeType,
      parentId: resolvedParent,
      tag: (node.localName || node.nodeName || "").trim().toLowerCase(),
      attributes: Array.isArray(node.attributes) ? [...node.attributes] : [],
    });
    if (resolvedParent !== undefined) {
      let siblings = this.childrenByParent.get(resolvedParent);
      if (siblings === undefined) {
        siblings = new Set<number>();
        this.childrenByParent.set(resolvedParent, siblings);
      }
      siblings.add(node.nodeId);
    }
    if (Array.isArray(node.children)) {
      for (const child of node.children) {
        this.recordNode(child, node.nodeId);
      }
    }
    if (node.contentDocument !== undefined) {
      this.recordNode(node.contentDocument, node.nodeId);
    }
    if (Array.isArray(node.shadowRoots)) {
      for (const shadowRoot of node.shadowRoots) {
        this.recordNode(shadowRoot, node.nodeId);
      }
    }
  }

  private removeSubtree(rootId: number): void {
    const queue = [rootId];
    while (queue.length > 0) {
      const currentId = queue.pop();
      if (currentId === undefined) continue;
      const entry = this.nodes.get(currentId);
      if (entry?.parentId !== undefined) {
        this.childrenByParent.get(entry.parentId)?.delete(currentId);
      }
      this.nodes.delete(currentId);
      const children = this.childrenByParent.get(currentId);
      if (children !== undefined) {
        for (const childId of children) queue.push(childId);
        this.childrenByParent.delete(currentId);
      }
    }
  }
}

const ancestorTrackers = new WeakMap<object, CdpAncestorSensitivityTracker>();

function getAncestorTracker(cdp: ElementPickerCdpLike): CdpAncestorSensitivityTracker {
  let tracker = ancestorTrackers.get(cdp);
  if (tracker === undefined) {
    tracker = new CdpAncestorSensitivityTracker(cdp);
    ancestorTrackers.set(cdp, tracker);
  }
  return tracker;
}

/**
 * Inspect the single DOM element under visual-viewport coordinates `(x, y)` using pure CDP calls.
 * Returns `null` when no element matches, coordinates are off-screen, or the page is navigating.
 */
export async function inspectElementAtPoint(
  cdp: ElementPickerCdpLike,
  viewport: ElementPickerViewport,
  x: number,
  y: number,
): Promise<SidebarBrowserPickedElement | null> {
  if (viewport.width < 1 || viewport.height < 1) return null;
  const metrics = (await cdp.send("Page.getLayoutMetrics").catch(() => undefined)) as
    { readonly cssVisualViewport?: CdpVisualViewport } | undefined;
  const visualViewport = metrics?.cssVisualViewport;
  const docPoint = viewportPointToDocumentPoint(x, y, visualViewport);

  const hit = (await cdp
    .send("DOM.getNodeForLocation", {
      x: docPoint.x,
      y: docPoint.y,
      includeUserAgentShadowDOM: false,
      ignorePointerEventsNone: false,
    })
    .catch(() => undefined)) as { readonly backendNodeId?: number } | undefined;
  const backendNodeId = hit?.backendNodeId;
  if (typeof backendNodeId !== "number" || !Number.isInteger(backendNodeId)) return null;

  const described = (await cdp
    .send("DOM.describeNode", { backendNodeId, depth: 2, pierce: false })
    .catch(() => undefined)) as { readonly node?: CdpDomNode } | undefined;
  if (!described?.node) return null;

  const boxModel = (await cdp.send("DOM.getBoxModel", { backendNodeId }).catch(() => undefined)) as
    { readonly model?: { readonly border?: readonly number[] } } | undefined;
  let quad = boxModel?.model?.border;
  if (!Array.isArray(quad) || quad.length < 8) {
    const contentQuads = (await cdp
      .send("DOM.getContentQuads", { backendNodeId })
      .catch(() => undefined)) as { readonly quads?: readonly (readonly number[])[] } | undefined;
    quad = contentQuads?.quads?.[0];
  }
  if (!Array.isArray(quad) || quad.length < 8) return null;

  const box = projectQuadToViewportBox(quad, visualViewport, viewport);
  if (box === null) return null;

  const sensitiveAncestor = await getAncestorTracker(cdp)
    .hasSensitiveAncestor(backendNodeId)
    .catch(() => true);

  return sanitizePickedDomNode(described.node, box, viewport, { sensitiveAncestor });
}

type InspectRequest = Extract<SidebarBrowserPickerClientMessage, { type: "picker-inspect" }>;

interface ViewerPickerState {
  running: boolean;
  queued: InspectRequest | undefined;
}

/**
 * Per-tab element picker coordinator: lazily enables CDP DOM inspection, coalesces rapid hover
 * updates per viewer, prioritizes click selections, and resets active viewers on navigation/resize.
 */
export class SidebarBrowserElementPicker<Viewer> {
  private readonly domReady = new WeakMap<object, Promise<boolean>>();
  private readonly activeViewers = new Set<Viewer>();
  private readonly states = new Map<Viewer, ViewerPickerState>();
  private generation = 0;

  constructor(
    private readonly source: () =>
      | {
          readonly cdp: CDPSession | ElementPickerCdpLike;
          readonly viewport: ElementPickerViewport;
        }
      | undefined,
    private readonly send: (viewer: Viewer, message: SidebarBrowserPickerServerMessage) => void,
  ) {}

  handle(viewer: Viewer, message: SidebarBrowserPickerClientMessage): void {
    if (message.type === "picker-cancel") {
      this.activeViewers.delete(viewer);
      const state = this.states.get(viewer);
      if (state !== undefined) state.queued = undefined;
      return;
    }

    this.activeViewers.add(viewer);
    let state = this.states.get(viewer);
    if (state === undefined) {
      state = { running: false, queued: undefined };
      this.states.set(viewer, state);
    }

    if (state.queued?.action === "select" && message.action === "hover") {
      return;
    }
    state.queued = message;
    if (!state.running) {
      void this.drain(viewer, state);
    }
  }

  detach(viewer: Viewer): void {
    this.activeViewers.delete(viewer);
    const state = this.states.get(viewer);
    if (state !== undefined) state.queued = undefined;
    this.states.delete(viewer);
  }

  invalidate(reason: SidebarBrowserPickerResetReason): void {
    this.generation += 1;
    if (reason === "navigation" || reason === "closed") {
      const target = this.source();
      if (target !== undefined) ancestorTrackers.get(target.cdp)?.reset();
    }
    for (const state of this.states.values()) {
      state.queued = undefined;
    }
    for (const viewer of this.activeViewers) {
      this.send(viewer, { type: "picker-reset", reason });
    }
    if (reason === "closed") {
      this.activeViewers.clear();
      this.states.clear();
    }
  }

  private async ensureDomEnabled(cdp: ElementPickerCdpLike): Promise<boolean> {
    let pending = this.domReady.get(cdp);
    if (pending === undefined) {
      pending = cdp
        .send("DOM.enable")
        .then(() => true)
        .catch(() => {
          this.domReady.delete(cdp);
          return false;
        });
      this.domReady.set(cdp, pending);
    }
    return pending;
  }

  private async drain(viewer: Viewer, state: ViewerPickerState): Promise<void> {
    state.running = true;
    try {
      while (state.queued !== undefined) {
        const request = state.queued;
        state.queued = undefined;
        if (!this.activeViewers.has(viewer)) return;

        const generation = this.generation;
        const target = this.source();
        if (target === undefined) {
          this.send(viewer, {
            type: "picker-result",
            action: request.action,
            requestId: request.requestId,
            element: null,
          });
          continue;
        }

        const enabled = await this.ensureDomEnabled(target.cdp);
        const element =
          enabled && this.generation === generation && this.activeViewers.has(viewer)
            ? await inspectElementAtPoint(target.cdp, target.viewport, request.x, request.y).catch(
                () => null,
              )
            : null;

        if (!this.activeViewers.has(viewer)) return;
        const fresh = this.generation === generation;
        if (!fresh && request.action === "hover") continue;
        this.send(viewer, {
          type: "picker-result",
          action: request.action,
          requestId: request.requestId,
          element: fresh ? element : null,
        });
      }
    } finally {
      state.running = false;
      if (state.queued !== undefined && this.activeViewers.has(viewer)) {
        void this.drain(viewer, state);
      }
    }
  }
}
