import type { HarnessPluginDescriptor, RoleAccentColor } from "@codexhost/shared-contracts";
import { createRendererAgentIcon, rendererAgentLabel } from "./renderer-agent-icon.js";

export const SIDEBAR_ROLE_BADGE_ATTRIBUTE = "data-codexhost-sidebar-role-badge";
export const SIDEBAR_ROLE_AVATAR_ATTRIBUTE = "data-codexhost-sidebar-role-avatar";

const SIDEBAR_ROLE_STYLE_ID = "codexhost-sidebar-role-styles";
const BADGE_MAX_WIDTH_PX = 72;
const BADGE_MIN_NARROW_MAX_WIDTH_PX = 28;
const BADGE_TITLE_GAP_PX = 6;

interface SavedTitleStyle {
  readonly paddingInlineStart: string;
  readonly boxSizing: string;
}

const savedTitleStyles = new WeakMap<HTMLElement, SavedTitleStyle>();

/** Low-saturation Role accent swatches aligned with CodexHost Web (`role-avatars.ts`). */
export const ROLE_ACCENT_SWATCHES: Readonly<Record<RoleAccentColor, string>> = {
  stone: "#8e8a84",
  rose: "#b48a8a",
  mist: "#8a9aae",
  sage: "#8fa393",
  amber: "#c2a16e",
  aqua: "#7fa5a6",
};

export interface SidebarThreadRole {
  readonly slug: string;
  readonly name: string;
  readonly avatar: string;
  readonly accentColor: RoleAccentColor;
  readonly avatarUrl?: string;
}

export function roleAccentSwatch(accentColor: RoleAccentColor | undefined): string {
  return accentColor ? ROLE_ACCENT_SWATCHES[accentColor] : ROLE_ACCENT_SWATCHES.stone;
}

export function sidebarRoleTooltip(
  role: Pick<SidebarThreadRole, "name">,
  agent: string,
  plugin?: HarnessPluginDescriptor,
): string {
  const harness = rendererAgentLabel(agent, plugin);
  return harness ? `${role.name} · ${harness}` : role.name;
}

export function ensureSidebarRoleStyles(ownerDocument: Document): void {
  if (ownerDocument.getElementById(SIDEBAR_ROLE_STYLE_ID)) return;
  const target = ownerDocument.head ?? ownerDocument.documentElement;
  if (!target) return;
  const style = ownerDocument.createElement("style");
  style.id = SIDEBAR_ROLE_STYLE_ID;
  style.textContent = `
[data-app-action-sidebar-thread-row]:has([${SIDEBAR_ROLE_BADGE_ATTRIBUTE}]),
[data-sidebar-cycle-item]:has([${SIDEBAR_ROLE_BADGE_ATTRIBUTE}]) {
  position: relative;
}
[${SIDEBAR_ROLE_AVATAR_ATTRIBUTE}] {
  position: relative;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  box-sizing: border-box;
  overflow: hidden;
  border-radius: 50%;
  flex: none;
  background: light-dark(rgba(15, 23, 42, 0.05), rgba(255, 255, 255, 0.07));
}
[${SIDEBAR_ROLE_AVATAR_ATTRIBUTE}]::after {
  content: "";
  position: absolute;
  inset: 0;
  border-radius: inherit;
  box-shadow: inset 0 0 0 1px var(--codexhost-role-accent, light-dark(rgba(15, 23, 42, 0.14), rgba(255, 255, 255, 0.16)));
  pointer-events: none;
}
[${SIDEBAR_ROLE_AVATAR_ATTRIBUTE}] > img {
  display: block;
  width: 100%;
  height: 100%;
  object-fit: cover;
}
[${SIDEBAR_ROLE_BADGE_ATTRIBUTE}] {
  position: absolute;
  top: 0;
  left: 0;
  z-index: 1;
  display: inline-block;
  min-width: 0;
  max-width: ${BADGE_MAX_WIDTH_PX}px;
  box-sizing: border-box;
  padding: 1.5px 6px;
  border-radius: 5.5px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 11.5px;
  line-height: 16px;
  font-weight: 500;
  letter-spacing: 0;
  pointer-events: none;
  user-select: none;
  color: light-dark(
    color-mix(in srgb, var(--codexhost-role-accent, #8e8a84) 55%, #4b5563),
    color-mix(in srgb, var(--codexhost-role-accent, #8e8a84) 55%, #d1d5db)
  );
  background: light-dark(
    color-mix(in srgb, var(--codexhost-role-accent, #8e8a84) 11%, rgb(15 23 42 / 3%)),
    color-mix(in srgb, var(--codexhost-role-accent, #8e8a84) 18%, rgb(255 255 255 / 5%))
  );
}
`;
  target.append(style);
}

/**
 * Circular Role portrait with a hairline accent ring. Falls back to the Harness
 * icon when no portrait URL is resolved or if the image fails to load.
 */
