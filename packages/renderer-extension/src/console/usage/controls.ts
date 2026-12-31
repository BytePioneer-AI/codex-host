import { h } from "../dom.js";

/**
 * Elements that survive a re-render carry `data-focus-key`; after the content is rebuilt, focus
 * returns to the element with the key that had it, so polling never steals the keyboard.
 */
export function focusKey<T extends HTMLElement>(element: T, key: string): T {
  element.dataset.focusKey = key;
  return element;
}

/** The focused element in the tree `node` lives in; the console renders inside a shadow root. */
function activeElementOf(node: Node): Element | null {
  const root = node.getRootNode() as Document | ShadowRoot;
  return root.activeElement ?? null;
}

export function rebuildKeepingFocus(container: HTMLElement, children: Array<Node | null>): void {
  const active = activeElementOf(container);
  const key =
    active instanceof HTMLElement && container.contains(active) ? active.dataset.focusKey : null;
  container.replaceChildren(...children.filter((child): child is Node => child !== null));
  if (!key) return;
  const next = [...container.querySelectorAll<HTMLElement>("[data-focus-key]")].find(
    (element) => element.dataset.focusKey === key,
  );
  next?.focus({ preventScroll: true });
}

export interface SegmentOption<T extends string> {
  value: T;
  label: string;
  title?: string;
}

interface IndicatorRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

interface SlidingOptions {
  key: string;
  activeSelector: string;
  thumbClass: string;
  mode: "pill" | "underline";
  signal?: AbortSignal;
}

/**
 * Remembers the last active indicator geometry per control key so full panel re-renders can
 * still slide smoothly from the previous tab/segment position to the new one.
 */
const slidingRectCache = new Map<string, IndicatorRect>();

function sameRect(a: IndicatorRect | undefined, b: IndicatorRect): boolean {
  if (!a) return false;
  return (
    Math.abs(a.left - b.left) < 0.5 &&
    Math.abs(a.top - b.top) < 0.5 &&
    Math.abs(a.width - b.width) < 0.5 &&
    Math.abs(a.height - b.height) < 0.5
  );
}

function measureIndicatorRect(
  container: HTMLElement,
  active: HTMLElement,
  mode: "pill" | "underline",
): IndicatorRect | null {
  const width = active.offsetWidth;
  const height = active.offsetHeight;
  if (width <= 0 || height <= 0) return null;
  let left = active.offsetLeft;
  let top = active.offsetTop;
  // Fall back to bounding rects when offsetParent is not the container itself.
  if (active.offsetParent !== container) {
    const containerRect = container.getBoundingClientRect();
    const activeRect = active.getBoundingClientRect();
    if (activeRect.width <= 0 || activeRect.height <= 0) return null;
    left = activeRect.left - containerRect.left + container.scrollLeft;
    top = activeRect.top - containerRect.top + container.scrollTop;
  }
  return mode === "underline"
    ? { left, top: top + height - 2, width, height: 2 }
    : { left, top, width, height };
}

function applyIndicatorRect(thumb: HTMLElement, rect: IndicatorRect): void {
  thumb.style.transform = `translate3d(${rect.left}px, ${rect.top}px, 0)`;
  thumb.style.width = `${rect.width}px`;
  thumb.style.height = `${rect.height}px`;
}

function prefersReducedMotion(document: Document): boolean {
  try {
    return document.defaultView?.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;
  } catch {
    return false;
  }
}

/**
 * Attaches an animated sliding highlight thumb (pill or underline) to a segmented group or tablist.
 * Supports both in-place updates (zero DOM teardown) and FLIP transitions across full re-renders,
 * including wrapped multi-row containers.
 */
