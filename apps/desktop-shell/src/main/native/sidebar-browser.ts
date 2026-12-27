/**
 * Native right-sidebar browser for the Electron desktop shell.
 *
 * Every sidebar tab is an isolated `WebContentsView` laid flat on the main
 * window's `contentView` (never nested in the page), using its own persistent
 * partition, no preload, no Node integration and a sandboxed renderer. Only
 * HTTP(S) pages outside CodexHost's own Web origin may load; popups become
 * `openTab` requests for the main page.
 */

import type {
  BrowserWindow,
  ContextMenuParams,
  Input,
  Menu as ElectronMenu,
  MenuItemConstructorOptions,
  Rectangle,
  Session,
  WebContentsView,
  WebContentsViewConstructorOptions,
} from "electron";

import type {
  NativeSidebarController,
  ShellCoreHostContext,
  SidebarBrowserBounds,
  SidebarBrowserEvent,
  SidebarBrowserNavAction,
} from "../../shared/contracts.js";
import { SidebarBrowserAnnotateHandle } from "./sidebar-browser-annotate.js";

export const SIDEBAR_BROWSER_EVENT_CHANNEL = "codexhost:sidebar-browser-state";
export const SIDEBAR_BROWSER_PARTITION = "persist:sidebar-browser";
export const MAX_SIDEBAR_VIEWS = 8;

const MAX_TAB_ID_LEN = 192;
const MAX_URL_LEN = 16 * 1024;
const MIN_EFFECTIVE_SCALE = 0.25;
const MAX_EFFECTIVE_SCALE = 4;
/** `net::ERR_ABORTED`: a navigation superseded by another one, not a user-visible failure. */
const ERR_ABORTED = -3;
const ALLOWED_PERMISSIONS = new Set(["fullscreen", "clipboard-sanitized-write", "pointerLock"]);

export type SidebarNavigationDecision = "allow" | "allowInitialBlank" | "block";

export function sidebarWebContentsViewOptions(): WebContentsViewConstructorOptions {
  return {
    webPreferences: {
      partition: SIDEBAR_BROWSER_PARTITION,
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      javascript: true,
      webviewTag: false,
      nodeIntegrationInSubFrames: false,
      spellcheck: false,
    },
  };
}

export function validateTabId(tabId: unknown): asserts tabId is string {
  if (typeof tabId !== "string" || tabId.length === 0 || tabId.length > MAX_TAB_ID_LEN) {
    throw new Error("Invalid sidebar browser tab id");
  }
  if (!/^[A-Za-z0-9._:-]+$/.test(tabId)) {
    throw new Error("Sidebar browser tab id contains unsupported characters");
  }
}

function parseUrl(raw: string): URL | null {
  try {
    return new URL(raw);
  } catch {
    return null;
  }
}

function isHttpUrl(url: URL): boolean {
  return url.protocol === "http:" || url.protocol === "https:";
}

function isLoopbackHostname(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return host === "localhost" || host === "127.0.0.1" || host === "[::1]";
}

function effectivePort(url: URL): number | null {
  if (url.port !== "") return Number(url.port);
  if (url.protocol === "http:") return 80;
  if (url.protocol === "https:") return 443;
  return null;
}

/** Parses CodexHost's live Web home origin (login URL or bare origin); non-HTTP values are ignored. */
export function parseHomeOrigin(homeOrigin: string | null | undefined): URL | null {
  if (!homeOrigin) return null;
  const parsed = parseUrl(homeOrigin);
  return parsed && isHttpUrl(parsed) ? parsed : null;
}

function targetsCodexHostOrigin(url: URL, home: URL): boolean {
  if (url.origin === home.origin) return true;
  // Loopback aliases (localhost / 127.0.0.1 / [::1]) on the same port reach the same server.
  const port = effectivePort(url);
  return (
    isLoopbackHostname(url.hostname) &&
    isLoopbackHostname(home.hostname) &&
    port !== null &&
    port === effectivePort(home)
  );
}

