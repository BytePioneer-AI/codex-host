/**
 * Resolves Codex Desktop's active main-surface and sidebar background colors so
 * embedded desktop Shadow DOM surfaces (Group Chats, Roles, sidebar groups) match
 * user-customized Codex Desktop themes (for example, custom light eye-care surfaces).
 */

export const DESKTOP_SURFACE_BG_VAR = "--codexhost-desktop-surface-bg";
export const DESKTOP_SIDEBAR_BG_VAR = "--codexhost-desktop-sidebar-bg";

export const DESKTOP_SURFACE_HOST_BACKGROUND =
  "var(--codexhost-desktop-surface-bg, var(--app-color-background-surface, var(--color-token-main-surface-primary, var(--color-background-default, Canvas))))";

const ROOT_SURFACE_BG_VARS = [
  "--app-color-background-surface",
  "--color-token-main-surface-primary",
  "--color-background-default",
] as const;

const ROOT_SIDEBAR_BG_VARS = [
  "--app-color-background-surface-under",
  "--color-token-side-bar-background",
  "--color-background-sidebar",
] as const;

const ZERO_ALPHA_FUNC_RE =
  /^(?:rgba|hsla)\([^)]*,\s*0(?:\.0+)?%?\s*\)$|^(?:rgb|rgba|hsl|hsla|hwb|lab|lch|oklab|oklch|color)\([^)]*\/\s*0(?:\.0+)?%?\s*\)$/iu;
const ZERO_ALPHA_HEX_RE = /^#(?:[0-9a-f]{3}0|[0-9a-f]{6}00)$/iu;
const NON_COLOR_KEYWORDS = new Set([
  "",
  "transparent",
  "initial",
  "inherit",
  "unset",
  "revert",
  "revert-layer",
]);

export interface DesktopSurfaceThemeTargets {
  readonly mainSurface?: Element | null | undefined;
  readonly surfaceBacking?: Element | null | undefined;
  readonly leftPanel?: Element | null | undefined;
}

export interface ResolvedDesktopSurfaceFallbackColors {
  readonly surfaceBg: string | null;
  readonly sidebarBg: string | null;
}

export function isOpaqueCssColor(value: string | null | undefined): value is string {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  if (NON_COLOR_KEYWORDS.has(trimmed.toLowerCase())) return false;
  if (ZERO_ALPHA_FUNC_RE.test(trimmed) || ZERO_ALPHA_HEX_RE.test(trimmed)) return false;
  return true;
}

function readCssVar(
  style: CSSStyleDeclaration | null | undefined,
  names: readonly string[],
): string | null {
  if (!style) return null;
  for (const name of names) {
    const raw = style.getPropertyValue(name)?.trim() ?? "";
    if (!raw) continue;
    const lowered = raw.toLowerCase();
    if (lowered === "initial" || lowered === "unset") continue;
    return raw;
  }
  return null;
}

function readInlineOpaqueBackground(element: Element | null | undefined): string | null {
  if (!element || !("style" in element)) return null;
  const style = (element as HTMLElement).style;
  if (!style) return null;
  if (isOpaqueCssColor(style.backgroundColor)) return style.backgroundColor.trim();
  return null;
}

function readFirstOpaqueComputedBackground(
  win: Window | null | undefined,
  elements: readonly (Element | null | undefined)[],
): string | null {
  if (!win?.getComputedStyle) return null;
  for (const element of elements) {
    if (!element) continue;
    const bg = win.getComputedStyle(element).backgroundColor;
    if (isOpaqueCssColor(bg)) return bg.trim();
  }
  return null;
}

/**
 * Computes fallback `--codexhost-desktop-surface-bg` / `--codexhost-desktop-sidebar-bg`
 * values when `:root` does not expose Codex Desktop's standard surface custom properties
 * (or when a host element carries an explicit inline background override).
 *
 * Returning `null` lets Shadow DOM CSS inherit `--app-color-background-surface` and its
 * companion elevated surface tokens live from `:root` without pinning a stale snapshot.
 */
export function resolveDesktopSurfaceFallbackColors(
  doc: Document | undefined,
  targets?: DesktopSurfaceThemeTargets,
): ResolvedDesktopSurfaceFallbackColors {
  const root = doc?.documentElement;
  const win = doc?.defaultView;
  if (!doc || !root) {
    return { surfaceBg: null, sidebarBg: null };
  }

  const rootStyle = win?.getComputedStyle?.(root) ?? null;

  const inlineSurface =
    readInlineOpaqueBackground(targets?.mainSurface) ??
    readInlineOpaqueBackground(targets?.surfaceBacking);
  let surfaceBg: string | null = inlineSurface;
  if (!surfaceBg && !readCssVar(rootStyle, ROOT_SURFACE_BG_VARS)) {
    const mainStyle =
      targets?.mainSurface && win?.getComputedStyle
        ? win.getComputedStyle(targets.mainSurface)
        : null;
    surfaceBg =
      readCssVar(mainStyle, ROOT_SURFACE_BG_VARS) ??
      readFirstOpaqueComputedBackground(win, [
        targets?.mainSurface,
        targets?.surfaceBacking,
        doc.body,
        root,
      ]);
  }

  const inlineSidebar = readInlineOpaqueBackground(targets?.leftPanel);
  let sidebarBg: string | null = inlineSidebar;
  if (!sidebarBg && !readCssVar(rootStyle, ROOT_SIDEBAR_BG_VARS)) {
    const leftStyle =
      targets?.leftPanel && win?.getComputedStyle ? win.getComputedStyle(targets.leftPanel) : null;
    sidebarBg =
      readCssVar(leftStyle, ROOT_SIDEBAR_BG_VARS) ??
      readFirstOpaqueComputedBackground(win, [targets?.leftPanel]);
  }

  return { surfaceBg, sidebarBg };
}

export function readColorScheme(doc: Document | undefined): "light" | "dark" {
  const root = doc?.documentElement;
  if (!root) return "light";
  const theme = root.getAttribute?.("data-theme");
  if (theme === "dark" || theme === "light") return theme;
  if (root.classList?.contains("dark")) return "dark";
  if (root.classList?.contains("light")) return "light";
  const computed = doc.defaultView?.getComputedStyle?.(root).colorScheme;
  if (computed === "dark" || computed === "light") return computed;
  return doc.defaultView?.matchMedia?.("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}

export function syncDesktopSurfaceTheme(
  doc: Document | undefined,
  target: HTMLElement | null | undefined,
  targets?: DesktopSurfaceThemeTargets,
): void {
  if (!target) return;
  const { surfaceBg, sidebarBg } = resolveDesktopSurfaceFallbackColors(doc, targets);
  if (surfaceBg) {
    target.style.setProperty(DESKTOP_SURFACE_BG_VAR, surfaceBg);
  } else {
    target.style.removeProperty(DESKTOP_SURFACE_BG_VAR);
  }
  if (sidebarBg) {
    target.style.setProperty(DESKTOP_SIDEBAR_BG_VAR, sidebarBg);
  } else {
    target.style.removeProperty(DESKTOP_SIDEBAR_BG_VAR);
  }
}
