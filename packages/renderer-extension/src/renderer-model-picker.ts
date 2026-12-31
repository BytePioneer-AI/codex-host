import {
  catalogModelForRef,
  harnessModelRefFromKey,
  harnessModelRefKey,
  sameHarnessModelRef,
} from "@codexhost/shared-contracts";
import createElement from "lucide/dist/esm/createElement.mjs";
import CircleAlert from "lucide/dist/esm/icons/circle-alert.mjs";
import RefreshCw from "lucide/dist/esm/icons/refresh-cw.mjs";
import {
  mountRendererModelFastControl,
  type RendererModelFastControl,
} from "./renderer-model-fast-control.js";
import type {
  HarnessModelCatalog,
  HarnessModelRef,
  HarnessThinkingOption,
  HarnessThinkingOptionId,
} from "@codexhost/shared-contracts";

import {
  rendererModelPickerMainMenuPlacement,
  rendererModelPickerModelMenuPlacement,
  rendererModelPickerStandaloneModelMenuPlacement,
  RENDERER_MODEL_PICKER_MAIN_MENU_WIDTH,
  RENDERER_MODEL_PICKER_MODEL_MENU_MAX_HEIGHT,
} from "./renderer-model-picker-positioning.js";
import {
  applyRendererTriggerChipSqueezeRoot,
  applyRendererTriggerChipSqueezeTrigger,
  ensureRendererTriggerChipStyle,
  rendererModelTriggerMaxWidth,
  TRIGGER_CHIP_CLASS,
} from "./renderer-trigger-chip-style.js";

import { rendererHarnessMessages } from "./renderer-harness-localization.js";
import {
  modelFavoritesPending,
  readModelFavorites,
  writeModelFavorites,
} from "./renderer-model-favorites.js";
import {
  HARNESS_PREFERENCES_UPDATED_EVENT,
  rendererHarnessPreferenceGeneration,
} from "./renderer-harness-preferences.js";
import { createModelFavoriteIcon, ensureModelOptionStyle } from "./renderer-model-option-style.js";
import {
  mountRendererModelSelectionNotice,
  type RendererModelSelectionNotice,
} from "./renderer-model-selection-notice.js";
import type { RendererSettingsLocale } from "./settings/localization.js";

const MENU_CLASSES =
  "fixed z-50 overflow-hidden rounded-xl bg-token-dropdown-background/90 text-token-foreground shadow-lg backdrop-blur-xl";

const SEARCH_INPUT_CLASSES =
  "mb-1 w-full shrink-0 rounded-lg border border-token-border bg-token-dropdown-background/95 px-2 py-1.5 text-sm text-token-foreground outline-none placeholder:text-token-text-tertiary disabled:cursor-not-allowed disabled:opacity-40";

const OPTION_CLASSES =
  "flex w-full cursor-interaction items-center gap-2 rounded-lg px-2 py-2 text-left text-sm text-token-foreground outline-none enabled:hover:bg-token-list-hover-background enabled:active:bg-token-foreground/15 disabled:cursor-not-allowed disabled:opacity-40";

const HEADING_CLASSES = "px-2 pb-1 pt-1.5 text-sm text-token-text-tertiary";
const MODEL_SCROLLBAR_STYLE_ATTRIBUTE = "data-codexhost-model-picker-scrollbar";

export interface RendererModelControlView {
  status: "idle" | "waitingForAdapter" | "loading" | "ready" | "selecting" | "empty" | "error";
  refreshing?: boolean;
  catalog?: HarnessModelCatalog;
  selected?: HarnessModelRef;
  selectedThinkingOptionId?: HarnessThinkingOptionId;
  resolvedModelLabel?: string;
  modelSelectionSupported?: boolean;
  thinkingSelectionSupported?: boolean;
  error?: string;
  /**
   * Which user choice Host rejected. Set only for a rejected Model or Thinking
   * selection, never when the catalog or Thread inspection failed to load.
   */
  selectionRejected?: "model" | "thinking";
  /** Unique per rejection, so repeating a rejected choice shows its notice again. */
  selectionErrorId?: number;
}

export interface RendererModelPickerPresentation {
  modelLabel: string;
  thinkingLabel?: string;
  resolvedModelLabel?: string;
  thinkingOptions: HarnessThinkingOption[];
  showThinkingSection: boolean;
  thinkingSelectionEnabled: boolean;
}

interface ModelOptionControl {
  row: HTMLElement;
  favorite: HTMLButtonElement;
  label: string;
  button: HTMLButtonElement;
  check: HTMLElement;
  searchText: string;
}

interface ThinkingOptionControl {
  button: HTMLButtonElement;
  check: HTMLElement;
}

export interface RendererModelPickerControl {
  root: HTMLElement;
  fast: RendererModelFastControl;
  trigger: HTMLButtonElement;
  label: HTMLElement;
  thinkingLabel: HTMLElement;
  errorMark: HTMLElement;
  selectionNotice: RendererModelSelectionNotice;
  /** Newest `selectionErrorId` this control has presented (or skipped while its menu was open). */
  lastSelectionErrorId: number;
  menu: HTMLElement;
  modelMenu: HTMLElement;
  modelButton: HTMLButtonElement;
  modelHeading: HTMLElement;
  refreshButton?: HTMLButtonElement;
  searchInput: HTMLInputElement;
  searchEmpty: HTMLElement;
  harnessId: string;
  favorites: Set<string>;
  options: Map<string, ModelOptionControl>;
  thinkingOptions: Map<string, ThinkingOptionControl>;
  close(): void;
  dispose(): void;
}

interface PickerRenderCache {
  modelButtonLabel?: HTMLSpanElement | undefined;
  thinkingHeading?: HTMLElement | undefined;
  modelsRef?: HarnessModelCatalog["models"] | undefined;
  modelsSignature?: string | undefined;
  catalogSignature?: string | undefined;
  favoritesOrderKey?: string | undefined;
  selectedModelKey?: string | null | undefined;
  lastModelSelectionDisabled?: boolean | undefined;
}

const pickerRenderCache = new WeakMap<RendererModelPickerControl, PickerRenderCache>();

