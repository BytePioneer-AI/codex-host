import type { OriginTier, ShellIpcCommand } from "../../shared/contracts.js";
import type { ShellPage } from "./types.js";

export const APP_SCHEME = "codexhost-app";
export const APP_ORIGIN = `${APP_SCHEME}://localhost`;
export const ONBOARDING_PATH = "/onboarding.html";
export const LOADING_PATH = "/loading.html";

export type NavigationDecision = "embedded" | "web" | "web_preview_resource" | "browser" | "block";

export type NewWindowDecision = "browser" | "preview_window" | "main_web" | "deny";

export interface IpcPermissionRule {
  readonly tiers: readonly OriginTier[];
  readonly mainOnly: boolean;
}

export interface OriginCheckContext {
  readonly page: ShellPage;
  readonly homeLogin: string | null;
  readonly activeOrigin: string | null;
  readonly isMainWindow: boolean;
}

const EMBEDDED_ONLY: IpcPermissionRule = {
  tiers: ["embedded"],
  mainOnly: true,
};

const WINDOW_CHROME: IpcPermissionRule = {
  tiers: ["embedded", "active_web", "home_web"],
  mainOnly: false,
};

const SHELL_WEB: IpcPermissionRule = {
  tiers: ["active_web", "home_web"],
  mainOnly: false,
};

const ACTIVE_WEB_MAIN_ONLY: IpcPermissionRule = {
  tiers: ["active_web", "home_web"],
  mainOnly: true,
};

const HOME_WEB_MAIN_ONLY: IpcPermissionRule = {
  tiers: ["home_web"],
  mainOnly: true,
};

/**
 * Exhaustive per-command permission matrix enforcing three-tier origin isolation
 * (`embedded` / `active_web` / `home_web`). Switching to a remote Peer sets the frame tier
 * to `active_web`, blocking every `HOME_WEB_MAIN_ONLY` privileged command in the main process.
 */
export const IPC_COMMAND_PERMISSIONS: Readonly<Record<ShellIpcCommand, IpcPermissionRule>> = {
  // Embedded pages only (main window)
  choose_surface: EMBEDDED_ONLY,
  retry: EMBEDDED_ONLY,
  open_console: EMBEDDED_ONLY,
  get_state: EMBEDDED_ONLY,
  ensure_web_access: EMBEDDED_ONLY,
  open_web_browser: EMBEDDED_ONLY,

  // Window chrome (embedded + active_web + home_web, main & session windows)
  window_start_dragging: WINDOW_CHROME,
  window_minimize: WINDOW_CHROME,
  window_toggle_maximize: WINDOW_CHROME,
  window_close: WINDOW_CHROME,
  window_set_theme: WINDOW_CHROME,
  window_chrome_state: WINDOW_CHROME,
  show_page_menu: WINDOW_CHROME,
  window_visibility_get: WINDOW_CHROME,
  window_zoom_get: WINDOW_CHROME,
  window_zoom_step: WINDOW_CHROME,
  window_zoom_set: WINDOW_CHROME,

  // Shell web windows (active_web + home_web, main & session windows)
  window_open_session: SHELL_WEB,
  shortcut_recording_set: SHELL_WEB,

  // Host switcher (active_web + home_web, main window only)
  host_switch_state: ACTIVE_WEB_MAIN_ONLY,
  host_switch_navigate: ACTIVE_WEB_MAIN_ONLY,
  host_switch_return_home: ACTIVE_WEB_MAIN_ONLY,

  // Local home Web privileged commands (home_web only, main window only)
  window_allow_foreground: HOME_WEB_MAIN_ONLY,
  window_set_memory_draft: HOME_WEB_MAIN_ONLY,
  resolve_host_route_dispatch: HOME_WEB_MAIN_ONLY,
  startup_diagnostic_report: HOME_WEB_MAIN_ONLY,
  notification_take_click: HOME_WEB_MAIN_ONLY,
  notification_get_state: HOME_WEB_MAIN_ONLY,
  notification_request_permission: HOME_WEB_MAIN_ONLY,
  notification_set_enabled: HOME_WEB_MAIN_ONLY,
  notification_set_mode: HOME_WEB_MAIN_ONLY,
  notification_set_badge_count: HOME_WEB_MAIN_ONLY,
  notification_send: HOME_WEB_MAIN_ONLY,
  notification_open_settings: HOME_WEB_MAIN_ONLY,
  download_start: HOME_WEB_MAIN_ONLY,
  download_cancel: HOME_WEB_MAIN_ONLY,
  download_reveal: HOME_WEB_MAIN_ONLY,
  codex_desktop_installed: HOME_WEB_MAIN_ONLY,
  open_codex_desktop: HOME_WEB_MAIN_ONLY,
  sidebar_browser_ensure: HOME_WEB_MAIN_ONLY,
  sidebar_browser_navigate: HOME_WEB_MAIN_ONLY,
  sidebar_browser_set_bounds: HOME_WEB_MAIN_ONLY,
  sidebar_browser_nav_action: HOME_WEB_MAIN_ONLY,
  sidebar_browser_close: HOME_WEB_MAIN_ONLY,
  list_system_fonts: HOME_WEB_MAIN_ONLY,
};

