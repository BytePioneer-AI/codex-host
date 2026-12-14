/**
 * Best-effort message locator & transient visual highlight after jumping to a
 * conversation from a message-body search result. Operates purely on the rendered
 * conversation DOM without coupling to internal chat view state.
 */
import { tokenizeQuery } from "./model.ts";

const LOCATE_TIMEOUT_MS = 4500;
const HIGHLIGHT_DURATION_MS = 2200;

let activeCancel: (() => void) | undefined;

function cleanSnippetAnchor(snippet: string): string {
  return snippet
    .replaceAll("…", " ")
    .replaceAll("...", " ")
    .replace(/\s+/gu, " ")
    .trim()
    .toLowerCase();
}

function findMatchingMessageElement(
  container: Element,
  query: string,
  snippet: string,
): HTMLElement | null {
  const tokens = tokenizeQuery(query);
  const snippetClean = cleanSnippetAnchor(snippet);
  const snippetProbe = snippetClean.length >= 8 ? snippetClean.slice(0, 48) : snippetClean;
  if (tokens.length === 0 && snippetProbe === "") return null;

  // Prefer conversation message blocks while skipping the composer/input area.
  const candidates = container.querySelectorAll<HTMLElement>(
    "[data-turn-process-answer], [data-turn-tail], article, section, p, li, pre",
  );
  let bestElement: HTMLElement | null = null;
  let bestScore = 0;

  for (const candidate of candidates) {
    if (
      candidate.closest("form, textarea, input, [contenteditable='true'], [data-turn-navigation]")
    ) {
      continue;
    }
    const text = (candidate.textContent ?? "").replace(/\s+/gu, " ").trim().toLowerCase();
    if (text === "" || text.length > 8000) continue;

    let score = 0;
    if (snippetProbe.length >= 6 && text.includes(snippetProbe)) {
      score += 120;
    }
    let matchedTokens = 0;
    for (const token of tokens) {
      if (text.includes(token)) matchedTokens += 1;
    }
    if (tokens.length > 0) {
      if (matchedTokens === 0 && score === 0) continue;
      score += matchedTokens * 30;
      if (matchedTokens === tokens.length) score += 40;
    }
    // Prefer more specific (shorter) block elements over giant wrappers.
    score -= Math.min(25, text.length / 240);

    if (score > bestScore) {
      bestScore = score;
      bestElement = candidate;
    }
  }
  return bestElement;
}

function applyTransientHighlight(element: HTMLElement): () => void {
  const reducedMotion =
    typeof window !== "undefined" &&
    window.matchMedia?.("(prefers-reduced-motion: reduce)").matches === true;

  element.scrollIntoView({
    behavior: reducedMotion ? "auto" : "smooth",
    block: "center",
  });

  const prevOutline = element.style.outline;
  const prevOutlineOffset = element.style.outlineOffset;
  const prevBorderRadius = element.style.borderRadius;
  const prevBackground = element.style.backgroundColor;
  const prevTransition = element.style.transition;

  element.style.transition = reducedMotion
    ? "none"
    : "background-color 240ms ease, outline-color 240ms ease";
  element.style.outline =
    "1.5px solid color-mix(in srgb, var(--dsw-alias-state-business-primary) 55%, transparent)";
  element.style.outlineOffset = "3px";
  if (!prevBorderRadius) element.style.borderRadius = "8px";
  element.style.backgroundColor =
    "color-mix(in srgb, var(--dsw-alias-state-business-primary) 12%, transparent)";

  const timer = window.setTimeout(() => {
    element.style.outline = prevOutline;
    element.style.outlineOffset = prevOutlineOffset;
    element.style.borderRadius = prevBorderRadius;
    element.style.backgroundColor = prevBackground;
    element.style.transition = prevTransition;
  }, HIGHLIGHT_DURATION_MS);

  return () => {
    window.clearTimeout(timer);
    element.style.outline = prevOutline;
    element.style.outlineOffset = prevOutlineOffset;
    element.style.borderRadius = prevBorderRadius;
    element.style.backgroundColor = prevBackground;
    element.style.transition = prevTransition;
  };
}

/**
 * Observe the target session's rendered conversation DOM and scroll/highlight
 * the first matching message block once history mounts.
 */
export function locateAndHighlightMessage(
  sessionId: string,
  query: string,
  snippet: string,
): () => void {
  activeCancel?.();
  activeCancel = undefined;

  if (typeof document === "undefined" || typeof window === "undefined") {
    return () => {};
  }

  let disposed = false;
  let cleanupHighlight: (() => void) | undefined;
  let observer: MutationObserver | undefined;
  let rafId: number | undefined;
  let timeoutId: number | undefined;

  const stopWaiting = (): void => {
    observer?.disconnect();
    observer = undefined;
    if (rafId !== undefined) {
      window.cancelAnimationFrame(rafId);
      rafId = undefined;
    }
    if (timeoutId !== undefined) {
      window.clearTimeout(timeoutId);
      timeoutId = undefined;
    }
  };

  const cancel = (): void => {
    if (disposed) return;
    disposed = true;
    stopWaiting();
    cleanupHighlight?.();
    cleanupHighlight = undefined;
    if (activeCancel === cancel) activeCancel = undefined;
  };
  activeCancel = cancel;

  const tryLocate = (): boolean => {
    if (disposed) return true;
    const selector = `[data-conversation-session="${CSS.escape(sessionId)}"]`;
    const container = document.querySelector(selector);
    if (container === null) return false;
    const match = findMatchingMessageElement(container, query, snippet);
    if (match === null) return false;
    stopWaiting();
    cleanupHighlight = applyTransientHighlight(match);
    return true;
  };

  const scheduleCheck = (): void => {
    if (disposed || rafId !== undefined) return;
    rafId = window.requestAnimationFrame(() => {
      rafId = undefined;
      tryLocate();
    });
  };

  // Let the session switch commit first before inspecting the DOM.
  scheduleCheck();

  observer = new MutationObserver(() => {
    scheduleCheck();
  });
  observer.observe(document.body, { childList: true, subtree: true });
  timeoutId = window.setTimeout(() => {
    stopWaiting();
  }, LOCATE_TIMEOUT_MS);

  return cancel;
}
