/**
 * Window and tab visibility gate for pausing decorative CSS animations while
 * the page is not visible. Combines `document.hidden` (browser tabs and
 * occluded WebViews) with the desktop shell's hidden/minimized flag via
 * logical OR so neither source can prematurely clear the other.
 * @module @deepseek-ai/dsh-client-web/src/window-visibility
 */

/** Root `<html>` attribute that pauses CSS animations in `base.css`. */
export const WINDOW_HIDDEN_ATTRIBUTE = "data-codexhost-window-hidden";

/** CustomEvent dispatched on `window` by the desktop shell when its hidden state changes. */
export const SHELL_WINDOW_HIDDEN_EVENT = "codexhost:window-hidden-change";

/** Default continuous hidden duration before cold render caches are trimmed (60 seconds). */
export const SUSTAINED_WINDOW_HIDDEN_DELAY_MS = 60_000;

/** Event dispatched on `window` once the window stays continuously hidden for the sustained delay. */
export const SUSTAINED_WINDOW_HIDDEN_EVENT = "codexhost:window-hidden-sustained";

/** DOM id of the dynamically generated targeted animation/backdrop pause stylesheet. */
export const WINDOW_HIDDEN_GATE_STYLE_ID = "codexhost-window-hidden-gate";

/** Minimal root element surface needed to toggle the hidden attribute. */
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
  createElement?(tagName: string): WindowVisibilityStyleElement;
  getElementById?(id: string): unknown;
  getAnimations?(): readonly Animation[];
  addEventListener(type: "visibilitychange", listener: () => void): void;
  removeEventListener(type: "visibilitychange", listener: () => void): void;
}

/** Detail payload carried by {@link SHELL_WINDOW_HIDDEN_EVENT}. */
export interface ShellWindowHiddenEventDetail {
  readonly hidden?: boolean;
}

