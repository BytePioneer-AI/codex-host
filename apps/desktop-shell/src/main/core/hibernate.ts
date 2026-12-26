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
  mediaActivity: boolean;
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
    mediaActivity: false,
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
  if (blockers.mediaActivity) names.push("mediaActivity");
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
    blockers.mediaActivity ||
    blockers.remote
  ) {
    return "retry";
  }
  return "takeover";
}

const MAX_PRE_HIBERNATE_ROUTE_LENGTH = 2048;
const SENSITIVE_ROUTE_PARAMS = new Set(["token", "access_token"]);
const UNSAFE_SCHEME_PATTERN = /^(?:javascript|vbscript|data):/iu;
const BLOCKED_ROUTE_PREFIXES = ["/api", "/.well-known", "/assets"] as const;
const BLOCKED_STATIC_FILE_PATTERN = /\.(?:js|mjs|cjs|css|map|json|wasm|xml|txt|html|htm|php|env)$/u;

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

function hasDotTraversalSegment(pathname: string): boolean {
  for (const rawSegment of pathname.split("/")) {
    if (rawSegment.length === 0) {
      continue;
    }
    let decoded = rawSegment;
    try {
      decoded = decodeURIComponent(rawSegment);
    } catch {
      return true;
    }
    if (decoded === "." || decoded === ".." || decoded.includes("/") || decoded.includes("\\")) {
      return true;
    }
  }
  return false;
}

function extractRawPathnameFromUrl(rawUrl: string): string | null {
  const schemeEnd = rawUrl.indexOf("://");
  if (schemeEnd < 0) {
    return null;
  }
  const pathStart = rawUrl.indexOf("/", schemeEnd + 3);
  if (pathStart < 0) {
    return "/";
  }
  let pathEnd = rawUrl.length;
  const queryIndex = rawUrl.indexOf("?", pathStart);
  if (queryIndex >= 0 && queryIndex < pathEnd) {
    pathEnd = queryIndex;
  }
  const hashIndex = rawUrl.indexOf("#", pathStart);
  if (hashIndex >= 0 && hashIndex < pathEnd) {
    pathEnd = hashIndex;
  }
  return rawUrl.slice(pathStart, pathEnd);
}

function extractRawPathnameFromRelativeRoute(route: string): string {
  let pathEnd = route.length;
  const queryIndex = route.indexOf("?");
  if (queryIndex >= 0 && queryIndex < pathEnd) {
    pathEnd = queryIndex;
  }
  const hashIndex = route.indexOf("#");
  if (hashIndex >= 0 && hashIndex < pathEnd) {
    pathEnd = hashIndex;
  }
  return route.slice(0, pathEnd);
}

function isSafePreHibernatePathname(pathname: string): boolean {
  if (!pathname.startsWith("/") || pathname.startsWith("//")) {
    return false;
  }
  if (hasDotTraversalSegment(pathname)) {
    return false;
  }
  const lower = pathname.toLowerCase();
  for (const prefix of BLOCKED_ROUTE_PREFIXES) {
    if (lower === prefix || lower.startsWith(`${prefix}/`)) {
      return false;
    }
  }
  if (UNSAFE_SCHEME_PATTERN.test(pathname.slice(1))) {
    return false;
  }
  if (isPreviewMediaPath(pathname)) {
    return false;
  }
  if (lower !== "/index.html") {
    const lastSegment = lower.slice(lower.lastIndexOf("/") + 1);
    if (BLOCKED_STATIC_FILE_PATTERN.test(lastSegment)) {
      return false;
    }
  }
  return true;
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

function stripSensitiveSearchString(rawQuery: string): {
  readonly removed: boolean;
  readonly serialized: string;
} {
  const params = new URLSearchParams(rawQuery);
  let removed = false;
  const cleaned = new URLSearchParams();
  for (const [key, value] of params.entries()) {
    if (SENSITIVE_ROUTE_PARAMS.has(key.toLowerCase())) {
      removed = true;
      continue;
    }
    cleaned.append(key, value);
  }
  return { removed, serialized: cleaned.toString() };
}

export function sanitizeRouteHash(rawHash: string): string {
  if (!rawHash || rawHash === "#") {
    return "";
  }
  const body = rawHash.startsWith("#") ? rawHash.slice(1) : rawHash;
  if (UNSAFE_SCHEME_PATTERN.test(body.trim())) {
    return "";
  }
  const queryIndex = body.indexOf("?");
  if (queryIndex >= 0) {
    const hashPath = body.slice(0, queryIndex);
    const hashQuery = body.slice(queryIndex + 1);
    const { removed, serialized } = stripSensitiveSearchString(hashQuery);
    if (!removed) {
      return `#${body}`;
    }
    if (serialized.length > 0) {
      return `#${hashPath}?${serialized}`;
    }
    return hashPath.length > 0 ? `#${hashPath}` : "";
  }
  if (!body.includes("=")) {
    return `#${body}`;
  }
  const { removed, serialized } = stripSensitiveSearchString(body);
  if (!removed) {
    return `#${body}`;
  }
  return serialized.length > 0 ? `#${serialized}` : "";
}

/**
 * Extracts a safe relative route (`pathname + search + hash`) to restore when waking
 * from hibernation. Returns `null` for cross-origin URLs, API/media/system paths,
 * path traversal, root/index pages without route state, or malformed inputs, and always
 * strips auth tokens from both search and hash queries.
 */
export function extractSafePreHibernateRoute(
  currentUrl: string | null | undefined,
  homeLogin: string | null | undefined,
): string | null {
  if (!currentUrl || !homeLogin) {
    return null;
  }
  const rawPathBeforeNormalize = extractRawPathnameFromUrl(currentUrl);
  if (rawPathBeforeNormalize !== null && hasDotTraversalSegment(rawPathBeforeNormalize)) {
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
  if (!isSafePreHibernatePathname(rawPathname)) {
    return null;
  }
  const rawHashBody = current.hash.startsWith("#") ? current.hash.slice(1) : current.hash;
  if (UNSAFE_SCHEME_PATTERN.test(rawHashBody.trim())) {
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
    hasUnsafeRouteChars(route) ||
    hasDotTraversalSegment(extractRawPathnameFromRelativeRoute(route))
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
  if (!isSameWebOrigin(target, base) || !isSafePreHibernatePathname(target.pathname)) {
    return loginUrl;
  }
  const rawHashBody = target.hash.startsWith("#") ? target.hash.slice(1) : target.hash;
  if (UNSAFE_SCHEME_PATTERN.test(rawHashBody.trim())) {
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
      blockers.mediaActivity ||
      blockers.remote
    ) {
      return { action: "retry", nextPage: page };
    }
    this.cancel();
    return { action: "destroy", nextPage: { kind: "hibernated" } };
  }
}
