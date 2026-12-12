import {
  mountRendererRailTooltip,
  type RendererRailTooltipPlacement,
} from "../renderer-rail-tooltip.js";
import { createRendererSettingsBrandGlyph } from "./icons.js";
import {
  DEFAULT_RENDERER_SETTINGS_MESSAGES,
  type RendererSettingsMessages,
} from "./localization.js";
import {
  countSingleColumnInsertionPoints,
  findRailInsertionPoint,
  findSidebarActionInsertionPoint,
  isVisibleBox,
  type SidebarActionMountMode,
} from "./sidebar-slot.js";

export const SETTINGS_TRIGGER_ATTRIBUTE = "data-codexhost-settings-trigger";
const SETTINGS_RAIL_SELECTOR = "nav[data-app-navigation-rail]";
const UPDATE_ACCENT = "#3b82f6";
const RAIL_ICON_COLOR =
  "var(--color-text-secondary-ghost, light-dark(rgba(26, 28, 31, 0.56), rgba(255, 255, 255, 0.62)))";
const RAIL_ICON_HOVER_COLOR =
  "var(--color-text-secondary-ghost-hover, light-dark(#1a1c1f, #f5f5f5))";
const RAIL_ICON_HOVER_BACKGROUND =
  "var(--color-background-secondary-ghost-hover, light-dark(rgba(26, 28, 31, 0.06), rgba(255, 255, 255, 0.09)))";
const RAIL_ICON_FOCUS_RING = "2px solid var(--color-border-focus, light-dark(#0b75d1, #66aaf9))";
const TITLEBAR_PILL_COLOR = "var(--color-text-primary, light-dark(#1f2328, #f0f2f5))";
const TITLEBAR_PILL_BACKGROUND =
  "var(--color-background-secondary-ghost-hover, light-dark(rgba(26, 28, 31, 0.045), rgba(255, 255, 255, 0.07)))";
const TITLEBAR_PILL_HOVER_BACKGROUND =
  "var(--color-background-secondary-ghost-active, light-dark(rgba(26, 28, 31, 0.095), rgba(255, 255, 255, 0.14)))";
const TITLEBAR_PILL_BORDER =
  "1px solid var(--color-border-default, light-dark(rgba(26, 28, 31, 0.11), rgba(255, 255, 255, 0.14)))";
const UPDATE_BADGE_RING =
  "0 0 0 1.5px var(--color-background-sidebar, var(--color-background-default, light-dark(#f7f7f8, #191919)))";
const TITLEBAR_UPDATE_BADGE_RING =
  "0 0 0 1.5px var(--color-background-default, light-dark(#ffffff, #191919))";

export interface RendererSettingsTriggerControl {
  root: HTMLElement;
  button: HTMLButtonElement;
  setUpdateAvailable(available: boolean): void;
  setUpdateReadyVersion?(version: string | null): void;
  setSelected(selected: boolean): void;
  setMountMode?(mode: SidebarActionMountMode): void;
  dispose(): void;
}

export interface RendererSettingsRailTriggerControl {
  readonly root: HTMLElement | null;
  refresh(): boolean;
  setUpdateAvailable(available: boolean): void;
  setUpdateReadyVersion?(version: string | null): void;
  setSelected(selected: boolean): void;
  dispose(): void;
}

export interface RendererSettingsContractInspection {
  railCount: number;
  visibleRailCount: number;
  insertionPointCount: number;
}

function tooltipPlacementForMode(mode: SidebarActionMountMode): RendererRailTooltipPlacement {
  if (mode === "sidebar-footer") return "top";
  if (mode === "sidebar-header" || mode === "titlebar-end") return "bottom";
  return "right";
}

