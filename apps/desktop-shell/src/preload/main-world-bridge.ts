import type { PreloadBootstrapConfig } from "../main/core/types.js";
import { BUILTIN_NOTIFICATION_SOUNDS } from "../shared/contracts.js";
import { installNotificationBridge } from "./notification-bridge.js";

export interface MainWorldShellEvent {
  type: string;
  hidden?: boolean;
  focused?: boolean;
  revision?: number;
  commandId?: string;
  payload?: unknown;
  route?: string;
  origin?: string;
  reason?: string;
}

export interface PreloadBridgeTransport {
  invoke(command: string, args?: Record<string, unknown>): Promise<unknown>;
  subscribe(listener: (event: MainWorldShellEvent) => void): () => void;
  getFolderPath(file: unknown): string;
}

export interface MainWorldWindow extends Window {
  CustomEvent: typeof CustomEvent;
  MutationObserver: typeof MutationObserver;
  ErrorEvent: typeof ErrorEvent;
  Element: typeof Element;
  File: typeof File;
  [key: string]: unknown;
}

/**
 * Self-contained Main-World bridge installer.
 * Must NOT reference module-level helpers or imports inside its body so it can be
 * serialized via `installMainWorldBridge.toString()` for `webFrame.executeJavaScript(...)`
 * while remaining directly callable in jsdom unit tests.
 */