function getPickerCache(control: RendererModelPickerControl): PickerRenderCache {
  let cache = pickerRenderCache.get(control);
  if (!cache) {
    cache = {};
    pickerRenderCache.set(control, cache);
  }
  return cache;
}

// A Composer remount inherits its previous Model view. New controls start from
// the newest rejection already presented, so a remount never replays a notice.
let latestPresentedSelectionErrorId = 0;

function popoverOpen(menu: HTMLElement): boolean {
  return menu.matches(":popover-open");
}

function ensureModelScrollbarStyle(ownerDocument: Document): void {
  if (ownerDocument.querySelector(`style[${MODEL_SCROLLBAR_STYLE_ATTRIBUTE}]`)) return;
  const style = ownerDocument.createElement("style");
  style.setAttribute(MODEL_SCROLLBAR_STYLE_ATTRIBUTE, "true");
  style.textContent = `
    [data-codexhost-model-scrollable] {
      scrollbar-width: thin;
      scrollbar-color: rgba(255, 255, 255, 0.28) transparent;
    }
    [data-codexhost-model-scrollable]::-webkit-scrollbar {
      width: 6px;
      height: 6px;
    }
    [data-codexhost-model-scrollable]::-webkit-scrollbar-track {
      background: transparent;
    }
    [data-codexhost-model-scrollable]::-webkit-scrollbar-thumb {
      min-height: 28px;
      border: 1px solid transparent;
      border-radius: 999px;
      background: rgba(255, 255, 255, 0.28);
      background-clip: padding-box;
    }
    [data-codexhost-model-scrollable]::-webkit-scrollbar-thumb:hover {
      background: rgba(255, 255, 255, 0.42);
      background-clip: padding-box;
    }
    [data-codexhost-model-scrollable]::-webkit-scrollbar-button {
      display: none;
      width: 0;
      height: 0;
    }
    [data-codexhost-refresh-models] {
      display: inline-grid;
      place-items: center;
      width: 28px;
      height: 28px;
      padding: 0;
      border: 0;
      border-radius: 6px;
      background: transparent;
      color: inherit;
      cursor: pointer;
    }
    [data-codexhost-refresh-models]:hover:not([aria-disabled="true"]) {
      background: var(--color-list-hover-background, color-mix(in srgb, currentColor 10%, transparent));
    }
    [data-codexhost-refresh-models]:focus-visible {
      outline: 2px solid currentColor;
      outline-offset: -2px;
    }
    [data-codexhost-refresh-models][aria-disabled="true"] {
      cursor: default;
      opacity: 0.65;
    }
    [data-codexhost-refresh-models][data-refreshing] > span {
      display: inline-flex;
      animation: codexhost-model-refresh-spin 0.9s linear infinite;
    }
    @keyframes codexhost-model-refresh-spin {
      to { transform: rotate(360deg); }
    }
    @media (prefers-reduced-motion: reduce) {
      [data-codexhost-refresh-models][data-refreshing] > span { animation: none; }
    }
  `;
  (ownerDocument.head ?? ownerDocument.documentElement).append(style);
}

export function thinkingOptionsForModel(
  catalog: HarnessModelCatalog | undefined,
  selected: HarnessModelRef | undefined,
): HarnessThinkingOption[] {
  const supported = catalogModelForRef(catalog, selected)?.supportedThinkingOptionIds;
  if (!supported) return [];
  return catalog?.thinkingOptions.filter((option) => supported.includes(option.id)) ?? [];
}

export function isRendererModelPickerDisabled(view: RendererModelControlView): boolean {
  if (
    view.status === "waitingForAdapter" ||
    view.status === "loading" ||
    view.status === "selecting" ||
    view.status === "empty" ||
    view.catalog === undefined
  ) {
    return true;
  }
  return (
    view.modelSelectionSupported === false &&
    !rendererModelPickerPresentation(view).showThinkingSection
  );
}

/**
 * A first load that failed has no catalog to open. The trigger stays pressable
 * and retries that load instead, so the Composer is not left without a Model.
 */
export function canRetryRendererModelCatalog(view: RendererModelControlView): boolean {
  return view.status === "error" && view.catalog === undefined && view.refreshing !== true;
}

export function shouldCloseRendererModelPicker(view: RendererModelControlView): boolean {
  return isRendererModelPickerDisabled(view) && view.status !== "selecting";
}

function isTransientPickerState(view: RendererModelControlView): boolean {
  return view.status === "idle" || view.status === "loading";
}

/**
 * A rejected selection reverts the trigger to the confirmed choice, so the label
 * alone looks unchanged. Mark the trigger until the next selection or reload.
 */
export function rendererModelSelectionFailed(view: RendererModelControlView): boolean {
  return view.status === "error" && view.selectionRejected !== undefined && Boolean(view.error);
}

/** Only a rejection newer than the last presented one opens the notice; re-renders never do. */
export function shouldOpenRendererModelSelectionNotice(
  view: RendererModelControlView,
  lastPresentedErrorId: number,
): view is RendererModelControlView & { selectionErrorId: number } {
  return (
    rendererModelSelectionFailed(view) &&
    view.selectionErrorId !== undefined &&
    view.selectionErrorId > lastPresentedErrorId
  );
}

export function rendererModelSelectionNoticeContent(
  view: RendererModelControlView,
  locale: RendererSettingsLocale = "en",
): { heading: string; message: string } {
  const messages = rendererHarnessMessages(locale);
  return {
    heading:
      view.selectionRejected === "thinking"
        ? messages.thinkingSelectionRejected
        : messages.modelSelectionRejected,
    message: view.error ?? "",
  };
}

