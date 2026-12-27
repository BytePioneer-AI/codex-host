/**
 * Strictly offline sandboxed HTML micro-app frame (`sandbox="allow-scripts"`, no `allow-same-origin`).
 * - Static first-paint `--dsw-*` theme snapshot in `<head>` (zero white flash)
 * - Live `postMessage` theme/accent hot-sync without reloading iframe state
 * - `ResizeObserver` + `rAF` + `±2px` dead-band height adaptation clamped to [80, 640] (or 55dvh on narrow viewports)
 * - Per-mount nonce validation and `window.codexhostUi` bridge with readonly state restoration
 */
import { useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from "react";
import clsx from "clsx";
import { randomUUID } from "@deepseek-ai/dsh-util-crypto";
import {
  UI_CARD_HTML_MAX_HEIGHT,
  UI_CARD_HTML_MIN_HEIGHT,
  type UiCardInteractionMode,
} from "@codexhost/shared-contracts";
import { subscribeUiCardThemeChange } from "./theme-sync.ts";
import css from "./SandboxedHtmlFrame.module.css";

const HOST_CHANNEL = "codexhost-ui-host";
const FRAME_CHANNEL = "codexhost-ui-frame";
const RESIZE_DEADBAND_PX = 2;
const READY_FALLBACK_MS = 900;
const NARROW_VIEWPORT_BREAKPOINT_PX = 640;
const STATE_CHANGE_THROTTLE_MS = 100;
const MAX_STATE_CHANGE_BYTES = 128 * 1024;

const SANDBOX_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data: blob:; font-src data:; connect-src 'none'; form-action 'none'; base-uri 'none';";

const CORE_THEME_TOKENS = [
  "--dsw-alias-bg-base",
  "--dsw-alias-bg-layer-1",
  "--dsw-alias-bg-layer-2",
  "--dsw-alias-bg-module-platform",
  "--dsw-alias-bg-overlay",
  "--dsw-alias-label-primary",
  "--dsw-alias-label-secondary",
  "--dsw-alias-label-tertiary",
  "--dsw-alias-label-primary-foreground",
  "--dsw-alias-border-l1",
  "--dsw-alias-border-l2",
  "--dsw-alias-border-l3",
  "--dsw-hairline-width",
  "--dsw-alias-brand-primary",
  "--dsw-alias-link",
  "--dsw-alias-button-primary-fill",
  "--dsw-alias-button-primary-hover",
  "--dsw-alias-button-tinted-fill",
  "--dsw-alias-button-tinted-hover",
  "--dsw-alias-button-tinted-label",
  "--dsw-alias-interactive-bg-hover",
  "--dsw-alias-interactive-bg-active",
  "--dsw-alias-state-success-primary",
  "--dsw-alias-state-success-tertiary",
  "--dsw-alias-state-warn-primary",
  "--dsw-alias-state-warn-tertiary",
  "--dsw-alias-state-error-primary",
  "--dsw-font-family",
  "--dsw-font-mono",
  "--dsw-radius-xs",
  "--dsw-radius-sm",
  "--dsw-radius-md",
  "--dsw-radius-lg",
] as const;

export interface SandboxedHtmlSubmitPayload {
  readonly value: unknown;
  readonly summary?: string | undefined;
  readonly state?: unknown;
}

export interface SandboxedHtmlFrameProps {
  readonly html: string;
  readonly title: string;
  readonly interactionMode: UiCardInteractionMode;
  readonly initialHeight?: number | undefined;
  readonly minHeight?: number | undefined;
  readonly maxHeight?: number | undefined;
  readonly initialState?: unknown;
  readonly readonly?: boolean | undefined;
  readonly fillContainer?: boolean | undefined;
  readonly resetKey?: number | undefined;
  readonly onSubmit?: ((payload: SandboxedHtmlSubmitPayload) => void) | undefined;
  readonly onDismiss?: ((reason?: string) => void) | undefined;
  readonly onStateChange?:
    ((state: unknown, options?: { readonly notify?: boolean }) => void) | undefined;
  readonly onOverflowChange?: ((overflowing: boolean) => void) | undefined;
  readonly onMeasuredHeight?: ((height: number) => void) | undefined;
  readonly className?: string | undefined;
}

interface HostThemeSnapshot {
  readonly colorScheme: "light" | "dark";
  readonly vars: Readonly<Record<string, string>>;
}

function readHostThemeSnapshot(): HostThemeSnapshot {
  if (typeof document === "undefined" || typeof window === "undefined") {
    return { colorScheme: "light", vars: {} };
  }
  const body = document.body;
  const root = document.documentElement;
  const colorScheme: "light" | "dark" = body?.hasAttribute("data-ds-dark-theme") ? "dark" : "light";
  const bodyStyle = body ? window.getComputedStyle(body) : null;
  const rootStyle = root ? window.getComputedStyle(root) : null;
  const vars: Record<string, string> = {};
  for (const token of CORE_THEME_TOKENS) {
    const raw =
      bodyStyle?.getPropertyValue(token).trim() || rootStyle?.getPropertyValue(token).trim() || "";
    if (raw) vars[token] = raw;
  }
  return { colorScheme, vars };
}

function escapeInlineJson(value: unknown): string {
  const json = JSON.stringify(value);
  return (json === undefined ? "null" : json)
    .replaceAll("<", "\\u003c")
    .replaceAll(">", "\\u003e")
    .replaceAll("&", "\\u0026")
    .replaceAll("\u2028", "\\u2028")
    .replaceAll("\u2029", "\\u2029");
}

function serializeCssVars(vars: Readonly<Record<string, string>>): string {
  const declarations: string[] = [];
  for (const [name, value] of Object.entries(vars)) {
    if (!name.startsWith("--")) continue;
    const safeVal = value.replaceAll("</style", "<\\/style");
    declarations.push(`${name}:${safeVal};`);
  }
  return declarations.join("");
}

function computeMaxFrameHeight(): number {
  if (typeof window === "undefined") return UI_CARD_HTML_MAX_HEIGHT;
  if (window.innerWidth <= NARROW_VIEWPORT_BREAKPOINT_PX) {
    return Math.max(
      UI_CARD_HTML_MIN_HEIGHT,
      Math.min(UI_CARD_HTML_MAX_HEIGHT, Math.round(window.innerHeight * 0.55)),
    );
  }
  return UI_CARD_HTML_MAX_HEIGHT;
}

function clampHeight(height: number, maxHeight: number): number {
  if (!Number.isFinite(height)) return UI_CARD_HTML_MIN_HEIGHT;
  return Math.max(UI_CARD_HTML_MIN_HEIGHT, Math.min(maxHeight, Math.ceil(height)));
}

function isStateWithinByteLimit(value: unknown, maxBytes: number): boolean {
  let serialized: string | undefined;
  try {
    serialized = JSON.stringify(value);
  } catch {
    return false;
  }
  if (serialized === undefined) return true;
  if (serialized.length > maxBytes) return false;
  if (serialized.length * 3 <= maxBytes) return true;
  return new TextEncoder().encode(serialized).byteLength <= maxBytes;
}

function serializeThemeSignature(snapshot: HostThemeSnapshot): string {
  return JSON.stringify(snapshot);
}

function skipLeadingHtmlTrivia(source: string, start: number): number {
  let cursor = start;
  while (cursor < source.length) {
    while (cursor < source.length && /\s/u.test(source[cursor]!)) cursor += 1;
    if (source.startsWith("<!--", cursor)) {
      const close = source.indexOf("-->", cursor + 4);
      if (close === -1) return source.length;
      cursor = close + 3;
      continue;
    }
    break;
  }
  return cursor;
}

function findHtmlStartTagEnd(source: string, start: number, tagName: string): number {
  const prefix = `<${tagName}`;
  if (
    start + prefix.length > source.length ||
    source.slice(start, start + prefix.length).toLowerCase() !== prefix.toLowerCase()
  ) {
    return -1;
  }
  let cursor = start + prefix.length;
  const next = source[cursor];
  if (next !== ">" && (next === undefined || !/\s/u.test(next))) {
    return -1;
  }
  let quote: "'" | '"' | null = null;
  while (cursor < source.length) {
    const ch = source[cursor]!;
    if (quote !== null) {
      if (ch === quote) quote = null;
      cursor += 1;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      cursor += 1;
      continue;
    }
    if (source.startsWith("<!--", cursor)) {
      const close = source.indexOf("-->", cursor + 4);
      if (close === -1) return -1;
      cursor = close + 3;
      continue;
    }
    if (ch === ">") {
      return cursor + 1;
    }
    cursor += 1;
  }
  return -1;
}

function buildBridgeScript(options: {
  readonly token: string;
  readonly initialState: unknown;
  readonly readonly: boolean;
  readonly fillContainer: boolean;
  readonly initialTheme: HostThemeSnapshot;
}): string {
  const configJson = escapeInlineJson({
    token: options.token,
    hostChannel: HOST_CHANNEL,
    frameChannel: FRAME_CHANNEL,
    initialState: options.initialState === undefined ? null : options.initialState,
    hasInitialState: options.initialState !== undefined,
    readonly: options.readonly,
    fillContainer: options.fillContainer,
    initialTheme: options.initialTheme,
  });

  return `<script>
(function () {
  var cfg = ${configJson};
  var token = cfg.token;
  var currentTheme = cfg.initialTheme;
  var themeListeners = [];
  var lastHeight = 0;
  var currentState = cfg.hasInitialState ? cfg.initialState : undefined;

  function cloneSafe(val) {
    if (val === undefined || val === null) return val;
    try { return JSON.parse(JSON.stringify(val)); } catch (_) { return val; }
  }

  function post(type, payload) {
    try {
      var msg = { channel: cfg.frameChannel, token: token, type: type };
      if (payload && typeof payload === "object") {
        for (var k in payload) {
          if (Object.prototype.hasOwnProperty.call(payload, k)) msg[k] = payload[k];
        }
      }
      window.parent.postMessage(msg, "*");
    } catch (_) {}
  }

  function measureHeight() {
    var body = document.body;
    if (!body) return 0;
    var rect = body.getBoundingClientRect ? body.getBoundingClientRect() : null;
    var h = Math.max(
      body.scrollHeight || 0,
      body.offsetHeight || 0,
      rect ? Math.ceil(rect.height) : 0
    );
    return Math.ceil(h);
  }

  function emitHeight(force) {
    var h = measureHeight();
    if (!h) return;
    if (!force && Math.abs(h - lastHeight) <= 1) return;
    lastHeight = h;
    post("resize", { height: h });
  }

  function applyTheme(theme) {
    if (!theme || typeof theme !== "object") return;
    currentTheme = theme;
    var root = document.documentElement;
    if (root) {
      if (theme.colorScheme === "dark" || theme.colorScheme === "light") {
        root.style.colorScheme = theme.colorScheme;
        root.setAttribute("data-theme", theme.colorScheme);
      }
      if (theme.vars && typeof theme.vars === "object") {
        for (var name in theme.vars) {
          if (Object.prototype.hasOwnProperty.call(theme.vars, name) && name.indexOf("--") === 0) {
            root.style.setProperty(name, String(theme.vars[name]));
          }
        }
      }
    }
    for (var i = 0; i < themeListeners.length; i++) {
      try { themeListeners[i](cloneSafe(currentTheme)); } catch (_) {}
    }
  }

  function applyOverflow(scrollable) {
    var body = document.body;
    var html = document.documentElement;
    var mode = scrollable ? "auto" : "hidden";
    if (html) html.style.overflowY = mode;
    if (body) body.style.overflowY = mode;
  }

  function restoreReadonlyDom() {
    if (!cfg.readonly) return;
    if (document.documentElement) {
      document.documentElement.setAttribute("data-codexhost-readonly", "true");
    }
    var state = cfg.hasInitialState ? cfg.initialState : null;
    if (state && typeof state === "object" && !Array.isArray(state)) {
      var controls = document.querySelectorAll("input, textarea, select");
      for (var i = 0; i < controls.length; i++) {
        var el = controls[i];
        var key = el.getAttribute("name") || el.id;
        if (!key || !Object.prototype.hasOwnProperty.call(state, key)) continue;
        var val = state[key];
        if (el.tagName === "INPUT" && (el.type === "checkbox" || el.type === "radio")) {
          if (el.type === "checkbox") {
            el.checked = Array.isArray(val) ? val.indexOf(el.value) !== -1 : Boolean(val);
          } else {
            el.checked = String(val) === el.value;
          }
        } else {
          el.value = val === undefined || val === null ? "" : String(val);
        }
      }
    }
    var interactive = document.querySelectorAll("input, textarea, select, button, [contenteditable]");
    for (var j = 0; j < interactive.length; j++) {
      var node = interactive[j];
      if (node.hasAttribute("data-codexhost-allow-readonly")) continue;
      if ("disabled" in node) node.disabled = true;
      if ("readOnly" in node) node.readOnly = true;
      if (node.getAttribute("contenteditable") !== null) {
        node.setAttribute("contenteditable", "false");
      }
    }
  }

  window.addEventListener("message", function (event) {
    var msg = event && event.data;
    if (!msg || typeof msg !== "object") return;
    if (msg.channel !== cfg.hostChannel || msg.token !== token) return;
    if (msg.type === "theme") {
      applyTheme({ colorScheme: msg.colorScheme, vars: msg.vars || {} });
    } else if (msg.type === "overflow") {
      applyOverflow(Boolean(msg.scrollable));
    }
  });

  if (cfg.readonly) {
    window.addEventListener("submit", function (event) {
      event.preventDefault();
      event.stopPropagation();
    }, true);
  }

  window.codexhostUi = Object.freeze({
    submit: function (value, opts) {
      if (cfg.readonly) return;
      var payload = { value: value };
      if (opts && typeof opts === "object") {
        if (typeof opts.summary === "string") payload.summary = opts.summary;
        if (Object.prototype.hasOwnProperty.call(opts, "state")) payload.state = opts.state;
      }
      if (!Object.prototype.hasOwnProperty.call(payload, "state") && currentState !== undefined) {
        payload.state = currentState;
      }
      post("submit", payload);
    },
    dismiss: function (reason) {
      if (cfg.readonly) return;
      post("dismiss", typeof reason === "string" ? { reason: reason } : {});
    },
    setState: function (state) {
      if (cfg.readonly) return;
      currentState = state;
      post("state", { state: state });
    },
    getInitialState: function () {
      return cfg.hasInitialState ? cloneSafe(cfg.initialState) : undefined;
    },
    isReadonly: function () {
      return Boolean(cfg.readonly);
    },
    onThemeChange: function (cb) {
      if (typeof cb !== "function") return function () {};
      themeListeners.push(cb);
      try { cb(cloneSafe(currentTheme)); } catch (_) {}
      return function () {
        var idx = themeListeners.indexOf(cb);
        if (idx !== -1) themeListeners.splice(idx, 1);
      };
    }
  });

  function boot() {
    if (cfg.fillContainer) applyOverflow(true);
    if (cfg.readonly) {
      restoreReadonlyDom();
      setTimeout(restoreReadonlyDom, 50);
    }
    var h = measureHeight();
    lastHeight = h;
    post("ready", { height: h });
    if (typeof ResizeObserver === "function") {
      var ro = new ResizeObserver(function () { emitHeight(false); });
      if (document.body) ro.observe(document.body);
    }
    window.addEventListener("load", function () {
      if (cfg.readonly) restoreReadonlyDom();
      emitHeight(true);
    });
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", boot, { once: true });
  } else {
    boot();
  }
})();
</script>`;
}

export function buildSandboxedSrcDoc(options: {
  readonly html: string;
  readonly token: string;
  readonly initialTheme: HostThemeSnapshot;
  readonly initialState: unknown;
  readonly readonly: boolean;
  readonly fillContainer: boolean;
}): string {
  const varsCss = serializeCssVars(options.initialTheme.vars);
  const headInjection = [
    `<meta charset="utf-8">`,
    `<meta http-equiv="Content-Security-Policy" content="${SANDBOX_CSP}">`,
    `<meta name="viewport" content="width=device-width, initial-scale=1">`,
    `<style id="codexhost-ui-theme">`,
    `:root{${varsCss}}`,
    `*,*::before,*::after{box-sizing:border-box;}`,
    `html{color-scheme:${options.initialTheme.colorScheme};background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);margin:0;padding:0;font-family:var(--dsw-font-family);-webkit-text-size-adjust:100%;overflow-x:hidden;overflow-y:${options.fillContainer ? "auto" : "hidden"};}`,
    `body{display:flow-root;margin:0;padding:0;background:transparent;color:inherit;font-family:inherit;overflow-x:hidden;overflow-y:${options.fillContainer ? "auto" : "hidden"};}`,
    `html[data-codexhost-readonly="true"] button,html[data-codexhost-readonly="true"] input,html[data-codexhost-readonly="true"] textarea,html[data-codexhost-readonly="true"] select{cursor:default;}`,
    `</style>`,
    buildBridgeScript({
      token: options.token,
      initialState: options.initialState,
      readonly: options.readonly,
      fillContainer: options.fillContainer,
      initialTheme: options.initialTheme,
    }),
  ].join("\n");

  const trimmed = options.html.trim();
  let cursor = skipLeadingHtmlTrivia(trimmed, 0);
  const doctypeMatch = /^<!doctype[^>]*>/iu.exec(trimmed.slice(cursor));
  if (doctypeMatch) {
    cursor = skipLeadingHtmlTrivia(trimmed, cursor + doctypeMatch[0].length);
  }
  const htmlOpenEnd = findHtmlStartTagEnd(trimmed, cursor, "html");
  if (htmlOpenEnd !== -1) {
    const afterHtmlCursor = skipLeadingHtmlTrivia(trimmed, htmlOpenEnd);
    const headOpenEnd = findHtmlStartTagEnd(trimmed, afterHtmlCursor, "head");
    if (headOpenEnd !== -1) {
      return `${trimmed.slice(0, headOpenEnd)}\n${headInjection}${trimmed.slice(headOpenEnd)}`;
    }
    return `${trimmed.slice(0, htmlOpenEnd)}\n<head>${headInjection}</head>${trimmed.slice(htmlOpenEnd)}`;
  }
  const headOpenEnd = findHtmlStartTagEnd(trimmed, cursor, "head");
  if (headOpenEnd !== -1) {
    return `${trimmed.slice(0, headOpenEnd)}\n${headInjection}${trimmed.slice(headOpenEnd)}`;
  }
  return `<!DOCTYPE html>\n<html data-theme="${options.initialTheme.colorScheme}">\n<head>\n${headInjection}\n</head>\n<body>\n${options.html}\n</body>\n</html>`;
}

function canUseBlobUrl(): boolean {
  return (
    typeof Blob !== "undefined" &&
    typeof URL !== "undefined" &&
    typeof URL.createObjectURL === "function" &&
    typeof URL.revokeObjectURL === "function"
  );
}

export function SandboxedHtmlFrame({
  html,
  title,
  interactionMode,
  initialHeight,
  minHeight,
  maxHeight: maxHeightProp,
  initialState,
  readonly = false,
  fillContainer = false,
  resetKey = 0,
  onSubmit,
  onDismiss,
  onStateChange,
  onOverflowChange,
  onMeasuredHeight,
  className,
}: SandboxedHtmlFrameProps): ReactNode {
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const initialStateRef = useRef<unknown>(initialState);
  initialStateRef.current = initialState;

  const callbacksRef = useRef({
    onSubmit,
    onDismiss,
    onStateChange,
    onOverflowChange,
    onMeasuredHeight,
  });
  callbacksRef.current = {
    onSubmit,
    onDismiss,
    onStateChange,
    onOverflowChange,
    onMeasuredHeight,
  };

  // Token and srcDoc regenerate only when content, readonly mode, fill mode, or explicit reset changes.
  // Theme switches flow strictly through postMessage so form inputs never reset.
  const { token, srcDoc, initialThemeSignature } = useMemo(() => {
    const nextToken = randomUUID();
    const initialTheme = readHostThemeSnapshot();
    const doc = buildSandboxedSrcDoc({
      html,
      token: nextToken,
      initialTheme,
      initialState: initialStateRef.current,
      readonly,
      fillContainer,
    });
    return {
      token: nextToken,
      srcDoc: doc,
      initialThemeSignature: serializeThemeSignature(initialTheme),
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [html, readonly, fillContainer, resetKey]);

  const useBlobUrl = canUseBlobUrl();
  const [blobFrame, setBlobFrame] = useState<{
    readonly token: string;
    readonly url: string;
  } | null>(null);
  const [ready, setReady] = useState(false);
  const lastThemeSignatureRef = useRef(initialThemeSignature);
  const [height, setHeight] = useState<number>(() => {
    const maxH = computeMaxFrameHeight();
    return clampHeight(initialHeight ?? 240, maxH);
  });
  const heightRef = useRef(height);
  heightRef.current = height;
  const overflowingRef = useRef(false);
  const rafRef = useRef<number | null>(null);
  const pendingRawHeightRef = useRef<number | null>(null);
  const stateTimerRef = useRef<number | null>(null);
  const pendingStateRef = useRef<unknown>(undefined);
  const hasPendingStateRef = useRef(false);

  // Serve sandboxed HTML through a same-origin blob: URL so native mobile WebView navigation
  // guards (which allow same-origin http(s) and local sub-frame blob: URLs, not about:srcdoc)
  // render the card while `sandbox="allow-scripts"` keeps the iframe in an opaque null origin.
  useEffect(() => {
    if (!useBlobUrl) {
      setBlobFrame(null);
      return;
    }
    const url = URL.createObjectURL(new Blob([srcDoc], { type: "text/html;charset=utf-8" }));
    setBlobFrame({ token, url });
    return () => {
      URL.revokeObjectURL(url);
    };
  }, [srcDoc, token, useBlobUrl]);

  useEffect(() => {
    setReady(false);
    overflowingRef.current = false;
    callbacksRef.current.onOverflowChange?.(false);
    const timer = window.setTimeout(() => {
      setReady(true);
    }, READY_FALLBACK_MS);
    return () => {
      window.clearTimeout(timer);
      if (stateTimerRef.current !== null) {
        window.clearTimeout(stateTimerRef.current);
        stateTimerRef.current = null;
      }
      pendingStateRef.current = undefined;
      hasPendingStateRef.current = false;
    };
  }, [token]);

  // Message channel: strict source + per-mount nonce verification and type allowlist.
  useEffect(() => {
    const applyMeasuredHeight = (rawHeight: number): void => {
      if (fillContainer) return;
      callbacksRef.current.onMeasuredHeight?.(rawHeight);
      const maxHeight = maxHeightProp ?? computeMaxFrameHeight();
      const clamped = clampHeight(rawHeight, maxHeight);
      const nextOverflowing = rawHeight > maxHeight + RESIZE_DEADBAND_PX;
      if (nextOverflowing !== overflowingRef.current) {
        overflowingRef.current = nextOverflowing;
        callbacksRef.current.onOverflowChange?.(nextOverflowing);
        const win = iframeRef.current?.contentWindow;
        if (win) {
          win.postMessage(
            {
              channel: HOST_CHANNEL,
              token,
              type: "overflow",
              scrollable: nextOverflowing,
            },
            "*",
          );
        }
      }
      if (Math.abs(clamped - heightRef.current) > RESIZE_DEADBAND_PX) {
        heightRef.current = clamped;
        setHeight(clamped);
      }
    };

    const scheduleHeight = (rawHeight: number): void => {
      pendingRawHeightRef.current = rawHeight;
      if (rafRef.current !== null) return;
      rafRef.current = window.requestAnimationFrame(() => {
        rafRef.current = null;
        const measured = pendingRawHeightRef.current;
        pendingRawHeightRef.current = null;
        if (measured !== null) applyMeasuredHeight(measured);
      });
    };

    const scheduleStateChange = (nextState: unknown): void => {
      if (!isStateWithinByteLimit(nextState, MAX_STATE_CHANGE_BYTES)) return;
      // Persist immediately to the shared draft store without triggering a React re-render so
      // inline <-> stage switches within the throttle window always mount with the latest state.
      callbacksRef.current.onStateChange?.(nextState, { notify: false });
      pendingStateRef.current = nextState;
      hasPendingStateRef.current = true;
      if (stateTimerRef.current !== null) return;
      stateTimerRef.current = window.setTimeout(() => {
        stateTimerRef.current = null;
        if (!hasPendingStateRef.current) return;
        const latest = pendingStateRef.current;
        pendingStateRef.current = undefined;
        hasPendingStateRef.current = false;
        callbacksRef.current.onStateChange?.(latest);
      }, STATE_CHANGE_THROTTLE_MS);
    };

    const onMessage = (event: MessageEvent): void => {
      const win = iframeRef.current?.contentWindow;
      if (!win || event.source !== win) return;
      const msg: unknown = event.data;
      if (typeof msg !== "object" || msg === null || Array.isArray(msg)) return;
      const record = msg as Record<string, unknown>;
      if (record.channel !== FRAME_CHANNEL || record.token !== token) return;

      switch (record.type) {
        case "ready": {
          setReady(true);
          const latestTheme = readHostThemeSnapshot();
          const latestSignature = serializeThemeSignature(latestTheme);
          if (latestSignature !== lastThemeSignatureRef.current) {
            lastThemeSignatureRef.current = latestSignature;
            win.postMessage(
              {
                channel: HOST_CHANNEL,
                token,
                type: "theme",
                colorScheme: latestTheme.colorScheme,
                vars: latestTheme.vars,
              },
              "*",
            );
          }
          if (
            typeof record.height === "number" &&
            Number.isFinite(record.height) &&
            record.height > 0
          ) {
            scheduleHeight(record.height);
          }
          break;
        }
        case "resize": {
          if (
            typeof record.height === "number" &&
            Number.isFinite(record.height) &&
            record.height > 0
          ) {
            scheduleHeight(record.height);
          }
          break;
        }
        case "state": {
          if (!readonly) {
            scheduleStateChange(record.state);
          }
          break;
        }
        case "submit": {
          if (!readonly && interactionMode === "blocking") {
            callbacksRef.current.onSubmit?.({
              value: record.value,
              ...(typeof record.summary === "string" ? { summary: record.summary } : {}),
              ...(Object.prototype.hasOwnProperty.call(record, "state")
                ? { state: record.state }
                : {}),
            });
          }
          break;
        }
        case "dismiss": {
          if (!readonly && interactionMode === "blocking") {
            callbacksRef.current.onDismiss?.(
              typeof record.reason === "string" ? record.reason : undefined,
            );
          }
          break;
        }
        default:
          break;
      }
    };

    window.addEventListener("message", onMessage);
    return () => {
      window.removeEventListener("message", onMessage);
      if (rafRef.current !== null) {
        window.cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
    };
  }, [fillContainer, interactionMode, maxHeightProp, readonly, token]);

  // Live theme hot-sync via postMessage (never reloads the iframe).
  useEffect(() => {
    let themeRafId: number | null = null;
    lastThemeSignatureRef.current = initialThemeSignature;

    const pushTheme = (): void => {
      const win = iframeRef.current?.contentWindow;
      if (!win) return;
      const snapshot = readHostThemeSnapshot();
      const signature = serializeThemeSignature(snapshot);
      if (signature === lastThemeSignatureRef.current) return;
      lastThemeSignatureRef.current = signature;
      win.postMessage(
        {
          channel: HOST_CHANNEL,
          token,
          type: "theme",
          colorScheme: snapshot.colorScheme,
          vars: snapshot.vars,
        },
        "*",
      );
    };

    const scheduleThemePush = (): void => {
      if (themeRafId !== null) return;
      themeRafId = window.requestAnimationFrame(() => {
        themeRafId = null;
        pushTheme();
      });
    };

    const unsubBridge = subscribeUiCardThemeChange(scheduleThemePush);

    let observer: MutationObserver | null = null;
    if (typeof MutationObserver !== "undefined" && typeof document !== "undefined") {
      observer = new MutationObserver(scheduleThemePush);
      if (document.body) {
        observer.observe(document.body, {
          attributes: true,
          attributeFilter: ["data-ds-dark-theme", "style", "class"],
        });
      }
      if (document.documentElement) {
        observer.observe(document.documentElement, {
          attributes: true,
          attributeFilter: ["class", "style", "data-dsh-accent-color"],
        });
      }
    }

    return () => {
      unsubBridge();
      observer?.disconnect();
      if (themeRafId !== null) {
        window.cancelAnimationFrame(themeRafId);
        themeRafId = null;
      }
    };
  }, [initialThemeSignature, token]);

  const effectiveMaxHeight = maxHeightProp ?? computeMaxFrameHeight();
  const displayHeight =
    minHeight !== undefined
      ? clampHeight(Math.max(height, minHeight), effectiveMaxHeight)
      : Math.min(height, effectiveMaxHeight);

  const containerStyle: CSSProperties | undefined = fillContainer
    ? undefined
    : { height: `${String(displayHeight)}px` };

  const activeBlobUrl = useBlobUrl && blobFrame?.token === token ? blobFrame.url : undefined;

  return (
    <div
      className={clsx(css.root, fillContainer && css.fill, className)}
      style={containerStyle}
      data-sandbox-ready={ready ? "true" : "false"}
      data-sandbox-readonly={readonly ? "true" : undefined}
    >
      {useBlobUrl ? (
        activeBlobUrl !== undefined ? (
          <iframe
            key={activeBlobUrl}
            ref={iframeRef}
            className={css.iframe}
            title={title}
            src={activeBlobUrl}
            sandbox="allow-scripts"
            referrerPolicy="no-referrer"
          />
        ) : null
      ) : (
        <iframe
          key={token}
          ref={iframeRef}
          className={css.iframe}
          title={title}
          srcDoc={srcDoc}
          sandbox="allow-scripts"
          referrerPolicy="no-referrer"
        />
      )}
    </div>
  );
}
