import { HIBERNATE_IDLE_MS } from "../../shared/contracts.js";
import { isPreviewMediaPath, isSameWebOrigin } from "./security.js";
import { pageAcceptsWebEvents, type ShellPage } from "./types.js";

export interface HibernateBlockers {
  visible: boolean;
  stopping: boolean;
  notifications: boolean;
  downloads: boolean;
  preview: boolean;
  sessionWindow: boolean;
  sidebar: boolean;
  memoryDraft: boolean;
  remote: boolean;
}

export type HibernateAction = "cancel" | "retry" | "destroy";

export function emptyHibernateBlockers(
  overrides: Partial<HibernateBlockers> = {},
): HibernateBlockers {
  return {
    visible: false,
    stopping: false,
    notifications: false,
    downloads: false,
    preview: false,
    sessionWindow: false,
    sidebar: false,
    memoryDraft: false,
    remote: false,
    ...overrides,
  };
}

export function activeHibernateBlockerNames(blockers: HibernateBlockers): string[] {
  const names: string[] = [];
  if (blockers.visible) names.push("visible");
  if (blockers.stopping) names.push("stopping");
  if (blockers.notifications) names.push("notifications");
  if (blockers.downloads) names.push("downloads");
  if (blockers.preview) names.push("preview");
  if (blockers.sessionWindow) names.push("sessionWindow");
  if (blockers.sidebar) names.push("sidebar");
  if (blockers.memoryDraft) names.push("memoryDraft");
  if (blockers.remote) names.push("remote");
  return names;
}

export type NotificationTakeoverPrecheck = "cancel" | "retry" | "takeover";

/**
 * Evaluates whether the shell is clear of all non-notification blockers before opening
 * the loopback SSE stream for Phase 1 `banner`-only hibernation takeover.
 */
export function evaluateNotificationTakeoverPrecheck(
  page: ShellPage,
  blockers: HibernateBlockers,
  hasHomeLogin: boolean,
): NotificationTakeoverPrecheck {
  if (blockers.visible || blockers.stopping || !pageAcceptsWebEvents(page)) {
    return "cancel";
  }
  if (
    page.kind !== "web" ||
    !hasHomeLogin ||
    blockers.downloads ||
    blockers.preview ||
    blockers.sessionWindow ||
    blockers.sidebar ||
    blockers.memoryDraft ||
    blockers.remote
  ) {
    return "retry";
  }
  return "takeover";
}

const MAX_PRE_HIBERNATE_ROUTE_LENGTH = 2048;
const SENSITIVE_ROUTE_PARAMS = new Set(["token", "access_token"]);

function hasUnsafeRouteChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const ch = value[i];
    const code = value.charCodeAt(i);
    if (ch === "\\" || code <= 0x20 || (code >= 0x7f && code <= 0x9f)) {
      return true;
    }
  }
  return false;
}

function stripSensitiveQueryParams(params: URLSearchParams): string {
  const cleaned = new URLSearchParams();
  for (const [key, value] of params.entries()) {
    if (SENSITIVE_ROUTE_PARAMS.has(key.toLowerCase())) {
      continue;
    }
    cleaned.append(key, value);
  }
  const serialized = cleaned.toString();
  return serialized.length > 0 ? `?${serialized}` : "";
}

function sanitizeRouteHash(rawHash: string): string {
  if (!rawHash || rawHash === "#") {
    return "";
  }
  const body = rawHash.startsWith("#") ? rawHash.slice(1) : rawHash;
  if (!body.includes("=")) {
    return `#${body}`;
  }
  const params = new URLSearchParams(body);
  let removedSensitive = false;
  const cleaned = new URLSearchParams();
  for (const [key, value] of params.entries()) {
    if (SENSITIVE_ROUTE_PARAMS.has(key.toLowerCase())) {
      removedSensitive = true;
      continue;
    }
    cleaned.append(key, value);
  }
  if (!removedSensitive) {
    return `#${body}`;
  }
  const serialized = cleaned.toString();
  return serialized.length > 0 ? `#${serialized}` : "";
}

/**
 * Extracts a safe relative route (`pathname + search + hash`) to restore when waking
 * from hibernation. Returns `null` for cross-origin URLs, API/media paths, root/index
 * pages without route state, or malformed inputs, and always strips auth tokens.
 */