export function rendererModelPickerPresentation(
  view: RendererModelControlView,
): RendererModelPickerPresentation {
  const selectedModel = catalogModelForRef(view.catalog, view.selected);
  const thinkingOptions =
    view.thinkingSelectionSupported === false
      ? []
      : thinkingOptionsForModel(view.catalog, view.selected);
  const selectedThinking = thinkingOptions.find(({ id }) => id === view.selectedThinkingOptionId);
  const showThinkingSection =
    thinkingOptions.length > 0 &&
    !(thinkingOptions.length === 1 && thinkingOptions[0]?.id === "off");
  const resolvedModelLabel = view.resolvedModelLabel ?? selectedModel?.resolvedModelLabel;
  let modelLabel = "Select model";
  if (selectedModel) modelLabel = selectedModel.label;
  else if (view.status === "waitingForAdapter" || view.status === "loading") {
    modelLabel = "Loading models...";
  } else if (view.status === "selecting") modelLabel = "Selecting...";
  else if (view.status === "empty") modelLabel = "No models";
  else if (view.status === "error") modelLabel = "Models unavailable";
  return {
    modelLabel,
    ...(resolvedModelLabel && resolvedModelLabel !== modelLabel ? { resolvedModelLabel } : {}),
    thinkingOptions,
    showThinkingSection,
    thinkingSelectionEnabled: thinkingOptions.length > 1,
    ...(showThinkingSection && selectedThinking ? { thinkingLabel: selectedThinking.label } : {}),
  };
}

function positionMainMenu(control: RendererModelPickerControl): void {
  const triggerRect = control.trigger.getBoundingClientRect();
  const placement = rendererModelPickerMainMenuPlacement(
    triggerRect,
    { width: window.innerWidth, height: window.innerHeight },
    RENDERER_MODEL_PICKER_MAIN_MENU_WIDTH,
  );
  control.menu.style.setProperty("width", `${placement.width}px`, "important");
  control.menu.style.left = `${placement.left}px`;
  control.menu.style.maxWidth = `${placement.width}px`;
  control.menu.style.right = "auto";
  control.menu.style.top = "auto";
  control.menu.style.bottom = `${placement.bottom}px`;
}

function positionAdvancedMenus(control: RendererModelPickerControl): void {
  positionMainMenu(control);
  if (popoverOpen(control.modelMenu)) positionModelMenu(control);
}

function positionModelMenu(control: RendererModelPickerControl, standalone = false): void {
  const anchorRect = standalone
    ? control.trigger.getBoundingClientRect()
    : control.menu.getBoundingClientRect();
  const placement = standalone
    ? rendererModelPickerStandaloneModelMenuPlacement(anchorRect, {
        width: window.innerWidth,
        height: window.innerHeight,
      })
    : rendererModelPickerModelMenuPlacement(anchorRect, {
        width: window.innerWidth,
        height: window.innerHeight,
      });
  control.modelMenu.style.setProperty("width", `${placement.width}px`, "important");
  control.modelMenu.style.left = `${placement.left}px`;
  control.modelMenu.style.maxWidth = `${placement.width}px`;
  control.modelMenu.style.maxHeight = `${placement.maxHeight}px`;
  control.modelMenu.style.right = "auto";
  control.modelMenu.style.top = placement.top === undefined ? "auto" : `${placement.top}px`;
  control.modelMenu.style.bottom =
    placement.bottom === undefined ? "auto" : `${placement.bottom}px`;
}

export function syncRendererModelTriggerClass(control: RendererModelPickerControl): void {
  // Keep codexhost controls independent from Codex's private utility classes.
  // Codex can rename or remove those between Desktop releases; our own
  // `TRIGGER_CHIP_CLASS` chrome (see renderer-trigger-chip-style.ts) does not.
  control.trigger.className = TRIGGER_CHIP_CLASS;
  applyRendererTriggerChipSqueezeTrigger(control.trigger);
  applyRendererTriggerChipSqueezeRoot(control.root, rendererModelTriggerMaxWidth());
}

function createCheck(): HTMLElement {
  const check = document.createElement("span");
  check.textContent = "\u2713";
  check.setAttribute("aria-hidden", "true");
  check.className = "w-4 shrink-0 text-token-text-secondary";
  check.style.width = "16px";
  check.style.flex = "none";
  return check;
}

function createHeading(text: string): HTMLElement {
  const heading = document.createElement("div");
  heading.textContent = text;
  heading.className = HEADING_CLASSES;
  heading.setAttribute("role", "presentation");
  return heading;
}

export function syncRendererLabelText(
  element: { textContent: string | null },
  text: string,
): boolean {
  if (element.textContent === text) return false;
  element.textContent = text;
  return true;
}

function applyModelSearchFilter(control: RendererModelPickerControl): void {
  const query = control.searchInput.value.trim().toLowerCase();
  let visibleCount = 0;
  for (const option of control.options.values()) {
    const matches = query.length === 0 || option.searchText.includes(query);
    option.row.hidden = !matches;
    option.row.style.display = matches ? "flex" : "none";
    if (matches) visibleCount += 1;
  }
  control.searchEmpty.hidden = query.length === 0 || visibleCount > 0;
}

function syncFavorite(option: ModelOptionControl, favorite: boolean): void {
  const pressed = String(favorite);
  if (option.favorite.getAttribute("aria-pressed") === pressed) return;
  option.favorite.setAttribute("aria-pressed", pressed);
  const label = `${favorite ? "Unfavorite" : "Favorite"} ${option.label}`;
  option.favorite.setAttribute("aria-label", label);
  option.favorite.title = label;
}

function favoritesOrderKey(control: RendererModelPickerControl, pending: boolean): string {
  const sorted = [...control.favorites].sort();
  return `${pending ? 1 : 0}:${control.options.size}:${sorted.join("\0")}`;
}

function orderModelFavorites(control: RendererModelPickerControl): void {
  const cache = getPickerCache(control);
  const pending = modelFavoritesPending(control.harnessId);
  const key = favoritesOrderKey(control, pending);
  if (cache.favoritesOrderKey === key) return;
  cache.favoritesOrderKey = key;

  // Map iteration preserves the Harness catalog order within each partition.
  let cursor: ChildNode | null = control.searchEmpty.nextSibling;
  for (const favorite of [true, false]) {
    for (const [id, option] of control.options) {
      const isFavorite = control.favorites.has(id);
      if (favorite) {
        syncFavorite(option, isFavorite);
        if (option.favorite.disabled !== pending) option.favorite.disabled = pending;
      }
      if (isFavorite === favorite) {
        if (option.row === cursor) {
          cursor = cursor.nextSibling;
        } else {
          control.modelMenu.insertBefore(option.row, cursor);
        }
      }
    }
  }
}

