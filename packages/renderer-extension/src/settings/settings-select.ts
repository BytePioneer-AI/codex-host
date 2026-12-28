/**
 * Lightweight, framework-free custom dropdown select for Shadow DOM settings pages.
 * Renders a raised 32px trigger and a top-layer / fixed floating listbox so menus
 * match the React SelectField visual language without falling back to OS-native <select>.
 */

const SVG_NS = "http://www.w3.org/2000/svg";
const VIEWPORT_MARGIN = 8;
const POPOVER_GAP = 4;
const MAX_POPOVER_HEIGHT = 280;

export interface SettingsSelectOption {
  readonly value: string;
  readonly label: string;
  readonly disabled?: boolean;
}

export interface SettingsSelectConfig {
  readonly className?: string;
  readonly minPopoverWidth?: number;
  readonly onChange: (value: string) => void;
  readonly onBeforeInteract?: (event?: Event) => void;
}

export interface SettingsSelectControl {
  readonly trigger: HTMLButtonElement;
  readonly value: string;
  readonly open: boolean;
  readonly options: readonly SettingsSelectOption[];
  setOptions(options: readonly SettingsSelectOption[], selectedValue: string): void;
  setDisabled(disabled: boolean): void;
  setBusy(busy: boolean): void;
  setAriaLabel(label: string): void;
  setTitle(title: string): void;
  openMenu(): void;
  closeMenu(restoreFocus?: boolean): void;
  dispose(): void;
}

let selectIdCounter = 0;
let activeOpenCloser: (() => void) | null = null;

function createSvgIcon(doc: Document, className: string, pathD: string): SVGSVGElement {
  const svg = doc.createElementNS(SVG_NS, "svg");
  svg.setAttribute("class", className);
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "2");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  svg.setAttribute("aria-hidden", "true");
  const path = doc.createElementNS(SVG_NS, "path");
  path.setAttribute("d", pathD);
  svg.append(path);
  return svg;
}

function toggleClass(el: Element, className: string, force: boolean): void {
  if (el.classList && typeof el.classList.toggle === "function") {
    el.classList.toggle(className, force);
    return;
  }
  const current = new Set(
    (el.getAttribute("class") ?? "").toString().split(/\s+/u).filter(Boolean),
  );
  if (force) current.add(className);
  else current.delete(className);
  el.setAttribute("class", [...current].join(" "));
}

function sameOptions(
  a: readonly SettingsSelectOption[],
  b: readonly SettingsSelectOption[],
): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const left = a[i];
    const right = b[i];
    if (
      !left ||
      !right ||
      left.value !== right.value ||
      left.label !== right.label ||
      Boolean(left.disabled) !== Boolean(right.disabled)
    ) {
      return false;
    }
  }
  return true;
}

function resolvePopoverMountParent(trigger: HTMLElement, doc: Document): Node | null {
  if (typeof trigger.getRootNode === "function") {
    const root = trigger.getRootNode();
    if (
      root &&
      root !== doc &&
      "append" in root &&
      typeof (root as ParentNode).append === "function"
    ) {
      return root;
    }
  }
  if (doc.body && typeof doc.body.append === "function") {
    return doc.body;
  }
  return trigger.parentElement ?? (trigger as unknown as { parent?: Node }).parent ?? null;
}

function isNodeInEventPath(event: Event, node: Node): boolean {
  if (typeof event.composedPath === "function") {
    return event.composedPath().includes(node);
  }
  const target = event.target as Node | null;
  if (!target) return false;
  if (target === node) return true;
  if ("contains" in node && typeof (node as Node).contains === "function") {
    return (node as Node).contains(target);
  }
  return false;
}

