import { CODEXHOST_GITHUB_REPOSITORY_URL, type GitHubStarClient } from "./github-star-control.js";
import {
  DEFAULT_RENDERER_SETTINGS_MESSAGES,
  type RendererSettingsMessages,
} from "./localization.js";

export const GITHUB_STAR_SIDEBAR_HOST_ATTRIBUTE = "data-codexhost-github-star-sidebar";

const REPOSITORY_SLUG = "BytePioneer-AI/codex-host";
const SIDEBAR_SCROLL_SELECTOR = "[data-app-action-sidebar-scroll]";
const ACTIVE_PAGE_SELECTOR = '[data-app-shell-active-page="true"]';
const INACTIVE_PAGE_SELECTOR =
  '[data-app-shell-active-page="false"], [hidden], [inert], [aria-hidden="true"]';
const MIN_SIDEBAR_WIDTH_PX = 160;
const REQUEST_TIMEOUT_MS = 12_000;
const RECHECK_INTERVAL_MS = 120_000;
const VISIBILITY_RECHECK_MIN_GAP_MS = 30_000;
const THANKS_DISPLAY_MS = 2_500;
const EXIT_TRANSITION_MS = 220;
const SVG_NS = "http://www.w3.org/2000/svg";

const BURST_PARTICLES = Array.from({ length: 10 }, (_, index) => ({
  angle: `${String(index * 36 + (index % 2 ? 10 : -6))}deg`,
  radius: `${String(index % 2 ? 15 : 21)}px`,
  size: `${String(index % 3 === 0 ? 7 : index % 3 === 1 ? 4 : 5)}px`,
  star: index % 3 === 0,
  amber: index % 2 === 1,
  delay: `${String((index % 4) * 18)}ms`,
}));