export function mountRendererModelPicker(
  composerId: string,
  onSelectModel: (modelId: string) => void,
  onSelectThinking: (thinkingOptionId: string) => void,
  onRefreshModels?: () => void,
): RendererModelPickerControl {
  ensureRendererTriggerChipStyle(document);
  ensureModelOptionStyle(document);

  const root = document.createElement("div");
  root.setAttribute("data-codexhost-model-control", composerId);
  root.className = "relative min-w-0";
  root.style.display = "none";
  applyRendererTriggerChipSqueezeRoot(root, rendererModelTriggerMaxWidth());

  const fast = mountRendererModelFastControl(document, onSelectModel);
  const trigger = document.createElement("button");
  trigger.type = "button";
  trigger.setAttribute("aria-haspopup", "menu");
  trigger.setAttribute("aria-expanded", "false");
  trigger.setAttribute("data-state", "closed");
  trigger.style.height = "28px";
  trigger.style.padding = "0 8px";
  trigger.style.gap = "4px";
  trigger.style.font = "400 13px/18px system-ui, sans-serif";
  trigger.style.letterSpacing = "0";
  trigger.className = TRIGGER_CHIP_CLASS;
  applyRendererTriggerChipSqueezeTrigger(trigger);

  const label = document.createElement("span");
  label.style.color = "inherit";
  label.style.flex = "1 1 auto";
  label.style.minWidth = "0";
  label.style.overflow = "hidden";
  label.style.textOverflow = "ellipsis";
  label.style.whiteSpace = "nowrap";

  const thinkingLabel = document.createElement("span");
  thinkingLabel.dataset.codexhostModelThinking = "";
  thinkingLabel.style.color = "var(--color-text-tertiary, #8f8f8f)";
  thinkingLabel.style.flex = "0 1 auto";
  thinkingLabel.style.maxWidth = "72px";
  thinkingLabel.style.overflow = "hidden";
  thinkingLabel.style.textOverflow = "ellipsis";
  thinkingLabel.style.whiteSpace = "nowrap";
  thinkingLabel.hidden = true;

  const errorMark = document.createElement("span");
  // Visibility is set in render together with `hidden`: an inline display would
  // otherwise override the hidden attribute.
  errorMark.style.display = "none";
  errorMark.style.flex = "none";
  errorMark.style.alignItems = "center";
  errorMark.style.color = "var(--color-text-danger, #c2413b)";
  errorMark.hidden = true;
  errorMark.append(
    createElement(CircleAlert, {
      width: 14,
      height: 14,
      "aria-hidden": "true",
      focusable: "false",
      "stroke-width": 1.8,
    }),
  );

  trigger.append(label, thinkingLabel, errorMark);
  const selectionNotice = mountRendererModelSelectionNotice(trigger);

  const menu = document.createElement("div");
  menu.id = `${composerId}-model-menu`;
  menu.setAttribute("role", "menu");
  menu.setAttribute("aria-label", "Model and Thinking");
  // The Model submenu is a separate top-layer popover appended to the document,
  // so an `auto` popover here would light-dismiss whenever the search input or
  // a model option inside that submenu receives a pointer. Dismissal is handled
  // manually (onDocumentPointerDown / onDocumentKeyDown) instead.
  menu.setAttribute("popover", "manual");
  menu.className = MENU_CLASSES;
  menu.style.position = "fixed";
  menu.style.inset = "auto";
  menu.style.margin = "0";
  menu.style.padding = "4px";
  menu.style.border = "0";
  menu.style.contain = "layout style";
  trigger.setAttribute("aria-controls", menu.id);

  const modelButton = document.createElement("button");
  modelButton.type = "button";
  modelButton.dataset.openModelMenu = "true";
  modelButton.setAttribute("role", "menuitem");
  modelButton.setAttribute("aria-haspopup", "menu");
  modelButton.setAttribute("aria-expanded", "false");
  modelButton.className = OPTION_CLASSES;

  const modelMenu = document.createElement("div");
  modelMenu.id = `${composerId}-model-submenu`;
  modelMenu.setAttribute("role", "menu");
  modelMenu.setAttribute("popover", "manual");
  modelMenu.className = MENU_CLASSES;
  modelMenu.dataset.codexhostModelScrollable = "true";
  ensureModelScrollbarStyle(document);
  modelMenu.style.position = "fixed";
  modelMenu.style.inset = "auto";
  modelMenu.style.margin = "0";
  modelMenu.style.padding = "4px";
  modelMenu.style.border = "0";
  modelMenu.style.maxHeight = `min(${RENDERER_MODEL_PICKER_MODEL_MENU_MAX_HEIGHT}px, 60vh)`;
  modelMenu.style.overflowY = "auto";
  modelMenu.style.contain = "layout style";
  modelButton.setAttribute("aria-controls", modelMenu.id);

  const options = new Map<string, ModelOptionControl>();
  const thinkingOptions = new Map<string, ThinkingOptionControl>();
  const searchInput = document.createElement("input");
  searchInput.type = "search";
  searchInput.placeholder = "Search models";
  searchInput.setAttribute("aria-label", "Search models");
  searchInput.autocomplete = "off";
  searchInput.spellcheck = false;
  searchInput.className = SEARCH_INPUT_CLASSES;
  const header = document.createElement("div");
  header.style.position = "sticky";
  header.style.top = "-4px";
  header.style.zIndex = "2";
  header.style.margin = "-4px";
  header.style.padding = "4px";
  header.style.backgroundColor = "Canvas";
  const headerRow = document.createElement("div");
  headerRow.style.display = "flex";
  headerRow.style.alignItems = "center";
  headerRow.style.justifyContent = "space-between";
  const modelHeading = createHeading("");
  headerRow.append(modelHeading);
  const refreshButton = onRefreshModels ? document.createElement("button") : undefined;
  if (refreshButton) {
    refreshButton.type = "button";
    refreshButton.dataset.codexhostRefreshModels = "";
    const icon = document.createElement("span");
    icon.style.display = "inline-flex";
    icon.append(createElement(RefreshCw, { width: 14, height: 14, "aria-hidden": "true" }));
    headerRow.append(refreshButton);
    refreshButton.append(icon);
  }
  header.append(headerRow, searchInput);
  const searchEmpty = document.createElement("div");
  searchEmpty.dataset.codexhostModelSearchEmpty = "true";
  searchEmpty.textContent = "No matching models";
  searchEmpty.className = "block px-2 py-2 text-sm text-token-text-tertiary";
  searchEmpty.hidden = true;
  const onSearchInput = (): void => applyModelSearchFilter(control);
  searchInput.addEventListener("input", onSearchInput);
  // The search box lives in an injected popover. The harness's global keydown
  // and focus handling must never see keystrokes typed here, or it refocuses
  // the composer and yanks the cursor out of the box. Silence these events at
  // the input so they do not bubble to the harness (React event delegation).
  const silencedEventTypes = [
    "keydown",
    "keypress",
    "keyup",
    "beforeinput",
    "input",
    "compositionstart",
    "compositionupdate",
    "compositionend",
    "change",
  ] as const;
  const silenceForHarness = (event: Event): void => {
    event.stopPropagation();
  };
  for (const type of silencedEventTypes) {
    searchInput.addEventListener(type, silenceForHarness);
  }
  // Safety net: if the harness still manages to steal focus to the composer
  // (e.g. via an earlier capture-phase listener), pull the cursor back into the
  // search box as long as the submenu remains open.
  let searchRefocusFrame: number | undefined;
  const onSearchBlur = (event: FocusEvent): void => {
    if (
      !popoverOpen(modelMenu) ||
      (event.relatedTarget instanceof Node && modelMenu.contains(event.relatedTarget))
    )
      return;
    const active = document.activeElement;
    const movedToComposer =
      active === document.body ||
      (active instanceof Element &&
        (active.matches('textarea, [contenteditable="true"], [role="textbox"]') ||
          active.closest('textarea, [contenteditable="true"], [role="textbox"]') !== null));
    if (!movedToComposer) return;
    if (searchRefocusFrame !== undefined) cancelAnimationFrame(searchRefocusFrame);
    searchRefocusFrame = requestAnimationFrame(() => {
      searchRefocusFrame = undefined;
      // A legitimate move to a model/favorite button may complete after blur.
      // Do not steal focus back from that control on the next animation frame.
      if (
        popoverOpen(modelMenu) &&
        searchInput.isConnected &&
        !searchInput.hidden &&
        !modelMenu.contains(document.activeElement)
      )
        searchInput.focus();
    });
  };
  searchInput.addEventListener("blur", onSearchBlur);
  const closeModelMenu = (): void => {
    if (popoverOpen(modelMenu)) modelMenu.hidePopover();
    modelButton.setAttribute("aria-expanded", "false");
    if (searchInput.value !== "") {
      searchInput.value = "";
      applyModelSearchFilter(control);
    }
  };
  const pickerOpen = (): boolean => popoverOpen(menu) || popoverOpen(modelMenu);
  const close = (): void => {
    closeModelMenu();
    if (popoverOpen(menu)) menu.hidePopover();
  };
  const openModelMenu = (standalone = false): void => {
    if (modelButton.disabled || (!standalone && !popoverOpen(menu)) || popoverOpen(modelMenu)) {
      return;
    }
    control.favorites = readModelFavorites(control.harnessId);
    orderModelFavorites(control);
    modelMenu.scrollTop = 0;
    modelMenu.showPopover();
    positionModelMenu(control, standalone);
    modelButton.setAttribute("aria-expanded", "true");
  };
  const open = (): void => {
    if (trigger.disabled || pickerOpen()) return;
    selectionNotice.hide();
    if (control.thinkingOptions.size === 0) {
      openModelMenu(true);
      return;
    }
    menu.showPopover();
    positionAdvancedMenus(control);
  };
  const onTriggerClick = (): void => {
    if (trigger.hasAttribute("data-codexhost-retry-models")) {
      onRefreshModels?.();
      return;
    }
    if (pickerOpen()) close();
    else open();
  };
  const onToggle = (): void => {
    const openState = popoverOpen(menu);
    trigger.setAttribute("aria-expanded", String(openState || popoverOpen(modelMenu)));
    trigger.setAttribute("data-state", openState ? "open" : "closed");
    if (!openState) closeModelMenu();
  };
  const onModelToggle = (): void => {
    const openState = popoverOpen(modelMenu);
    modelButton.setAttribute("aria-expanded", String(openState));
    trigger.setAttribute("aria-expanded", String(openState || popoverOpen(menu)));
    trigger.setAttribute("data-state", openState || popoverOpen(menu) ? "open" : "closed");
  };
  const onRootClick = (event: MouseEvent): void => {
    const target =
      event.target instanceof Element ? event.target.closest<HTMLButtonElement>("button") : null;
    if (target?.dataset.openModelMenu) {
      if (modelButton.disabled) return;
      openModelMenu();
      if (!searchInput.hidden) searchInput.focus();
      else (refreshButton ?? control.options.values().next().value?.button)?.focus();
      return;
    }
    if (target?.dataset.thinkingOptionId) {
      close();
      trigger.focus();
      onSelectThinking(target.dataset.thinkingOptionId);
    }
  };
  const onModelMenuClick = (event: MouseEvent): void => {
    if (searchRefocusFrame !== undefined) {
      cancelAnimationFrame(searchRefocusFrame);
      searchRefocusFrame = undefined;
    }
    if (refreshButton && event.target instanceof Node && refreshButton.contains(event.target)) {
      event.stopPropagation();
      if (refreshButton.getAttribute("aria-disabled") !== "true") onRefreshModels?.();
      return;
    }
    const favoriteButton =
      event.target instanceof Element
        ? event.target.closest<HTMLButtonElement>("button[data-favorite-model-id]")
        : null;
    const favoriteId = favoriteButton?.dataset.favoriteModelId;
    if (favoriteId) {
      if (modelFavoritesPending(control.harnessId)) return;
      event.stopPropagation();
      control.favorites = readModelFavorites(control.harnessId);
      if (control.favorites.has(favoriteId)) control.favorites.delete(favoriteId);
      else control.favorites.add(favoriteId);
      const focused = document.activeElement;
      const generation = rendererHarnessPreferenceGeneration();
      const restoreFocus = (): void => {
        if (generation !== rendererHarnessPreferenceGeneration() || !popoverOpen(modelMenu)) return;
        if (
          focused instanceof HTMLButtonElement &&
          focused.isConnected &&
          !focused.disabled &&
          modelMenu.contains(focused) &&
          (document.activeElement === document.body || document.activeElement === focused)
        )
          focused.focus({ preventScroll: true });
      };
      void writeModelFavorites(control.harnessId, control.favorites)
        .catch(() => {})
        .finally(restoreFocus);
      orderModelFavorites(control);
      // Confirmation reorders rows and re-enables the star; retain keyboard focus
      // only when the user has not moved to another control or connection.
      restoreFocus();
      modelMenu.scrollTop = 0;
      return;
    }
    const target =
      event.target instanceof Element
        ? event.target.closest<HTMLButtonElement>("button[data-model-id]")
        : null;
    if (!target?.dataset.modelId) return;
    close();
    trigger.focus();
    onSelectModel(target.dataset.modelId);
  };
  const onModelHover = (): void => openModelMenu();
  const onDocumentPointerDown = (event: PointerEvent): void => {
    if (!popoverOpen(menu) && !popoverOpen(modelMenu)) return;
    const target = event.target instanceof Node ? event.target : null;
    if (target && (root.contains(target) || menu.contains(target) || modelMenu.contains(target))) {
      return;
    }
    close();
  };
  const onDocumentKeyDown = (event: KeyboardEvent): void => {
    if (event.key !== "Escape") return;
    if (!popoverOpen(menu) && !popoverOpen(modelMenu)) return;
    event.preventDefault();
    close();
    trigger.focus();
  };
  const onViewportChange = (): void => {
    if (popoverOpen(menu)) positionAdvancedMenus(control);
    else if (popoverOpen(modelMenu)) positionModelMenu(control, true);
  };
  trigger.addEventListener("click", onTriggerClick);
  menu.addEventListener("toggle", onToggle);
  modelMenu.addEventListener("toggle", onModelToggle);
  modelButton.addEventListener("mouseenter", onModelHover);
  menu.addEventListener("click", onRootClick);
  modelMenu.addEventListener("click", onModelMenuClick);
  document.addEventListener("pointerdown", onDocumentPointerDown, true);
  document.addEventListener("keydown", onDocumentKeyDown, true);
  window.addEventListener("resize", onViewportChange);
  window.addEventListener("scroll", onViewportChange, true);
  // Keep both popovers in the document viewport's coordinate space. The native
  // composer toolbar can be affected by browser zoom or a transformed ancestor;
  // portaling the menus prevents fixed-position coordinates from being resolved
  // in that local coordinate space.
  root.append(trigger);
  document.body.append(menu, modelMenu);
  modelMenu.append(header, searchEmpty);

  const control: RendererModelPickerControl = {
    root,
    fast,
    trigger,
    label,
    thinkingLabel,
    errorMark,
    selectionNotice,
    lastSelectionErrorId: latestPresentedSelectionErrorId,
    menu,
    modelMenu,
    modelButton,
    modelHeading,
    ...(refreshButton ? { refreshButton } : {}),
    searchInput,
    searchEmpty,
    harnessId: "",
    favorites: new Set(),
    options,
    thinkingOptions,
    close,
    dispose() {
      close();
      selectionNotice.dispose();
      fast.dispose();
      trigger.removeEventListener("click", onTriggerClick);
      menu.removeEventListener("toggle", onToggle);
      modelMenu.removeEventListener("toggle", onModelToggle);
      modelButton.removeEventListener("mouseenter", onModelHover);
      menu.removeEventListener("click", onRootClick);
      modelMenu.removeEventListener("click", onModelMenuClick);
      searchInput.removeEventListener("input", onSearchInput);
      for (const type of silencedEventTypes) {
        searchInput.removeEventListener(type, silenceForHarness);
      }
      searchInput.removeEventListener("blur", onSearchBlur);
      document.removeEventListener("pointerdown", onDocumentPointerDown, true);
      document.removeEventListener("keydown", onDocumentKeyDown, true);
      window.removeEventListener("resize", onViewportChange);
      window.removeEventListener("scroll", onViewportChange, true);
      if (searchRefocusFrame !== undefined) cancelAnimationFrame(searchRefocusFrame);
      window.removeEventListener(HARNESS_PREFERENCES_UPDATED_EVENT, onPreferencesChanged);
      menu.remove();
      modelMenu.remove();
      root.remove();
    },
  };
  const onPreferencesChanged = (): void => {
    control.favorites = readModelFavorites(control.harnessId);
    orderModelFavorites(control);
  };
  window.addEventListener(HARNESS_PREFERENCES_UPDATED_EVENT, onPreferencesChanged);
  syncRendererModelTriggerClass(control);
  return control;
}

