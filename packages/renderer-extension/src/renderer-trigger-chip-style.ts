/**
 * Shared, host-independent "chip" chrome for the small trailing-cluster
 * trigger buttons we own (Model, Permission mode, Credits, Usage).
 *
 * These used to borrow Codex's own generated Composer button class names
 * (copied at runtime from a native button, or a hardcoded snapshot of them
 * as a fallback) so they would visually blend in. Codex's private class
 * names — and the design tokens they resolve to — are not a stable contract
 * and can be renamed or removed between Desktop releases, which silently
 * strips all chrome (background, padding, hover/disabled states) from these
 * controls. Defining our own tiny stylesheet instead keeps their look
 * stable across host updates: the base chip class supplies the pseudo-class
 * behavior (`:hover`, `:disabled`, `[data-state="open"]`) that inline styles
 * cannot express, while each control still sets its own inline
 * height/padding/font-size to size itself.
 *
 * Squeeze adaptation: external Harnesses inject more footer chips than native
 * Codex. When the sidebar opens or the window narrows, those chips must share
 * the remaining row (`flex-shrink`) and ellipsis instead of overlapping. The
 * root is a shrinkable flex item with a max width; the trigger fills that
 * root so label truncation can take effect.
 */
const STYLE_ATTRIBUTE = "data-codexhost-trigger-chip-style";
export const TRIGGER_CHIP_CLASS = "codexhost-trigger-chip";
export const TRIGGER_CHIP_ROOT_CLASS = "codexhost-trigger-chip-root";
export const FIT_WRAPPER_MODE_ATTRIBUTE = "data-codexhost-fit-wrapper";
export const FIT_WRAPPER_SIZER_ATTRIBUTE = "data-codexhost-fit-wrapper-sizer";
const COMPACT_COMPOSER_ATTRIBUTE = "data-codexhost-compact-composer";
const COMPACT_COMPOSER_WIDTH = 420;
const COMPACT_PERMISSION_COMPOSER_ATTRIBUTE = "data-codexhost-compact-permission-composer";
const COMPACT_PERMISSION_COMPOSER_WIDTH = 600;

/** Floor so a squeezed chip remains clickable. */
export const TRIGGER_CHIP_SQUEEZE_MIN_WIDTH = "48px";

export function rendererModelTriggerMaxWidth(): string {
  return "min(280px, 36vw)";
}

export function rendererPermissionModeTriggerMaxWidth(): string {
  return "min(184px, 28vw)";
}

export function rendererUsageTriggerMaxWidth(): string {
  return "min(240px, 30vw)";
}

export function rendererCreditsTriggerMaxWidth(): string {
  return "min(96px, 22vw)";
}

export function rendererCreditsBalanceTriggerMaxWidth(): string {
  return "min(112px, 24vw)";
}

/**
 * Make a composer chip root participate in footer squeeze: shrink under flex
 * pressure, never grow past its label budget, and clip rather than paint over
 * neighbors when the row is still too tight.
 */
export function applyRendererTriggerChipSqueezeRoot(
  root: HTMLElement,
  maxWidth: string,
  minWidth: string = TRIGGER_CHIP_SQUEEZE_MIN_WIDTH,
  flex: string = "0 1 auto",
): void {
  // Unit tests pass partial Composer control mocks; skip when style/classList
  // are absent rather than throwing during native-control reconciliation.
  if (!root?.style) return;
  if (!root.classList?.contains(TRIGGER_CHIP_ROOT_CLASS))
    root.classList?.add(TRIGGER_CHIP_ROOT_CLASS);
  root.style.flex = flex;
  root.style.minWidth = minWidth;
  root.style.maxWidth = maxWidth;
  root.style.overflow = "hidden";
}

/**
 * Size the trigger to the squeezed root so `truncate` / ellipsis on the label
 * can activate. Call after (re)applying `TRIGGER_CHIP_CLASS`.
 */
export function applyRendererTriggerChipSqueezeTrigger(trigger: HTMLElement): void {
  if (!trigger?.style) return;
  trigger.style.boxSizing = "border-box";
  trigger.style.minWidth = "0";
  trigger.style.width = "100%";
  trigger.style.maxWidth = "100%";
  trigger.style.overflow = "hidden";
}

/** Follow the Composer width, which also changes when a sidebar opens. */
export function observeRendererCompactComposer(composer: Element): () => void {
  const update = (entries?: ResizeObserverEntry[]): void => {
    // The observer already measured this horizontal Composer. Avoid a second layout read.
    const width =
      entries?.[0]?.borderBoxSize?.[0]?.inlineSize ?? composer.getBoundingClientRect().width;
    if (width > 0) {
      composer.toggleAttribute(
        COMPACT_PERMISSION_COMPOSER_ATTRIBUTE,
        width <= COMPACT_PERMISSION_COMPOSER_WIDTH,
      );
      composer.toggleAttribute(COMPACT_COMPOSER_ATTRIBUTE, width <= COMPACT_COMPOSER_WIDTH);
    }
  };
  const clear = (): void => {
    composer.removeAttribute(COMPACT_PERMISSION_COMPOSER_ATTRIBUTE);
    composer.removeAttribute(COMPACT_COMPOSER_ATTRIBUTE);
  };
  update();
  if (typeof ResizeObserver === "undefined") return clear;
  const observer = new ResizeObserver(update);
  observer.observe(composer, { box: "border-box" });
  return () => {
    observer.disconnect();
    clear();
  };
}