const CARD_STYLES = `
:host {
  display: block;
  position: sticky;
  bottom: 8px;
  z-index: 8;
  flex: 0 0 auto;
  margin-top: auto;
  width: 100%;
  padding: 10px 10px 4px;
  box-sizing: border-box;
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Noto Sans SC", sans-serif;
  --ch-bg: rgb(255, 255, 255);
  --ch-btn-bg: rgb(255, 255, 255);
  --ch-btn-hover: rgba(26, 28, 31, 0.05);
  --ch-border: rgba(0, 0, 0, 0.1);
  --ch-border-hover: rgba(0, 0, 0, 0.16);
  --ch-text: rgba(26, 28, 31, 0.85);
  --ch-muted: rgba(26, 28, 31, 0.65);
  --ch-subtle: rgba(26, 28, 31, 0.495);
  --ch-star: #e69500;
  --ch-shadow: 0 1px 2px rgba(26, 28, 31, 0.06);
}
:host([data-theme="dark"]) {
  --ch-bg: rgb(35, 35, 36);
  --ch-btn-bg: rgb(21, 21, 23);
  --ch-btn-hover: rgba(255, 255, 255, 0.08);
  --ch-border: rgba(255, 255, 255, 0.12);
  --ch-border-hover: rgba(255, 255, 255, 0.16);
  --ch-text: rgba(255, 255, 255, 0.85);
  --ch-muted: rgba(255, 255, 255, 0.65);
  --ch-subtle: rgba(255, 255, 255, 0.498);
  --ch-star: #fbbf24;
  --ch-shadow: 0 1px 2px rgba(255, 255, 255, 0.06);
}
*, *::before, *::after { box-sizing: border-box; }
.card {
  position: relative;
  width: 100%;
  margin: 4px 0 8px;
  border-radius: 12px;
  background: var(--ch-bg);
  border: 1px solid var(--ch-border);
  box-shadow: var(--ch-shadow);
  isolation: isolate;
  animation: card-enter 260ms cubic-bezier(0.22, 1, 0.36, 1);
  transition: opacity 200ms ease, transform 200ms ease, border-color 160ms ease;
}
.card:hover { border-color: var(--ch-border-hover); }
.card[data-leaving="true"] {
  opacity: 0;
  transform: translateY(4px);
  pointer-events: none;
}
@keyframes card-enter {
  from { opacity: 0; transform: translateY(5px); }
  to { opacity: 1; transform: translateY(0); }
}
.glow {
  position: absolute;
  inset: 0;
  border-radius: inherit;
  overflow: hidden;
  pointer-events: none;
  z-index: 0;
}
.glow::after {
  content: "";
  position: absolute;
  left: -14%;
  right: -14%;
  bottom: -26px;
  height: 70px;
  background: radial-gradient(
    65% 100% at 50% 100%,
    rgba(245, 158, 11, 0.48),
    rgba(249, 115, 22, 0.24) 48%,
    transparent 78%
  );
  filter: blur(10px);
  opacity: 0.16;
  transition: opacity 280ms ease;
}
.card:hover .glow::after,
.card[data-busy="true"] .glow::after { opacity: 0.36; }
.card[data-starred="true"] .glow::after { opacity: 0.52; }
.inner {
  position: relative;
  z-index: 1;
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 9px 10px 10px;
}
.header {
  display: flex;
  align-items: center;
  min-width: 0;
}
.repo {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  font-size: 11.5px;
  font-weight: 500;
  color: var(--ch-muted);
}
.repo-name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.copy {
  margin: 0;
  font-size: 12.5px;
  font-weight: 500;
  line-height: 1.45;
  color: var(--ch-text);
  text-wrap: pretty;
}
.star-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  width: 100%;
  height: 30px;
  padding: 0 10px;
  border-radius: 8px;
  border: 1px solid var(--ch-border);
  background: var(--ch-btn-bg);
  color: var(--ch-text);
  font-family: inherit;
  font-size: 12.5px;
  font-weight: 500;
  cursor: pointer;
  transition: background-color 140ms ease, border-color 140ms ease, color 140ms ease, transform 100ms ease;
}
.star-btn:hover:not(:disabled) {
  background: var(--ch-btn-hover);
  border-color: var(--ch-border-hover);
}
.star-btn:active:not(:disabled) { transform: scale(0.98); }
.star-btn:focus-visible,
.close-btn:focus-visible {
  outline: 2px solid #3b82f6;
  outline-offset: 2px;
}
.star-btn[data-starred="true"] {
  color: var(--ch-muted);
  cursor: default;
}
.star-btn:disabled { opacity: 1; }
.star-anchor {
  position: relative;
  display: inline-grid;
  place-items: center;
  width: 14px;
  height: 14px;
  flex: none;
}
.star-glyph {
  display: inline-grid;
  place-items: center;
  color: var(--ch-star);
}
.star-glyph[data-celebrate="true"] {
  animation: star-pop 540ms cubic-bezier(0.22, 1, 0.36, 1);
}
@keyframes star-pop {
  0% { transform: scale(0.6); }
  38% { transform: scale(1.4); }
  70% { transform: scale(0.92); }
  100% { transform: scale(1); }
}
.spinner {
  width: 13px;
  height: 13px;
  border-radius: 50%;
  border: 1.6px solid rgba(245, 158, 11, 0.28);
  border-top-color: #f59e0b;
  animation: star-spin 680ms linear infinite;
}
@keyframes star-spin { to { transform: rotate(360deg); } }
.burst {
  position: absolute;
  top: 50%;
  left: 50%;
  width: 0;
  height: 0;
  pointer-events: none;
}
.burst i {
  position: absolute;
  top: 0;
  left: 0;
  width: var(--s);
  height: var(--s);
  margin: calc(var(--s) / -2);
  border-radius: 50%;
  background: #f97316;
  opacity: 0;
  animation: star-fly 680ms cubic-bezier(0.2, 0.7, 0.3, 1) var(--d) forwards;
}
.burst i[data-amber="true"] { background: #f59e0b; }
.burst i[data-star="true"] {
  border-radius: 0;
  clip-path: polygon(50% 0%, 61% 35%, 98% 35%, 68% 57%, 79% 91%, 50% 70%, 21% 91%, 32% 57%, 2% 35%, 39% 35%);
}
.ring {
  position: absolute;
  top: 0;
  left: 0;
  width: 22px;
  height: 22px;
  margin: -11px;
  border-radius: 50%;
  box-shadow: 0 0 0 1.5px #f59e0b;
  opacity: 0;
  animation: star-ring 600ms cubic-bezier(0.2, 0.7, 0.3, 1) forwards;
}
@keyframes star-fly {
  0% { opacity: 1; transform: rotate(var(--a)) translateY(-4px) scale(0.5); }
  65% { opacity: 1; }
  100% { opacity: 0; transform: rotate(var(--a)) translateY(calc(-1 * var(--r))) scale(1); }
}
@keyframes star-ring {
  0% { opacity: 0.65; transform: scale(0.3); }
  100% { opacity: 0; transform: scale(2.1); }
}
.ext-arrow {
  margin-left: -2px;
  color: var(--ch-subtle);
}
.close-btn {
  position: absolute;
  top: -7px;
  right: -7px;
  z-index: 2;
  display: grid;
  place-items: center;
  width: 20px;
  height: 20px;
  padding: 0;
  border-radius: 999px;
  border: 1px solid var(--ch-border);
  background: var(--ch-bg);
  color: var(--ch-subtle);
  cursor: pointer;
  opacity: 0.56;
  transition: opacity 140ms ease, color 140ms ease, background-color 140ms ease;
}
.card:hover .close-btn,
.card:focus-within .close-btn,
.close-btn:hover,
.close-btn:focus-visible {
  opacity: 1;
}
.close-btn:hover {
  color: var(--ch-text);
  background: var(--ch-btn-hover);
}
@media (prefers-reduced-motion: reduce) {
  .card, .star-glyph[data-celebrate="true"] { animation: none; }
  .burst { display: none; }
}
`;