export function createSettingsSelect(
  doc: Document,
  config: SettingsSelectConfig,
): SettingsSelectControl {
  const ownerWindow = doc.defaultView;
  const listboxId = `codexhost-settings-select-${++selectIdCounter}`;

  const trigger = doc.createElement("button");
  trigger.type = "button";
  trigger.className = config.className
    ? `settings-select__trigger ${config.className}`
    : "settings-select__trigger";
  trigger.setAttribute("role", "combobox");
  trigger.setAttribute("aria-haspopup", "listbox");
  trigger.setAttribute("aria-expanded", "false");
  trigger.setAttribute("aria-controls", listboxId);
  trigger.setAttribute("aria-busy", "false");

  const labelEl = doc.createElement("span");
  labelEl.className = "settings-select__label";
  const chevronEl = createSvgIcon(doc, "settings-select__chevron", "m6 9 6 6 6-6");
  trigger.append(labelEl, chevronEl);

  let currentOptions: SettingsSelectOption[] = [];
  let currentValue = "";
  let isOpen = false;
  let isDisabled = false;
  let isBusy = false;
  let disposed = false;
  let activeIndex = -1;
  let popoverEl: HTMLDivElement | null = null;
  let optionButtons: HTMLButtonElement[] = [];
  let scrollRootTarget: EventTarget | null = null;

  const enabledIndices = (): number[] => {
    const indices: number[] = [];
    for (let i = 0; i < currentOptions.length; i += 1) {
      if (!currentOptions[i]?.disabled) indices.push(i);
    }
    return indices;
  };

  const syncTriggerLabel = (): void => {
    const selected = currentOptions.find((option) => option.value === currentValue);
    const label = selected?.label ?? currentOptions[0]?.label ?? currentValue;
    labelEl.textContent = label;
    trigger.dataset.value = currentValue;
    trigger.value = currentValue;
  };

  const updateActiveHighlight = (nextIndex: number, scrollIntoView = false): void => {
    activeIndex = nextIndex;
    for (let i = 0; i < optionButtons.length; i += 1) {
      const btn = optionButtons[i];
      if (!btn) continue;
      const active = i === activeIndex;
      toggleClass(btn, "is-active", active);
      if (active) {
        trigger.setAttribute("aria-activedescendant", btn.id);
        if (scrollIntoView && typeof btn.scrollIntoView === "function") {
          btn.scrollIntoView({ block: "nearest" });
        }
      }
    }
    if (activeIndex < 0) {
      trigger.removeAttribute("aria-activedescendant");
    }
  };

  const positionPopover = (): void => {
    if (!popoverEl || !isOpen) return;
    if (typeof trigger.getBoundingClientRect !== "function") return;
    const rect = trigger.getBoundingClientRect();
    const vw = ownerWindow?.innerWidth ?? 1280;
    const vh = ownerWindow?.innerHeight ?? 800;

    // Close automatically if the trigger was scrolled completely outside the viewport.
    if (rect.width === 0 && rect.height === 0) return;
    if (rect.bottom < 0 || rect.top > vh) {
      closeMenu(false);
      return;
    }

    const minWidth = Math.max(rect.width, config.minPopoverWidth ?? 160);
    const maxWidth = Math.min(360, Math.max(160, vw - VIEWPORT_MARGIN * 2));
    popoverEl.style.minWidth = `${Math.round(minWidth)}px`;
    popoverEl.style.maxWidth = `${Math.round(maxWidth)}px`;

    const spaceBelow = Math.max(0, vh - rect.bottom - POPOVER_GAP - VIEWPORT_MARGIN);
    const spaceAbove = Math.max(0, rect.top - POPOVER_GAP - VIEWPORT_MARGIN);
    const naturalHeight =
      typeof popoverEl.scrollHeight === "number" && popoverEl.scrollHeight > 0
        ? popoverEl.scrollHeight
        : 200;

    const flipUp = naturalHeight > spaceBelow && spaceAbove > spaceBelow;
    const availableHeight = flipUp ? spaceAbove : spaceBelow;
    const maxHeight = Math.min(MAX_POPOVER_HEIGHT, Math.max(96, availableHeight));
    popoverEl.style.maxHeight = `${Math.floor(maxHeight)}px`;

    const renderedHeight = Math.min(naturalHeight, maxHeight);
    const top = flipUp
      ? Math.max(VIEWPORT_MARGIN, rect.top - POPOVER_GAP - renderedHeight)
      : Math.min(vh - VIEWPORT_MARGIN - renderedHeight, rect.bottom + POPOVER_GAP);

    const measuredWidth =
      typeof popoverEl.getBoundingClientRect === "function"
        ? Math.max(minWidth, popoverEl.getBoundingClientRect().width)
        : minWidth;
    const clampedWidth = Math.min(measuredWidth, maxWidth);
    const left = Math.min(
      Math.max(VIEWPORT_MARGIN, rect.left),
      Math.max(VIEWPORT_MARGIN, vw - clampedWidth - VIEWPORT_MARGIN),
    );

    popoverEl.dataset.side = flipUp ? "top" : "bottom";
    popoverEl.style.top = `${Math.round(top)}px`;
    popoverEl.style.left = `${Math.round(left)}px`;
  };

  const renderPopoverOptions = (): void => {
    if (!popoverEl) return;
    optionButtons = [];
    const nodes: HTMLButtonElement[] = [];
    for (let i = 0; i < currentOptions.length; i += 1) {
      const option = currentOptions[i];
      if (!option) continue;
      const selected = option.value === currentValue;
      const btn = doc.createElement("button");
      btn.type = "button";
      btn.id = `${listboxId}-opt-${i}`;
      btn.className = "settings-select__option";
      btn.setAttribute("role", "option");
      btn.setAttribute("aria-selected", selected ? "true" : "false");
      btn.dataset.value = option.value;
      btn.dataset.optionIndex = String(i);
      if (option.disabled) {
        btn.disabled = true;
        btn.setAttribute("aria-disabled", "true");
      }

      const textEl = doc.createElement("span");
      textEl.className = "settings-select__option-label";
      textEl.textContent = option.label;
      textEl.title = option.label;

      const checkEl = doc.createElement("span");
      checkEl.className = "settings-select__option-check";
      checkEl.setAttribute("aria-hidden", "true");
      checkEl.append(createSvgIcon(doc, "settings-select__check-icon", "M20 6 9 17l-5-5"));

      btn.append(textEl, checkEl);
      btn.addEventListener("pointerenter", () => {
        if (!option.disabled) updateActiveHighlight(i, false);
      });
      btn.addEventListener("click", (event) => {
        event.stopPropagation?.();
        if (option.disabled) return;
        commitSelection(option.value);
      });

      optionButtons.push(btn);
      nodes.push(btn);
    }
    popoverEl.replaceChildren(...nodes);

    const selectedIndex = currentOptions.findIndex(
      (opt) => opt.value === currentValue && !opt.disabled,
    );
    const fallbackIndex = enabledIndices()[0] ?? -1;
    updateActiveHighlight(selectedIndex >= 0 ? selectedIndex : fallbackIndex, false);
  };

  const commitSelection = (nextValue: string): void => {
    const changed = nextValue !== currentValue;
    currentValue = nextValue;
    syncTriggerLabel();
    closeMenu(true);
    if (changed) {
      config.onChange(nextValue);
    }
  };

  const moveHighlight = (delta: 1 | -1): void => {
    const indices = enabledIndices();
    if (indices.length === 0) return;
    const currentPos = indices.indexOf(activeIndex);
    let nextPos: number;
    if (currentPos < 0) {
      nextPos = delta > 0 ? 0 : indices.length - 1;
    } else {
      nextPos = (currentPos + delta + indices.length) % indices.length;
    }
    const target = indices[nextPos];
    if (target !== undefined) updateActiveHighlight(target, true);
  };

  const handleOpenKeydown = (event: KeyboardEvent): void => {
    if (!isOpen) return;
    switch (event.key) {
      case "ArrowDown":
        event.preventDefault?.();
        moveHighlight(1);
        break;
      case "ArrowUp":
        event.preventDefault?.();
        moveHighlight(-1);
        break;
      case "Home": {
        event.preventDefault?.();
        const first = enabledIndices()[0];
        if (first !== undefined) updateActiveHighlight(first, true);
        break;
      }
      case "End": {
        event.preventDefault?.();
        const indices = enabledIndices();
        const last = indices[indices.length - 1];
        if (last !== undefined) updateActiveHighlight(last, true);
        break;
      }
      case "Enter":
      case " ": {
        event.preventDefault?.();
        const opt = currentOptions[activeIndex];
        if (opt && !opt.disabled) {
          commitSelection(opt.value);
        }
        break;
      }
      case "Escape":
        event.preventDefault?.();
        event.stopPropagation?.();
        closeMenu(true);
        break;
      case "Tab":
        closeMenu(false);
        break;
      default:
        break;
    }
  };

  const onDocumentPointerDown = (event: Event): void => {
    if (!isOpen) return;
    if (isNodeInEventPath(event, trigger)) return;
    if (popoverEl && isNodeInEventPath(event, popoverEl)) return;
    closeMenu(false);
  };

  const onWindowViewportChange = (event: Event): void => {
    if (!isOpen) return;
    if (popoverEl && isNodeInEventPath(event, popoverEl)) return;
    positionPopover();
  };

  const attachGlobalListeners = (): void => {
    if (typeof doc.addEventListener === "function") {
      doc.addEventListener("pointerdown", onDocumentPointerDown, true);
    }
    if (ownerWindow && typeof ownerWindow.addEventListener === "function") {
      ownerWindow.addEventListener("resize", onWindowViewportChange);
      ownerWindow.addEventListener("scroll", onWindowViewportChange, true);
    }
    const root = typeof trigger.getRootNode === "function" ? trigger.getRootNode() : null;
    if (root && root !== doc && typeof (root as EventTarget).addEventListener === "function") {
      scrollRootTarget = root as EventTarget;
      scrollRootTarget.addEventListener("scroll", onWindowViewportChange, true);
    }
  };

  const detachGlobalListeners = (): void => {
    if (typeof doc.removeEventListener === "function") {
      doc.removeEventListener("pointerdown", onDocumentPointerDown, true);
    }
    if (ownerWindow && typeof ownerWindow.removeEventListener === "function") {
      ownerWindow.removeEventListener("resize", onWindowViewportChange);
      ownerWindow.removeEventListener("scroll", onWindowViewportChange, true);
    }
    if (scrollRootTarget && typeof scrollRootTarget.removeEventListener === "function") {
      scrollRootTarget.removeEventListener("scroll", onWindowViewportChange, true);
    }
    scrollRootTarget = null;
  };

  const closeMenu = (restoreFocus = false): void => {
    if (!isOpen) return;
    isOpen = false;
    trigger.setAttribute("aria-expanded", "false");
    trigger.removeAttribute("aria-activedescendant");
    toggleClass(trigger, "is-open", false);
    detachGlobalListeners();

    if (activeOpenCloser === closeThis) {
      activeOpenCloser = null;
    }

    if (popoverEl) {
      const maybePopover = popoverEl as HTMLDivElement & { hidePopover?: () => void };
      if (typeof maybePopover.hidePopover === "function") {
        try {
          maybePopover.hidePopover();
        } catch {
          // Ignore if already hidden or detached.
        }
      }
      popoverEl.remove();
      popoverEl = null;
      optionButtons = [];
    }
    activeIndex = -1;

    if (restoreFocus && typeof trigger.focus === "function") {
      trigger.focus();
    }
  };

  const closeThis = (): void => closeMenu(false);

  const openMenu = (): void => {
    if (disposed || isDisabled || isBusy || isOpen) return;
    if (activeOpenCloser && activeOpenCloser !== closeThis) {
      activeOpenCloser();
    }

    const mountParent = resolvePopoverMountParent(trigger, doc);
    if (!mountParent || !("append" in mountParent)) return;

    isOpen = true;
    activeOpenCloser = closeThis;
    trigger.setAttribute("aria-expanded", "true");
    toggleClass(trigger, "is-open", true);

    const popover = doc.createElement("div");
    popover.id = listboxId;
    popover.className = "settings-select__popover";
    popover.setAttribute("role", "listbox");
    popover.setAttribute("data-menu-popup", "");
    const ariaLabel = trigger.getAttribute("aria-label");
    if (ariaLabel) popover.setAttribute("aria-label", ariaLabel);
    popover.tabIndex = -1;

    const maybePopover = popover as HTMLDivElement & { showPopover?: () => void };
    const supportsPopoverApi = typeof maybePopover.showPopover === "function";
    if (supportsPopoverApi) {
      popover.setAttribute("popover", "manual");
    }

    popover.addEventListener("pointerdown", (event) => {
      event.preventDefault?.();
    });
    popover.addEventListener("keydown", (event) => {
      handleOpenKeydown(event as KeyboardEvent);
    });

    popoverEl = popover;
    renderPopoverOptions();
    (mountParent as ParentNode).append(popover);

    if (supportsPopoverApi) {
      try {
        maybePopover.showPopover!();
      } catch {
        // Fallback to fixed positioning in non-top-layer environments.
      }
    }

    positionPopover();
    if (activeIndex >= 0) {
      const selectedBtn = optionButtons[activeIndex];
      if (selectedBtn && typeof selectedBtn.scrollIntoView === "function") {
        selectedBtn.scrollIntoView({ block: "nearest" });
      }
    }
    attachGlobalListeners();
  };

  const onTriggerFocus = (event: Event): void => {
    config.onBeforeInteract?.(event);
  };

  const onTriggerPointerOrMouseDown = (event: Event): void => {
    config.onBeforeInteract?.(event);
  };

  const onTriggerClick = (event: Event): void => {
    event.stopPropagation?.();
    config.onBeforeInteract?.(event);
    if (isDisabled || isBusy) return;
    if (isOpen) closeMenu(true);
    else openMenu();
  };

  const onTriggerKeydown = (event: Event): void => {
    const kbEvent = event as KeyboardEvent;
    if (isOpen) {
      handleOpenKeydown(kbEvent);
      return;
    }
    if (isDisabled || isBusy) return;
    if (
      kbEvent.key === "ArrowDown" ||
      kbEvent.key === "ArrowUp" ||
      kbEvent.key === "Enter" ||
      kbEvent.key === " "
    ) {
      kbEvent.preventDefault?.();
      config.onBeforeInteract?.(event);
      openMenu();
    }
  };

  trigger.addEventListener("focus", onTriggerFocus);
  trigger.addEventListener("pointerdown", onTriggerPointerOrMouseDown);
  trigger.addEventListener("mousedown", onTriggerPointerOrMouseDown);
  trigger.addEventListener("click", onTriggerClick);
  trigger.addEventListener("keydown", onTriggerKeydown);

  return {
    trigger,
    get value() {
      return currentValue;
    },
    get open() {
      return isOpen;
    },
    get options() {
      return currentOptions;
    },
    setOptions(options, selectedValue) {
      const optionsChanged = !sameOptions(currentOptions, options);
      const valueChanged = currentValue !== selectedValue;
      if (optionsChanged) {
        currentOptions = options.map((opt) => ({ ...opt }));
      }
      currentValue = selectedValue;
      syncTriggerLabel();
      if (isOpen && (optionsChanged || valueChanged)) {
        renderPopoverOptions();
        positionPopover();
      }
    },
    setDisabled(disabled) {
      isDisabled = disabled;
      trigger.disabled = disabled;
      if (disabled && isOpen) closeMenu(false);
    },
    setBusy(busy) {
      isBusy = busy;
      trigger.setAttribute("aria-busy", busy ? "true" : "false");
      if (busy && isOpen) closeMenu(false);
    },
    setAriaLabel(label) {
      trigger.setAttribute("aria-label", label);
      if (popoverEl) popoverEl.setAttribute("aria-label", label);
    },
    setTitle(title) {
      trigger.title = title;
    },
    openMenu,
    closeMenu,
    dispose() {
      disposed = true;
      closeMenu(false);
      trigger.removeEventListener("focus", onTriggerFocus);
      trigger.removeEventListener("pointerdown", onTriggerPointerOrMouseDown);
      trigger.removeEventListener("mousedown", onTriggerPointerOrMouseDown);
      trigger.removeEventListener("click", onTriggerClick);
      trigger.removeEventListener("keydown", onTriggerKeydown);
    },
  };
}
