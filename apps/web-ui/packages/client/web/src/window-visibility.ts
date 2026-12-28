/**
 * Three-state window power gate (`focused` / `unfocused` / `hidden`) for pausing
 * decorative CSS animations when the window loses focus and releasing backdrop
 * filters / external animations when the page is hidden.
 *
 * - `hidden`: `document.hidden || shellHidden` -> sets `data-codexhost-window-hidden`
 *   (`--dsh-anim-play-state: paused`, `--dsh-backdrop-override: none`), scans only
 *   non-builtin external/extension stylesheets, pauses running Web Animations, and
 *   arms the 60s sustained-hidden cleanup timer.
 * - `unfocused`: visible but inactive -> sets `data-codexhost-window-unfocused`
 *   (`--dsh-anim-play-state: paused`, preserving static backdrop blur). Never
 *   spoofs `document.hidden`, never triggers sustained-hidden cleanup, and never
 *   bulk-pauses WAAPI animations or transitions.
 * - `focused`: visible and active -> clears both root attributes.
 * @module @deepseek-ai/dsh-client-web/src/window-visibility
 */

/** Root `<html>` attribute that pauses CSS animations and drops backdrop blur in `base.css`. */
export const WINDOW_HIDDEN_ATTRIBUTE = "data-codexhost-window-hidden";

/** Root `<html>` attribute that pauses decorative infinite animations while visible but unfocused. */
export const WINDOW_UNFOCUSED_ATTRIBUTE = "data-codexhost-window-unfocused";

/** CustomEvent dispatched on `window` by the desktop shell when its hidden state changes. */
export const SHELL_WINDOW_HIDDEN_EVENT = "codexhost:window-hidden-change";

/** CustomEvent dispatched on `window` by the desktop shell when its focus state changes. */
export const SHELL_WINDOW_FOCUS_EVENT = "codexhost:window-focus-change";

/** Standalone browser `window.blur` debounce before verifying `document.hasFocus()`. */
export const BROWSER_BLUR_DEBOUNCE_MS = 250;

/** Default continuous hidden duration before cold render caches are trimmed (60 seconds). */
export const SUSTAINED_WINDOW_HIDDEN_DELAY_MS = 60_000;

/** Event dispatched on `window` once the window stays continuously hidden for the sustained delay. */
export const SUSTAINED_WINDOW_HIDDEN_EVENT = "codexhost:window-hidden-sustained";

/** DOM id of the dynamically generated targeted animation/backdrop pause stylesheet. */
export const WINDOW_HIDDEN_GATE_STYLE_ID = "codexhost-window-hidden-gate";

/** Optional attribute marking an inline or linked built-in stylesheet that opts out of CSSOM scans. */
export const BUILTIN_STYLE_ATTRIBUTE = "data-codexhost-builtin-style";

/** Three-state power gate mode for the active window. */
export type WindowPowerState = "focused" | "unfocused" | "hidden";

const ELECTRON_DRAG_STYLE_ID = "codexhost-electron-drag-style";
const EXTENSION_STYLE_ATTRIBUTES = ["data-cx-web-ext", "data-cx-page-style"] as const;

/** Minimal root element surface needed to toggle the visibility/focus attributes. */
export interface WindowVisibilityRootElement {
  setAttribute(name: string, value: string): void;
  removeAttribute(name: string): void;
}

/** Minimal style element surface managed by the dynamic visibility gate. */
export interface WindowVisibilityStyleElement {
  id: string;
  textContent: string | null;
  readonly isConnected?: boolean;
  remove(): void;
}

/** Minimal document surface watched by {@link installWindowVisibilityGate}. */
export interface WindowVisibilityDocument {
  readonly hidden: boolean;
  readonly documentElement: WindowVisibilityRootElement | null;
  readonly head?: { appendChild(node: unknown): unknown } | null;
  readonly styleSheets?: ArrayLike<CSSStyleSheet>;
  readonly adoptedStyleSheets?: readonly CSSStyleSheet[];
  readonly baseURI?: string;
  readonly location?: { readonly origin?: string; readonly href?: string } | null;
  hasFocus?(): boolean;
  createElement?(tagName: string): WindowVisibilityStyleElement;
  getElementById?(id: string): unknown;
  getAnimations?(): readonly Animation[];
  addEventListener(type: "visibilitychange", listener: () => void): void;
  removeEventListener(type: "visibilitychange", listener: () => void): void;
}

/** Detail payload carried by {@link SHELL_WINDOW_HIDDEN_EVENT}. */
export interface ShellWindowHiddenEventDetail {
  readonly hidden?: boolean;
  readonly focused?: boolean;
}

/** Detail payload carried by {@link SHELL_WINDOW_FOCUS_EVENT}. */
export interface ShellWindowFocusEventDetail {
  readonly focused?: boolean;
}

/** Minimal window surface watched for desktop-shell visibility/focus and browser focus updates. */
export interface WindowVisibilityTarget {
  __codexhostWindowHidden?: boolean;
  __codexhostWindowFocused?: boolean;
  __codexhostShellFocusAuthority?: boolean;
  readonly top?: unknown;
  readonly self?: unknown;
  readonly location?: { readonly origin?: string; readonly href?: string } | null;
  addEventListener(type: string, listener: (event: Event) => void): void;
  removeEventListener(type: string, listener: (event: Event) => void): void;
  dispatchEvent?(event: Event): boolean;
}