export interface RendererGitHubStarSidebarCardControl {
  refresh(): boolean;
  setMessages(messages: RendererSettingsMessages): void;
  dispose(): void;
}

export interface RendererGitHubStarSidebarCardOptions {
  ownerWindow?: Window;
  getClient(): GitHubStarClient | null;
  messages?: RendererSettingsMessages;
  now?: () => number;
}

type CardPhase = "idle" | "starring" | "starred";

function createSvg(
  doc: Document,
  width: number,
  height: number,
  viewBox: string,
  paths: readonly {
    readonly d: string;
    readonly fill?: string;
    readonly stroke?: string;
    readonly strokeWidth?: string;
  }[],
): SVGSVGElement {
  const svg = doc.createElementNS(SVG_NS, "svg");
  svg.setAttribute("width", String(width));
  svg.setAttribute("height", String(height));
  svg.setAttribute("viewBox", viewBox);
  svg.setAttribute("aria-hidden", "true");
  for (const spec of paths) {
    const path = doc.createElementNS(SVG_NS, "path");
    path.setAttribute("d", spec.d);
    if (spec.fill !== undefined) path.setAttribute("fill", spec.fill);
    if (spec.stroke !== undefined) {
      path.setAttribute("stroke", spec.stroke);
      path.setAttribute("stroke-linecap", "round");
      path.setAttribute("stroke-linejoin", "round");
    }
    if (spec.strokeWidth !== undefined) path.setAttribute("stroke-width", spec.strokeWidth);
    svg.append(path);
  }
  return svg;
}

function isVisibleSidebarElement(element: Element): boolean {
  const bounds = element.getBoundingClientRect();
  return bounds.width >= MIN_SIDEBAR_WIDTH_PX && bounds.height > 0;
}

function findVisibleSidebarScroll(doc: Document | undefined): HTMLElement | null {
  if (!doc || typeof doc.querySelectorAll !== "function") return null;
  let fallback: HTMLElement | null = null;
  for (const element of doc.querySelectorAll<HTMLElement>(SIDEBAR_SCROLL_SELECTOR)) {
    if (!isVisibleSidebarElement(element)) continue;
    if (element.closest(INACTIVE_PAGE_SELECTOR)) continue;
    if (element.closest(ACTIVE_PAGE_SELECTOR)) return element;
    fallback ??= element;
  }
  return fallback;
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

function withTimeout<T>(win: Window, promise: Promise<T>, timeoutMs: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = win.setTimeout(
      () => reject(new Error("GitHub Star request timed out")),
      timeoutMs,
    );
    void promise.then(
      (value) => {
        win.clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        win.clearTimeout(timer);
        reject(error);
      },
    );
  });
}