export function installMainWorldBridge(
  win: MainWorldWindow,
  doc: Document,
  transport: PreloadBridgeTransport,
  config: PreloadBootstrapConfig,
  installNotifications: typeof installNotificationBridge = installNotificationBridge,
): void {
  if (win.top !== win) return;

  const invoke = (name: string, args?: Record<string, unknown>) => transport.invoke(name, args);
  const {
    appOrigin,
    onboarding,
    loading,
    isWindows,
    isMacos,
    supportsNativeDownloads,
    supportsSidebarBrowser,
    sidebarBrowserVersion,
    zoomLadder,
    initialZoomPercent,
    initialMenuBarIconVisible,
    bootId,
    homeOrigin,
    homeOriginNonce,
  } = config;

  const isEmbeddedPage =
    win.location.protocol + "//" + win.location.host === appOrigin &&
    (win.location.pathname === onboarding || win.location.pathname === loading);
  const isMainWebPage =
    (win.location.protocol === "http:" || win.location.protocol === "https:") &&
    (win.location.pathname === "/" ||
      win.location.pathname === "/index.html" ||
      win.location.pathname === "/extensions");
  if (!isEmbeddedPage && !isMainWebPage) return;

  win.__CODEXHOST_DESKTOP_SHELL__ = true;
  win.__CODEXHOST_ELECTRON_SHELL__ = true;

  const ZOOM_CACHE_KEY = "codexhost:desktop-shell-zoom-v1";
  const ZOOM_LADDER = Array.isArray(zoomLadder) && zoomLadder.length > 0 ? zoomLadder : [100];
  const bootPrefix = typeof bootId === "string" && bootId.length > 0 ? `${bootId}:` : "";

  const readInitialZoomPercent = (): number => {
    if (isEmbeddedPage) {
      try {
        const param = new URLSearchParams(win.location.search).get("zoom");
        if (param !== null) {
          const parsed = Number(param);
          if (ZOOM_LADDER.includes(parsed)) return parsed;
        }
      } catch {}
    } else if (bootPrefix) {
      try {
        const raw = win.localStorage?.getItem(ZOOM_CACHE_KEY);
        if (raw !== null && raw !== undefined && raw.startsWith(bootPrefix)) {
          const parsed = Number(raw.slice(bootPrefix.length));
          if (ZOOM_LADDER.includes(parsed)) return parsed;
        }
      } catch {}
    }
    return ZOOM_LADDER.includes(initialZoomPercent) ? initialZoomPercent : 100;
  };

  const writeCachedZoomPercent = (percent: number) => {
    if (isEmbeddedPage || !bootPrefix) return;
    try {
      win.localStorage?.setItem(ZOOM_CACHE_KEY, `${bootPrefix}${percent}`);
    } catch {}
  };

  let currentZoomState: { percent: number; ladder: readonly number[] } = {
    percent: readInitialZoomPercent(),
    ladder: ZOOM_LADDER,
  };
  let currentZoomRevision = -1;
  let currentWinTitlebarHeight = 36;
  const zoomListeners = new Set<(state: { percent: number; ladder: readonly number[] }) => void>();

  let shellHidden = false;
  let shellFocused = true;
  let visibilityRevision = -1;
  const shellFocusAuthority = !isEmbeddedPage && config.isMainWindow !== false;
  let applyZoomCssVar: (percent: number) => void = () => {};
  let applyWindowHiddenAttr: () => void = () => {};
  let showZoomToast: (percent: number) => void = () => {};

  const normalizeZoomState = (raw: unknown) => {
    if (!raw || typeof raw !== "object")
      return { state: currentZoomState, revision: null as number | null };
    const r = raw as { ladder?: unknown; percent?: unknown; revision?: unknown };
    const ladder =
      Array.isArray(r.ladder) && r.ladder.length > 0
        ? r.ladder.filter((v): v is number => typeof v === "number" && Number.isFinite(v))
        : currentZoomState.ladder;
    const percent =
      typeof r.percent === "number" && Number.isFinite(r.percent)
        ? r.percent
        : currentZoomState.percent;
    const revision =
      typeof r.revision === "number" && Number.isFinite(r.revision) ? r.revision : null;
    return { state: { percent, ladder }, revision };
  };

  const commitZoomState = (
    next: { percent: number; ladder: readonly number[] },
    revision: number | null,
    showFeedback: boolean,
  ) => {
    if (revision !== null) {
      if (revision < currentZoomRevision) return currentZoomState;
      currentZoomRevision = revision;
    }
    currentZoomState = next;
    writeCachedZoomPercent(next.percent);
    applyZoomCssVar(next.percent);
    if (showFeedback) showZoomToast(next.percent);
    for (const listener of [...zoomListeners]) {
      try {
        listener(currentZoomState);
      } catch {}
    }
    return currentZoomState;
  };

  const syncZoomFromShell = async () => {
    try {
      const raw = await invoke("window_zoom_get");
      if (!raw) return currentZoomState;
      const { state, revision } = normalizeZoomState(raw);
      return commitZoomState(state, revision, false);
    } catch {
      return currentZoomState;
    }
  };

  const mutateZoom = async (
    command: string,
    args: Record<string, unknown>,
    options?: { silent?: boolean },
  ) => {
    const raw = await invoke(command, args);
    if (!raw) return currentZoomState;
    const { state, revision } = normalizeZoomState(raw);
    return commitZoomState(state, revision, !(options && options.silent === true));
  };

  if (isEmbeddedPage && !win.__codexhostShell) {
    win.__codexhostShell = Object.freeze({
      chooseSurface: (surface: string, remember?: boolean) =>
        invoke("choose_surface", { surface, remember: Boolean(remember) }),
      retry: () => invoke("retry"),
      openConsole: () => invoke("open_console"),
      getState: () => invoke("get_state"),
      ensureWebAccess: () => invoke("ensure_web_access"),
      openWebBrowser: () => invoke("open_web_browser"),
    });
  }

  win.__codexhostShortcutRecording = Object.freeze({
    set: async (active: boolean) => {
      await invoke("shortcut_recording_set", { active: Boolean(active) });
    },
  });

  win.__codexhostZoom = Object.freeze({
    getState: () => currentZoomState,
    refresh: () => syncZoomFromShell(),
    setPercent: (percent: number, options?: { silent?: boolean }) =>
      mutateZoom("window_zoom_set", { percent: Math.round(Number(percent)) }, options),
    step: (delta: number, options?: { silent?: boolean }) =>
      mutateZoom("window_zoom_step", { delta }, options),
    subscribe: (listener: (state: { percent: number; ladder: readonly number[] }) => void) => {
      if (typeof listener !== "function") return () => {};
      zoomListeners.add(listener);
      return () => {
        zoomListeners.delete(listener);
      };
    },
  });

  const MENU_BAR_CACHE_KEY = "codexhost:desktop-shell-menu-bar-v1";
  const menuBarBridgeEnabled = isMacos && !isEmbeddedPage && config.isMainWindow !== false;
  // Installed with the other home-origin-only bridges; every install starts from fresh state.
  const installMenuBarBridge = () => {
    let currentMenuBarState = { visible: initialMenuBarIconVisible !== false };
    if (bootPrefix) {
      try {
        const raw = win.localStorage?.getItem(MENU_BAR_CACHE_KEY);
        const value = raw?.startsWith(bootPrefix) ? raw.slice(bootPrefix.length) : "";
        if (value === "1" || value === "0") currentMenuBarState.visible = value === "1";
      } catch {}
    }
    let currentMenuBarRevision = -1;
    const menuBarListeners = new Set<(state: { visible: boolean }) => void>();
    const commitMenuBarState = (next: { visible: boolean }, revision: unknown) => {
      const parsed = typeof revision === "number" && Number.isFinite(revision) ? revision : null;
      if (parsed !== null) {
        if (parsed < currentMenuBarRevision) return currentMenuBarState;
        currentMenuBarRevision = parsed;
      }
      currentMenuBarState = next;
      if (bootPrefix) {
        try {
          win.localStorage?.setItem(MENU_BAR_CACHE_KEY, `${bootPrefix}${next.visible ? "1" : "0"}`);
        } catch {}
      }
      for (const listener of [...menuBarListeners]) {
        try {
          listener(currentMenuBarState);
        } catch {}
      }
      return currentMenuBarState;
    };
    const applyMenuBarState = (raw: unknown) => {
      if (!raw || typeof raw !== "object") return currentMenuBarState;
      const r = raw as { visible?: unknown; revision?: unknown };
      const visible = typeof r.visible === "boolean" ? r.visible : currentMenuBarState.visible;
      return commitMenuBarState({ visible }, r.revision);
    };
    const syncMenuBarFromShell = async () => {
      try {
        return applyMenuBarState(await invoke("menu_bar_icon_get"));
      } catch {
        return currentMenuBarState;
      }
    };
    win.__codexhostMenuBarIcon = Object.freeze({
      getState: () => currentMenuBarState,
      refresh: () => syncMenuBarFromShell(),
      setVisible: async (visible: boolean) =>
        applyMenuBarState(await invoke("menu_bar_icon_set", { visible: Boolean(visible) })),
      subscribe: (listener: (state: { visible: boolean }) => void) => {
        if (typeof listener !== "function") return () => {};
        menuBarListeners.add(listener);
        return () => {
          menuBarListeners.delete(listener);
        };
      },
    });
    void syncMenuBarFromShell();
  };
  const applyShellVisibility = (hidden: unknown, focused?: unknown, revision?: unknown) => {
    const parsedRevision =
      typeof revision === "number" && Number.isFinite(revision) ? revision : null;
    if (parsedRevision !== null) {
      if (parsedRevision < visibilityRevision) return;
      visibilityRevision = parsedRevision;
    }
    const nextHidden = Boolean(hidden);
    const nextFocused = nextHidden
      ? false
      : typeof focused === "boolean"
        ? focused
        : shellHidden
          ? true
          : shellFocused;
    const hiddenChanged = nextHidden !== shellHidden;
    const focusedChanged = nextFocused !== shellFocused;
    shellHidden = nextHidden;
    shellFocused = nextFocused;
    win.__codexhostWindowHidden = shellHidden;
    if (shellFocusAuthority) win.__codexhostWindowFocused = shellFocused;
    applyWindowHiddenAttr();
    if (hiddenChanged) {
      try {
        win.dispatchEvent(
          new win.CustomEvent("codexhost:window-hidden-change", {
            detail: { hidden: shellHidden },
          }),
        );
      } catch {}
    }
    if (shellFocusAuthority && focusedChanged) {
      try {
        win.dispatchEvent(
          new win.CustomEvent("codexhost:window-focus-change", {
            detail: { focused: shellFocused },
          }),
        );
      } catch {}
    }
  };

  const syncVisibilityFromShell = async () => {
    try {
      const raw = (await invoke("window_visibility_get")) as {
        hidden?: unknown;
        focused?: unknown;
        revision?: unknown;
      } | null;
      if (!raw || typeof raw !== "object") return;
      applyShellVisibility(raw.hidden, raw.focused, raw.revision);
    } catch {}
  };

  win.__codexhostWindowHidden = false;
  win.__codexhostShellFocusAuthority = shellFocusAuthority;
  if (shellFocusAuthority) win.__codexhostWindowFocused = true;
  win.__codexhostSetWindowHidden = (hidden: unknown, revision?: unknown) => {
    applyShellVisibility(hidden, undefined, revision);
  };

  const normalizeOrigin = (raw: unknown): string | null => {
    if (typeof raw !== "string" || raw.length === 0) return null;
    try {
      const parsed = new URL(raw);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
      if (parsed.username !== "" || parsed.password !== "") return null;
      return parsed.origin && parsed.origin !== "null" ? parsed.origin : null;
    } catch {
      return null;
    }
  };

  const currentOrigin = normalizeOrigin(win.location.href);
  const matchesExactHomeOrigin = (expectedOrigin: unknown): boolean => {
    const normalized = normalizeOrigin(expectedOrigin);
    return currentOrigin !== null && normalized !== null && currentOrigin === normalized;
  };

  let localBridgesInstalled = false;
  let stopLocalStartupDiagnostics: (() => void) | null = null;
  let applyHomeOrigin: (expectedOrigin: unknown) => void = () => {};

  if (!isEmbeddedPage) {
    const setHostSwitcherBridge = (includeLocal: boolean) => {
      if (supportsNativeDownloads === false) return;
      win.__codexhostDesktopHostSwitcher = Object.freeze(
        includeLocal
          ? {
              getState: () => invoke("host_switch_state"),
              navigate: (
                url: unknown,
                homeMeta?: { homeNodeId?: unknown; homeName?: unknown; homePlatform?: unknown },
              ) =>
                invoke("host_switch_navigate", {
                  url: String(url ?? ""),
                  homeNodeId: typeof homeMeta?.homeNodeId === "string" ? homeMeta.homeNodeId : null,
                  homeName:
                    typeof homeMeta?.homeName === "string" && homeMeta.homeName.trim().length > 0
                      ? homeMeta.homeName.trim()
                      : null,
                  homePlatform:
                    typeof homeMeta?.homePlatform === "string" &&
                    homeMeta.homePlatform.trim().length > 0
                      ? homeMeta.homePlatform.trim()
                      : null,
                }),
              returnHome: () => invoke("host_switch_return_home"),
            }
          : {
              getState: () => invoke("host_switch_state"),
              returnHome: () => invoke("host_switch_return_home"),
            },
      );
    };
    setHostSwitcherBridge(false);

    const openSessionBridge = (route: unknown, title?: unknown) =>
      invoke("window_open_session", {
        route: String(route ?? ""),
        title: typeof title === "string" && title.trim().length > 0 ? title.trim() : null,
      });

    const setWindowsBridge = (includeLocal: boolean) => {
      win.__codexhostWindows = Object.freeze(
        includeLocal && supportsNativeDownloads !== false
          ? {
              openSession: openSessionBridge,
              allowForeground: () => invoke("window_allow_foreground"),
            }
          : {
              openSession: openSessionBridge,
            },
      );
    };
    setWindowsBridge(false);

    win.__codexhostDispatchMenuCommand = (commandId: unknown) => {
      if (typeof commandId !== "string" || commandId.length === 0 || commandId.length > 128) return;
      try {
        win.dispatchEvent(
          new win.CustomEvent("codexhost:menu-command", { detail: { command: commandId } }),
        );
      } catch {}
    };

    const installLocalStartupDiagnostics = () => {
      const redacted = "[redacted]";
      const stripControls = (value: string) => value.replace(/[\p{Cc}\p{Cs}]/gu, "");
      const limitField = (value: string) =>
        Array.from(stripControls(value)).slice(0, 2048).join("");
      const sanitizeUrl = (value: unknown) => {
        if (typeof value !== "string" || !value) return "";
        if (value.length > 16384) return redacted;
        try {
          const url = new URL(value, doc.baseURI);
          if (url.protocol === "http:" || url.protocol === "https:") {
            return limitField(url.origin + url.pathname);
          }
        } catch {}
        return redacted;
      };
      const sanitizeText = (value: unknown) => {
        if (typeof value !== "string") return "";
        if (value.length > 16384) return redacted;
        const clean = stripControls(value)
          .split(/\s+/)
          .map((word) => {
            const slash = word.indexOf("//");
            if (slash !== -1) {
              const match = word.slice(0, slash).match(/^([(\[{"']*)(https?:)$/i);
              return match ? match[1] + sanitizeUrl(word.slice(match[1].length)) : redacted;
            }
            return word.split(/[?#]/, 1)[0];
          })
          .join(" ");
        const credentialCheck = clean.replace(/\s/g, "").toLowerCase();
        if (/token(?:=|%3d)|bearer/i.test(credentialCheck)) return redacted;
        return limitField(clean);
      };

      const maxReports = 10;
      let reports = 0;
      const mounted = () => Boolean(doc.getElementById("root")?.firstChild);
      const observer = new win.MutationObserver(() => {
        if (mounted()) stopReporting();
      });
      const stopReporting = () => {
        observer.disconnect();
        win.removeEventListener("error", onStartupError, true);
        win.removeEventListener("unhandledrejection", onStartupRejection);
      };
      const position = (value: unknown) =>
        typeof value === "number" && Number.isInteger(value) && value > 0 && value <= 0xffffffff
          ? value
          : null;
      const report = (
        kind: string,
        readDetails: () => {
          source?: unknown;
          message?: unknown;
          stack?: unknown;
          line?: unknown;
          column?: unknown;
        },
      ) => {
        if (mounted() || reports >= maxReports) {
          stopReporting();
          return;
        }
        if (++reports === maxReports) stopReporting();
        try {
          const { source, message, stack, line, column } = readDetails();
          invoke("startup_diagnostic_report", {
            diagnostic: {
              kind,
              page: sanitizeUrl(win.location.href),
              source: sanitizeUrl(source),
              message: sanitizeText(message),
              stack: sanitizeText(stack),
              line: position(line),
              column: position(column),
            },
          })?.catch(() => {});
        } catch {}
      };
      const onStartupError = (event: Event) => {
        if (event instanceof win.ErrorEvent) {
          report("error", () => ({
            source: event.filename,
            message: event.message,
            stack: (event.error as { stack?: string } | null)?.stack,
            line: event.lineno,
            column: event.colno,
          }));
        } else if (event.target instanceof win.Element) {
          report("resource-error", () => ({
            source:
              event.target instanceof win.Element
                ? event.target.getAttribute("src") || event.target.getAttribute("href")
                : "",
            message: "Startup resource failed to load",
          }));
        }
      };
      const onStartupRejection = (event: PromiseRejectionEvent) => {
        const reason = event.reason as { message?: string; stack?: string } | string | null;
        report("unhandled-rejection", () => ({
          message: typeof reason === "string" ? reason : reason?.message,
          stack: typeof reason === "object" && reason ? reason.stack : undefined,
        }));
      };
      if (!mounted()) {
        win.addEventListener("error", onStartupError, true);
        win.addEventListener("unhandledrejection", onStartupRejection);
        observer.observe(doc, { childList: true, subtree: true });
      }
      return stopReporting;
    };

    const installLocalBridges = () => {
      if (localBridgesInstalled) return;
      localBridgesInstalled = true;
      if (menuBarBridgeEnabled) installMenuBarBridge();
      if (config.isMainWindow !== false) {
        win.__codexhostKeepAwake = Object.freeze({
          get: () => invoke("keep_awake_get"),
          set: (enabled: boolean) => invoke("keep_awake_set", { enabled }),
        });
      }

      const draftSources = new Set<unknown>();
      win.__codexhostSetDraftInMemory = (source: unknown, active: boolean) => {
        const wasActive = draftSources.size > 0;
        if (active) draftSources.add(source);
        else draftSources.delete(source);
        if (wasActive !== draftSources.size > 0) {
          invoke("window_set_memory_draft", { active: draftSources.size > 0 })?.catch(() => {});
        }
      };

      const mediaActivitySources = new Set<string>();
      win.__codexhostSetMediaActivity = (source: unknown, active: boolean) => {
        if (typeof source !== "string") return;
        const normalized = source.trim();
        if (normalized.length === 0 || normalized.length > 64) return;
        const nextActive = Boolean(active);
        const wasActive = mediaActivitySources.has(normalized);
        if (nextActive) {
          if (wasActive || mediaActivitySources.size >= 16) return;
          mediaActivitySources.add(normalized);
        } else {
          if (!wasActive) return;
          mediaActivitySources.delete(normalized);
        }
        invoke("window_set_media_activity", { source: normalized, active: nextActive })?.catch(
          () => {},
        );
      };

      installNotifications(win, invoke);

      win.__codexhostCodexDesktop = Object.freeze({
        isInstalled: async () => Boolean(await invoke("codex_desktop_installed")),
        open: async () => {
          await invoke("open_codex_desktop");
        },
      });

      win.__codexhostFonts = Object.freeze({
        listFamilies: () => invoke("list_system_fonts"),
      });

      setHostSwitcherBridge(true);
      setWindowsBridge(true);

      const HOST_ROUTE_SUBSCRIBE_TIMEOUT_MS = 5000;
      const hostRouteListeners = new Set<(route: string) => void>();
      let pendingHostRoute: { route: string; revision: number } | null = null;
      let pendingHostRouteTimer: number | null = null;

      const clearPendingHostRouteTimer = () => {
        if (pendingHostRouteTimer === null) return;
        win.clearTimeout(pendingHostRouteTimer);
        pendingHostRouteTimer = null;
      };
      const resolveHostRouteDispatch = (revision: number, accepted: boolean) => {
        invoke("resolve_host_route_dispatch", { revision, accepted })?.catch(() => {});
      };
      const declinePendingHostRoute = () => {
        if (pendingHostRoute === null) return;
        const { revision } = pendingHostRoute;
        pendingHostRoute = null;
        clearPendingHostRouteTimer();
        resolveHostRouteDispatch(revision, false);
      };
      const armPendingHostRouteTimer = () => {
        if (
          pendingHostRoute === null ||
          hostRouteListeners.size > 0 ||
          pendingHostRouteTimer !== null
        ) {
          return;
        }
        const queuedRevision = pendingHostRoute.revision;
        pendingHostRouteTimer = win.setTimeout(() => {
          pendingHostRouteTimer = null;
          if (pendingHostRoute !== null && pendingHostRoute.revision === queuedRevision) {
            declinePendingHostRoute();
          }
        }, HOST_ROUTE_SUBSCRIBE_TIMEOUT_MS);
      };
      const resolvePendingHostRoute = () => {
        if (pendingHostRoute === null) return;
        if (doc.getElementById("root") === null) {
          if (doc.readyState === "loading") {
            armPendingHostRouteTimer();
            return;
          }
          declinePendingHostRoute();
          return;
        }
        armPendingHostRouteTimer();
      };

      doc.addEventListener("DOMContentLoaded", resolvePendingHostRoute, { once: true });
      win.__codexhostDispatchHostRoute = (route: unknown, revision: number) => {
        if (typeof route !== "string" || route.length === 0) return;
        if (hostRouteListeners.size > 0) {
          for (const listener of [...hostRouteListeners]) {
            try {
              listener(route);
            } catch {}
          }
          resolveHostRouteDispatch(revision, true);
          return;
        }
        pendingHostRoute = { route, revision };
        clearPendingHostRouteTimer();
        resolvePendingHostRoute();
      };
      win.__codexhostHostNavigation = Object.freeze({
        onRoute: (listener: (route: string) => void) => {
          if (typeof listener !== "function") return () => {};
          hostRouteListeners.add(listener);
          if (pendingHostRoute !== null) {
            const { route, revision } = pendingHostRoute;
            pendingHostRoute = null;
            clearPendingHostRouteTimer();
            try {
              listener(route);
            } catch {}
            resolveHostRouteDispatch(revision, true);
          }
          return () => {
            hostRouteListeners.delete(listener);
          };
        },
      });

      if (supportsNativeDownloads !== false) {
        const downloadListeners = new Set<(payload: Record<string, unknown>) => void>();
        const pendingDownloadEvents: Array<Record<string, unknown>> = [];
        const isTerminal = (phase: unknown) =>
          phase === "completed" || phase === "failed" || phase === "cancelled";

        const dispatchDownloadEvent = (payload: unknown) => {
          if (!payload || typeof payload !== "object") return;
          const ev = payload as Record<string, unknown>;
          if (typeof ev.id !== "string") return;
          if (downloadListeners.size === 0) {
            if (!isTerminal(ev.phase)) {
              const idx = pendingDownloadEvents.findIndex(
                (item) => item.id === ev.id && !isTerminal(item.phase),
              );
              if (idx !== -1) {
                pendingDownloadEvents[idx] = ev;
                return;
              }
            }
            pendingDownloadEvents.push(ev);
            while (pendingDownloadEvents.length > 32) {
              const evictIdx = pendingDownloadEvents.findIndex((item) => !isTerminal(item.phase));
              if (evictIdx !== -1) pendingDownloadEvents.splice(evictIdx, 1);
              else pendingDownloadEvents.shift();
            }
            return;
          }
          for (const listener of [...downloadListeners]) {
            try {
              listener(ev);
            } catch {}
          }
        };

        win.__codexhostDispatchDownloadEvent = dispatchDownloadEvent;
        win.__codexhostDownloads = Object.freeze({
          start: async (params: Record<string, unknown>) => {
            await invoke("download_start", {
              id: String(params?.id ?? ""),
              sessionId: String(params?.sessionId ?? ""),
              path: String(params?.path ?? ""),
              suggestedName:
                typeof params?.suggestedName === "string" && params.suggestedName.length > 0
                  ? params.suggestedName
                  : null,
            });
          },
          cancel: async (id: string) =>
            Boolean(await invoke("download_cancel", { id: String(id ?? "") })),
          reveal: async (id: string) => {
            await invoke("download_reveal", { id: String(id ?? "") });
          },
          subscribe: (listener: (payload: Record<string, unknown>) => void) => {
            if (typeof listener !== "function") return () => {};
            downloadListeners.add(listener);
            if (pendingDownloadEvents.length > 0) {
              const queued = pendingDownloadEvents.splice(0, pendingDownloadEvents.length);
              for (const ev of queued) {
                try {
                  listener(ev);
                } catch {}
              }
            }
            return () => {
              downloadListeners.delete(listener);
            };
          },
        });
      }

      if (supportsSidebarBrowser) {
        const sidebarListeners = new Set<(payload: Record<string, unknown>) => void>();
        const normalizeBounds = (bounds: Record<string, unknown> | null | undefined) => ({
          x: Number(bounds?.x ?? 0),
          y: Number(bounds?.y ?? 0),
          width: Number(bounds?.width ?? 0),
          height: Number(bounds?.height ?? 0),
          visible: Boolean(bounds?.visible),
          viewportWidth:
            typeof bounds?.viewportWidth === "number" && Number.isFinite(bounds.viewportWidth)
              ? bounds.viewportWidth
              : win.innerWidth,
          viewportHeight:
            typeof bounds?.viewportHeight === "number" && Number.isFinite(bounds.viewportHeight)
              ? bounds.viewportHeight
              : win.innerHeight,
        });

        const dispatchSidebarBrowserEvent = (payload: unknown) => {
          if (!payload || typeof payload !== "object") return;
          const ev = payload as Record<string, unknown>;
          if (typeof ev.tabId !== "string") return;
          try {
            win.dispatchEvent(
              new win.CustomEvent("codexhost:sidebar-browser-state", { detail: ev }),
            );
          } catch {}
          for (const listener of [...sidebarListeners]) {
            try {
              listener(ev);
            } catch {}
          }
        };

        win.__codexhostDispatchSidebarBrowserEvent = dispatchSidebarBrowserEvent;
        win.__codexhostShell = Object.freeze({
          sidebarBrowser: Object.freeze({
            version:
              typeof sidebarBrowserVersion === "number" && Number.isFinite(sidebarBrowserVersion)
                ? sidebarBrowserVersion
                : 1,
            ensure: async (tabId: string, bounds: Record<string, unknown>, url?: string | null) => {
              await invoke("sidebar_browser_ensure", {
                tabId: String(tabId ?? ""),
                bounds: normalizeBounds(bounds),
                url: typeof url === "string" && url.length > 0 ? url : null,
              });
            },
            navigate: async (tabId: string, url: string) => {
              await invoke("sidebar_browser_navigate", {
                tabId: String(tabId ?? ""),
                url: String(url ?? ""),
              });
            },
            // prettier-ignore
            setAnnotate: (tabId: string, enabled: boolean) =>
              invoke("sidebar_browser_set_annotate", { tabId: String(tabId ?? ""), enabled: Boolean(enabled) }),
            setBounds: async (tabId: string, bounds: Record<string, unknown>) => {
              await invoke("sidebar_browser_set_bounds", {
                tabId: String(tabId ?? ""),
                bounds: normalizeBounds(bounds),
              });
            },
            navAction: async (tabId: string, action: string) => {
              await invoke("sidebar_browser_nav_action", {
                tabId: String(tabId ?? ""),
                action: String(action ?? ""),
              });
            },
            close: async (tabId: string) => {
              await invoke("sidebar_browser_close", { tabId: String(tabId ?? "") });
            },
            subscribe: (listener: (payload: Record<string, unknown>) => void) => {
              if (typeof listener !== "function") return () => {};
              sidebarListeners.add(listener);
              return () => {
                sidebarListeners.delete(listener);
              };
            },
            cookieImport: Object.freeze({
              listSources: () => invoke("sidebar_browser_import_list_sources"),
              listSites: (browserId: string, profileId: string) =>
                invoke("sidebar_browser_import_list_sites", {
                  browserId: String(browserId ?? ""),
                  profileId: String(profileId ?? ""),
                }),
              importSites: (browserId: string, profileId: string, sites: readonly string[]) =>
                invoke("sidebar_browser_import_run", {
                  browserId: String(browserId ?? ""),
                  profileId: String(profileId ?? ""),
                  sites: Array.isArray(sites) ? sites.map((s) => String(s ?? "")) : [],
                }),
              cancel: () => invoke("sidebar_browser_import_cancel"),
              listImported: () => invoke("sidebar_browser_import_manage", { action: "list" }),
              removeImportedSite: (site: string) =>
                invoke("sidebar_browser_import_manage", {
                  action: "remove",
                  site: String(site ?? ""),
                }),
              findOffer: (url: string) =>
                invoke("sidebar_browser_import_find_offer", { url: String(url ?? "") }),
            }),
          }),
        });
      }

      // Electron-native file/folder path resolution via webUtils.getPathForFile (HomeWeb only).
      const folderPath = (file: unknown): Promise<string> => {
        if (typeof win.File === "function" && !(file instanceof win.File)) {
          return Promise.resolve("");
        }
        try {
          const resolved = transport.getFolderPath(file);
          if (
            typeof resolved !== "string" ||
            resolved.length === 0 ||
            resolved.length > 4096 ||
            /[\u0000-\u001f\u007f]/.test(resolved)
          ) {
            return Promise.resolve("");
          }
          return Promise.resolve(resolved);
        } catch {
          return Promise.resolve("");
        }
      };
      win.__DSH_HOST_PATHS__ = Object.freeze({ pathFor: () => "", folderPath });
      stopLocalStartupDiagnostics = installLocalStartupDiagnostics();
    };

    const uninstallLocalBridges = () => {
      if (!localBridgesInstalled) return;
      localBridgesInstalled = false;
      stopLocalStartupDiagnostics?.();
      stopLocalStartupDiagnostics = null;
      delete win.__codexhostSetDraftInMemory;
      delete win.__codexhostSetMediaActivity;
      delete win.__codexhostDispatchNotificationClick;
      delete win.__codexhostTakeNotificationClick;
      delete win.__codexhostNotifications;
      delete win.__codexhostCodexDesktop;
      delete win.__codexhostFonts;
      if (menuBarBridgeEnabled) delete win.__codexhostMenuBarIcon;
      delete win.__codexhostKeepAwake;
      setHostSwitcherBridge(false);
      setWindowsBridge(false);
      delete win.__codexhostDispatchHostRoute;
      delete win.__codexhostHostNavigation;
      delete win.__codexhostDispatchDownloadEvent;
      delete win.__codexhostDownloads;
      delete win.__codexhostDispatchSidebarBrowserEvent;
      delete win.__codexhostShell;
      delete win.__DSH_HOST_PATHS__;
    };

    applyHomeOrigin = (expectedOrigin: unknown) => {
      if (matchesExactHomeOrigin(expectedOrigin)) {
        installLocalBridges();
      } else {
        uninstallLocalBridges();
      }
    };

    applyHomeOrigin(homeOrigin);
    win.__codexhostSyncHomeOrigin = (nonce: unknown, expectedOrigin: unknown) => {
      if (
        typeof homeOriginNonce !== "string" ||
        homeOriginNonce.length === 0 ||
        nonce !== homeOriginNonce
      ) {
        return;
      }
      applyHomeOrigin(expectedOrigin);
    };
  }

  transport.subscribe((event) => {
    if (!event || typeof event !== "object") return;
    switch (event.type) {
      case "window-hidden":
        applyShellVisibility(event.hidden, event.focused, event.revision);
        break;
      case "menu-command":
        if (typeof win.__codexhostDispatchMenuCommand === "function") {
          (win.__codexhostDispatchMenuCommand as (id: unknown) => void)(event.commandId);
        }
        break;
      case "sidebar-browser":
        if (typeof win.__codexhostDispatchSidebarBrowserEvent === "function") {
          (win.__codexhostDispatchSidebarBrowserEvent as (p: unknown) => void)(event.payload);
        }
        break;
      case "notification-click":
        if (!isEmbeddedPage && typeof win.__codexhostDispatchNotificationClick === "function") {
          void invoke("notification_take_click")
            .then((consumed) => {
              if (consumed && typeof win.__codexhostDispatchNotificationClick === "function") {
                (win.__codexhostDispatchNotificationClick as (p: unknown) => void)(consumed);
              }
            })
            .catch(() => {});
        }
        break;
      case "download":
        if (typeof win.__codexhostDispatchDownloadEvent === "function") {
          (win.__codexhostDispatchDownloadEvent as (p: unknown) => void)(event.payload);
        }
        break;
      case "host-route":
        if (typeof win.__codexhostDispatchHostRoute === "function") {
          (win.__codexhostDispatchHostRoute as (r: unknown, rev: unknown) => void)(
            event.route,
            event.revision,
          );
        } else if (typeof event.revision === "number") {
          invoke("resolve_host_route_dispatch", {
            revision: event.revision,
            accepted: false,
          })?.catch(() => {});
        }
        break;
      case "home-origin":
        applyHomeOrigin(event.origin);
        break;
      case "host-switch-failed":
        try {
          win.dispatchEvent(
            new win.CustomEvent("codexhost:host-switch-failed", {
              detail: {
                reason: typeof event.reason === "string" ? event.reason : "Navigation failed",
              },
            }),
          );
        } catch {}
        break;
    }
  });

  if (isEmbeddedPage) {
    let deadKey = false;
    const resetDeadKey = () => {
      deadKey = false;
    };
    const resolveEmbeddedZoomDelta = (event: KeyboardEvent): number | null => {
      const isDead = event.key === "Dead";
      const guarded = event.isComposing || deadKey || Boolean(event.getModifierState?.("AltGraph"));
      deadKey = isDead;
      if (event.defaultPrevented || guarded || isDead || event.altKey) return null;
      const primary = isMacos ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
      if (!primary) return null;
      if (event.key === "=" || event.key === "+") return 1;
      if (event.key === "-") return -1;
      if (event.key === "0") return 0;
      if (!event.shiftKey) {
        if (event.code === "Equal" || event.code === "NumpadAdd") return 1;
        if (event.code === "Minus" || event.code === "NumpadSubtract") return -1;
        if (event.code === "Digit0" || event.code === "Numpad0") return 0;
      }
      return null;
    };
    doc.addEventListener("compositionstart", resetDeadKey, true);
    doc.addEventListener("compositionend", resetDeadKey, true);
    doc.addEventListener("focusin", resetDeadKey, true);
    doc.addEventListener("pointerdown", resetDeadKey, true);
    win.addEventListener("blur", resetDeadKey);
    win.addEventListener("keydown", (event) => {
      const delta = resolveEmbeddedZoomDelta(event);
      if (delta === null) return;
      event.preventDefault();
      if (event.repeat) return;
      const zoomBridge = win.__codexhostZoom as {
        setPercent: (p: number) => Promise<unknown>;
        step: (d: number) => Promise<unknown>;
      };
      (delta === 0 ? zoomBridge.setPercent(100) : zoomBridge.step(delta)).catch(() => {});
    });
  }

  const detectDark = () => {
    const root = doc.documentElement;
    const theme = root?.getAttribute("data-theme");
    if (theme === "dark") return true;
    if (theme === "light") return false;
    if (doc.body?.hasAttribute("data-ds-dark-theme")) return true;
    if (doc.body && doc.getElementById("root")) return false;
    return win.matchMedia?.("(prefers-color-scheme: dark)")?.matches ?? false;
  };

  let lastSyncedWindowTheme: string | null = null;
  let lastSyncedAppIcon: { icon: string; menuBarIcon: string } | null = null;
  let windowThemeObserver: MutationObserver | null = null;
  const resolveWindowThemeSource = (fallbackSystem = false) => {
    const root = doc.documentElement;
    if (!root) return null;
    const source = root.getAttribute("data-ds-theme-source");
    if (source === "light" || source === "dark" || source === "system") return source;
    const embedded = root.getAttribute("data-theme");
    if (embedded === "light" || embedded === "dark") return embedded;
    return fallbackSystem ? "system" : null;
  };
  const syncWindowTheme = (fallbackSystem = false) => {
    const next = resolveWindowThemeSource(fallbackSystem);
    if (!next || next === lastSyncedWindowTheme) return;
    lastSyncedWindowTheme = next;
    invoke("window_set_theme", { theme: next })?.catch(() => {
      if (lastSyncedWindowTheme === next) lastSyncedWindowTheme = null;
    });
  };
  const syncWindowAppIcon = () => {
    if (isEmbeddedPage) return;
    const root = doc.documentElement;
    if (!root) return;
    const rawIcon = root.getAttribute("data-dsh-app-icon");
    if (!rawIcon) return;
    const rawMenuBar = root.getAttribute("data-dsh-menu-bar-icon") || "follow";
    const iconChanged = rawIcon !== lastSyncedAppIcon?.icon;
    if (!iconChanged && rawMenuBar === lastSyncedAppIcon?.menuBarIcon) return;
    const next = { icon: rawIcon, menuBarIcon: rawMenuBar };
    lastSyncedAppIcon = next;
    invoke("window_set_app_icon", next)
      ?.then(() => {
        // Notify only after the shell has saved the preference. The event carries no icon data.
        if (iconChanged) win.dispatchEvent(new win.CustomEvent("codexhost:app-icon-change"));
      })
      .catch(() => {
        if (lastSyncedAppIcon === next) lastSyncedAppIcon = null;
      });
  };
  const ensureWindowThemeObserver = () => {
    const root = doc.documentElement;
    if (!root || windowThemeObserver) return;
    const obs = new win.MutationObserver(() => {
      syncWindowTheme(isEmbeddedPage);
      syncWindowAppIcon();
    });
    windowThemeObserver = obs;
    obs.observe(root, {
      attributes: true,
      attributeFilter: [
        "data-ds-theme-source",
        "data-theme",
        "data-dsh-app-icon",
        "data-dsh-menu-bar-icon",
      ],
    });
    syncWindowTheme(false);
    syncWindowAppIcon();
    if (isEmbeddedPage) {
      if (doc.readyState === "loading") {
        doc.addEventListener("DOMContentLoaded", () => syncWindowTheme(true), { once: true });
      } else {
        syncWindowTheme(true);
      }
    }
  };

  applyZoomCssVar = (percent: number) => {
    const root = doc.documentElement;
    if (!root) return;
    const numeric = Number(percent);
    const scale = Number.isFinite(numeric) && numeric > 0 ? numeric / 100 : 1;
    root.style.setProperty("--dsh-shell-zoom", String(scale));
    if (isWindows) {
      const chromeScale = scale < 1 ? 1 / scale : 1;
      currentWinTitlebarHeight = Math.round(36 * chromeScale);
      const captionWidth = Math.round(138 * chromeScale);
      root.style.setProperty("--dsh-windows-titlebar-height", `${currentWinTitlebarHeight}px`);
      root.style.setProperty("--dsh-windows-caption-width", `${captionWidth}px`);
      root.style.setProperty("--dsh-windows-caption-scale", String(chromeScale));
    }
  };

  let zoomToastHost: HTMLDivElement | null = null;
  let zoomToastPill: HTMLDivElement | null = null;
  let zoomToastHideTimer = 0;
  let zoomToastClearTimer = 0;
  const syncZoomToastTheme = () => {
    if (!zoomToastHost) return;
    if (detectDark()) zoomToastHost.setAttribute("data-dark", "");
    else zoomToastHost.removeAttribute("data-dark");
  };
  const ensureZoomToast = () => {
    if (zoomToastHost && zoomToastPill) return true;
    if (!doc.body) return false;
    const host = doc.createElement("div");
    host.id = "codexhost-zoom-toast";
    const shadow = host.attachShadow({ mode: "open" });
    const style = doc.createElement("style");
    style.textContent =
      ":host{position:fixed;top:calc(var(--dsh-frame-top-clearance,48px) + 16px / var(--dsh-shell-zoom,1));left:0;right:0;display:flex;justify-content:center;pointer-events:none;z-index:2147483630}" +
      ".pill{box-sizing:border-box;min-width:68px;padding:6px 14px;border-radius:9999px;border:.5px solid rgba(15,17,21,.12);background:rgba(255,255,255,.92);color:rgba(15,17,21,.9);box-shadow:0 4px 16px rgba(15,17,21,.12),0 1px 3px rgba(15,17,21,.08);font-family:-apple-system,BlinkMacSystemFont,'Segoe UI','PingFang SC','Helvetica Neue',sans-serif;font-size:13px;font-weight:550;line-height:18px;font-variant-numeric:tabular-nums;text-align:center;transform-origin:top center;transform:scale(calc(1 / var(--dsh-shell-zoom,1))) translateY(-4px);opacity:0;transition:opacity 140ms ease-out,transform 140ms ease-out}" +
      ".pill[data-visible]{opacity:1;transform:scale(calc(1 / var(--dsh-shell-zoom,1))) translateY(0)}" +
      ":host([data-dark]) .pill{border-color:rgba(255,255,255,.14);background:rgba(34,37,44,.92);color:rgba(255,255,255,.94);box-shadow:0 6px 20px rgba(0,0,0,.36),0 1px 4px rgba(0,0,0,.24)}" +
      "@media (prefers-reduced-motion:reduce){.pill{transition:none;transform:scale(calc(1 / var(--dsh-shell-zoom,1)))}.pill[data-visible]{transform:scale(calc(1 / var(--dsh-shell-zoom,1)))}}";
    const pill = doc.createElement("div");
    pill.className = "pill";
    pill.setAttribute("role", "status");
    pill.setAttribute("aria-atomic", "true");
    shadow.append(style, pill);
    doc.body.appendChild(host);
    zoomToastHost = host;
    zoomToastPill = pill;
    const root = doc.documentElement;
    if (root) {
      const obs = new win.MutationObserver(syncZoomToastTheme);
      obs.observe(root, { attributes: true, attributeFilter: ["data-theme"] });
      obs.observe(doc.body, { attributes: true, attributeFilter: ["data-ds-dark-theme"] });
    }
    win
      .matchMedia?.("(prefers-color-scheme: dark)")
      ?.addEventListener?.("change", syncZoomToastTheme);
    return true;
  };
  showZoomToast = (percent: number) => {
    if (!ensureZoomToast() || !zoomToastPill) return;
    syncZoomToastTheme();
    win.clearTimeout(zoomToastHideTimer);
    win.clearTimeout(zoomToastClearTimer);
    zoomToastPill.textContent = `${percent}%`;
    zoomToastPill.setAttribute("data-visible", "");
    zoomToastHideTimer = win.setTimeout(() => {
      zoomToastPill?.removeAttribute("data-visible");
      const reduced = win.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches ?? false;
      zoomToastClearTimer = win.setTimeout(
        () => {
          if (zoomToastPill && !zoomToastPill.hasAttribute("data-visible")) {
            zoomToastPill.textContent = "";
          }
        },
        reduced ? 0 : 160,
      );
    }, 1350);
  };

  applyWindowHiddenAttr = () => {
    const root = doc.documentElement;
    if (!root) return;
    const isHidden = shellHidden || Boolean(doc.hidden);
    if (isHidden) {
      root.setAttribute("data-codexhost-window-hidden", "");
      if (shellFocusAuthority) root.removeAttribute("data-codexhost-window-unfocused");
    } else {
      root.removeAttribute("data-codexhost-window-hidden");
      if (shellFocusAuthority) {
        if (shellFocused) root.removeAttribute("data-codexhost-window-unfocused");
        else root.setAttribute("data-codexhost-window-unfocused", "");
      }
    }
  };

  const INTERACTIVE_CONTROL_SELECTOR = [
    "button,a,input,select,textarea,summary,[contenteditable='true'],[tabindex]",
    "[role='button'],[role='link'],[role='tab']",
    "[role='menuitem'],[role='menuitemcheckbox'],[role='menuitemradio'],[role='option']",
    "[role='checkbox'],[role='radio'],[role='switch'],[role='slider']",
    "[role='combobox'],[role='textbox']",
  ].join(",");
  const OVERLAY_NO_DRAG_SELECTOR =
    "dialog[open],[role='dialog'],[role='alertdialog'],[role='menu'],[role='listbox'],[data-menu-material],[data-no-window-drag],#codexhost-win-caption";
  const INTERACTIVE_SELECTOR = `${INTERACTIVE_CONTROL_SELECTOR},${OVERLAY_NO_DRAG_SELECTOR}`;

  const ensureShellStyles = () => {
    const container = doc.head || doc.documentElement;
    if (!container) return;
    if (isEmbeddedPage && !doc.getElementById("codexhost-hidden-animation-gate")) {
      const style = doc.createElement("style");
      style.id = "codexhost-hidden-animation-gate";
      style.textContent =
        "html[data-codexhost-window-hidden],html[data-codexhost-window-hidden] *,html[data-codexhost-window-hidden] *::before,html[data-codexhost-window-hidden] *::after{animation-play-state:paused!important;}";
      container.appendChild(style);
    }
    if ((isWindows || isMacos) && !doc.getElementById("codexhost-electron-drag-style")) {
      const style = doc.createElement("style");
      style.id = "codexhost-electron-drag-style";
      style.textContent =
        `[data-window-drag],.topbar{-webkit-app-region:drag;}` +
        `:is([data-window-drag],.topbar) :is(${INTERACTIVE_CONTROL_SELECTOR}){-webkit-app-region:no-drag;}` +
        `${OVERLAY_NO_DRAG_SELECTOR}{-webkit-app-region:no-drag;}` +
        `html[data-codexhost-shell] header[data-window-drag][tabindex='-1']{-webkit-app-region:drag;}`;
      container.appendChild(style);
    }
  };

  const applyRootAttributes = () => {
    const root = doc.documentElement;
    if (!root) return false;
    root.setAttribute("data-codexhost-shell", "");
    root.setAttribute("data-tauri-shell", "");
    if (isWindows) root.setAttribute("data-windows-titlebar", "");
    else if (isMacos) root.setAttribute("data-platform", "darwin");
    applyZoomCssVar(currentZoomState.percent);
    applyWindowHiddenAttr();
    ensureShellStyles();
    ensureWindowThemeObserver();
    return true;
  };

  void syncZoomFromShell();
  void syncVisibilityFromShell();
  if (isEmbeddedPage) {
    doc.addEventListener("visibilitychange", applyWindowHiddenAttr);
  }
  if (!applyRootAttributes()) {
    const rootObserver = new win.MutationObserver(() => {
      if (applyRootAttributes()) rootObserver.disconnect();
    });
    rootObserver.observe(doc, { childList: true });
    doc.addEventListener(
      "DOMContentLoaded",
      () => {
        applyRootAttributes();
        rootObserver.disconnect();
      },
      { once: true },
    );
  }

  if (!isEmbeddedPage) {
    void (async () => {
      try {
        const worker = win.navigator?.serviceWorker;
        if (typeof worker?.getRegistrations === "function") {
          const regs = await worker.getRegistrations();
          await Promise.allSettled(regs.map((reg) => reg.unregister()));
        } else {
          const reg = await worker?.getRegistration?.("./");
          await reg?.unregister();
        }
      } catch {}
    })();
    void (async () => {
      try {
        await win.caches?.delete?.("codexhost-shell-v1");
      } catch {}
    })();
  }

  const isInteractiveTarget = (target: EventTarget | null) => {
    if (!(target instanceof win.Element)) return false;
    const hit = target.closest(INTERACTIVE_SELECTOR);
    if (!hit) return false;
    if (hit.matches("header[data-window-drag][tabindex='-1']")) return false;
    return true;
  };
  const isInDragZone = (event: MouseEvent) => {
    if (!(event.target instanceof win.Element)) return false;
    if (isInteractiveTarget(event.target)) return false;
    if (isWindows && event.clientY >= 0 && event.clientY <= currentWinTitlebarHeight) return true;
    return Boolean(event.target.closest("[data-window-drag], .topbar"));
  };

  const SVG_NS = "http://www.w3.org/2000/svg";
  const createCaptionSvg = (
    strokeWidth: string,
    shapes: Array<[string, Record<string, string>]>,
  ) => {
    const svg = doc.createElementNS(SVG_NS, "svg");
    svg.setAttribute("width", "10");
    svg.setAttribute("height", "10");
    svg.setAttribute("viewBox", "0 0 10 10");
    svg.setAttribute("fill", "none");
    svg.setAttribute("stroke", "currentColor");
    svg.setAttribute("stroke-width", strokeWidth);
    for (const [tag, attrs] of shapes) {
      const node = doc.createElementNS(SVG_NS, tag);
      for (const [attr, value] of Object.entries(attrs)) node.setAttribute(attr, value);
      svg.appendChild(node);
    }
    return svg;
  };

  let maximized = false;
  let maxBtn: HTMLButtonElement | null = null;
  const updateMaxIcon = () => {
    if (!maxBtn) return;
    maxBtn.setAttribute("aria-label", maximized ? "Restore" : "Maximize");
    maxBtn.replaceChildren(
      createCaptionSvg(
        "1",
        maximized
          ? [
              ["path", { d: "M2.5 3.5h5v5h-5z" }],
              ["path", { d: "M3.5 3.5V1.5h5v5h-2" }],
            ]
          : [["rect", { x: "1.5", y: "1.5", width: "7", height: "7", rx: "0.5" }]],
      ),
    );
  };

  const syncChromeState = () => {
    invoke("window_chrome_state")
      ?.then((raw) => {
        if (!raw || typeof raw !== "object") return;
        const state = raw as { maximized?: unknown; fullscreen?: unknown };
        maximized = Boolean(state.maximized);
        updateMaxIcon();
        const root = doc.documentElement;
        if (!root) return;
        if (state.fullscreen) root.setAttribute("data-fullscreen", "");
        else root.removeAttribute("data-fullscreen");
      })
      .catch(() => {});
  };

  win.addEventListener("contextmenu", (event) => {
    if (event.defaultPrevented) return;
    const target = event.target instanceof win.Element ? event.target : null;
    if (target?.closest("input, textarea, [contenteditable]:not([contenteditable='false'])"))
      return;
    const selection = win.getSelection?.();
    if (selection && !selection.isCollapsed && selection.toString().trim() !== "") return;
    event.preventDefault();
    if (
      isMacos &&
      !target?.closest("a, button, select, img, video, audio, canvas, iframe, object, embed")
    ) {
      invoke("show_page_menu", { x: event.clientX, y: event.clientY })?.catch(() => {});
    }
  });

  if (isWindows || isMacos) {
    doc.addEventListener("mousedown", (event) => {
      if (event.button !== 0 || event.detail > 1 || !isInDragZone(event)) return;
      invoke("window_start_dragging")?.catch(() => {});
    });
    doc.addEventListener("dblclick", (event) => {
      if (event.button !== 0 || !isInDragZone(event)) return;
      invoke("window_toggle_maximize")
        ?.then((next) => {
          if (typeof next === "boolean") {
            maximized = next;
            updateMaxIcon();
          }
        })
        .catch(() => {});
    });
    win.addEventListener("resize", syncChromeState);
    if (doc.readyState === "loading")
      doc.addEventListener("DOMContentLoaded", syncChromeState, { once: true });
    else syncChromeState();
  }

  if (isWindows) {
    const mountCaption = () => {
      if (!doc.body || doc.getElementById("codexhost-win-caption")) return;
      const host = doc.createElement("div");
      host.id = "codexhost-win-caption";
      host.style.cssText =
        "position:fixed;top:0;right:0;height:var(--dsh-windows-titlebar-height,36px);width:var(--dsh-windows-caption-width,138px);z-index:2147483640;display:flex;justify-content:flex-end;align-items:flex-start;pointer-events:auto;";
      const shadow = host.attachShadow({ mode: "open" });
      const style = doc.createElement("style");
      style.textContent =
        ":host{--cap-fg:rgba(24,24,27,.78);--cap-hover:rgba(0,0,0,.06);--cap-active:rgba(0,0,0,.1)}" +
        ":host([data-dark]){--cap-fg:rgba(255,255,255,.78);--cap-hover:rgba(255,255,255,.08);--cap-active:rgba(255,255,255,.13)}" +
        ".bar{display:flex;height:36px;align-items:stretch;transform-origin:top right;transform:scale(var(--dsh-windows-caption-scale,1));-webkit-app-region:no-drag}" +
        "button{width:46px;height:36px;border:0;margin:0;padding:0;background:transparent;color:var(--cap-fg);display:inline-flex;align-items:center;justify-content:center;cursor:default;outline:none;transition:background-color 100ms ease,color 100ms ease}" +
        "button:hover{background:var(--cap-hover)}button:active{background:var(--cap-active)}" +
        "button.close:hover{background:#c42b1c;color:#fff}button.close:active{background:#b22619;color:#fff}";
      const bar = doc.createElement("div");
      bar.className = "bar";
      const minBtn = doc.createElement("button");
      minBtn.type = "button";
      minBtn.setAttribute("aria-label", "Minimize");
      minBtn.appendChild(createCaptionSvg("1", [["line", { x1: "1", y1: "5", x2: "9", y2: "5" }]]));
      minBtn.addEventListener("click", () => invoke("window_minimize")?.catch(() => {}));

      maxBtn = doc.createElement("button");
      maxBtn.type = "button";
      updateMaxIcon();
      maxBtn.addEventListener("click", () => {
        invoke("window_toggle_maximize")
          ?.then((next) => {
            if (typeof next === "boolean") {
              maximized = next;
              updateMaxIcon();
            }
          })
          .catch(() => {});
      });

      const closeBtn = doc.createElement("button");
      closeBtn.type = "button";
      closeBtn.className = "close";
      closeBtn.setAttribute("aria-label", "Close");
      closeBtn.appendChild(
        createCaptionSvg("1.1", [
          ["line", { x1: "1.5", y1: "1.5", x2: "8.5", y2: "8.5" }],
          ["line", { x1: "8.5", y1: "1.5", x2: "1.5", y2: "8.5" }],
        ]),
      );
      closeBtn.addEventListener("click", () => invoke("window_close")?.catch(() => {}));

      bar.append(minBtn, maxBtn, closeBtn);
      shadow.append(style, bar);
      doc.body.appendChild(host);
      const syncTheme = () => {
        if (detectDark()) host.setAttribute("data-dark", "");
        else host.removeAttribute("data-dark");
      };
      syncTheme();
      const obs = new win.MutationObserver(syncTheme);
      if (doc.documentElement)
        obs.observe(doc.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
      obs.observe(doc.body, { attributes: true, attributeFilter: ["data-ds-dark-theme"] });
      win.matchMedia?.("(prefers-color-scheme: dark)")?.addEventListener?.("change", syncTheme);
    };
    if (doc.readyState === "loading")
      doc.addEventListener("DOMContentLoaded", mountCaption, { once: true });
    else mountCaption();
  }
}

/**
 * Generates the self-executing Main-World bootstrap script injected via `webFrame.executeJavaScript`.
 * Consumes the one-time handshake token from `claimGlobalKey` so arbitrary page scripts can never
 * access the underlying preload transport.
 */
export function buildMainWorldBootstrapScript(
  claimGlobalKey: string,
  claimToken: string,
  config: PreloadBootstrapConfig,
): string {
  const keyJson = JSON.stringify(claimGlobalKey);
  const tokenJson = JSON.stringify(claimToken);
  const configJson = JSON.stringify(config);
  return `(() => {
    const claimer = window[${keyJson}];
    if (!claimer || typeof claimer.claim !== "function") return;
    const transport = claimer.claim(${tokenJson});
    if (!transport) return;
    const installNotifications = (win, invoke) => (${installNotificationBridge.toString()})(win, invoke, ${JSON.stringify(BUILTIN_NOTIFICATION_SOUNDS)});
    const install = ${installMainWorldBridge.toString()};
    install(window, document, transport, ${configJson}, installNotifications);
  })();`;
}
