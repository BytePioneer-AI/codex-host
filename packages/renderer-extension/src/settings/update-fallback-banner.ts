import { createRendererSettingsBrandGlyph } from "./icons.js";
import {
  DEFAULT_RENDERER_SETTINGS_MESSAGES,
  type RendererSettingsMessages,
} from "./localization.js";

export const UPDATE_FALLBACK_BANNER_ATTRIBUTE = "data-codexhost-update-fallback-banner";

const SVG_NS = "http://www.w3.org/2000/svg";

const BANNER_STYLES = `
:host {
  position: fixed;
  right: 16px;
  bottom: 16px;
  z-index: 2147482800;
  display: block;
  max-width: min(360px, calc(100vw - 32px));
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Noto Sans SC", sans-serif;
  --ch-bg: rgb(255, 255, 255);
  --ch-border: rgba(0, 0, 0, 0.11);
  --ch-border-hover: rgba(0, 0, 0, 0.18);
  --ch-hover: rgba(26, 28, 31, 0.05);
  --ch-text: rgba(26, 28, 31, 0.9);
  --ch-muted: rgba(26, 28, 31, 0.6);
  --ch-accent: #2563eb;
  --ch-dot: #3b82f6;
  --ch-shadow: 0 8px 24px rgba(15, 23, 42, 0.12), 0 1px 2px rgba(15, 23, 42, 0.06);
}
:host([data-theme="dark"]) {
  --ch-bg: rgb(35, 37, 41);
  --ch-border: rgba(255, 255, 255, 0.13);
  --ch-border-hover: rgba(255, 255, 255, 0.22);
  --ch-hover: rgba(255, 255, 255, 0.08);
  --ch-text: rgba(255, 255, 255, 0.92);
  --ch-muted: rgba(255, 255, 255, 0.62);
  --ch-accent: #60a5fa;
  --ch-dot: #3b82f6;
  --ch-shadow: 0 10px 28px rgba(0, 0, 0, 0.42), 0 1px 2px rgba(0, 0, 0, 0.24);
}
*, *::before, *::after {
  box-sizing: border-box;
}
.bar {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  max-width: 100%;
  padding: 4px 5px 4px 6px;
  border-radius: 12px;
  border: 1px solid var(--ch-border);
  background: var(--ch-bg);
  color: var(--ch-text);
  box-shadow: var(--ch-shadow);
  animation: ch-banner-enter 180ms cubic-bezier(0.22, 1, 0.36, 1);
  transition: border-color 140ms ease;
}
.bar:hover {
  border-color: var(--ch-border-hover);
}
@keyframes ch-banner-enter {
  from {
    opacity: 0;
    transform: translateY(6px);
  }
  to {
    opacity: 1;
    transform: translateY(0);
  }
}
.open-btn {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
  padding: 5px 8px;
  border: 0;
  border-radius: 8px;
  background: transparent;
  color: inherit;
  font-family: inherit;
  font-size: 12.5px;
  font-weight: 500;
  line-height: 1.35;
  text-align: left;
  cursor: pointer;
  transition: background-color 140ms ease;
}
.open-btn:hover {
  background: var(--ch-hover);
}
.open-btn:focus-visible,
.close-btn:focus-visible {
  outline: 2px solid var(--ch-dot);
  outline-offset: 2px;
}
.mark-wrap {
  position: relative;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 18px;
  height: 18px;
  flex: none;
  color: var(--ch-text);
}
.dot {
  position: absolute;
  top: -1px;
  right: -2px;
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: var(--ch-dot);
  box-shadow: 0 0 0 1.5px var(--ch-bg);
}
.label {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.cta {
  flex: none;
  color: var(--ch-accent);
  font-size: 12px;
  font-weight: 600;
}
.close-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 26px;
  height: 26px;
  flex: none;
  padding: 0;
  border: 0;
  border-radius: 7px;
  background: transparent;
  color: var(--ch-muted);
  cursor: pointer;
  transition: background-color 140ms ease, color 140ms ease;
}
.close-btn:hover {
  background: var(--ch-hover);
  color: var(--ch-text);
}
@media (prefers-reduced-motion: reduce) {
  .bar {
    animation: none;
  }
}
`;