export function attachSlidingIndicator(
  document: Document,
  container: HTMLElement,
  options: SlidingOptions,
): { update: (animate: boolean) => void } {
  if (options.signal?.aborted) {
    return { update: () => undefined };
  }
  const thumb = h(document, "span", {
    className: options.thumbClass,
    "aria-hidden": "true",
  });
  container.prepend(thumb);

  let rafId = 0;

  const position = (animate: boolean): void => {
    if (!container.isConnected) return;
    const active = container.querySelector<HTMLElement>(options.activeSelector);
    if (!active) {
      thumb.style.opacity = "0";
      return;
    }
    const next = measureIndicatorRect(container, active, options.mode);
    if (!next) return;

    const prev = slidingRectCache.get(options.key);
    slidingRectCache.set(options.key, next);
    container.classList.add("has-sliding-thumb");

    const shouldAnimate =
      animate && prev !== undefined && !sameRect(prev, next) && !prefersReducedMotion(document);

    if (shouldAnimate) {
      thumb.classList.remove("is-animated");
      applyIndicatorRect(thumb, prev);
      thumb.style.opacity = "1";
      // Commit start frame so the browser animates from prev to next.
      void thumb.offsetWidth;
      thumb.classList.add("is-animated");
      applyIndicatorRect(thumb, next);
      return;
    }

    thumb.classList.remove("is-animated");
    applyIndicatorRect(thumb, next);
    thumb.style.opacity = "1";
  };

  const scheduleInitial = (): void => {
    const view = document.defaultView;
    if (view?.requestAnimationFrame) {
      rafId = view.requestAnimationFrame(() => {
        rafId = 0;
        position(true);
      });
    } else {
      position(false);
    }
  };
  scheduleInitial();

  let resizeObserver: ResizeObserver | null = null;
  const ResizeObserverCtor = document.defaultView?.ResizeObserver;
  if (ResizeObserverCtor) {
    resizeObserver = new ResizeObserverCtor(() => {
      position(false);
    });
    resizeObserver.observe(container);
  }

  options.signal?.addEventListener(
    "abort",
    () => {
      if (rafId) document.defaultView?.cancelAnimationFrame?.(rafId);
      resizeObserver?.disconnect();
    },
    { once: true },
  );

  return { update: position };
}

interface LiveSegmentedHost<T extends string> extends HTMLElement {
  __segmentedUpdate?: (
    options: readonly SegmentOption<T>[],
    value: T,
    onChange: (value: T) => void,
  ) => boolean;
}

/** A row (or wrapped group) of toggle buttons where exactly one is pressed, with a sliding pill. */
export function segmented<T extends string>(
  document: Document,
  label: string,
  options: readonly SegmentOption<T>[],
  value: T,
  onChange: (value: T) => void,
  key: string,
  signal?: AbortSignal,
): HTMLElement {
  let currentValue = value;
  let currentOptions = options;
  let currentOnChange = onChange;

  const container = h(document, "div", {
    className: "console-usage-segmented",
    role: "group",
    "aria-label": label,
  }) as LiveSegmentedHost<T>;
  container.dataset.segmentedKey = key;

  const buttons: HTMLButtonElement[] = options.map((option) => {
    const item = h(
      document,
      "button",
      {
        type: "button",
        className: "console-usage-segment",
        "aria-pressed": option.value === value ? "true" : "false",
        title: option.title,
      },
      option.label,
    );
    item.dataset.segmentValue = option.value;
    item.addEventListener("click", () => {
      if (option.value === currentValue) return;
      // Refresh cached origin right before state updates so layout changes since mount stay accurate.
      const prevActive = container.querySelector<HTMLElement>('[aria-pressed="true"]');
      if (prevActive) {
        const rect = measureIndicatorRect(container, prevActive, "pill");
        if (rect) slidingRectCache.set(key, rect);
      }
      currentOnChange(option.value);
    });
    return focusKey(item, `${key}:${option.value}`);
  });
  container.append(...buttons);

  const slider = attachSlidingIndicator(document, container, {
    key,
    activeSelector: '.console-usage-segment[aria-pressed="true"]',
    thumbClass: "console-usage-segmented__thumb",
    mode: "pill",
    ...(signal ? { signal } : {}),
  });

  container.__segmentedUpdate = (nextOptions, nextValue, nextOnChange) => {
    if (nextOptions.length !== currentOptions.length) return false;
    for (let index = 0; index < nextOptions.length; index++) {
      const a = nextOptions[index]!;
      const b = currentOptions[index]!;
      if (a.value !== b.value || a.label !== b.label || a.title !== b.title) return false;
    }
    currentOptions = nextOptions;
    currentOnChange = nextOnChange;
    if (nextValue === currentValue) return true;
    currentValue = nextValue;
    for (let index = 0; index < buttons.length; index++) {
      const button = buttons[index]!;
      const opt = nextOptions[index]!;
      button.setAttribute("aria-pressed", opt.value === nextValue ? "true" : "false");
    }
    slider.update(true);
    return true;
  };

  return container;
}

/**
 * Updates an existing segmented control in place when its option list is unchanged so ongoing
 * sliding transitions are never interrupted by polling or async response re-renders.
 */