export function createRoleAvatarElement(input: {
  role: SidebarThreadRole;
  agent: string;
  size: number;
  ownerDocument: Document;
  plugin?: HarnessPluginDescriptor | undefined;
  fallbackIconSize?: number | undefined;
}): HTMLElement {
  const { role, agent, size, ownerDocument, plugin } = input;
  const fallbackIconSize = input.fallbackIconSize ?? Math.max(12, Math.round(size * 0.65));
  ensureSidebarRoleStyles(ownerDocument);

  const container = ownerDocument.createElement("span");
  container.setAttribute(SIDEBAR_ROLE_AVATAR_ATTRIBUTE, role.slug);
  container.style.width = `${size}px`;
  container.style.height = `${size}px`;
  container.style.setProperty("--codexhost-role-accent", roleAccentSwatch(role.accentColor));

  const createFallback = (): Element =>
    createRendererAgentIcon(agent, fallbackIconSize, ownerDocument, plugin);

  const src = role.avatarUrl?.trim() ?? "";
  if (src) {
    const img = ownerDocument.createElement("img");
    img.src = src;
    img.alt = "";
    img.width = size;
    img.height = size;
    img.draggable = false;
    img.loading = "lazy";
    img.decoding = "async";
    img.addEventListener(
      "error",
      () => {
        if (img.isConnected) {
          container.replaceChildren(createFallback());
        }
      },
      { once: true },
    );
    container.append(img);
  } else {
    container.append(createFallback());
  }
  return container;
}

export function createSidebarRoleBadgeElement(
  ownerDocument: Document,
  role: SidebarThreadRole,
): HTMLElement | null {
  const label = role.name.trim();
  if (!label) return null;
  ensureSidebarRoleStyles(ownerDocument);

  const badge = ownerDocument.createElement("span");
  badge.setAttribute(SIDEBAR_ROLE_BADGE_ATTRIBUTE, role.slug);
  badge.style.setProperty("--codexhost-role-accent", roleAccentSwatch(role.accentColor));
  badge.title = label;
  badge.textContent = label;
  return badge;
}

/**
 * Position the out-of-flow capsule badge over the leading `padding-inline-start`
 * reserved on `[data-thread-title]` so the title's border-box `left` stays
 * identical to non-role rows (preserving sidebar tree alignment metrics).
 */
export function syncSidebarRoleBadgeOverlay(
  row: HTMLElement,
  titleTrigger: HTMLElement,
  title: HTMLElement,
  badge: HTMLElement,
): void {
  if (!savedTitleStyles.has(title)) {
    savedTitleStyles.set(title, {
      paddingInlineStart: title.style.paddingInlineStart,
      boxSizing: title.style.boxSizing,
    });
  }

  const titleRect = title.getBoundingClientRect();
  const triggerRect = titleTrigger.getBoundingClientRect();
  const availableWidth = Math.max(titleRect.width, triggerRect.width);
  if (availableWidth > 0) {
    const maxWidth = Math.min(
      BADGE_MAX_WIDTH_PX,
      Math.max(BADGE_MIN_NARROW_MAX_WIDTH_PX, Math.floor(availableWidth * 0.48)),
    );
    const nextMaxWidth = `${maxWidth}px`;
    if (badge.style.maxWidth !== nextMaxWidth) badge.style.maxWidth = nextMaxWidth;
    const badgeRect = badge.getBoundingClientRect();
    if (badgeRect.width > 0) {
      const container = badge.offsetParent instanceof HTMLElement ? badge.offsetParent : row;
      const containerRect = container.getBoundingClientRect();
      const nextLeft = `${titleRect.left - containerRect.left}px`;
      const nextTop = `${titleRect.top - containerRect.top + (titleRect.height - badgeRect.height) / 2}px`;
      const nextPadding = `${Math.ceil(badgeRect.width) + BADGE_TITLE_GAP_PX}px`;
      if (badge.style.left !== nextLeft) badge.style.left = nextLeft;
      if (badge.style.top !== nextTop) badge.style.top = nextTop;
      if (title.style.boxSizing !== "border-box") title.style.boxSizing = "border-box";
      if (title.style.paddingInlineStart !== nextPadding) {
        title.style.paddingInlineStart = nextPadding;
      }
      return;
    }
  }

  // Fallback for non-laid-out environments (e.g., jsdom); ResizeObserver snaps to
  // exact pixel geometry once the row is laid out in a browser.
  const labelLength = badge.textContent?.trim().length ?? 0;
  const estimatedWidth = Math.min(BADGE_MAX_WIDTH_PX, Math.max(24, labelLength * 10 + 12));
  const nextPadding = `${estimatedWidth + BADGE_TITLE_GAP_PX}px`;
  if (title.style.boxSizing !== "border-box") title.style.boxSizing = "border-box";
  if (title.style.paddingInlineStart !== nextPadding) {
    title.style.paddingInlineStart = nextPadding;
  }
}

export function restoreSidebarRoleTitleStyle(title: HTMLElement | null | undefined): void {
  if (!title) return;
  const saved = savedTitleStyles.get(title);
  if (!saved) return;
  title.style.paddingInlineStart = saved.paddingInlineStart;
  title.style.boxSizing = saved.boxSizing;
  savedTitleStyles.delete(title);
}