/**
 * Classifies a sidebar navigation. Blocks every non-HTTP(S) scheme (`file:`,
 * `javascript:`, `data:`, `blob:`, `chrome:`…) and CodexHost's own Web origin
 * (including loopback aliases on the same port) to prevent recursive nesting
 * or privilege escalation. `about:blank` is only allowed before the first
 * HTTP(S) page loads.
 */
export function classifySidebarNavigation(
  rawUrl: string,
  homeOrigin: string | null | undefined,
  hasLoadedHttp: boolean,
): SidebarNavigationDecision {
  if (rawUrl === "about:blank") return hasLoadedHttp ? "block" : "allowInitialBlank";
  const url = parseUrl(rawUrl);
  if (!url || !isHttpUrl(url) || url.hostname === "") return "block";
  const home = parseHomeOrigin(homeOrigin);
  if (home && targetsCodexHostOrigin(url, home)) return "block";
  return "allow";
}

/** Validates an explicit navigation target from the main Web UI and returns its normalized href. */
export function validateSidebarNavigationUrl(
  rawUrl: unknown,
  homeOrigin: string | null | undefined,
): string {
  if (typeof rawUrl !== "string") throw new Error("Invalid sidebar browser URL");
  const trimmed = rawUrl.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_URL_LEN) {
    throw new Error("Sidebar browser URL is empty or too long");
  }
  const parsed = parseUrl(trimmed);
  if (!parsed) throw new Error("Invalid sidebar browser URL");
  if (parsed.username !== "" || parsed.password !== "") {
    throw new Error("Sidebar browser URLs cannot contain credentials");
  }
  if (classifySidebarNavigation(parsed.href, homeOrigin, true) !== "allow") {
    throw new Error("Sidebar browser URL is not allowed");
  }
  return parsed.href;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}

/**
 * Converts CSS viewport bounds from the main page into clamped window content
 * DIP coordinates. Prefers the exact ratio between the window content size and
 * the reported CSS viewport (stays aligned during zoom transitions), falling
 * back to the shell zoom factor. Returns `null` when the rect is empty.
 */
export function computeSidebarViewBounds(
  bounds: SidebarBrowserBounds,
  contentWidth: number,
  contentHeight: number,
  fallbackZoomFactor: number,
): Rectangle | null {
  const finite = [bounds.x, bounds.y, bounds.width, bounds.height, contentWidth, contentHeight];
  if (
    !finite.every((value) => typeof value === "number" && Number.isFinite(value)) ||
    contentWidth <= 0 ||
    contentHeight <= 0 ||
    bounds.width <= 0 ||
    bounds.height <= 0
  ) {
    return null;
  }
  const fallback =
    Number.isFinite(fallbackZoomFactor) && fallbackZoomFactor > 0
      ? clamp(fallbackZoomFactor, MIN_EFFECTIVE_SCALE, MAX_EFFECTIVE_SCALE)
      : 1;
  const scaleFor = (content: number, viewport: number | undefined) =>
    typeof viewport === "number" && Number.isFinite(viewport) && viewport > 0
      ? clamp(content / viewport, MIN_EFFECTIVE_SCALE, MAX_EFFECTIVE_SCALE)
      : fallback;
  const scaleX = scaleFor(contentWidth, bounds.viewportWidth);
  const scaleY = scaleFor(contentHeight, bounds.viewportHeight);

  const left = clamp(bounds.x * scaleX, 0, contentWidth);
  const top = clamp(bounds.y * scaleY, 0, contentHeight);
  const right = clamp((bounds.x + bounds.width) * scaleX, left, contentWidth);
  const bottom = clamp((bounds.y + bounds.height) * scaleY, top, contentHeight);
  const width = right - left;
  const height = bottom - top;
  if (width < 1 || height < 1) return null;
  return {
    x: Math.round(left),
    y: Math.round(top),
    width: Math.max(Math.round(width), 1),
    height: Math.max(Math.round(height), 1),
  };
}

export function parseSidebarNavAction(raw: unknown): SidebarBrowserNavAction {
  if (raw === "back" || raw === "forward" || raw === "reload") return raw;
  throw new Error(`Unsupported sidebar browser action: ${String(raw)}`);
}

