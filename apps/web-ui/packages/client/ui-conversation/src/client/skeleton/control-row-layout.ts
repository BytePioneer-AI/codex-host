import { createShellResizeDeferrer } from "@deepseek-ai/dsh-client-ui-primitives";

/** Content-sized model collapse and opt-in phone action overflow. */
export interface ControlRowLayout {
  readonly phone: boolean;
  readonly overflowActions: boolean;
}

/** Observe live controls, never a cloned or second business component tree. */
export function observeControlRow(
  row: HTMLElement,
  onLayout?: (layout: ControlRowLayout) => void,
): () => void {
  const scrollport = row.querySelector<HTMLElement>("[data-toolbar-scroll]");
  if (scrollport === null) return () => {};
  const start = row.querySelector<HTMLElement>('[data-toolbar-fixed="start"]');
  const end = row.querySelector<HTMLElement>('[data-toolbar-fixed="end"]');
  let last: ControlRowLayout = { phone: false, overflowActions: false };
  let disposed = false;
  const observed = new Set<Element>();

  const revealFocus = (): void => {
    if (!row.hasAttribute("data-phone-toolbar") || row.hasAttribute("data-toolbar-activity"))
      return;
    const active = row.ownerDocument.activeElement;
    if (!(active instanceof HTMLElement) || !row.contains(active)) return;
    if (active.closest("[data-toolbar-fixed]")) return;
    const { left, right } = scrollport.getBoundingClientRect();
    const rect = active.getBoundingClientRect();
    // Move only this scrollport, never the conversation or the draft selection.
    if (rect.left < left) scrollport.scrollLeft += rect.left - left;
    else if (rect.right > right)
      scrollport.scrollLeft += Math.min(rect.right - right, rect.left - left);
  };

  const setAttr = (element: Element, name: string, enabled: boolean): void => {
    if (element.hasAttribute(name) !== enabled) {
      element.toggleAttribute(name, enabled);
    }
  };

  const collectLayoutControls = (): Set<Element> => {
    const targets = new Set<Element>([row, scrollport]);
    if (start !== null) targets.add(start);
    if (end !== null) targets.add(end);
    const visitContainer = (parent: Element, depth: number): void => {
      for (const child of parent.children) {
        if (child instanceof HTMLInputElement && child.hidden) continue;
        targets.add(child);
        if (
          depth < 3 &&
          (child === scrollport ||
            child.hasAttribute("data-slot") ||
            child.hasAttribute("data-composer-tools") ||
            child.children.length > 0)
        ) {
          // Unwrap layout group wrappers and `display: contents` slot hosts,
          // stopping before SVG glyphs, paths, or leaf button internals.
          const tag = child.tagName;
          if (tag !== "BUTTON" && tag !== "A" && tag !== "SVG" && tag !== "SELECT") {
            visitContainer(child, depth + 1);
          }
        }
      }
    };
    visitContainer(row, 0);
    return targets;
  };

  const measure = (): void => {
    if (disposed || !row.isConnected || row.closest("[hidden]") !== null) return;
    const phone = row.closest("[data-phone]") !== null;
    // Opening a sidebar can leave a desktop frame with a phone-sized composer.
    // Share the scrollport, but keep its media actions inline outside phone mode.
    const width = row.getBoundingClientRect().width;
    if (width <= 0) return;
    const singleLine = phone || (width > 0 && width <= 560);
    setAttr(row, "data-phone-toolbar", singleLine);
    if (row.hasAttribute("data-toolbar-activity")) {
      if (phone !== last.phone) {
        last = { ...last, phone };
        onLayout?.(last);
      }
      return;
    }
    const wasOverflow = row.hasAttribute("data-actions-overflow");
    // Both rulers include the resident action even when its entry is in the
    // menu. The phone ruler includes the bounded model name, never icon-only.
    // Synchronous style reads finish before paint; no lifecycle changes.
    setAttr(row, "data-model-compact", false);
    setAttr(row, "data-actions-overflow", false);
    setAttr(row, "data-toolbar-measuring", singleLine);
    if (singleLine) {
      // Intrinsic fixed-seat widths do not depend on the middle viewport. In
      // particular, reserve both Stop and Send when a continuable child runs.
      // Read both fixed seats before writing styles to avoid interleaved reflows.
      const startWidth = start?.getBoundingClientRect().width;
      const endWidth = end?.getBoundingClientRect().width;
      for (const [name, width] of [
        ["start", startWidth],
        ["end", endWidth],
      ] as const) {
        if (width === undefined) continue;
        const property = `--dsh-composer-${name}-width`;
        const value = `${width}px`;
        if (row.style.getPropertyValue(property) !== value) row.style.setProperty(property, value);
      }
    }
    const style = getComputedStyle(row);
    const columnGap = parseFloat(style.columnGap) || 0;
    const available =
      row.getBoundingClientRect().width -
      parseFloat(style.paddingLeft) -
      parseFloat(style.paddingRight);
    const demand = (): number => {
      const items = (parent: Element): Element[] =>
        Array.from(parent.children).flatMap((child) => {
          const display = getComputedStyle(child).display;
          return display === "none"
            ? []
            : child === scrollport || display === "contents"
              ? items(child)
              : [child];
        });
      const controls = items(row);
      const margins = controls.map((child) => {
        const childStyle = getComputedStyle(child);
        return (parseFloat(childStyle.marginLeft) || 0) + (parseFloat(childStyle.marginRight) || 0);
      });
      const widths = controls.map((child) => child.getBoundingClientRect().width);
      let sum = 0;
      for (let i = 0; i < controls.length; i += 1) {
        sum += (widths[i] ?? 0) + (margins[i] ?? 0);
      }
      return sum + Math.max(0, controls.length - 1) * columnGap;
    };
    // Desktop retains its original two-group model-collapse/wrap behavior.
    const desktopDemand = (): number => {
      const widths = Array.from(
        scrollport.children,
        (child) => child.getBoundingClientRect().width,
      ).filter((width) => width > 0);
      return (
        widths.reduce((sum, width) => sum + width, 0) + Math.max(0, widths.length - 1) * columnGap
      );
    };
    const expanded = singleLine ? demand() : desktopDemand();
    const currentScrollLeft = scrollport.scrollLeft;
    const modelCompact = !phone && (singleLine ? width <= 460 : expanded > available);
    const actions = row.querySelectorAll<HTMLElement>("[data-composer-overflow-action]");
    const menuTrigger = row.querySelector<HTMLButtonElement>('[data-toolbar-fixed="start"] button');
    // A read-only/preparing composer may lock + while an accessory stays live.
    // Keep that accessory in the scrollport rather than behind a disabled menu.
    const shouldOverflow =
      phone &&
      actions.length > 0 &&
      menuTrigger?.disabled === false &&
      expanded > available - (wasOverflow ? 2 : 0);
    // Keep the menu's candidate identity and a focused trigger stable until
    // that interaction ends. The middle viewport can scroll in either posture.
    const interacting =
      row.hasAttribute("data-command-menu-open") ||
      Array.from(actions).some((action) => action.contains(row.ownerDocument.activeElement));
    const overflowActions = interacting ? wasOverflow : shouldOverflow;

    // Batch all post-measurement writes after reads complete.
    setAttr(row, "data-model-compact", modelCompact);
    setAttr(row, "data-toolbar-measuring", false);
    setAttr(row, "data-actions-overflow", overflowActions);
    if (phone !== last.phone || overflowActions !== last.overflowActions) {
      last = { phone, overflowActions };
      onLayout?.(last);
    }
    if (
      currentScrollLeft !== 0 &&
      (!singleLine || scrollport.scrollWidth <= scrollport.clientWidth)
    ) {
      scrollport.scrollLeft = 0;
    }
    revealFocus();
  };
  let resizeFrame: number | undefined;
  const scheduleMeasure = (): void => {
    if (disposed || resizeFrame !== undefined) return;
    if (typeof requestAnimationFrame === "function") {
      resizeFrame = requestAnimationFrame(() => {
        resizeFrame = undefined;
        if (!disposed) measure();
      });
    } else {
      measure();
    }
  };
  const shellDeferrer = createShellResizeDeferrer(row, () => {
    if (!disposed) scheduleMeasure();
  });
  const onResizeOrPosture = (): void => {
    if (shellDeferrer.defer()) return;
    scheduleMeasure();
  };
  const resize = new ResizeObserver(onResizeOrPosture);
  const watchControls = (): void => {
    const current = collectLayoutControls();
    for (const node of observed) {
      if (!current.has(node)) {
        resize.unobserve(node);
        observed.delete(node);
      }
    }
    for (const node of current) {
      if (!observed.has(node)) {
        resize.observe(node);
        observed.add(node);
      }
    }
  };
  const mutation = new MutationObserver((records) => {
    if (records.some((record) => record.type === "childList")) {
      watchControls();
    }
    scheduleMeasure();
  });
  mutation.observe(row, {
    subtree: true,
    childList: true,
    characterData: true,
    attributes: true,
    attributeFilter: [
      "hidden",
      "class",
      "style",
      "aria-label",
      "aria-busy",
      "disabled",
      "data-command-menu-open",
      "data-toolbar-activity",
    ],
  });
  const posture = new MutationObserver(onResizeOrPosture);
  for (let parent = row.parentElement; parent !== null; parent = parent.parentElement) {
    posture.observe(parent, {
      attributes: true,
      attributeFilter:
        parent === row.ownerDocument.body || parent === row.ownerDocument.documentElement
          ? ["data-phone", "class", "style", "lang", "dir"]
          : ["data-phone", "lang", "dir"],
    });
  }
  const afterFocus = (): void => {
    queueMicrotask(() => {
      if (!disposed) scheduleMeasure();
    });
  };
  row.addEventListener("focusin", revealFocus);
  row.addEventListener("focusout", afterFocus);
  const fonts = document.fonts;
  fonts.addEventListener("loadingdone", scheduleMeasure);
  watchControls();
  measure();
  return () => {
    disposed = true;
    shellDeferrer.dispose();
    if (resizeFrame !== undefined) cancelAnimationFrame(resizeFrame);
    resize.disconnect();
    mutation.disconnect();
    posture.disconnect();
    row.removeEventListener("focusin", revealFocus);
    row.removeEventListener("focusout", afterFocus);
    fonts.removeEventListener("loadingdone", scheduleMeasure);
  };
}