export function inspectRendererSettingsContract(
  ownerDocument: Document = document,
): RendererSettingsContractInspection {
  const rails = [...ownerDocument.querySelectorAll<HTMLElement>(SETTINGS_RAIL_SELECTOR)];
  const visibleRails = rails.filter(isVisibleBox);
  const railInsertionPoints = visibleRails.filter(
    (rail) => findRailInsertionPoint(rail) !== null,
  ).length;
  return {
    railCount: rails.length,
    visibleRailCount: visibleRails.length,
    insertionPointCount:
      railInsertionPoints > 0
        ? railInsertionPoints
        : countSingleColumnInsertionPoints(ownerDocument),
  };
}

export function mountRendererSettingsTrigger(
  triggerId: string,
  available: boolean,
  onOpen: (opener: HTMLButtonElement, pageId?: "updates") => void,
  ownerDocument: Document = document,
  messages: RendererSettingsMessages = DEFAULT_RENDERER_SETTINGS_MESSAGES,
): RendererSettingsTriggerControl {
  const root = ownerDocument.createElement("div");
  root.setAttribute(SETTINGS_TRIGGER_ATTRIBUTE, triggerId);
  root.style.display = "flex";
  root.style.alignItems = "center";
  root.style.justifyContent = "center";
  root.style.flex = "0 0 auto";
  root.style.flexShrink = "0";

  // Matches the rail's native 36px ghost icon buttons and their color tokens.
  const button = ownerDocument.createElement("button");
  button.type = "button";
  button.disabled = !available;
  button.setAttribute("aria-label", messages.openSettings);
  button.style.position = "relative";
  button.style.display = "inline-flex";
  button.style.alignItems = "center";
  button.style.justifyContent = "center";
  button.style.flex = "0 0 auto";
  button.style.flexShrink = "0";
  button.style.width = "36px";
  button.style.height = "36px";
  button.style.padding = "0";
  button.style.border = "0";
  button.style.borderRadius = "12.5px";
  button.style.setProperty("corner-shape", "superellipse(1.5)");
  button.style.background = "transparent";
  button.style.color = RAIL_ICON_COLOR;
  button.style.cursor = available ? "pointer" : "not-allowed";
  button.style.opacity = available ? "1" : "0.5";
  button.style.outlineOffset = "2px";
  const glyph = createRendererSettingsBrandGlyph(22, ownerDocument);
  const glyphRing = glyph.querySelector("path");
  button.append(glyph);

  const pillLabel = ownerDocument.createElement("span");
  pillLabel.textContent = "CH";
  pillLabel.setAttribute("aria-hidden", "true");
  pillLabel.style.fontFamily =
    '-apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", sans-serif';
  pillLabel.style.fontSize = "12px";
  pillLabel.style.fontWeight = "600";
  pillLabel.style.letterSpacing = "0.02em";
  pillLabel.style.lineHeight = "1";
  pillLabel.style.userSelect = "none";

  const updateBadge = ownerDocument.createElement("span");
  updateBadge.setAttribute("aria-hidden", "true");
  updateBadge.style.position = "absolute";
  updateBadge.style.top = "5px";
  updateBadge.style.right = "5px";
  updateBadge.style.width = "8px";
  updateBadge.style.height = "8px";
  updateBadge.style.borderRadius = "50%";
  // One accent that reads on both light and dark sidebars; the tooltip carries the wording.
  updateBadge.style.background = UPDATE_ACCENT;
  updateBadge.style.boxShadow = UPDATE_BADGE_RING;
  updateBadge.style.pointerEvents = "none";
  updateBadge.style.display = "none";
  button.append(updateBadge);
  root.append(button);
  const tooltip = mountRendererRailTooltip(button, messages.settingsButtonTitle);

  let updateAvailable = false;
  let updateReadyVersion: string | null = null;
  const renderTitle = (): void => {
    const suffix = updateReadyVersion
      ? messages.updateReadyTooltip.replace("{version}", updateReadyVersion)
      : messages.updateAvailable;
    tooltip.setLabel(
      !available
        ? messages.settingsUnavailableTitle
        : updateAvailable
          ? `${messages.settingsButtonTitle} · ${suffix}`
          : messages.settingsButtonTitle,
    );
  };
  renderTitle();

  let selected = false;
  let hovered = false;
  let mountMode: SidebarActionMountMode = "rail";
  // Mirrors native rail destinations: selected and hovered share one treatment.
  const renderEmphasis = (): void => {
    const emphasized = selected || (hovered && !button.disabled);
    if (mountMode === "titlebar-end") {
      button.style.background = emphasized
        ? TITLEBAR_PILL_HOVER_BACKGROUND
        : TITLEBAR_PILL_BACKGROUND;
      button.style.color = TITLEBAR_PILL_COLOR;
      return;
    }
    button.style.background = emphasized ? RAIL_ICON_HOVER_BACKGROUND : "transparent";
    button.style.color = emphasized ? RAIL_ICON_HOVER_COLOR : RAIL_ICON_COLOR;
  };
  const onPointerEnter = (): void => {
    hovered = true;
    renderEmphasis();
  };
  const onPointerLeave = (): void => {
    hovered = false;
    renderEmphasis();
  };
  const onFocus = (): void => {
    if (button.matches(":focus-visible")) {
      button.style.outline = RAIL_ICON_FOCUS_RING;
    }
  };
  const onBlur = (): void => {
    button.style.outline = "";
  };
  const onClick = (event: MouseEvent): void => {
    event.stopPropagation();
    if (button.disabled) return;
    if (updateAvailable) onOpen(button, "updates");
    else onOpen(button);
  };
  button.addEventListener("pointerenter", onPointerEnter);
  button.addEventListener("pointerleave", onPointerLeave);
  button.addEventListener("focus", onFocus);
  button.addEventListener("blur", onBlur);
  button.addEventListener("click", onClick);

  return {
    root,
    button,
    setUpdateAvailable(next) {
      updateAvailable = next;
      root.toggleAttribute("data-update-available", next);
      root.toggleAttribute("data-update-ready", Boolean(next && updateReadyVersion));
      updateBadge.style.display = next ? "block" : "none";
      renderTitle();
    },
    setUpdateReadyVersion(version) {
      updateReadyVersion = version;
      root.toggleAttribute("data-update-ready", Boolean(updateAvailable && version));
      renderTitle();
    },
    setSelected(next) {
      selected = next;
      if (next) button.setAttribute("aria-current", "page");
      else button.removeAttribute("aria-current");
      renderEmphasis();
    },
    setMountMode(mode) {
      mountMode = mode;
      root.setAttribute("data-codexhost-mount-surface", mode);
      tooltip.setPlacement(tooltipPlacementForMode(mode));
      const isTitlebar = mode === "titlebar-end";
      const isFooter = mode === "sidebar-footer";

      root.style.pointerEvents = isTitlebar ? "auto" : "";
      root.style.setProperty("-webkit-app-region", isTitlebar ? "no-drag" : "");
      button.style.pointerEvents = isTitlebar ? "auto" : "";
      button.style.setProperty("-webkit-app-region", isTitlebar ? "no-drag" : "");
      button.style.boxSizing = "border-box";
      button.style.width = isTitlebar ? "auto" : "36px";
      button.style.height = isTitlebar ? "28px" : "36px";
      button.style.padding = isTitlebar ? "0 9px 0 7px" : "0";
      button.style.gap = isTitlebar ? "5px" : "0";
      button.style.border = isTitlebar ? TITLEBAR_PILL_BORDER : "0";
      button.style.borderRadius = isTitlebar ? "999px" : "12.5px";
      if (isTitlebar) {
        button.style.removeProperty("corner-shape");
      } else {
        button.style.setProperty("corner-shape", "superellipse(1.5)");
      }

      const glyphSize = isTitlebar
        ? "18"
        : isFooter
          ? "28"
          : mode === "sidebar-header"
            ? "20"
            : "22";
      glyph.setAttribute("width", glyphSize);
      glyph.setAttribute("height", glyphSize);
      glyphRing?.setAttribute("stroke-width", isFooter ? "2.6" : isTitlebar ? "3.1" : "3.2");

      if (isTitlebar) {
        if (pillLabel.parentElement !== button) button.insertBefore(pillLabel, updateBadge);
      } else {
        pillLabel.remove();
      }

      updateBadge.style.top = isTitlebar ? "-1px" : isFooter ? "4px" : "5px";
      updateBadge.style.right = isTitlebar ? "-1px" : isFooter ? "4px" : "5px";
      updateBadge.style.width = isTitlebar || isFooter ? "7px" : "8px";
      updateBadge.style.height = isTitlebar || isFooter ? "7px" : "8px";
      updateBadge.style.boxShadow = isTitlebar ? TITLEBAR_UPDATE_BADGE_RING : UPDATE_BADGE_RING;
      renderEmphasis();
    },
    dispose() {
      tooltip.dispose();
      button.removeEventListener("pointerenter", onPointerEnter);
      button.removeEventListener("pointerleave", onPointerLeave);
      button.removeEventListener("focus", onFocus);
      button.removeEventListener("blur", onBlur);
      button.removeEventListener("click", onClick);
      root.remove();
    },
  };
}