/** Optional seams for {@link installWindowVisibilityGate}. */
export interface WindowVisibilityGateOptions {
  readonly document?: WindowVisibilityDocument;
  readonly window?: WindowVisibilityTarget;
  /** Continuous hidden duration before dispatching {@link SUSTAINED_WINDOW_HIDDEN_EVENT} (default 60s). */
  readonly sustainedHiddenDelayMs?: number;
  /** Debounce window after standalone browser `window.blur` before marking unfocused (default 250ms). */
  readonly blurDebounceMs?: number;
}

interface ActiveVisibilityGate {
  hidden: boolean;
  readonly win: WindowVisibilityTarget | undefined;
  readonly sustainedDelayMs: number;
}

interface SustainedHiddenEntry {
  readonly callback: () => void;
  readonly getDelayMs: () => number;
  readonly isActive: () => boolean;
  timer: ReturnType<typeof setTimeout> | null;
  fired: boolean;
}

interface WindowSustainedEventRecord {
  readonly gates: Set<ActiveVisibilityGate>;
  readonly entry: SustainedHiddenEntry;
}

const activeVisibilityGates = new Set<ActiveVisibilityGate>();
const sustainedHiddenEntries = new Set<SustainedHiddenEntry>();
const windowSustainedEventRecords = new Map<WindowVisibilityTarget, WindowSustainedEventRecord>();

function normalizeNonNegativeMs(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.max(0, Math.floor(value));
}

function invokeSustainedCallback(callback: () => void): void {
  try {
    callback();
  } catch {
    // Isolate individual cold-cache cleanup failures.
  }
}

function isAnyGateHidden(): boolean {
  for (const gate of activeVisibilityGates) {
    if (gate.hidden) return true;
  }
  return false;
}

function isWindowHidden(win: WindowVisibilityTarget): boolean {
  const record = windowSustainedEventRecords.get(win);
  if (record === undefined) return false;
  for (const gate of record.gates) {
    if (gate.hidden) return true;
  }
  return false;
}

function resolveWindowSustainedDelayMs(win: WindowVisibilityTarget): number {
  const record = windowSustainedEventRecords.get(win);
  if (record === undefined) return SUSTAINED_WINDOW_HIDDEN_DELAY_MS;
  let minDelay = Infinity;
  for (const gate of record.gates) {
    if (gate.hidden && gate.sustainedDelayMs < minDelay) {
      minDelay = gate.sustainedDelayMs;
    }
  }
  if (Number.isFinite(minDelay)) return minDelay;
  for (const gate of record.gates) {
    if (gate.sustainedDelayMs < minDelay) {
      minDelay = gate.sustainedDelayMs;
    }
  }
  return Number.isFinite(minDelay) ? minDelay : SUSTAINED_WINDOW_HIDDEN_DELAY_MS;
}

function resetSustainedEntry(entry: SustainedHiddenEntry): void {
  if (entry.timer !== null) {
    clearTimeout(entry.timer);
    entry.timer = null;
  }
  entry.fired = false;
}

function syncSustainedEntry(entry: SustainedHiddenEntry): void {
  if (entry.isActive()) {
    if (entry.fired || entry.timer !== null) return;
    entry.timer = setTimeout(() => {
      entry.timer = null;
      if (!entry.isActive() || entry.fired) return;
      entry.fired = true;
      invokeSustainedCallback(entry.callback);
    }, entry.getDelayMs());
  } else {
    resetSustainedEntry(entry);
  }
}

function syncAllSustainedEntries(): void {
  for (const entry of [...sustainedHiddenEntries]) {
    syncSustainedEntry(entry);
  }
}

function dispatchSustainedHiddenEvent(win: WindowVisibilityTarget): void {
  if (typeof win.dispatchEvent !== "function") return;
  try {
    const event =
      typeof Event === "function"
        ? new Event(SUSTAINED_WINDOW_HIDDEN_EVENT)
        : ({ type: SUSTAINED_WINDOW_HIDDEN_EVENT } as Event);
    win.dispatchEvent(event);
  } catch {
    // Ignore dispatch failures in restricted runtimes.
  }
}

function attachWindowSustainedEvent(gate: ActiveVisibilityGate): void {
  const { win } = gate;
  if (win === undefined) return;
  let record = windowSustainedEventRecords.get(win);
  if (record === undefined) {
    const entry: SustainedHiddenEntry = {
      callback: () => dispatchSustainedHiddenEvent(win),
      getDelayMs: () => resolveWindowSustainedDelayMs(win),
      isActive: () => isWindowHidden(win),
      timer: null,
      fired: false,
    };
    record = { gates: new Set(), entry };
    windowSustainedEventRecords.set(win, record);
    sustainedHiddenEntries.add(entry);
  }
  record.gates.add(gate);
}

function detachWindowSustainedEvent(gate: ActiveVisibilityGate): void {
  const { win } = gate;
  if (win === undefined) return;
  const record = windowSustainedEventRecords.get(win);
  if (record === undefined) return;
  record.gates.delete(gate);
  if (record.gates.size === 0) {
    resetSustainedEntry(record.entry);
    sustainedHiddenEntries.delete(record.entry);
    windowSustainedEventRecords.delete(win);
  }
}