const PREVIEW_MEDIA_EXTENSIONS = new Set([
  "png",
  "jpg",
  "jpeg",
  "gif",
  "webp",
  "bmp",
  "ico",
  "svg",
  "avif",
  "mp4",
  "m4v",
  "mov",
  "webm",
  "ogv",
  "mp3",
]);

const PREVIEW_MEDIA_API_PATHS = new Set([
  "/api/file",
  "/api/remote-peer/file",
  "/api/workspace-file/media",
  "/api/workspace-file/video",
  "/api/codexhost/groups/image",
]);

function parseUrlSafe(raw: string | URL | null | undefined): URL | null {
  if (!raw) {
    return null;
  }
  if (raw instanceof URL) {
    return raw;
  }
  try {
    return new URL(raw);
  } catch {
    return null;
  }
}

export function embeddedUrl(pathname: string, query?: string): string {
  const url = new URL(`${APP_ORIGIN}${pathname}`);
  if (query) {
    url.search = query.startsWith("?") ? query : `?${query}`;
  }
  return url.toString();
}

export function isAppOrigin(raw: string | URL): boolean {
  const url = parseUrlSafe(raw);
  if (!url) {
    return false;
  }
  return (
    url.protocol === `${APP_SCHEME}:` &&
    url.hostname === "localhost" &&
    url.port === "" &&
    url.username === "" &&
    url.password === ""
  );
}

export function validHostRoute(route: string): boolean {
  if (route.length > 2048) {
    return false;
  }
  if (route !== "/" && !route.startsWith("/?") && !route.startsWith("/#")) {
    return false;
  }
  for (let i = 0; i < route.length; i += 1) {
    const ch = route[i];
    const code = route.charCodeAt(i);
    if (ch === "\\" || code <= 0x20 || (code >= 0x7f && code <= 0x9f)) {
      return false;
    }
  }
  try {
    const target = new URL(route, "http://127.0.0.1/");
    if (target.hostname !== "127.0.0.1" || target.pathname !== "/") {
      return false;
    }
    for (const [name] of target.searchParams.entries()) {
      if (name.toLowerCase() === "token") {
        return false;
      }
    }
    return true;
  } catch {
    return false;
  }
}

export function applyHostRoute(baseUrl: string, route: string): string {
  const url = parseUrlSafe(baseUrl);
  if (!url || !validHostRoute(route)) {
    return baseUrl;
  }
  try {
    const target = new URL(route, url);
    const token = url.searchParams.get("token");
    url.search = target.search;
    if (token !== null) {
      url.searchParams.append("token", token);
    }
    url.hash = target.hash;
    return url.toString();
  } catch {
    return baseUrl;
  }
}

export function isInPageSessionRoute(route: string): boolean {
  if (!validHostRoute(route)) {
    return false;
  }
  try {
    const target = new URL(route, "http://127.0.0.1/");
    if (target.searchParams.has("newSessionPath")) {
      return false;
    }
    let hasTarget = false;
    for (const [name, value] of target.searchParams.entries()) {
      if ((name === "session" || name === "room") && value.length > 0) {
        hasTarget = true;
        break;
      }
    }
    if (!hasTarget) {
      return false;
    }
    const rawHash = target.hash.startsWith("#") ? target.hash.slice(1) : target.hash;
    if (!rawHash) {
      return true;
    }
    const fragmentPairs = Array.from(new URLSearchParams(rawHash).entries());
    return fragmentPairs.length > 0 && fragmentPairs.every(([name]) => name === "sidechat");
  } catch {
    return false;
  }
}

