import {
  BROWSER_ANNOTATION_LIMITS,
  isAnnotatableBrowserUrl,
  isBrowserElementAnnotation,
  type BrowserElementAnnotation,
  type BrowserElementAttributes,
} from "./browser-annotation.js";

export const BROWSER_ANNOTATE_BINDING = "__codexhostAnnotateReport";
export const BROWSER_ANNOTATE_WORLD = "codexhost-annotate";

interface InputDescriptor {
  readonly type?: unknown;
  readonly autocomplete?: unknown;
  readonly name?: unknown;
  readonly id?: unknown;
  readonly domId?: unknown;
  readonly placeholder?: unknown;
  readonly ariaLabel?: unknown;
  readonly accessibleName?: unknown;
  readonly title?: unknown;
  readonly selector?: unknown;
}

type ElementMetadata = Omit<BrowserElementAnnotation, "id" | "tabId" | "note"> & {
  readonly sensitive: boolean;
};

// Serialized into the isolated world. Keep all dependencies inside this factory or pass them in.
function createElementTools(limits: typeof BROWSER_ANNOTATION_LIMITS) {
  function truncateVisibleText(value: unknown, max: number): string | null {
    if (typeof value !== "string") return null;
    return value.replace(/\s+/gu, " ").trim().slice(0, max).trimEnd() || null;
  }

  function isSensitiveFieldHint(value: unknown): boolean {
    if (typeof value !== "string") return false;
    const normalized = value.normalize("NFKC");
    const compact = normalized.toLowerCase().replace(/[^\p{L}\d]/gu, "");
    const words = normalized
      .replace(/([A-Z]+)([A-Z][a-z])/gu, "$1 $2")
      .replace(/([a-z])([A-Z])/gu, "$1 $2");
    return (
      privacyGroups.some((group) => group.some((hint) => compact.includes(hint))) ||
      /(?:^|[^a-z])pin(?:$|[^a-z])/iu.test(words)
    );
  }

  const privacyGroups = [
    [
      "credential",
      "secret",
      "password",
      "passwd",
      "passphrase",
      "passcode",
      "pwd",
      "token",
      "apikey",
      "privatekey",
      "accesskey",
      "密码",
      "密钥",
    ],
    [
      "cardnumber",
      "creditcard",
      "debitcard",
      "ccnumber",
      "ccname",
      "ccexp",
      "cccsc",
      "cvc",
      "cvv",
      "iban",
      "socialsecurity",
      "ssn",
      "卡号",
      "身份证",
    ],
    [
      "verificationcode",
      "onetime",
      "otp",
      "mfa",
      "2fa",
      "authcode",
      "securitycode",
      "smscode",
      "验证码",
    ],
  ];
  function isSensitiveInputDescriptor(field: InputDescriptor): boolean {
    if (
      typeof field.type === "string" &&
      ["file", "hidden", "password"].includes(field.type.trim().toLowerCase())
    )
      return true;
    // Only generic completion modes are safe; semantic tokens may identify personal data.
    if (
      typeof field.autocomplete === "string" &&
      !["", "off", "on"].includes(field.autocomplete.trim().toLowerCase())
    )
      return true;
    return [
      field.id,
      field.domId,
      field.selector,
      field.name,
      field.title,
      field.placeholder,
      field.ariaLabel,
      field.accessibleName,
    ].some(isSensitiveFieldHint);
  }

  function permitsValue(tag: string, type: unknown): boolean {
    return (
      tag === "input" &&
      (type == null ||
        (typeof type === "string" && ["text", "search"].includes(type.toLowerCase())))
    );
  }

  function cssEscapeIdent(value: string): string {
    if (typeof CSS !== "undefined" && typeof CSS.escape === "function") return CSS.escape(value);
    return Array.from(value, (char, i) => {
      const n = char.codePointAt(0)!;
      if (!n) return "�";
      const leadingDigit = /\d/u.test(char) && (i === 0 || (i === 1 && value[0] === "-"));
      if (leadingDigit || n < 32 || n === 127) return `\\${n.toString(16)} `;
      return n >= 128 || (value !== "-" && /[\w-]/u.test(char)) ? char : `\\${char}`;
    }).join("");
  }

  function cssEscapeAttrValue(value: string): string {
    return value
      .replaceAll("\u0000", "�")
      .replace(/["\\]/gu, "\\$&")
      .replace(/[\u0001-\u001f\u007f]/gu, (c) => `\\${c.charCodeAt(0).toString(16)} `);
  }

  function isStableClassName(name: string): boolean {
    return (
      name.length <= limits.token &&
      /^[a-z][a-z_-]*$/u.test(name) &&
      !/^(css|emotion|jsx|sc|jss)[_-]/u.test(name) &&
      !/[a-f]{8}/u.test(name)
    );
  }

  function buildStableSelector(element: Element): string {
    const root = element.getRootNode() as ParentNode;
    if (root === element) return "";
    let suffix = "";
    function unique(path: string) {
      if (path.length > limits.detail) return false;
      try {
        const matches = root.querySelectorAll(path);
        return matches.length === 1 && matches[0] === element;
      } catch {
        return false;
      }
    }
    for (let node: Element | null = element; node; node = node.parentElement) {
      const tag = cssEscapeIdent(node.localName);
      if (node.id && node.id.length <= limits.detail) {
        const byId = `#${cssEscapeIdent(node.id)}${suffix}`;
        if (unique(byId)) return byId;
      }
      for (const attr of [
        "data-testid",
        "data-qa",
        "data-test",
        "name",
        "aria-label",
        "role",
        "href",
      ]) {
        const hint = node.getAttribute(attr);
        if (
          !hint ||
          hint.length > limits.label ||
          (attr === "href" && (node.localName !== "a" || /^(javascript|data):/iu.test(hint.trim())))
        )
          continue;
        const path = `${attr.startsWith("data-") ? "" : tag}[${attr}="${cssEscapeAttrValue(hint)}"]${suffix}`;
        if (unique(path)) return path;
      }
      for (const name of Array.from(node.classList).filter(isStableClassName).slice(0, 3)) {
        const path = `${tag}.${name}${suffix}`;
        if (unique(path)) return path;
      }
      if (unique(tag + suffix)) return tag + suffix;
      let index = 1;
      for (let prev = node.previousElementSibling; prev; prev = prev.previousElementSibling) {
        if (prev.localName === node.localName) index++;
      }
      const segment = `${tag}:nth-of-type(${index})${suffix}`;
      if (unique(segment)) return segment;
      if (segment.length >= limits.detail) break;
      suffix = ` > ${segment}`;
    }
    // Never attach a truncated path that could identify a different node.
    return "";
  }

  function implicitRoleOf(element: Element): string | null {
    switch (element.localName) {
      case "a":
        return element.hasAttribute("href") ? "link" : null;
      case "button":
        return "button";
      case "textarea":
        return "textbox";
      case "select":
        return element.hasAttribute("multiple") || Number(element.getAttribute("size")) > 1
          ? "listbox"
          : "combobox";
      case "input": {
        const type = element.getAttribute("type")?.toLowerCase();
        switch (type) {
          case "radio":
          case "checkbox":
            return type;
          case "submit":
          case "reset":
          case "button":
          case "image":
            return "button";
          case "range":
            return "slider";
          case "number":
            return "spinbutton";
          case "search":
            return "searchbox";
          case "text":
          case "email":
          case "url":
          case "tel":
          case undefined:
            return "textbox";
          default:
            return null;
        }
      }
      case "img":
        return "img";
      case "h1":
      case "h2":
      case "h3":
      case "h4":
      case "h5":
      case "h6":
        return "heading";
      case "li":
        return "listitem";
      case "ol":
      case "ul":
        return "list";
      case "nav":
        return "navigation";
      case "main":
      case "table":
      case "option":
      case "form":
        return element.localName;
      default:
        return null;
    }
  }

  const hidden = '[hidden], [aria-hidden="true" i]';
  const controls = 'input, textarea, select, [contenteditable]:not([contenteditable="false" i])';
  const excluded = `${hidden}, ${controls}, script, style, template, noscript`;

  function sensitiveElement(element: Element): boolean {
    let node: Element | null = element;
    while (node) {
      if (node.matches(hidden) || (node !== element && node.matches(controls))) return true;
      if (
        node === element &&
        isSensitiveInputDescriptor({
          id: node.id,
          type: node.getAttribute("type"),
          placeholder: node.getAttribute("placeholder"),
          name: node.getAttribute("name"),
          autocomplete: node.getAttribute("autocomplete"),
          ariaLabel: node.getAttribute("aria-label"),
          title: node.getAttribute("title"),
        })
      )
        return true;
      node = node.parentElement ?? (node.getRootNode() as ShadowRoot).host ?? null;
    }
    const labelledBy = element.getAttribute("aria-labelledby");
    if (labelledBy) {
      const root = element.getRootNode() as Document | ShadowRoot;
      if (
        labelledBy
          .split(/\s+/u)
          .some((id) => isSensitiveFieldHint(root.getElementById?.(id)?.textContent))
      )
        return true;
    }
    const labels = (element as HTMLInputElement).labels;
    return !!labels && Array.from(labels).some((label) => isSensitiveFieldHint(label.textContent));
  }

  function visibleText(element: Element): string | null {
    const view = element.ownerDocument.defaultView;
    const filter = view?.NodeFilter;
    if (!view || !filter) return null;
    const computed =
      typeof view.getComputedStyle === "function"
        ? (el: Element) => view.getComputedStyle(el)
        : null;
    function isNotRendered(el: Element): boolean {
      if (!computed) return false;
      const style = computed(el);
      return style.display === "none" || style.contentVisibility === "hidden";
    }
    for (
      let node: Element | null = element;
      node;
      node = node.parentElement ?? (node.getRootNode() as ShadowRoot).host ?? null
    ) {
      if (isNotRendered(node)) return null;
    }
    const walker = element.ownerDocument.createTreeWalker(
      element,
      filter.SHOW_ELEMENT | filter.SHOW_TEXT,
      {
        acceptNode(node) {
          if (node.nodeType === 3) {
            const parent = node.parentElement;
            if (computed && parent) {
              const visibility = computed(parent).visibility;
              if (visibility === "hidden" || visibility === "collapse") {
                return filter.FILTER_REJECT;
              }
            }
            return filter.FILTER_ACCEPT;
          }
          const el = node as Element;
          return el.matches(excluded) || isNotRendered(el)
            ? filter.FILTER_REJECT
            : filter.FILTER_SKIP;
        },
      },
    );
    let text = "";
    while (text.length < limits.detail && walker.nextNode()) {
      const part = truncateVisibleText(walker.currentNode.nodeValue, limits.detail);
      if (part) text += (text ? " " : "") + part;
    }
    return text.slice(0, limits.detail) || null;
  }

  function readAttributes(source: Record<string, unknown>, allowValue: boolean) {
    const result: Partial<Record<keyof BrowserElementAttributes, string>> = {};
    for (const key of ["title", "alt", "placeholder", "type", "href", "value"] as const) {
      if (key === "value" && !allowValue) continue;
      const value = truncateVisibleText(
        source[key],
        key === "type" || key === "value" ? limits.token : limits.label,
      );
      if (!value || (key === "href" && /^(javascript|data):/iu.test(value.replace(/\s/gu, ""))))
        continue;
      result[key] = value;
    }
    return result;
  }

  function extractElementMetadata(element: Element): ElementMetadata {
    const page = element.ownerDocument;
    const view = page.defaultView;
    const tag = element.localName.slice(0, limits.token);
    const selector = buildStableSelector(element);
    const sensitive = sensitiveElement(element) || isSensitiveFieldHint(selector);
    const type = element.getAttribute("type");
    const allowValue = !sensitive && permitsValue(tag, type);
    const attributes = readAttributes(
      {
        type,
        href: element.getAttribute("href"),
        title: element.getAttribute("title"),
        alt: element.getAttribute("alt"),
        placeholder: element.getAttribute("placeholder"),
        value: allowValue ? (element as HTMLInputElement).value : null,
      },
      allowValue,
    );
    const text = sensitive || element.matches(excluded) ? null : visibleText(element);
    const role =
      truncateVisibleText(element.getAttribute("role"), limits.token) ?? implicitRoleOf(element);
    const accessibleName = truncateVisibleText(
      element.getAttribute("aria-label") ||
        attributes.alt ||
        attributes.title ||
        (["button", "link"].includes(role ?? "") ? text : null),
      limits.label,
    );
    const { x, y, width, height } = element.getBoundingClientRect();
    return {
      sensitive,
      tag,
      role,
      text,
      accessibleName,
      attributes,
      url: page.URL.slice(0, limits.url),
      pageTitle: truncateVisibleText(page.title, limits.label),
      domId: truncateVisibleText(element.id, limits.label),
      selector,
      rect: {
        x: Math.round(x),
        y: Math.round(y),
        width: Math.round(width),
        height: Math.round(height),
      },
      viewport: { width: view?.innerWidth ?? 0, height: view?.innerHeight ?? 0 },
    };
  }

  return {
    permitsValue,
    readAttributes,
    truncateVisibleText,
    isSensitiveFieldHint,
    isSensitiveInputDescriptor,
    cssEscapeIdent,
    cssEscapeAttrValue,
    isStableClassName,
    buildStableSelector,
    implicitRoleOf,
    extractElementMetadata,
  };
}

const tools = createElementTools(BROWSER_ANNOTATION_LIMITS);
export const {
  truncateVisibleText,
  isSensitiveFieldHint,
  isSensitiveInputDescriptor,
  cssEscapeIdent,
  cssEscapeAttrValue,
  isStableClassName,
  buildStableSelector,
  implicitRoleOf,
  extractElementMetadata,
} = tools;

interface AnnotationOptions {
  readonly tabId?: string;
  readonly randomId?: () => string;
}

function randomId(): string {
  return (
    globalThis.crypto?.randomUUID?.() ??
    Date.now().toString(36) + Math.random().toString(36).slice(2)
  );
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function coordinate(value: unknown, min = 0): number {
  return typeof value === "number" && Number.isFinite(value)
    ? Math.max(min, Math.min(Math.round(value), Number.MAX_SAFE_INTEGER))
    : 0;
}

/** Only copy known fields. The viewer owns IDs and notes, never the inspected document. */
export function sanitizeAnnotatedPayload(
  raw: unknown,
  fallbackUrl: string | null,
  fallbackTitle: string | null,
  options: AnnotationOptions = {},
): BrowserElementAnnotation | null {
  if (!record(raw)) return null;
  const limits = BROWSER_ANNOTATION_LIMITS;
  const url = raw.url ?? fallbackUrl;
  if (typeof url !== "string" || !isAnnotatableBrowserUrl(url)) return null;
  const tag = truncateVisibleText(raw.tag, limits.token)?.toLowerCase();
  const selector = typeof raw.selector === "string" ? raw.selector.trim() : "";
  if (!tag || !selector || selector.length > limits.detail) return null;
  const attrs = record(raw.attributes) ? raw.attributes : {};
  const sensitive =
    raw.sensitive === true ||
    raw.hidden === true ||
    raw.ariaHidden === true ||
    (typeof raw.ariaHidden === "string" && raw.ariaHidden.toLowerCase() === "true") ||
    raw.contentEditable === true ||
    typeof raw.contentEditable === "string" ||
    raw.contenteditable !== undefined ||
    attrs.contenteditable !== undefined ||
    attrs.contentEditable !== undefined ||
    attrs.hidden !== undefined ||
    attrs["aria-hidden"] !== undefined ||
    isSensitiveFieldHint(attrs["aria-label"]) ||
    isSensitiveFieldHint(raw["aria-label"]) ||
    isSensitiveInputDescriptor(raw) ||
    isSensitiveInputDescriptor(attrs);
  const attributes = tools.readAttributes(
    attrs,
    !sensitive && tools.permitsValue(tag, attrs.type) && tools.permitsValue(tag, raw.type),
  );
  const rect = record(raw.rect) ? raw.rect : {};
  const viewport = record(raw.viewport) ? raw.viewport : {};
  const item: BrowserElementAnnotation = {
    id: (options.randomId ?? randomId)(),
    ...(options.tabId === undefined ? {} : { tabId: options.tabId }),
    url: url.slice(0, limits.url),
    pageTitle:
      truncateVisibleText(raw.pageTitle, limits.label) ??
      truncateVisibleText(fallbackTitle, limits.label),
    tag,
    selector,
    attributes,
    domId: truncateVisibleText(raw.domId, limits.label),
    role: truncateVisibleText(raw.role, limits.token),
    accessibleName: truncateVisibleText(raw.accessibleName, limits.label),
    text:
      sensitive || ["input", "textarea", "select"].includes(tag)
        ? null
        : truncateVisibleText(raw.text, limits.detail),
    rect: {
      x: coordinate(rect.x, Number.MIN_SAFE_INTEGER),
      y: coordinate(rect.y, Number.MIN_SAFE_INTEGER),
      width: coordinate(rect.width),
      height: coordinate(rect.height),
    },
    viewport: { width: coordinate(viewport.width), height: coordinate(viewport.height) },
  };
  return isBrowserElementAnnotation(item) ? item : null;
}

export function parseAnnotateBindingMessage(
  payload: unknown,
  expectedToken: string | null,
): { type: "pick"; element: Record<string, unknown> } | { type: "exit" } | null {
  const max = 64 * 1024;
  if (
    !expectedToken ||
    typeof payload !== "string" ||
    payload.length > max ||
    new TextEncoder().encode(payload).length > max
  )
    return null;
  try {
    const message: unknown = JSON.parse(payload);
    if (!record(message) || message.token !== expectedToken) return null;
    if (message.type === "exit") return { type: "exit" };
    return message.type === "pick" && record(message.element)
      ? { type: "pick", element: message.element }
      : null;
  } catch {
    return null;
  }
}

type AnnotateWorld = typeof globalThis & {
  __codexhostAnnotateCleanup?: () => void;
  __codexhostAnnotateReport: (payload: string) => void;
};

function teardownPicker(): void {
  const world = globalThis as AnnotateWorld;
  try {
    world.__codexhostAnnotateCleanup?.();
  } finally {
    document
      .querySelectorAll("[data-codexhost-annotate-host], [data-codexhost-annotate-cursor]")
      .forEach((node) => node.remove());
  }
}

function installPicker(token: string, tools: ReturnType<typeof createElementTools>): boolean {
  if (!document.documentElement) return false;
  const world = globalThis as AnnotateWorld;
  const host = document.createElement("div");
  host.dataset.codexhostAnnotateHost = "1";
  host.style.cssText =
    "all: initial !important; position: fixed !important; inset: 0 !important; pointer-events: none !important; z-index: 2147483647 !important";
  const root = host.attachShadow({ mode: "closed" });
  const cursor = document.createElement("style");
  cursor.dataset.codexhostAnnotateCursor = "1";
  cursor.textContent = "* { cursor: crosshair !important; }";
  const style = document.createElement("style");
  style.textContent = `
    [hidden] { display: none !important; }
    div { position: fixed; box-sizing: border-box; pointer-events: none; }
    .hover { outline: 1px dashed #252b30; outline-offset: 1px; box-shadow: 0 0 0 2px #ffffffbf; }
    .flash { outline: 2px solid #10936b; background: #23b88429;
      animation: confirm 280ms cubic-bezier(.22,.75,.35,1) both; }
    @keyframes confirm { 45% { opacity: 1; } to { opacity: 0; transform: scale(1.015); } }
    @media (prefers-reduced-motion: reduce) { .flash { animation-name: still; } }
    @keyframes still { to { opacity: 0; } }
    .ruler { display: flex; align-items: center; gap: 8px; padding: 3px 10px;
      background: #252b30; color: white; border-radius: 999px; border: 1px solid #ffffff50;
      font: 12px/16px system-ui, sans-serif; white-space: nowrap; max-width: calc(100vw - 8px); }
    .ruler span { overflow: hidden; text-overflow: ellipsis; }
    .ruler small { font: inherit; font-variant-numeric: tabular-nums; color: #d1d8df;
      border-left: 1px solid #ffffff45; padding-left: 8px; }`;
  const hover = document.createElement("div");
  hover.className = "hover";
  const ruler = document.createElement("div");
  ruler.className = "ruler";
  const caption = document.createElement("span");
  const dimensions = document.createElement("small");
  ruler.append(caption, dimensions);
  root.append(style, hover, ruler);
  document.documentElement.append(cursor, host);

  const events = new AbortController();
  const capture = { capture: true, signal: events.signal };
  let pointer: { x: number; y: number } | null = null;
  let frame = 0;
  function targetAt(x: number, y: number): Element | null {
    let target = document.elementFromPoint(x, y);
    while (target?.shadowRoot) {
      const inner: Element | null = target.shadowRoot.elementFromPoint(x, y);
      if (!inner || inner === target) break;
      target = inner;
    }
    return target === host || target?.getRootNode() === root ? null : target;
  }
  function place(box: HTMLElement, rect: DOMRect) {
    Object.assign(box.style, {
      left: rect.left + "px",
      top: rect.top + "px",
      width: rect.width + "px",
      height: rect.height + "px",
    });
  }
  function hide() {
    pointer = null;
    hover.hidden = ruler.hidden = true;
  }
  function render() {
    frame = 0;
    if (!pointer) return;
    const target = targetAt(pointer.x, pointer.y);
    if (!target) return hide();
    const rect = target.getBoundingClientRect();
    place(hover, rect);
    const label = tools.truncateVisibleText(
      target.localName + (target.id ? "#" + target.id : ""),
      28,
    );
    caption.textContent = label;
    dimensions.textContent = `${Math.round(rect.width)} × ${Math.round(rect.height)}`;
    hover.hidden = ruler.hidden = false;
    const { width, height } = ruler.getBoundingClientRect();
    const top = rect.top >= height + 8 ? rect.top - height - 4 : rect.bottom + 4;
    ruler.style.left = Math.max(4, Math.min(rect.left, innerWidth - width - 4)) + "px";
    ruler.style.top = Math.max(4, Math.min(top, innerHeight - height - 4)) + "px";
  }
  function schedule() {
    if (pointer && !frame) frame = requestAnimationFrame(render);
  }
  function stop(event: Event) {
    event.preventDefault();
    event.stopPropagation();
    event.stopImmediatePropagation();
  }
  function intercept(event: MouseEvent) {
    if (event.button !== 0) return;
    stop(event);
    if (event.type !== "click") return;
    const target = targetAt(event.clientX, event.clientY);
    if (!target) return;
    const element = tools.extractElementMetadata(target);
    if (!element.selector) return;
    const flash = document.createElement("div");
    flash.className = "flash";
    place(flash, target.getBoundingClientRect());
    flash.addEventListener("animationend", () => flash.remove(), { once: true });
    root.append(flash);
    world.__codexhostAnnotateReport(JSON.stringify({ token, type: "pick", element }));
  }
  function cleanup() {
    events.abort();
    cancelAnimationFrame(frame);
    host.remove();
    cursor.remove();
    delete world.__codexhostAnnotateCleanup;
  }
  world.__codexhostAnnotateCleanup = cleanup;
  hide();
  window.addEventListener(
    "pointermove",
    (event) => {
      pointer = { x: event.clientX, y: event.clientY };
      schedule();
    },
    capture,
  );
  for (const type of [
    "pointerdown",
    "pointerup",
    "mousedown",
    "mouseup",
    "auxclick",
    "click",
  ] as const) {
    window.addEventListener(type, intercept, capture);
  }
  window.addEventListener("submit", stop, capture);
  window.addEventListener(
    "keydown",
    (event) => {
      if (event.key !== "Escape") return;
      stop(event);
      cleanup();
      world.__codexhostAnnotateReport(JSON.stringify({ token, type: "exit" }));
    },
    capture,
  );
  window.addEventListener("scroll", schedule, capture);
  window.addEventListener("resize", schedule, capture);
  document.addEventListener(
    "mouseout",
    (event) => {
      if (!event.relatedTarget) hide();
    },
    capture,
  );
  window.addEventListener("blur", hide, capture);
  return true;
}

export function buildBrowserAnnotateTeardownScript(): string {
  return `(${teardownPicker.toString()})()`;
}

export function buildBrowserAnnotateInstallScript(token: string): string {
  const tools = `(${createElementTools.toString()})(${JSON.stringify(BROWSER_ANNOTATION_LIMITS)})`;
  // tsx/esbuild keepNames can emit __name calls inside serialized function bodies.
  return `${buildBrowserAnnotateTeardownScript()};\n((__name) => (${installPicker.toString()})(${JSON.stringify(token)}, ${tools}))(fn => fn)`;
}

export interface BrowserCdpTransport {
  send<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T>;
  onBindingCalled(listener: (name: string, payload: string) => void): () => void;
  isAlive(): boolean;
  getPageMeta(): { readonly url: string | null; readonly title: string | null };
}

export interface BrowserAnnotateCdpOptions extends AnnotationOptions {
  readonly transport: BrowserCdpTransport;
  readonly canEnable?: () => boolean;
  readonly onStateChange?: (active: boolean) => void;
  readonly onAnnotated?: (annotation: BrowserElementAnnotation) => void;
}

export class BrowserAnnotateCdpController {
  private readonly options: BrowserAnnotateCdpOptions;
  private op = 0;
  private token: string | null = null;
  private contextId: number | null = null;
  private unsubscribe: (() => void) | undefined;
  private enabled = false;

  constructor(options: BrowserAnnotateCdpOptions) {
    this.options = options;
  }

  get active(): boolean {
    return this.enabled;
  }

  private available(): boolean {
    const { transport, canEnable } = this.options;
    return (
      (canEnable?.() ?? true) &&
      transport.isAlive() &&
      isAnnotatableBrowserUrl(transport.getPageMeta().url)
    );
  }

  async enable(): Promise<boolean> {
    if (!this.available()) {
      if (this.token !== null) await this.disable();
      return false;
    }
    if (this.active) return true;
    const { transport, onStateChange } = this.options;
    const op = ++this.op;
    const current = () => this.op === op && this.available();
    this.unsubscribe?.();
    if (this.contextId !== null) {
      void this.teardown(this.contextId);
      this.contextId = null;
    }
    this.token = (this.options.randomId ?? randomId)();
    try {
      this.unsubscribe = transport.onBindingCalled((name, payload) => {
        if (op === this.op && this.active && name === BROWSER_ANNOTATE_BINDING)
          this.receive(payload);
      });
      await transport.send("Runtime.enable");
      if (!current()) return false;
      const { frameTree } = await transport.send<{ frameTree: { frame: { id: string } } }>(
        "Page.getFrameTree",
      );
      if (!current() || !frameTree.frame.id) return false;
      const world = await transport.send<{ executionContextId: number }>(
        "Page.createIsolatedWorld",
        {
          frameId: frameTree.frame.id,
          worldName: BROWSER_ANNOTATE_WORLD,
        },
      );
      if (!Number.isSafeInteger(world.executionContextId) || world.executionContextId <= 0)
        return false;
      const contextId = world.executionContextId;
      if (op !== this.op) {
        // A newer install may be using the same named world.
        if (this.token === null) await this.teardown(contextId);
        return false;
      }
      // Allow disable() to clean up even while the evaluation response is pending.
      this.contextId = contextId;
      if (!current()) return false;
      await transport.send("Runtime.addBinding", {
        name: BROWSER_ANNOTATE_BINDING,
        executionContextName: BROWSER_ANNOTATE_WORLD,
      });
      if (!current()) return false;
      const result = await transport.send<{
        exceptionDetails?: unknown;
        result?: { value?: unknown };
      }>("Runtime.evaluate", {
        expression: buildBrowserAnnotateInstallScript(this.token),
        contextId,
        returnByValue: true,
      });
      if (!current() || result?.exceptionDetails || result?.result?.value === false) return false;
      this.enabled = true;
      onStateChange?.(true);
      return true;
    } catch {
      return false;
    } finally {
      if (op === this.op && !this.active) await this.disable();
    }
  }

  async disable(teardown = true): Promise<void> {
    ++this.op;
    const wasActive = this.enabled || this.token !== null;
    const contextId = this.contextId;
    this.enabled = false;
    this.contextId = null;
    this.token = null;
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    if (wasActive) this.options.onStateChange?.(false);
    if (teardown && contextId !== null) await this.teardown(contextId);
  }

  private async teardown(contextId: number): Promise<void> {
    const { transport } = this.options;
    if (!transport.isAlive()) return;
    try {
      await transport.send("Runtime.evaluate", {
        expression: buildBrowserAnnotateTeardownScript(),
        contextId,
        returnByValue: true,
      });
    } catch {
      // Navigation or closing the tab can destroy the isolated context first.
    }
  }

  private receive(payload: string): void {
    const message = parseAnnotateBindingMessage(payload, this.token);
    if (!message) return;
    if (message.type === "exit") {
      void this.disable(false);
      return;
    }
    if (!this.available()) {
      void this.disable();
      return;
    }
    const { url, title } = this.options.transport.getPageMeta();
    const item = sanitizeAnnotatedPayload(message.element, url, title, this.options);
    if (item) this.options.onAnnotated?.(item);
  }
}