/**
 * Register a callback fired once after the window remains continuously hidden
 * for `delayMs` (default 60s). Returning to visible cancels the pending timer;
 * the callback fires at most once per visible -> hidden cycle.
 * @param callback - Cold cleanup callback to run after sustained hidden state.
 * @param delayMs - Continuous hidden duration in milliseconds (default 60_000).
 * @returns Disposer that cancels any pending timer and removes the callback.
 */
export function onSustainedWindowHidden(
  callback: () => void,
  delayMs = SUSTAINED_WINDOW_HIDDEN_DELAY_MS,
): () => void {
  const normalizedDelay = normalizeNonNegativeMs(delayMs, SUSTAINED_WINDOW_HIDDEN_DELAY_MS);
  const entry: SustainedHiddenEntry = {
    callback,
    getDelayMs: () => normalizedDelay,
    isActive: isAnyGateHidden,
    timer: null,
    fired: false,
  };
  sustainedHiddenEntries.add(entry);
  syncSustainedEntry(entry);
  return () => {
    resetSustainedEntry(entry);
    sustainedHiddenEntries.delete(entry);
  };
}

const CSS_INERT_VALUES = new Set(["", "none", "unset", "initial", "revert", "revert-layer"]);
const sheetIds = new WeakMap<object, number>();
let nextSheetId = 1;

function getSheetId(sheet: object): number {
  let id = sheetIds.get(sheet);
  if (id === undefined) {
    id = nextSheetId;
    nextSheetId += 1;
    sheetIds.set(sheet, id);
  }
  return id;
}

function splitSelectorList(text: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let quote = "";
  let escape = false;
  let start = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (escape) {
      escape = false;
    } else if (ch === "\\") {
      escape = true;
    } else if (quote !== "") {
      if (ch === quote) quote = "";
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === "(" || ch === "[") {
      depth += 1;
    } else if (ch === ")" || ch === "]") {
      depth -= 1;
    } else if (ch === "," && depth === 0) {
      out.push(text.slice(start, i).trim());
      start = i + 1;
    }
  }
  out.push(text.slice(start).trim());
  return out;
}