export function shouldDispatchInPageRoute(
  page: ShellPage,
  hasWindow: boolean,
  currentUrl: string | null,
  loginUrl: string | null,
  route: string,
): boolean {
  if (!hasWindow || page.kind !== "web" || !isInPageSessionRoute(route)) {
    return false;
  }
  const current = parseUrlSafe(currentUrl);
  const login = parseUrlSafe(loginUrl);
  if (!current || !login) {
    return false;
  }
  return (
    current.toString() !== login.toString() &&
    isLiveWebDocument(current, login) &&
    (current.pathname === "/" || current.pathname === "/index.html")
  );
}

export function originString(raw: string | URL | null | undefined): string | null {
  const url = parseUrlSafe(raw);
  if (!url) {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return null;
  }
  if (url.username !== "" || url.password !== "") {
    return null;
  }
  return url.origin && url.origin !== "null" ? url.origin : null;
}

export function normalizeRegisteredOrigin(raw: string): string {
  const url = parseUrlSafe(raw);
  if (!url) {
    throw new Error("Invalid target URL");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("Only http and https computer addresses are supported");
  }
  if (!url.hostname) {
    throw new Error("Computer address is missing a host");
  }
  if (url.username !== "" || url.password !== "") {
    throw new Error("Computer address must not include userinfo");
  }
  if (!url.origin || url.origin === "null") {
    throw new Error("Computer address has no valid origin");
  }
  return `${url.origin}/`;
}

export function isSameWebOrigin(candidate: string | URL, base: string | URL): boolean {
  const a = originString(candidate);
  const b = originString(base);
  return a !== null && b !== null && a === b;
}

export function isSameWebBlob(candidate: string | URL, base: string | URL): boolean {
  const url = parseUrlSafe(candidate);
  if (!url || url.protocol !== "blob:") {
    return false;
  }
  const inner = parseUrlSafe(url.pathname);
  return inner !== null && isSameWebOrigin(inner, base);
}

function hasPreviewMediaExtension(pathname: string): boolean {
  const lastSlash = pathname.lastIndexOf("/");
  const segment = lastSlash === -1 ? pathname : pathname.slice(lastSlash + 1);
  const dot = segment.lastIndexOf(".");
  if (dot === -1 || dot === segment.length - 1) {
    return false;
  }
  return PREVIEW_MEDIA_EXTENSIONS.has(segment.slice(dot + 1).toLowerCase());
}

export function isPreviewMediaPath(pathname: string): boolean {
  if (PREVIEW_MEDIA_API_PATHS.has(pathname)) {
    return true;
  }
  if (pathname.startsWith("/role-avatars/") || pathname.startsWith("/group-avatars/")) {
    return true;
  }
  if (pathname.startsWith("/harness-icons/") && pathname !== "/harness-icons/presentation.json") {
    return true;
  }
  return !pathname.startsWith("/api/") && hasPreviewMediaExtension(pathname);
}

export function isPreviewMediaUrl(candidate: string | URL, base: string | URL): boolean {
  const url = parseUrlSafe(candidate);
  if (!url) {
    return false;
  }
  return (
    isSameWebBlob(url, base) || (isSameWebOrigin(url, base) && isPreviewMediaPath(url.pathname))
  );
}

export function isMainWebPagePath(pathname: string): boolean {
  return pathname === "/" || pathname === "/index.html" || pathname === "/extensions";
}

export function isLiveWebDocument(candidate: string | URL, base: string | URL): boolean {
  const url = parseUrlSafe(candidate);
  if (!url) {
    return false;
  }
  return isSameWebOrigin(url, base) && !isPreviewMediaPath(url.pathname);
}

export function classifyNavigation(
  rawUrl: string | URL,
  homeLogin: string | null,
  activeOrigin: string | null,
): NavigationDecision {
  const url = parseUrlSafe(rawUrl);
  if (!url) {
    return "block";
  }
  if (isAppOrigin(url)) {
    return url.pathname === ONBOARDING_PATH || url.pathname === LOADING_PATH ? "embedded" : "block";
  }
  for (const allowed of [activeOrigin, homeLogin]) {
    if (!allowed) {
      continue;
    }
    if (isPreviewMediaUrl(url, allowed)) {
      return "web_preview_resource";
    }
    if (isSameWebOrigin(url, allowed)) {
      return "web";
    }
  }
  return url.protocol === "http:" || url.protocol === "https:" ? "browser" : "block";
}