/** Minimal window surface watched for desktop-shell visibility updates. */
export interface WindowVisibilityTarget {
  __codexhostWindowHidden?: boolean;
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

function normalizeSustainedDelayMs(delayMs: number | undefined): number {
  if (delayMs === undefined || !Number.isFinite(delayMs)) return SUSTAINED_WINDOW_HIDDEN_DELAY_MS;
  return Math.max(0, Math.floor(delayMs));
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
  const normalizedDelay = normalizeSustainedDelayMs(delayMs);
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

function isOwnGateSheet(sheet: CSSStyleSheet): boolean {
  const owner = (sheet as { readonly ownerNode?: { readonly id?: unknown } | null }).ownerNode;
  return owner != null && owner.id === WINDOW_HIDDEN_GATE_STYLE_ID;
}

function getAllDocumentSheets(doc: WindowVisibilityDocument): CSSStyleSheet[] {
  const out: CSSStyleSheet[] = [];
  const sheets = doc.styleSheets;
  if (sheets !== undefined) {
    for (let i = 0; i < sheets.length; i += 1) {
      const sheet = sheets[i];
      if (sheet && !isOwnGateSheet(sheet)) out.push(sheet);
    }
  }
  const adopted = doc.adoptedStyleSheets;
  if (adopted !== undefined) {
    for (let i = 0; i < adopted.length; i += 1) {
      const sheet = adopted[i];
      if (sheet && !isOwnGateSheet(sheet)) out.push(sheet);
    }
  }
  return out;
}

function computeStyleSheetsSignature(sheets: readonly CSSStyleSheet[]): string {
  const parts: string[] = [];
  for (let i = 0; i < sheets.length; i += 1) {
    const sheet = sheets[i]!;
    let ruleLen = -1;
    try {
      ruleLen = sheet.cssRules.length;
    } catch {
      // Cross-origin or restricted stylesheet; record unreadable sentinel.
    }
    parts.push(`${getSheetId(sheet)}:${ruleLen}`);
  }
  return parts.join(",");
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

/**
 * Scan readable stylesheets for selectors that declare CSS animations or
 * backdrop filters and emit a targeted hidden-state override stylesheet.
 * Cross-origin and restricted stylesheets are safely skipped via `try/catch`.
 */
export function collectDynamicEffectGateCss(doc: WindowVisibilityDocument): {
  readonly signature: string;
  readonly cssText: string;
} {
  const sheets = getAllDocumentSheets(doc);
  const signature = computeStyleSheetsSignature(sheets);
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
          if (imported && !visitedSheets.has(imported) && !isOwnGateSheet(imported)) {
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

/**
 * Keep `document.documentElement[data-codexhost-window-hidden]` synchronized
 * with both `document.hidden` and desktop-shell hide/minimize/occlusion notifications,
 * while maintaining a targeted animation/backdrop pause stylesheet and pausing
 * running Web Animations without universal `*` style invalidation storms.
 * Unfocused visible windows (for example on a secondary display or when focusing
 * an embedded preview iframe / child WebView) remain unpaused because neither
 * `blur` nor focus loss sets this attribute.
 * @param options - Optional document/window seams for testing or custom owners.
 * @returns Disposer that detaches listeners and clears the attribute when not shell-hidden.
 */
export function installWindowVisibilityGate(options?: WindowVisibilityGateOptions): () => void {
  const doc = options?.document ?? (typeof document !== "undefined" ? document : undefined);
  if (doc === undefined) return () => {};
  const win =
    options !== undefined && "window" in options
      ? options.window
      : typeof window !== "undefined"
        ? (window as WindowVisibilityTarget)
        : undefined;

  let shellHidden = Boolean(win?.__codexhostWindowHidden);
  let lastHidden: boolean | null = null;
  let lastGateSignature: string | null = null;
  let gateStyleEl: WindowVisibilityStyleElement | null = null;
  let headObserver: MutationObserver | null = null;
  let refreshTimer: ReturnType<typeof setTimeout> | null = null;
  const sustainedDelayMs = normalizeSustainedDelayMs(options?.sustainedHiddenDelayMs);
  const gate: ActiveVisibilityGate = {
    hidden: false,
    win,
    sustainedDelayMs,
  };
  activeVisibilityGates.add(gate);
  attachWindowSustainedEvent(gate);
  const pendingLinkLoads = new Map<HTMLLinkElement, () => void>();
  const pausedAnimations = new Set<Animation>();

  const isStyleElConnected = (el: WindowVisibilityStyleElement | null): boolean =>
    el !== null && el.isConnected !== false;

  const ensureDynamicGateStyle = (): void => {
    if (doc.head == null || typeof doc.createElement !== "function") return;
    const sheets = getAllDocumentSheets(doc);
    const currentSignature = computeStyleSheetsSignature(sheets);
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

  const pauseLiveAnimations = (): void => {
    if (typeof doc.getAnimations !== "function") return;
    try {
      for (const anim of doc.getAnimations()) {
        if (anim.playState === "running") {
          anim.pause();
          pausedAnimations.add(anim);
        }
      }
    } catch {
      // Ignore animations API errors in restricted runtimes.
    }
  };

  const resumeLiveAnimations = (): void => {
    if (pausedAnimations.size === 0) return;
    for (const anim of pausedAnimations) {
      try {
        if (anim.playState === "paused") anim.play();
      } catch {
        // Animation target may have been removed while hidden.
      }
    }
    pausedAnimations.clear();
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
            parent.id !== WINDOW_HIDDEN_GATE_STYLE_ID
          ) {
            sawStyleChange = true;
          }
          continue;
        }
        if (
          mutation.target instanceof Element &&
          mutation.target.tagName === "STYLE" &&
          mutation.target.id !== WINDOW_HIDDEN_GATE_STYLE_ID
        ) {
          sawStyleChange = true;
        }
        for (const node of mutation.addedNodes) {
          if (!(node instanceof Element)) continue;
          if (node.id === WINDOW_HIDDEN_GATE_STYLE_ID) continue;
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
          if (node instanceof Element && node.id !== WINDOW_HIDDEN_GATE_STYLE_ID) {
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

  const sync = (): void => {
    const root = doc.documentElement;
    if (root === null) return;
    const hidden = shellHidden || doc.hidden;
    if (hidden) {
      ensureDynamicGateStyle();
      root.setAttribute(WINDOW_HIDDEN_ATTRIBUTE, "");
      if (lastHidden !== true) pauseLiveAnimations();
      startHeadObserver();
    } else {
      stopHeadObserver();
      root.removeAttribute(WINDOW_HIDDEN_ATTRIBUTE);
      if (lastHidden === true) resumeLiveAnimations();
    }
    lastHidden = hidden;
    gate.hidden = hidden;
    syncAllSustainedEntries();
  };

  const onVisibilityChange = (): void => {
    sync();
  };

  const onShellHiddenChange = (event: Event): void => {
    const detail = (event as CustomEvent<ShellWindowHiddenEventDetail | undefined>).detail;
    shellHidden =
      typeof detail?.hidden === "boolean" ? detail.hidden : Boolean(win?.__codexhostWindowHidden);
    sync();
  };

  doc.addEventListener("visibilitychange", onVisibilityChange);
  win?.addEventListener(SHELL_WINDOW_HIDDEN_EVENT, onShellHiddenChange);
  sync();

  return () => {
    activeVisibilityGates.delete(gate);
    gate.hidden = false;
    detachWindowSustainedEvent(gate);
    syncAllSustainedEntries();
    stopHeadObserver();
    doc.removeEventListener("visibilitychange", onVisibilityChange);
    win?.removeEventListener(SHELL_WINDOW_HIDDEN_EVENT, onShellHiddenChange);
    resumeLiveAnimations();
    gateStyleEl?.remove();
    gateStyleEl = null;
    lastGateSignature = null;
    if (!Boolean(win?.__codexhostWindowHidden)) {
      doc.documentElement?.removeAttribute(WINDOW_HIDDEN_ATTRIBUTE);
    }
  };
}