export function ensureRendererTriggerChipStyle(ownerDocument: Document): void {
  if (ownerDocument.querySelector(`style[${STYLE_ATTRIBUTE}]`)) return;
  const style = ownerDocument.createElement("style");
  style.setAttribute(STYLE_ATTRIBUTE, "true");
  style.textContent = `
    .${TRIGGER_CHIP_ROOT_CLASS} {
      min-width: 0;
      max-width: 100%;
      overflow: hidden;
    }
    [${FIT_WRAPPER_MODE_ATTRIBUTE}="hidden"],
    [${FIT_WRAPPER_SIZER_ATTRIBUTE}="hidden"] {
      display: none !important;
    }
    [${FIT_WRAPPER_MODE_ATTRIBUTE}="spacer"] {
      flex: 1 1 0px !important;
      min-width: 0 !important;
      width: 0 !important;
      height: 0 !important;
      overflow: hidden !important;
      visibility: hidden !important;
      pointer-events: none !important;
    }
    [${FIT_WRAPPER_MODE_ATTRIBUTE}="collapsed"] {
      flex: 1 1 0px !important;
      min-width: calc(var(--spacing-token-button-composer, 28px) + 1.25rem) !important;
    }
    .${TRIGGER_CHIP_CLASS} {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      box-sizing: border-box;
      min-width: 0;
      max-width: 100%;
      overflow: hidden;
      border: 0;
      border-radius: 9999px;
      background: transparent;
      color: inherit;
      white-space: nowrap;
      cursor: pointer;
    }
    .${TRIGGER_CHIP_CLASS}:hover:not(:disabled) {
      background: rgba(127, 127, 127, 0.08);
    }
    .${TRIGGER_CHIP_CLASS}:active:not(:disabled) {
      background: rgba(127, 127, 127, 0.16);
    }
    .${TRIGGER_CHIP_CLASS}[data-state="open"] {
      background: rgba(127, 127, 127, 0.08);
    }
    .${TRIGGER_CHIP_CLASS}:disabled {
      cursor: not-allowed;
      opacity: 0.4;
    }
    [${COMPACT_COMPOSER_ATTRIBUTE}] [data-codexhost-model-control] {
      max-width: min(104px, 36vw) !important;
    }
    [${COMPACT_COMPOSER_ATTRIBUTE}] [data-codexhost-model-control] [data-codexhost-model-thinking] {
      display: none !important;
    }
    [${COMPACT_PERMISSION_COMPOSER_ATTRIBUTE}] [data-codexhost-permission-mode-control],
    [${COMPACT_COMPOSER_ATTRIBUTE}] [data-codexhost-permission-mode-control] {
      min-width: 30px !important;
      max-width: 30px !important;
    }
    [${COMPACT_PERMISSION_COMPOSER_ATTRIBUTE}] [data-codexhost-permission-mode-control] .${TRIGGER_CHIP_CLASS},
    [${COMPACT_COMPOSER_ATTRIBUTE}] [data-codexhost-permission-mode-control] .${TRIGGER_CHIP_CLASS} {
      padding-inline: 6px !important;
    }
    [${COMPACT_PERMISSION_COMPOSER_ATTRIBUTE}] [data-codexhost-permission-label],
    [${COMPACT_PERMISSION_COMPOSER_ATTRIBUTE}] [data-codexhost-permission-chevron],
    [${COMPACT_COMPOSER_ATTRIBUTE}] [data-codexhost-permission-label],
    [${COMPACT_COMPOSER_ATTRIBUTE}] [data-codexhost-permission-chevron],
    [${COMPACT_COMPOSER_ATTRIBUTE}] [data-codexhost-credits-control]:not([data-codexhost-credits-mode="balance"]) [data-codexhost-credits-label],
    [${COMPACT_COMPOSER_ATTRIBUTE}] [data-codexhost-usage-label] {
      display: none !important;
    }
    [${COMPACT_PERMISSION_COMPOSER_ATTRIBUTE}] [data-codexhost-permission-mode-control]:has([data-codexhost-permission-lock]:not([hidden])) [data-codexhost-permission-shield],
    [${COMPACT_PERMISSION_COMPOSER_ATTRIBUTE}] [data-codexhost-permission-mode-control]:has([data-codexhost-permission-error]:not([hidden])) [data-codexhost-permission-shield],
    [${COMPACT_COMPOSER_ATTRIBUTE}] [data-codexhost-permission-mode-control]:has([data-codexhost-permission-lock]:not([hidden])) [data-codexhost-permission-shield],
    [${COMPACT_COMPOSER_ATTRIBUTE}] [data-codexhost-permission-mode-control]:has([data-codexhost-permission-error]:not([hidden])) [data-codexhost-permission-shield] {
      display: none !important;
    }
    [${COMPACT_COMPOSER_ATTRIBUTE}] [data-codexhost-credits-control]:not([data-codexhost-credits-mode="balance"]),
    [${COMPACT_COMPOSER_ATTRIBUTE}] [data-codexhost-usage-control] {
      min-width: 28px !important;
      max-width: 28px !important;
    }
    [${COMPACT_COMPOSER_ATTRIBUTE}] [data-codexhost-credits-control] .${TRIGGER_CHIP_CLASS},
    [${COMPACT_COMPOSER_ATTRIBUTE}] [data-codexhost-usage-control] .${TRIGGER_CHIP_CLASS} {
      padding-inline: 6px !important;
    }
    [${COMPACT_COMPOSER_ATTRIBUTE}] [data-codexhost-usage-icon] {
      display: inline-flex !important;
    }
    [${COMPACT_COMPOSER_ATTRIBUTE}] [data-codexhost-agent-control] {
      margin-inline: 0 !important;
    }
  `;
  (ownerDocument.head ?? ownerDocument.documentElement).append(style);
}