export interface UpdateFallbackBannerView {
  readonly messages: RendererSettingsMessages;
  readonly updateReadyVersion: string | null;
  readonly latestVersion: string | null;
}

export interface UpdateFallbackBannerControl {
  readonly visible: boolean;
  show(view: UpdateFallbackBannerView): void;
  hide(): void;
  dispose(): void;
}

function readColorScheme(doc: Document | undefined, win: Window): "light" | "dark" {
  const root = doc?.documentElement;
  const body = doc?.body;
  const themeAttr =
    root?.getAttribute?.("data-theme") ??
    root?.getAttribute?.("data-color-scheme") ??
    body?.getAttribute?.("data-theme") ??
    body?.getAttribute?.("data-color-scheme");
  if (themeAttr === "dark" || themeAttr === "light") return themeAttr;
  if (root?.classList?.contains("dark") || body?.classList?.contains("dark")) return "dark";
  if (root?.classList?.contains("light") || body?.classList?.contains("light")) return "light";
  return win.matchMedia?.("(prefers-color-scheme: dark)")?.matches ? "dark" : "light";
}

function createCloseSvg(doc: Document): SVGSVGElement {
  const svg = doc.createElementNS(SVG_NS, "svg");
  svg.setAttribute("width", "13");
  svg.setAttribute("height", "13");
  svg.setAttribute("viewBox", "0 0 16 16");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("focusable", "false");
  const path = doc.createElementNS(SVG_NS, "path");
  path.setAttribute("d", "M4 4l8 8M12 4l-8 8");
  path.setAttribute("fill", "none");
  path.setAttribute("stroke", "currentColor");
  path.setAttribute("stroke-width", "1.75");
  path.setAttribute("stroke-linecap", "round");
  svg.append(path);
  return svg;
}

function resolveBannerCopy(view: UpdateFallbackBannerView): {
  readonly regionLabel: string;
  readonly headline: string;
  readonly cta: string;
  readonly dismiss: string;
} {
  const fallback = DEFAULT_RENDERER_SETTINGS_MESSAGES;
  const messages = view.messages;
  const regionLabel =
    messages?.updateFallbackBannerLabel ??
    fallback?.updateFallbackBannerLabel ??
    "CodexHost update available";
  const readyTemplate =
    messages?.updateReadyTooltip ??
    fallback?.updateReadyTooltip ??
    "Restart to update to v{version}";
  const versionTemplate =
    messages?.updateFallbackVersionAvailable ??
    fallback?.updateFallbackVersionAvailable ??
    "CodexHost v{version} is available";
  const genericTitle =
    messages?.updateFallbackTitle ?? fallback?.updateFallbackTitle ?? "CodexHost update available";
  const cta =
    messages?.updateFallbackOpenUpdates ?? fallback?.updateFallbackOpenUpdates ?? "Update";
  const dismiss =
    messages?.updateFallbackDismiss ?? fallback?.updateFallbackDismiss ?? "Dismiss update notice";

  const headline = view.updateReadyVersion
    ? readyTemplate.replace("{version}", view.updateReadyVersion)
    : view.latestVersion
      ? versionTemplate.replace("{version}", view.latestVersion)
      : genericTitle;

  return { regionLabel, headline, cta, dismiss };
}

