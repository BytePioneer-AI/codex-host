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
    const words = value
      .replace(/(?<=[A-Z])(?=[A-Z][a-z])|(?<=[a-z])(?=[A-Z])|(?<=[a-zA-Z])(?=\d)/gu, " ")
      .replace(/[^A-Za-z0-9]+/gu, " ");
    return /\b(?:pass ?(?:word|wd|code|phrase)|pwd|secret|token|api ?key|access ?key|private ?key|auth ?code|otp|totp|2fa|mfa|pin|cvv|cvc|ssn|social ?security|credit ?card|card ?number)\b/iu.test(
      words,
    );
  }

  function isSensitiveInputDescriptor(field: InputDescriptor): boolean {
    return (
      (typeof field.type === "string" && /^(password|hidden|file)$/iu.test(field.type.trim())) ||
      (typeof field.autocomplete === "string" &&
        /(?:^|\s)(?:current-password|new-password|one-time-code|cc-number|cc-csc|cc-exp(?:-month|-year)?)(?:\s|$)/iu.test(
          field.autocomplete,
        )) ||
      [
        field.name,
        field.id,
        field.domId,
        field.placeholder,
        field.ariaLabel,
        field.accessibleName,
        field.title,
        field.selector,
      ].some(isSensitiveFieldHint)
    );
  }

  function cssEscapeIdent(value: string): string {
    return value.replace(/[\0-\x1f\x7f]|^-?\d|^-$|[^a-zA-Z0-9_\u0080-\u{10ffff}-]/gu, (ch) => {
      if (ch === "\0") return "\uFFFD";
      if (ch.length === 2) return "-\\" + ch.charCodeAt(1).toString(16) + " ";
      if (/[\0-\x1f\x7f0-9]/u.test(ch)) return "\\" + ch.charCodeAt(0).toString(16) + " ";
      return "\\" + ch;
    });
  }

  function cssEscapeAttrValue(value: string): string {
    return value.replace(/["\\\0-\x1f\x7f]/gu, (ch) => {
      if (ch === "\0") return "\uFFFD";
      return ch === '"' || ch === "\\" ? "\\" + ch : "\\" + ch.charCodeAt(0).toString(16) + " ";
    });
  }

  function isStableClassName(name: string): boolean {
    return (
      name.length > 0 &&
      name.length <= 64 &&
      !/^(?:css-|sc-|jsx-|jss\d|emotion-|makeStyles-|[a-f\d]{6,}$)|[_-](?=[a-z\d]*\d)[a-z\d]{5,}$|[a-f\d]{8,}|\d{5,}/iu.test(
        name,
      ) &&
      !/^(?=.*[A-Z])(?=.*[a-z])[a-zA-Z]{5,10}$/u.test(name)
    );
  }

  function buildStableSelector(element: Element): string {
    const root = element.getRootNode() as ParentNode;
    const path: string[] = [];
    let current: Element | null = element;
    for (let depth = 0; current && depth < 6; depth++, current = current.parentElement) {
      const tag = cssEscapeIdent(current.localName);
      const candidates: string[] = [];
      if (current.id) candidates.push("#" + cssEscapeIdent(current.id));
      for (const key of [
        "data-testid",
        "data-test",
        "data-qa",
        "name",
        "aria-label",
        "placeholder",
        "title",
        "alt",
        "role",
        "href",
      ]) {
        const value = current.getAttribute(key);
        if (!value || (key === "href" && current.localName !== "a")) continue;
        const prefix = key.startsWith("data-") ? "" : tag;
        candidates.push(`${prefix}[${key}="${cssEscapeAttrValue(value)}"]`);
      }
      const classes = Array.from(current.classList).filter(isStableClassName).slice(0, 2);
      if (classes.length) candidates.push(tag + "." + classes.map(cssEscapeIdent).join("."));
      for (const candidate of candidates) {
        const selector = [candidate, ...path].join(" > ");
        if (selector.length <= limits.selector && root.querySelectorAll(selector).length === 1)
          return selector;
      }
      let part = tag;
      const parent: Element | null = current.parentElement;
      if (parent) {
        const siblings = Array.from(parent.children).filter(
          (child) => child.localName === current?.localName,
        );
        if (siblings.length > 1) part += `:nth-of-type(${siblings.indexOf(current) + 1})`;
      }
      if ([part, ...path].join(" > ").length > limits.selector) break;
      path.unshift(part);
    }
    return path.join(" > ") || cssEscapeIdent(element.localName).slice(0, limits.selector);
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
  function sensitiveElement(element: Element): boolean {
    let ancestor: Element | undefined = element;
    while (ancestor) {
      if (ancestor.closest(hidden)) return true;
      const root = ancestor.getRootNode();
      ancestor = root.nodeType === 11 ? (root as ShadowRoot).host : undefined;
    }
    return isSensitiveInputDescriptor({
      type: element.getAttribute("type"),
      autocomplete: element.getAttribute("autocomplete"),
      name: element.getAttribute("name"),
      id: element.id,
      placeholder: element.getAttribute("placeholder"),
      ariaLabel: element.getAttribute("aria-label"),
      title: element.getAttribute("title"),
    });
  }

  function visibleText(element: Element): string | null {
    let source = element;
    const remove = `input, textarea, select, script, style, ${hidden}`;
    if (element.querySelector(remove)) {
      source = element.cloneNode(true) as Element;
      source.querySelectorAll(remove).forEach((child) => child.remove());
    }
    return truncateVisibleText(
      (source as HTMLElement).innerText ?? source.textContent,
      limits.text,
    );
  }

  function extractElementMetadata(element: Element): ElementMetadata {
    const page = element.ownerDocument;
    const view = page.defaultView;
    const tag = element.localName.slice(0, limits.tag);
    const sensitive = sensitiveElement(element);
    const control = element.matches("input, textarea, select");
    const attributes: Partial<Record<keyof BrowserElementAttributes, string>> = {};
    for (const key of ["href", "alt", "placeholder", "title", "type"] as const) {
      const value = truncateVisibleText(element.getAttribute(key), limits.attribute);
      if (value && (key !== "href" || !/^javascript:/iu.test(value))) attributes[key] = value;
    }
    if (control && !sensitive) {
      const value = truncateVisibleText((element as HTMLInputElement).value, limits.value);
      if (value) attributes.value = value;
    }
    const text = sensitive || control ? null : visibleText(element);
    const role =
      truncateVisibleText(element.getAttribute("role"), limits.role) ?? implicitRoleOf(element);
    const accessibleName = truncateVisibleText(
      element.getAttribute("aria-label") ||
        attributes.alt ||
        attributes.title ||
        (role === "button" || role === "link" ? text : null),
      limits.accessibleName,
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
      pageTitle: truncateVisibleText(page.title, limits.pageTitle),
      domId: truncateVisibleText(element.id, limits.domId),
      selector: buildStableSelector(element),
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
} = createElementTools(BROWSER_ANNOTATION_LIMITS);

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
  const tag = truncateVisibleText(raw.tag, limits.tag);
  const selector =
    typeof raw.selector === "string" ? raw.selector.trim().slice(0, limits.selector) : "";
  if (!tag || !selector) return null;
  const attrs = record(raw.attributes) ? raw.attributes : {};
  const sensitive =
    raw.sensitive === true ||
    raw.hidden === true ||
    raw.ariaHidden === "true" ||
    isSensitiveInputDescriptor(raw) ||
    isSensitiveInputDescriptor(attrs);
  const attributes: Partial<Record<keyof BrowserElementAttributes, string>> = {};
  for (const key of ["href", "alt", "placeholder", "title", "type", "value"] as const) {
    if (key === "value" && sensitive) continue;
    const value = truncateVisibleText(
      attrs[key],
      key === "value" ? limits.value : limits.attribute,
    );
    if (value && (key !== "href" || !/^javascript:/iu.test(value))) attributes[key] = value;
  }
  const rect = record(raw.rect) ? raw.rect : {};
  const viewport = record(raw.viewport) ? raw.viewport : {};
  const item: BrowserElementAnnotation = {
    id: (options.randomId ?? randomId)(),
    ...(options.tabId === undefined ? {} : { tabId: options.tabId }),
    url: url.slice(0, limits.url),
    pageTitle:
      truncateVisibleText(raw.pageTitle, limits.pageTitle) ??
      truncateVisibleText(fallbackTitle, limits.pageTitle),
    tag,
    selector,
    attributes,
    domId: truncateVisibleText(raw.domId, limits.domId),
    role: truncateVisibleText(raw.role, limits.role),
    accessibleName: truncateVisibleText(raw.accessibleName, limits.accessibleName),
    text: sensitive ? null : truncateVisibleText(raw.text, limits.text),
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
    .hover { border: 2px solid #0060e2; background: rgba(0,96,226,0.12); }
    .flash { border: 2px solid #f2581b; background: rgba(242,88,27,.15);
      animation: fade 420ms ease-out 140ms forwards; }
    @keyframes fade { to { opacity: 0; } }
    .ruler { padding: 4px 8px; background: #202124; color: white; border-radius: 5px;
      font: 12px/16px system-ui, sans-serif; white-space: nowrap; max-width: calc(100vw - 8px);
      overflow: hidden; text-overflow: ellipsis; box-shadow: 0 2px 6px #0003; }`;
  const hover = document.createElement("div");
  hover.className = "hover";
  const ruler = document.createElement("div");
  ruler.className = "ruler";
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
    ruler.textContent = `${label}   ${Math.round(rect.width)} × ${Math.round(rect.height)}`;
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
  return `${buildBrowserAnnotateTeardownScript()};\n(${installPicker.toString()})(${JSON.stringify(token)}, ${tools})`;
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