export function renderSegmentedInSlot<T extends string>(
  slot: HTMLElement,
  document: Document,
  label: string,
  options: readonly SegmentOption<T>[],
  value: T,
  onChange: (value: T) => void,
  key: string,
  signal?: AbortSignal | (() => AbortSignal),
): void {
  const existing = slot.firstElementChild as LiveSegmentedHost<T> | null;
  if (
    existing &&
    existing.dataset.segmentedKey === key &&
    existing.__segmentedUpdate?.(options, value, onChange)
  ) {
    return;
  }
  const nextSignal = typeof signal === "function" ? signal() : signal;
  rebuildKeepingFocus(slot, [
    segmented(document, label, options, value, onChange, key, nextSignal),
  ]);
}

export interface ComboOption {
  /** Opaque key; the caller maps it back to its value. */
  key: string;
  label: string;
  /** Shown under the label, such as a full path. */
  detail?: string;
}

function popupHorizontalBounds(
  element: HTMLElement,
  document: Document,
): { left: number; right: number } {
  const view = document.defaultView;
  const viewportRight = document.documentElement.clientWidth || view?.innerWidth || 0;
  let left = 0;
  let right = viewportRight;

  let current: HTMLElement | null = element.parentElement;
  while (current && current !== document.body && current !== document.documentElement) {
    const isScrollContainer =
      current.classList.contains("settings-page") ||
      (view
        ? /(auto|scroll|clip|hidden)/.test(
            `${view.getComputedStyle(current).overflowX} ${view.getComputedStyle(current).overflowY}`,
          )
        : false);
    if (isScrollContainer) {
      const rect = current.getBoundingClientRect();
      if (rect.width > 0) {
        const innerLeft = current.clientWidth > 0 ? rect.left + current.clientLeft : rect.left;
        const innerRight = current.clientWidth > 0 ? innerLeft + current.clientWidth : rect.right;
        left = Math.max(left, innerLeft);
        right = right > 0 ? Math.min(right, innerRight) : innerRight;
        break;
      }
    }
    current = current.parentElement;
  }

  return { left, right };
}

const COMBO_WINDOW_SIZE = 100;
const COMBO_BATCH_STEP = 60;
const COMBO_PREFETCH_MARGIN = 12;

interface IndexedComboOption {
  option: ComboOption;
  labelLower: string;
  detailLower: string;
}

function sameComboOptions(left: readonly ComboOption[], right: readonly ComboOption[]): boolean {
  if (left === right) return true;
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index++) {
    const a = left[index]!;
    const b = right[index]!;
    if (a.key !== b.key || a.label !== b.label || a.detail !== b.detail) return false;
  }
  return true;
}

/**
 * A button that opens a filterable list. The instance is kept across renders: `update` swaps
 * its options and value without closing an open list or losing what was typed.
 */
export class ComboBox {
  readonly element: HTMLElement;
  readonly #document: Document;
  readonly #button: HTMLButtonElement;
  readonly #popup: HTMLElement;
  readonly #search: HTMLInputElement;
  readonly #list: HTMLElement;
  readonly #onChange: (key: string) => void;
  readonly #searchLabel: string;
  readonly #emptyLabel: string;
  readonly #searchable: boolean;
  readonly #display: ((option: ComboOption) => string) | undefined;
  readonly #signal: AbortSignal;
  /** What carries keyboard focus while open: the search field, or the list itself. */
  readonly #keys: HTMLElement;
  readonly #onResize = (): void => {
    if (!this.#popup.hidden) this.#positionPopup();
  };
  #options: ComboOption[] = [];
  #searchIndex: IndexedComboOption[] = [];
  #value = "";
  #active = 0;
  #visible: ComboOption[] = [];
  #windowStart = 0;
  #windowEnd = 0;
  #rendered = new Map<number, HTMLLIElement>();
  #scrollRaf: number | null = null;
  static #ids = 0;