export function installRendererSettingsRailTrigger(options: {
  available: boolean;
  onOpen(opener: HTMLButtonElement, pageId?: "updates"): void;
  messages?: RendererSettingsMessages;
  ownerDocument?: Document;
}): RendererSettingsRailTriggerControl {
  const ownerDocument = options.ownerDocument ?? document;
  let trigger: RendererSettingsTriggerControl | null = null;
  let updateAvailable = false;
  let updateReadyVersion: string | null = null;
  let selected = false;
  let disposed = false;

  const refresh = (): boolean => {
    if (disposed) return false;
    const insertionPoint = findSidebarActionInsertionPoint(ownerDocument);
    if (!insertionPoint) {
      trigger?.root.remove();
      return false;
    }
    if (!trigger) {
      for (const duplicate of ownerDocument.querySelectorAll(`[${SETTINGS_TRIGGER_ATTRIBUTE}]`)) {
        duplicate.remove();
      }
      trigger = mountRendererSettingsTrigger(
        "navigation-rail",
        options.available,
        options.onOpen,
        ownerDocument,
        options.messages,
      );
      trigger.setUpdateAvailable(updateAvailable);
      trigger.setUpdateReadyVersion?.(updateReadyVersion);
      trigger.setSelected(selected);
    }
    trigger.setMountMode?.(insertionPoint.mode);
    if (
      trigger.root.parentElement !== insertionPoint.parent ||
      (insertionPoint.before !== trigger.root && trigger.root.nextSibling !== insertionPoint.before)
    ) {
      insertionPoint.parent.insertBefore(trigger.root, insertionPoint.before);
    }
    const pinnedToTitlebar =
      insertionPoint.mode === "titlebar-end" &&
      insertionPoint.parent.matches("header[data-app-shell-titlebar]");
    trigger.root.style.position = pinnedToTitlebar ? "absolute" : "";
    trigger.root.style.top = pinnedToTitlebar ? "0" : "";
    trigger.root.style.right = pinnedToTitlebar ? "12px" : "";
    trigger.root.style.height = pinnedToTitlebar ? "100%" : "";
    trigger.root.style.zIndex = pinnedToTitlebar ? "2" : "";
    trigger.root.style.marginRight = "";
    return true;
  };

  refresh();
  return {
    get root() {
      return trigger?.root ?? null;
    },
    refresh,
    setUpdateAvailable(available) {
      updateAvailable = available;
      trigger?.setUpdateAvailable(available);
    },
    setUpdateReadyVersion(version) {
      updateReadyVersion = version;
      trigger?.setUpdateReadyVersion?.(version);
    },
    setSelected(next) {
      selected = next;
      trigger?.setSelected(next);
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      trigger?.dispose();
      trigger = null;
    },
  };
}
