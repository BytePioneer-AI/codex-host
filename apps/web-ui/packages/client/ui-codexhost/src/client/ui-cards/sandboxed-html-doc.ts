import { UI_CARD_HTML_MAX_HEIGHT, UI_CARD_HTML_MIN_HEIGHT } from "@codexhost/shared-contracts";

export const BRIDGE_VERSION = 1;
export const HOST_CHANNEL = "codexhost-ui-host";
export const FRAME_CHANNEL = "codexhost-ui-frame";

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

interface HostThemeSnapshot {
  readonly colorScheme: "light" | "dark";
  readonly vars: Readonly<Record<string, string>>;
}

export function readHostThemeSnapshot(): HostThemeSnapshot {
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
  readonly viewportHeight?: number;
  readonly initialState: unknown;
  readonly readonly: boolean;
  readonly fillContainer: boolean;
  readonly initialTheme: HostThemeSnapshot;
}): string {
  const configJson = escapeInlineJson({
    token: options.token,
    viewportHeight: Number.isFinite(options.viewportHeight)
      ? Math.max(
          UI_CARD_HTML_MIN_HEIGHT,
          Math.min(UI_CARD_HTML_MAX_HEIGHT, options.viewportHeight!),
        )
      : 240,
    v: BRIDGE_VERSION,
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
      var msg = { v: cfg.v, channel: cfg.frameChannel, token: token, type: type };
      if (payload && typeof payload === "object") {
        for (var k in payload) {
          if (Object.prototype.hasOwnProperty.call(payload, k)) msg[k] = payload[k];
        }
      }
      window.parent.postMessage(msg, "*");
    } catch (_) {}
  }

  // Only parsed CSS declarations participate; scripts, text and the submitted HTML stay intact.
  function pinHeight(style) {
    if (!style) return;
    for (var i = 0; i < style.length; i++) {
      var name = style[i];
      if (!/^(?:(?:min-|max-)?(?:height|block-size)|--)/.test(name)) continue;
      var value = style.getPropertyValue(name);
      var pinned = value.replace(/(^|[^a-z0-9_.-])100[dsl]?vh(?![a-z0-9_-])/gi, function (_, prefix) {
        return prefix + cfg.viewportHeight + 'px';
      });
      if (pinned !== value) style.setProperty(name, pinned, style.getPropertyPriority(name));
    }
  }

  function pinRules(sheet) {
    var rules;
    try { rules = sheet.cssRules; } catch (_) { return; }
    if (!rules) return;
    for (var i = 0; i < rules.length; i++) {
      pinHeight(rules[i].style);
      pinRules(rules[i]);
    }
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
    if (event.source !== window.parent || msg.v !== cfg.v) return;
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

  function markAccess(event) {
    if (event.isTrusted) post("access");
  }
  window.addEventListener("pointerdown", markAccess, true);
  window.addEventListener("focus", markAccess);

  function boot() {
    if (cfg.fillContainer) {
      applyOverflow(true);
    } else {
      Array.from(document.styleSheets).forEach(pinRules);
      document.querySelectorAll('[style]').forEach(function (el) { pinHeight(el.style); });
    }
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
  readonly viewportHeight?: number;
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
    buildBridgeScript(options),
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