  constructor(
    document: Document,
    options: {
      label: string;
      searchLabel: string;
      emptyLabel: string;
      onChange: (key: string) => void;
      signal: AbortSignal;
      /** A short fixed list needs no search field; keys then go to the list. */
      searchable?: boolean;
      /** The button's text for the chosen option; its label by default. */
      display?: (option: ComboOption) => string;
    },
  ) {
    this.#document = document;
    this.#onChange = options.onChange;
    this.#searchLabel = options.searchLabel;
    this.#emptyLabel = options.emptyLabel;
    this.#searchable = options.searchable ?? true;
    this.#display = options.display;
    this.#signal = options.signal;
    this.#signal.addEventListener(
      "abort",
      () => {
        this.#cancelScrollRaf();
        this.#detachResize();
      },
      { once: true },
    );
    const id = `console-usage-combo-${++ComboBox.#ids}`;
    this.#button = h(document, "button", {
      type: "button",
      className: "console-usage-combo__button",
      "aria-haspopup": "listbox",
      "aria-expanded": "false",
      "aria-label": options.label,
    });
    this.#search = h(document, "input", {
      type: "search",
      className: "console-usage-combo__search",
      placeholder: this.#searchLabel,
      "aria-label": this.#searchLabel,
      "aria-controls": `${id}-list`,
      autocomplete: "off",
    });
    this.#list = h(document, "ul", {
      className: "console-usage-combo__list",
      role: "listbox",
      id: `${id}-list`,
      "aria-label": options.label,
      tabindex: this.#searchable ? undefined : "-1",
    });
    this.#keys = this.#searchable ? this.#search : this.#list;
    this.#popup = h(
      document,
      "div",
      {
        className: this.#searchable
          ? "console-usage-combo__popup"
          : "console-usage-combo__popup is-menu",
        hidden: true,
      },
      this.#searchable ? this.#search : null,
      this.#list,
    );
    this.element = h(
      document,
      "div",
      { className: "console-usage-combo" },
      this.#button,
      this.#popup,
    );
    this.#button.addEventListener("click", () => (this.#popup.hidden ? this.open() : this.close()));
    this.#search.addEventListener("input", () => {
      this.#active = 0;
      this.#renderList();
    });
    this.#keys.addEventListener("keydown", (event) => this.#key(event));
    this.#button.addEventListener("keydown", (event) => {
      if (event.key === "ArrowDown" && this.#popup.hidden) {
        event.preventDefault();
        this.open();
      }
    });
    this.#list.addEventListener("pointerdown", (event) => {
      if (this.#optionItemFromEvent(event)) event.preventDefault();
    });
    this.#list.addEventListener("click", (event) => {
      const item = this.#optionItemFromEvent(event);
      if (!item) return;
      const index = Number(item.dataset.index);
      if (Number.isInteger(index) && index >= 0 && index < this.#visible.length) {
        this.#choose(this.#visible[index]);
      }
    });
    this.#list.addEventListener(
      "scroll",
      () => {
        if (this.#popup.hidden || this.#scrollRaf !== null) return;
        const view = this.#document.defaultView;
        if (!view || typeof view.requestAnimationFrame !== "function") {
          this.#onListScroll();
          return;
        }
        this.#scrollRaf = view.requestAnimationFrame(() => {
          this.#scrollRaf = null;
          if (!this.#popup.hidden) this.#onListScroll();
        });
      },
      { passive: true },
    );
    document.addEventListener(
      "pointerdown",
      (event) => {
        // Inside a shadow root the event target is retargeted to the host; the path is not.
        if (!this.#popup.hidden && !event.composedPath().includes(this.element)) this.close(false);
      },
      { signal: options.signal },
    );
  }

  update(options: ComboOption[], value: string, filtered = value !== ""): void {
    const optionsChanged = !sameComboOptions(this.#options, options);
    const valueChanged = this.#value !== value;
    if (optionsChanged) {
      this.#options = options;
      this.#searchIndex = options.map((option) => ({
        option,
        labelLower: option.label.toLocaleLowerCase(),
        detailLower: option.detail ? option.detail.toLocaleLowerCase() : "",
      }));
    }
    this.#value = value;
    const current = this.#options.find((option) => option.key === value);
    const shown = current ?? this.#options[0];
    this.#button.textContent = shown ? (this.#display?.(shown) ?? shown.label) : "";
    this.#button.title = current?.detail ?? "";
    this.#button.classList.toggle("is-filtered", filtered);
    if (!this.#popup.hidden && (optionsChanged || valueChanged)) this.#renderList();
  }

  open(): void {
    this.#popup.hidden = false;
    this.#button.setAttribute("aria-expanded", "true");
    this.#search.value = "";
    this.#active = Math.max(
      0,
      this.#options.findIndex((option) => option.key === this.#value),
    );
    this.#positionPopup();
    this.#renderList();
    if (!this.#searchable) this.#positionPopup();
    const view = this.#document.defaultView;
    if (view && !this.#signal.aborted) {
      view.addEventListener("resize", this.#onResize);
    }
    this.#keys.focus({ preventScroll: true });
  }

  close(restoreFocus = true): void {
    if (this.#popup.hidden) return;
    this.#cancelScrollRaf();
    this.#detachResize();
    this.#clearPopupPosition();
    this.#popup.hidden = true;
    this.#button.setAttribute("aria-expanded", "false");
    if (restoreFocus) this.#button.focus({ preventScroll: true });
  }

  #cancelScrollRaf(): void {
    if (this.#scrollRaf !== null) {
      this.#document.defaultView?.cancelAnimationFrame(this.#scrollRaf);
      this.#scrollRaf = null;
    }
  }

  #detachResize(): void {
    this.#document.defaultView?.removeEventListener("resize", this.#onResize);
  }

  #clearPopupPosition(): void {
    this.#popup.style.left = "";
    this.#popup.style.right = "";
    this.#popup.style.maxWidth = "";
  }

  #optionItemFromEvent(event: Event): HTMLLIElement | null {
    const target = event.target;
    if (!(target instanceof Element)) return null;
    const item = target.closest<HTMLLIElement>("li[data-index]");
    return item && this.#list.contains(item) ? item : null;
  }

  #positionPopup(): void {
    this.#clearPopupPosition();
    const bounds = popupHorizontalBounds(this.element, this.#document);
    if (bounds.right <= bounds.left) return;

    const rawWidth = this.#popup.getBoundingClientRect().width || this.#popup.offsetWidth;
    if (rawWidth <= 0) return;

    const anchor = this.element.getBoundingClientRect();
    const minLeft = bounds.left;
    const maxRight = bounds.right;
    const availableWidth = Math.floor(Math.max(0, maxRight - minLeft));
    let popupWidth = rawWidth;
    if (availableWidth > 0 && rawWidth > availableWidth) {
      this.#popup.style.maxWidth = `${availableWidth}px`;
      popupWidth = availableWidth;
    }

    const fitsLeft = anchor.left >= minLeft - 0.5 && anchor.left + popupWidth <= maxRight;
    const fitsRight = anchor.right - popupWidth >= minLeft - 0.5 && anchor.right <= maxRight;

    if (this.#searchable) {
      if (fitsLeft) return;
      if (fitsRight) {
        this.#popup.style.left = "auto";
        this.#popup.style.right = "0";
        return;
      }
      const targetLeft = Math.max(minLeft, Math.min(anchor.left, maxRight - popupWidth));
      this.#popup.style.left = `${Math.floor(targetLeft - anchor.left)}px`;
      this.#popup.style.right = "auto";
      return;
    }

    if (fitsRight) return;
    if (fitsLeft) {
      this.#popup.style.left = "0";
      this.#popup.style.right = "auto";
      return;
    }
    const targetLeft = Math.max(
      minLeft,
      Math.min(anchor.right - popupWidth, maxRight - popupWidth),
    );
    this.#popup.style.left = `${Math.floor(targetLeft - anchor.left)}px`;
    this.#popup.style.right = "auto";
  }

  #choose(option: ComboOption | undefined): void {
    if (!option) return;
    this.close();
    if (option.key !== this.#value) this.#onChange(option.key);
  }

  #key(event: KeyboardEvent): void {
    if (event.isComposing || event.keyCode === 229) return;
    if (event.key === "Escape") {
      event.preventDefault();
      this.close();
    } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      if (this.#visible.length === 0) return;
      const step = event.key === "ArrowDown" ? 1 : -1;
      const next = Math.min(Math.max(this.#active + step, 0), this.#visible.length - 1);
      this.#moveActive(next);
    } else if (event.key === "Enter") {
      event.preventDefault();
      this.#choose(this.#visible[this.#active]);
    }
  }

  #createOptionElement(option: ComboOption, index: number, total: number): HTMLLIElement {
    return h(
      this.#document,
      "li",
      {
        id: `${this.#list.id}-${index}`,
        role: "option",
        "data-index": String(index),
        "aria-posinset": String(index + 1),
        "aria-setsize": String(total),
        className: index === this.#active ? "is-active" : undefined,
        "aria-selected": option.key === this.#value ? "true" : "false",
      },
      h(this.#document, "span", {}, option.label),
      option.detail
        ? h(this.#document, "small", { className: "console-muted" }, option.detail)
        : null,
    );
  }

  #appendMore(): void {
    const total = this.#visible.length;
    if (this.#windowEnd >= total) return;
    const nextEnd = Math.min(total, this.#windowEnd + COMBO_BATCH_STEP);
    const fragment = this.#document.createDocumentFragment();
    for (let index = this.#windowEnd; index < nextEnd; index++) {
      const item = this.#createOptionElement(this.#visible[index]!, index, total);
      this.#rendered.set(index, item);
      fragment.append(item);
    }
    this.#windowEnd = nextEnd;
    this.#list.append(fragment);
  }

  #prependMore(): void {
    if (this.#windowStart <= 0) return;
    const total = this.#visible.length;
    const nextStart = Math.max(0, this.#windowStart - COMBO_BATCH_STEP);
    const prevScrollHeight = this.#list.scrollHeight;
    const prevScrollTop = this.#list.scrollTop;
    const fragment = this.#document.createDocumentFragment();
    for (let index = nextStart; index < this.#windowStart; index++) {
      const item = this.#createOptionElement(this.#visible[index]!, index, total);
      this.#rendered.set(index, item);
      fragment.append(item);
    }
    this.#windowStart = nextStart;
    this.#list.prepend(fragment);
    const delta = this.#list.scrollHeight - prevScrollHeight;
    if (delta > 0) this.#list.scrollTop = prevScrollTop + delta;
  }

  #onListScroll(): void {
    if (this.#visible.length === 0) return;
    const { scrollTop, clientHeight, scrollHeight } = this.#list;
    if (this.#windowEnd < this.#visible.length && scrollTop + clientHeight >= scrollHeight - 120) {
      this.#appendMore();
    }
    if (this.#windowStart > 0 && scrollTop <= 120) {
      this.#prependMore();
    }
  }

  #moveActive(next: number): void {
    if (next === this.#active) {
      const current = this.#rendered.get(next);
      if (current) current.scrollIntoView({ block: "nearest" });
      return;
    }
    const prev = this.#active;
    this.#active = next;
    if (next < this.#windowStart || next >= this.#windowEnd) {
      this.#renderWindow();
      return;
    }
    this.#rendered.get(prev)?.classList.remove("is-active");
    if (next >= this.#windowEnd - COMBO_PREFETCH_MARGIN && this.#windowEnd < this.#visible.length) {
      this.#appendMore();
    } else if (next <= this.#windowStart + COMBO_PREFETCH_MARGIN && this.#windowStart > 0) {
      this.#prependMore();
    }
    const activeItem = this.#rendered.get(next);
    activeItem?.classList.add("is-active");
    this.#keys.setAttribute("aria-activedescendant", `${this.#list.id}-${next}`);
    activeItem?.scrollIntoView({ block: "nearest" });
  }

  #renderWindow(): void {
    const total = this.#visible.length;
    this.#rendered.clear();
    if (total === 0) {
      this.#windowStart = 0;
      this.#windowEnd = 0;
      this.#list.replaceChildren(
        h(this.#document, "li", { className: "console-usage-combo__empty" }, this.#emptyLabel),
      );
      this.#keys.removeAttribute("aria-activedescendant");
      return;
    }
    let start = 0;
    if (total > COMBO_WINDOW_SIZE && this.#active >= COMBO_WINDOW_SIZE - COMBO_PREFETCH_MARGIN) {
      start = Math.max(
        0,
        Math.min(this.#active - Math.floor(COMBO_WINDOW_SIZE / 2), total - COMBO_WINDOW_SIZE),
      );
    }
    const end = Math.min(total, start + COMBO_WINDOW_SIZE);
    this.#windowStart = start;
    this.#windowEnd = end;
    const fragment = this.#document.createDocumentFragment();
    for (let index = start; index < end; index++) {
      const item = this.#createOptionElement(this.#visible[index]!, index, total);
      this.#rendered.set(index, item);
      fragment.append(item);
    }
    this.#list.replaceChildren(fragment);
    this.#keys.setAttribute("aria-activedescendant", `${this.#list.id}-${this.#active}`);
    this.#rendered.get(this.#active)?.scrollIntoView({ block: "nearest" });
  }

  #renderList(): void {
    const query = this.#search.value.trim().toLocaleLowerCase();
    if (!query) {
      this.#visible = this.#options;
    } else {
      const matched: ComboOption[] = [];
      for (const entry of this.#searchIndex) {
        if (entry.labelLower.includes(query) || entry.detailLower.includes(query)) {
          matched.push(entry.option);
        }
      }
      this.#visible = matched;
    }
    this.#active = Math.min(this.#active, Math.max(0, this.#visible.length - 1));
    this.#renderWindow();
  }
}

export interface Column<Row> {
  key: string;
  label: string;
  /** Sort value; columns without one are not sortable. */
  sort?: (row: Row) => number | string;
  cell: (row: Row) => Node | string;
  className?: string;
  title?: string;
}

export interface DataTableSubRow {
  readonly className?: string;
  readonly cells: Readonly<Record<string, Node | string>>;
}

export interface TableState {
  sort: string;
  descending: boolean;
  expanded: boolean;
  /** Incremental visible row limit used by batched tables (such as large project lists). */
  visibleLimit?: number;
}

/**
 * A table with sortable headers that shows its first `limit` rows and folds the rest behind a
 * "N more" button (or incremental batch loader when `batchSize` is set). Its state lives with the
 * caller, so a re-render keeps it.
 */
export function dataTable<Row>(
  document: Document,
  options: {
    key: string;
    columns: Column<Row>[];
    rows: Row[];
    state: TableState;
    limit: number;
    batchSize?: number;
    sortLabel: (name: string) => string;
    moreLabel: (count: number) => string;
    moreBatchLabel?: (count: number, remaining: number) => string;
    lessLabel: string;
    onState: (state: TableState) => void;
    rowClass?: (row: Row) => string | undefined;
    /** Optional expanded child rows rendered directly beneath a parent row. */
    subRows?: (row: Row) => readonly DataTableSubRow[] | undefined;
    /** Optional unframed summary footer row keyed by column key (coss-ui Framed Table tfoot). */
    footerRow?: Readonly<Record<string, Node | string>>;
  },
): HTMLElement {
  const { columns, state } = options;
  const sortColumn = columns.find((column) => column.key === state.sort && column.sort);
  const rows = sortColumn?.sort
    ? [...options.rows].sort((left, right) => {
        const a = sortColumn.sort?.(left) ?? 0;
        const b = sortColumn.sort?.(right) ?? 0;
        const order =
          typeof a === "number" && typeof b === "number"
            ? a - b
            : String(a).localeCompare(String(b));
        return state.descending ? -order : order;
      })
    : options.rows;
  const batched = options.batchSize !== undefined && options.batchSize > 0;
  const currentLimit = batched
    ? Math.max(options.limit, state.visibleLimit ?? (state.expanded ? rows.length : options.limit))
    : state.expanded
      ? rows.length
      : options.limit;
  const shown = rows.slice(0, currentLimit);
  const hidden = rows.length - shown.length;
  const header = h(
    document,
    "tr",
    {},
    ...columns.map((column) => {
      if (!column.sort) {
        return h(
          document,
          "th",
          { scope: "col", className: column.className, title: column.title },
          column.label,
        );
      }
      const active = column.key === state.sort;
      const sort = h(
        document,
        "button",
        {
          type: "button",
          className: "console-usage-sort",
          title: column.title ?? options.sortLabel(column.label),
        },
        column.label,
        h(
          document,
          "span",
          { className: "console-usage-sort__mark", "aria-hidden": "true" },
          active ? (state.descending ? "↓" : "↑") : "↕",
        ),
      );
      sort.addEventListener("click", () =>
        options.onState({
          ...state,
          sort: column.key,
          descending: active ? !state.descending : true,
        }),
      );
      return h(
        document,
        "th",
        {
          scope: "col",
          className: column.className,
          "aria-sort": active ? (state.descending ? "descending" : "ascending") : undefined,
        },
        focusKey(sort, `${options.key}:sort:${column.key}`),
      );
    }),
  );
  const table = h(
    document,
    "table",
    { className: "console-usage-table" },
    h(document, "thead", {}, header),
    h(
      document,
      "tbody",
      {},
      ...shown.flatMap((row) => {
        const mainRow = h(
          document,
          "tr",
          { className: options.rowClass?.(row) },
          ...columns.map((column, index) =>
            h(
              document,
              index === 0 ? "th" : "td",
              { scope: index === 0 ? "row" : undefined, className: column.className },
              column.cell(row),
            ),
          ),
        );
        const children = options.subRows?.(row);
        if (!children || children.length === 0) return [mainRow];
        return [
          mainRow,
          ...children.map((sub) =>
            h(
              document,
              "tr",
              { className: sub.className },
              ...columns.map((column, index) =>
                h(
                  document,
                  index === 0 ? "th" : "td",
                  { scope: index === 0 ? "row" : undefined, className: column.className },
                  sub.cells[column.key] ?? "",
                ),
              ),
            ),
          ),
        ];
      }),
    ),
    options.footerRow && shown.length > 0
      ? h(
          document,
          "tfoot",
          {},
          h(
            document,
            "tr",
            {},
            ...columns.map((column, index) =>
              h(
                document,
                index === 0 ? "th" : "td",
                { scope: index === 0 ? "row" : undefined, className: column.className },
                options.footerRow?.[column.key] ?? "",
              ),
            ),
          ),
        )
      : null,
  );
  let footer: HTMLElement | null = null;
  if (rows.length > options.limit) {
    if (batched) {
      const actions: HTMLElement[] = [];
      if (hidden > 0) {
        const nextCount = Math.min(options.batchSize!, hidden);
        const more = focusKey(
          h(
            document,
            "button",
            { type: "button", className: "console-usage-more" },
            options.moreBatchLabel
              ? options.moreBatchLabel(nextCount, hidden)
              : options.moreLabel(hidden),
          ),
          `${options.key}:more`,
        );
        more.addEventListener("click", () =>
          options.onState({
            ...state,
            expanded: true,
            visibleLimit: Math.min(rows.length, currentLimit + nextCount),
          }),
        );
        actions.push(more);
      }
      if (shown.length > options.limit) {
        const less = focusKey(
          h(
            document,
            "button",
            { type: "button", className: "console-usage-more" },
            options.lessLabel,
          ),
          `${options.key}:less`,
        );
        less.addEventListener("click", () =>
          options.onState({ ...state, expanded: false, visibleLimit: options.limit }),
        );
        actions.push(less);
      }
      footer =
        actions.length === 1
          ? actions[0]!
          : h(document, "div", { className: "console-usage-table-actions" }, ...actions);
    } else if (hidden > 0 || state.expanded) {
      const toggle = focusKey(
        h(
          document,
          "button",
          { type: "button", className: "console-usage-more" },
          state.expanded ? options.lessLabel : options.moreLabel(hidden),
        ),
        `${options.key}:more`,
      );
      toggle.addEventListener("click", () =>
        options.onState({ ...state, expanded: !state.expanded }),
      );
      footer = toggle;
    }
  }
  return h(
    document,
    "div",
    { className: "console-usage-table-wrap" },
    h(document, "div", { className: "console-usage-table-scroll" }, table),
    footer,
  );
}

/** A tooltip card positioned beside a point inside `wrapper`, flipping to stay inside it. */
export function tooltipCard(document: Document, wrapper: HTMLElement, signal?: AbortSignal) {
  const card = h(document, "div", { className: "console-usage-tooltip", hidden: true });
  wrapper.append(card);
  let wrapWidth = 0;
  let wrapHeight = 0;
  let wrapValid = false;
  let cardWidth = 0;
  let cardHeight = 0;
  let cardValid = false;

  const invalidateWrap = (): void => {
    wrapValid = false;
  };
  const view = document.defaultView;
  let observer: ResizeObserver | null = null;
  if (typeof ResizeObserver === "function") {
    observer = new ResizeObserver(invalidateWrap);
    observer.observe(wrapper);
  }
  view?.addEventListener("resize", invalidateWrap);
  const dispose = (): void => {
    observer?.disconnect();
    observer = null;
    view?.removeEventListener("resize", invalidateWrap);
  };
  signal?.addEventListener("abort", dispose, { once: true });

  const position = (x: number, y: number): void => {
    if (!wrapValid) {
      const box = wrapper.getBoundingClientRect();
      wrapWidth = box.width;
      wrapHeight = box.height;
      wrapValid = wrapWidth > 0 || wrapHeight > 0;
    }
    if (!cardValid) {
      cardWidth = card.offsetWidth;
      cardHeight = card.offsetHeight;
      cardValid = cardWidth > 0 || cardHeight > 0;
    }
    const gap = 14;
    const left = wrapWidth - x - gap >= cardWidth ? x + gap : Math.max(0, x - gap - cardWidth);
    const top = Math.max(0, Math.min(y, wrapHeight - cardHeight));
    card.style.transform = `translate3d(${left}px, ${top}px, 0)`;
  };

  return {
    show(children: Node[], x: number, y = 0): void {
      card.replaceChildren(...children);
      card.hidden = false;
      cardValid = false;
      position(x, y);
    },
    move(x: number, y = 0): void {
      if (card.hidden) return;
      position(x, y);
    },
    hide(): void {
      card.hidden = true;
    },
    invalidate: invalidateWrap,
    dispose,
  };
}

export function tooltipLine(
  document: Document,
  label: string,
  value: string,
  options: { strong?: boolean; swatch?: string } = {},
): HTMLElement {
  const name = h(document, "span", { className: "console-usage-tooltip__name" });
  if (options.swatch) {
    const swatch = h(document, "i", { className: "console-usage-swatch", "aria-hidden": "true" });
    swatch.style.background = options.swatch;
    name.append(swatch);
  }
  name.append(label);
  return h(
    document,
    "div",
    {
      className: options.strong
        ? "console-usage-tooltip__row is-strong"
        : "console-usage-tooltip__row",
    },
    name,
    h(document, "span", {}, value),
  );
}
