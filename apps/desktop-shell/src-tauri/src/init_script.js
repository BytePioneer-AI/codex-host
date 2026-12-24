function createMemoryDraftReporter(invoke) {
  const sources = new Set();
  return (source, active) => {
    const wasActive = sources.size > 0;
    if (active) sources.add(source);
    else sources.delete(source);
    if (wasActive !== sources.size > 0) {
      invoke("window_set_memory_draft", { active: sources.size > 0 })?.catch(() => {});
    }
  };
}

function __codexhostDesktopShellInit(config) {
  if (window.top !== window) return;

  const invoke = (name, args) => window.__TAURI_INTERNALS__?.invoke?.(name, args);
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
    bootId,
    homeOrigin,
    homeOriginNonce,
  } = config;
  const isEmbeddedPage =
    location.protocol + "//" + location.host === appOrigin &&
    [onboarding, loading].includes(location.pathname);
  // Secondary preview windows on macOS share the opener's WKUserContentController.
  // Skip shell bridge setup on `about:blank`, `blob:`, `data:`, and media/API paths.
  const isMainWebPage =
    (location.protocol === "http:" || location.protocol === "https:") &&
    (location.pathname === "/" ||
      location.pathname === "/index.html" ||
      location.pathname === "/extensions");
  if (!isEmbeddedPage && !isMainWebPage) return;

  const ZOOM_CACHE_KEY = "codexhost:desktop-shell-zoom-v1";
  const ZOOM_LADDER = Array.isArray(zoomLadder) && zoomLadder.length > 0 ? zoomLadder : [100];
  const bootPrefix = typeof bootId === "string" && bootId.length > 0 ? `${bootId}:` : "";
  const readInitialZoomPercent = () => {
    if (isEmbeddedPage) {
      try {
        const param = new URLSearchParams(location.search).get("zoom");
        if (param !== null) {
          const parsed = Number(param);
          if (ZOOM_LADDER.includes(parsed)) return parsed;
        }
      } catch {}
    } else if (bootPrefix) {
      try {
        const raw = window.localStorage?.getItem(ZOOM_CACHE_KEY);
        if (raw !== null && raw.startsWith(bootPrefix)) {
          const parsed = Number(raw.slice(bootPrefix.length));
          if (ZOOM_LADDER.includes(parsed)) return parsed;
        }
      } catch {}
    }
    return ZOOM_LADDER.includes(initialZoomPercent) ? initialZoomPercent : 100;
  };
  const writeCachedZoomPercent = (percent) => {
    if (isEmbeddedPage || !bootPrefix) return;
    try {
      window.localStorage?.setItem(ZOOM_CACHE_KEY, `${bootPrefix}${percent}`);
    } catch {}
  };

  let currentZoomState = { percent: readInitialZoomPercent(), ladder: ZOOM_LADDER };
  let currentZoomRevision = -1;
  let currentWinTitlebarHeight = 36;
  const zoomListeners = new Set();

  let shellHidden = false;
  let visibilityRevision = -1;

  let applyZoomCssVar = () => {};
  let applyWindowHiddenAttr = () => {};
  let showZoomToast = () => {};

  const normalizeZoomState = (raw) => {
    if (!raw || typeof raw !== "object") return { state: currentZoomState, revision: null };
    const ladder =
      Array.isArray(raw.ladder) && raw.ladder.length > 0
        ? raw.ladder.filter((value) => typeof value === "number" && Number.isFinite(value))
        : currentZoomState.ladder;
    const percent =
      typeof raw.percent === "number" && Number.isFinite(raw.percent)
        ? raw.percent
        : currentZoomState.percent;
    const revision =
      typeof raw.revision === "number" && Number.isFinite(raw.revision) ? raw.revision : null;
    return { state: { percent, ladder }, revision };
  };

  const commitZoomState = (next, revision, showFeedback) => {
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

  const mutateZoom = async (command, args, options) => {
    const raw = await invoke(command, args);
    if (!raw) return currentZoomState;
    const { state, revision } = normalizeZoomState(raw);
    return commitZoomState(state, revision, !(options && options.silent === true));
  };

  if (isEmbeddedPage) {
    window.__codexhostShell = Object.freeze({
      chooseSurface: (surface, remember) =>
        invoke("choose_surface", { surface, remember: Boolean(remember) }),
      retry: () => invoke("retry"),
      openConsole: () => invoke("open_console"),
      getState: () => invoke("get_state"),
      ensureWebAccess: () => invoke("ensure_web_access"),
      openWebBrowser: () => invoke("open_web_browser"),
    });
  }

  window.__codexhostShortcutRecording = Object.freeze({
    set: async (active) => {
      await invoke("shortcut_recording_set", { active: Boolean(active) });
    },
  });

  window.__codexhostZoom = Object.freeze({
    getState: () => currentZoomState,
    refresh: () => syncZoomFromShell(),
    setPercent: (percent, options) =>
      mutateZoom("window_zoom_set", { percent: Math.round(Number(percent)) }, options),
    step: (delta, options) => mutateZoom("window_zoom_step", { delta }, options),
    subscribe: (listener) => {
      if (typeof listener !== "function") return () => {};
      zoomListeners.add(listener);
      return () => {
        zoomListeners.delete(listener);
      };
    },
  });

  const applyShellHidden = (hidden, revision) => {
    const parsedRevision =
      typeof revision === "number" && Number.isFinite(revision) ? revision : null;
    if (parsedRevision !== null) {
      if (parsedRevision < visibilityRevision) return;
      visibilityRevision = parsedRevision;
    }
    const nextHidden = Boolean(hidden);
    const changed = nextHidden !== shellHidden;
    shellHidden = nextHidden;
    window.__codexhostWindowHidden = shellHidden;
    applyWindowHiddenAttr();
    if (changed) {
      try {
        window.dispatchEvent(
          new CustomEvent("codexhost:window-hidden-change", {
            detail: { hidden: shellHidden },
          }),
        );
      } catch {}
    }
  };

  const syncVisibilityFromShell = async () => {
    try {
      const raw = await invoke("window_visibility_get");
      if (!raw || typeof raw !== "object") return;
      applyShellHidden(raw.hidden, raw.revision);
    } catch {}
  };

  window.__codexhostWindowHidden = false;
  window.__codexhostSetWindowHidden = (hidden, revision) => {
    applyShellHidden(hidden, revision);
  };

  const normalizeOrigin = (raw) => {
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
  const currentOrigin = normalizeOrigin(location.href);
  const matchesExactHomeOrigin = (expectedOrigin) => {
    const normalized = normalizeOrigin(expectedOrigin);
    return currentOrigin !== null && normalized !== null && currentOrigin === normalized;
  };
  let localBridgesInstalled = false;
  let stopLocalStartupDiagnostics = null;
  let localDropListener = null;

  if (!isEmbeddedPage) {
    if (supportsNativeDownloads !== false) {
      window.__codexhostDesktopHostSwitcher = Object.freeze({
        getState: () => invoke("host_switch_state"),
        navigate: (url, homeMeta) =>
          invoke("host_switch_navigate", {
            url: String(url ?? ""),
            homeNodeId: typeof homeMeta?.homeNodeId === "string" ? homeMeta.homeNodeId : null,
            homeName:
              typeof homeMeta?.homeName === "string" && homeMeta.homeName.trim().length > 0
                ? homeMeta.homeName.trim()
                : null,
            homePlatform:
              typeof homeMeta?.homePlatform === "string" && homeMeta.homePlatform.trim().length > 0
                ? homeMeta.homePlatform.trim()
                : null,
          }),
        returnHome: () => invoke("host_switch_return_home"),
      });
    }

    const openSessionBridge = (route, title) =>
      invoke("window_open_session", {
        route: String(route ?? ""),
        title: typeof title === "string" && title.trim().length > 0 ? title.trim() : null,
      });

    const setWindowsBridge = (includeLocal) => {
      window.__codexhostWindows = Object.freeze(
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

    // Native macOS menu bar selections are routed into the Web UI's shortcut
    // registry through this dispatcher. The menu only exists while the Web page
    // is interactive, so no pending-command queue is needed.
    window.__codexhostDispatchMenuCommand = (commandId) => {
      if (typeof commandId !== "string" || commandId.length === 0 || commandId.length > 128) return;
      try {
        window.dispatchEvent(
          new CustomEvent("codexhost:menu-command", { detail: { command: commandId } }),
        );
      } catch {}
    };

    const installLocalStartupDiagnostics = () => {
      const redacted = "[redacted]";
      const stripControls = (value) => value.replace(/[\p{Cc}\p{Cs}]/gu, "");
      const limitField = (value) => Array.from(stripControls(value)).slice(0, 2048).join("");
      const sanitizeUrl = (value) => {
        if (typeof value !== "string" || !value) return "";
        if (value.length > 16384) return redacted;
        try {
          const url = new URL(value, document.baseURI);
          if (url.protocol === "http:" || url.protocol === "https:") {
            return limitField(url.origin + url.pathname);
          }
        } catch {}
        return redacted;
      };
      const sanitizeText = (value) => {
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
      const mounted = () => Boolean(document.getElementById("root")?.firstChild);
      const observer = new MutationObserver(() => {
        if (mounted()) stopReporting();
      });
      const stopReporting = () => {
        observer.disconnect();
        window.removeEventListener("error", onStartupError, true);
        window.removeEventListener("unhandledrejection", onStartupRejection);
      };
      const position = (value) =>
        Number.isInteger(value) && value > 0 && value <= 0xffffffff ? value : null;
      const report = (kind, readDetails) => {
        if (mounted() || reports >= maxReports) {
          stopReporting();
          return;
        }
        if (++reports === maxReports) stopReporting();
        try {
          const { source, message, stack, line, column } = readDetails();
          const request = invoke("startup_diagnostic_report", {
            diagnostic: {
              kind,
              page: sanitizeUrl(location.href),
              source: sanitizeUrl(source),
              message: sanitizeText(message),
              stack: sanitizeText(stack),
              line: position(line),
              column: position(column),
            },
          });
          if (!request) throw new Error("Desktop IPC unavailable");
          request.catch(() => console.warn("Desktop startup diagnostic could not be reported"));
        } catch {
          console.warn("Desktop startup diagnostic could not be reported");
        }
      };
      const onStartupError = (event) => {
        if (event instanceof ErrorEvent) {
          report("error", () => ({
            source: event.filename,
            message: event.message,
            stack: event.error?.stack,
            line: event.lineno,
            column: event.colno,
          }));
        } else if (event.target instanceof Element) {
          report("resource-error", () => ({
            source: event.target.getAttribute("src") || event.target.getAttribute("href"),
            message: "Startup resource failed to load",
          }));
        }
      };
      const onStartupRejection = (event) => {
        report("unhandled-rejection", () => ({
          message: typeof event.reason === "string" ? event.reason : event.reason?.message,
          stack: event.reason?.stack,
        }));
      };
      if (!mounted()) {
        window.addEventListener("error", onStartupError, true);
        window.addEventListener("unhandledrejection", onStartupRejection);
        observer.observe(document, { childList: true, subtree: true });
      }
      return stopReporting;
    };

    const installLocalBridges = () => {
      if (localBridgesInstalled) return;
      localBridgesInstalled = true;

      window.__codexhostSetDraftInMemory = createMemoryDraftReporter(invoke);

      const notificationClickListeners = new Set();
      let pendingNotificationClick = null;

      const normalizePermission = (value) =>
        value === "granted" || value === "denied" || value === "prompt" || value === "unsupported"
          ? value
          : "unsupported";

      const normalizeMode = (value) => (value === "badge" || value === "both" ? value : "banner");

      const dispatchNotificationClick = (payload) => {
        const normalized = {};
        if (payload && typeof payload === "object") {
          if (typeof payload.sessionId === "string" && payload.sessionId.length > 0) {
            normalized.sessionId = payload.sessionId;
          }
          if (typeof payload.roomId === "string" && payload.roomId.length > 0) {
            normalized.roomId = payload.roomId;
          }
        }
        try {
          window.dispatchEvent(
            new CustomEvent("codexhost://notification-click", { detail: normalized }),
          );
        } catch {}
        if (notificationClickListeners.size === 0) {
          pendingNotificationClick = normalized;
          return;
        }
        for (const listener of [...notificationClickListeners]) {
          try {
            listener(normalized);
          } catch {}
        }
      };

      window.__codexhostDispatchNotificationClick = dispatchNotificationClick;
      const takeNotificationClick = async () => {
        if (notificationClickListeners.size === 0) return;
        try {
          const payload = await invoke("notification_take_click");
          if (payload) dispatchNotificationClick(payload);
        } catch {}
      };
      window.__codexhostTakeNotificationClick = takeNotificationClick;
      window.__codexhostNotifications = Object.freeze({
        getState: async () => {
          const raw = await invoke("notification_get_state");
          return {
            enabled: Boolean(raw?.enabled),
            permission: normalizePermission(raw?.permission),
            mode: normalizeMode(raw?.mode),
            badgeSupported: raw?.badgeSupported === true,
          };
        },
        requestPermission: async () =>
          normalizePermission(await invoke("notification_request_permission")),
        setEnabled: async (enabled) =>
          Boolean(await invoke("notification_set_enabled", { enabled: Boolean(enabled) })),
        setMode: async (mode) =>
          normalizeMode(await invoke("notification_set_mode", { mode: normalizeMode(mode) })),
        setBadgeCount: async (count) => {
          const value = Math.floor(Number(count));
          return Boolean(
            await invoke("notification_set_badge_count", {
              count: Number.isFinite(value) && value > 0 ? value : 0,
            }),
          );
        },
        send: async (payload) =>
          Boolean(
            await invoke("notification_send", {
              payload: {
                title: String(payload?.title ?? ""),
                body: String(payload?.body ?? ""),
                tag: typeof payload?.tag === "string" ? payload.tag : null,
                sessionId: typeof payload?.sessionId === "string" ? payload.sessionId : null,
                roomId: typeof payload?.roomId === "string" ? payload.roomId : null,
                kind: typeof payload?.kind === "string" ? payload.kind : null,
              },
            }),
          ),
        onClick: (listener) => {
          if (typeof listener !== "function") return () => {};
          notificationClickListeners.add(listener);
          void takeNotificationClick();
          if (pendingNotificationClick !== null) {
            const queued = pendingNotificationClick;
            pendingNotificationClick = null;
            try {
              listener(queued);
            } catch {}
          }
          return () => {
            notificationClickListeners.delete(listener);
          };
        },
        openSystemSettings: async () => {
          await invoke("notification_open_settings");
        },
      });

      window.__codexhostCodexDesktop = Object.freeze({
        isInstalled: async () => Boolean(await invoke("codex_desktop_installed")),
        open: async () => {
          await invoke("open_codex_desktop");
        },
      });

      window.__codexhostFonts = Object.freeze({
        listFamilies() {
          return invoke("list_system_fonts");
        },
      });

      setWindowsBridge(true);

      // The app root exists in static HTML even when the app modules never load,
      // so a Web UI subscription to onRoute is what confirms the document can
      // take routes. A queued route waits for that subscription; after a bounded
      // grace it is declined so the shell performs a full navigation fallback
      // instead of leaving the user on a page that cannot accept it. Five seconds
      // covers slow app startup and module loading without stranding a failed
      // document for long.
      const HOST_ROUTE_SUBSCRIBE_TIMEOUT_MS = 5000;
      const hostRouteListeners = new Set();
      let pendingHostRoute = null;
      let pendingHostRouteTimer = null;

      const clearPendingHostRouteTimer = () => {
        if (pendingHostRouteTimer === null) return;
        const canceller =
          typeof window.clearTimeout === "function"
            ? window.clearTimeout
            : typeof clearTimeout === "function"
              ? clearTimeout
              : null;
        if (canceller) canceller.call(window, pendingHostRouteTimer);
        pendingHostRouteTimer = null;
      };

      const resolveHostRouteDispatch = (revision, accepted) => {
        invoke("resolve_host_route_dispatch", { revision, accepted })?.catch(() => {});
      };

      const deliverHostRoute = (route) => {
        for (const listener of [...hostRouteListeners]) {
          try {
            listener(route);
          } catch {}
        }
      };

      const declinePendingHostRoute = () => {
        if (pendingHostRoute === null) return;
        const { revision } = pendingHostRoute;
        pendingHostRoute = null;
        clearPendingHostRouteTimer();
        resolveHostRouteDispatch(revision, false);
      };

      const armPendingHostRouteTimer = () => {
        if (pendingHostRoute === null || hostRouteListeners.size > 0) return;
        if (pendingHostRouteTimer !== null) return;
        const scheduler =
          typeof window.setTimeout === "function"
            ? window.setTimeout
            : typeof setTimeout === "function"
              ? setTimeout
              : null;
        if (!scheduler) return;
        const queuedRevision = pendingHostRoute.revision;
        pendingHostRouteTimer = scheduler.call(
          window,
          () => {
            pendingHostRouteTimer = null;
            if (pendingHostRoute !== null && pendingHostRoute.revision === queuedRevision) {
              declinePendingHostRoute();
            }
          },
          HOST_ROUTE_SUBSCRIBE_TIMEOUT_MS,
        );
      };

      const resolvePendingHostRoute = () => {
        if (pendingHostRoute === null) return;
        if (document.getElementById("root") === null) {
          // Wait for the parser to finish before classifying a document without
          // the app root as a standalone sign-in page. The subscription grace
          // starts as soon as the route is queued so deferred module loading
          // cannot push it past its deadline.
          if (document.readyState === "loading") {
            armPendingHostRouteTimer();
            return;
          }
          declinePendingHostRoute();
          return;
        }
        armPendingHostRouteTimer();
      };

      document.addEventListener("DOMContentLoaded", resolvePendingHostRoute, { once: true });
      window.__codexhostDispatchHostRoute = (route, revision) => {
        if (typeof route !== "string" || route.length === 0) return;
        if (hostRouteListeners.size > 0) {
          deliverHostRoute(route);
          resolveHostRouteDispatch(revision, true);
          return;
        }
        pendingHostRoute = { route, revision };
        clearPendingHostRouteTimer();
        resolvePendingHostRoute();
      };
      window.__codexhostHostNavigation = Object.freeze({
        onRoute: (listener) => {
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
        const downloadListeners = new Set();
        const pendingDownloadEvents = [];
        const isTerminalDownloadPhase = (phase) =>
          phase === "completed" || phase === "failed" || phase === "cancelled";

        const dispatchDownloadEvent = (payload) => {
          if (!payload || typeof payload !== "object" || typeof payload.id !== "string") return;
          if (downloadListeners.size === 0) {
            if (!isTerminalDownloadPhase(payload.phase)) {
              const existingIdx = pendingDownloadEvents.findIndex(
                (event) => event.id === payload.id && !isTerminalDownloadPhase(event.phase),
              );
              if (existingIdx !== -1) {
                pendingDownloadEvents[existingIdx] = payload;
                return;
              }
            }
            pendingDownloadEvents.push(payload);
            while (pendingDownloadEvents.length > 32) {
              const evictIdx = pendingDownloadEvents.findIndex(
                (event) => !isTerminalDownloadPhase(event.phase),
              );
              if (evictIdx !== -1) pendingDownloadEvents.splice(evictIdx, 1);
              else pendingDownloadEvents.shift();
            }
            return;
          }
          for (const listener of [...downloadListeners]) {
            try {
              listener(payload);
            } catch {}
          }
        };

        window.__codexhostDispatchDownloadEvent = dispatchDownloadEvent;
        window.__codexhostDownloads = Object.freeze({
          start: async (params) => {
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
          cancel: async (id) => Boolean(await invoke("download_cancel", { id: String(id ?? "") })),
          reveal: async (id) => {
            await invoke("download_reveal", { id: String(id ?? "") });
          },
          subscribe: (listener) => {
            if (typeof listener !== "function") return () => {};
            downloadListeners.add(listener);
            if (pendingDownloadEvents.length > 0) {
              const queued = pendingDownloadEvents.splice(0, pendingDownloadEvents.length);
              for (const event of queued) {
                try {
                  listener(event);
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
        const sidebarBrowserListeners = new Set();
        const normalizeSidebarBounds = (bounds) => ({
          x: Number(bounds?.x ?? 0),
          y: Number(bounds?.y ?? 0),
          width: Number(bounds?.width ?? 0),
          height: Number(bounds?.height ?? 0),
          visible: Boolean(bounds?.visible),
          viewportWidth:
            typeof bounds?.viewportWidth === "number" && Number.isFinite(bounds.viewportWidth)
              ? bounds.viewportWidth
              : window.innerWidth,
          viewportHeight:
            typeof bounds?.viewportHeight === "number" && Number.isFinite(bounds.viewportHeight)
              ? bounds.viewportHeight
              : window.innerHeight,
        });

        const dispatchSidebarBrowserEvent = (payload) => {
          if (!payload || typeof payload !== "object" || typeof payload.tabId !== "string") return;
          try {
            window.dispatchEvent(
              new CustomEvent("codexhost:sidebar-browser-state", { detail: payload }),
            );
          } catch {}
          for (const listener of [...sidebarBrowserListeners]) {
            try {
              listener(payload);
            } catch {}
          }
        };

        window.__codexhostDispatchSidebarBrowserEvent = dispatchSidebarBrowserEvent;
        window.__codexhostShell = Object.freeze({
          sidebarBrowser: Object.freeze({
            version:
              typeof sidebarBrowserVersion === "number" && Number.isFinite(sidebarBrowserVersion)
                ? sidebarBrowserVersion
                : 1,
            ensure: async (tabId, bounds, url) => {
              await invoke("sidebar_browser_ensure", {
                tabId: String(tabId ?? ""),
                bounds: normalizeSidebarBounds(bounds),
                url: typeof url === "string" && url.length > 0 ? url : null,
              });
            },
            navigate: async (tabId, url) => {
              await invoke("sidebar_browser_navigate", {
                tabId: String(tabId ?? ""),
                url: String(url ?? ""),
              });
            },
            setBounds: async (tabId, bounds) => {
              await invoke("sidebar_browser_set_bounds", {
                tabId: String(tabId ?? ""),
                bounds: normalizeSidebarBounds(bounds),
              });
            },
            navAction: async (tabId, action) => {
              await invoke("sidebar_browser_nav_action", {
                tabId: String(tabId ?? ""),
                action: String(action ?? ""),
              });
            },
            close: async (tabId) => {
              await invoke("sidebar_browser_close", {
                tabId: String(tabId ?? ""),
              });
            },
            subscribe: (listener) => {
              if (typeof listener !== "function") return () => {};
              sidebarBrowserListeners.add(listener);
              return () => {
                sidebarBrowserListeners.delete(listener);
              };
            },
          }),
        });
      }

      // Absolute paths of folders dropped from the desktop, for the exact local
      // home origin only (never SSH loopback tunnels). The Host checks each path.
      const nfc = (value) => String(value).normalize("NFC");
      let folderPath;
      if (isWindows) {
        // WebView2 reports a dropped File's path through
        // postMessageWithAdditionalObjects; the shell answers by request id.
        const pendingPaths = new Map();
        let nextPathRequest = 0;
        const settlePath = (id, path) => {
          const settle = pendingPaths.get(id);
          if (settle === undefined) return;
          pendingPaths.delete(id);
          settle(typeof path === "string" ? path : "");
        };
        window.__codexhostSettleDroppedPath = settlePath;
        // The shell answers from the File alone; the Host checks the name and contents.
        folderPath = (file) =>
          new Promise((resolve) => {
            const webview = window.chrome?.webview;
            if (
              !(file instanceof File) ||
              typeof webview?.postMessageWithAdditionalObjects !== "function"
            ) {
              resolve("");
              return;
            }
            const id = ++nextPathRequest;
            pendingPaths.set(id, resolve);
            setTimeout(() => settlePath(id, ""), 5000);
            try {
              webview.postMessageWithAdditionalObjects(
                JSON.stringify({ codexhostDroppedPath: id }),
                [file],
              );
            } catch {
              settlePath(id, "");
            }
          });
      } else {
        // The macOS and Linux drop hooks report the dragged entries before
        // WebKit dispatches the page's drop event (the script and the drop
        // travel in order to the same web process); they answer only that
        // event. The Host checks that each path is the dropped folder.
        let reported = [];
        let dropping = false;
        window.__codexhostReportDroppedPaths = (entries) => {
          reported = Array.isArray(entries)
            ? entries
                .filter(
                  (entry) =>
                    typeof entry?.name === "string" &&
                    typeof entry?.path === "string" &&
                    entry.path.length > 0 &&
                    entry.path.length <= 4096 &&
                    !/[\u0000-\u001f\u007f]/u.test(entry.path),
                )
                .slice(0, 256)
                .map((entry) => ({ name: nfc(entry.name), path: entry.path }))
            : [];
        };
        localDropListener = () => {
          dropping = true;
          setTimeout(() => {
            dropping = false;
            reported = [];
          }, 0);
        };
        window.addEventListener("drop", localDropListener, true);
        folderPath = (file) => {
          if (!dropping || !(file instanceof File)) return Promise.resolve("");
          // A name two dropped entries share cannot say which one this File is.
          const named = reported.filter((entry) => entry.name === nfc(file.name));
          return Promise.resolve(named.length === 1 ? named[0].path : "");
        };
      }
      // Files keep uploading as before: only folders get a path.
      window.__DSH_HOST_PATHS__ = Object.freeze({ pathFor: () => "", folderPath });
      stopLocalStartupDiagnostics = installLocalStartupDiagnostics();
    };

    const uninstallLocalBridges = () => {
      if (!localBridgesInstalled) return;
      localBridgesInstalled = false;
      stopLocalStartupDiagnostics?.();
      stopLocalStartupDiagnostics = null;
      if (localDropListener) {
        window.removeEventListener("drop", localDropListener, true);
        localDropListener = null;
      }
      delete window.__codexhostSetDraftInMemory;
      delete window.__codexhostDispatchNotificationClick;
      delete window.__codexhostTakeNotificationClick;
      delete window.__codexhostNotifications;
      delete window.__codexhostCodexDesktop;
      delete window.__codexhostFonts;
      setWindowsBridge(false);
      delete window.__codexhostDispatchHostRoute;
      delete window.__codexhostHostNavigation;
      delete window.__codexhostDispatchDownloadEvent;
      delete window.__codexhostDownloads;
      delete window.__codexhostDispatchSidebarBrowserEvent;
      delete window.__codexhostShell;
      delete window.__codexhostSettleDroppedPath;
      delete window.__codexhostReportDroppedPaths;
      delete window.__DSH_HOST_PATHS__;
    };

    const applyHomeOrigin = (expectedOrigin) => {
      if (matchesExactHomeOrigin(expectedOrigin)) {
        installLocalBridges();
      } else {
        uninstallLocalBridges();
      }
    };

    applyHomeOrigin(homeOrigin);
    window.__codexhostSyncHomeOrigin = (nonce, expectedOrigin) => {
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

  if (isEmbeddedPage) {
    let deadKey = false;
    const resetDeadKey = () => {
      deadKey = false;
    };
    const resolveEmbeddedZoomDelta = (event) => {
      const isDead = event.key === "Dead";
      const guarded = event.isComposing || deadKey || Boolean(event.getModifierState?.("AltGraph"));
      deadKey = isDead;
      if (event.defaultPrevented || guarded || isDead || event.altKey) {
        return null;
      }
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
    document.addEventListener("compositionstart", resetDeadKey, true);
    document.addEventListener("compositionend", resetDeadKey, true);
    document.addEventListener("focusin", resetDeadKey, true);
    document.addEventListener("pointerdown", resetDeadKey, true);
    window.addEventListener("blur", resetDeadKey);
    window.addEventListener("keydown", (event) => {
      const delta = resolveEmbeddedZoomDelta(event);
      if (delta === null) return;
      event.preventDefault();
      if (event.repeat) return;
      const request =
        delta === 0 ? window.__codexhostZoom.setPercent(100) : window.__codexhostZoom.step(delta);
      request.catch(() => {});
    });
  }

  const detectDark = () => {
    const root = document.documentElement;
    const theme = root?.getAttribute("data-theme");
    if (theme === "dark") return true;
    if (theme === "light") return false;
    if (document.body?.hasAttribute("data-ds-dark-theme")) return true;
    if (document.body && document.getElementById("root")) return false;
    return window.matchMedia?.("(prefers-color-scheme: dark)")?.matches ?? false;
  };

  let lastSyncedWindowTheme = null;
  let windowThemeObserver = null;

  const resolveWindowThemeSource = (fallbackSystem = false) => {
    const root = document.documentElement;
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
    const request = invoke("window_set_theme", { theme: next });
    if (!request) return;
    lastSyncedWindowTheme = next;
    request.catch?.(() => {
      if (lastSyncedWindowTheme === next) lastSyncedWindowTheme = null;
    });
  };

  const ensureWindowThemeObserver = () => {
    const root = document.documentElement;
    if (!root || windowThemeObserver) return;
    windowThemeObserver = new MutationObserver(() => syncWindowTheme(isEmbeddedPage));
    windowThemeObserver.observe(root, {
      attributes: true,
      attributeFilter: ["data-ds-theme-source", "data-theme"],
    });
    syncWindowTheme(false);
    if (isEmbeddedPage) {
      if (document.readyState === "loading") {
        document.addEventListener("DOMContentLoaded", () => syncWindowTheme(true), { once: true });
      } else {
        syncWindowTheme(true);
      }
    }
  };

  applyZoomCssVar = (percent) => {
    const root = document.documentElement;
    if (!root) return;
    const numeric = Number(percent);
    const scale = Number.isFinite(numeric) && numeric > 0 ? numeric / 100 : 1;
    root.style.setProperty("--dsh-shell-zoom", String(scale));
    if (isWindows) {
      // Below 100% zoom, compensate Windows caption bar so buttons and drag zone
      // never shrink below native 46x36 / 36 DIPs; at >=100% let them scale with
      // the page so the 28px sidebar toggle stays centered without clipping.
      const chromeScale = scale < 1 ? 1 / scale : 1;
      currentWinTitlebarHeight = Math.round(36 * chromeScale);
      const captionWidth = Math.round(138 * chromeScale);
      root.style.setProperty("--dsh-windows-titlebar-height", `${currentWinTitlebarHeight}px`);
      root.style.setProperty("--dsh-windows-caption-width", `${captionWidth}px`);
      root.style.setProperty("--dsh-windows-caption-scale", String(chromeScale));
    }
  };

  let zoomToastHost = null;
  let zoomToastPill = null;
  let zoomToastHideTimer = 0;
  let zoomToastClearTimer = 0;

  const syncZoomToastTheme = () => {
    if (!zoomToastHost) return;
    if (detectDark()) zoomToastHost.setAttribute("data-dark", "");
    else zoomToastHost.removeAttribute("data-dark");
  };

  const ensureZoomToast = () => {
    if (zoomToastHost && zoomToastPill) return true;
    if (!document.body) return false;
    const host = document.createElement("div");
    host.id = "codexhost-zoom-toast";
    const shadow = host.attachShadow({ mode: "open" });
    const style = document.createElement("style");
    style.textContent = `
      :host {
        position: fixed;
        top: calc(var(--dsh-frame-top-clearance, 48px) + 16px / var(--dsh-shell-zoom, 1));
        left: 0;
        right: 0;
        display: flex;
        justify-content: center;
        pointer-events: none;
        z-index: 2147483630;
      }
      .pill {
        box-sizing: border-box;
        min-width: 68px;
        padding: 6px 14px;
        border-radius: 9999px;
        border: 0.5px solid rgba(15, 17, 21, 0.12);
        background: rgba(255, 255, 255, 0.92);
        color: rgba(15, 17, 21, 0.9);
        box-shadow: 0 4px 16px rgba(15, 17, 21, 0.12), 0 1px 3px rgba(15, 17, 21, 0.08);
        font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Helvetica Neue", sans-serif;
        font-size: 13px;
        font-weight: 550;
        line-height: 18px;
        letter-spacing: 0.01em;
        font-variant-numeric: tabular-nums;
        text-align: center;
        transform-origin: top center;
        transform: scale(calc(1 / var(--dsh-shell-zoom, 1))) translateY(-4px);
        opacity: 0;
        transition: opacity 140ms ease-out, transform 140ms ease-out;
      }
      .pill[data-visible] {
        opacity: 1;
        transform: scale(calc(1 / var(--dsh-shell-zoom, 1))) translateY(0);
      }
      :host([data-dark]) .pill {
        border-color: rgba(255, 255, 255, 0.14);
        background: rgba(34, 37, 44, 0.92);
        color: rgba(255, 255, 255, 0.94);
        box-shadow: 0 6px 20px rgba(0, 0, 0, 0.36), 0 1px 4px rgba(0, 0, 0, 0.24);
      }
      @media (prefers-reduced-motion: reduce) {
        .pill {
          transition: none;
          transform: scale(calc(1 / var(--dsh-shell-zoom, 1)));
        }
        .pill[data-visible] {
          transform: scale(calc(1 / var(--dsh-shell-zoom, 1)));
        }
      }
    `;
    const pill = document.createElement("div");
    pill.className = "pill";
    pill.setAttribute("role", "status");
    pill.setAttribute("aria-atomic", "true");
    shadow.append(style, pill);
    document.body.appendChild(host);
    zoomToastHost = host;
    zoomToastPill = pill;

    const root = document.documentElement;
    if (root) {
      const observer = new MutationObserver(syncZoomToastTheme);
      observer.observe(root, { attributes: true, attributeFilter: ["data-theme"] });
      observer.observe(document.body, {
        attributes: true,
        attributeFilter: ["data-ds-dark-theme"],
      });
    }
    window
      .matchMedia?.("(prefers-color-scheme: dark)")
      ?.addEventListener?.("change", syncZoomToastTheme);
    return true;
  };

  showZoomToast = (percent) => {
    if (!ensureZoomToast()) return;
    syncZoomToastTheme();
    window.clearTimeout(zoomToastHideTimer);
    window.clearTimeout(zoomToastClearTimer);
    zoomToastPill.textContent = `${percent}%`;
    zoomToastPill.setAttribute("data-visible", "");
    zoomToastHideTimer = window.setTimeout(() => {
      zoomToastPill?.removeAttribute("data-visible");
      const reduced = window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches ?? false;
      zoomToastClearTimer = window.setTimeout(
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
    const root = document.documentElement;
    if (!root) return;
    if (shellHidden || Boolean(document.hidden)) {
      root.setAttribute("data-codexhost-window-hidden", "");
    } else {
      root.removeAttribute("data-codexhost-window-hidden");
    }
  };

  const ensureEmbeddedHiddenAnimationStyle = () => {
    if (!isEmbeddedPage) return;
    const container = document.head || document.documentElement;
    if (!container || document.getElementById("codexhost-hidden-animation-gate")) return;
    const style = document.createElement("style");
    style.id = "codexhost-hidden-animation-gate";
    style.textContent =
      "html[data-codexhost-window-hidden],html[data-codexhost-window-hidden] *,html[data-codexhost-window-hidden] *::before,html[data-codexhost-window-hidden] *::after{animation-play-state:paused!important;}";
    container.appendChild(style);
  };

  const applyRootAttributes = () => {
    const root = document.documentElement;
    if (!root) return false;
    root.setAttribute("data-codexhost-shell", "");
    root.setAttribute("data-tauri-shell", "");
    if (isWindows) {
      root.setAttribute("data-windows-titlebar", "");
    } else if (isMacos) {
      root.setAttribute("data-platform", "darwin");
    }
    applyZoomCssVar(currentZoomState.percent);
    applyWindowHiddenAttr();
    ensureEmbeddedHiddenAnimationStyle();
    ensureWindowThemeObserver();
    return true;
  };

  void syncZoomFromShell();
  void syncVisibilityFromShell();
  if (isEmbeddedPage) {
    document.addEventListener("visibilitychange", applyWindowHiddenAttr);
  }

  // Initialization scripts run at document_start before <html> is parsed in
  // both WKWebView and WebView2, so watch for documentElement creation.
  if (!applyRootAttributes()) {
    const rootObserver = new MutationObserver(() => {
      if (applyRootAttributes()) rootObserver.disconnect();
    });
    rootObserver.observe(document, { childList: true });
    document.addEventListener(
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
        const worker = navigator.serviceWorker;
        if (typeof worker?.getRegistrations === "function") {
          const registrations = await worker.getRegistrations();
          await Promise.allSettled(
            registrations.map(async (registration) => registration.unregister()),
          );
        } else {
          const registration = await worker?.getRegistration?.("./");
          await registration?.unregister();
        }
      } catch {}
    })();

    void (async () => {
      try {
        await window.caches?.delete?.("codexhost-shell-v1");
      } catch {}
    })();
  }

  const INTERACTIVE_SELECTOR = [
    "button",
    "a",
    "input",
    "select",
    "textarea",
    "summary",
    "[contenteditable='true']",
    "[tabindex]",
    "[role='button']",
    "[role='link']",
    "[role='tab']",
    "[role='menuitem']",
    "[role='menuitemcheckbox']",
    "[role='menuitemradio']",
    "[role='option']",
    "[role='checkbox']",
    "[role='radio']",
    "[role='switch']",
    "[role='slider']",
    "[role='combobox']",
    "[role='textbox']",
    "[role='dialog']",
    "[role='alertdialog']",
    "[role='menu']",
    "[role='listbox']",
    "[data-no-window-drag]",
    "#codexhost-win-caption",
  ].join(",");

  const isInteractiveTarget = (target) => {
    if (!(target instanceof Element)) return false;
    const hit = target.closest(INTERACTIVE_SELECTOR);
    if (!hit) return false;
    // ConversationHeader sets tabIndex=-1 on the header container for focus restoration.
    if (hit.matches("header[data-window-drag][tabindex='-1']")) return false;
    return true;
  };

  const isInDragZone = (event) => {
    if (!(event.target instanceof Element)) return false;
    if (isInteractiveTarget(event.target)) return false;
    if (isWindows && event.clientY >= 0 && event.clientY <= currentWinTitlebarHeight) return true;
    return Boolean(event.target.closest("[data-window-drag], .topbar"));
  };

  const SVG_NS = "http://www.w3.org/2000/svg";
  const createCaptionSvg = (strokeWidth, shapes) => {
    const svg = document.createElementNS(SVG_NS, "svg");
    svg.setAttribute("width", "10");
    svg.setAttribute("height", "10");
    svg.setAttribute("viewBox", "0 0 10 10");
    svg.setAttribute("fill", "none");
    svg.setAttribute("stroke", "currentColor");
    svg.setAttribute("stroke-width", strokeWidth);
    for (const [tag, attrs] of shapes) {
      const node = document.createElementNS(SVG_NS, tag);
      for (const [attr, value] of Object.entries(attrs)) node.setAttribute(attr, value);
      svg.appendChild(node);
    }
    return svg;
  };

  let maximized = false;
  let maxBtn = null;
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
    const req = invoke("window_chrome_state");
    if (!req || typeof req.then !== "function") return;
    req
      .then((state) => {
        if (!state || typeof state !== "object") return;
        maximized = Boolean(state.maximized);
        updateMaxIcon();
        const root = document.documentElement;
        if (!root) return;
        if (state.fullscreen) root.setAttribute("data-fullscreen", "");
        else root.removeAttribute("data-fullscreen");
      })
      .catch(() => {});
  };

  // Preserve page-owned menus and native editing/selection actions. The macOS
  // background menu reloads the main page without restarting services.
  window.addEventListener("contextmenu", (event) => {
    if (event.defaultPrevented) return;
    const target = event.target instanceof Element ? event.target : null;
    if (target?.closest("input, textarea, [contenteditable]:not([contenteditable='false'])")) {
      return;
    }
    const selection = window.getSelection?.();
    if (selection && !selection.isCollapsed && selection.toString().trim() !== "") return;
    event.preventDefault();
    if (
      isMacos &&
      !target?.closest("a, button, select, img, video, audio, canvas, iframe, object, embed")
    ) {
      invoke("show_page_menu", { x: event.clientX, y: event.clientY })?.catch?.(() => {});
    }
  });

  if (isWindows || isMacos) {
    document.addEventListener("mousedown", (event) => {
      if (event.button !== 0 || event.detail > 1) return;
      if (!isInDragZone(event)) return;
      invoke("window_start_dragging")?.catch?.(() => {});
    });
    document.addEventListener("dblclick", (event) => {
      if (event.button !== 0) return;
      if (!isInDragZone(event)) return;
      invoke("window_toggle_maximize")
        ?.then?.((next) => {
          if (typeof next === "boolean") {
            maximized = next;
            updateMaxIcon();
          }
        })
        ?.catch?.(() => {});
    });
    window.addEventListener("resize", () => syncChromeState());
    if (document.readyState === "loading") {
      document.addEventListener("DOMContentLoaded", syncChromeState, { once: true });
    } else {
      syncChromeState();
    }
  }

  if (isWindows) {
    const mountCaption = () => {
      if (!document.body || document.getElementById("codexhost-win-caption")) return;
      const host = document.createElement("div");
      host.id = "codexhost-win-caption";
      host.style.cssText =
        "position:fixed;top:0;right:0;height:var(--dsh-windows-titlebar-height,36px);width:var(--dsh-windows-caption-width,138px);z-index:2147483640;display:flex;justify-content:flex-end;align-items:flex-start;pointer-events:auto;";
      const shadow = host.attachShadow({ mode: "open" });
      const style = document.createElement("style");
      style.textContent = `
        :host {
          --cap-fg: rgba(24, 24, 27, 0.78);
          --cap-hover: rgba(0, 0, 0, 0.06);
          --cap-active: rgba(0, 0, 0, 0.1);
        }
        :host([data-dark]) {
          --cap-fg: rgba(255, 255, 255, 0.78);
          --cap-hover: rgba(255, 255, 255, 0.08);
          --cap-active: rgba(255, 255, 255, 0.13);
        }
        .bar {
          display: flex;
          height: 36px;
          align-items: stretch;
          transform-origin: top right;
          transform: scale(var(--dsh-windows-caption-scale, 1));
          -webkit-app-region: no-drag;
        }
        button {
          width: 46px;
          height: 36px;
          border: 0;
          margin: 0;
          padding: 0;
          background: transparent;
          color: var(--cap-fg);
          display: inline-flex;
          align-items: center;
          justify-content: center;
          cursor: default;
          outline: none;
          transition: background-color 100ms ease, color 100ms ease;
        }
        button:hover { background: var(--cap-hover); }
        button:active { background: var(--cap-active); }
        button.close:hover { background: #c42b1c; color: #ffffff; }
        button.close:active { background: #b22619; color: #ffffff; }
      `;
      const bar = document.createElement("div");
      bar.className = "bar";
      const minBtn = document.createElement("button");
      minBtn.type = "button";
      minBtn.setAttribute("aria-label", "Minimize");
      minBtn.appendChild(createCaptionSvg("1", [["line", { x1: "1", y1: "5", x2: "9", y2: "5" }]]));
      minBtn.addEventListener("click", () => invoke("window_minimize")?.catch?.(() => {}));

      maxBtn = document.createElement("button");
      maxBtn.type = "button";
      updateMaxIcon();
      maxBtn.addEventListener("click", () => {
        invoke("window_toggle_maximize")
          ?.then?.((next) => {
            if (typeof next === "boolean") {
              maximized = next;
              updateMaxIcon();
            }
          })
          ?.catch?.(() => {});
      });

      const closeBtn = document.createElement("button");
      closeBtn.type = "button";
      closeBtn.className = "close";
      closeBtn.setAttribute("aria-label", "Close");
      closeBtn.appendChild(
        createCaptionSvg("1.1", [
          ["line", { x1: "1.5", y1: "1.5", x2: "8.5", y2: "8.5" }],
          ["line", { x1: "8.5", y1: "1.5", x2: "1.5", y2: "8.5" }],
        ]),
      );
      closeBtn.addEventListener("click", () => invoke("window_close")?.catch?.(() => {}));

      bar.append(minBtn, maxBtn, closeBtn);
      shadow.append(style, bar);
      document.body.appendChild(host);

      const syncTheme = () => {
        if (detectDark()) host.setAttribute("data-dark", "");
        else host.removeAttribute("data-dark");
      };
      syncTheme();
      const observer = new MutationObserver(syncTheme);
      const root = document.documentElement;
      if (root) observer.observe(root, { attributes: true, attributeFilter: ["data-theme"] });
      observer.observe(document.body, {
        attributes: true,
        attributeFilter: ["data-ds-dark-theme"],
      });
      window.matchMedia?.("(prefers-color-scheme: dark)")?.addEventListener?.("change", syncTheme);
    };

    if (document.readyState === "loading") {
      document.addEventListener("DOMContentLoaded", mountCaption, { once: true });
    } else {
      mountCaption();
    }
  }
}
