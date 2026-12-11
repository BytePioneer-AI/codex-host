const HOVER_DELAY_MS = 450;
let nextTooltipId = 0;

export type RendererRailTooltipPlacement = "right" | "top" | "bottom";

export function mountRendererRailTooltip(
  button: HTMLButtonElement,
  label: string,
  initialPlacement: RendererRailTooltipPlacement = "right",
) {
  const doc = button.ownerDocument;
  const view = doc.defaultView ?? window;
  let placement: RendererRailTooltipPlacement = initialPlacement;
  const tooltip = doc.createElement("div");
  tooltip.id = `codexhost-rail-tooltip-${++nextTooltipId}`;
  tooltip.setAttribute("role", "tooltip");
  tooltip.setAttribute("popover", "manual");
  tooltip.hidden = true;
  tooltip.textContent = label;
  tooltip.style.cssText = `
    position: fixed; inset: auto; margin: 0; padding: 6px 12px; box-sizing: border-box;
    width: max-content; border: 0; border-radius: 999px;
    font-family: inherit; font-size: 13px; font-weight: 500; line-height: 18px;
    background: var(--color-text-primary, #1a1c1f); color: var(--color-background-default, #fff);
    pointer-events: none; z-index: 60;
  `;
  button.after(tooltip);

  let hoverTimer: number | undefined;
  const clearHover = (): void => {
    view.clearTimeout(hoverTimer);
    hoverTimer = undefined;
  };
  const position = (): void => {
    const anchor = button.getBoundingClientRect();
    if (placement === "top" || placement === "bottom") {
      tooltip.style.maxWidth = `${Math.max(0, Math.min(280, view.innerWidth - 8))}px`;
      const width = tooltip.offsetWidth;
      const height = tooltip.offsetHeight;
      const centeredLeft = anchor.left + (anchor.width - width) / 2;
      const left = Math.max(4, Math.min(centeredLeft, view.innerWidth - width - 4));
      let top = placement === "top" ? anchor.top - height - 6 : anchor.bottom + 6;
      if (placement === "top" && top < 4) {
        top = anchor.bottom + 6;
      } else if (placement === "bottom" && top + height > view.innerHeight - 4) {
        top = anchor.top - height - 6;
      }
      tooltip.style.left = `${left}px`;
      tooltip.style.top = `${Math.max(4, Math.min(top, view.innerHeight - height - 4))}px`;
      return;
    }
    const left = anchor.right + 2;
    tooltip.style.left = `${left}px`;
    tooltip.style.maxWidth = `${Math.max(0, Math.min(280, view.innerWidth - left - 4))}px`;
    const height = tooltip.offsetHeight;
    const top = anchor.top + (anchor.height - height) / 2;
    tooltip.style.top = `${Math.max(4, Math.min(top, view.innerHeight - height - 4))}px`;
  };
  const show = (): void => {
    clearHover();
    if (!button.isConnected) return;
    tooltip.hidden = false;
    if (typeof tooltip.showPopover === "function" && !tooltip.matches(":popover-open")) {
      tooltip.showPopover();
    }
    position();
    button.setAttribute("aria-describedby", tooltip.id);
  };
  const hide = (): void => {
    clearHover();
    if (tooltip.hidden) return;
    if (typeof tooltip.hidePopover === "function" && tooltip.matches(":popover-open")) {
      tooltip.hidePopover();
    }
    tooltip.hidden = true;
    button.removeAttribute("aria-describedby");
  };

  const controller = new AbortController();
  const options = { signal: controller.signal };
  button.addEventListener(
    "pointerenter",
    () => {
      clearHover();
      hoverTimer = view.setTimeout(show, HOVER_DELAY_MS);
    },
    options,
  );
  button.addEventListener("pointerleave", hide, options);
  button.addEventListener(
    "focus",
    () => {
      if (button.matches(":focus-visible")) show();
    },
    options,
  );
  button.addEventListener("blur", hide, options);
  button.addEventListener("click", hide, options);
  doc.addEventListener(
    "keydown",
    (event) => {
      if (event.key === "Escape") hide();
    },
    options,
  );
  view.addEventListener("resize", hide, options);
  view.addEventListener("scroll", hide, { ...options, capture: true });

  return {
    setLabel(nextLabel: string): void {
      tooltip.textContent = nextLabel;
      if (!tooltip.hidden) position();
    },
    setPlacement(nextPlacement: RendererRailTooltipPlacement): void {
      if (placement === nextPlacement) return;
      placement = nextPlacement;
      if (!tooltip.hidden) position();
    },
    dispose(): void {
      hide();
      controller.abort();
      tooltip.remove();
    },
  };
}