export function extractSafePreHibernateRoute(
  currentUrl: string | null | undefined,
  homeLogin: string | null | undefined,
): string | null {
  if (!currentUrl || !homeLogin) {
    return null;
  }
  let current: URL;
  let home: URL;
  try {
    current = new URL(currentUrl);
    home = new URL(homeLogin);
  } catch {
    return null;
  }
  if (!isSameWebOrigin(current, home)) {
    return null;
  }
  const rawPathname = current.pathname;
  if (
    !rawPathname.startsWith("/") ||
    rawPathname.startsWith("//") ||
    rawPathname.startsWith("/api/") ||
    isPreviewMediaPath(rawPathname)
  ) {
    return null;
  }
  const cleanSearch = stripSensitiveQueryParams(current.searchParams);
  const cleanHash = sanitizeRouteHash(current.hash);
  const isDefaultRoot = rawPathname === "/" || rawPathname === "/index.html";
  if (isDefaultRoot && cleanSearch.length === 0 && cleanHash.length === 0) {
    return null;
  }
  const pathname = rawPathname === "/index.html" ? "/" : rawPathname;
  const route = `${pathname}${cleanSearch}${cleanHash}`;
  if (route.length > MAX_PRE_HIBERNATE_ROUTE_LENGTH || hasUnsafeRouteChars(route)) {
    return null;
  }
  return route;
}

/**
 * Applies a previously validated relative pre-hibernate route onto `loginUrl`, preserving
 * the login URL's auth token while preventing cross-origin or token-injection redirection.
 */
export function applyPreHibernateRoute(loginUrl: string, route: string): string {
  if (
    !route ||
    !route.startsWith("/") ||
    route.startsWith("//") ||
    route.length > MAX_PRE_HIBERNATE_ROUTE_LENGTH ||
    hasUnsafeRouteChars(route)
  ) {
    return loginUrl;
  }
  let base: URL;
  let target: URL;
  try {
    base = new URL(loginUrl);
    target = new URL(route, base);
  } catch {
    return loginUrl;
  }
  if (
    !isSameWebOrigin(target, base) ||
    target.pathname.startsWith("/api/") ||
    isPreviewMediaPath(target.pathname)
  ) {
    return loginUrl;
  }
  const token = base.searchParams.get("token");
  const cleanSearch = stripSensitiveQueryParams(target.searchParams);
  base.pathname = target.pathname;
  base.search = cleanSearch;
  if (token !== null) {
    base.searchParams.append("token", token);
  }
  base.hash = sanitizeRouteHash(target.hash);
  return base.toString();
}

/**
 * Manages the 5-minute hidden hibernation countdown.
 * Destroys the hidden main BrowserWindow only when the shell is on the local Web page
 * and no active blockers (including `memoryDraft`, downloads, notifications, or secondary windows) exist.
 */
export class HibernateTimer {
  private generation = 0;
  private timer: NodeJS.Timeout | null = null;
  private armed = false;

  constructor(private readonly idleMs = HIBERNATE_IDLE_MS) {}

  isArmed(): boolean {
    return this.armed;
  }

  getGeneration(): number {
    return this.generation;
  }

  isCurrentGeneration(generation: number): boolean {
    return this.armed && generation === this.generation;
  }

  cancel(): void {
    this.generation += 1;
    this.armed = false;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  /**
   * Arms a new generation without scheduling a real timer (for deterministic unit tests).
   */
  arm(): number {
    this.cancel();
    this.armed = true;
    return this.generation;
  }

  schedule(onExpire: (generation: number) => void): number {
    const generation = this.arm();
    this.timer = setTimeout(() => {
      this.timer = null;
      onExpire(generation);
    }, this.idleMs);
    return generation;
  }

  /**
   * Evaluates whether a scheduled expiration should destroy the main window, retry later, or cancel.
   */
  evaluateExpire(
    generation: number,
    page: ShellPage,
    blockers: HibernateBlockers,
  ): { action: HibernateAction; nextPage: ShellPage } {
    if (generation !== this.generation || !this.armed) {
      return { action: "cancel", nextPage: page };
    }
    if (blockers.visible || blockers.stopping || !pageAcceptsWebEvents(page)) {
      this.cancel();
      return { action: "cancel", nextPage: page };
    }
    if (
      page.kind !== "web" ||
      blockers.notifications ||
      blockers.downloads ||
      blockers.preview ||
      blockers.sessionWindow ||
      blockers.sidebar ||
      blockers.memoryDraft ||
      blockers.remote
    ) {
      return { action: "retry", nextPage: page };
    }
    this.cancel();
    return { action: "destroy", nextPage: { kind: "hibernated" } };
  }
}