function rebuildOptions(control: RendererModelPickerControl, view: RendererModelControlView): void {
  const presentation = rendererModelPickerPresentation(view);
  const cache = getPickerCache(control);
  const focused = document.activeElement;
  const submenuHadFocus = control.modelMenu.contains(focused);
  for (const option of control.options.values()) option.row.remove();
  control.options.clear();
  control.thinkingOptions.clear();
  control.menu.replaceChildren();
  cache.thinkingHeading = undefined;
  control.searchInput.hidden = (view.catalog?.models.length ?? 0) <= 4;
  if (control.searchInput.hidden) control.searchInput.value = "";

  if (presentation.showThinkingSection) {
    cache.thinkingHeading = createHeading("");
    control.menu.append(cache.thinkingHeading);
    for (const option of presentation.thinkingOptions) {
      const button = document.createElement("button");
      button.type = "button";
      button.dataset.thinkingOptionId = option.id;
      button.setAttribute("role", "menuitemradio");
      button.className = OPTION_CLASSES;

      const text = document.createElement("span");
      text.textContent = option.label;
      text.className = "min-w-0 flex-1 truncate";
      const check = createCheck();
      button.append(text, check);
      control.thinkingOptions.set(option.id, { button, check });
      control.menu.append(button);
    }
    const divider = document.createElement("div");
    divider.setAttribute("role", "separator");
    divider.className = "my-1 h-px bg-token-border";
    control.menu.append(divider);
  }

  const modelText = document.createElement("span");
  modelText.textContent = presentation.modelLabel;
  modelText.className = "min-w-0 flex-1 truncate";
  modelText.title = presentation.modelLabel;
  cache.modelButtonLabel = modelText;
  const modelChevron = document.createElement("span");
  modelChevron.textContent = "\u203a";
  modelChevron.setAttribute("aria-hidden", "true");
  modelChevron.className = "shrink-0 text-token-text-tertiary";
  control.modelButton.replaceChildren(modelText, modelChevron);
  control.menu.append(control.modelButton);

  const pending = modelFavoritesPending(control.harnessId);
  for (const model of view.catalog?.models ?? []) {
    const button = document.createElement("button");
    button.type = "button";
    button.dataset.modelId = harnessModelRefKey(model.ref);
    button.setAttribute("role", "menuitemradio");
    button.className = OPTION_CLASSES;

    const text = document.createElement("span");
    text.textContent = model.label;
    text.className = "min-w-0 flex-1 truncate";
    text.title = model.label;
    const check = createCheck();
    button.append(text, check);
    const row = document.createElement("div");
    row.setAttribute("role", "presentation");
    row.dataset.codexhostModelRow = "true";
    button.style.minWidth = "0";
    button.style.flex = "1";
    const favorite = document.createElement("button");
    favorite.type = "button";
    favorite.dataset.favoriteModelId = model.ref.id;
    favorite.append(createModelFavoriteIcon(document));
    row.append(button, favorite);
    const id = harnessModelRefKey(model.ref);
    const option: ModelOptionControl = {
      row,
      favorite,
      label: model.label,
      button,
      check,
      searchText: `${model.label} ${model.ref.id}`.toLowerCase(),
    };
    const isFavorite = control.favorites.has(id);
    syncFavorite(option, isFavorite);
    favorite.disabled = pending;
    control.options.set(id, option);
  }
  const fragment = document.createDocumentFragment();
  for (const favorite of [true, false]) {
    for (const [id, option] of control.options) {
      if (control.favorites.has(id) === favorite) fragment.append(option.row);
    }
  }
  control.modelMenu.append(fragment);
  cache.favoritesOrderKey = favoritesOrderKey(control, pending);
  cache.selectedModelKey = undefined;
  cache.lastModelSelectionDisabled = undefined;
  applyModelSearchFilter(control);
  if (
    popoverOpen(control.modelMenu) &&
    submenuHadFocus &&
    (!focused?.isConnected || (focused === control.searchInput && control.searchInput.hidden))
  ) {
    (control.searchInput.hidden
      ? (control.refreshButton ?? control.options.values().next().value?.button)
      : control.searchInput
    )?.focus({ preventScroll: true });
  }
}