export interface SidebarContextMenuActions {
  undo(): void;
  redo(): void;
  cut(): void;
  copy(): void;
  paste(): void;
  selectAll(): void;
  copyImageAt(x: number, y: number): void;
  copyText(text: string): void;
  openInSidebarTab(url: string): void;
  openExternal(url: string): void;
  goBack(): void;
  goForward(): void;
  reload(): void;
}

export interface BuildSidebarContextMenuOptions {
  locale: string;
  params: Pick<
    ContextMenuParams,
    "isEditable" | "editFlags" | "selectionText" | "linkURL" | "mediaType" | "srcURL" | "x" | "y"
  >;
  canGoBack: boolean;
  canGoForward: boolean;
  homeOrigin: string | null | undefined;
  actions: SidebarContextMenuActions;
}

function parseHttpHref(raw: unknown): string | null {
  if (typeof raw !== "string" || raw.trim().length === 0) return null;
  const parsed = parseUrl(raw.trim());
  if (!parsed || !isHttpUrl(parsed) || parsed.hostname === "") return null;
  return parsed.href;
}

export function buildSidebarContextMenuTemplate(
  options: BuildSidebarContextMenuOptions,
): MenuItemConstructorOptions[] {
  const { params, canGoBack, canGoForward, homeOrigin, actions } = options;
  const zh = options.locale.toLowerCase().startsWith("zh");
  const label = (zhText: string, enText: string) => (zh ? zhText : enText);
  const sections: MenuItemConstructorOptions[][] = [];
  const flags = params.editFlags;

  if (params.isEditable) {
    sections.push([
      {
        id: "undo",
        label: label("撤销", "Undo"),
        enabled: Boolean(flags?.canUndo),
        click: actions.undo,
      },
      {
        id: "redo",
        label: label("重做", "Redo"),
        enabled: Boolean(flags?.canRedo),
        click: actions.redo,
      },
      { type: "separator" },
      {
        id: "cut",
        label: label("剪切", "Cut"),
        enabled: Boolean(flags?.canCut),
        click: actions.cut,
      },
      {
        id: "copy",
        label: label("复制", "Copy"),
        enabled: Boolean(flags?.canCopy),
        click: actions.copy,
      },
      {
        id: "paste",
        label: label("粘贴", "Paste"),
        enabled: Boolean(flags?.canPaste),
        click: actions.paste,
      },
      {
        id: "select-all",
        label: label("全选", "Select All"),
        enabled: Boolean(flags?.canSelectAll),
        click: actions.selectAll,
      },
    ]);
  } else if (typeof params.selectionText === "string" && params.selectionText.trim().length > 0) {
    sections.push([
      {
        id: "copy",
        label: label("复制", "Copy"),
        enabled: flags?.canCopy !== false,
        click: actions.copy,
      },
    ]);
  }

  const linkHref = parseHttpHref(params.linkURL);
  if (linkHref) {
    const sidebarAllowed = classifySidebarNavigation(linkHref, homeOrigin, true) === "allow";
    sections.push([
      {
        id: "copy-link",
        label: label("复制链接地址", "Copy Link Address"),
        click: () => actions.copyText(linkHref),
      },
      {
        id: "open-link-sidebar",
        label: label("在侧边栏新标签打开", "Open Link in New Sidebar Tab"),
        enabled: sidebarAllowed,
        click: () => actions.openInSidebarTab(linkHref),
      },
      {
        id: "open-link-external",
        label: label("在外部浏览器打开", "Open Link in Browser"),
        click: () => actions.openExternal(linkHref),
      },
    ]);
  }

  if (params.mediaType === "image") {
    const srcUrl = parseHttpHref(params.srcURL);
    sections.push([
      {
        id: "copy-image",
        label: label("复制图片", "Copy Image"),
        click: () => actions.copyImageAt(params.x, params.y),
      },
      {
        id: "copy-image-url",
        label: label("复制图片地址", "Copy Image Address"),
        enabled: srcUrl !== null,
        click: () => {
          if (srcUrl !== null) actions.copyText(srcUrl);
        },
      },
    ]);
  }

  sections.push([
    { id: "back", label: label("后退", "Back"), enabled: canGoBack, click: actions.goBack },
    {
      id: "forward",
      label: label("前进", "Forward"),
      enabled: canGoForward,
      click: actions.goForward,
    },
    { id: "reload", label: label("重新加载", "Reload"), click: actions.reload },
  ]);

  const template: MenuItemConstructorOptions[] = [];
  for (let index = 0; index < sections.length; index += 1) {
    if (index > 0) template.push({ type: "separator" });
    template.push(...sections[index]!);
  }
  return template;
}