export function installRendererGitHubStarSidebarCard(
  options: RendererGitHubStarSidebarCardOptions,
): RendererGitHubStarSidebarCardControl {
  const win = options.ownerWindow ?? window;
  const doc = win.document;
  const now = options.now ?? Date.now;
  let messages = options.messages ?? DEFAULT_RENDERER_SETTINGS_MESSAGES;

  const hasDom = Boolean(
    doc &&
    typeof doc.querySelectorAll === "function" &&
    typeof doc.createElement === "function" &&
    typeof doc.createElementNS === "function",
  );

  let disposed = false;
  let stopped = false;
  let inFlight = false;
  let visible = false;
  let leaving = false;
  let ghAvailable = false;
  let phase: CardPhase = "idle";
  let celebrate = false;
  let shownReported = false;
  let lastCheckAt = 0;

  let host: HTMLDivElement | null = null;
  let shadow: ShadowRoot | null = null;
  const timers: number[] = [];
  let intervalId: number | null = null;
  let themeObserver: MutationObserver | null = null;
  let mediaQuery: MediaQueryList | null = null;

  const isForeground = (): boolean => doc?.visibilityState !== "hidden";

  const clearTimers = (): void => {
    for (const timer of timers) win.clearTimeout(timer);
    timers.length = 0;
  };

  const syncHostTheme = (): void => {
    if (!host) return;
    host.setAttribute("data-theme", readColorScheme(doc, win));
  };

  const unmountHost = (): void => {
    host?.remove();
    host = null;
    shadow = null;
  };

  const sendAction = (action: "shown" | "dismiss" | "opened" | "starred"): void => {
    const client = options.getClient();
    if (!client?.sendGitHubStarPromptAction) return;
    void withTimeout(win, client.sendGitHubStarPromptAction({ action }), REQUEST_TIMEOUT_MS).catch(
      () => undefined,
    );
  };

  const scheduleHide = (delayMs: number): void => {
    const startExit = win.setTimeout(() => {
      if (disposed) return;
      leaving = true;
      renderCard();
      const finish = win.setTimeout(() => {
        if (disposed) return;
        visible = false;
        leaving = false;
        unmountHost();
      }, EXIT_TRANSITION_MS);
      timers.push(finish);
    }, delayMs);
    timers.push(startExit);
  };

  const openRepositoryInBrowser = (): void => {
    stopped = true;
    win.open?.(CODEXHOST_GITHUB_REPOSITORY_URL, "_blank", "noopener,noreferrer");
    scheduleHide(0);
    sendAction("opened");
  };

  const handleDismiss = (): void => {
    if (phase === "starring") return;
    stopped = true;
    scheduleHide(0);
    sendAction("dismiss");
  };

  const handleStar = (): void => {
    if (phase !== "idle") return;
    const client = options.getClient();
    if (!ghAvailable || !client?.starGitHubRepository) {
      openRepositoryInBrowser();
      return;
    }
    phase = "starring";
    celebrate = false;
    renderCard();
    void withTimeout(win, client.starGitHubRepository(), REQUEST_TIMEOUT_MS)
      .then((result) => {
        if (disposed) return;
        if (result.ghAvailable && result.starred) {
          phase = "starred";
          celebrate = true;
          stopped = true;
          renderCard();
          sendAction("starred");
          scheduleHide(THANKS_DISPLAY_MS);
          return;
        }
        ghAvailable = false;
        phase = "idle";
        renderCard();
        openRepositoryInBrowser();
      })
      .catch(() => {
        if (disposed) return;
        ghAvailable = false;
        phase = "idle";
        renderCard();
        openRepositoryInBrowser();
      });
  };

  const renderCard = (): void => {
    if (!shadow || !doc) return;
    shadow.replaceChildren();

    const style = doc.createElement("style");
    style.textContent = CARD_STYLES;
    shadow.append(style);

    const done = phase === "starred";
    const busy = phase === "starring";

    const card = doc.createElement("div");
    card.className = "card";
    card.setAttribute("role", "group");
    card.setAttribute("aria-label", messages.githubStarCardLabel);
    if (done) card.setAttribute("data-starred", "true");
    if (busy) card.setAttribute("data-busy", "true");
    if (leaving) card.setAttribute("data-leaving", "true");

    const glow = doc.createElement("div");
    glow.className = "glow";
    glow.setAttribute("aria-hidden", "true");

    const inner = doc.createElement("div");
    inner.className = "inner";

    const header = doc.createElement("div");
    header.className = "header";
    const repo = doc.createElement("span");
    repo.className = "repo";
    repo.append(
      createSvg(doc, 13, 13, "0 0 24 24", [
        {
          d: "M12 2C6.48 2 2 6.58 2 12.26c0 4.53 2.87 8.37 6.84 9.73.5.09.68-.22.68-.49 0-.24-.01-.87-.01-1.71-2.78.62-3.37-1.37-3.37-1.37-.45-1.18-1.11-1.49-1.11-1.49-.91-.64.07-.63.07-.63 1 .07 1.53 1.06 1.53 1.06.89 1.57 2.34 1.12 2.91.85.09-.66.35-1.12.63-1.38-2.22-.26-4.56-1.14-4.56-5.08 0-1.12.39-2.04 1.03-2.76-.1-.26-.45-1.31.1-2.73 0 0 .84-.28 2.75 1.05a9.35 9.35 0 0 1 5 0c1.91-1.33 2.75-1.05 2.75-1.05.55 1.42.2 2.47.1 2.73.64.72 1.03 1.64 1.03 2.76 0 3.95-2.34 4.82-4.57 5.07.36.32.68.94.68 1.9 0 1.37-.01 2.48-.01 2.82 0 .27.18.59.69.49A10.26 10.26 0 0 0 22 12.26C22 6.58 17.52 2 12 2z",
          fill: "currentColor",
        },
      ]),
    );
    const repoName = doc.createElement("span");
    repoName.className = "repo-name";
    repoName.textContent = REPOSITORY_SLUG;
    repo.append(repoName);
    header.append(repo);

    const copy = doc.createElement("p");
    copy.className = "copy";
    copy.textContent = done ? messages.githubStarCardThanks : messages.githubStarCardBody;

    const starButton = doc.createElement("button");
    starButton.type = "button";
    starButton.className = "star-btn";
    starButton.disabled = busy || done;
    starButton.title = ghAvailable
      ? messages.githubStarWithGhTooltip
      : messages.githubStarInBrowserTooltip;
    if (busy) starButton.setAttribute("aria-busy", "true");
    if (done) starButton.setAttribute("data-starred", "true");
    starButton.addEventListener("click", handleStar);

    const anchor = doc.createElement("span");
    anchor.className = "star-anchor";
    anchor.setAttribute("aria-hidden", "true");

    if (busy) {
      const spinner = doc.createElement("span");
      spinner.className = "spinner";
      anchor.append(spinner);
    } else {
      const glyph = doc.createElement("span");
      glyph.className = "star-glyph";
      if (celebrate) glyph.setAttribute("data-celebrate", "true");
      glyph.append(
        createSvg(doc, 14, 14, "0 0 24 24", [
          {
            d: "M12 2.6l2.9 5.88 6.49.94-4.7 4.58 1.11 6.46L12 17.4l-5.8 3.06 1.11-6.46-4.7-4.58 6.49-.94L12 2.6z",
            fill: done ? "currentColor" : "none",
            stroke: "currentColor",
            strokeWidth: "2",
          },
        ]),
      );
      anchor.append(glyph);

      if (celebrate) {
        const burst = doc.createElement("span");
        burst.className = "burst";
        const ring = doc.createElement("span");
        ring.className = "ring";
        burst.append(ring);
        for (const p of BURST_PARTICLES) {
          const piece = doc.createElement("i");
          if (p.star) piece.setAttribute("data-star", "true");
          if (p.amber) piece.setAttribute("data-amber", "true");
          piece.style.setProperty("--a", p.angle);
          piece.style.setProperty("--r", p.radius);
          piece.style.setProperty("--s", p.size);
          piece.style.setProperty("--d", p.delay);
          burst.append(piece);
        }
        anchor.append(burst);
      }
    }

    const label = doc.createElement("span");
    label.textContent = busy
      ? messages.githubStarring
      : done
        ? messages.githubStarred
        : messages.githubStar;
    starButton.append(anchor, label);

    if (!ghAvailable && phase === "idle") {
      const arrow = createSvg(doc, 11, 11, "0 0 16 16", [
        { d: "M5 11 11 5", fill: "none", stroke: "currentColor", strokeWidth: "1.8" },
        { d: "M6 5h5v5", fill: "none", stroke: "currentColor", strokeWidth: "1.8" },
      ]);
      arrow.setAttribute("class", "ext-arrow");
      starButton.append(arrow);
    }

    inner.append(header, copy, starButton);
    card.append(glow, inner);

    if (!done) {
      const closeButton = doc.createElement("button");
      closeButton.type = "button";
      closeButton.className = "close-btn";
      closeButton.setAttribute("aria-label", messages.githubStarCardClose);
      closeButton.title = messages.githubStarCardClose;
      closeButton.append(
        createSvg(doc, 11, 11, "0 0 16 16", [
          { d: "M4 4l8 8M12 4l-8 8", fill: "none", stroke: "currentColor", strokeWidth: "1.8" },
        ]),
      );
      closeButton.addEventListener("click", handleDismiss);
      card.append(closeButton);
    }

    shadow.append(card);
  };

  const ensureMounted = (): boolean => {
    if (disposed || !hasDom || !visible) {
      unmountHost();
      return false;
    }
    const scroll = findVisibleSidebarScroll(doc);
    if (!scroll) {
      unmountHost();
      return false;
    }
    if (!host) {
      for (const stale of doc.querySelectorAll(`[${GITHUB_STAR_SIDEBAR_HOST_ATTRIBUTE}]`)) {
        stale.remove();
      }
      host = doc.createElement("div");
      host.setAttribute(GITHUB_STAR_SIDEBAR_HOST_ATTRIBUTE, "true");
      shadow = host.attachShadow({ mode: "open" });
      syncHostTheme();
      renderCard();
    }
    if (host.parentElement !== scroll || host.nextSibling !== null) {
      scroll.append(host);
    }
    if (isForeground() && !shownReported) {
      shownReported = true;
      sendAction("shown");
    }
    return true;
  };

  const checkPrompt = (minGapMs: number): void => {
    if (disposed || !hasDom || stopped || inFlight || !isForeground()) return;
    const client = options.getClient();
    if (!client?.getGitHubStarPrompt) return;
    if (!findVisibleSidebarScroll(doc)) return;
    const currentMs = now();
    if (minGapMs > 0 && lastCheckAt > 0 && currentMs - lastCheckAt < minGapMs) return;
    lastCheckAt = currentMs;
    inFlight = true;
    void withTimeout(win, client.getGitHubStarPrompt(), REQUEST_TIMEOUT_MS)
      .then((state) => {
        if (disposed) return;
        ghAvailable = state.ghAvailable;
        if (state.starred) {
          stopped = true;
          visible = false;
          unmountHost();
          return;
        }
        if (state.showCard) {
          stopped = true;
          visible = true;
          ensureMounted();
        }
      })
      .catch(() => {
        // Stay silent when offline or when an older Host does not expose the prompt RPC.
      })
      .finally(() => {
        inFlight = false;
      });
  };

  const onVisibilityChange = (): void => {
    if (!isForeground()) return;
    if (visible) {
      ensureMounted();
    } else {
      checkPrompt(VISIBILITY_RECHECK_MIN_GAP_MS);
    }
  };

  if (hasDom) {
    if (typeof doc.addEventListener === "function") {
      doc.addEventListener("visibilitychange", onVisibilityChange);
    }
    if (typeof win.setInterval === "function") {
      intervalId = win.setInterval(() => {
        if (isForeground()) {
          checkPrompt(RECHECK_INTERVAL_MS);
        }
      }, RECHECK_INTERVAL_MS);
    }
    if (typeof MutationObserver === "function" && doc.documentElement) {
      themeObserver = new MutationObserver(syncHostTheme);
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
    mediaQuery = win.matchMedia?.("(prefers-color-scheme: dark)") ?? null;
    mediaQuery?.addEventListener?.("change", syncHostTheme);
    checkPrompt(0);
  }

  return {
    refresh(): boolean {
      if (disposed || !hasDom) return false;
      if (visible) return ensureMounted();
      checkPrompt(VISIBILITY_RECHECK_MIN_GAP_MS);
      return false;
    },
    setMessages(next: RendererSettingsMessages): void {
      messages = next;
      if (host && shadow) renderCard();
    },
    dispose(): void {
      if (disposed) return;
      disposed = true;
      clearTimers();
      if (intervalId !== null && typeof win.clearInterval === "function") {
        win.clearInterval(intervalId);
        intervalId = null;
      }
      if (typeof doc?.removeEventListener === "function") {
        doc.removeEventListener("visibilitychange", onVisibilityChange);
      }
      themeObserver?.disconnect();
      themeObserver = null;
      mediaQuery?.removeEventListener?.("change", syncHostTheme);
      mediaQuery = null;
      unmountHost();
    },
  };
}