function syncModelSelectionNotice(
  control: RendererModelPickerControl,
  view: RendererModelControlView,
  locale: RendererSettingsLocale,
): void {
  if (!rendererModelSelectionFailed(view)) {
    control.selectionNotice.hide();
    return;
  }
  if (!shouldOpenRendererModelSelectionNotice(view, control.lastSelectionErrorId)) {
    // Same rejection as before: keep any open notice beside the trigger.
    control.selectionNotice.reposition();
    return;
  }
  control.lastSelectionErrorId = view.selectionErrorId;
  latestPresentedSelectionErrorId = Math.max(
    latestPresentedSelectionErrorId,
    view.selectionErrorId,
  );
  // An open menu covers the notice's place; the trigger mark and title remain.
  if (popoverOpen(control.menu) || popoverOpen(control.modelMenu)) return;
  const content = rendererModelSelectionNoticeContent(view, locale);
  control.selectionNotice.show(content.heading, content.message);
}

export function renderRendererModelPicker(
  control: RendererModelPickerControl,
  view: RendererModelControlView,
  visible: boolean,
  harnessId = "",
  locale: RendererSettingsLocale = "en",
): void {
  const cache = getPickerCache(control);
  const harnessChanged = control.harnessId !== harnessId;
  if (harnessChanged) {
    control.close();
    control.selectionNotice.hide();
    control.harnessId = harnessId;
    control.favorites = readModelFavorites(harnessId);
    cache.modelsRef = undefined;
    cache.modelsSignature = undefined;
    cache.catalogSignature = undefined;
    cache.favoritesOrderKey = undefined;
    cache.selectedModelKey = undefined;
    cache.lastModelSelectionDisabled = undefined;
  }
  control.root.style.display = visible ? "inline-flex" : "none";
  control.root.style.alignItems = "center";
  control.root.style.alignSelf = "center";
  control.root.style.height = "28px";
  control.root.style.verticalAlign = "middle";
  applyRendererTriggerChipSqueezeRoot(control.root, rendererModelTriggerMaxWidth());
  if (!visible) {
    control.close();
    control.fast.close();
    control.selectionNotice.hide();
    return;
  }
  const messages = rendererHarnessMessages(locale);
  syncRendererLabelText(control.modelHeading, messages.modelMenuTitle);
  control.modelMenu.setAttribute("aria-label", messages.modelMenuTitle);
  if (control.refreshButton) {
    control.refreshButton.setAttribute("aria-label", messages.refreshModels);
    control.refreshButton.title = messages.refreshModels;
    control.refreshButton.setAttribute(
      "aria-disabled",
      String(view.refreshing === true || isRendererModelPickerDisabled(view)),
    );
    control.refreshButton.toggleAttribute("data-refreshing", view.refreshing === true);
  }
  const presentation = rendererModelPickerPresentation(view);
  const models = view.catalog?.models;
  if (models !== cache.modelsRef) {
    cache.modelsRef = models;
    cache.modelsSignature = models ? JSON.stringify(models) : "";
  }
  const thinkingSignature = JSON.stringify({
    thinkingOptions: presentation.thinkingOptions,
    showThinkingSection: presentation.showThinkingSection,
  });
  const catalogSignature = `${cache.modelsSignature ?? ""}\u0000${thinkingSignature}`;
  // While the popover is open or the same Harness passes through a transient
  // loading state (e.g. switching sessions), keep the already-rendered model
  // list DOM intact instead of tearing down and recreating every row.
  const keepOpenMenu = popoverOpen(control.menu) && isTransientPickerState(view);
  const keepExistingOptions =
    !harnessChanged &&
    isTransientPickerState(view) &&
    view.catalog === undefined &&
    control.options.size > 0;
  if (cache.catalogSignature !== catalogSignature && !keepOpenMenu && !keepExistingOptions) {
    rebuildOptions(control, view);
    cache.catalogSignature = catalogSignature;
  } else if (cache.modelButtonLabel) {
    syncRendererLabelText(cache.modelButtonLabel, presentation.modelLabel);
    if (cache.modelButtonLabel.title !== presentation.modelLabel) {
      cache.modelButtonLabel.title = presentation.modelLabel;
    }
  }
  if (cache.thinkingHeading) {
    syncRendererLabelText(cache.thinkingHeading, messages.thinkingMenuTitle);
  }

  syncRendererLabelText(control.label, presentation.modelLabel);
  control.label.title = presentation.modelLabel;
  const secondaryLabel = presentation.thinkingLabel ?? presentation.resolvedModelLabel;
  syncRendererLabelText(control.thinkingLabel, secondaryLabel ?? "");
  control.thinkingLabel.hidden = secondaryLabel === undefined;
  const accessibleLabel = secondaryLabel
    ? `${presentation.modelLabel}, ${secondaryLabel}`
    : presentation.modelLabel;
  const retryCatalog = control.refreshButton !== undefined && canRetryRendererModelCatalog(view);
  control.trigger.title = retryCatalog
    ? `${view.error ?? accessibleLabel}\n${messages.refreshModels}`
    : (view.error ?? accessibleLabel);
  const selectionFailed = rendererModelSelectionFailed(view);
  control.errorMark.hidden = !selectionFailed;
  control.errorMark.style.display = selectionFailed ? "inline-flex" : "none";
  control.trigger.setAttribute(
    "aria-label",
    selectionFailed ? `Model: ${accessibleLabel}: ${view.error}` : `Model: ${accessibleLabel}`,
  );
  control.trigger.setAttribute(
    "aria-busy",
    String(view.status === "loading" || view.status === "selecting"),
  );
  const pickerDisabled = isRendererModelPickerDisabled(view);
  const modelSelectionDisabled = pickerDisabled || view.modelSelectionSupported === false;
  control.trigger.disabled = pickerDisabled && !retryCatalog;
  control.trigger.toggleAttribute("data-codexhost-retry-models", retryCatalog);
  control.fast.render(view.catalog, view.selected, modelSelectionDisabled, locale === "zh-CN");
  control.trigger.style.paddingLeft = control.fast.button.hidden ? "8px" : "2px";
  if (control.fast.button.hidden) control.fast.button.remove();
  else if (control.fast.button.parentElement !== control.root)
    control.root.prepend(control.fast.button);
  if (shouldCloseRendererModelPicker(view) && !keepOpenMenu) control.close();
  else if (
    view.modelSelectionSupported === false &&
    !keepOpenMenu &&
    popoverOpen(control.modelMenu)
  ) {
    control.modelMenu.hidePopover();
  }
  control.modelButton.disabled = modelSelectionDisabled;
  // The search input must not mirror the trigger's disabled state: disabling a
  // focused element blurs it, which would drop the cursor out of the box during
  // transient states (e.g. "selecting"). Filtering is client-side and safe.

  const selectedRef = catalogModelForRef(view.catalog, view.selected)?.ref;
  const selectedModelKey = selectedRef ? harnessModelRefKey(selectedRef) : null;
  const syncOptionRow = (option: ModelOptionControl, selected: boolean): void => {
    const checked = String(selected);
    if (option.button.getAttribute("aria-checked") !== checked) {
      option.button.setAttribute("aria-checked", checked);
    }
    option.button.classList.toggle("bg-token-list-hover-background", selected);
    if (option.button.disabled !== modelSelectionDisabled) {
      option.button.disabled = modelSelectionDisabled;
    }
    const visibility = selected ? "visible" : "hidden";
    if (option.check.style.visibility !== visibility) option.check.style.visibility = visibility;
  };
  if (cache.lastModelSelectionDisabled !== modelSelectionDisabled) {
    for (const [modelId, option] of control.options) {
      syncOptionRow(
        option,
        selectedRef !== undefined &&
          sameHarnessModelRef(harnessModelRefFromKey(modelId), selectedRef),
      );
    }
  } else if (cache.selectedModelKey !== selectedModelKey) {
    if (cache.selectedModelKey) {
      const prev = control.options.get(cache.selectedModelKey);
      if (prev) syncOptionRow(prev, false);
    }
    if (selectedModelKey) {
      const next = control.options.get(selectedModelKey);
      if (next) syncOptionRow(next, true);
    }
  }
  cache.selectedModelKey = selectedModelKey;
  cache.lastModelSelectionDisabled = modelSelectionDisabled;
  for (const [thinkingOptionId, option] of control.thinkingOptions) {
    const selected = thinkingOptionId === view.selectedThinkingOptionId;
    const checked = String(selected);
    if (option.button.getAttribute("aria-checked") !== checked) {
      option.button.setAttribute("aria-checked", checked);
    }
    option.button.classList.toggle("bg-token-list-hover-background", selected);
    const thinkingDisabled = pickerDisabled || !presentation.thinkingSelectionEnabled;
    if (option.button.disabled !== thinkingDisabled) option.button.disabled = thinkingDisabled;
    const visibility = selected ? "visible" : "hidden";
    if (option.check.style.visibility !== visibility) option.check.style.visibility = visibility;
  }
  // Last, so the notice anchors to the trigger's final layout for this render.
  syncModelSelectionNotice(control, view, locale);
}