export interface SidebarBrowserDeps {
  getMainWindow(): BrowserWindow | null;
  createView?(options: WebContentsViewConstructorOptions): WebContentsView;
  emit?(event: SidebarBrowserEvent): void;
  now?(): number;
  platform?: NodeJS.Platform;
  locale?: string;
  buildContextMenu?(template: MenuItemConstructorOptions[]): Pick<ElectronMenu, "popup">;
  writeClipboardText?(text: string): void;
  openExternal?(url: string): Promise<void> | void;
}

export interface SidebarBrowserController extends NativeSidebarController {
  setAnnotate(tabId: string, enabled: boolean): Promise<boolean>;
  hasActiveTab(): boolean;
}

interface TabRecord {
  view: WebContentsView;
  host: BrowserWindow;
  annotate: SidebarBrowserAnnotateHandle;
  lastUsed: number;
  hasLoadedHttp: boolean;
}

const configuredSessions = new WeakSet<Session>();

/** Denies privileged Web permissions for sidebar pages; they never prompt on behalf of CodexHost. */
function configureSidebarSession(session: Session | undefined): void {
  if (!session || configuredSessions.has(session)) return;
  configuredSessions.add(session);
  session.setPermissionRequestHandler((_webContents, permission, callback) => {
    callback(ALLOWED_PERMISSIONS.has(permission));
  });
  session.setPermissionCheckHandler((_webContents, permission) =>
    ALLOWED_PERMISSIONS.has(permission),
  );
}