export function classifyNewWindow(
  rawUrl: string | URL,
  homeLogin: string | null,
  activeOrigin: string | null,
): NewWindowDecision {
  const url = parseUrlSafe(rawUrl);
  if (!url) {
    return "deny";
  }
  if (isAppOrigin(url)) {
    return "deny";
  }
  for (const allowed of [activeOrigin, homeLogin]) {
    if (!allowed) {
      continue;
    }
    if (isPreviewMediaUrl(url, allowed)) {
      return "preview_window";
    }
    if (isSameWebOrigin(url, allowed)) {
      return isMainWebPagePath(url.pathname) ? "main_web" : "deny";
    }
  }
  return url.protocol === "http:" || url.protocol === "https:" ? "browser" : "deny";
}

export function allowNavigation(
  page: ShellPage,
  homeLogin: string | null,
  activeOrigin: string | null,
  pendingOrigin: string | null,
  rawUrl: string | URL,
): NavigationDecision {
  const url = parseUrlSafe(rawUrl);
  if (!url) {
    return "block";
  }
  if (page.kind === "dormant" && url.toString() === "about:blank") {
    return "embedded";
  }
  const decision = classifyNavigation(url, homeLogin, activeOrigin);
  if (
    decision === "browser" &&
    page.kind === "web" &&
    pendingOrigin !== null &&
    isLiveWebDocument(url, pendingOrigin)
  ) {
    return "web";
  }
  if ((decision === "web" || decision === "web_preview_resource") && page.kind !== "web") {
    return "block";
  }
  if (decision === "embedded") {
    if (
      (page.kind === "onboarding" && url.pathname === ONBOARDING_PATH) ||
      (page.kind === "loading" && url.pathname === LOADING_PATH)
    ) {
      return "embedded";
    }
    return "block";
  }
  return decision;
}

export function mainPageRecoveryUrl(
  page: ShellPage,
  homeLogin: string | null,
  activeOrigin: string | null,
  loadedUrl: string | URL,
): string | null {
  if (page.kind !== "web" || !homeLogin) {
    return null;
  }
  const decision = classifyNavigation(loadedUrl, homeLogin, activeOrigin);
  if (decision === "web_preview_resource" || decision === "embedded") {
    return activeOrigin ?? homeLogin;
  }
  return null;
}

/**
 * Classifies a sender frame URL into the three-tier trust model (`embedded`, `home_web`,
 * `active_web`) or `untrusted`.
 */
export function classifyOriginTier(
  frameUrl: string | null | undefined,
  context: OriginCheckContext,
): OriginTier {
  const url = parseUrlSafe(frameUrl);
  if (!url) {
    return "untrusted";
  }
  if (isAppOrigin(url)) {
    if (
      (context.page.kind === "onboarding" && url.pathname === ONBOARDING_PATH) ||
      (context.page.kind === "loading" && url.pathname === LOADING_PATH)
    ) {
      return "embedded";
    }
    return "untrusted";
  }
  if (context.page.kind !== "web") {
    return "untrusted";
  }
  if (url.username !== "" || url.password !== "") {
    return "untrusted";
  }
  if (!context.homeLogin) {
    return "untrusted";
  }
  if (isLiveWebDocument(url, context.homeLogin)) {
    return "home_web";
  }
  if (context.activeOrigin && isLiveWebDocument(url, context.activeOrigin)) {
    return "active_web";
  }
  return "untrusted";
}

export function authorizeIpcCommand(
  command: ShellIpcCommand,
  frameUrl: string | null | undefined,
  context: OriginCheckContext,
): { ok: true; tier: OriginTier } | { ok: false; error: string } {
  const rule = IPC_COMMAND_PERMISSIONS[command];
  if (!rule) {
    return { ok: false, error: `Unknown desktop shell command: ${command}` };
  }
  if (rule.mainOnly && !context.isMainWindow) {
    return { ok: false, error: `Command ${command} is only available on the main window` };
  }
  const tier = classifyOriginTier(frameUrl, context);
  if (!rule.tiers.includes(tier)) {
    return {
      ok: false,
      error: `Command ${command} is not authorized for origin tier ${tier}`,
    };
  }
  return { ok: true, tier };
}
