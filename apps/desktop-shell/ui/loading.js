(function () {
  "use strict";

  var ui = window.CodexHostShellUI;
  if (!ui) {
    return;
  }

  var POLL_ACTIVE_MS = 1200;
  var POLL_ERROR_MS = 3000;

  var COPY = {
    "zh-CN": {
      pageTitle: {
        starting: "CodexHost — 正在启动",
        reconnecting: "CodexHost — 正在重连",
        error: "CodexHost — 连接失败",
      },
      title: {
        starting: "正在启动 CodexHost",
        reconnecting: "正在重新连接 Host",
        error: "无法连接到 Host",
      },
      description: {
        starting: "正在连接 Host 服务并准备窗口，请稍候…",
        reconnecting: "Host 服务正在重启，正在等待恢复，请稍候…",
        error: "启动或连接过程中遇到问题。你可以尝试重试，或打开诊断控制台查看详情。",
      },
      errorLabel: "错误摘要",
      errorFallback: "Host 服务未能在预期时间内就绪，请检查日志或重试。",
      crashLoopError: "渲染进程反复异常退出，请点击「重试」重新加载。",
      oomCrashLoopError:
        "渲染进程内存耗尽并反复退出。请关闭部分窗口或会话后，点击「重试」重新加载。",
      retryBtn: "重试",
      retryingBtn: "正在重试…",
      consoleBtn: "打开诊断控制台",
      consoleOpeningBtn: "正在打开…",
      reportIssueBtn: "提交 Issue",
      retryErrorPrefix: "重试失败：",
      consoleErrorPrefix: "无法打开诊断控制台：",
      actionErrorFallback: "桌面壳未能响应请求。",
      previewConsoleNotice: "离线预览模式：已模拟触发打开诊断控制台（未连接桌面壳）。",
      previewErrorSample: "Host 服务在 15 秒内未就绪：端口 4400 已被其他进程占用 (EADDRINUSE)。",
      previewLabel: "预览",
      previewStarting: "启动中",
      previewReconnecting: "重连中",
      previewError: "错误态",
      previewThemeAuto: "跟随系统",
      previewThemeLight: "浅色",
      previewThemeDark: "深色",
    },
    en: {
      pageTitle: {
        starting: "CodexHost — Starting",
        reconnecting: "CodexHost — Reconnecting",
        error: "CodexHost — Connection Error",
      },
      title: {
        starting: "Starting CodexHost",
        reconnecting: "Reconnecting to Host",
        error: "Unable to connect to Host",
      },
      description: {
        starting: "Connecting to Host and preparing your window…",
        reconnecting: "Host is restarting. Waiting for recovery…",
        error:
          "Something went wrong while starting or reconnecting. Retry or open the diagnostic console for details.",
      },
      errorLabel: "Error summary",
      errorFallback: "Host did not become ready in time. Check logs or try again.",
      crashLoopError: "The WebView renderer process terminated repeatedly. Click Retry to reload.",
      oomCrashLoopError:
        "The renderer process ran out of memory and terminated repeatedly. Close unused tabs or windows, then click Retry to reload.",
      retryBtn: "Retry",
      retryingBtn: "Retrying…",
      consoleBtn: "Open Diagnostic Console",
      consoleOpeningBtn: "Opening…",
      reportIssueBtn: "Report Issue",
      retryErrorPrefix: "Retry failed: ",
      consoleErrorPrefix: "Could not open diagnostic console: ",
      actionErrorFallback: "The desktop shell did not respond.",
      previewConsoleNotice:
        "Offline preview: simulated opening the diagnostic console (desktop shell bridge not connected).",
      previewErrorSample:
        "Host failed to become ready within 15s: port 4400 is already in use (EADDRINUSE).",
      previewLabel: "Preview",
      previewStarting: "Starting",
      previewReconnecting: "Reconnecting",
      previewError: "Error",
      previewThemeAuto: "System",
      previewThemeLight: "Light",
      previewThemeDark: "Dark",
    },
    es: {
      pageTitle: {
        starting: "CodexHost — Iniciando",
        reconnecting: "CodexHost — Reconectando",
        error: "CodexHost — Error de conexión",
      },
      title: {
        starting: "Iniciando CodexHost",
        reconnecting: "Reconectando al Host",
        error: "No se pudo conectar al Host",
      },
      description: {
        starting: "Conectando al Host y preparando tu ventana…",
        reconnecting: "El Host se está reiniciando. Esperando a que vuelva a estar disponible…",
        error:
          "Algo salió mal al iniciar o reconectar. Reintenta o abre la consola de diagnóstico para ver los detalles.",
      },
      errorLabel: "Resumen del error",
      errorFallback: "El Host no estuvo listo a tiempo. Revisa los registros o inténtalo de nuevo.",
      crashLoopError:
        "El proceso de renderizado se cerró varias veces. Pulsa «Reintentar» para volver a cargar.",
      oomCrashLoopError:
        "El proceso de renderizado se quedó sin memoria y se cerró varias veces. Cierra algunas pestañas o ventanas y pulsa «Reintentar» para volver a cargar.",
      retryBtn: "Reintentar",
      retryingBtn: "Reintentando…",
      consoleBtn: "Abrir consola de diagnóstico",
      consoleOpeningBtn: "Abriendo…",
      reportIssueBtn: "Reportar problema",
      retryErrorPrefix: "Error al reintentar: ",
      consoleErrorPrefix: "No se pudo abrir la consola de diagnóstico: ",
      actionErrorFallback: "La aplicación de escritorio no respondió.",
      previewConsoleNotice:
        "Vista previa sin conexión: apertura simulada de la consola de diagnóstico (puente del shell de escritorio no conectado).",
      previewErrorSample:
        "El Host no estuvo listo en 15s: el puerto 4400 ya está en uso (EADDRINUSE).",
      previewLabel: "Vista previa",
      previewStarting: "Iniciando",
      previewReconnecting: "Reconectando",
      previewError: "Error",
      previewThemeAuto: "Sistema",
      previewThemeLight: "Claro",
      previewThemeDark: "Oscuro",
    },
  };

  var params = ui.getSearchParams();
  var queryState = params.get("state") || params.get("status");
  var initialStatus =
    queryState === "starting" || queryState === "reconnecting" || queryState === "error"
      ? queryState
      : "starting";
  var queryMessage = params.get("message") || "";

  var state = {
    locale: ui.detectInitialLocale(),
    localeLockedByUser: ui.getQueryLocale() !== null,
    version: "",
    platform: "",
    status: initialStatus,
    message: queryMessage,
    retrying: false,
    openingConsole: false,
    actionFeedbackKind: null,
    actionFeedbackMessage: "",
    previewTheme: ui.applyThemeFromQuery(),
    pollTimerId: null,
    pollInFlight: false,
  };

  var els = {
    langToggle: document.getElementById("lang-toggle"),
    container: document.getElementById("loading-container"),
    title: document.getElementById("loading-title"),
    description: document.getElementById("loading-description"),
    hint: document.getElementById("loading-hint"),
    progressRegion: document.getElementById("progress-region"),
    errorPanel: document.getElementById("error-panel"),
    errorSummaryLabel: document.getElementById("error-summary-label"),
    errorSummaryMessage: document.getElementById("error-summary-message"),
    retryBtn: document.getElementById("btn-retry"),
    retrySpinner: document.getElementById("btn-retry-spinner"),
    retryIcon: document.getElementById("btn-retry-icon"),
    retryText: document.getElementById("btn-retry-text"),
    consoleBtn: document.getElementById("btn-console"),
    consoleSpinner: document.getElementById("btn-console-spinner"),
    consoleIcon: document.getElementById("btn-console-icon"),
    consoleText: document.getElementById("btn-console-text"),
    reportIssueBtn: document.getElementById("btn-report-issue"),
    reportIssueText: document.getElementById("btn-report-issue-text"),
    actionFeedback: document.getElementById("action-feedback"),
    actionFeedbackIconError: document.getElementById("action-feedback-icon-error"),
    actionFeedbackIconInfo: document.getElementById("action-feedback-icon-info"),
    actionFeedbackText: document.getElementById("action-feedback-text"),
    previewBar: document.getElementById("preview-bar"),
  };

  function getCopy() {
    return COPY[state.locale] || COPY["zh-CN"];
  }

  function localizeKnownErrorMessage(rawMessage, t) {
    if (!rawMessage) {
      return "";
    }
    if (
      rawMessage === COPY["zh-CN"].oomCrashLoopError ||
      rawMessage === COPY.en.oomCrashLoopError
    ) {
      return t.oomCrashLoopError;
    }
    if (rawMessage === COPY["zh-CN"].crashLoopError || rawMessage === COPY.en.crashLoopError) {
      return t.crashLoopError;
    }
    return rawMessage;
  }

  function render() {
    var t = getCopy();
    var currentStatus = state.status;
    var isError = currentStatus === "error";

    document.title = t.pageTitle[currentStatus] || "CodexHost";
    ui.updateLocaleToggle(els.langToggle, state.locale);

    els.container.setAttribute("data-status", currentStatus);
    els.title.textContent = t.title[currentStatus];
    els.description.textContent = t.description[currentStatus];

    if (!isError && state.message) {
      ui.setHidden(els.hint, false);
      els.hint.textContent = state.message;
    } else {
      ui.setHidden(els.hint, true);
      els.hint.textContent = "";
    }

    ui.setHidden(els.progressRegion, isError);
    ui.setHidden(els.errorPanel, !isError);

    if (isError) {
      var fallbackError = ui.hasNativeBridge() ? t.errorFallback : t.previewErrorSample;
      var displayedError = localizeKnownErrorMessage(state.message, t) || fallbackError;
      els.errorSummaryLabel.textContent = t.errorLabel;
      els.errorSummaryMessage.textContent = displayedError;
      if (els.reportIssueBtn) {
        els.reportIssueBtn.href = ui.buildIssueUrl({
          error: state.actionFeedbackMessage || displayedError,
          version: state.version,
          platform: state.platform,
          surface: "native-shell",
        });
      }
      if (els.reportIssueText) {
        els.reportIssueText.textContent = t.reportIssueBtn;
      }
    }

    els.retryBtn.disabled = state.retrying || state.openingConsole;
    els.retryBtn.setAttribute("aria-busy", state.retrying ? "true" : "false");
    ui.setHidden(els.retrySpinner, !state.retrying);
    ui.setHidden(els.retryIcon, state.retrying);
    els.retryText.textContent = state.retrying ? t.retryingBtn : t.retryBtn;

    els.consoleBtn.disabled = state.openingConsole || state.retrying;
    els.consoleBtn.setAttribute("aria-busy", state.openingConsole ? "true" : "false");
    ui.setHidden(els.consoleSpinner, !state.openingConsole);
    ui.setHidden(els.consoleIcon, state.openingConsole);
    els.consoleText.textContent = state.openingConsole ? t.consoleOpeningBtn : t.consoleBtn;

    if (isError && state.actionFeedbackMessage) {
      var isInfo = state.actionFeedbackKind === "info";
      ui.setHidden(els.actionFeedback, false);
      els.actionFeedback.className = isInfo
        ? "feedback-banner feedback-banner--info"
        : "feedback-banner feedback-banner--error";
      els.actionFeedback.setAttribute("role", isInfo ? "status" : "alert");
      ui.setHidden(els.actionFeedbackIconError, isInfo);
      ui.setHidden(els.actionFeedbackIconInfo, !isInfo);
      els.actionFeedbackText.textContent = state.actionFeedbackMessage;
    } else {
      ui.setHidden(els.actionFeedback, true);
      els.actionFeedbackText.textContent = "";
    }

    renderPreviewBar();
  }

  function scheduleNextPoll() {
    if (state.pollTimerId !== null) {
      window.clearTimeout(state.pollTimerId);
      state.pollTimerId = null;
    }
    if (!ui.hasNativeBridge()) {
      return;
    }
    var delay = state.status === "error" ? POLL_ERROR_MS : POLL_ACTIVE_MS;
    state.pollTimerId = window.setTimeout(function () {
      state.pollTimerId = null;
      pollState();
    }, delay);
  }

  function pollState() {
    if (state.pollInFlight) {
      return Promise.resolve();
    }
    state.pollInFlight = true;

    return ui
      .readShellState({
        codexDesktopInstalled: true,
        locale: state.locale,
        status: state.status,
        message: state.message,
      })
      .then(function (result) {
        state.pollInFlight = false;
        if (!result.isNative) {
          return;
        }
        if (!state.localeLockedByUser && result.state.locale) {
          state.locale = result.state.locale;
        }
        state.version = result.state.version;
        state.platform = result.state.platform;
        if (!result.bridgeError) {
          var prevStatus = state.status;
          state.status = result.state.status;
          state.message = result.state.message;
          if (prevStatus === "error" && state.status !== "error") {
            state.actionFeedbackKind = null;
            state.actionFeedbackMessage = "";
          }
          render();
        }
        scheduleNextPoll();
      });
  }

  function handleRetry() {
    if (state.retrying || state.openingConsole) {
      return;
    }
    state.retrying = true;
    state.actionFeedbackKind = null;
    state.actionFeedbackMessage = "";
    render();

    var bridge = ui.getNativeBridge();
    if (bridge && typeof bridge.retry === "function") {
      Promise.resolve()
        .then(function () {
          return bridge.retry();
        })
        .then(
          function () {
            state.retrying = false;
            state.status = "starting";
            state.message = "";
            render();
            return pollState();
          },
          function (err) {
            var t = getCopy();
            state.retrying = false;
            state.actionFeedbackKind = "error";
            state.actionFeedbackMessage =
              t.retryErrorPrefix + ui.formatError(err, t.actionErrorFallback);
            render();
          },
        );
      return;
    }

    window.setTimeout(function () {
      state.retrying = false;
      state.status = "starting";
      state.message = "";
      render();
    }, 420);
  }

  function handleOpenConsole() {
    if (state.openingConsole || state.retrying) {
      return;
    }
    state.openingConsole = true;
    state.actionFeedbackKind = null;
    state.actionFeedbackMessage = "";
    render();

    var bridge = ui.getNativeBridge();
    if (bridge && typeof bridge.openConsole === "function") {
      Promise.resolve()
        .then(function () {
          return bridge.openConsole();
        })
        .then(
          function () {
            state.openingConsole = false;
            render();
          },
          function (err) {
            var t = getCopy();
            state.openingConsole = false;
            state.actionFeedbackKind = "error";
            state.actionFeedbackMessage =
              t.consoleErrorPrefix + ui.formatError(err, t.actionErrorFallback);
            render();
          },
        );
      return;
    }

    window.setTimeout(function () {
      var t = getCopy();
      state.openingConsole = false;
      state.actionFeedbackKind = "info";
      state.actionFeedbackMessage = t.previewConsoleNotice;
      render();
    }, 360);
  }

  function createPreviewChip(text, active, onClick) {
    var btn = document.createElement("button");
    btn.type = "button";
    btn.className = "preview-chip";
    btn.textContent = text;
    btn.setAttribute("data-active", active ? "true" : "false");
    btn.addEventListener("click", onClick);
    return btn;
  }

  function renderPreviewBar() {
    if (!els.previewBar) {
      return;
    }
    if (!ui.shouldShowPreviewBar()) {
      els.previewBar.hidden = true;
      return;
    }

    var t = getCopy();
    els.previewBar.hidden = false;
    els.previewBar.textContent = "";

    var label = document.createElement("span");
    label.className = "preview-label";
    label.textContent = t.previewLabel;
    els.previewBar.appendChild(label);

    var statuses = [
      { id: "starting", label: t.previewStarting },
      { id: "reconnecting", label: t.previewReconnecting },
      { id: "error", label: t.previewError },
    ];
    for (var i = 0; i < statuses.length; i += 1) {
      (function (item) {
        els.previewBar.appendChild(
          createPreviewChip(item.label, state.status === item.id, function () {
            state.status = item.id;
            state.actionFeedbackKind = null;
            state.actionFeedbackMessage = "";
            if (item.id !== "error") {
              state.message = "";
            }
            render();
          }),
        );
      })(statuses[i]);
    }

    var divider = document.createElement("span");
    divider.className = "preview-divider";
    els.previewBar.appendChild(divider);

    var themes = [
      { id: "system", label: t.previewThemeAuto },
      { id: "light", label: t.previewThemeLight },
      { id: "dark", label: t.previewThemeDark },
    ];
    for (var j = 0; j < themes.length; j += 1) {
      (function (themeItem) {
        els.previewBar.appendChild(
          createPreviewChip(themeItem.label, state.previewTheme === themeItem.id, function () {
            state.previewTheme = themeItem.id;
            ui.setThemeOverride(themeItem.id);
            render();
          }),
        );
      })(themes[j]);
    }
  }

  ui.bindLocaleToggle(els.langToggle, function (nextLocale) {
    state.locale = nextLocale;
    state.localeLockedByUser = true;
    render();
  });

  els.retryBtn.addEventListener("click", handleRetry);
  els.consoleBtn.addEventListener("click", handleOpenConsole);

  document.addEventListener("visibilitychange", function () {
    if (document.visibilityState === "visible" && ui.hasNativeBridge()) {
      pollState();
    }
  });

  render();
  pollState();
})();