export function createSidebarBrowserController(
  ctx: Pick<ShellCoreHostContext, "getHomeOrigin" | "emitToMainRenderer">,
  deps: SidebarBrowserDeps,
): SidebarBrowserController {
  const tabs = new Map<string, TabRecord>();
  let explicitZoomFactor: number | null = null;
  const now = deps.now ?? Date.now;
  const platform = deps.platform ?? process.platform;
  const locale = deps.locale ?? "en";
  const emit =
    deps.emit ??
    ((event: SidebarBrowserEvent) => ctx.emitToMainRenderer(SIDEBAR_BROWSER_EVENT_CHANNEL, event));
  const createView =
    deps.createView ??
    ((options: WebContentsViewConstructorOptions) => {
      // Loaded lazily so pure helpers stay importable outside Electron.
      const { WebContentsView: View } = require("electron") as typeof import("electron");
      return new View(options);
    });
  const buildContextMenu =
    deps.buildContextMenu ??
    ((template: MenuItemConstructorOptions[]) => {
      const { Menu } = require("electron") as typeof import("electron");
      return Menu.buildFromTemplate(template);
    });
  const writeClipboardText =
    deps.writeClipboardText ??
    ((text: string) => {
      const { clipboard } = require("electron") as typeof import("electron");
      clipboard.writeText(text);
    });
  const openExternal =
    deps.openExternal ??
    ((url: string) => {
      const { shell } = require("electron") as typeof import("electron");
      return shell.openExternal(url);
    });

  const resolveFallbackZoomFactor = (host: BrowserWindow): number => {
    if (explicitZoomFactor !== null) return explicitZoomFactor;
    try {
      const hostZoom = host.webContents?.getZoomFactor?.();
      if (typeof hostZoom === "number" && Number.isFinite(hostZoom) && hostZoom > 0) {
        return hostZoom;
      }
    } catch {}
    return 1;
  };

  const isAlive = (record: TabRecord) =>
    !record.view.webContents.isDestroyed() && !record.host.isDestroyed();

  const destroyRecord = (record: TabRecord) => {
    void record.annotate.disable(false);
    try {
      record.view.setVisible(false);
    } catch {}
    try {
      if (!record.host.isDestroyed()) record.host.contentView.removeChildView(record.view);
    } catch {}
    try {
      if (!record.view.webContents.isDestroyed()) record.view.webContents.close();
    } catch {}
  };

  const applyBounds = (record: TabRecord, bounds: SidebarBrowserBounds) => {
    if (record.host.isDestroyed()) return;
    const [contentWidth = 0, contentHeight = 0] = record.host.getContentSize();
    const rect = bounds.visible
      ? computeSidebarViewBounds(
          bounds,
          contentWidth,
          contentHeight,
          resolveFallbackZoomFactor(record.host),
        )
      : null;
    if (!rect) {
      record.view.setVisible(false);
      return;
    }
    record.view.setBounds(rect);
    record.view.setVisible(true);
  };

  const emitState = (
    tabId: string,
    record: TabRecord,
    extra: { title?: string; loading?: boolean; error?: string; url?: string },
  ) => {
    const webContents = record.view.webContents;
    if (webContents.isDestroyed()) return;
    const url = extra.url ?? webContents.getURL();
    if (!url || url === "about:blank") return;
    if (classifySidebarNavigation(url, ctx.getHomeOrigin(), true) !== "allow") return;
    const history = webContents.navigationHistory;
    emit({
      tabId,
      kind: "state",
      url,
      ...(extra.title !== undefined ? { title: extra.title } : {}),
      ...(extra.loading !== undefined ? { loading: extra.loading } : {}),
      canGoBack: history.canGoBack(),
      canGoForward: history.canGoForward(),
      ...(extra.error !== undefined ? { error: extra.error } : {}),
    });
  };

  const wireView = (tabId: string, record: TabRecord) => {
    const webContents = record.view.webContents;
    const guard = (event: { preventDefault(): void }, url: string, isMainFrame: boolean) => {
      if (!isMainFrame) return;
      const decision = classifySidebarNavigation(url, ctx.getHomeOrigin(), record.hasLoadedHttp);
      if (decision === "block") {
        event.preventDefault();
      } else if (decision === "allow") {
        record.hasLoadedHttp = true;
      }
    };
    const current = () => tabs.get(tabId) === record;

    webContents.setWindowOpenHandler(({ url }) => {
      if (current() && classifySidebarNavigation(url, ctx.getHomeOrigin(), true) === "allow") {
        emit({ tabId, kind: "openTab", url });
      }
      return { action: "deny" };
    });
    webContents.on("will-navigate", (event) => guard(event, event.url, event.isMainFrame));
    webContents.on("will-redirect", (event) => guard(event, event.url, event.isMainFrame));
    webContents.on("did-start-loading", () => {
      if (!current()) return;
      void record.annotate.disable(true);
      emitState(tabId, record, { loading: true });
    });
    webContents.on("did-stop-loading", () => {
      if (current()) emitState(tabId, record, { loading: false });
    });
    webContents.on("did-navigate", () => {
      if (!current()) return;
      void record.annotate.disable(false);
      emitState(tabId, record, {});
    });
    webContents.on("did-navigate-in-page", (_event, _url, isMainFrame) => {
      if (!current() || !isMainFrame) return;
      void record.annotate.disable(true);
      emitState(tabId, record, {});
    });
    webContents.on("page-title-updated", (_event, title) => {
      if (current()) emitState(tabId, record, { title });
    });
    webContents.on(
      "did-fail-load",
      (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
        if (!current() || !isMainFrame || errorCode === ERR_ABORTED) return;
        void record.annotate.disable(false);
        emitState(tabId, record, {
          url: validatedURL,
          loading: false,
          error: errorDescription || `Load failed (${errorCode})`,
        });
      },
    );
    webContents.on("context-menu", (_event, params) => {
      if (!current() || webContents.isDestroyed() || record.host.isDestroyed()) return;
      const history = webContents.navigationHistory;
      const runIfAlive = (fn: () => void) => {
        if (current() && !webContents.isDestroyed()) fn();
      };
      const template = buildSidebarContextMenuTemplate({
        locale,
        params,
        canGoBack: history.canGoBack(),
        canGoForward: history.canGoForward(),
        homeOrigin: ctx.getHomeOrigin(),
        actions: {
          undo: () => runIfAlive(() => webContents.undo()),
          redo: () => runIfAlive(() => webContents.redo()),
          cut: () => runIfAlive(() => webContents.cut()),
          copy: () => runIfAlive(() => webContents.copy()),
          paste: () => runIfAlive(() => webContents.paste()),
          selectAll: () => runIfAlive(() => webContents.selectAll()),
          copyImageAt: (x, y) => runIfAlive(() => webContents.copyImageAt(x, y)),
          copyText: (text) => writeClipboardText(text),
          openInSidebarTab: (url) => {
            if (
              current() &&
              classifySidebarNavigation(url, ctx.getHomeOrigin(), true) === "allow"
            ) {
              emit({ tabId, kind: "openTab", url });
            }
          },
          openExternal: (url) => {
            void Promise.resolve(openExternal(url)).catch(() => {});
          },
          goBack: () =>
            runIfAlive(() => {
              if (webContents.navigationHistory.canGoBack()) {
                webContents.navigationHistory.goBack();
              }
            }),
          goForward: () =>
            runIfAlive(() => {
              if (webContents.navigationHistory.canGoForward()) {
                webContents.navigationHistory.goForward();
              }
            }),
          reload: () => runIfAlive(() => webContents.reload()),
        },
      });
      const menu = buildContextMenu(template);
      if (!record.host.isDestroyed()) {
        menu.popup({ window: record.host });
      }
    });
    if (platform !== "darwin") {
      webContents.on("before-input-event", (event, input: Input) => {
        if (
          !current() ||
          webContents.isDestroyed() ||
          input.type !== "keyDown" ||
          input.isComposing
        ) {
          return;
        }
        const isF5 =
          (input.key === "F5" || input.code === "F5") &&
          !input.alt &&
          !input.meta &&
          !input.control &&
          !input.shift;
        const isCtrlR =
          input.control &&
          !input.alt &&
          !input.meta &&
          !input.shift &&
          (input.key.toLowerCase() === "r" || input.code === "KeyR");
        if (isF5 || isCtrlR) {
          event.preventDefault();
          webContents.reload();
          return;
        }
        if (input.alt && !input.control && !input.meta && !input.shift) {
          if (input.key === "ArrowLeft" || input.code === "ArrowLeft") {
            event.preventDefault();
            if (webContents.navigationHistory.canGoBack()) {
              webContents.navigationHistory.goBack();
            }
          } else if (input.key === "ArrowRight" || input.code === "ArrowRight") {
            event.preventDefault();
            if (webContents.navigationHistory.canGoForward()) {
              webContents.navigationHistory.goForward();
            }
          }
        }
      });
    }
    webContents.on("render-process-gone", () => {
      if (!current()) return;
      tabs.delete(tabId);
      destroyRecord(record);
      emit({ tabId, kind: "closed" });
    });
  };

  const load = async (tabId: string, record: TabRecord, url: string) => {
    await record.annotate.disable(true);
    if (tabs.get(tabId) !== record || !isAlive(record)) return;
    record.hasLoadedHttp = true;
    // Failures surface through `did-fail-load`; superseded loads reject with ERR_ABORTED.
    record.view.webContents.loadURL(url).catch(() => {});
  };

  const evictOverflow = (keepTabId: string) => {
    while (tabs.size > MAX_SIDEBAR_VIEWS) {
      let oldestId: string | null = null;
      let oldestUsed = Number.POSITIVE_INFINITY;
      for (const [candidateId, candidate] of tabs) {
        if (candidateId !== keepTabId && candidate.lastUsed < oldestUsed) {
          oldestId = candidateId;
          oldestUsed = candidate.lastUsed;
        }
      }
      if (oldestId === null) return;
      const evicted = tabs.get(oldestId)!;
      tabs.delete(oldestId);
      destroyRecord(evicted);
      emit({ tabId: oldestId, kind: "closed" });
    }
  };

  const lookup = (tabId: string): TabRecord | null => {
    const record = tabs.get(tabId);
    if (!record) return null;
    if (!isAlive(record)) {
      tabs.delete(tabId);
      destroyRecord(record);
      return null;
    }
    record.lastUsed = now();
    return record;
  };

  return {
    async ensure(tabId, bounds, url) {
      validateTabId(tabId);
      const validated =
        url === undefined || url === null
          ? null
          : validateSidebarNavigationUrl(url, ctx.getHomeOrigin());

      const existing = lookup(tabId);
      if (existing) {
        applyBounds(existing, bounds);
        if (validated) await load(tabId, existing, validated);
        return;
      }

      const host = deps.getMainWindow();
      if (!host || host.isDestroyed()) throw new Error("Main desktop window is unavailable");
      const view = createView(sidebarWebContentsViewOptions());
      configureSidebarSession(view.webContents.session);
      const annotate = new SidebarBrowserAnnotateHandle({
        tabId,
        host,
        webContents: view.webContents,
        emit,
        canEnable: () => {
          const wc = view.webContents;
          if (tabs.get(tabId) !== record || !isAlive(record) || wc.isCrashed() || wc.isLoading()) {
            return false;
          }
          try {
            validateSidebarNavigationUrl(wc.getURL(), ctx.getHomeOrigin());
            return true;
          } catch {
            return false;
          }
        },
      });
      const record: TabRecord = { view, host, annotate, lastUsed: now(), hasLoadedHttp: false };
      tabs.set(tabId, record);
      wireView(tabId, record);
      host.contentView.addChildView(view);
      applyBounds(record, bounds);
      evictOverflow(tabId);
      if (validated) await load(tabId, record, validated);
    },

    async navigate(tabId, url) {
      validateTabId(tabId);
      const target = validateSidebarNavigationUrl(url, ctx.getHomeOrigin());
      if (!tabs.has(tabId)) throw new Error("Sidebar browser tab has not been created");
      const record = lookup(tabId);
      if (!record) throw new Error("Sidebar browser view is no longer active");
      await load(tabId, record, target);
    },

    async setBounds(tabId, bounds) {
      validateTabId(tabId);
      const record = lookup(tabId);
      if (record) applyBounds(record, bounds);
    },

    async setAnnotate(tabId, enabled) {
      validateTabId(tabId);
      const record = lookup(tabId);
      if (!record) return false;
      if (!enabled) {
        await record.annotate.disable();
        return false;
      }
      const previous = [];
      for (const other of tabs.values()) {
        if (other !== record) previous.push(other.annotate.disable());
      }
      return record.annotate.enable(previous);
    },

    async navAction(tabId, action) {
      validateTabId(tabId);
      const parsed = parseSidebarNavAction(action);
      const record = lookup(tabId);
      if (!record) return;
      await record.annotate.disable(true);
      if (tabs.get(tabId) !== record || !isAlive(record)) return;
      const webContents = record.view.webContents;
      if (parsed === "reload") {
        webContents.reload();
      } else if (parsed === "back") {
        if (webContents.navigationHistory.canGoBack()) webContents.navigationHistory.goBack();
      } else if (webContents.navigationHistory.canGoForward()) {
        webContents.navigationHistory.goForward();
      }
    },

    async close(tabId) {
      validateTabId(tabId);
      const record = tabs.get(tabId);
      if (!record) return;
      tabs.delete(tabId);
      destroyRecord(record);
    },

    closeAll() {
      const records = [...tabs.values()];
      tabs.clear();
      for (const record of records) destroyRecord(record);
    },

    setZoomFactor(factor) {
      if (Number.isFinite(factor) && factor > 0) explicitZoomFactor = factor;
    },

    hasActiveTab() {
      return tabs.size > 0;
    },
  };
}