function scopeHiddenSelector(raw: string): string | null {
  if (
    raw === "" ||
    raw.includes("*") ||
    raw.includes("&") ||
    raw.startsWith("@") ||
    raw.startsWith(":host")
  ) {
    return null;
  }
  const rootPrefix = `html[${WINDOW_HIDDEN_ATTRIBUTE}]`;
  if (raw.startsWith("html")) {
    if (!/^html(?:$|[\s.:\[])/u.test(raw)) return null;
    return `${rootPrefix}${raw.slice(4)}`;
  }
  if (raw.startsWith(":root")) {
    if (!/^:root(?:$|[\s.:\[])/u.test(raw)) return null;
    return `${rootPrefix}${raw.slice(5)}`;
  }
  return `${rootPrefix} ${raw}`;
}

interface StyleOwnerNodeLike {
  readonly id?: unknown;
  readonly textContent?: unknown;
  hasAttribute?(name: string): boolean;
  getAttribute?(name: string): string | null;
}

function ownerNodeHasAttribute(owner: StyleOwnerNodeLike, name: string): boolean {
  if (typeof owner.hasAttribute === "function") return owner.hasAttribute(name);
  if (typeof owner.getAttribute === "function") return owner.getAttribute(name) !== null;
  return false;
}

function isOwnGateSheet(sheet: CSSStyleSheet): boolean {
  const owner = (sheet as { readonly ownerNode?: StyleOwnerNodeLike | null }).ownerNode;
  return owner != null && owner.id === WINDOW_HIDDEN_GATE_STYLE_ID;
}

function resolveDocumentBaseUrl(doc: WindowVisibilityDocument): URL | null {
  const raw =
    (typeof doc.baseURI === "string" && doc.baseURI.length > 0 ? doc.baseURI : undefined) ??
    (typeof doc.location?.href === "string" && doc.location.href.length > 0
      ? doc.location.href
      : undefined) ??
    (typeof doc.location?.origin === "string" &&
    doc.location.origin.length > 0 &&
    doc.location.origin !== "null"
      ? `${doc.location.origin}/`
      : undefined);
  if (raw === undefined) return null;
  try {
    return new URL(raw);
  } catch {
    return null;
  }
}

function isBuiltinBundledHref(href: string, doc: WindowVisibilityDocument): boolean {
  const trimmed = href.trim();
  if (trimmed === "") return false;
  const baseUrl = resolveDocumentBaseUrl(doc);
  if (baseUrl === null) {
    // Allow relative built-in asset href checks when a minimal test document omits location/baseURI.
    return /^(?:\.\/|\/)assets\/[^/?#]+\.css(?:[?#].*)?$/u.test(trimmed);
  }
  try {
    const parsed = new URL(trimmed, baseUrl);
    if (parsed.origin !== baseUrl.origin) return false;
    if (/^\/assets\/[^/]+\.css$/u.test(parsed.pathname)) return true;
    const baseDir = baseUrl.pathname.endsWith("/")
      ? baseUrl.pathname
      : baseUrl.pathname.slice(0, baseUrl.pathname.lastIndexOf("/") + 1);
    const assetsPrefix = `${baseDir}assets/`;
    if (!parsed.pathname.startsWith(assetsPrefix)) return false;
    const assetRel = parsed.pathname.slice(assetsPrefix.length);
    return assetRel.length > 0 && !assetRel.includes("/") && assetRel.endsWith(".css");
  } catch {
    return false;
  }
}

/**
 * Determine whether a stylesheet belongs to the built-in application bundle or
 * shell chrome and can therefore be skipped WITHOUT accessing `sheet.cssRules`
 * (preventing Oilpan `CSSStyleRule` materialization for built-in CSS).
 *
 * Built-in stylesheets already participate in `--dsh-anim-play-state` and
 * `--dsh-backdrop-override`; external/extension/dynamic stylesheets are still
 * scanned while the window is hidden.
 */
export function isBuiltinAppStyleSheet(
  sheet: CSSStyleSheet,
  doc: WindowVisibilityDocument,
): boolean {
  const owner = (sheet as { readonly ownerNode?: StyleOwnerNodeLike | null }).ownerNode;
  if (owner != null) {
    if (owner.id === WINDOW_HIDDEN_GATE_STYLE_ID || owner.id === ELECTRON_DRAG_STYLE_ID) {
      return true;
    }
    for (const extAttr of EXTENSION_STYLE_ATTRIBUTES) {
      if (ownerNodeHasAttribute(owner, extAttr)) return false;
    }
    if (ownerNodeHasAttribute(owner, BUILTIN_STYLE_ATTRIBUTE)) {
      return true;
    }
  }
  const href = (sheet as { readonly href?: unknown }).href;
  if (typeof href === "string" && href.length > 0) {
    return isBuiltinBundledHref(href, doc);
  }
  return false;
}

function isBuiltinStyleElement(el: Element, doc: WindowVisibilityDocument): boolean {
  if (el.id === WINDOW_HIDDEN_GATE_STYLE_ID || el.id === ELECTRON_DRAG_STYLE_ID) return true;
  for (const extAttr of EXTENSION_STYLE_ATTRIBUTES) {
    if (ownerNodeHasAttribute(el, extAttr)) return false;
  }
  if (ownerNodeHasAttribute(el, BUILTIN_STYLE_ATTRIBUTE)) return true;
  if (el.tagName === "LINK") {
    const href = el.getAttribute("href");
    if (typeof href === "string" && href.length > 0) {
      return isBuiltinBundledHref(href, doc);
    }
  }
  return false;
}

function getDynamicEffectSheets(doc: WindowVisibilityDocument): CSSStyleSheet[] {
  const out: CSSStyleSheet[] = [];
  const sheets = doc.styleSheets;
  if (sheets !== undefined) {
    for (let i = 0; i < sheets.length; i += 1) {
      const sheet = sheets[i];
      if (sheet && !isOwnGateSheet(sheet) && !isBuiltinAppStyleSheet(sheet, doc)) {
        out.push(sheet);
      }
    }
  }
  const adopted = doc.adoptedStyleSheets;
  if (adopted !== undefined) {
    for (let i = 0; i < adopted.length; i += 1) {
      const sheet = adopted[i];
      if (sheet && !isOwnGateSheet(sheet) && !isBuiltinAppStyleSheet(sheet, doc)) {
        out.push(sheet);
      }
    }
  }
  return out;
}

const FNV_OFFSET_BASIS = 0x811c9dc5;
const FNV_PRIME = 0x01000193;

function fnv1aUpdate(hash: number, value: string): number {
  let h = hash >>> 0;
  for (let i = 0; i < value.length; i += 1) {
    h ^= value.charCodeAt(i);
    h = Math.imul(h, FNV_PRIME) >>> 0;
  }
  h ^= 0x1f;
  return Math.imul(h, FNV_PRIME) >>> 0;
}

function isKeyframesRule(rule: CSSRule): boolean {
  if (typeof CSSKeyframesRule !== "undefined" && rule instanceof CSSKeyframesRule) return true;
  return (rule as { readonly type?: number }).type === 7;
}

function isStyleRule(rule: CSSRule): rule is CSSStyleRule {
  if (typeof CSSStyleRule !== "undefined" && rule instanceof CSSStyleRule) return true;
  return (
    typeof (rule as { readonly selectorText?: unknown }).selectorText === "string" &&
    typeof (rule as { readonly style?: { readonly getPropertyValue?: unknown } }).style
      ?.getPropertyValue === "function"
  );
}

function computeStyleSheetsSignature(
  sheets: readonly CSSStyleSheet[],
  doc: WindowVisibilityDocument,
): string {
  const parts: string[] = [];
  for (let i = 0; i < sheets.length; i += 1) {
    const sheet = sheets[i]!;
    let hash = FNV_OFFSET_BASIS;
    const href = (sheet as { readonly href?: unknown }).href;
    if (typeof href === "string" && href.length > 0) {
      hash = fnv1aUpdate(hash, href);
    }
    const owner = (sheet as { readonly ownerNode?: StyleOwnerNodeLike | null }).ownerNode;
    if (owner != null && typeof owner.textContent === "string" && owner.textContent.length > 0) {
      hash = fnv1aUpdate(hash, owner.textContent);
    }
    let ruleCount = 0;
    let unreadable = false;
    const visited = new Set<CSSStyleSheet>([sheet]);
    const walkSignature = (rules: ArrayLike<CSSRule>): void => {
      ruleCount += rules.length;
      for (let j = 0; j < rules.length; j += 1) {
        const rule = rules[j];
        if (!rule) continue;
        const cssText = (rule as { readonly cssText?: unknown }).cssText;
        if (typeof cssText === "string" && cssText.length > 0) {
          hash = fnv1aUpdate(hash, cssText);
          continue;
        }
        if (isStyleRule(rule)) {
          hash = fnv1aUpdate(hash, rule.selectorText);
          const style = rule.style;
          hash = fnv1aUpdate(hash, style.getPropertyValue("animation-name") || "");
          hash = fnv1aUpdate(hash, style.getPropertyValue("animation") || style.animation || "");
          hash = fnv1aUpdate(hash, style.getPropertyValue("backdrop-filter") || "");
          hash = fnv1aUpdate(hash, style.getPropertyValue("-webkit-backdrop-filter") || "");
        } else if ("styleSheet" in rule) {
          try {
            const imported = (rule as CSSImportRule).styleSheet;
            if (
              imported &&
              !visited.has(imported) &&
              !isOwnGateSheet(imported) &&
              !isBuiltinAppStyleSheet(imported, doc)
            ) {
              visited.add(imported);
              walkSignature(imported.cssRules);
            }
          } catch {
            hash = fnv1aUpdate(hash, "import:unreadable");
          }
        } else if ("cssRules" in rule) {
          try {
            walkSignature((rule as CSSGroupingRule).cssRules);
          } catch {
            hash = fnv1aUpdate(hash, "group:unreadable");
          }
        }
      }
    };
    try {
      walkSignature(sheet.cssRules);
    } catch {
      // Cross-origin or restricted stylesheet; record unreadable sentinel.
      unreadable = true;
    }
    parts.push(
      unreadable
        ? `${getSheetId(sheet)}:-1`
        : `${getSheetId(sheet)}:${ruleCount}:${hash.toString(16)}`,
    );
  }
  return parts.join(",");
}

/**
 * Scan readable non-builtin (external/extension/dynamic) stylesheets for
 * selectors that declare CSS animations or backdrop filters and emit a targeted
 * hidden-state override stylesheet. Built-in application stylesheets are skipped
 * prior to accessing `cssRules` so no built-in `CSSStyleRule` objects are
 * materialized; cross-origin and restricted stylesheets are safely skipped.
 */
export function collectDynamicEffectGateCss(doc: WindowVisibilityDocument): {
  readonly signature: string;
  readonly cssText: string;
} {
  const sheets = getDynamicEffectSheets(doc);
  const signature = computeStyleSheetsSignature(sheets, doc);
  const animSelectors = new Set<string>([
    `html[${WINDOW_HIDDEN_ATTRIBUTE}] [style*="animation" i]`,
  ]);
  const blurSelectors = new Set<string>([
    `html[${WINDOW_HIDDEN_ATTRIBUTE}] [style*="backdrop-filter" i]`,
  ]);
  const visitedSheets = new Set<CSSStyleSheet>();

  const walkRules = (rules: ArrayLike<CSSRule>): void => {
    for (let i = 0; i < rules.length; i += 1) {
      const rule = rules[i];
      if (!rule || isKeyframesRule(rule)) continue;
      if (isStyleRule(rule)) {
        const style = rule.style;
        const animName =
          style.getPropertyValue("animation-name") ||
          style.getPropertyValue("animation") ||
          style.animation ||
          "";
        const hasAnim = animName !== "" && !CSS_INERT_VALUES.has(animName.trim().toLowerCase());
        const blur =
          style.getPropertyValue("backdrop-filter") ||
          style.getPropertyValue("-webkit-backdrop-filter") ||
          "";
        const hasBlur = blur !== "" && !CSS_INERT_VALUES.has(blur.trim().toLowerCase());
        if (hasAnim || hasBlur) {
          for (const part of splitSelectorList(rule.selectorText)) {
            const scoped = scopeHiddenSelector(part);
            if (scoped === null) continue;
            if (hasAnim) animSelectors.add(scoped);
            if (hasBlur) blurSelectors.add(scoped);
          }
        }
      } else if ("styleSheet" in rule) {
        try {
          const imported = (rule as CSSImportRule).styleSheet;
          if (
            imported &&
            !visitedSheets.has(imported) &&
            !isOwnGateSheet(imported) &&
            !isBuiltinAppStyleSheet(imported, doc)
          ) {
            visitedSheets.add(imported);
            walkRules(imported.cssRules);
          }
        } catch {
          // Cross-origin @import stylesheet; skip safely.
        }
      } else if ("cssRules" in rule) {
        try {
          walkRules((rule as CSSGroupingRule).cssRules);
        } catch {
          // Unreadable nested grouping rule; skip safely.
        }
      }
    }
  };

  for (let i = 0; i < sheets.length; i += 1) {
    const sheet = sheets[i]!;
    if (visitedSheets.has(sheet)) continue;
    visitedSheets.add(sheet);
    try {
      walkRules(sheet.cssRules);
    } catch {
      // Cross-origin or restricted stylesheet; skip safely.
    }
  }

  const blocks: string[] = [];
  if (animSelectors.size > 0) {
    blocks.push(`${[...animSelectors].join(",\n")}{animation-play-state:paused!important}`);
  }
  if (blurSelectors.size > 0) {
    blocks.push(
      `${[...blurSelectors].join(",\n")}{-webkit-backdrop-filter:none!important;backdrop-filter:none!important}`,
    );
  }
  return { signature, cssText: blocks.join("\n") };
}

function isCrossOriginEmbedded(win: WindowVisibilityTarget | undefined): boolean {
  if (win === undefined) return false;
  let topWin: unknown;
  let selfWin: unknown;
  try {
    topWin = win.top;
    selfWin = win.self ?? win;
  } catch {
    return true;
  }
  if (topWin === undefined || topWin === null || topWin === selfWin) return false;
  try {
    const topOrigin = (topWin as { readonly location?: { readonly origin?: string } }).location
      ?.origin;
    const selfOrigin = win.location?.origin;
    if (typeof topOrigin !== "string" || topOrigin === "" || topOrigin === "null") {
      return true;
    }
    if (typeof selfOrigin === "string" && selfOrigin !== "" && selfOrigin !== "null") {
      return topOrigin !== selfOrigin;
    }
    return false;
  } catch {
    return true;
  }
}

/**
 * Keep `document.documentElement` synchronized across three window power states:
 * - `hidden`: `data-codexhost-window-hidden` (`document.hidden || shellHidden`)
 * - `unfocused`: `data-codexhost-window-unfocused` (visible but inactive; desktop
 *   shell focus is authoritative when present, otherwise debounced top-level
 *   browser `blur`/`focus` + `visibilitychange`)
 * - `focused`: neither attribute set
 * @param options - Optional document/window seams for testing or custom owners.
 * @returns Disposer that detaches listeners, cancels timers, and cleans up gate state.
 */
export function installWindowVisibilityGate(options?: WindowVisibilityGateOptions): () => void {
  const doc: WindowVisibilityDocument | undefined =
    options?.document ?? (typeof document !== "undefined" ? document : undefined);
  if (doc === undefined) return () => {};
  const win =
    options !== undefined && "window" in options
      ? options.window
      : typeof window !== "undefined"
        ? (window as WindowVisibilityTarget)
        : undefined;

  const usesShellFocus = (): boolean => {
    if (win === undefined) return false;
    if (typeof win.__codexhostShellFocusAuthority === "boolean") {
      return win.__codexhostShellFocusAuthority;
    }
    return typeof win.__codexhostWindowFocused === "boolean";
  };

  const crossOriginEmbedded = isCrossOriginEmbedded(win);
  const blurDebounceMs = normalizeNonNegativeMs(options?.blurDebounceMs, BROWSER_BLUR_DEBOUNCE_MS);
  const sustainedDelayMs = normalizeNonNegativeMs(
    options?.sustainedHiddenDelayMs,
    SUSTAINED_WINDOW_HIDDEN_DELAY_MS,
  );

  let shellHidden = Boolean(win?.__codexhostWindowHidden);
  let shellFocused = win?.__codexhostWindowFocused !== false;
  let browserFocused =
    win === undefined || crossOriginEmbedded || typeof doc.hasFocus !== "function"
      ? true
      : Boolean(doc.hasFocus());
  let lastHidden: boolean | null = null;
  let lastGateSignature: string | null = null;
  let gateStyleEl: WindowVisibilityStyleElement | null = null;
  let headObserver: MutationObserver | null = null;
  let refreshTimer: ReturnType<typeof setTimeout> | null = null;
  let blurTimer: ReturnType<typeof setTimeout> | null = null;

  const gate: ActiveVisibilityGate = {
    hidden: false,
    win,
    sustainedDelayMs,
  };
  activeVisibilityGates.add(gate);
  attachWindowSustainedEvent(gate);
  const pendingLinkLoads = new Map<HTMLLinkElement, () => void>();
  const pausedAnimations = new Map<Animation, () => void>();

  const isStyleElConnected = (el: WindowVisibilityStyleElement | null): boolean =>
    el !== null && el.isConnected !== false;

  const clearBlurTimer = (): void => {
    if (blurTimer !== null) {
      clearTimeout(blurTimer);
      blurTimer = null;
    }
  };

  const ensureDynamicGateStyle = (): void => {
    if (doc.head == null || typeof doc.createElement !== "function") return;
    const sheets = getDynamicEffectSheets(doc);
    const currentSignature = computeStyleSheetsSignature(sheets, doc);
    if (currentSignature === lastGateSignature && isStyleElConnected(gateStyleEl)) {
      return;
    }
    const { signature, cssText } = collectDynamicEffectGateCss(doc);
    lastGateSignature = signature;
    if (!isStyleElConnected(gateStyleEl)) {
      const existing = doc.getElementById?.(WINDOW_HIDDEN_GATE_STYLE_ID);
      if (
        existing !== null &&
        existing !== undefined &&
        typeof (existing as WindowVisibilityStyleElement).remove === "function" &&
        "textContent" in (existing as object)
      ) {
        gateStyleEl = existing as WindowVisibilityStyleElement;
      } else {
        gateStyleEl = doc.createElement("style");
        gateStyleEl.id = WINDOW_HIDDEN_GATE_STYLE_ID;
        doc.head.appendChild(gateStyleEl);
      }
    }
    if (gateStyleEl !== null && gateStyleEl.textContent !== cssText) {
      gateStyleEl.textContent = cssText;
    }
  };

  const isAnimationTargetDisconnected = (anim: Animation): boolean => {
    const effect = (
      anim as {
        readonly effect?: {
          readonly target?: { readonly isConnected?: boolean } | null;
        } | null;
      }
    ).effect;
    return (
      effect?.target !== undefined && effect.target !== null && effect.target.isConnected === false
    );
  };

  const pruneDisconnectedPausedAnimations = (): void => {
    if (pausedAnimations.size === 0) return;
    for (const [anim, detachListeners] of [...pausedAnimations.entries()]) {
      if (
        anim.playState === "idle" ||
        anim.playState === "finished" ||
        isAnimationTargetDisconnected(anim)
      ) {
        pausedAnimations.delete(anim);
        try {
          detachListeners();
        } catch {
          // Ignore listener cleanup errors on disposed animations.
        }
      }
    }
  };

  const pauseLiveAnimations = (): void => {
    pruneDisconnectedPausedAnimations();
    if (typeof doc.getAnimations !== "function") return;
    try {
      for (const anim of doc.getAnimations()) {
        if (
          anim.playState !== "running" ||
          pausedAnimations.has(anim) ||
          isAnimationTargetDisconnected(anim)
        ) {
          continue;
        }
        anim.pause();
        if ((anim.playState as AnimationPlayState) !== "paused") continue;
        let detachListeners = (): void => {};
        if (typeof anim.addEventListener === "function") {
          const onEnded = (): void => {
            const cleanup = pausedAnimations.get(anim);
            pausedAnimations.delete(anim);
            cleanup?.();
          };
          anim.addEventListener("cancel", onEnded, { once: true });
          anim.addEventListener("finish", onEnded, { once: true });
          detachListeners = () => {
            anim.removeEventListener?.("cancel", onEnded);
            anim.removeEventListener?.("finish", onEnded);
          };
        }
        pausedAnimations.set(anim, detachListeners);
      }
    } catch {
      // Ignore animations API errors in restricted runtimes.
    }
  };

  const resumeLiveAnimations = (): void => {
    if (pausedAnimations.size === 0) return;
    const entries = [...pausedAnimations.entries()];
    pausedAnimations.clear();
    for (const [anim, detachListeners] of entries) {
      try {
        detachListeners();
        if (anim.playState !== "paused" || isAnimationTargetDisconnected(anim)) continue;
        anim.play();
      } catch {
        // Animation target may have been removed while hidden.
      }
    }
  };

  const clearPendingLinkLoads = (): void => {
    for (const [link, listener] of pendingLinkLoads) {
      link.removeEventListener("load", listener);
    }
    pendingLinkLoads.clear();
  };

  const stopHeadObserver = (): void => {
    if (refreshTimer !== null) {
      clearTimeout(refreshTimer);
      refreshTimer = null;
    }
    clearPendingLinkLoads();
    headObserver?.disconnect();
    headObserver = null;
  };

  const scheduleHiddenRefresh = (): void => {
    if (lastHidden !== true || refreshTimer !== null) return;
    refreshTimer = setTimeout(() => {
      refreshTimer = null;
      if (lastHidden !== true) return;
      pruneDisconnectedPausedAnimations();
      ensureDynamicGateStyle();
      pauseLiveAnimations();
    }, 0);
  };

  const startHeadObserver = (): void => {
    if (headObserver !== null) return;
    if (
      typeof MutationObserver !== "function" ||
      typeof Node === "undefined" ||
      !(doc.head instanceof Node)
    ) {
      return;
    }
    headObserver = new MutationObserver((mutations) => {
      let sawStyleChange = false;
      for (const mutation of mutations) {
        if (mutation.type === "characterData") {
          const parent = mutation.target.parentNode;
          if (
            parent instanceof Element &&
            parent.tagName === "STYLE" &&
            !isBuiltinStyleElement(parent, doc)
          ) {
            sawStyleChange = true;
          }
          continue;
        }
        if (
          mutation.target instanceof Element &&
          mutation.target.tagName === "STYLE" &&
          !isBuiltinStyleElement(mutation.target, doc)
        ) {
          sawStyleChange = true;
        }
        for (const node of mutation.addedNodes) {
          if (!(node instanceof Element)) continue;
          if (isBuiltinStyleElement(node, doc)) continue;
          if (node.tagName === "STYLE") {
            sawStyleChange = true;
          } else if (
            node.tagName === "LINK" &&
            (node.getAttribute("rel") ?? "").toLowerCase().split(/\s+/u).includes("stylesheet")
          ) {
            sawStyleChange = true;
            const link = node as HTMLLinkElement;
            if (!pendingLinkLoads.has(link)) {
              const onLoad = (): void => {
                pendingLinkLoads.delete(link);
                scheduleHiddenRefresh();
              };
              pendingLinkLoads.set(link, onLoad);
              link.addEventListener("load", onLoad, { once: true });
            }
          }
        }
        for (const node of mutation.removedNodes) {
          if (node instanceof Element && !isBuiltinStyleElement(node, doc)) {
            if (node.tagName === "STYLE" || node.tagName === "LINK") {
              sawStyleChange = true;
            }
          }
        }
      }
      if (sawStyleChange) scheduleHiddenRefresh();
    });
    headObserver.observe(doc.head, { childList: true, subtree: true, characterData: true });
  };

  const resolvePowerState = (): WindowPowerState => {
    if (shellHidden || doc.hidden) return "hidden";
    if (usesShellFocus()) return shellFocused ? "focused" : "unfocused";
    if (win === undefined || crossOriginEmbedded) return "focused";
    return browserFocused ? "focused" : "unfocused";
  };

  const sync = (): void => {
    const root = doc.documentElement;
    if (root === null) return;
    const state = resolvePowerState();
    const hidden = state === "hidden";
    if (hidden) {
      root.removeAttribute(WINDOW_UNFOCUSED_ATTRIBUTE);
      ensureDynamicGateStyle();
      root.setAttribute(WINDOW_HIDDEN_ATTRIBUTE, "");
      if (lastHidden !== true) pauseLiveAnimations();
      startHeadObserver();
    } else {
      stopHeadObserver();
      root.removeAttribute(WINDOW_HIDDEN_ATTRIBUTE);
      if (state === "unfocused") {
        root.setAttribute(WINDOW_UNFOCUSED_ATTRIBUTE, "");
      } else {
        root.removeAttribute(WINDOW_UNFOCUSED_ATTRIBUTE);
      }
      if (lastHidden === true) resumeLiveAnimations();
    }
    lastHidden = hidden;
    gate.hidden = hidden;
    syncAllSustainedEntries();
  };

  const onVisibilityChange = (): void => {
    clearBlurTimer();
    if (!doc.hidden && !usesShellFocus() && win !== undefined && !crossOriginEmbedded) {
      browserFocused = typeof doc.hasFocus === "function" ? Boolean(doc.hasFocus()) : true;
    }
    sync();
  };

  const onShellHiddenChange = (event: Event): void => {
    const detail = (event as CustomEvent<ShellWindowHiddenEventDetail | undefined>).detail;
    shellHidden =
      typeof detail?.hidden === "boolean" ? detail.hidden : Boolean(win?.__codexhostWindowHidden);
    if (typeof detail?.focused === "boolean") {
      shellFocused = detail.focused;
    } else if (typeof win?.__codexhostWindowFocused === "boolean") {
      shellFocused = win.__codexhostWindowFocused;
    }
    if (usesShellFocus()) clearBlurTimer();
    sync();
  };

  const onShellFocusChange = (event: Event): void => {
    const detail = (event as CustomEvent<ShellWindowFocusEventDetail | undefined>).detail;
    shellFocused =
      typeof detail?.focused === "boolean"
        ? detail.focused
        : win?.__codexhostWindowFocused !== false;
    clearBlurTimer();
    sync();
  };

  const onBrowserBlur = (): void => {
    if (usesShellFocus() || crossOriginEmbedded) return;
    clearBlurTimer();
    blurTimer = setTimeout(() => {
      blurTimer = null;
      if (usesShellFocus() || crossOriginEmbedded) return;
      browserFocused = typeof doc.hasFocus === "function" ? Boolean(doc.hasFocus()) : false;
      sync();
    }, blurDebounceMs);
  };

  const onBrowserFocus = (): void => {
    if (usesShellFocus() || crossOriginEmbedded) return;
    clearBlurTimer();
    browserFocused = true;
    sync();
  };

  doc.addEventListener("visibilitychange", onVisibilityChange);
  win?.addEventListener(SHELL_WINDOW_HIDDEN_EVENT, onShellHiddenChange);
  win?.addEventListener(SHELL_WINDOW_FOCUS_EVENT, onShellFocusChange);
  win?.addEventListener("blur", onBrowserBlur);
  win?.addEventListener("focus", onBrowserFocus);
  sync();

  return () => {
    activeVisibilityGates.delete(gate);
    gate.hidden = false;
    detachWindowSustainedEvent(gate);
    syncAllSustainedEntries();
    clearBlurTimer();
    stopHeadObserver();
    doc.removeEventListener("visibilitychange", onVisibilityChange);
    win?.removeEventListener(SHELL_WINDOW_HIDDEN_EVENT, onShellHiddenChange);
    win?.removeEventListener(SHELL_WINDOW_FOCUS_EVENT, onShellFocusChange);
    win?.removeEventListener("blur", onBrowserBlur);
    win?.removeEventListener("focus", onBrowserFocus);
    resumeLiveAnimations();
    gateStyleEl?.remove();
    gateStyleEl = null;
    lastGateSignature = null;
    if (!Boolean(win?.__codexhostWindowHidden)) {
      doc.documentElement?.removeAttribute(WINDOW_HIDDEN_ATTRIBUTE);
    }
    if (!(
      usesShellFocus() &&
      !Boolean(win?.__codexhostWindowHidden) &&
      win?.__codexhostWindowFocused === false
    )) {
      doc.documentElement?.removeAttribute(WINDOW_UNFOCUSED_ATTRIBUTE);
    }
  };
}