export function createUpdateFallbackBanner(options: {
  ownerWindow: Window;
  onOpenUpdates(): void;
  onDismiss(): void;
}): UpdateFallbackBannerControl {
  const { ownerWindow, onOpenUpdates, onDismiss } = options;
  const doc = ownerWindow.document;
  const hasDom = Boolean(
    doc?.body &&
    typeof doc.createElement === "function" &&
    typeof doc.createElementNS === "function" &&
    typeof doc.body.append === "function",
  );

  let host: HTMLDivElement | null = null;
  let shadow: ShadowRoot | null = null;
  let themeObserver: MutationObserver | null = null;
  let mediaQuery: MediaQueryList | null = null;
  let disposed = false;

  const syncTheme = (): void => {
    if (!host) return;
    host.setAttribute("data-theme", readColorScheme(doc, ownerWindow));
  };

  const stopThemeSync = (): void => {
    themeObserver?.disconnect();
    themeObserver = null;
    mediaQuery?.removeEventListener?.("change", syncTheme);
    mediaQuery = null;
  };

  const startThemeSync = (): void => {
    if (themeObserver || !hasDom) return;
    const MutationObsCtor = (ownerWindow as Window & typeof globalThis).MutationObserver;
    if (MutationObsCtor && doc.documentElement) {
      themeObserver = new MutationObsCtor(syncTheme);
      themeObserver.observe(doc.documentElement, {
        attributes: true,
        attributeFilter: ["class", "data-theme", "data-color-scheme"],
      });
      if (doc.body) {
        themeObserver.observe(doc.body, {
          attributes: true,
          attributeFilter: ["class", "data-theme", "data-color-scheme"],
        });
      }
    }
    mediaQuery = ownerWindow.matchMedia?.("(prefers-color-scheme: dark)") ?? null;
    mediaQuery?.addEventListener?.("change", syncTheme);
  };

  const hide = (): void => {
    stopThemeSync();
    host?.remove();
    host = null;
    shadow = null;
  };

  const render = (view: UpdateFallbackBannerView): void => {
    if (!shadow || !doc) return;
    const copy = resolveBannerCopy(view);
    shadow.replaceChildren();

    const style = doc.createElement("style");
    style.textContent = BANNER_STYLES;

    const bar = doc.createElement("div");
    bar.className = "bar";
    bar.setAttribute("role", "status");
    bar.setAttribute("aria-label", copy.regionLabel);

    const openBtn = doc.createElement("button");
    openBtn.type = "button";
    openBtn.className = "open-btn";
    openBtn.setAttribute("data-codexhost-update-fallback-open", "true");
    openBtn.addEventListener("click", (event) => {
      event.stopPropagation();
      onOpenUpdates();
    });

    const markWrap = doc.createElement("span");
    markWrap.className = "mark-wrap";
    markWrap.setAttribute("aria-hidden", "true");
    markWrap.append(createRendererSettingsBrandGlyph(16, doc));
    const dot = doc.createElement("span");
    dot.className = "dot";
    markWrap.append(dot);

    const label = doc.createElement("span");
    label.className = "label";
    label.textContent = copy.headline;

    const cta = doc.createElement("span");
    cta.className = "cta";
    cta.textContent = copy.cta;

    openBtn.append(markWrap, label, cta);

    const closeBtn = doc.createElement("button");
    closeBtn.type = "button";
    closeBtn.className = "close-btn";
    closeBtn.setAttribute("data-codexhost-update-fallback-close", "true");
    closeBtn.setAttribute("aria-label", copy.dismiss);
    closeBtn.title = copy.dismiss;
    closeBtn.append(createCloseSvg(doc));
    closeBtn.addEventListener("click", (event) => {
      event.stopPropagation();
      onDismiss();
    });

    bar.append(openBtn, closeBtn);
    shadow.append(style, bar);
  };

  return {
    get visible() {
      return Boolean(host?.isConnected);
    },
    show(view) {
      if (disposed || !hasDom) return;
      if (!host) {
        for (const stale of doc.querySelectorAll(`[${UPDATE_FALLBACK_BANNER_ATTRIBUTE}]`)) {
          stale.remove();
        }
        host = doc.createElement("div");
        host.setAttribute(UPDATE_FALLBACK_BANNER_ATTRIBUTE, "true");
        shadow = host.attachShadow({ mode: "open" });
        syncTheme();
        startThemeSync();
        doc.body.append(host);
      } else if (!host.isConnected) {
        doc.body.append(host);
      }
      render(view);
    },
    hide,
    dispose() {
      if (disposed) return;
      disposed = true;
      hide();
    },
  };
}
